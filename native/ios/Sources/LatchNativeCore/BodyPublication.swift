import Foundation

/** A lifecycle stamp, not network provenance. Workspace must issue it only for a validated read or its own stream. */
final class NativeBodyEvidence: Sendable {
    let id = UUID()
    let authority: NativeBodyAuthority
    let epoch: UUID
    let lease: BodyLease
    let origin: NativeEventOrigin?
    fileprivate init(authority: NativeBodyAuthority, epoch: UUID, lease: BodyLease, origin: NativeEventOrigin?) {
        self.authority = authority; self.epoch = epoch; self.lease = lease; self.origin = origin
    }
}

/** Serializes a synchronous publication with invalidation, never with network or storage work. */
final class NativeBodyAuthority: @unchecked Sendable {
    private let lock = NSLock()
    private var epoch = UUID()
    private var active = true
    private var origin: NativeEventOrigin?
    private var changedAccess = false

    func issue(lease: BodyLease, origin: NativeEventOrigin? = nil) throws -> NativeBodyEvidence {
        lock.lock(); defer { lock.unlock() }
        guard active, origin == nil || origin === self.origin else { throw NativeFailure.expired }
        try lease.requireValid()
        return NativeBodyEvidence(authority: self, epoch: epoch, lease: lease, origin: origin)
    }

    func bindStream(_ origin: NativeEventOrigin?) {
        lock.lock(); defer { lock.unlock() }
        self.origin = origin
    }

    /** Replacing a transport invalidates its old updates; the publication's revision floor is separate. */
    func replaceConnection() {
        lock.lock(); defer { lock.unlock() }
        epoch = UUID(); origin = nil
    }

    func invalidate(accessChanged: Bool = false) {
        lock.lock(); defer { lock.unlock() }
        changedAccess = changedAccess || accessChanged
        active = false; epoch = UUID(); origin = nil
    }
    func accessWasChanged() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return changedAccess
    }

    func accepts(_ evidence: NativeBodyEvidence) -> Bool {
        whileCurrent(evidence) { true } == true
    }

    fileprivate func whileCurrent<Value>(_ evidence: NativeBodyEvidence, _ operation: () -> Value?) -> Value? {
        lock.lock(); defer { lock.unlock() }
        guard active, evidence.authority === self, evidence.epoch == epoch, evidence.lease.valid,
              evidence.origin == nil || evidence.origin === origin else { return nil }
        return operation()
    }
}

/** A read beside the body: earlier messages or one field's page. It can never produce an applied receipt. */
public struct NativeReadOffer<Value: Sendable>: Sendable {
    let value: Value
    let evidence: NativeBodyEvidence
    @MainActor public func apply(to publish: (Value) -> Bool) -> Bool {
        evidence.authority.whileCurrent(evidence) { publish(value) } ?? false
    }
}

/** Only Workspace constructs updates. A pure TaskStreamProjection candidate cannot be submitted directly to a publication. */
public struct NativeBodyUpdate: Sendable {
    public var detail: NativeJSON { candidate?.detail ?? .null }
    public let checkpoint: NativeListCheckpoint?
    public var snapshot: NativeJSON? { checkpoint?.value }
    let evidence: NativeBodyEvidence
    fileprivate let candidate: NativeTaskCandidate?
    fileprivate let streamed: Bool

    init(http candidate: NativeTaskCandidate, checkpoint: NativeListCheckpoint? = nil, evidence: NativeBodyEvidence) {
        self.candidate = candidate; self.checkpoint = checkpoint; self.evidence = evidence; self.streamed = false
    }

    init(checkpointOnly checkpoint: NativeListCheckpoint, evidence: NativeBodyEvidence) {
        self.candidate = nil; self.checkpoint = checkpoint; self.evidence = evidence; self.streamed = false
    }

    init(stream candidate: NativeTaskCandidate, evidence: NativeBodyEvidence) {
        self.candidate = candidate; self.checkpoint = nil; self.evidence = evidence; self.streamed = true
    }
}

