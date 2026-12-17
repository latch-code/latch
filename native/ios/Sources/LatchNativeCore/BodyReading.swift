import Foundation

/** One selected body, owned by one Workspace. Its constructor and identity never come from network JSON. */
public struct NativeBodyReading: Sendable {
    public let publication: NativeBodyPublication
    let id: UUID
    let owner: UUID
    let sessionId: String
    let authority: NativeBodyAuthority
    let lease: BodyLease
    init(publication: NativeBodyPublication, owner: UUID, sessionId: String, authority: NativeBodyAuthority, lease: BodyLease) {
        self.publication = publication; self.owner = owner; self.sessionId = sessionId; self.id = UUID()
        self.authority = authority; self.lease = lease
    }
}

/** A cached screen is not proof that this reading has received a body. */
public enum NativeBodyResume: Sendable {
    case saved, ifApplied, repair
}

/** A real event that needs a metadata refresh; neither its cursor nor its required revision is supplied by the App. */
public struct NativeBodyNotice: Sendable {
    public let event: NativeEvent
    let reading: UUID
    let id: UUID
    init(event: NativeEvent, reading: UUID, id: UUID) { self.event = event; self.reading = reading; self.id = id }
}

/** Fixed failure categories and bounded proof counts; no body, identity, error text or authorization receipt. */
public struct NativeBodyRepair: Sendable {
    public enum Cause: String, Sendable { case ordinal, cursor, control, projection, ledger, authority, offer, metadata, receipt }
    public enum Requirement: String, Sendable { case body, snapshot, none }
    public let cause: Cause
    public let pending: Int
    public let covered: Int
    public let coveredPrefixCount: Int
    public let firstUncoveredKind: Requirement
    public let offers: Int
    public let ordinal: UInt64
    init(cause: Cause, state: NativeBodyState) {
        self.cause = cause; pending = state.pending.count; covered = state.pending.filter(state.covered).count
        coveredPrefixCount = state.pending.prefix(while: state.covered).count
        switch state.pending.first(where: { !state.covered($0) })?.requirement {
        case .some(.body): firstUncoveredKind = .body
        case .some(.snapshot): firstUncoveredKind = .snapshot
        case .some(.none), .none: firstUncoveredKind = .none
        }
        offers = state.offers.count; ordinal = state.ordinal
    }
}

public enum NativeBodyEventResult: Sendable {
    case update(NativeBodyUpdate), notice(NativeBodyNotice), hostState(NativeEvent), ignore, repair(NativeBodyRepair)
}

enum NativeBodyRequirement {
    case body(UInt64), snapshot(UInt64, requiresBody: Bool = false), none
}

struct NativeBodyPosition {
    let id = UUID()
    let ordinal: UInt64
    let cursor: NativeEventCursor?
    let requirement: NativeBodyRequirement
}

struct NativeBodyOffer {
    let evidence: NativeBodyEvidence
    let bodyRevision: UInt64
    let priority: Int
    let snapshotRevision: UInt64?
    var etag: String? = nil
    var from304: Bool = false
    var storedBound: Int? = nil
    var applied = false
}

/** Workspace-actor confined. The eight-slot ledger retains only proof metadata, never eight copies of the history. */
final class NativeBodyState {
    static let pendingLimit = 8
    let reading: NativeBodyReading
    let instanceId: String
    let authority: NativeBodyAuthority
    let lease: BodyLease
    var expiry: Task<Void, Never>?
    var shadow: NativeTaskStreamProjection
    var parkedShadow: NativeTaskStreamProjection?
    var stream: NativeWorkspaceEvents?
    var opening: Task<NativeWorkspaceEvents, Error>?
    var streamAttempt = UUID()
    var origin: NativeEventOrigin?
    var ordinal: UInt64 = 0
    var cursor: UInt64 = 0
    var pending: [NativeBodyPosition] = []
    var offers: [UUID: NativeBodyOffer] = [:]
    var latest: NativeBodyUpdate?
    var bodyRevision: UInt64?
    var bodyPriority = 0
    var snapshotRevision: UInt64?
    var repaired = false

    init(reading: NativeBodyReading, instanceId: String, authority: NativeBodyAuthority, lease: BodyLease) {
        self.reading = reading; self.instanceId = instanceId; self.authority = authority; self.lease = lease
        self.shadow = NativeTaskStreamProjection(instanceId: instanceId, sessionId: reading.sessionId)
    }