/** The consumer accepted one exact update. This does not prove a painted frame, grant a lease, or acknowledge a cursor. */
public struct NativeBodyApplied: Sendable {
    let evidence: NativeBodyEvidence
    enum Body: Sendable { case none, assigned, reconfirmed }
    let body: Body
    let snapshot: Bool
    fileprivate init(_ evidence: NativeBodyEvidence, body: Body, snapshot: Bool) {
        self.evidence = evidence; self.body = body; self.snapshot = snapshot
    }
}

/** Only the components that can be published now; a newer snapshot need not replace an already newer body. */
public struct NativeBodyValue: Sendable {
    public let detail: NativeJSON?
    public let checkpoint: NativeListCheckpoint?
    public var snapshot: NativeJSON? { checkpoint?.value }
    fileprivate init(detail: NativeJSON?, checkpoint: NativeListCheckpoint?) { self.detail = detail; self.checkpoint = checkpoint }
}

/**
 * Publication and the App's own selection check/assignment share one synchronous MainActor call. The Workspace later
 * checks this receipt against its bounded pending ledger before changing applied revisions or native cursors.
 */
@MainActor public final class NativeBodyPublication {
    private let authority: NativeBodyAuthority
    private let instanceId: String
    private var gate: NativeTaskPublicationGate
    private var snapshotFloor: (revision: UInt64, order: UInt64)?
    private var displayed: (revision: UInt64, evidence: NativeBodyEvidence)?
    private var lastReconfirmation: UUID?
    private var applying = false

    init(instanceId: String, sessionId: String, authority: NativeBodyAuthority) {
        self.authority = authority
        self.instanceId = instanceId
        self.gate = NativeTaskPublicationGate(instanceId: instanceId, sessionId: sessionId)
    }

    public func apply(_ update: NativeBodyUpdate, to publish: (NativeBodyValue) -> Bool) -> NativeBodyApplied? {
        guard !applying, update.evidence.authority === authority else { return nil }
        applying = true; defer { applying = false }

        // Bounds were checked when the immutable candidate was made. Recheck ordering and authority at publication.
        // A refused App assignment must not commit the proposed revision/source floor.
        var next = gate
        let ticket = next.capture()
        let accepted: NativeJSON?
        if let candidate = update.candidate {
            accepted = update.streamed ? next.acceptStream(candidate, ticket: ticket) : next.acceptHTTP(candidate, ticket: ticket)
        } else {
            accepted = nil
        }
        var checkpoint: NativeListCheckpoint?
        var nextSnapshotFloor = snapshotFloor
        if let list = update.checkpoint {
            guard let instance = list.value["instanceId"].string, instance.utf8.elementsEqual(instanceId.utf8),
                  let revision = list.value["revision"].integer else { return nil }
            let position = (revision: revision, order: list.order)
            if snapshotFloor.map({ position > $0 }) ?? true { checkpoint = list; nextSnapshotFloor = position }
        }
        // A handoff may retire the stream after the screen accepts a body but before Workspace
        // consumes its receipt. Reconfirm only that same revision under the new reader evidence.
        // The replay may be a different projection, so neither display it again nor cache its bytes.
        let reconfirm = accepted == nil && lastReconfirmation != update.evidence.id && displayed.map {
            update.candidate?.revision == $0.revision && !authority.accepts($0.evidence)
        } == true
        guard accepted != nil || checkpoint != nil || reconfirm else { return nil }

        return authority.whileCurrent(update.evidence) {
            guard publish(NativeBodyValue(detail: accepted, checkpoint: checkpoint)) else { return nil }
            gate = next
            snapshotFloor = nextSnapshotFloor
            if let candidate = update.candidate, accepted != nil { displayed = (candidate.revision, update.evidence) }
            if reconfirm { lastReconfirmation = update.evidence.id }
            let body: NativeBodyApplied.Body = accepted != nil ? .assigned : reconfirm ? .reconfirmed : .none
            return NativeBodyApplied(update.evidence, body: body, snapshot: checkpoint != nil)
        }
    }
}