    func resetStream(keepParkedShadow: Bool = false) {
        if keepParkedShadow && !repaired && shadow.currentResumeStamp != nil {
            parkedShadow = shadow
        } else if !keepParkedShadow {
            parkedShadow = nil
        }
        streamAttempt = UUID(); opening?.cancel(); opening = nil
        authority.bindStream(nil); shadow.reset(); stream = nil; origin = nil; ordinal = 0; cursor = 0
        pending.removeAll(); offers = offers.filter { $0.value.evidence.origin == nil }; latest = nil
    }

    func withdraw(accessChanged: Bool = false) {
        parkedShadow = nil
        authority.invalidate(accessChanged: accessChanged); expiry?.cancel(); expiry = nil; resetStream(); offers.removeAll()
    }

    func record(ordinal: UInt64, cursor: NativeEventCursor?, requirement: NativeBodyRequirement) throws -> NativeBodyPosition {
        if pending.count == Self.pendingLimit { coalesceAppliedBodies() }
        guard pending.count < Self.pendingLimit else { throw NativeFailure.eventOverflow }
        let position = NativeBodyPosition(ordinal: ordinal, cursor: cursor, requirement: requirement)
        pending.append(position)
        return position
    }

    /** Applied body proofs may wait on storage; they need one ordered position, not one slot per frame.
     * Snapshot positions retain their notice identity. Persistence still removes only its captured ordinal prefix.
     */
    private func coalesceAppliedBodies() {
        func mergeable(_ position: NativeBodyPosition) -> Bool {
            if case .snapshot = position.requirement { return false }
            return covered(position)
        }
        var compacted: [NativeBodyPosition] = []
        for position in pending {
            if let previous = compacted.last, mergeable(previous), mergeable(position) {
                compacted[compacted.count - 1] = NativeBodyPosition(ordinal: position.ordinal,
                    cursor: position.cursor ?? previous.cursor, requirement: position.requirement)
            } else { compacted.append(position) }
        }
        pending = compacted
    }

    func persisted(through ordinal: UInt64) {
        pending.removeAll { $0.ordinal <= ordinal }
        pruneOffers()
    }

    func offer(_ update: NativeBodyUpdate, priority: Int, etag: String? = nil, from304: Bool = false, storedBound: Int? = nil) throws -> NativeBodyUpdate {
        pruneOffers()
        guard offers.count < Self.pendingLimit else { throw NativeFailure.eventOverflow }
        let revision: UInt64
        if update.detail != .null {
            guard let bodyRev = update.detail["sync"]["revision"].integer else { throw NativeFailure.eventOverflow }
            revision = bodyRev
            latest = update
        } else {
            guard update.snapshot?["revision"].integer != nil else { throw NativeFailure.eventOverflow }
            revision = bodyRevision ?? 0
        }
        var entry = NativeBodyOffer(evidence: update.evidence, bodyRevision: revision, priority: priority,
            snapshotRevision: update.snapshot?["revision"].integer, etag: etag, from304: from304)
        entry.storedBound = storedBound
        offers[update.evidence.id] = entry
        return update
    }

    /** A later invalidation for a different row cannot discharge a selected-session refresh. */
    var needsBodyRefresh: Bool {
        pending.contains { position in
            guard case let .snapshot(revision, true) = position.requirement else { return false }
            return bodyRevision.map { $0 < revision } ?? true
        }
    }

    /** Leave space for concurrent list and detail offers while the display catches up. */
    var shouldDrain: Bool { offers.count >= Self.pendingLimit / 2 || pending.count >= Self.pendingLimit - 2 }

    func covered(_ position: NativeBodyPosition) -> Bool {
        switch position.requirement {
        case let .body(required):
            guard let bodyRevision else { return false }
            return bodyRevision > required || bodyRevision == required && bodyPriority >= 2
        case let .snapshot(required, requiresBody):
            guard let snapshotRevision, snapshotRevision >= required else { return false }
            return !requiresBody || bodyRevision.map { $0 >= required } == true
        case .none: return true
        }
    }

    func pruneOffers() {
        offers = offers.filter { _, value in
            !value.applied && (bodyRevision == nil || value.bodyRevision > bodyRevision!
                || value.bodyRevision == bodyRevision && value.priority > bodyPriority
                || value.snapshotRevision.map { rev in snapshotRevision.map { rev > $0 } ?? true } == true)
        }
    }
}
