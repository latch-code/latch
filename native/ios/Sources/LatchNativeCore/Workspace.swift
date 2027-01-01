import Foundation

/** Bounded, Sendable JSON for Host-owned optional fields; unrecognized capabilities never become enabled actions. */
public enum NativeJSON: Codable, Sendable, Equatable {
    public static let maximumBytes = 1_048_576, maximumKeys = 512, maximumStringBytes = 1_048_576
    case object([String: NativeJSON]), array([NativeJSON]), string(String), number(Double), bool(Bool), null
    public init(from decoder: any Decoder) throws {
        guard decoder.codingPath.count <= 48 else { throw NativeFailure.invalidRecord }
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let result = try? value.decode(Bool.self) { self = .bool(result) }
        else if let result = try? value.decode(String.self), result.utf8.count <= 1_048_576 { self = .string(result) }
        else if let result = try? value.decode(Double.self), result.isFinite, abs(result) <= Double(LinkBytes.maximumInteger) { self = .number(result) }
        else if let result = try? value.decode([NativeJSON].self), result.count <= 10_000 { self = .array(result) }
        else if let result = try? value.decode([String: NativeJSON].self), result.count <= 512, result.keys.allSatisfy({ $0.utf8.count <= 256 }) { self = .object(result) }
        else { throw NativeFailure.invalidRecord }
    }
    public func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case let .object(result): try value.encode(result)
        case let .array(result): try value.encode(result)
        case let .string(result): try value.encode(result)
        case let .number(result): guard result.isFinite else { throw NativeFailure.invalidRecord }; try value.encode(result)
        case let .bool(result): try value.encode(result)
        case .null: try value.encodeNil()
        }
    }
    public subscript(_ key: String) -> NativeJSON { if case let .object(value) = self { return value[key] ?? .null }; return .null }
    public var string: String? { if case let .string(value) = self { value } else { nil } }
    public var array: [NativeJSON] { if case let .array(value) = self { value } else { [] } }
    public var object: [String: NativeJSON] { if case let .object(value) = self { value } else { [:] } }
    public var bool: Bool { if case let .bool(value) = self { value } else { false } }
    public var integer: UInt64? {
        if case let .number(value) = self, value >= 0, value.rounded(.down) == value, value <= Double(LinkBytes.maximumInteger) { return UInt64(value) }; return nil
    }
    /** Read in one pass; what that pass does not vouch for goes through `JSONDecoder` and `init(from:)`, which decide. */
    public static func decode(_ data: Data) throws -> NativeJSON {
        try measured(data).value
    }
    /** The value and, when the single pass read it, an upper bound on the size of its `stored()` spelling. */
    static func measured(_ data: Data) throws -> (value: NativeJSON, storedBound: Int?) {
        guard data.count <= 1_048_576 else { throw NativeFailure.invalidRecord }
        if let read = NativeJSONReader.read(data) { return (read.value, read.storedBound) }
        return (try JSONDecoder().decode(Self.self, from: data), nil)
    }
    public func encoded() throws -> Data {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        let value = try encoder.encode(self)
        guard value.count <= 1_048_576 else { throw NativeFailure.invalidRecord }; return value
    }
    /**
     * The size checks and the cached copy. `encoded()` writes `/` as `\/`, so a body the Host sent under the bound could
     * measure over it there; this spelling is the Host's.
     */
    public func stored() throws -> Data {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let value = try encoder.encode(self)
        guard value.count <= 1_048_576 else { throw NativeFailure.invalidRecord }; return value
    }
}

public struct NativePendingWrite: Codable, Sendable {
    public let requestId: String
    public let method: String
    public let path: String
    public let body: Data
    /** Local to the encrypted receipt; the Host receives only the HTTP body. */
    public let teamRound: PhoneTeamRoundReceipt?
    public init(method: NativeHTTPMethod, path: String, fields: [String: NativeJSON], requestId: String = UUID().uuidString,
                teamRound: PhoneTeamRoundReceipt? = nil) throws {
        guard method != .get && method != .head, LinkBytes.matches(requestId, "[A-Za-z0-9_-]{16,80}"),
              path.hasPrefix("/link/api/"), path.utf8.count <= 1024, !path.contains("?"), !path.contains("#"),
              path.utf8.allSatisfy({ $0 >= 33 && $0 < 127 }), !path.contains("..") else { throw NativeFailure.invalidRecord }
        var input = fields
        if PhoneWorkChange.omitsRequestId(method, path, fields) || PhoneQueueControl.action(method, path) != nil {
            input.removeValue(forKey: "requestId")
        }
        else { input["requestId"] = .string(requestId) }
        self.requestId = requestId; self.method = method.rawValue; self.path = path; self.teamRound = teamRound
        body = try NativeJSON.object(input).encoded()
    }
}

public struct NativeWorkspaceEvents: Sendable {
    public let events: AsyncThrowingStream<NativeEvent, Error>
    fileprivate let stream: NativeEventStream
    fileprivate let epoch: UUID
    fileprivate let selection: String
    fileprivate let lease: BodyLease?
    fileprivate let bodyReading: UUID?
    public func cancel() async { await stream.cancel() }
}
struct QualifiedNativePath: Sendable {
    let connection: NativeHTTPConnection
    let snapshot: NativeJSON
    let snapshotEtag: String?
    let snapshotWindowOpen: Bool
    let snapshotRead: UInt64
    let window: PreparedWindowRestore
    let ticket: UUID
    let reopen: (@Sendable () async throws -> NativeHTTPConnection)?
    var kind: NativePathCandidate.Kind? = nil
    var candidateId: String? = nil
    var upgrade = false
}

/** The selected transport, independently of its restored body lease. */
public final class NativeTransportEpoch: @unchecked Sendable, Hashable {
    let id = UUID()
    private let lock = NSRecursiveLock()
    private var active = true

    fileprivate init() {}
    public static func == (lhs: NativeTransportEpoch, rhs: NativeTransportEpoch) -> Bool { lhs === rhs }
    public func hash(into hasher: inout Hasher) { hasher.combine(id) }
    public var valid: Bool { whileCurrent { true } == true }

    /** Serializes publication with transport replacement. The callback is synchronous and must not do I/O. */
    public func whileCurrent<Value>(_ apply: () -> Value) -> Value? {
        lock.lock(); defer { lock.unlock() }
        return active ? apply() : nil
    }

    fileprivate func withdraw() {
        lock.lock(); defer { lock.unlock() }
        active = false
    }
}

/** An authenticated list paired with the connection and order in which Workspace accepted it. */
public struct NativeListCheckpoint: Sendable {
    public let value: NativeJSON
    let order: UInt64
    public let transport: NativeTransportEpoch
}

/** One UI's publication floor. A delayed body notice is covered once a later checkpoint has been displayed. */
@MainActor public final class NativeListPublication {
    private weak var transport: NativeTransportEpoch?
    private var order: UInt64 = 0
    private var applying = false
    public init() {}
    public func hasDisplayed(on current: NativeTransportEpoch) -> Bool { current.valid && transport === current }
    @discardableResult public func apply(_ checkpoint: NativeListCheckpoint, on current: NativeTransportEpoch?,
        to display: (NativeJSON) -> Bool) -> Bool {
        guard !applying, let current, current === checkpoint.transport else { return false }
        applying = true; defer { applying = false }
        return current.whileCurrent {
            if transport === current, checkpoint.order < order { return true }
            guard display(checkpoint.value) else { return false }
            transport = current; order = checkpoint.order
            return true
        } == true
    }
}

public struct NativeInstalledTransport: Sendable {
    public let epoch: NativeTransportEpoch
    public let checkpoint: NativeListCheckpoint
    public var snapshot: NativeJSON { checkpoint.value }
    public let lease: BodyLease?
    public let kind: NativePathCandidate.Kind?
    public let candidateId: String?
    public init(
        epoch: NativeTransportEpoch,
        checkpoint: NativeListCheckpoint,
        lease: BodyLease?,
        kind: NativePathCandidate.Kind? = nil,
        candidateId: String? = nil
    ) {
        self.epoch = epoch
        self.checkpoint = checkpoint
        self.lease = lease
        self.kind = kind
        self.candidateId = candidateId
    }
}

/** One App opening owns window receipts, connection epochs, checkpoints and immutable retry bodies. */
public actor NativeWorkspace {
    public let device: PreparedNativeDevice
    private let keys: any NativeIdentityProvider
    private let vault: EncryptedVault
    private let verification: NativeVerification
    private let onRevoked: (@Sendable (VerifiedNativeRevocation) -> Void)?
    private let onTransportInstalled: (@MainActor @Sendable (NativeInstalledTransport) -> Void)?
    private var connection: NativeHTTPConnection?
    private var epoch = UUID()
    private var installedTransport: NativeTransportEpoch?
    private var closingOpening: Task<Bool, Never>?
    private var attempt = UUID()
    private struct SnapshotEtagState: Sendable {
        let etag: String
        let instance: String
        let dataScope: String
        let windowOpen: Bool
    }
    private var instance: String?
    private var revision: UInt64 = 0
    private var metadata = NativeJSON.null
    private var metadataEtag: SnapshotEtagState?
    private var accessEpoch = UUID()
    private var snapshotRead: UInt64 = 0
    private var acceptedRead: UInt64 = 0
    private var snapshotOrder: UInt64 = 0
    private var acceptedSnapshot: NativeSnapshotWrite?
    private var writes = Set<String>()
    private var controlBusy = false
    private var revocation: VerifiedNativeRevocation?
    private var bookDevice: PreparedNativeDevice
    private var bookUpdating = false
    private let directoryResolver: NativeDirectoryResolver
    private var reopen: (@Sendable () async throws -> NativeHTTPConnection)?
    private var installedKind: NativePathCandidate.Kind?
    private var installedCandidateId: String?
    private var paddingMode: NativePaddingMode = .adaptive
    private var paddingStandby = false
    private let prefetchChallenge: @Sendable () -> Bool
    private var bulk: (connection: NativeHTTPConnection, handle: String, etag: String, attachment: Bool, size: Int, until: Date)?
    private var bulkBusy = false
    private var bulkCover: Task<Void, Never>?
    private var bulkClosing: Task<Void, Never>?
    private var bulkRun: Task<Data, Error>?
    private var uploading = false
    /** A relay upload's bulk companion, bound on the Host to one chunked upload; it shares the device's one bulk slot. */
    private var uploadLane: (connection: NativeHTTPConnection, id: String, until: Date)?
    private var uploadCover: Task<Void, Never>?
    private var uploadClosing: Task<Void, Never>?
    private var uploadRun: Task<NativeJSON, Error>?
    /** Set when a path round, lock or revocation stops the upload: the Host keeps its parts, the answer is unknown. */
    private var uploadInterrupted = false
    private struct AppliedCursor: Codable, Sendable {
        let selection: String
        let cursor: NativeEventCursor
        let revision: UInt64
    }
    /**
     * Applied cursors take effect in memory at once and reach the vault coalesced, off the event path. A lost write only
     * resumes from an older cursor: the Host replays its canonical full events after it, which the publication gate
     * filters by revision, or asks for a checkpoint, so a transcript never gains a gap or a duplicate.
     */
    private var cursors: [AppliedCursor] = []
    private var cursorsLoaded = false
    private var cursorTail: Task<Void, Never>?
    private var cursorsDirty = false
    private var cursorFlush: Task<Void, Never>?
    static let cursorFlushDelay = Duration.milliseconds(1500)
    private var detailRevisions: [String: UInt64] = [:]
    private var detailOrder: [String] = []
    private var appliedRevisions: [String: UInt64] = [:]
    private struct MemoryBodyEntry {
        let generation: UInt64
        let instance: String
        let dataScope: String
        let etag: String?
        let detail: NativeJSON
        let storedBound: Int?
        var dirty: Bool
        var persisted: Bool
    }
    /** In-memory LRU cache of the newest body per session (cleared on lock/close/scope-change) so opens avoid 10 Hz disk fsyncs and support 304 revalidation. */
    private var memoryBodies: [String: MemoryBodyEntry] = [:]
    private var memoryBodyGeneration: UInt64 = 0
    private var memoryBodyOrder: [String] = []
    private var lastBodyDiskWrite: [String: ContinuousClock.Instant] = [:]
    private typealias PrefetchedReaderDetail = (detail: NativeJSON, etag: String?, from304: Bool, storedBound: Int?)
    private var inflightPrefetches: [String: (id: UUID, epoch: UUID, scope: String, lease: BodyLease, task: Task<PrefetchedReaderDetail, Error>)] = [:]
    private static let memoryBodyLimit = 12

    private var currentDataScope: String { metadata["device"]["dataScope"].string ?? "" }

    /** A previous all-data body must never warm a narrower window. The vault also binds the device and Host root. */
    private static func bodyCacheKey(_ id: String, instance: String, scope: String) -> String {
        "detail-v2-" + LinkBytes.hex(LinkBytes.hash(Data("\(instance):\(scope):\(id)".utf8)))
    }
    /** Window-scoped AES-GCM cache key for an Agent Chat Room detail (always `all` scope, bound to Host instance). */
    private static func roomCacheKey(_ roomId: String, instance: String, scope: String) -> String {
        "room-v1-" + LinkBytes.hex(LinkBytes.hash(Data("\(instance):\(scope):\(roomId)".utf8)))
    }

    @discardableResult private func storeMemoryBody(_ id: String, instance: String, dataScope: String, etag: String?, detail: NativeJSON, storedBound: Int? = nil, dirty: Bool, persisted: Bool) -> UInt64 {
        memoryBodyGeneration &+= 1
        memoryBodies[id] = MemoryBodyEntry(generation: memoryBodyGeneration, instance: instance, dataScope: dataScope, etag: etag,
            detail: detail, storedBound: storedBound, dirty: dirty, persisted: persisted)
        memoryBodyOrder.removeAll { $0 == id }
        memoryBodyOrder.append(id)
        while memoryBodyOrder.count > Self.memoryBodyLimit {
            let victim = memoryBodyOrder.removeFirst()
            if victim != id {
                memoryBodies.removeValue(forKey: victim)
                lastBodyDiskWrite.removeValue(forKey: victim)
            }
        }
        return memoryBodyGeneration
    }

    /** A vault write can finish after another publication, an eviction or a change in access. Never reinsert its old value. */
    private func markBodyStored(_ session: String, generation: UInt64) {
        guard memoryBodies[session]?.generation == generation else { return }
        memoryBodies[session]?.dirty = false
        memoryBodies[session]?.persisted = true
        lastBodyDiskWrite[session] = .now
    }
    private let bodyOwner = UUID()
    private var bodyAttempt = UUID()
    private var bodyState: NativeBodyState?
    public init(device: PreparedNativeDevice, keys: any NativeIdentityProvider, vault: EncryptedVault,
        onRevoked: (@Sendable (VerifiedNativeRevocation) -> Void)? = nil,
        onTransportInstalled: (@MainActor @Sendable (NativeInstalledTransport) -> Void)? = nil,
        prefetchChallenge: @escaping @Sendable () -> Bool = { false }) throws {
        guard LinkBytes.base32(LinkBytes.hash(device.rootSpki)) == device.hostId,
              LinkBytes.matches(device.deviceId, "dev_[A-Za-z0-9_-]{22}"), device.knockKey.count == 32 else { throw NativeFailure.identityMismatch }
        self.device = device; self.keys = keys; self.vault = vault
        directoryResolver = NativeDirectoryResolver(vault: vault)
        bookDevice = device
        self.onRevoked = onRevoked; self.onTransportInstalled = onTransportInstalled; self.prefetchChallenge = prefetchChallenge
        verification = NativeVerification(hostId: device.hostId, deviceId: device.deviceId)
    }
    public func install(_ candidate: @escaping @Sendable () async throws -> NativeHTTPConnection) async throws -> NativeJSON {
        let id = await beginPathRound()
        let next = try await NativeHTTPConnection.$workspaceDirectDial.withValue(true) { try await candidate() }
        let qualified = try await qualify(next, ticket: id, reopen: candidate)
        return try await installQualified(qualified)
    }
    func beginPathRound(cancelTransfers: Bool = true) async -> UUID {
        if cancelTransfers { await cancelFileTransfer() }
        let id = UUID(); attempt = id; return id
    }
    /**
     * Revocation and the next request go out together on the new connection, but the revocation answer is decided first:
     * a revoked device never parses the snapshot. A held window or recovery proof is rechecked before the snapshot is read,
     * so the snapshot sees the window the Host confirmed.
     */
    func qualify(_ next: NativeHTTPConnection, ticket id: UUID, kind: NativePathCandidate.Kind? = nil, candidateId: String? = nil, upgrade: Bool = false,
        reopen: (@Sendable () async throws -> NativeHTTPConnection)? = nil) async throws -> QualifiedNativePath {
        guard revocation == nil else { await next.close(); throw NativeFailure.revoked }
        guard closingOpening == nil else { await next.close(); throw NativeFailure.unavailable }
        guard attempt == id, !Task.isCancelled else { await next.close(); throw NativeFailure.unavailable }
        do {
            let restoring = await verification.restoresWindow()
            let window: PreparedWindowRestore, response: NativeHTTPResponse, read: UInt64
            let expectedWindowOpen: Bool, candidateEtag: String?
            async let notice = next.request(.get, path: "/link/api/native/revocation")
            if restoring {
                async let restored = verification.prepareRestore(on: next)
                try await decideRevocation(try await notice, on: next, ticket: id)
                window = try await restored
                expectedWindowOpen = window.opensWindow
                candidateEtag = candidateSnapshotEtag(windowOpen: expectedWindowOpen)
                read = beginSnapshotRead()
                response = try await next.request(.get, path: "/link/api/snapshot", headers: candidateEtag.map { ["if-none-match": $0] } ?? [:])
            } else {
                expectedWindowOpen = false
                candidateEtag = candidateSnapshotEtag(windowOpen: false)
                read = beginSnapshotRead()
                async let snapshot = next.request(.get, path: "/link/api/snapshot", headers: candidateEtag.map { ["if-none-match": $0] } ?? [:])
                try await decideRevocation(try await notice, on: next, ticket: id)
                window = try await verification.prepareRestore(on: next)
                response = try await snapshot
            }
            let resolved = try await resolveSnapshotResponse(response, expectedEtag: candidateEtag, expectedWindowOpen: expectedWindowOpen, on: next)
            guard attempt == id, !Task.isCancelled else { throw NativeFailure.unavailable }
            var path = QualifiedNativePath(connection: next, snapshot: resolved.snapshot, snapshotEtag: resolved.etag,
                snapshotWindowOpen: expectedWindowOpen, snapshotRead: read, window: window, ticket: id, reopen: reopen)
            path.kind = kind; path.candidateId = candidateId; path.upgrade = upgrade
            return path
        } catch { await next.close(); throw error }
    }
    private func decideRevocation(_ notice: NativeHTTPResponse, on next: NativeHTTPConnection, ticket id: UUID) async throws {
        guard attempt == id, !Task.isCancelled else { throw NativeFailure.unavailable }
        try await handleRevocationResponse(notice, on: next)
    }
    private func handleRevocationResponse(_ notice: NativeHTTPResponse, on next: NativeHTTPConnection) async throws {
        if notice.status == 200 {
            let value = try NativeJSON.decode(notice.body)
            guard Set(value.object.keys) == Set(["revocation"]) else { throw NativeFailure.invalidRecord }
            if value["revocation"] != .null {
                let verified = try VerifiedNativeRevocation.verify(value["revocation"], rootSpki: device.rootSpki,
                    hostId: device.hostId, deviceId: device.deviceId)
                revocation = verified
                installedTransport?.withdraw()
                await verification.closeOpening()
                onRevoked?(verified)
                await verified.acknowledge(on: next)
                throw NativeFailure.revoked
            }
        } else if ![401, 403, 404].contains(notice.status) { throw NativeFailure.unavailable }
    }
    func installQualified(_ path: QualifiedNativePath) async throws -> NativeJSON {
        var pendingLease: BodyLease?
        func requireLiveCandidate() throws {
            guard revocation == nil else { throw NativeFailure.revoked }
            guard path.ticket == attempt, !Task.isCancelled, path.connection.channelActive else { throw NativeFailure.unavailable }
        }
        do {
            try requireLiveCandidate()
            // An upgrade never interrupts a request, write, upload, transfer or verification: the relay simply stays.
            if path.upgrade { guard await quiet() else { throw NativeFailure.unavailable } }
            else { await cancelFileTransfer() }
            try requireLiveCandidate()
            let lease = try await verification.installPrepared(prepare: path.window, on: path.connection)
            pendingLease = lease
            try requireLiveCandidate()
            // Checked again in the same actor turn as the swap: a read that began meanwhile keeps its relay.
            if path.upgrade { guard idle() else { throw NativeFailure.unavailable } }
            let cachedTag = (lease != nil) == path.snapshotWindowOpen ? path.snapshotEtag : nil
            let write = try acceptSnapshot(path.snapshot, read: path.snapshotRead, installing: true, etag: cachedTag, windowOpen: lease != nil)
            let old = connection, transport = NativeTransportEpoch()
            installedTransport?.withdraw()
            installedTransport = transport
            connection = path.connection; reopen = path.reopen; epoch = transport.id; installedKind = path.kind; installedCandidateId = path.candidateId
            bodyState?.authority.replaceConnection(); bodyState?.resetStream(); bodyState?.offers.removeAll()
            if let old { Task { await old.close() } }
            await path.connection.setPaddingMode(paddingMode)
            if paddingStandby { await path.connection.setPaddingStandby(true) }
            if lease == nil, prefetchChallenge(), metadata["device"]["scopes"].array.contains(.string("view")) {
                Task(priority: .userInitiated) { [verification, connection = path.connection] in await verification.prefetchChallenge(on: connection) }
            }
            let installed = try await persistCurrentSnapshot(write, epoch: transport.id)
            try lease?.publish()
            pendingLease = nil
            // Once the old epoch has been withdrawn the new one must reach its close watcher, even if it just ended.
            if let onTransportInstalled {
                await onTransportInstalled(NativeInstalledTransport(epoch: transport, checkpoint: installed, lease: lease, kind: path.kind, candidateId: path.candidateId))
                guard epoch == transport.id, transport.valid else { throw NativeFailure.unavailable }
            }
            return installed.value
        } catch {
            if connection === path.connection {
                installedTransport?.withdraw(); installedTransport = nil
                connection = nil; reopen = nil; epoch = UUID(); installedKind = nil; installedCandidateId = nil
                bodyAttempt = UUID(); bodyState?.withdraw(); bodyState = nil
            }
            if let pendingLease {
                await verification.discardInstallation(path.window, lease: pendingLease, from: path.connection, keeping: connection)
            }
            await path.connection.close(); throw error
        }
    }
    public func verify() async throws -> BodyLease {
        guard let connection else { throw NativeFailure.unavailable }
        let current = epoch
        let lease = try await verification.verify(on: connection) { [keys] text in try await keys.signVerification(text) }
        guard epoch == current else { throw NativeFailure.unavailable }; return lease
    }
    /**
     * Extends the held reading window in place within five minutes of expiry without dropping the padded Relay transport
     * or withdrawing content. Uses silent verification signing only; never prompts Face ID.
     */
    public func renewWindow(canSign: @escaping @Sendable () async -> Bool = { true }) async throws -> NativeWindowRenewalResult {
        guard let connection else { throw NativeFailure.unavailable }
        let current = epoch
        let result = try await verification.renew(on: connection, canSign: canSign) { [keys] text in
            try await keys.signVerificationSilent(text)
        }
        guard epoch == current else { return .unknown }
        return result
    }
    public func lease() async -> BodyLease? { await verification.currentLease() }
    /** The kind of the installed path, as the dial round that installed it named it. */
    public func installedPathKind() -> NativePathCandidate.Kind? { connection == nil ? nil : installedKind }
    /** The candidate ID of the installed path (for example the hex relayId of an installed relay). */
    public func installedPathId() -> String? { connection == nil ? nil : installedCandidateId }
    /** True while the installed HTTP/2 parent channel remains open on its event loop. */
    public func hasActiveConnection() async -> Bool {
        guard let connection else { return false }
        return !(await connection.isClosed())
    }
    /** A losing dial may have swapped transports before cancellation reached it. Decide from the installed channel. */
    public func resolveReturn(_ report: NativeReturnRace.Outcome, held: NativeTransportEpoch) -> NativeReturnRace.Outcome {
        guard revocation == nil, let active = installedTransport, active.valid, connection?.channelActive == true else { return .failed }
        if active !== held { return .replaced }
        return report == .replaced ? .failed : report
    }
    /** Nothing is in flight on the installed path but its event streams, so moving paths loses no answer. */
    public func quiet() async -> Bool {
        guard idle() else { return false }
        return !(await verification.busy()) && idle()
    }
    private func idle() -> Bool {
        writes.isEmpty && !controlBusy && !uploading && bulk == nil && bulkRun == nil && !bulkBusy && uploadLane == nil && uploadRun == nil
            && !bookUpdating && connection?.idle != false
    }
    /** Wait on the current path only. A read, verification or transfer may outlast all network retries. */
    public func waitUntilQuiet(on expected: NativeTransportEpoch) async throws {
        while installedTransport === expected, expected.valid {
            try Task.checkCancellation()
            if await quiet(), installedTransport === expected, expected.valid { return }
            try await Task.sleep(for: .seconds(1))
        }
        throw CancellationError()
    }
    /**
     * After a short background: the Host rechecks the held window on the kept connection. It never extends the window;
     * false when there is none any more.
     */
    public func recheckWindow() async throws -> Bool {
        let (connection, current) = try transport()
        // Fail fast (6 s vs 15 s) if carrier NAT silently dropped the held socket while backgrounded.
        let prepared = try await verification.prepareRestore(on: connection, timeoutSeconds: 6)
        if !prepared.probedNetwork {
            // Without a held window or recovery proof, `prepareRestore` returns locally with zero network I/O.
            // Probe the kept socket with `/link/api/native/revocation` so `NativeReturnRace` verifies real transport
            // liveness (and catches revocation immediately) instead of letting `/snapshot` hang 15 s on a dead socket.
            let notice = try await connection.request(.get, path: "/link/api/native/revocation", timeoutSeconds: 6)
            guard epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
            try await handleRevocationResponse(notice, on: connection)
        }
        // A replacement that won the return race owns the window now: a late answer here must not bind it back.
        guard epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
        let lease = try await verification.installPrepared(prepare: prepared, on: connection)
        guard epoch == current, !Task.isCancelled, connection.channelActive else {
            if let lease { await verification.discardInstallation(prepared, lease: lease, from: connection, keeping: self.connection) }
            throw NativeFailure.unavailable
        }
        try lease?.publish()
        return lease != nil
    }
    /**
     * Long in the background: only the connection goes. The window, bodies, cursors and the installed epoch stay, so the
     * return dials at once and its qualify resumes the same window on the new connection.
     */
    public func dropConnection() async {
        // Only the connection held now: a late call never closes one a return has since installed.
        guard let held = connection, let transport = installedTransport else { return }
        await cancelFileTransfer()
        guard connection === held, installedTransport === transport else { return }
        await held.close()
    }
    /** Returns when the installed connection has closed, or at once without one. */
    public func transportEnded() async {
        guard let connection else { return }
        await connection.waitForClose()
    }
    /** A retired opening or superseded transport cannot report the loss of a newer connection. */
    public func transportEnded(on expected: NativeTransportEpoch) async -> Bool {
        guard installedTransport === expected, expected.valid, let connection else { return false }
        await connection.waitForCloseOrCancellation()
        return !Task.isCancelled && installedTransport === expected && expected.valid
    }
    public func verifiedRevocation() -> VerifiedNativeRevocation? { revocation }
    public func discoveryEpoch() throws -> String {
        let time = Date().timeIntervalSince1970 * 1000
        guard time >= 0, time <= Double(LinkBytes.maximumInteger) else { throw NativeFailure.expired }
        let key = try AddressBookCodec.discoveryKey(bookDevice.signedAddressBook, rootSpki: device.rootSpki, deviceId: device.deviceId,
            nowMs: UInt64(time), priorGeneration: bookDevice.bookGeneration, priorHash: bookDevice.bookHash)
        return try NativeDiscoveryWire.epoch(key: key)
    }
    public func directoryEpoch() throws -> String { try currentBook().directory?.epoch ?? NativeDirectorySource.absentEpoch }
    public func relayEpoch() throws -> String {
        let items = try currentBook().relays.map {
            LinkBytes.hex($0.relayId) + ":" + LinkBytes.hex($0.edge?.relayKey ?? $0.spkiHash)
        }.joined(separator: ",")
        return LinkBytes.hex(LinkBytes.hash(Data(("latch-relay-epoch-v1:" + items).utf8)))
    }
    private func currentBook() throws -> NativeAddressBook {
        try AddressBookCodec.verify(bookDevice.signedAddressBook, rootSpki: device.rootSpki, deviceId: device.deviceId,
            nowMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000)), priorGeneration: bookDevice.bookGeneration, priorHash: bookDevice.bookHash)
    }
    /** The PathOwner remains the only retry owner; each invocation rechecks the current signed book and admission date. */
    public func relayCandidate(relayId: Data) throws -> NativePathCandidate {
        guard relayId.count == 16, let endpoint = try NativeRelayOrder.available(currentBook()).first(where: { LinkBytes.equal($0.relayId, relayId) }) else { throw NativeFailure.invalidRecord }
        let pin = endpoint.spkiHash, profile = endpoint.profile, edge = endpoint.edge
        return try NativePathCandidate(id: LinkBytes.hex(relayId), kind: .relay) { [weak self] in
            guard let self else { throw NativeFailure.unavailable }; return try await self.connectRelay(relayId: relayId, spkiHash: pin, profile: profile, edge: edge)
        }
    }
    private func connectRelay(relayId: Data, spkiHash: Data, profile: NativeRelayProfile?, edge: NativeEdgeIdentity?) async throws -> NativeHTTPConnection {
        guard revocation == nil, !Task.isCancelled else { throw NativeFailure.unavailable }
        let book = try currentBook(), round = attempt, hash = bookDevice.bookHash
        if book.directory == nil { try await directoryResolver.configure(nil) }
        guard round == attempt, !Task.isCancelled else { throw NativeFailure.unavailable }
        guard let endpoint = book.relays.first(where: { LinkBytes.equal($0.relayId, relayId) }), LinkBytes.equal(endpoint.spkiHash, spkiHash), endpoint.profile == profile,
              endpoint.edge == edge else { throw NativeFailure.contextChanged }
        let admission = try NativeRelayAdmission.current(endpoint: endpoint, bookExpiresAt: book.expiresAt, nowMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000)))
        let desiredPaddingMode = paddingMode
        func current() -> Bool { round == attempt && LinkBytes.equal(hash, bookDevice.bookHash) && revocation == nil && !Task.isCancelled }
        return try await NativeHTTPConnection.$defaultPaddingMode.withValue(desiredPaddingMode) {
            do {
                let connection = try await NativeHTTPConnection.relay(endpoint: endpoint, admission: admission, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity())
                guard current() else { await connection.close(); throw NativeFailure.unavailable }; return connection
            } catch {
                // The address directory pins self-hosted nodes by TLS key and IP; an edge node is reached only by its origins.
                guard current(), endpoint.edge == nil, let source = book.directory else { throw error }
                try await directoryResolver.configure(source)
                guard current() else { throw NativeFailure.unavailable }
                await directoryResolver.refresh()
                for target in await directoryResolver.targets(for: endpoint) {
                    guard current(), try currentBook().expiresAt > UInt64(max(0, Date().timeIntervalSince1970 * 1000)) else { throw NativeFailure.unavailable }
                    do {
                        let freshPass = try NativeRelayAdmission.current(endpoint: endpoint, bookExpiresAt: book.expiresAt, nowMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000)))
                        let connection = try await NativeHTTPConnection.relay(target: target, admission: freshPass, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity())
                        guard current() else { await connection.close(); throw NativeFailure.unavailable }
                        try await directoryResolver.retain(connection, target: target)
                        guard current() else { await connection.close(); throw NativeFailure.unavailable }; return connection
                    } catch { if !current() { throw NativeFailure.unavailable } }
                }
                throw NativeFailure.unavailable
            }
        }
    }
    /** Updates the relay padding mode for the active connection and future relay dials. */
    public func setPaddingMode(_ mode: NativePaddingMode) async {
        paddingMode = mode
        if let connection { await connection.setPaddingMode(mode) }
    }
    /** Places the active adaptive relay connection in zero-dummy standby during background hold, or wakes it on return. */
    public func setPaddingStandby(_ standby: Bool) async {
        paddingStandby = standby
        if let connection { await connection.setPaddingStandby(standby) }
    }
    public func setAttentionSubscription(_ value: NativeJSON) async throws {
        let answer = try await getJSON("/link/api/native/attention-subscription", body: true, on: nil, post: value.encoded())
        guard answer["saved"].bool else { throw NativeFailure.invalidRecord }
    }
    public func setAttentionActivity(_ value: NativeJSON) async throws {
        let answer = try await getJSON("/link/api/native/attention-activity", body: false, on: nil, post: value.encoded())
        guard answer["saved"].bool else { throw NativeFailure.invalidRecord }
    }
    /** Window-exempt APNs token rotation for an already-subscribed phone route. */
    public func refreshAttentionToken(_ value: NativeJSON) async throws {
        let answer = try await getJSON("/link/api/native/attention-token", body: false, on: nil, post: value.encoded())
        guard answer["saved"].bool else { throw NativeFailure.invalidRecord }
    }
    /** Sends a test APNs push notification to this phone through the Host (requires an open verification window). */
    public func sendTestPush() async throws -> NativeJSON {
        let body = try NativeJSON.object(["target": .string("apns")]).encoded()
        return try await getJSON("/link/api/native/push/test", body: true, on: nil, post: body)
    }
    public func attentionTarget(_ hint: PhonePushHint) async throws -> PhonePushTarget? {
        let body = try NativeJSON.object(["route": .string(hint.route), "ticket": .string(hint.ticket)]).encoded()
        let answer = try await getJSON("/link/api/native/attention-target", body: true, on: nil, post: body)
        return PhonePushTarget(answer["target"])
    }
    public func attendOpened(sessionId: String, settle: String) async {
        guard PhoneComputers.listable(sessionId), !settle.isEmpty, settle.utf8.count <= 256,
              let body = try? NativeJSON.object(["settle": .string(settle), "opened": .bool(true)]).encoded() else { return }
        _ = try? await getJSON("/link/api/tasks/" + sessionId + "/attend", body: true, on: nil, post: body)
    }
    public func attendChecked(sessionId: String, settle: String) async throws {
        guard PhoneComputers.listable(sessionId), !settle.isEmpty, settle.utf8.count <= 256 else { throw NativeFailure.invalidRecord }
        let body = try NativeJSON.object(["settle": .string(settle), "checked": .bool(true)]).encoded()
        _ = try await getJSON("/link/api/tasks/" + sessionId + "/attend", body: true, on: nil, post: body)
    }
    /** A Host may remember its independently checked network. This never changes local authority or blocks dialing. */
    public func noteProximity(gatewayHash: Data) async -> Bool {
        do {
            guard gatewayHash.count == 32 else { return false }
            let (connection, current) = try transport()
            guard let lease = await verification.currentLease() else { return false }; try lease.requireValid()
            let body = try NativeJSON.object(["gatewayHash": .string(LinkBytes.hex(gatewayHash))]).encoded()
            let response = try await connection.request(.post, path: "/link/api/native/proximity", body: body)
            guard epoch == current, lease.valid, response.status == 200 else { return false }
            let value = try NativeJSON.decode(response.body)
            return Set(value.object.keys) == Set(["nearby"]) && value["nearby"].bool
        } catch { return false }
    }
    /** Offline list projection only. It never installs a connection, body lease or authoritative checkpoint. */
    public func cachedSnapshot() async throws -> NativeJSON? {
        guard revocation == nil else { throw NativeFailure.revoked }
        return try await Self.readCachedSnapshot(from: vault, deviceId: device.deviceId)
    }
    /** Reads the validated offline list projection directly from an opened host vault before workspace dial starts. */
    public static func readCachedSnapshot(from vault: EncryptedVault, deviceId: String) async throws -> NativeJSON? {
        guard let data = try await vault.metadata(name: "snapshot") else { return nil }
        let value = try NativeJSON.decode(data)
        guard value["device"]["id"].string == deviceId, let instance = value["instanceId"].string,
              LinkBytes.matches(instance, "[A-Za-z0-9_-]{1,128}"), value["revision"].integer != nil else { throw NativeFailure.storageUnavailable }
        return Self.listMetadata(value)
    }
    public func refreshAddressBook(persist: @escaping @Sendable (PreparedNativeDevice) async throws -> Void) async throws -> PreparedNativeDevice {
        let (connection, current) = try transport()
        guard !bookUpdating else { throw NativeFailure.unavailable }
        bookUpdating = true; defer { bookUpdating = false }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let response = try await connection.request(.post, path: "/link/api/native/address-book", body: Data("{}".utf8))
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        let value = try NativeJSON.decode(response.body)
        guard Set(value.object.keys) == Set(["addressBook"]), let encoded = value["addressBook"].string else { throw NativeFailure.invalidRecord }
        let time = Date().timeIntervalSince1970 * 1000
        guard time >= 0, time <= Double(LinkBytes.maximumInteger) else { throw NativeFailure.expired }
        let next = try bookDevice.replacingAddressBook(encoded, nowMs: UInt64(time))
        try await persist(next)
        guard epoch == current else { throw NativeFailure.unavailable }; try lease.requireValid()
        bookDevice = next
        let source = try currentBook().directory
        try? await directoryResolver.configure(source)
        guard epoch == current else { throw NativeFailure.unavailable }; try lease.requireValid()
        return next
    }
    public func snapshot() async throws -> NativeJSON { try await listCheckpoint().value }
    public func listCheckpoint() async throws -> NativeListCheckpoint {
        let (connection, current) = try transport()
        func requireCurrent() throws {
            guard epoch == current, revocation == nil else { throw NativeFailure.unavailable }
            try Task.checkCancellation()
        }
        let expectedWindowOpen = await verification.currentLease()?.valid == true
        try requireCurrent()
        let candidateEtag = candidateSnapshotEtag(windowOpen: expectedWindowOpen)
        let read = beginSnapshotRead()
        let response = try await connection.request(.get, path: "/link/api/snapshot", headers: candidateEtag.map { ["if-none-match": $0] } ?? [:])
        try requireCurrent()
        let resolved = try await resolveSnapshotResponse(response, expectedEtag: candidateEtag, expectedWindowOpen: expectedWindowOpen, on: connection)
        let finalWindowOpen = await verification.currentLease()?.valid == true
        try requireCurrent()
        // A Host instance changes only when a newly qualified transport is installed.
        guard resolved.snapshot["instanceId"].string == instance else { throw NativeFailure.invalidRecord }
        let cachedTag = finalWindowOpen == expectedWindowOpen ? resolved.etag : nil
        let write = try acceptSnapshot(resolved.snapshot, read: read, etag: cachedTag, windowOpen: finalWindowOpen)
        return try await persistCurrentSnapshot(write, epoch: current)
    }
    /** Conditional GET for reader-v1 detail: sends If-None-Match when a same-instance, same-scope ETag is in memory, handling 304 with zero JSON body. */
    private func fetchReaderDetail(_ id: String, on expectedTransport: NativeTransportEpoch?, joinPrefetch: Bool = true) async throws -> PrefetchedReaderDetail {
        let (connection, current) = try transport()
        if let expectedTransport, expectedTransport !== installedTransport || !expectedTransport.valid { throw CancellationError() }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let scope = currentDataScope
        if joinPrefetch, let inflight = inflightPrefetches.removeValue(forKey: id),
           inflight.epoch == current, inflight.scope == scope, inflight.lease.sameWindow(as: lease), lease.valid {
            if let joined = try? await inflight.task.value, epoch == current, lease.valid, currentDataScope == scope {
                return joined
            }
        }
        let readerHeaders = ["x-latch-body": "reader-v1", "x-latch-queue": "preview-v1"]
        var headers = readerHeaders
        let candidateTag: String? = {
            guard let cached = memoryBodies[id], cached.instance == instance, cached.dataScope == scope,
                  let tag = cached.etag, LinkBytes.matches(tag, "\"[a-f0-9]{32}\"") else { return nil }
            return tag
        }()
        if let candidateTag { headers["if-none-match"] = candidateTag }
        let response = try await connection.request(.get, path: "/link/api/tasks/" + id, headers: headers)
        guard epoch == current else { throw NativeFailure.unavailable }
        try lease.requireValid()
        if response.status == 304 {
            if let candidateTag, let cached = memoryBodies[id], cached.etag == candidateTag,
               cached.instance == instance, cached.dataScope == scope,
               currentDataScope == scope, response.headers["etag"] == candidateTag,
               response.headers["x-latch-instance"] == instance,
               let revText = response.headers["x-latch-revision"], let rev = UInt64(revText), rev <= LinkBytes.maximumInteger,
               rev >= (cached.detail["sync"]["revision"].integer ?? 0) {
                var object = cached.detail.object
                var sync = object["sync"]?.object ?? [:]
                sync["instanceId"] = .string(cached.instance)
                sync["revision"] = .number(Double(rev))
                object["sync"] = .object(sync)
                let nextBound = cached.storedBound.flatMap { $0 + 32 <= NativeJSON.maximumBytes ? $0 + 32 : nil }
                return (.object(object), candidateTag, true, nextBound)
            }
            // Fallback to an unconditional read if any 304 header or local scope check did not match.
            let full = try await connection.request(.get, path: "/link/api/tasks/" + id, headers: readerHeaders)
            guard epoch == current else { throw NativeFailure.unavailable }
            try lease.requireValid()
            guard full.status == 200 else {
                if full.status == 408 || full.status >= 500 { throw NativeReadFailure.failed }
                throw await responseFailure(full, lease: lease)
            }
            let tag = full.headers["etag"].flatMap { LinkBytes.matches($0, "\"[a-f0-9]{32}\"") ? $0 : nil }
            let measured = try NativeJSON.measured(full.body)
            return (measured.value, tag, false, measured.storedBound)
        }
        guard response.status == 200 else {
            if response.status == 503, (try? NativeJSON.decode(response.body))?["error"].string == "agent-write-unknown" {
                throw NativeReadFailure.agentWriteUnknown
            }
            if response.status == 408 || response.status >= 500 { throw NativeReadFailure.failed }
            throw await responseFailure(response, lease: lease)
        }
        let tag = response.headers["etag"].flatMap { LinkBytes.matches($0, "\"[a-f0-9]{32}\"") ? $0 : nil }
        let measured = try NativeJSON.measured(response.body)
        return (measured.value, tag, false, measured.storedBound)
    }
    public func detail(_ id: String) async throws -> NativeJSON {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord }
        let current = epoch, access = accessEpoch
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let fetched = try await fetchReaderDetail(id, on: installedTransport)
        let value = fetched.detail
        guard epoch == current, accessEpoch == access else { throw NativeFailure.unavailable }
        try lease.requireValid()
        guard let instance, value["summary"]["id"].string == id, value["sync"]["instanceId"].string == instance,
              let next = value["sync"]["revision"].integer, next >= (detailRevisions[id] ?? 0) else { throw NativeFailure.invalidRecord }
        detailRevisions[id] = next; detailOrder.removeAll { $0 == id }; detailOrder.append(id)
        while detailOrder.count > 16 { detailRevisions.removeValue(forKey: detailOrder.removeFirst()) }
        let alreadyPersisted = fetched.from304 && memoryBodies[id]?.persisted == true && memoryBodies[id]?.etag == fetched.etag
        if !alreadyPersisted {
            try await vault.storeBody(value.stored(), name: Self.bodyCacheKey(id, instance: instance, scope: currentDataScope), lease: lease)
            guard epoch == current, accessEpoch == access, next >= (detailRevisions[id] ?? 0) else { throw NativeFailure.unavailable }
            try lease.requireValid()
            lastBodyDiskWrite[id] = .now
        }
        storeMemoryBody(id, instance: instance, dataScope: currentDataScope, etag: fetched.etag, detail: value, storedBound: fetched.storedBound, dirty: false, persisted: true)
        return value
    }
    /** Read-through background warm-up for list prefetching. Never opens a window, never advances cursors or body reading state. */
    public func prefetchDetail(_ id: String) async throws -> NativeJSON? {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}") else { return nil }
        let current = epoch, scope = currentDataScope, access = accessEpoch
        guard let instance, let lease = await verification.currentLease(), lease.valid,
              PhoneSessions.mayReadBody(snapshot: metadata, sessionId: id) else { return nil }
        let token = UUID()
        let transport = installedTransport
        let task = Task<PrefetchedReaderDetail, Error> {
            try await self.fetchReaderDetail(id, on: transport, joinPrefetch: false)
        }
        inflightPrefetches[id] = (token, current, scope, lease, task)
        defer { if inflightPrefetches[id]?.id == token { inflightPrefetches.removeValue(forKey: id) } }
        let fetched = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
        let value = fetched.detail
        guard epoch == current, accessEpoch == access, lease.valid, currentDataScope == scope,
              PhoneSessions.mayReadBody(snapshot: metadata, sessionId: id),
              value["bodyFormat"] == .null, value["summary"]["id"].string == id,
              value["sync"]["instanceId"].string == instance, let revision = value["sync"]["revision"].integer,
              revision >= (detailRevisions[id] ?? 0) else { return nil }
        // A speculative read must not replace an equal-revision stream or clear its outstanding disk write.
        if let cached = memoryBodies[id], let held = cached.detail["sync"]["revision"].integer, held >= revision {
            return cached.detail
        }
        let alreadyPersisted = fetched.from304 && memoryBodies[id]?.persisted == true && memoryBodies[id]?.etag == fetched.etag
        let generation = storeMemoryBody(id, instance: instance, dataScope: scope, etag: fetched.etag, detail: value, storedBound: fetched.storedBound, dirty: false, persisted: alreadyPersisted)
        if !alreadyPersisted {
            let key = Self.bodyCacheKey(id, instance: instance, scope: scope)
            let targetVault = vault
            Task.detached(priority: .utility) { [weak self] in
                guard lease.valid, let data = try? value.stored() else { return }
                guard (try? await targetVault.storeBody(data, name: key, lease: lease)) != nil else { return }
                await self?.markBodyStored(id, generation: generation)
            }
        }
        return value
    }
    /** What this window last read of a session, for when the Mac has gone away. It opens no window, and never outlives one. */
    public func cachedDetail(_ id: String) async throws -> NativeJSON? {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        guard let instance, PhoneSessions.mayReadBody(snapshot: metadata, sessionId: id) else { return nil }
        let access = accessEpoch
        if let cached = memoryBodies[id], cached.instance == instance, cached.dataScope == currentDataScope { return cached.detail }
        let key = Self.bodyCacheKey(id, instance: instance, scope: currentDataScope)
        guard let data = try await vault.body(name: key, lease: lease),
              access == accessEpoch, self.instance == instance, PhoneSessions.mayReadBody(snapshot: metadata, sessionId: id) else { return nil }
        try lease.requireValid()
        if let cached = memoryBodies[id], cached.instance == instance, cached.dataScope == currentDataScope { return cached.detail }
        let value = try NativeJSON.decode(data)
        guard value["summary"]["id"].string == id, value["sync"]["instanceId"].string == instance else { throw NativeFailure.storageUnavailable }
        try lease.requireValid()
        return value
    }
    /**
     * Unsent drafts, sealed with this window's lease like a session body: only a later live window of this computer reads
     * them back. `replacing`: the App already took back what was stored, so `data` is everything; otherwise stored drafts it
     * never read stay, under what it holds now, when they were written under access this one still admits. Nil `data`
     * with `replacing` removes the copy. The copy is stamped with this Host instance and the device's access now.
     */
    public func storeDrafts(_ data: Data?, replacing: Bool) async throws {
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let stored = replacing ? nil : try await vault.body(name: "drafts", lease: lease)
        let next = PhoneDraftArchive.merged(stored: stored, current: data, access: PhoneDraftArchive.Access(snapshot: metadata))
        if let next { try await vault.storeBody(next, name: "drafts", lease: lease) }
        else if replacing || stored != nil { try await vault.remove(name: "drafts", body: true) }
    }
    /**
     * What `storeDrafts` kept, read only inside a live window; nil when nothing is kept. A copy from another Host instance,
     * or from access since narrowed (a scope or the data scope taken away while the phone was locked), is removed unread.
     */
    public func storedDrafts() async throws -> Data? {
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        guard let data = try await vault.body(name: "drafts", lease: lease) else { return nil }
        if let kept = PhoneDraftArchive.restorable(data, under: PhoneDraftArchive.Access(snapshot: metadata)) {
            try lease.requireValid()
            return kept
        }
        try await vault.remove(name: "drafts", body: true)
        return nil
    }
    /** Read-only GETs whose query the Host needs: their path before `?` is fixed and the query only names a scope, file or session. */
    public static func readable(_ path: String) -> Bool {
        let base = path.firstIndex(of: "?").map { String(path[..<$0]) } ?? path
        // A `..` segment never leaves the route; a file named `[...slug].tsx` is encoded in the query and is fine.
        guard !base.split(separator: "/", omittingEmptySubsequences: false).contains(where: { $0 == ".." || $0 == "." }) else { return false }
        guard let mark = path.firstIndex(of: "?") else { return !path.contains("#") }
        let query = String(path[path.index(after: mark)...])
        guard !query.isEmpty, !query.contains("#"), !query.contains("?"), path.utf8.count <= 4096 else { return false }
        return (query == "summary=1" && LinkBytes.matches(base, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/source-replies"))
            || LinkBytes.matches(base, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/changes(/file)?") || base == "/link/api/handoffs"
            || base == "/link/api/history/sources"
            || (LinkBytes.matches(base, "/link/api/agent-rooms/rm_[A-Za-z0-9_-]{22}/files")
                && LinkBytes.matches(query, "before=rmsg_[A-Za-z0-9_-]{16,32}"))
            || (LinkBytes.matches(base, "/link/api/agent-rooms/rm_[A-Za-z0-9_-]{22}")
                && query.split(separator: "&", omittingEmptySubsequences: false).allSatisfy { part in
                    LinkBytes.matches(String(part), "(limit=[0-9]{1,3}|before=rmsg_[A-Za-z0-9_-]{16,32}|after=rmsg_[A-Za-z0-9_-]{16,32})")
                })
            || (LinkBytes.matches(base, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/git(/pr)?")
                && LinkBytes.matches(query, "folderId=[A-Za-z0-9_%-]{1,120}"))
            || (LinkBytes.matches(base, "/link/api/custom-agents/(general|agt_[a-f0-9-]{36})/(activity|library)") && query.hasPrefix("before=") && !query.contains("&"))
    }
    public func read(_ path: String, body: Bool, on expectedTransport: NativeTransportEpoch? = nil) async throws -> NativeJSON {
        guard Self.readable(path) else { throw NativeFailure.invalidRecord }
        return try await getJSON(path, body: body, on: expectedTransport)
    }
    /** Conditional GET for an Agent Chat Room detail: sends `If-None-Match` when an ETag is held, returning `(nil, etag)` on 304. */
    public func readAgentRoom(_ path: String, etag: String? = nil, on expectedTransport: NativeTransportEpoch? = nil) async throws -> (value: NativeJSON?, etag: String?) {
        guard Self.readable(path), path.hasPrefix("/link/api/agent-rooms/") else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        if let expectedTransport, expectedTransport !== installedTransport || !expectedTransport.valid { throw CancellationError() }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        guard currentDataScope == "all" else { throw NativeFailure.forbidden }
        var headers: [String: String] = [:]
        if let etag, LinkBytes.matches(etag, "\"rm-[a-f0-9]{24}\"") {
            headers["if-none-match"] = etag
        }
        let response = try await connection.request(.get, path: path, headers: headers)
        guard epoch == current else { throw NativeFailure.unavailable }
        try lease.requireValid()
        if response.status == 304 {
            return (nil, response.headers["etag"] ?? etag)
        }
        guard response.status == 200 else {
            if response.status == 408 || response.status >= 500 { throw NativeReadFailure.failed }
            throw await responseFailure(response, lease: lease)
        }
        let nextTag = response.headers["etag"].flatMap { LinkBytes.matches($0, "\"rm-[a-f0-9]{24}\"") ? $0 : nil }
        return (try NativeJSON.decode(response.body), nextTag)
    }
    /** Reads the window-scoped encrypted disk cache for an Agent Chat Room (never outlives the active `BodyLease` window). */
    public func cachedAgentRoom(_ roomId: String) async throws -> NativeJSON? {
        guard PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.invalidRecord }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        guard let instance, currentDataScope == "all" else { return nil }
        let access = accessEpoch
        let key = Self.roomCacheKey(roomId, instance: instance, scope: currentDataScope)
        guard let data = try await vault.body(name: key, lease: lease),
              access == accessEpoch, self.instance == instance, currentDataScope == "all" else { return nil }
        try lease.requireValid()
        let value = try NativeJSON.decode(data)
        guard value["room"]["id"].string == roomId else { return nil }
        try lease.requireValid()
        return value
    }
    /** Persists a bounded room detail JSON into the active window's encrypted `Vault` for instant cold re-open. */
    public func storeCachedAgentRoom(_ roomId: String, detail: NativeJSON) async {
        guard PhoneAgentRooms.validRoomId(roomId),
              let instance, currentDataScope == "all",
              let lease = await verification.currentLease(), lease.valid else { return }
        let key = Self.roomCacheKey(roomId, instance: instance, scope: currentDataScope)
        let targetVault = vault
        Task.detached(priority: .utility) {
            guard lease.valid, let encoded = try? detail.stored(), encoded.count <= 512_000 else { return }
            _ = try? await targetVault.storeBody(encoded, name: key, lease: lease)
        }
    }
    /** Reads the retained private questions without lifting the JSON limit, holding the original lease across pages. */
    public func readSideQuestions(_ session: String, on transport: NativeTransportEpoch? = nil) async throws -> NativeJSON {
        guard let path = PhoneSideQuestions.path(session) else { throw NativeFailure.invalidRecord }
        guard let transport = transport ?? installedTransport else { throw NativeFailure.unavailable }
        let current = epoch, authority = accessEpoch
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        let access = NativeFileAccess(lease: lease, transport: transport)
        let retainedLimit = 32
        func check() async throws {
            try Task.checkCancellation()
            let currentLease = await verification.currentLease()
            try access.check(installedTransport, window: currentLease)
            guard current == epoch, authority == accessEpoch, PhoneSideQuestions.available(metadata) else {
                throw NativeReadFailure.bodyAccessChanged
            }
        }
        for attempt in 0...1 {
            var cursor = "latest", questions: [NativeJSON] = [], targets: [NativeJSON] = []
            var ids = Set<String>()
            do {
                for _ in 0..<retainedLimit {
                    try await check()
                    let page = try await getJSON(path + "?page=" + cursor, body: true, on: transport, access: access)
                    try await check()
                    guard case let .array(rows) = page["questions"], case let .array(choices) = page["targets"],
                          rows.count <= retainedLimit - questions.count else { throw NativeFailure.invalidRecord }
                    if cursor == "latest" { targets = choices }
                    else if !choices.isEmpty { throw NativeFailure.invalidRecord }
                    for row in rows {
                        guard let id = row["id"].string, let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id,
                              ids.insert(id).inserted else { throw NativeFailure.invalidRecord }
                    }
                    questions.append(contentsOf: rows)
                    if page["next"] == .null { return .object(["questions": .array(questions), "targets": .array(targets)]) }
                    guard let next = page["next"].string, let last = rows.last?["id"].string, next == last else {
                        throw NativeFailure.invalidRecord
                    }
                    cursor = next
                }
            } catch NativeFailure.changedElsewhere where attempt == 0 {
                continue
            }
            break
        }
        throw NativeFailure.invalidRecord
    }
    /** Project text is never put in the list or a task cache. Read only inside the same verified window. */
    public func projectDetail(_ project: PhoneProject, page: PhoneProject.Page? = nil, previous: NativeJSON? = nil, access: NativeFileAccess) async throws -> NativeJSON {
        let base = previous.flatMap {
            page == nil && project.accepts($0, full: metadata["device"]["dataScope"].string == "all")
                && PhoneProject.tag($0) != nil ? $0 : nil
        }
        let query = page?.query ?? (base == nil ? "" : "?live=1")
        let incoming = try await projectFiles(path: project.path + query, access: access, previous: base) { snapshot in
            guard PhoneProject.offered(snapshot), let current = PhoneProject.all(snapshot).first(where: { $0.id == project.id }) else { return false }
            guard let page else { return true }
            return page.project == current.id && page.revision == current.summary["revision"].integer
                && (!page.personal || snapshot["device"]["dataScope"].string == "all")
        }
        let full = metadata["device"]["dataScope"].string == "all"
        let value = try PhoneProject.resolved(incoming, previous: base)
        guard page?.accepts(value, full: full) ?? project.accepts(value, full: full) else { throw NativeFailure.changedElsewhere }
        return value
    }

    public func projectRole(_ project: PhoneProject, agent: String, access: NativeFileAccess) async throws -> PhoneProject.Role {
        guard PhoneAgents.validId(agent), let revision = PhoneAgents.record(metadata, id: agent)["revision"].integer else {
            throw NativeFailure.changedElsewhere
        }
        let data = try await projectFiles(path: project.path + "/role?agentId=" + agent, access: access) { snapshot in
            let entry = PhoneAgents.record(snapshot, id: agent)
            return PhoneProject.offered(snapshot) && snapshot["device"]["dataScope"].string == "all"
                && snapshot["device"]["scopes"].array.contains(.string("run"))
                && PhoneProject.all(snapshot).contains { $0.id == project.id && $0.available }
                && entry["available"].bool && entry["workComputer"] == .null && entry["revision"].integer == revision
        }
        guard data["agentId"].string == agent, data["revision"].integer == revision,
              let content = data["content"].string else { throw NativeFailure.changedElsewhere }
        return PhoneProject.Role(agent: agent, revision: revision, content: content)
    }

    private static func listsProject(_ snapshot: NativeJSON, _ id: String, _ harness: String) -> Bool {
        PhoneWorkItems.canReadFiles(snapshot) && snapshot["catalog"]["features"]["fileTree"].bool
            && snapshot["catalog"]["workspaces"].array.contains { $0["id"].string == id && !$0["unavailable"].bool }
            && snapshot["catalog"]["harnesses"].array.contains { $0["id"].string == harness }
    }
    public func fileDirectory(project: String, harness: String, folder: PhoneFileFolder, access: NativeFileAccess) async throws -> PhoneFileDirectory {
        let value = try await projectFiles(path: folder.path(project: project, harness: harness), access: access) {
            Self.listsProject($0, project, harness)
        }
        return try PhoneFileDirectory(value, project: project, harness: harness, folder: folder)
    }

    public func projectFile(_ project: String, harness: String, folder: PhoneFileFolder, name: String, access: NativeFileAccess) async throws -> NativeJSON {
        guard let root = folder.root, PhoneFileFolder.validName(name) else { throw NativeFailure.invalidRecord }
        _ = try folder.path(project: project, harness: harness)
        let input = try NativeJSON.object(["harnessId": .string(harness), "rootId": .string(root),
                                           "paths": .array([.string(folder.appending(name))])]).encoded()
        return try await projectFiles(path: "/link/api/workspaces/" + project + "/files/resolve", body: input, access: access) {
            Self.listsProject($0, project, harness)
        }
    }

    /** Directory listings are private and tied to the same session, window and connection throughout. */
    public func fileDirectory(session: String, folder: PhoneFileFolder, access: NativeFileAccess) async throws -> PhoneFileDirectory {
        let value = try await projectFiles(path: folder.path(session: session), access: access) {
            PhoneFileDirectory.offered($0, session: session)
        }
        return try PhoneFileDirectory(value, session: session, folder: folder)
    }
    public func findProjectFiles(session: String, query: String, access: NativeFileAccess) async throws -> PhoneFileMatches {
        guard LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}"), !query.isEmpty, query.utf16.count <= 512 else { throw NativeFailure.invalidRecord }
        let body = try NativeJSON.object(["q": .string(query)]).encoded()
        let value = try await projectFiles(path: "/link/api/tasks/" + session + "/files/search", body: body, access: access) {
            PhoneFileDirectory.offered($0, session: session, feature: .search)
        }
        return try PhoneFileMatches(value)
    }
    public func findMentionFiles(_ query: String, in scope: PhoneMentionScope, access: NativeFileAccess) async throws -> PhoneFileMatches {
        guard query.utf16.count <= 512 else { throw NativeFailure.invalidRecord }
        var fields: [String: NativeJSON] = ["q": .string(query), "limit": .number(30)]
        let path: String
        switch scope {
        case let .session(id): path = "/link/api/tasks/" + id + "/files/search"
        case let .project(id, harness):
            path = "/link/api/workspaces/" + id + "/files/search"
            fields["harnessId"] = .string(harness)
        }
        let value = try await projectFiles(path: path, body: NativeJSON.object(fields).encoded(), access: access, offered: scope.offered)
        return try PhoneFileMatches(value, forMentions: true)
    }
    private func projectFiles(path: String, body: Data? = nil, access: NativeFileAccess, previous: NativeJSON? = nil, offered: (NativeJSON) -> Bool) async throws -> NativeJSON {
        guard offered(metadata) else { throw NativeFailure.forbidden }
        let device = metadata["device"], instance = self.instance
        let headers = previous.flatMap(PhoneProject.tag).map { ["if-none-match": $0] } ?? [:]
        let value = try await getJSON(path, body: true, on: access.transport, post: body, access: access,
                                      headers: headers, notModified: previous)
        try Task.checkCancellation()
        guard installedTransport === access.transport, access.transport.valid, self.instance == instance,
              offered(metadata),
              ["id", "status", "scopes", "dataScope"].allSatisfy({ metadata["device"][$0] == device[$0] }) else {
            throw NativeReadFailure.bodyAccessChanged
        }
        return value
    }
    private func getJSON(_ path: String, body: Bool, on expectedTransport: NativeTransportEpoch?, post: Data? = nil, access: NativeFileAccess? = nil, headers: [String: String] = [:], notModified: NativeJSON? = nil) async throws -> NativeJSON {
        let (connection, current) = try transport()
        if let expectedTransport, expectedTransport !== installedTransport || !expectedTransport.valid { throw CancellationError() }
        let lease = await verification.currentLease()
        try access?.check(installedTransport, window: lease)
        if body { guard let lease else { throw NativeFailure.expired }; try lease.requireValid() }
        let response = try await connection.request(post == nil ? .get : .post, path: path, body: post, headers: headers)
        guard epoch == current else { throw NativeFailure.unavailable }
        if body { try lease?.requireValid() }
        if response.status == 304, let notModified, response.headers["etag"] == headers["if-none-match"] { return notModified }
        guard response.status == 200 else {
            if response.status == 503, (try? NativeJSON.decode(response.body))?["error"].string == "agent-write-unknown" {
                throw NativeReadFailure.agentWriteUnknown
            }
            if response.status == 408 || response.status >= 500 { throw NativeReadFailure.failed }
            throw await responseFailure(response, lease: lease)
        }
        return try NativeJSON.decode(response.body)
    }
    /** Task content uses the existing lease, including delivery's read-only POST. */
    public func readWork(_ read: PhoneWorkRead, on expectedTransport: NativeTransportEpoch) async throws -> NativeJSON {
        guard expectedTransport === installedTransport, expectedTransport.valid else { throw CancellationError() }
        let request = try read.request()
        let (connection, current) = try transport()
        guard PhoneWorkItems.supported(metadata) else { throw NativeFailure.unsupported }
        let device = metadata["device"], instance = self.instance
        guard device["status"].string == "active", device["scopes"].array.contains(.string("view")),
              !read.fileScope || PhoneWorkItems.canReadFiles(metadata) else { throw NativeFailure.forbidden }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        func check() throws {
            try Task.checkCancellation()
            guard epoch == current, expectedTransport.valid else { throw CancellationError() }
            guard self.instance == instance else { throw NativeFailure.unavailable }
            try lease.requireValid()
            let latest = metadata["device"]
            guard ["id", "status", "scopes", "dataScope"].allSatisfy({ latest[$0] == device[$0] }),
                  PhoneWorkItems.supported(metadata),
                  read.sessionIds.allSatisfy({ PhoneWorkItems.sourceVisibility(metadata, sessionId: $0) == .readable }) else {
                throw NativeReadFailure.bodyAccessChanged
            }
        }
        try check()
        let response = try await connection.request(request.method, path: request.path, body: request.body, timeoutSeconds: request.timeout)
        try check()
        if response.status == 404 {
            let code = (try? NativeJSON.decode(response.body))?["error"].string
            switch code {
            case "item-not-found": throw PhoneWorkReadFailure.itemMissing
            case "proposal-not-found": throw PhoneWorkReadFailure.proposalMissing
            case "post-not-found", "post-page-not-found": throw PhoneWorkReadFailure.postMissing
            case "post-reply-not-found": throw PhoneWorkReadFailure.replyMissing
            case "pr-check-not-found": throw PhoneWorkReadFailure.checkChanged
            default: break
            }
        }
        guard response.status == 200 else {
            if response.status == 408 || response.status >= 500 { throw NativeReadFailure.failed }
            throw await responseFailure(response, lease: lease)
        }
        let value = try NativeJSON.decode(response.body)
        if case let .decisionSource(id) = read {
            guard value["summary"]["id"].string == id, value["sync"]["instanceId"].string == instance,
                  value["sync"]["revision"].integer != nil else { throw NativeFailure.invalidRecord }
        }
        return value
    }
    public func resolveFile(sessionId: String, reference: String, rootId: String?, access: NativeFileAccess? = nil) async throws -> NativeJSON {
        try await resolveFiles(sessionId: sessionId, references: [reference], rootId: rootId, access: access)
    }
    /** Only the requested names confirmed by the Host leave the resolver; file handles are not retained in prose. */
    public func knownFileReferences(sessionId: String, references: [String], access: NativeFileAccess) async throws -> [String] {
        let device = metadata["device"]
        guard PhoneWorkItems.canReadFiles(metadata), PhoneSessions.mayReadBody(snapshot: metadata, sessionId: sessionId) else { throw NativeFailure.forbidden }
        let response = try await resolveFiles(sessionId: sessionId, references: references, rootId: nil, access: access)
        let window = await verification.currentLease()
        try access.check(installedTransport, window: window)
        guard ["id", "status", "dataScope", "scopes"].allSatisfy({ metadata["device"][$0] == device[$0] }),
              PhoneSessions.mayReadBody(snapshot: metadata, sessionId: sessionId) else { throw NativeReadFailure.bodyAccessChanged }
        let requested = Set(references.map { Data($0.utf8) })
        return response["files"].array.compactMap { row in
            guard row["status"].string == "ok", let input = row["input"].string, requested.contains(Data(input.utf8)) else { return nil }
            return input
        }
    }
    public func resolveFiles(sessionId: String, references: [String], rootId: String? = nil, access: NativeFileAccess? = nil) async throws -> NativeJSON {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), (1...64).contains(references.count),
              references.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 4096 }) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try access?.check(installedTransport, window: lease)
        var fields: [String: NativeJSON] = ["paths": .array(references.map(NativeJSON.string))]
        if let rootId {
            guard LinkBytes.matches(rootId, "[A-Za-z0-9_-]{1,32}") else { throw NativeFailure.invalidRecord }; fields["rootId"] = .string(rootId)
        }
        let response = try await connection.request(.post, path: "/link/api/tasks/\(sessionId)/files/resolve", body: NativeJSON.object(fields).encoded())
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }; try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }
    /** `attachment`: a handle from `resolveAttachment`, read from the attachment content route, never through a bulk companion. */
    public func fileBytes(handle: String, etag: String, offset: Int, count: Int, explicitOpen: Bool = false, attachment: Bool = false, access: NativeFileAccess? = nil,
        progress: (@Sendable (Int, Int) -> Void)? = nil) async throws -> Data {
        guard LinkBytes.matches(handle, "[A-Za-z0-9_-]{22}"), LinkBytes.matches(etag, "\"[a-f0-9]{32}\""),
              offset >= 0, offset <= 8_388_608, count > 0, count <= 1_048_576 else { throw NativeFailure.invalidRecord }
        let (primary, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        try access?.check(installedTransport, window: lease)
        // The device has one bulk slot on the Host: while an upload or another bulk read holds it, fall back to the control connection.
        // Reuse an already-open companion for tail slices smaller than 128 KiB instead of falling back to the 40 ms control lane.
        let reuseCompanion = bulk?.handle == handle && bulk?.etag == etag && bulk?.attachment == attachment && (bulk?.until.timeIntervalSinceNow ?? 0) > 2
        let bulkFeatureSupported = attachment
            ? (metadata["catalog"]["features"]["nativeBulk"].bool && metadata["catalog"]["features"]["nativeBulkAttachment"].bool)
            : metadata["catalog"]["features"]["nativeBulk"].bool
        let useBulk = explicitOpen && primary.usesRelay && (count >= 131_072 || reuseCompanion)
            && bulkFeatureSupported
            && uploadLane == nil && uploadRun == nil && !bulkBusy
        if !useBulk {
            return try await readFile(connection: primary, handle: handle, etag: etag, offset: offset, count: count,
                epoch: current, lease: lease, attachment: attachment, progress: progress)
        }
        bulkBusy = true
        let operation = Task { try await self.readBulk(handle: handle, etag: etag, offset: offset, count: count,
            epoch: current, lease: lease, attachment: attachment, progress: progress) }
        bulkRun = operation
        defer { bulkRun = nil; bulkBusy = false }
        return try await withTaskCancellationHandler { try await operation.value } onCancel: { operation.cancel() }
    }
    private func readBulk(handle: String, etag: String, offset: Int, count: Int, epoch current: UUID, lease: BodyLease, attachment: Bool = false,
        progress: (@Sendable (Int, Int) -> Void)?) async throws -> Data {
        do {
            let connection = try await companion(handle: handle, etag: etag, minimum: offset + count, epoch: current, lease: lease, attachment: attachment)
            let result: Data
            if metadata["catalog"]["features"]["nativeBulkStream"].bool, let bulk, bulk.connection === connection {
                result = try await connection.fileRange(handle: handle, etag: etag, offset: offset, count: count, total: bulk.size, lease: lease, attachment: attachment, progress: progress)
                try Task.checkCancellation(); try lease.requireValid()
                guard epoch == current else { throw NativeFailure.unavailable }
            } else {
                result = try await readFile(connection: connection, handle: handle, etag: etag, offset: offset, count: count,
                    epoch: current, lease: lease, attachment: attachment, progress: progress)
            }
            coverCompanion()
            return result
        } catch { await closeCompanion(); if Task.isCancelled { throw CancellationError() }; throw error }
    }
    private func companion(handle: String, etag: String, minimum: Int, epoch current: UUID, lease: BodyLease, attachment: Bool = false) async throws -> NativeHTTPConnection {
        await bulkClosing?.value
        bulkCover?.cancel(); bulkCover = nil
        // The Host ends a companion at its content window, after 15 s without progress, or after 10 minutes.
        if let bulk, bulk.handle == handle, bulk.etag == etag, bulk.attachment == attachment, bulk.until.timeIntervalSinceNow > 2, !(await bulk.connection.isClosed()) {
            try lease.requireValid(); guard epoch == current else { throw NativeFailure.unavailable }; return bulk.connection
        }
        await closeCompanion()
        guard let reopen else { throw NativeFailure.unavailable }
        let desiredPaddingMode = paddingMode
        let next = try await NativeHTTPConnection.$defaultPaddingMode.withValue(desiredPaddingMode) {
            try await NativeHTTPConnection.$fileTransferBuffer.withValue(true) { try await reopen() }
        }
        do {
            guard next.usesRelay, epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
            let original = try await verification.attachCompanion(on: next)
            try original.requireValid(); try lease.requireValid()
            guard epoch == current else { throw NativeFailure.unavailable }
            var bodyFields: [String: NativeJSON] = [
                "handle": .string(handle), "etag": .string(etag), "requestId": .string(UUID().uuidString),
            ]
            if attachment { bodyFields["attachment"] = .bool(true) }
            let response = try await next.request(.post, path: "/link/api/native/bulk", body: NativeJSON.object(bodyFields).encoded())
            guard response.status == 200, epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
            try lease.requireValid()
            let value = try NativeJSON.decode(response.body)
            guard Set(value.object.keys) == Set(["size", "expiresAt"]), let size = value["size"].integer,
                  size >= max(131_072, minimum), let expiry = value["expiresAt"].string,
                  let until = Self.bulkDate(expiry), until > Date(),
                  until <= lease.verifiedUntil, until.timeIntervalSinceNow <= 600 else { throw NativeFailure.invalidRecord }
            guard size <= 8_388_608 else { throw NativeFailure.invalidRecord }
            try await next.enableBulk { lease.valid }
            bulk = (next, handle, etag, attachment, Int(size), until)
            return next
        } catch { await next.close(); throw error }
    }
    private static func bulkDate(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: value)
    }
    /**
     * The Host pads a companion's total to its size bucket once it has been quiet for a second, so the companion closes
     * only after two quiet seconds on its downlink, and at most 15 s after the read.
     */
    private func coverCompanion() {
        guard let bulk else { return }
        let connection = bulk.connection, end = ContinuousClock.now.advanced(by: .seconds(15))
        bulkCover?.cancel()
        bulkCover = Task {
            do {
                while ContinuousClock.now < end {
                    try await Task.sleep(for: .milliseconds(250)); try Task.checkCancellation()
                    guard let idle = await connection.inboundIdleMs(), idle < 2000 else { break }
                }
                try Task.checkCancellation()
            } catch { return }
            await self.closeCompanion(ifSame: connection)
        }
    }
    private func closeCompanion(ifSame connection: NativeHTTPConnection) async {
        guard bulk?.connection === connection else { return }; await closeCompanion()
    }
    private func readFile(connection: NativeHTTPConnection, handle: String, etag: String, offset: Int, count: Int,
        epoch current: UUID, lease: BodyLease, attachment: Bool = false, progress: (@Sendable (Int, Int) -> Void)?) async throws -> Data {
        // The first bounded block can render before the rest. At most four independently checked ranges are in flight;
        // 64 KiB ranges also fit inside the 15 s post-cancel small-cell protection window on a Relay control connection.
        let first = min(16_384, count)
        let initial = try await fileChunk(connection: connection, handle: handle, etag: etag, start: offset, amount: first, epoch: current, lease: lease, attachment: attachment)
        let total = initial.1
        guard total >= offset + count else { throw NativeFailure.invalidRecord }
        var result = initial.0, received = first
        progress?(received, count)
        var ranges: [(Int, Int)] = [], at = first
        while at < count { let amount = min(65_536, count - at); ranges.append((offset + at, amount)); at += amount }
        try await withThrowingTaskGroup(of: (Int, Data).self) { group in
            var next = 0, completed: [Int: Data] = [:], append = 0
            func enqueue(_ index: Int) {
                let range = ranges[index]
                group.addTask {
                    let chunk = try await self.fileChunk(connection: connection, handle: handle, etag: etag,
                        start: range.0, amount: range.1, epoch: current, lease: lease, attachment: attachment)
                    guard chunk.1 == total else { throw NativeFailure.invalidRecord }; return (index, chunk.0)
                }
            }
            while next < min(4, ranges.count) { enqueue(next); next += 1 }
            while let (index, chunk) = try await group.next() {
                try Task.checkCancellation(); try lease.requireValid()
                guard epoch == current else { throw NativeFailure.unavailable }
                completed[index] = chunk; received += chunk.count; progress?(received, count)
                while let bytes = completed.removeValue(forKey: append) { result.append(bytes); append += 1 }
                if next < ranges.count { enqueue(next); next += 1 }
            }
        }
        try Task.checkCancellation(); try lease.requireValid()
        guard epoch == current, result.count == count else { throw NativeFailure.unavailable }; return result
    }
    private final class BulkWholeProgress: @unchecked Sendable {
        private let lock = NSLock()
        private var perSlice: [Int]
        private let size: Int
        private let report: (@Sendable (Int, Int) -> Void)?
        init(count: Int, size: Int, report: (@Sendable (Int, Int) -> Void)?) {
            perSlice = Array(repeating: 0, count: count); self.size = size; self.report = report
        }
        func update(slice idx: Int, done: Int) {
            let totalDone = lock.withLock { () -> Int in
                perSlice[idx] = max(perSlice[idx], done)
                return perSlice.reduce(0, +)
            }
            report?(min(totalDone, size), size)
        }
    }
    private func readBulkWhole(handle: String, etag: String, size: Int, epoch current: UUID, lease: BodyLease, attachment: Bool = false,
        progress: (@Sendable (Int, Int) -> Void)?) async throws -> Data {
        do {
            let connection = try await companion(handle: handle, etag: etag, minimum: size, epoch: current, lease: lease, attachment: attachment)
            guard let activeBulk = bulk, activeBulk.connection === connection else { throw NativeFailure.unavailable }
            var slices: [(Int, Int)] = [], at = 0
            while at < size { let amount = min(1_048_576, size - at); slices.append((at, amount)); at += amount }
            var parts = Array(repeating: Data(), count: slices.count)
            let tracker = BulkWholeProgress(count: slices.count, size: size, report: progress)
            try await withThrowingTaskGroup(of: (Int, Data).self) { group in
                var next = 0
                func enqueue(_ idx: Int) {
                    let slice = slices[idx]
                    group.addTask {
                        let bytes = try await connection.fileRange(handle: handle, etag: etag, offset: slice.0, count: slice.1,
                            total: activeBulk.size, lease: lease, attachment: attachment) { done, _ in
                            tracker.update(slice: idx, done: done)
                        }
                        return (idx, bytes)
                    }
                }
                while next < min(4, slices.count) { enqueue(next); next += 1 }
                while let (idx, bytes) = try await group.next() {
                    try Task.checkCancellation(); try lease.requireValid()
                    guard epoch == current else { throw NativeFailure.unavailable }
                    parts[idx] = bytes
                    if next < slices.count { enqueue(next); next += 1 }
                }
            }
            coverCompanion()
            var out = Data()
            out.reserveCapacity(size)
            for part in parts { out.append(part) }
            guard out.count == size else { throw NativeFailure.unavailable }
            return out
        } catch { await closeCompanion(); if Task.isCancelled { throw CancellationError() }; throw error }
    }
    /** Reads up to 8 MiB of a file/attachment: single 1 MiB GETs pipelined up to 4-way on Direct LAN or bulk Relay companions. */
    public func fileWholeBytes(handle: String, etag: String, size: Int, explicitOpen: Bool = false, attachment: Bool = false,
        access: NativeFileAccess? = nil, progress: (@Sendable (Int, Int) -> Void)? = nil) async throws -> Data {
        guard LinkBytes.matches(handle, "[A-Za-z0-9_-]{22}"), LinkBytes.matches(etag, "\"[a-f0-9]{32}\""),
              size > 0, size <= 8_388_608 else { throw NativeFailure.invalidRecord }
        let (primary, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        try access?.check(installedTransport, window: lease)
        if primary.usesRelay {
            let bulkFeatureSupported = attachment
                ? (metadata["catalog"]["features"]["nativeBulk"].bool && metadata["catalog"]["features"]["nativeBulkAttachment"].bool)
                : metadata["catalog"]["features"]["nativeBulk"].bool
            let canPipelineBulk = explicitOpen && size > 1_048_576
                && bulkFeatureSupported
                && metadata["catalog"]["features"]["nativeBulkStream"].bool
                && uploadLane == nil && uploadRun == nil && !bulkBusy
            if canPipelineBulk {
                bulkBusy = true
                let operation = Task { try await self.readBulkWhole(handle: handle, etag: etag, size: size,
                    epoch: current, lease: lease, attachment: attachment, progress: progress) }
                bulkRun = operation
                defer { bulkRun = nil; bulkBusy = false }
                return try await withTaskCancellationHandler { try await operation.value } onCancel: { operation.cancel() }
            }
            var data = Data()
            data.reserveCapacity(size)
            while data.count < size {
                try Task.checkCancellation(); try lease.requireValid()
                let offset = data.count, count = min(1_048_576, size - offset)
                data.append(try await fileBytes(handle: handle, etag: etag, offset: offset, count: count,
                    explicitOpen: explicitOpen, attachment: attachment, access: access) { done, _ in
                    progress?(offset + done, size)
                })
            }
            return data
        }
        if size <= 1_048_576 {
            let whole = try await fileChunk(connection: primary, handle: handle, etag: etag, start: 0, amount: size,
                epoch: current, lease: lease, attachment: attachment)
            guard whole.1 >= size, whole.0.count == size else { throw NativeFailure.invalidRecord }
            progress?(size, size)
            return whole.0
        }
        var slices: [(Int, Int)] = [], at = 0
        while at < size { let amount = min(1_048_576, size - at); slices.append((at, amount)); at += amount }
        var parts = Array(repeating: Data(), count: slices.count)
        var doneTotal = 0, expectedTotal: Int?
        try await withThrowingTaskGroup(of: (Int, Data, Int).self) { group in
            var next = 0
            func enqueue(_ idx: Int) {
                let slice = slices[idx]
                group.addTask {
                    let chunk = try await self.fileChunk(connection: primary, handle: handle, etag: etag, start: slice.0,
                        amount: slice.1, epoch: current, lease: lease, attachment: attachment)
                    return (idx, chunk.0, chunk.1)
                }
            }
            while next < min(4, slices.count) { enqueue(next); next += 1 }
            while let (idx, bytes, total) = try await group.next() {
                try Task.checkCancellation(); try lease.requireValid()
                guard epoch == current, total >= size else { throw NativeFailure.invalidRecord }
                if let expectedTotal { guard expectedTotal == total else { throw NativeFailure.invalidRecord } }
                else { expectedTotal = total }
                parts[idx] = bytes
                doneTotal += bytes.count
                progress?(doneTotal, size)
                if next < slices.count { enqueue(next); next += 1 }
            }
        }
        var out = Data()
        out.reserveCapacity(size)
        for part in parts { out.append(part) }
        guard out.count == size else { throw NativeFailure.unavailable }
        return out
    }
    /** Requests a Host-generated EXIF-stripped JPEG thumbnail (`variant=thumb&max=<maxPixels>`) in a single GET; returns nil if unsupported. */
    public func fileThumbnail(handle: String, etag: String, maxPixels: Int, attachment: Bool = false, access: NativeFileAccess? = nil) async throws -> Data? {
        guard LinkBytes.matches(handle, "[A-Za-z0-9_-]{22}"), LinkBytes.matches(etag, "\"[a-f0-9]{32}\""),
              [360, 960, 1600].contains(maxPixels) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        try access?.check(installedTransport, window: lease)
        let base = attachment ? "/link/api/attachments/" + handle + "/content" : "/link/api/files/" + handle
        let path = "\(base)?variant=thumb&max=\(maxPixels)"
        let response = try await connection.request(.get, path: path, headers: ["if-match": etag], maximum: 1_048_576)
        try Task.checkCancellation(); try lease.requireValid()
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200, !response.body.isEmpty,
              let ct = response.headers["content-type"]?.lowercased(),
              ct.hasPrefix("image/jpeg") || ct.hasPrefix("image/webp") || ct.hasPrefix("image/png") else { return nil }
        return response.body
    }
    /** Encrypted LRU asset cache lookup/store (thumbnails, avatars) strictly bound to a live content lease. */
    public func cachedAsset(name: String, lease: BodyLease) async -> Data? {
        guard lease.valid else { return nil }
        return try? await vault.asset(name: name, lease: lease)
    }
    public func storeCachedAsset(_ data: Data, name: String, lease: BodyLease) async {
        guard lease.valid else { return }
        try? await vault.storeAsset(data, name: name, lease: lease)
    }
    private func fileChunk(connection: NativeHTTPConnection, handle: String, etag: String, start: Int, amount: Int,
        epoch current: UUID, lease: BodyLease, attachment: Bool = false) async throws -> (Data, Int) {
        try Task.checkCancellation(); try lease.requireValid()
        guard epoch == current else { throw NativeFailure.unavailable }
        let response = try await connection.request(.get, path: attachment ? "/link/api/attachments/" + handle + "/content" : "/link/api/files/" + handle,
            headers: ["if-match": etag, "range": "bytes=\(start)-\(start + amount - 1)"], maximum: max(amount, 8192))
        try Task.checkCancellation(); try lease.requireValid()
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 206 else { throw await responseFailure(response, lease: lease) }
        guard response.headers["etag"] == etag, let range = response.headers["content-range"],
              LinkBytes.matches(range, "bytes \(start)-\(start + amount - 1)/[0-9]+"), response.body.count == amount,
              let size = range.split(separator: "/").last.flatMap({ Int($0) }), size >= start + amount else { throw NativeFailure.invalidRecord }
        return (response.body, size)
    }
    /** What this composer's Harness and model take; inside a body window, as every other read of a session's setup. */
    public func attachmentCapabilities(selection: NativeJSON, sessionId: String?) async throws -> PhoneAttachCaps {
        if let sessionId { guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord } }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        let body = try NativeJSON.object(PhoneAttachments.context(selection: selection, sessionId: sessionId)).encoded()
        let response = try await connection.request(.post, path: "/link/api/attachments/capabilities", body: body, maximum: 65_536)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        guard let caps = PhoneAttachCaps.parse(try NativeJSON.decode(response.body)) else { throw NativeFailure.invalidRecord }
        return caps
    }
    /**
     * One attachment's bytes, one at a time. The Host keeps an upload by device and requestId, so a retry of the same
     * bytes after an unknown answer gets the same attachment; nothing here retries by itself. A refusal comes back as the
     * Host's own code and words. A file larger than one stream goes in parts (`uploadInParts`). The bytes are read from
     * the row's staged file, at most one stream's worth at a time.
     */
    public func uploadAttachment(_ draft: PhoneAttachDraft, selection: NativeJSON, sessionId: String?,
        progress: (@Sendable (Int, Int) -> Void)? = nil, started: (@Sendable (String) -> Void)? = nil) async throws -> NativeJSON {
        guard LinkBytes.matches(draft.requestId, "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"),
              (1...PhoneAttachments.largestFile).contains(draft.size) else { throw NativeFailure.invalidRecord }
        if let sessionId { guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord } }
        guard let file = draft.file, file.size == draft.size else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        if draft.size > PhoneAttachments.streamBytes
            || (connection.usesRelay && draft.size >= 131_072 && metadata["catalog"]["features"]["nativeBulkUpload"].bool) {
            return try await uploadInParts(draft, selection: selection, sessionId: sessionId, progress: progress, started: started)
        }
        let header = try PhoneAttachments.header(draft, selection: selection, sessionId: sessionId)
        guard !uploading else { throw NativeFailure.busy }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        uploading = true; defer { uploading = false }
        let body = try PhoneAttachStage.read(file, offset: 0, count: draft.size)
        let response = try await connection.upload(metadata: header, body: body, lease: lease, timeoutSeconds: 60, progress: progress)
        // A path replacement leaves this upload unknown; the same requestId tells the Host it is the same one.
        guard epoch == current else { throw NativeFailure.resultUnknown }
        if response.status == 201 {
            guard let ref = try? NativeJSON.decode(response.body)["attachment"], PhoneAttachments.validRef(ref) else { throw NativeFailure.resultUnknown }
            return ref
        }
        if response.status == 408 || response.status >= 500 { throw NativeFailure.resultUnknown }
        let failure = await responseFailure(response, lease: lease)
        if failure != .expired, let refusal = NativeHostRefusal.parse(status: response.status, body: response.body) { throw refusal }
        throw failure
    }
    /**
     * A file larger than one stream, in parts of 1 MiB, each its own stream with the same per-chunk checks. The start
     * names the request, so starting again after an unknown answer finds the same upload on the Host and sends only the
     * parts its bitmap lacks; a part it has is not sent again. Over a relay, when the Host offers it, the parts go on a
     * bulk upload companion at network speed, four in flight; otherwise one at a time on this connection. Cancel closes
     * the parts' streams and the companion, waits for them, then aborts the upload on the Host; a path round, lock or
     * revocation stops it the same way but keeps the Host's parts and leaves the answer unknown. The start itself is not
     * cut off by a cancel: its answer names the upload, which is then aborted. `started` hears the upload's ID, so a row
     * removed later can abort it too.
     */
    private func uploadInParts(_ draft: PhoneAttachDraft, selection: NativeJSON, sessionId: String?,
        progress: (@Sendable (Int, Int) -> Void)?, started report: (@Sendable (String) -> Void)?) async throws -> NativeJSON {
        let start = try PhoneAttachments.uploadStart(draft, selection: selection, sessionId: sessionId)
        guard let file = draft.file else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard !uploading else { throw NativeFailure.busy }
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        uploading = true; defer { uploading = false }
        let bulk = connection.usesRelay && metadata["catalog"]["features"]["nativeBulkUpload"].bool
        uploadInterrupted = false
        let operation = Task { try await self.sendParts(draft, start: start, file: file, connection: connection, epoch: current,
            lease: lease, bulk: bulk, progress: progress, report: report) }
        uploadRun = operation
        defer { uploadRun = nil }
        return try await withTaskCancellationHandler { try await operation.value } onCancel: { operation.cancel() }
    }
    private func sendParts(_ draft: PhoneAttachDraft, start: Data, file: PhoneStagedFile, connection: NativeHTTPConnection,
        epoch current: UUID, lease: BodyLease, bulk: Bool, progress: (@Sendable (Int, Int) -> Void)?,
        report: (@Sendable (String) -> Void)?) async throws -> NativeJSON {
        var started: String?
        let tracker = PhoneUploadProgress(total: draft.size, report: progress)
        do {
            for _ in 0..<2 {
                // Outside this task, so a cancel meanwhile still hears which upload the Host began.
                let begun = try await Task { try await connection.request(.post, path: "/link/api/attachments/uploads", body: start, maximum: 65_536) }.value
                guard epoch == current else { throw NativeFailure.resultUnknown }
                guard begun.status == 201 else { throw await uploadFailure(begun, lease: lease) }
                guard var upload = PhoneAttachUpload.parse(try NativeJSON.decode(begun.body), size: draft.size) else { throw NativeFailure.resultUnknown }
                if let ref = upload.attachment { return ref }
                started = upload.id
                report?(upload.id)
                try Task.checkCancellation()
                let base = "/link/api/attachments/uploads/" + upload.id
                var steps = 0, laneRetryAt: ContinuousClock.Instant?
                parts: while true {
                    steps += 1
                    guard steps <= upload.parts * 2 + 4 else { throw NativeFailure.resultUnknown }
                    tracker.confirm(upload.received)
                    if upload.missing.isEmpty {
                        var fields: [String: NativeJSON] = [:]
                        if draft.secretAcknowledged { fields["secretAcknowledged"] = .bool(true) }
                        let done = try await connection.request(.post, path: base + "/complete", body: try NativeJSON.object(fields).encoded(),
                            maximum: 65_536, timeoutSeconds: 60)
                        guard epoch == current else { throw NativeFailure.resultUnknown }
                        if done.status == 201 {
                            guard let ref = try? NativeJSON.decode(done.body)["attachment"], PhoneAttachments.validRef(ref) else { throw NativeFailure.resultUnknown }
                            return ref
                        }
                        // The Host lacks a part after all: its progress says which.
                        let refusal = NativeHostRefusal.parse(status: done.status, body: done.body)
                        if refusal?.code == "attachment-incomplete" { upload = try await uploadStatus(connection, upload, size: draft.size, epoch: current, lease: lease); continue parts }
                        if refusal?.code == "upload-missing" { started = nil; break parts }
                        throw await uploadFailure(done, lease: lease)
                    }
                    // Over a relay the companion carries the parts. If it cannot open (an explicit read holds the
                    // device's bulk slot, or the Host has not freed it yet), one part goes here and the companion is
                    // tried again a few seconds on.
                    var lane = connection, width = 1, round = Int.max
                    if bulk, laneRetryAt.map({ ContinuousClock.now >= $0 }) ?? true {
                        if let (companion, fresh) = try await openUploadLane(upload.id, requestId: draft.requestId, epoch: current, lease: lease) {
                            lane = companion; width = PhoneAttachments.partsInFlight; laneRetryAt = nil
                            // Skip the extra progress GET on step 1 of a brand-new upload (the Host just reported received == []).
                            if fresh && !(steps == 1 && upload.received.isEmpty) {
                                upload = try await uploadStatus(companion, upload, size: draft.size, epoch: current, lease: lease)
                                if let ref = upload.attachment { coverUploadLane(); return ref }
                                tracker.confirm(upload.received)
                                if upload.missing.isEmpty { coverUploadLane(); continue parts }
                            }
                        } else { laneRetryAt = ContinuousClock.now.advanced(by: PhoneAttachments.laneRetry) }
                    }
                    if bulk, lane === connection { round = 1 }
                    let outcome = try await sendMissing(upload, lane: lane, width: width, round: round, file: file, base: base,
                        size: draft.size, epoch: current, lease: lease, tracker: tracker)
                    switch outcome {
                    case let .view(parsed):
                        if let ref = parsed.attachment { coverUploadLane(); return ref }
                        guard parsed.id == upload.id else { throw NativeFailure.resultUnknown }
                        upload = parsed
                        if upload.missing.isEmpty { coverUploadLane() }
                    case .order: upload = try await uploadStatus(connection, upload, size: draft.size, epoch: current, lease: lease)
                    // Expired on the Host meanwhile: start once more, from the first part.
                    case .missing: started = nil; tracker.restart(); await closeUploadLane(); break parts
                    }
                }
            }
            throw NativeFailure.resultUnknown
        } catch {
            await closeUploadLane()
            if Task.isCancelled {
                if uploadInterrupted { throw NativeFailure.resultUnknown }
                if let started { await abortUpload(connection, started) }
                throw CancellationError()
            }
            throw error
        }
    }
    private enum PartsOutcome { case view(PhoneAttachUpload), order, missing }
    /**
     * The missing parts, at most `width` in flight, `round` in all, and each within four places of the first missing one,
     * read from the staged file one stream's worth at a time. The last answer that names the upload wins; a refusal of order or a
     * missing upload ends the round, and any other refusal or failure ends the upload.
     */
    private func sendMissing(_ upload: PhoneAttachUpload, lane: NativeHTTPConnection, width: Int, round: Int, file: PhoneStagedFile,
        base: String, size: Int, epoch current: UUID, lease: BodyLease, tracker: PhoneUploadProgress) async throws -> PartsOutcome {
        var pending = Array(upload.missing.prefix(round)), confirmed = upload.received, latest = upload
        func lowest() -> Int { (0..<upload.parts).first { !confirmed.contains($0) } ?? upload.parts }
        return try await withThrowingTaskGroup(of: (Int, NativeHTTPResponse).self) { group in
            var running = 0
            func fill() throws {
                while running < width, let index = pending.first, index < lowest() + PhoneAttachments.partsInFlight {
                    try Task.checkCancellation(); try lease.requireValid()
                    guard epoch == current else { throw NativeFailure.resultUnknown }
                    pending.removeFirst(); running += 1
                    let offset = index * PhoneAttachments.streamBytes, end = min(offset + PhoneAttachments.streamBytes, size)
                    let body = try PhoneAttachStage.read(file, offset: offset, count: end - offset)
                    group.addTask {
                        (index, try await lane.upload(metadata: nil, part: base + "/parts/\(index)", body: body, lease: lease, timeoutSeconds: 60) { done, _ in
                            tracker.sending(index, done)
                        })
                    }
                }
            }
            try fill()
            while let (index, response) = try await group.next() {
                running -= 1
                guard epoch == current else { throw NativeFailure.resultUnknown }
                if response.status == 200 {
                    guard let parsed = PhoneAttachUpload.parse(try NativeJSON.decode(response.body), size: size) else { throw NativeFailure.resultUnknown }
                    if parsed.attachment != nil { group.cancelAll(); return .view(parsed) }
                    guard parsed.id == upload.id, parsed.received.contains(index) else { throw NativeFailure.resultUnknown }
                    confirmed.formUnion(parsed.received); latest = parsed; latest.received = confirmed
                    tracker.confirm(confirmed, publish: true)
                    try fill()
                    continue
                }
                let refusal = NativeHostRefusal.parse(status: response.status, body: response.body)
                if refusal?.code == "upload-part-order" { group.cancelAll(); return .order }
                if refusal?.code == "upload-missing" { group.cancelAll(); return .missing }
                throw await uploadFailure(response, lease: lease)
            }
            return .view(latest)
        }
    }
    /** The Host's progress of this upload, asked on the control connection. */
    private func uploadStatus(_ connection: NativeHTTPConnection, _ upload: PhoneAttachUpload, size: Int, epoch current: UUID,
        lease: BodyLease) async throws -> PhoneAttachUpload {
        let response = try await connection.request(.get, path: "/link/api/attachments/uploads/" + upload.id, maximum: 65_536)
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard response.status == 200 else { throw await uploadFailure(response, lease: lease) }
        guard let parsed = PhoneAttachUpload.parse(try NativeJSON.decode(response.body), size: size), parsed.id == upload.id || parsed.attachment != nil
        else { throw NativeFailure.resultUnknown }
        return parsed
    }
    /**
     * The upload's bulk companion: a new relay connection with the same identity that resumes this window and asks the
     * Host to narrow it to this upload, then sends unclocked past its cover. Nil when it cannot be had now (an explicit
     * read holds the slot, or the Host refused): the parts then go on the control connection.
     */
    private func openUploadLane(_ id: String, requestId: String, epoch current: UUID, lease: BodyLease) async throws -> (NativeHTTPConnection, fresh: Bool)? {
        await uploadClosing?.value
        if let lane = uploadLane, lane.id == id, lane.until.timeIntervalSinceNow > 2, !(await lane.connection.isClosed()) {
            uploadCover?.cancel(); uploadCover = nil
            return (lane.connection, false)
        }
        await closeUploadLane()
        guard !bulkBusy, bulkRun == nil, let reopen else { return nil }
        // One slot per device: a download companion still in its cover goes first.
        await closeCompanion()
        let next: NativeHTTPConnection
        let desiredPaddingMode = paddingMode
        do {
            next = try await NativeHTTPConnection.$defaultPaddingMode.withValue(desiredPaddingMode) {
                try await NativeHTTPConnection.$fileTransferBuffer.withValue(true) { try await reopen() }
            }
        }
        catch { try Task.checkCancellation(); return nil }
        do {
            guard next.usesRelay, epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
            let original = try await verification.attachCompanion(on: next)
            try original.requireValid(); try lease.requireValid()
            guard epoch == current else { throw NativeFailure.unavailable }
            let response = try await next.request(.post, path: "/link/api/native/bulk-upload", body: NativeJSON.object([
                "uploadId": .string(id), "requestId": .string(requestId),
            ]).encoded())
            guard response.status == 200, epoch == current, !Task.isCancelled else { throw NativeFailure.unavailable }
            try lease.requireValid()
            let value = try NativeJSON.decode(response.body)
            guard Set(value.object.keys) == Set(["expiresAt"]), let expiry = value["expiresAt"].string, let until = Self.bulkDate(expiry),
                  until > Date(), until <= lease.verifiedUntil, until.timeIntervalSinceNow <= 600 else { throw NativeFailure.invalidRecord }
            try await next.enableBulk { lease.valid }
            uploadLane = (next, id, until)
            return (next, true)
        } catch {
            await next.close()
            try Task.checkCancellation(); try lease.requireValid()
            guard epoch == current else { throw NativeFailure.resultUnknown }
            return nil
        }
    }
    /**
     * After the last part: the phone pads its bulk total to the size bucket once quiet for a second, and the Host its own,
     * so the companion closes once its uplink has done so and its downlink has been quiet for two seconds, at most 15 s on.
     */
    private func coverUploadLane() {
        guard let lane = uploadLane else { return }
        let connection = lane.connection, end = ContinuousClock.now.advanced(by: .seconds(15))
        uploadCover?.cancel()
        uploadCover = Task {
            do {
                while ContinuousClock.now < end {
                    try await Task.sleep(for: .milliseconds(250)); try Task.checkCancellation()
                    guard let idle = await connection.inboundIdleMs() else { break }
                    if idle >= 2000, await connection.outboundSettled() { break }
                }
                try Task.checkCancellation()
            } catch { return }
            await self.closeUploadLane(ifSame: connection)
        }
    }
    private func closeUploadLane(ifSame connection: NativeHTTPConnection) async {
        guard uploadLane?.connection === connection else { return }; await closeUploadLane()
    }
    /** Closes the upload companion and waits until it has really closed. */
    func closeUploadLane() async {
        uploadCover?.cancel(); uploadCover = nil
        if let closing = uploadClosing { await closing.value; return }
        let previous = uploadLane; uploadLane = nil
        guard let previous else { return }
        let closing = Task { await previous.connection.close() }; uploadClosing = closing
        await closing.value; uploadClosing = nil
    }
    /** Aborts this device's unfinished chunked upload on the Host (a row removed before it finished); best effort. */
    public func abortAttachmentUpload(_ id: String) async {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{22}"), let (connection, _) = try? transport() else { return }
        await abortUpload(connection, id)
    }
    /** Not under the cancelled task, so the abort itself still goes; briefly, as the parts expire on the Host anyway. */
    private func abortUpload(_ connection: NativeHTTPConnection, _ id: String) async {
        await Task { _ = try? await connection.request(.delete, path: "/link/api/attachments/uploads/" + id, maximum: 65_536, timeoutSeconds: 5) }.value
    }
    private func uploadFailure(_ response: NativeHTTPResponse, lease: BodyLease) async -> any Error {
        if response.status == 408 || response.status >= 500 { return NativeFailure.resultUnknown }
        let failure = await responseFailure(response, lease: lease)
        if failure != .expired, let refusal = NativeHostRefusal.parse(status: response.status, body: response.body) { return refusal }
        return failure
    }
    /** Drops this device's unsent upload on the Host; a draft it cannot drop expires there within the hour. */
    public func removeAttachment(_ id: String) async throws {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{22}") else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        let response = try await connection.request(.delete, path: "/link/api/attachments/" + id, maximum: 65_536)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 || response.status == 404 else { throw await responseFailure(response, lease: lease) }
    }
    /** A short-lived handle for a sent attachment's bytes, bound to this device; the same metadata a file preview reads. */
    public func resolveAttachment(_ id: String) async throws -> NativeJSON {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{22}") else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }; try lease.requireValid()
        let response = try await connection.request(.post, path: "/link/api/attachments/" + id + "/resolve", body: Data("{}".utf8), maximum: 65_536)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)["file"]
    }
    /**
     * `timeoutSeconds`: how long this write may take on the Host, at most eleven minutes (a commit's hooks). `explain`: a
     * refusal comes back as the Host's own code, words and details. `retryAnswered`: which refusals of a retry of this write
     * the Host answered from its receipt, so they settle it rather than leave it unknown.
     */
    public func submit(_ pending: NativePendingWrite, timeoutSeconds: Int64 = 15, explain: Bool = false, retryAnswered: (@Sendable (NativeHostRefusal) -> Bool)? = nil,
        on expectedTransport: NativeTransportEpoch? = nil, expectedLease: BodyLease? = nil, mustBePending: Bool = false) async throws -> NativeJSON {
        guard (1...660).contains(timeoutSeconds) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        let access = accessEpoch
        if let expectedTransport, expectedTransport !== installedTransport || !expectedTransport.valid { throw CancellationError() }
        // In flight from before the first await, so settlePending refuses it for the whole of this attempt.
        guard writes.isEmpty else { throw NativeFailure.expired }
        writes.insert(pending.requestId); defer { writes.remove(pending.requestId) }
        guard let lease = await verification.currentLease(), expectedLease?.sameWindow(as: lease) != false, let method = NativeHTTPMethod(rawValue: pending.method),
              method != .get && method != .head else { throw NativeFailure.expired }
        try lease.requireValid()
        let decoded = try NativeJSON.decode(pending.body)
        let sourceReply = PhoneSourceReply.Write(pending)
        func sameReplyAccess() -> Bool { sourceReply.map { accessEpoch == access && $0.permitted(pending, in: metadata) } ?? true }
        let follow = PhoneSessionFollows.recognizes(pending)
        if follow && !PhoneSessionFollows.valid(pending, decoded) { throw NativeFailure.invalidRecord }
        func sameFollowAccess() -> Bool {
            !follow || (accessEpoch == access && revocation == nil && installedTransport?.valid == true && PhoneSessionFollows.enabled(metadata))
        }
        let project = PhoneProject.projectId(pending)
        func sameProjectAccess() -> Bool { project == nil || (accessEpoch == access && PhoneProject.permits(pending, in: metadata)) }
        let sideQuestion = PhoneSideQuestions.recognizes(pending)
        func sameSideAccess() -> Bool { !sideQuestion || (accessEpoch == access && PhoneSideQuestions.available(metadata)) }
        let autoTeam = method == .post && decoded["autoTeam"].bool
            && (pending.path == "/link/api/tasks"
                || LinkBytes.matches(pending.path, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/prompt"))
        func sameAutoTeamAccess(retry: Bool) -> Bool {
            !autoTeam || (PhoneAutoTeam.supportedHost(metadata)
                && (decoded["autoTeamAgents"].array.isEmpty || metadata["device"]["dataScope"].string == "all")
                && (!decoded["autoTeamEdits"].bool || PhoneAutoTeam.allowsEdits(metadata, retry: retry))
                && accessEpoch == access)
        }
        let queueControl = PhoneQueueControl.action(method, pending.path)
        guard queueControl != nil || PhoneWorkChange.omitsRequestId(method, pending.path, decoded.object) || decoded["requestId"].string == pending.requestId else { throw NativeFailure.invalidRecord }
        let work = PhoneWorkChange(pending)
        if pending.path.hasPrefix("/link/api/work/proposals/"), work?.isProposalWrite != true {
            throw NativeFailure.invalidRecord
        }
        func sameWorkAccess() -> Bool {
            guard let work else { return true }
            return revocation == nil && installedTransport?.valid == true && accessEpoch == access
                && (pending.path != "/link/api/work/items" || PhoneWorkItems.supportsCreation(metadata))
                && (!work.isProposalWrite || PhoneWorkItems.supportsProposals(metadata))
        }
        func mayReadWorkAnswer() -> Bool {
            (work == nil && sourceReply == nil && project == nil && !follow) || (epoch == current && lease.valid && sameWorkAccess() && sameReplyAccess() && sameProjectAccess() && sameFollowAccess() && !Task.isCancelled)
        }
        func settledWorkAnswer(_ value: NativeJSON) async throws -> NativeJSON {
            do { try await removePending(pending.requestId) } catch { throw NativeFailure.resultUnknown }
            // The Host already settled this write. Withdrawing its private answer cannot turn it into a new retry.
            guard mayReadWorkAnswer() else { throw CancellationError() }
            return value
        }
        var index = try await pendingIndex()
        let retry = index.contains(pending.requestId)
        // A retry selected just before someone settled it cannot turn back into a first submission.
        guard !mustBePending || retry else { throw NativeFailure.changedElsewhere }
        guard sameFollowAccess(), sameProjectAccess(), sameReplyAccess(), sameSideAccess(), sameAutoTeamAccess(retry: retry) else { throw retry ? NativeFailure.resultUnknown : NativeFailure.forbidden }
        if follow && !retry && !PhoneSessionFollows.current(decoded, in: metadata) { throw NativeFailure.changedElsewhere }
        if work != nil {
            guard epoch == current, lease.valid, sameWorkAccess(), PhoneWorkItems.supported(metadata), metadata["device"]["scopes"].array.contains(.string("run")),
                  metadata["device"]["scopes"].array.contains(.string("view")) else { throw retry ? NativeFailure.resultUnknown : NativeFailure.forbidden }
        }
        let requestPath: String
        if pending.path == "/link/api/work/items" {
            guard case .creation = work else { throw NativeFailure.invalidRecord }
            guard PhoneWorkItems.supportsCreation(metadata) else {
                throw retry ? NativeFailure.resultUnknown : NativeFailure.forbidden
            }
            requestPath = retry ? "/link/api/work/items/retry-create" : pending.path
        } else { requestPath = pending.path }
        // The Host retains only a bounded number of round receipts. Reposting an older request can dispatch it twice.
        if retry, pending.teamRound != nil { throw NativeFailure.resultUnknown }
        if retry {
            guard let data = try await vault.body(name: "pending-" + pending.requestId, lease: lease) else { throw NativeFailure.storageUnavailable }
            let previous = try JSONDecoder().decode(NativePendingWrite.self, from: data)
            guard previous.method == pending.method, previous.path == pending.path, previous.body == pending.body, previous.teamRound == pending.teamRound else { throw NativeFailure.invalidRecord }
            if follow {
                let recorded: Bool
                do { recorded = try await followRecorded(pending) } catch { throw NativeFailure.resultUnknown }
                guard mayReadWorkAnswer() else { throw NativeFailure.resultUnknown }
                if recorded {
                    return try await settledWorkAnswer(.object(["requestId": .string(pending.requestId), "recorded": .bool(true)]))
                }
            }
            // Reposting an unknown delivery can ask the session to run again. Read only the original Host post as evidence.
            if case let .post(item, _, .some) = work {
                guard let transport = installedTransport else { throw NativeFailure.resultUnknown }
                let answer: NativeJSON
                do {
                    let postId = try PhoneWorkChange.postId(device: device.deviceId, item: item, request: pending.requestId)
                    answer = try await readWork(.post(item, post: postId), on: transport)
                    guard epoch == current, lease.valid, sameWorkAccess(), work?.confirmed(by: answer, requestId: pending.requestId) == true,
                          answer["post"]["id"].string == postId, ["sent", "failed"].contains(answer["post"]["delivery"]["state"].string ?? "") else {
                        throw NativeFailure.resultUnknown
                    }
                } catch { throw NativeFailure.resultUnknown }
                return try await settledWorkAnswer(answer)
            }
        } else { try await vault.storeBody(JSONEncoder().encode(pending), name: "pending-" + pending.requestId, lease: lease) }
        guard index.contains(pending.requestId) || index.count < 64 else { throw NativeFailure.storageUnavailable }
        if !index.contains(pending.requestId) { index.append(pending.requestId) }
        try await vault.storeMetadata(JSONEncoder().encode(index), name: "pending-index")
        guard epoch == current, lease.valid, sameFollowAccess(), (!follow || PhoneSessionFollows.current(decoded, in: metadata)),
              sameProjectAccess(), sameReplyAccess(), sameWorkAccess(), sameSideAccess(), sameAutoTeamAccess(retry: retry) else { throw NativeFailure.resultUnknown }
        let requestBody: Data? = work?.sendsEmptyBody == true ? nil : pending.body
        let response: NativeHTTPResponse
        do { response = try await connection.request(method, path: requestPath, body: requestBody, timeoutSeconds: timeoutSeconds) }
        catch { throw NativeFailure.resultUnknown }
        // Even a path replacement leaves the original write unknown; it must never become a new request.
        guard epoch == current else { throw NativeFailure.resultUnknown }
        if (200..<300).contains(response.status) {
            guard let value = try? NativeJSON.decode(response.body) else { throw NativeFailure.resultUnknown }
            if follow {
                guard mayReadWorkAnswer(), PhoneSessionFollows.confirms(pending, with: value) else { throw NativeFailure.resultUnknown }
                return try await settledWorkAnswer(value)
            }
            if project != nil {
                guard lease.valid, sameProjectAccess(), PhoneProject.confirms(pending, with: value, in: metadata) else {
                    throw NativeFailure.resultUnknown
                }
                return try await settledWorkAnswer(value)
            }
            if PhoneHistory.isImport(pending) {
                guard lease.valid, accessEpoch == access, PhoneHistory.confirmedTask(value, for: pending) != nil else { throw NativeFailure.resultUnknown }
                do { try await removePending(pending.requestId) } catch { throw NativeFailure.resultUnknown }
                guard lease.valid, accessEpoch == access, epoch == current else { throw CancellationError() }
                return value
            }
            if sideQuestion {
                guard lease.valid, sameSideAccess(), PhoneSideQuestions.matches(value["question"], write: pending) else { throw NativeFailure.resultUnknown }
                try await removePending(pending.requestId)
                guard lease.valid, sameSideAccess() else { throw CancellationError() }
                return value
            }
            if let sourceReply {
                guard lease.valid, sameReplyAccess(), sourceReply.confirms(value, request: pending) else { throw NativeFailure.resultUnknown }
                try await removePending(pending.requestId)
                guard lease.valid, sameReplyAccess() else { throw CancellationError() }
                return value
            }
            if let target = PhonePending.questionAnswerTarget(pending), decoded["asyncReply"] != .null {
                guard value["answered"].bool, value["questionId"].string == target.questionId,
                      value["requestId"].string == pending.requestId else { throw NativeFailure.resultUnknown }
            }
            if PhoneAgentMentions.owner(of: pending) != nil, !PhoneAgentMentions.confirms(value, write: pending) {
                throw NativeFailure.resultUnknown
            }
            if PhoneAgentBatch.owner(of: pending) != nil, value["accepted"] != .bool(true) { throw NativeFailure.resultUnknown }
            if let queueControl, !queueControl.confirmed(by: value) { throw NativeFailure.resultUnknown }
            if let teamControl = PhoneTeamControl(pending), !teamControl.confirmed(by: value) { throw NativeFailure.resultUnknown }
            if let round = pending.teamRound {
                guard round.confirmed(by: value), lease.valid, accessEpoch == access else { throw NativeFailure.resultUnknown }
                do { try await removePending(pending.requestId) } catch { throw NativeFailure.resultUnknown }
                return .null
            }
            if PhoneHelperCreate.isCreation(pending), (try? PhoneHelperCreate.createdId(value, for: pending)) == nil {
                throw NativeFailure.resultUnknown
            }
            if let work {
                guard lease.valid, sameWorkAccess(), work.confirmed(by: value, requestId: pending.requestId) else { throw NativeFailure.resultUnknown }
                if case .post(_, _, .some) = work, !["sent", "failed"].contains(value["post"]["delivery"]["state"].string ?? "") {
                    throw NativeFailure.resultUnknown
                }
                return try await settledWorkAnswer(value)
            }
            try? await removePending(pending.requestId)
            return value
        }
        // A 5xx whose code says the Host accepted nothing (a Harness that could not start) is a refusal, not unknown.
        if NativeHostRefusal.leavesUnknown(status: response.status, body: response.body) { throw NativeFailure.resultUnknown }
        let refusal = NativeHostRefusal.parse(status: response.status, body: response.body)
        if refusal?.code == "steer-unknown" { throw NativeFailure.resultUnknown }
        if follow || project != nil || work != nil || sourceReply != nil || sideQuestion || pending.teamRound != nil || PhoneTeamControl(pending) != nil, [401, 403, 404].contains(response.status) {
            // Work routes recheck access when presenting the result, after the change or delivery may have happened.
            _ = await responseFailure(response, lease: lease)
            if explain, mayReadWorkAnswer(), let refusal { throw NativeUnsettledRefusal(refusal: refusal) }
            throw NativeFailure.resultUnknown
        }
        // A retry's denial says nothing about whether the first submission ran before permissions changed, unless the
        // Host answered it from the first one's receipt.
        if retry, !(refusal.map { retryAnswered?($0) ?? false } ?? false) {
            // Still unknown; with `explain` the Host's words come along for the line under the row.
            if explain, mayReadWorkAnswer(), let refusal { throw NativeUnsettledRefusal(refusal: refusal) }
            throw NativeFailure.resultUnknown
        }
        try? await removePending(pending.requestId)
        guard mayReadWorkAnswer() else { throw CancellationError() }
        // Its own words: the generic failure of a 5xx would say nothing of the Harness that could not start.
        if response.status >= 500, let refusal { throw refusal }
        let failure = await responseFailure(response, lease: lease)
        guard mayReadWorkAnswer() else { throw CancellationError() }
        // A plain-text prompt may fall back from steering to queueing. Surface its definite refusal too.
        if let refusal, refusal.explainsQueueFailure(failure) { throw refusal }
        if explain, let refusal, failure != .expired { throw refusal }
        throw failure
    }
    /**
     * Drops this device's copy of a write the Host now holds and answers itself (an open review-note send). The caller
     * shows what the Host lists; nothing is sent again from here.
     */
    public func settlePending(_ requestId: String) async throws {
        guard LinkBytes.matches(requestId, "[A-Za-z0-9_-]{16,80}"), !writes.contains(requestId) else { throw NativeFailure.invalidRecord }
        try await removePending(requestId)
    }
    /** Read-only reconciliation. This route cannot turn a receipt lookup into a subscription. */
    public func followRecorded(_ write: NativePendingWrite) async throws -> Bool {
        let (connection, current) = try transport()
        let stamp = accessEpoch
        guard let lease = await verification.currentLease(), lease.valid, stamp == accessEpoch, current == epoch,
              PhoneSessionFollows.enabled(metadata), let body = try? NativeJSON.decode(write.body), PhoneSessionFollows.valid(write, body)
        else { throw NativeFailure.forbidden }
        let query = NativeJSON.object(["kind": .string("follow"), "requestId": .string(write.requestId)])
        let response = try await connection.request(.post, path: "/link/api/agent-context/receipt", body: query.encoded(), timeoutSeconds: 15)
        guard response.status == 200, lease.valid, stamp == accessEpoch, epoch == current,
              PhoneSessionFollows.enabled(metadata), let value = try? NativeJSON.decode(response.body),
              value["kind"] == query["kind"], value["requestId"] == query["requestId"], case let .bool(recorded) = value["recorded"]
        else { throw NativeFailure.resultUnknown }
        return recorded
    }

    /** User-confirmed release of a pending free control (`cancel` or `reject`) on this device while no control is in flight. */
    public func settlePendingControl() async throws {
        guard !controlBusy else { throw NativeFailure.invalidRecord }
        try await vault.remove(name: "control-pending", body: false)
    }
    /** What this device has looked at on this computer, kept in its encrypted vault and never on the Host. */
    public func seen() async throws -> PhoneSeen {
        guard revocation == nil else { throw NativeFailure.revoked }
        if let data = try await vault.metadata(name: "review-seen"), let value = PhoneSeen.decode(data) { return value }
        let fresh = PhoneSeen.fresh()
        try await vault.storeMetadata(JSONEncoder().encode(fresh), name: "review-seen")
        return fresh
    }
    public func storeSeen(_ value: PhoneSeen) async throws {
        guard revocation == nil, value.seen.count <= PhoneSeen.limit else { throw NativeFailure.invalidRecord }
        try await vault.storeMetadata(JSONEncoder().encode(value), name: "review-seen")
    }
    public func projectPins() async throws -> PhoneProject.Pins {
        guard revocation == nil else { throw NativeFailure.revoked }
        return try await vault.projectPins(device: device.deviceId)
    }

    public func pinProject(_ id: String, enabled: Bool, transport: NativeTransportEpoch) async throws -> PhoneProject.Pins {
        let access = accessEpoch
        let lease = await verification.currentLease()
        guard revocation == nil, accessEpoch == access, let lease, transport.valid,
              installedTransport === transport, metadata["device"]["id"].string == device.deviceId,
              metadata["device"]["scopes"].array.contains(.string("view")),
              PhoneProject.all(metadata).contains(where: { $0.id == id }) else { throw NativeFailure.contextChanged }
        return try await vault.pinProject(id, enabled: enabled, device: device.deviceId, transport: transport, lease: lease)
    }

    public func projectMarks() async throws -> PhoneProjectMarks {
        guard revocation == nil else { throw NativeFailure.revoked }
        return try await vault.projectMarks()
    }

    public func markProjectViewed(_ project: String, at timestamp: String, transport: NativeTransportEpoch) async throws -> PhoneProjectMarks {
        let access = accessEpoch
        let lease = await verification.currentLease()
        guard revocation == nil, accessEpoch == access, let lease, transport.valid,
              installedTransport === transport, metadata["device"]["id"].string == device.deviceId,
              PhoneProjectActivity.markTimestamp(metadata, project: project) == timestamp else { throw NativeFailure.contextChanged }
        return try await vault.markProjectViewed(project, at: timestamp, transport: transport, lease: lease)
    }

    public func pendingWrites(sideSession: String? = nil) async throws -> [NativePendingWrite] {
        let current = epoch, access = accessEpoch
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        var result: [NativePendingWrite] = []
        for id in try await pendingIndex() {
            guard let body = try await vault.body(name: "pending-" + id, lease: lease) else { throw NativeFailure.storageUnavailable }
            let pending = try JSONDecoder().decode(NativePendingWrite.self, from: body)
            guard pending.requestId == id, pending.body.count <= 1_048_576 else { throw NativeFailure.storageUnavailable }
            // An earlier build's write for an assistant, group or routine: the Host refuses it now, and a retry's refusal stays unknown for good.
            if PhoneSessionFollows.recognizes(pending), !PhoneSessionFollows.enabled(metadata) { continue }
            if let reply = PhoneSourceReply.Write(pending), !reply.permitted(pending, in: metadata) { continue }
            if PhoneSideQuestions.recognizes(pending) {
                guard let sideSession, pending.path == PhoneSideQuestions.path(sideSession), PhoneSideQuestions.available(metadata) else { continue }
            } else if sideSession != nil { continue }
            if pending.path.hasPrefix("/link/api/personal/")
                || pending.path == "/link/api/tasks" && ((try? NativeJSON.decode(pending.body))?["assistantId"] ?? .null) != .null {
                try await removePending(id); continue
            }
            result.append(pending)
        }
        try lease.requireValid()
        guard revocation == nil, installedTransport?.valid != false, epoch == current, accessEpoch == access, !Task.isCancelled else { throw CancellationError() }
        return result
    }
    private func pendingIndex() async throws -> [String] {
        guard let data = try await vault.metadata(name: "pending-index") else { return [] }
        let ids = try JSONDecoder().decode([String].self, from: data)
        guard ids.count <= 64, Set(ids).count == ids.count,
              ids.allSatisfy({ LinkBytes.matches($0, "[A-Za-z0-9_-]{16,80}") }) else { throw NativeFailure.storageUnavailable }
        return ids
    }
    private func removePending(_ id: String) async throws {
        let index = try await pendingIndex().filter { $0 != id }
        try await vault.storeMetadata(JSONEncoder().encode(index), name: "pending-index")
        try await vault.remove(name: "pending-" + id, body: true)
    }
    /** Free cancel/reject/pause do not require a body window. No arbitrary note or allow field is accepted. */
    public func freeAction(path: String, fields: [String: NativeJSON]) async throws -> NativeJSON {
        let cancel = LinkBytes.matches(path, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/cancel")
        let reject = LinkBytes.matches(path, "/link/api/approvals/[A-Za-z0-9_-]{1,160}") && fields["decision"] == .string("reject")
        guard cancel || reject,
              Set(fields.keys).isSubset(of: cancel ? ["requestId", "runId"] : ["requestId", "decision"]) else { throw NativeFailure.invalidRecord }
        guard let id = fields["requestId"]?.string, LinkBytes.matches(id, "[A-Fa-f0-9-]{36}"), !controlBusy else { throw NativeFailure.invalidRecord }
        if let run = fields["runId"]?.string { guard LinkBytes.matches(run, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord } }
        controlBusy = true
        defer { controlBusy = false }
        let previous = try await pendingControl()
        if let previous {
            guard previous["fields"]["requestId"].string == fields["requestId"]?.string else { throw NativeFailure.resultUnknown }
            guard previous["path"].string == path, previous["fields"] == .object(fields) else { throw NativeFailure.invalidRecord }
        }
        let (connection, current) = try transport()
        try await vault.storeMetadata(NativeJSON.object(["path": .string(path), "fields": .object(fields)]).encoded(), name: "control-pending")
        let response: NativeHTTPResponse
        // The Host answers a stop only once the run has settled, and it force-stops a run at 30 seconds.
        do { response = try await connection.request(.post, path: path, body: NativeJSON.object(fields).encoded(), timeoutSeconds: reject ? 15 : 45) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard response.status == 200 else {
            if previous != nil { throw NativeFailure.resultUnknown }
            if (400..<500).contains(response.status) && response.status != 408 { try? await vault.remove(name: "control-pending", body: false) }
            throw response.status >= 500 || response.status == 408 ? NativeFailure.resultUnknown : NativeFailure.unavailable
        }
        let value = try NativeJSON.decode(response.body)
        if cancel { try Self.checkStopped(value, path: path, fields: fields) }
        try? await vault.remove(name: "control-pending", body: false)
        return value
    }
    /** Prior Hosts returned only accepted. An unrelated receipt cannot release a pending stop. */
    private static func checkStopped(_ value: NativeJSON, path: String, fields: [String: NativeJSON]) throws {
        guard value["accepted"].bool else { throw NativeFailure.resultUnknown }
        guard let receipt = value.object["receipt"] else { return }
        guard let session = receipt["sessionId"].string, path == "/link/api/tasks/" + session + "/cancel",
              receipt.object["requestId"] == fields["requestId"], receipt.object["runId"] == fields["runId"],
              ["stopped", "ended"].contains(receipt["outcome"].string ?? "") else { throw NativeFailure.resultUnknown }
    }
    /**
     * Ends a run that was asked to stop and goes on. The stop's own request is kept and may still be waited for, so this one
     * goes beside it and keeps nothing: asked again with the same ID, it ends no other run.
     */
    public func forceStop(sessionId: String, runId: String, requestId: String) async throws {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), LinkBytes.matches(runId, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}"),
              LinkBytes.matches(requestId, "[A-Fa-f0-9-]{36}") else { throw NativeFailure.invalidRecord }
        let path = "/link/api/tasks/\(sessionId)/cancel"
        let fields: [String: NativeJSON] = ["requestId": .string(requestId), "runId": .string(runId), "force": .bool(true)]
        let (connection, current) = try transport()
        let response: NativeHTTPResponse
        do { response = try await connection.request(.post, path: path, body: NativeJSON.object(fields).encoded(), timeoutSeconds: 45) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current, response.status != 408, response.status < 500 else { throw NativeFailure.resultUnknown }
        guard response.status == 200 else { throw NativeFailure.unavailable }
        try Self.checkStopped(NativeJSON.decode(response.body), path: path, fields: fields)
    }
    /**
     * Stops one subagent alone. It narrows like a cancel and the Host's schema takes no requestId, so nothing is kept to
     * replay: a lost answer leaves the row to say what the subagent reports. It still needs the content window.
     */
    public func stopSubagent(sessionId: String, subagentId: String) async throws -> NativeJSON {
        try await touchRun(sessionId, "stop-subagent", "subagentId", subagentId)
    }
    /** Stops one piece of background work alone, kept as little as the stop of a subagent. */
    public func stopBackground(sessionId: String, workId: String) async throws -> NativeJSON {
        try await touchRun(sessionId, "stop-background", "workId", workId)
    }
    /** Lets the command a message waits for go on in the background. Asked twice, the second finds nothing to move. */
    public func moveToBackground(sessionId: String, messageId: String) async throws -> NativeJSON {
        try await touchRun(sessionId, "background-command", "messageId", messageId)
    }
    private func touchRun(_ sessionId: String, _ action: String, _ field: String, _ id: String) async throws -> NativeJSON {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), !id.isEmpty, id.utf8.count <= 256,
              id.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 }) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try NativeJSON.object([field: .string(id)]).encoded()
        let response: NativeHTTPResponse
        do { response = try await connection.request(.post, path: "/link/api/tasks/\(sessionId)/\(action)", body: body) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }
    /**
     * Rename, pin, archive or delete, as the web sends them: inside the window, no requestId and nothing kept to replay.
     * A lost answer is unknown; the caller reads the list again, and what the Host lists is the truth.
     */
    public func sessionAction(_ request: PhoneSessionRequest) async throws -> NativeJSON {
        guard request.method == .patch || request.method == .delete, LinkBytes.matches(request.path, "/link/api/tasks/[A-Za-z0-9_-]{1,160}"),
              request.fields["requestId"] == nil else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = (request.method == .delete && request.fields.isEmpty) ? nil : try NativeJSON.object(request.fields).encoded()
        let response: NativeHTTPResponse
        do { response = try await connection.request(request.method, path: request.path, body: body) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard (200..<300).contains(response.status) else { throw await responseFailure(response, lease: lease) }
        return (try? NativeJSON.decode(response.body)) ?? .null
    }
    /** Explicit user-triggered worktree release (`POST /link/api/tasks/:id/worktree[s]/remove`) inside a verified window. */
    public func worktreeAction(
        path: String,
        fields: [String: NativeJSON],
        timeoutSeconds: Int64 = 60
    ) async throws -> NativeJSON {
        guard LinkBytes.matches(path, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/worktrees?/remove") else {
            throw NativeFailure.invalidRecord
        }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try NativeJSON.object(fields).encoded()
        let response: NativeHTTPResponse
        do { response = try await connection.request(.post, path: path, body: body, timeoutSeconds: timeoutSeconds) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard (200..<300).contains(response.status) else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return (try? NativeJSON.decode(response.body)) ?? .null
    }
    /** Agent Chat Room mutations inside a verified content window; body is never persisted to disk. */
    public func agentRoomAction(
        method: NativeHTTPMethod,
        path: String,
        fields: [String: NativeJSON]? = nil,
        timeoutSeconds: Int64 = 30
    ) async throws -> NativeJSON {
        let valid: Bool = switch method {
        case .post:
            path == "/link/api/agent-rooms"
                || LinkBytes.matches(path, "/link/api/agent-rooms/rm_[A-Za-z0-9_-]{22}/(messages|control|steer|attend)")
                || LinkBytes.matches(path, "/link/api/agent-rooms/rm_[A-Za-z0-9_-]{22}/members/(general|agt_[a-f0-9-]{36})/handoff")
        case .patch, .delete:
            LinkBytes.matches(path, "/link/api/agent-rooms/rm_[A-Za-z0-9_-]{22}")
        default:
            false
        }
        guard valid else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try fields.map { try NativeJSON.object($0).encoded() }
        let response: NativeHTTPResponse
        do { response = try await connection.request(method, path: path, body: body, timeoutSeconds: timeoutSeconds) }
        catch { throw NativeFailure.resultUnknown }
        guard epoch == current else { throw NativeFailure.resultUnknown }
        guard (200..<300).contains(response.status) else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return (try? NativeJSON.decode(response.body)) ?? .null
    }
    /** Best-effort background warm-up of an Agent's process when opening its personal chat (`POST /link/api/custom-agents/<owner>/warm`). */
    public func warmAgent(_ owner: String) async {
        guard LinkBytes.matches(owner, "(general|agt_[a-f0-9-]{36})") else { return }
        await warm("/link/api/custom-agents/\(owner)/warm")
    }
    /** Lets the Harness of a session at rest start while the person writes (`PhoneSessionWarmth`). */
    public func warmSession(_ id: String) async {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}") else { return }
        await warm("/link/api/tasks/\(id)/warm")
    }
    private func warm(_ path: String) async {
        guard let (connection, _) = try? transport() else { return }
        _ = try? await connection.request(.post, path: path, body: Data("{}".utf8), timeoutSeconds: 8)
    }
    /** The Host's full-text search. Its hits are content: read inside a window, returned, never stored. */
    public func search(_ query: String) async throws -> NativeJSON {
        guard let q = PhoneSearch.query(query) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try NativeJSON.object(["q": .string(q), "limit": .number(Double(PhoneSearch.limit))]).encoded()
        let response = try await connection.request(.post, path: "/link/api/search", body: body)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }
    /**
     * 用量: what Latch ran over a period from every source, grouped. A read-only POST of counts, read inside the window like
     * other content and never stored; only the periods and groupings the sheet offers are sent.
     */
    public func usageSummary(period: String, group: String) async throws -> NativeJSON {
        guard PhoneUsage.periods.contains(period), PhoneUsage.groups.contains(group) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try NativeJSON.object(["period": .string(period), "group": .string(group), "by": .string("all")]).encoded()
        let response = try await connection.request(.post, path: "/link/api/usage", body: body, maximum: 1_048_576)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else {
            if response.status == 408 || response.status >= 500 { throw NativeReadFailure.failed }
            throw await responseFailure(response, lease: lease)
        }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }
    /** A read for one bound Harness. Returns whether it ran. The result arrives in the Host's catalog. */
    @discardableResult
    public func refreshHarnessModels(_ harnessId: String, automatic: Bool, selectedModel: String? = nil) async throws -> Bool {
        guard LinkBytes.matches(harnessId, "[A-Za-z0-9_-]{1,64}") else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        var fields: [String: NativeJSON] = ["auto": .bool(automatic)]
        if let selectedModel { fields["model"] = .string(selectedModel) }
        let response = try await connection.request(.post, path: "/link/api/agents/\(harnessId)/catalogue",
            body: NativeJSON.object(fields).encoded(), maximum: 65_536, timeoutSeconds: 30)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        guard case let .bool(ran) = try NativeJSON.decode(response.body)["ran"] else { throw NativeFailure.invalidRecord }
        return ran
    }

    /** Draft slash commands for one Harness: a cached project session report or the Harness's own list. */
    public func harnessCommands(_ harnessId: String, fields: [String: NativeJSON]) async throws -> NativeJSON {
        guard LinkBytes.matches(harnessId, "[A-Za-z0-9_-]{1,64}"), fields["requestId"] == nil else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let response = try await connection.request(.post, path: "/link/api/agents/\(harnessId)/commands",
            body: NativeJSON.object(fields).encoded(), maximum: 524_288)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }

    /**
     * Asks the Host to read every Harness's limits again (`retry`: also those whose last read failed). What arrives comes
     * with the catalog; the answer only names the Harnesses it asked. The Host rechecks `run` and the window.
     */
    public func refreshQuota(retry: Bool = false) async throws {
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let body = try NativeJSON.object(retry ? ["retry": .bool(true)] : [:]).encoded()
        let response = try await connection.request(.post, path: "/link/api/quota/refresh", body: body, maximum: 65_536)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
    }
    /**
     * 接入已有会话's listing and preview: POSTs that put nothing on record (the Host audits them) and carry no requestId,
     * read inside the window like content and never stored. A refusal comes back as the Host's own code and words.
     */
    public func historyRead(_ request: PhoneHistoryRead) async throws -> NativeJSON {
        guard request.path == "/link/api/history/list" || request.path == "/link/api/history/previews", (1...120).contains(request.timeoutSeconds),
              request.fields["requestId"] == nil else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let response = try await connection.request(.post, path: request.path, body: NativeJSON.object(request.fields).encoded(), timeoutSeconds: request.timeoutSeconds)
        // Too late to show: a preview the Host opened still holds the session, so the caller lets go of it.
        guard epoch == current, lease.valid else {
            if (200..<300).contains(response.status), let id = (try? NativeJSON.decode(response.body))?["previewId"].string,
               LinkBytes.matches(id, "hp_[a-f0-9]{32}") { throw NativeDroppedPreview(previewId: id) }
            throw epoch == current ? NativeFailure.expired : NativeFailure.unavailable
        }
        guard (200..<300).contains(response.status) else {
            let failure = await responseFailure(response, lease: lease)
            if failure != .expired, let refusal = NativeHostRefusal.parse(status: response.status, body: response.body) { throw refusal }
            throw failure
        }
        try lease.requireValid()
        return try NativeJSON.decode(response.body)
    }
    /** The Host's receipt of an unanswered import, for 核对并放下: done, still under way, or never started. Inside the window. */
    public func historyReceipt(_ write: NativePendingWrite) async throws -> PhoneImportReceipt {
        guard let path = PhoneHistory.receiptPath(write) else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let response = try await connection.request(.get, path: path)
        guard epoch == current else { throw NativeFailure.unavailable }
        try lease.requireValid()
        if response.status == 404, NativeHostRefusal.parse(status: 404, body: response.body)?.code == "history-import-not-found" { return .none }
        if response.status == 202 { return .pending }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        let value = try NativeJSON.decode(response.body)
        guard let taskId = PhoneHistory.confirmedTask(value, for: write) else { throw NativeFailure.invalidRecord }
        return .done(taskId: taskId)
    }
    /** Lets go of a preview the Host holds open. Best effort: the Host closes it by itself after ten minutes. */
    public func closeHistoryPreview(_ previewId: String) async throws {
        let path = try PhoneHistory.closePath(previewId)
        let (connection, current) = try transport()
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let response = try await connection.request(.delete, path: path)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard (200..<300).contains(response.status) else { throw await responseFailure(response, lease: lease) }
    }
    /** Only ever lengthens how long the Host stays quiet about silence; it needs view scope, not a write identity. */
    public func keepWaiting(sessionId: String, runId: String, thresholdMs: UInt64) async throws -> NativeJSON {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), LinkBytes.matches(runId, "[A-Za-z0-9_-]{1,160}"), thresholdMs > 0, thresholdMs <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
        let (connection, current) = try transport()
        let lease = await verification.currentLease()
        let body = try NativeJSON.object(["runId": .string(runId), "thresholdMs": .number(Double(thresholdMs))]).encoded()
        let response = try await connection.request(.post, path: "/link/api/tasks/\(sessionId)/keep-waiting", body: body)
        guard epoch == current else { throw NativeFailure.unavailable }
        guard response.status == 200 else { throw await responseFailure(response, lease: lease) }
        return try NativeJSON.decode(response.body)
    }
    /**
     * Asks the Host to remove this phone. It needs no window, and the Host closes this connection as it does so, so a lost
     * answer proves nothing: only the Root-signed tombstone on the next connection lets the caller wipe anything.
     */
    public func removeThisDevice() async {
        guard let (connection, _) = try? transport() else { return }
        _ = try? await connection.request(.delete, path: "/link/api/devices/current")
    }
    public func pendingControl() async throws -> NativeJSON? {
        guard let data = try await vault.metadata(name: "control-pending") else { return nil }
        let value = try NativeJSON.decode(data)
        guard Set(value.object.keys) == Set(["path", "fields"]), let path = value["path"].string,
              LinkBytes.matches(path, "/link/api/(tasks/[A-Za-z0-9_-]{1,160}/cancel|approvals/[A-Za-z0-9_-]{1,160})"),
              Set(value["fields"].object.keys).isSubset(of: ["requestId", "runId", "decision"]) else { throw NativeFailure.storageUnavailable }
        return value
    }
    /** Selects one body without opening a verification window. A new selection invalidates every earlier candidate. */
    public func beginBody(_ sessionId: String) async throws -> NativeBodyReading {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord }
        let (_, current) = try transport()
        let intent = UUID(); bodyAttempt = intent
        let previous = bodyState?.stream, opening = bodyState?.opening
        bodyState?.withdraw(); bodyState = nil
        if let opening, let opened = try? await opening.value { await opened.cancel() }
        await previous?.cancel()
        guard let instance, let lease = await verification.currentLease() else { throw NativeFailure.expired }
        try lease.requireValid()
        let authority = NativeBodyAuthority()
        let publication = await NativeBodyPublication(instanceId: instance, sessionId: sessionId, authority: authority)
        guard bodyAttempt == intent, epoch == current, lease.valid else { authority.invalidate(); throw NativeFailure.expired }
        let reading = NativeBodyReading(publication: publication, owner: bodyOwner, sessionId: sessionId, authority: authority, lease: lease)
        let state = NativeBodyState(reading: reading, instanceId: instance, authority: authority, lease: lease)
        bodyState = state
        state.expiry = Task { [weak self] in
            do { try await lease.waitForInvalidation() } catch { return }
            await self?.expireBody(reading.id)
        }
        return reading
    }

    private func body(_ reading: NativeBodyReading) throws -> NativeBodyState {
        guard reading.owner == bodyOwner, let state = bodyState, state.reading.id == reading.id,
              instance?.utf8.elementsEqual(state.instanceId.utf8) == true else { try bodyUnavailable(reading) }
        try state.lease.requireValid()
        return state
    }
    private func bodyUnavailable(_ reading: NativeBodyReading) throws -> Never {
        guard reading.owner == bodyOwner else { throw NativeFailure.expired }
        // Only a checkpoint this Workspace validated can mark access changes. Expired/rejected windows still win.
        try reading.lease.requireValid()
        if reading.authority.accessWasChanged() { throw NativeReadFailure.bodyAccessChanged }
        throw NativeFailure.expired
    }
    /** Classifies a closed reader without opening a stream, reading content, signing or acknowledging progress. */
    public func checkBodyReading(_ reading: NativeBodyReading) throws { _ = try body(reading) }

    private func expireBody(_ id: UUID) async {
        guard let state = bodyState, state.reading.id == id else { return }
        // A new selection may arrive during the vault write. Detach only this reader before the first suspension.
        let stream = state.stream, opening = state.opening
        state.withdraw(); bodyState = nil
        await flushDirtyBody(state.reading.sessionId, lease: state.lease)
        if let opening, let opened = try? await opening.value { await opened.cancel() }
        await stream?.cancel()
    }

    public func endBody(_ reading: NativeBodyReading) async {
        guard reading.owner == bodyOwner else { return }
        await expireBody(reading.id)
    }

    /** Seeds `snapshotRevision` through the normal publication gate when the App has already displayed a live checkpoint on the current transport. */
    public func currentCheckpointOffer(for reading: NativeBodyReading) throws -> NativeBodyUpdate? {
        let state = try body(reading)
        guard let transport = installedTransport, transport.valid,
              let latest = acceptedSnapshot, latest.instance == state.instanceId,
              metadata["instanceId"].string == state.instanceId else { return nil }
        let evidence = try state.authority.issue(lease: state.lease)
        let checkpoint = NativeListCheckpoint(value: metadata, order: latest.order, transport: transport)
        return try state.offer(NativeBodyUpdate(checkpointOnly: checkpoint, evidence: evidence), priority: 1, from304: true)
    }

    /** Flushes any in-memory dirty session bodies to the encrypted vault while the window lease is still valid (e.g. before background hold). */
    public func flushDirtyBodies() async {
        guard let lease = await verification.currentLease(), lease.valid else { return }
        for session in Array(memoryBodies.keys) { await flushDirtyBody(session, lease: lease) }
    }

    private func flushDirtyBody(_ session: String, lease: BodyLease) async {
        guard lease.valid, let cached = memoryBodies[session], cached.dirty,
              cached.instance == instance, cached.dataScope == currentDataScope,
              let bytes = try? cached.detail.stored() else { return }
        let name = Self.bodyCacheKey(session, instance: cached.instance, scope: cached.dataScope)
        guard (try? await vault.storeBody(bytes, name: name, lease: lease)) != nil, lease.valid else { return }
        markBodyStored(session, generation: cached.generation)
    }

    /** A logical reading may repair once. Reopening it afterwards always requests complete states. */
    public func events(for reading: NativeBodyReading, incremental: Bool = false, messages: Bool = false, resume: NativeBodyResume = .saved) async throws -> NativeWorkspaceEvents {
        let state = try body(reading), current = epoch
        let previous = state.stream, opening = state.opening
        state.resetStream()
        let intent = state.streamAttempt
        if let opening, let opened = try? await opening.value { await opened.cancel() }
        await previous?.cancel()
        guard bodyState === state, state.streamAttempt == intent, epoch == current, state.lease.valid else { try bodyUnavailable(reading) }
        // A repair must not replay the same overflowing or malformed range. Keep every other selection's cursor.
        if resume == .repair {
            state.repaired = true
            state.snapshotRevision = nil
            try await forgetCursor(sessionId: reading.sessionId)
            guard bodyState === state, state.streamAttempt == intent, epoch == current, state.lease.valid else { try bodyUnavailable(reading) }
        }
        let useIncremental = incremental && !state.repaired
        // An idle Host can answer an up-to-date cursor with only "resumed". A screen with only a cached
        // preview still needs the initial refresh, even if a previous reader persisted that exact cursor.
        let useCursor = resume == .saved || (resume == .ifApplied && state.bodyRevision != nil)
        let operation = Task { try await self.openEvents(sessionId: reading.sessionId, expectedLease: state.lease,
            incremental: useIncremental, messages: useIncremental && messages, reading: reading.id, useCursor: useCursor) }
        state.opening = operation
        defer { if state.streamAttempt == intent { state.opening = nil } }
        let stream = try await withTaskCancellationHandler { try await operation.value } onCancel: { operation.cancel() }
        guard bodyState === state, state.streamAttempt == intent, epoch == current, state.lease.valid else { await stream.cancel(); try bodyUnavailable(reading) }
        state.origin = stream.stream.origin; state.authority.bindStream(stream.stream.origin); state.stream = stream
        return stream
    }

    /**
     * A real HTTP read is an offer only: it neither seeds the stream shadow nor advances applied revisions. The Host always
     * answers with a detail the phone can show; a long one is its newest messages (`messageWindow`).
     */
    public func readBody(for reading: NativeBodyReading, after notice: NativeBodyNotice? = nil) async throws -> NativeBodyUpdate {
        let state = try body(reading), current = epoch
        if let notice {
            guard notice.reading == reading.id, state.pending.contains(where: { $0.id == notice.id }),
                  notice.event.provenance?.origin === state.origin else { throw NativeFailure.invalidRecord }
        }
        let evidence = try state.authority.issue(lease: state.lease, origin: notice?.event.provenance?.origin)
        let checkpoint = notice == nil ? nil : try await listCheckpoint()
        guard bodyState === state, epoch == current, state.authority.accepts(evidence) else { try bodyUnavailable(reading) }
        if let notice, let checkpoint, !state.needsBodyRefresh, notice.event.type == "tasks-invalidated",
           let invalidated = notice.payload["sessionId"].string,
           !invalidated.utf8.elementsEqual(reading.sessionId.utf8),
           PhoneSessions.mayReadBody(snapshot: checkpoint.value, sessionId: reading.sessionId) {
            return try state.offer(NativeBodyUpdate(checkpointOnly: checkpoint, evidence: evidence), priority: 1, from304: true)
        }
        // Opening SSE resets the stream shadow. Only an applied receipt from this reader can cover the
        // body at the checkpoint revision. A cached detail alone never supplies that proof or a delta base.
        if let checkpoint, !state.repaired, let bodyRev = state.bodyRevision, checkpoint.value["revision"].integer == bodyRev,
           let cached = memoryBodies[reading.sessionId], cached.instance == state.instanceId, cached.dataScope == currentDataScope,
           cached.detail["sync"]["revision"].integer == bodyRev,
           let listed = checkpoint.value["tasks"].array.first(where: { $0["id"].string == reading.sessionId }),
           listed["updatedAt"] == cached.detail["summary"]["updatedAt"],
           listed["status"] == cached.detail["summary"]["status"],
           Int(listed["pendingApprovals"].integer ?? 0) == cached.detail["approvals"].array.count,
           PhoneSessions.mayReadBody(snapshot: checkpoint.value, sessionId: reading.sessionId) {
            return try state.offer(NativeBodyUpdate(checkpointOnly: checkpoint, evidence: evidence), priority: 1, from304: true)
        }
        let fetched = try await fetchReaderDetail(reading.sessionId, on: installedTransport)
        guard bodyState === state, epoch == current, state.authority.accepts(evidence) else { try bodyUnavailable(reading) }
        let detail = fetched.detail
        // An older Host answers a session it cannot shape with one message's page; this phone shows only conversations.
        if detail["bodyFormat"] != .null { throw NativeFailure.unsupported }
        var check = NativeTaskPublicationGate(instanceId: state.instanceId, sessionId: reading.sessionId)
        let ticket = check.capture()
        guard detail["summary"]["id"].string?.utf8.elementsEqual(reading.sessionId.utf8) == true,
              detail["sync"]["instanceId"].string?.utf8.elementsEqual(state.instanceId.utf8) == true else { throw NativeFailure.invalidRecord }
        let candidate = try NativeTaskCandidate(http: detail, storedBound: fetched.storedBound)
        guard check.acceptHTTP(candidate, ticket: ticket) != nil else { throw NativeFailure.invalidRecord }
        return try state.offer(NativeBodyUpdate(http: candidate, checkpoint: checkpoint, evidence: evidence), priority: 1, etag: fetched.etag, from304: fetched.from304, storedBound: fetched.storedBound)
    }

    /** A previous read may have covered a queued notice while it waited. Only a notice from this stream can be skipped. */
    public func readPendingBody(for reading: NativeBodyReading, after notice: NativeBodyNotice) async throws -> NativeBodyUpdate? {
        let state = try body(reading)
        guard notice.reading == reading.id, let origin = state.origin,
              notice.event.provenance?.origin === origin else { throw NativeFailure.invalidRecord }
        guard let position = state.pending.first(where: { $0.id == notice.id }),
              !state.covered(position) || state.needsBodyRefresh else { return nil }
        return try await readBody(for: reading, after: notice)
    }

    public func refreshBody(for reading: NativeBodyReading, after notice: NativeBodyNotice) async throws -> NativeBodyUpdate {
        try await readBody(for: reading, after: notice)
    }

    /**
     * The messages just before `before`, for a conversation that holds a window. Memory only: never published, cached or
     * acknowledged. `following` is the message at `before` the caller holds; a range that does not join it is refused.
     */
    public func readEarlier(for reading: NativeBodyReading, before: Int, following: String?) async throws -> NativeReadOffer<NativeMessageRange> {
        let state = try body(reading), current = epoch
        let evidence = try state.authority.issue(lease: state.lease)
        guard (1...9_999_999_999).contains(before) else { throw NativeFailure.invalidRecord }
        let path = "/link/api/tasks/" + reading.sessionId + "?format=reader-v1&before=" + String(before)
        let value = try await getJSON(path, body: true, on: installedTransport)
        guard bodyState === state, epoch == current, state.authority.accepts(evidence) else { try bodyUnavailable(reading) }
        let range = try NativeMessageRange(value, session: reading.sessionId, instance: state.instanceId, before: before, following: following)
        return NativeReadOffer(value: range, evidence: evidence)
    }

    /** Detached, read-only pages above an Agent's live chat. They never replace or acknowledge its body stream. */
    public func earlierAgentChat(owner: String, session: String, before: Int, following: String) async throws -> NativeMessageRange {
        guard let instance, (1...9_999_999_999).contains(before),
              PhoneAgentChat.history(metadata, owner: owner).contains(where: { $0.id == session }) else { throw NativeFailure.forbidden }
        let current = epoch, access = accessEpoch
        guard let lease = await verification.currentLease(), lease.valid, access == accessEpoch, epoch == current else { throw NativeFailure.expired }
        let path = "/link/api/tasks/" + session + "?format=reader-v1&before=" + String(before)
        let value = try await getJSON(path, body: true, on: installedTransport)
        guard lease.valid, epoch == current, access == accessEpoch, self.instance == instance,
              PhoneAgentChat.history(metadata, owner: owner).contains(where: { $0.id == session }) else { throw NativeFailure.expired }
        return try NativeMessageRange(value, session: session, instance: instance, before: before, following: following)
    }

    /** One field of one message, page by page, for a message the window sent clipped. Memory only and never acknowledged. */
    public func readTranscript(for reading: NativeBodyReading, index: Int, messageId: String, field: NativeTranscriptPage.Field,
                               part: Int, version: String?) async throws -> NativeReadOffer<NativeTranscriptPage> {
        let state = try body(reading), current = epoch
        let evidence = try state.authority.issue(lease: state.lease)
        guard (0...9_999_999_999).contains(index), (0...9_999_999_999).contains(part),
              version.map({ LinkBytes.matches($0, "[a-f0-9]{64}") }) ?? (part == 0) else { throw NativeFailure.invalidRecord }
        let path = "/link/api/tasks/" + reading.sessionId + "?format=reader-v1&row=" + String(index)
            + "&fields=" + field.rawValue + "&part=" + String(part) + "&pageUnits=" + String(NativeTranscriptPage.pageUnits)
        let headers = version.map { ["if-match": "\"" + $0 + "\""] } ?? [:]
        let value = try await getJSON(path, body: true, on: installedTransport, headers: headers)
        guard bodyState === state, epoch == current, state.authority.accepts(evidence) else { try bodyUnavailable(reading) }
        let page = try NativeTranscriptPage(value, session: reading.sessionId, instance: state.instanceId)
        guard page.index == index, page.field == field, page.part == part, page.messageId.utf8.elementsEqual(messageId.utf8),
              version.map({ $0 == page.version }) ?? true else { throw NativeFailure.changedElsewhere }
        return NativeReadOffer(value: page, evidence: evidence)
    }

    /** The UI can await outstanding publications before consuming another burst, without an extra actor hop per frame. */
    public func receiveForDisplay(_ event: NativeEvent, from stream: NativeWorkspaceEvents, for reading: NativeBodyReading) async throws
        -> (event: NativeBodyEventResult, shouldDrain: Bool) {
        let result = try await receive(event, from: stream, for: reading)
        let drain = bodyState.map { $0.reading.id == reading.id && $0.origin === stream.stream.origin && $0.shouldDrain } ?? false
        return (result, drain)
    }

    /** Each actual frame reaches the shadow before a publication revision can suppress it. */
    public func receive(_ event: NativeEvent, from stream: NativeWorkspaceEvents, for reading: NativeBodyReading) async throws -> NativeBodyEventResult {
        let state = try body(reading)
        guard stream.bodyReading == reading.id, stream.epoch == epoch,
              state.origin === stream.stream.origin, let provenance = event.provenance,
              provenance.origin === stream.stream.origin else { return .ignore }
        if provenance.ordinal <= state.ordinal { return .ignore }
        var cause = NativeBodyRepair.Cause.ordinal
        do {
            guard provenance.ordinal == state.ordinal + 1 else { throw NativeFailure.invalidRecord }
            state.ordinal = provenance.ordinal
            cause = .cursor
            if let cursor = event.cursor {
                guard cursor.epoch.utf8.elementsEqual(state.instanceId.utf8), cursor.sequence >= state.cursor else { throw NativeFailure.invalidRecord }
                state.cursor = cursor.sequence
            }
            cause = .control
            if event.type == "heartbeat" || event.type == "resumed" {
                guard event.data.isEmpty, event.cursor != nil else { throw NativeFailure.invalidRecord }
                cause = .ledger
                _ = try state.record(ordinal: provenance.ordinal, cursor: event.cursor, requirement: .none)
                cause = .receipt
                try await advanceBody(reading.id)
                return .ignore
            }
            if event.type == "task-state" || event.type == "task-delta" || event.type == "task-messages" {
                cause = .cursor
                guard event.cursor != nil else { throw NativeFailure.invalidRecord }
                cause = .projection
                switch state.shadow.receive(type: event.type, data: event.data) {
                case .repair: throw NativeFailure.invalidRecord
                case .ignore: return .ignore
                case let .candidate(candidate):
                    cause = .ledger
                    let position = try state.record(ordinal: provenance.ordinal, cursor: event.cursor, requirement: .body(candidate.revision))
                    if state.covered(position) { cause = .receipt; try await advanceBody(reading.id); return .ignore }
                    cause = .authority
                    let evidence = try state.authority.issue(lease: state.lease, origin: provenance.origin)
                    cause = .offer
                    return .update(try state.offer(NativeBodyUpdate(stream: candidate, evidence: evidence), priority: 2))
                }
            }
            cause = .metadata
            let value = try NativeJSON.decode(event.data)
            guard value["type"].string == event.type else { throw NativeFailure.invalidRecord }
            if event.type == "host-state", event.cursor == nil {
                guard value["instanceId"].string?.utf8.elementsEqual(state.instanceId.utf8) == true else { return .ignore }
                return .hostState(event.withDecoded(value))
            }
            guard ["refresh", "tasks-invalidated"].contains(event.type),
                  value["instanceId"].string?.utf8.elementsEqual(state.instanceId.utf8) == true,
                  let revision = value["revision"].integer else { throw NativeFailure.invalidRecord }
            cause = .ledger
            let affectsBody = event.type == "refresh"
                || (value["roomLive"] == .null && value["sessionId"].string.map { $0.utf8.elementsEqual(reading.sessionId.utf8) } != false)
            let position = try state.record(ordinal: provenance.ordinal, cursor: event.cursor,
                requirement: .snapshot(revision, requiresBody: affectsBody))
            if state.covered(position) { cause = .receipt; try await advanceBody(reading.id); return .ignore }
            return .notice(NativeBodyNotice(event: event, payload: value, reading: reading.id, id: position.id))
        } catch {
            guard bodyState === state, state.origin === provenance.origin else { try bodyUnavailable(reading) }
            let diagnostic = NativeBodyRepair(cause: cause, state: state)
            let failed = state.stream
            let repeated = state.repaired
            state.repaired = true; state.resetStream()
            await failed?.cancel()
            if repeated { throw error }
            return .repair(diagnostic)
        }
    }

    /** No caller-provided event, revision or cursor is accepted here. */
    public func applied(_ receipt: NativeBodyApplied) async throws {
        try await serializeCursor { try await self.applyBodyReceipt(receipt) }
    }

    private func applyBodyReceipt(_ receipt: NativeBodyApplied) async throws {
        guard let state = bodyState, state.authority.accepts(receipt.evidence) else { throw NativeFailure.expired }
        guard var offer = state.offers[receipt.evidence.id], offer.evidence === receipt.evidence else { return }
        if receipt.body != .none {
            if state.bodyRevision == nil || offer.bodyRevision > state.bodyRevision!
                || offer.bodyRevision == state.bodyRevision && offer.priority > state.bodyPriority {
                state.bodyRevision = offer.bodyRevision; state.bodyPriority = offer.priority
            }
            detailRevisions[state.reading.sessionId] = max(detailRevisions[state.reading.sessionId] ?? 0, offer.bodyRevision)
            detailOrder.removeAll { $0 == state.reading.sessionId }; detailOrder.append(state.reading.sessionId)
            while detailOrder.count > 16 { detailRevisions.removeValue(forKey: detailOrder.removeFirst()) }
        }
        if receipt.snapshot, let revision = offer.snapshotRevision { state.snapshotRevision = max(state.snapshotRevision ?? 0, revision) }
        offer.applied = true; state.offers[receipt.evidence.id] = offer
        if receipt.body == .assigned, let latest = state.latest, latest.evidence === receipt.evidence, latest.detail != .null {
            let session = state.reading.sessionId
            let streaming = latest.detail["summary"]["status"].string == "running"
            let alreadyPersisted = offer.from304 && memoryBodies[session]?.persisted == true && memoryBodies[session]?.etag == offer.etag
            // Keep streaming bodies in memory without blocking the actor on 2s sorted-key JSON encodes + fsync;
            // flush once when the run settles, on session switch (`expireBody`), or via `flushDirtyBodies()`.
            let shouldPersist = !alreadyPersisted && (!streaming || lastBodyDiskWrite[session] == nil)
            let scope = currentDataScope
            let generation = storeMemoryBody(session, instance: state.instanceId, dataScope: scope, etag: offer.etag,
                detail: latest.detail, storedBound: offer.storedBound, dirty: !alreadyPersisted, persisted: alreadyPersisted)
            if shouldPersist {
                let current = epoch
                let key = Self.bodyCacheKey(session, instance: state.instanceId, scope: scope)
                try await vault.storeBody(latest.detail.stored(), name: key, lease: state.lease)
                guard bodyState === state, epoch == current, state.authority.accepts(receipt.evidence) else { throw NativeFailure.expired }
                markBodyStored(session, generation: generation)
            }
        }
        try await persistBodyProgress(state.reading.id)
    }

    private func advanceBody(_ id: UUID) async throws {
        try await serializeCursor { try await self.persistBodyProgress(id) }
    }

    private func persistBodyProgress(_ id: UUID) async throws {
        guard let state = bodyState, state.reading.id == id else { throw NativeFailure.expired }
        try state.lease.requireValid()
        let prefix = state.pending.prefix(while: state.covered)
        guard let last = prefix.last else { state.pruneOffers(); return }
        if let cursor = prefix.compactMap(\.cursor).last {
            guard let applied = state.bodyRevision, applied <= (detailRevisions[state.reading.sessionId] ?? 0) else { return }
            let current = epoch, intent = state.streamAttempt
            try await loadCursors()
            guard bodyState === state, state.streamAttempt == intent, epoch == current, state.lease.valid else { throw NativeFailure.expired }
            let selected = state.reading.sessionId
            if let previous = cursors.first(where: { $0.selection == selected && $0.cursor.epoch == state.instanceId }),
               cursor.sequence < previous.cursor.sequence { throw NativeFailure.invalidRecord }
            var next = cursors.filter { $0.selection != selected }
            next.append(AppliedCursor(selection: selected, cursor: cursor, revision: applied))
            if next.count > 16 { next.removeFirst(next.count - 16) }
            noteCursors(next); appliedRevisions[selected] = applied
            if appliedRevisions.count > 16 { appliedRevisions = Dictionary(uniqueKeysWithValues: cursors.map { ($0.selection, $0.revision) }) }
        }
        state.persisted(through: last.ordinal)
    }

    public func events(sessionId: String? = nil, expectedLease: BodyLease? = nil) async throws -> NativeWorkspaceEvents {
        try await openEvents(sessionId: sessionId, expectedLease: expectedLease)
    }
    private func openEvents(sessionId: String?, expectedLease: BodyLease?, incremental: Bool = false, messages: Bool = false,
        reading: UUID? = nil, useCursor: Bool = true) async throws -> NativeWorkspaceEvents {
        let (connection, current) = try transport()
        if useCursor { try await loadCursors() }
        let selected = sessionId ?? ""
        let cursor = useCursor ? cursors.first { $0.selection == selected && $0.cursor.epoch == instance } : nil
        guard let lease = await verification.currentLease() else { throw NativeFailure.expired }
        if let expectedLease, !lease.sameWindow(as: expectedLease) { throw NativeFailure.expired }
        let stream = try await connection.events(sessionId: sessionId, lease: lease, cursor: cursor?.cursor, incremental: incremental, messages: messages)
        guard epoch == current else { await stream.cancel(); throw NativeFailure.unavailable }
        return NativeWorkspaceEvents(events: stream.events, stream: stream, epoch: current, selection: selected, lease: lease, bodyReading: reading)
    }
    /** Closes only the matching body authorization; the authenticated transport and encrypted pending writes remain. */
    public func invalidateContentWindow(_ lease: BodyLease) async {
        guard await verification.invalidate(lease) else { return }
        for (_, item) in inflightPrefetches { item.task.cancel() }
        inflightPrefetches.removeAll()
        memoryBodies.removeAll(); memoryBodyOrder.removeAll(); lastBodyDiskWrite.removeAll()
    }
    public func accepts(_ event: NativeEvent, from stream: NativeWorkspaceEvents, sessionId: String?) throws -> Bool {
        try acceptEvent(event, from: stream, sessionId: sessionId) != nil
    }
    /** Validates an event off the main actor and returns its already-decoded JSON payload (`.null` for empty control frames) when accepted. */
    public func acceptEvent(_ event: NativeEvent, from stream: NativeWorkspaceEvents, sessionId: String?) throws -> NativeJSON? {
        let selected = sessionId ?? ""
        guard stream.bodyReading == nil, stream.epoch == epoch, stream.selection == selected else { return nil }
        guard let provenance = event.provenance, provenance.origin === stream.stream.origin else { return nil }
        if stream.lease?.valid != true { return nil }
        let value = event.data.isEmpty ? NativeJSON.null : try NativeJSON.decode(event.data)
        let reset = event.type == "refresh" && value["type"].string == "refresh" && value["resumeRequired"].bool
        let saved = cursors.first { $0.selection == selected && $0.cursor.epoch == instance }
        if event.type != "heartbeat" && event.type != "resumed" {
            guard value["type"].string == event.type else { return nil }
        }
        if let cursor = event.cursor {
            guard cursor.epoch == instance else { return (reset && value["instanceId"].string == cursor.epoch) ? value : nil }
            if !reset, let saved, cursor.sequence <= saved.cursor.sequence { return nil }
        }
        if event.type == "heartbeat" || event.type == "resumed" { return event.cursor?.epoch == instance ? value : nil }
        guard ["refresh", "tasks-invalidated", "task-state", "host-state"].contains(event.type) else { return nil }
        if event.type == "refresh", value["instanceId"].string != nil, value["instanceId"].string != instance { return value }
        guard value["instanceId"].string == instance else { return nil }
        let applied = max(saved?.revision ?? 0, appliedRevisions[selected] ?? 0)
        if event.type != "host-state" { guard let next = value["revision"].integer, reset || next >= applied else { return nil } }
        if event.type == "task-state" { return value["sessionId"].string == sessionId ? value : nil }
        return value
    }
    public func acknowledge(_ event: NativeEvent, from stream: NativeWorkspaceEvents, sessionId: String?, appliedRevision: UInt64) async throws {
        let selected = sessionId ?? ""
        try await serializeCursor { try await self.applyAcknowledgement(event, from: stream, selected: selected, revision: appliedRevision) }
    }
    public func forgetCursor(sessionId: String?) async throws {
        let selected = sessionId ?? ""
        try await serializeCursor { try await self.removeCursor(selected) }
    }
    private func serializeCursor(_ operation: @escaping @Sendable () async throws -> Void) async throws {
        let previous = cursorTail
        let task = Task { if let previous { await previous.value }; try await operation() }
        cursorTail = Task { _ = try? await task.value }
        try await task.value
    }
    private func applyAcknowledgement(_ event: NativeEvent, from stream: NativeWorkspaceEvents, selected: String, revision applied: UInt64) async throws {
        guard stream.bodyReading == nil, stream.epoch == epoch, stream.selection == selected, applied <= LinkBytes.maximumInteger,
              let currentInstance = instance else { throw NativeFailure.unavailable }
        guard let provenance = event.provenance, provenance.origin === stream.stream.origin else { throw NativeFailure.invalidRecord }
        guard let lease = stream.lease else { throw NativeFailure.expired }; try lease.requireValid()
        try await loadCursors()
        let fetched = selected.isEmpty ? revision : detailRevisions[selected] ?? 0
        guard applied <= fetched, applied >= (appliedRevisions[selected] ?? 0) else { throw NativeFailure.invalidRecord }
        if !event.data.isEmpty, event.type != "host-state" {
            let value = try NativeJSON.decode(event.data)
            guard value["instanceId"].string == currentInstance, let next = value["revision"].integer, next <= applied else { throw NativeFailure.invalidRecord }
        }
        if let cursor = event.cursor {
            guard cursor.epoch == currentInstance else { throw NativeFailure.invalidRecord }
            if let saved = cursors.first(where: { $0.selection == selected && $0.cursor.epoch == currentInstance }) {
                guard cursor.sequence >= saved.cursor.sequence, applied >= saved.revision else { throw NativeFailure.invalidRecord }
            }
            var next = cursors.filter { $0.selection != selected }
            next.append(AppliedCursor(selection: selected, cursor: cursor, revision: applied))
            if next.count > 16 { next.removeFirst(next.count - 16) }
            guard stream.epoch == epoch else { throw NativeFailure.unavailable }
            noteCursors(next)
        }
        appliedRevisions[selected] = applied
        if appliedRevisions.count > 16 { appliedRevisions = Dictionary(uniqueKeysWithValues: cursors.map { ($0.selection, $0.revision) }) }
    }
    /** A forgotten cursor leaves the vault at once; resuming from it would only ask for the same checkpoint again. */
    private func removeCursor(_ selected: String) async throws {
        try await loadCursors()
        let hadCursor = cursors.contains { $0.selection == selected }
        let hadApplied = appliedRevisions.removeValue(forKey: selected) != nil
        guard hadCursor || hadApplied else { return }
        if hadCursor {
            cursors = cursors.filter { $0.selection != selected }
            cursorsDirty = true
            try await writeCursors()
        }
    }
    private func noteCursors(_ next: [AppliedCursor]) {
        cursors = next; cursorsDirty = true
        guard cursorFlush == nil else { return }
        cursorFlush = Task { [weak self] in
            try? await Task.sleep(for: Self.cursorFlushDelay)
            guard !Task.isCancelled else { return }
            await self?.flushCursors(scheduled: true)
        }
    }
    /** Writes the applied cursors now, in order behind every cursor change already asked for; a locked vault keeps them for later. */
    public func flushCursors() async { await flushCursors(scheduled: false) }
    private func flushCursors(scheduled: Bool) async {
        if !scheduled { cursorFlush?.cancel() }
        cursorFlush = nil
        try? await serializeCursor { try await self.writeCursors() }
    }
    private func writeCursors() async throws {
        guard cursorsDirty, revocation == nil else { return }
        cursorsDirty = false
        do { try await vault.storeMetadata(JSONEncoder().encode(cursors), name: "event-cursors") }
        catch { cursorsDirty = true; throw error }
    }
    private func loadCursors() async throws {
        guard !cursorsLoaded else { return }
        let data = try await vault.metadata(name: "event-cursors")
        guard !cursorsLoaded else { return }
        let decoded = try data.map { try JSONDecoder().decode([AppliedCursor].self, from: $0) } ?? []
        guard decoded.count <= 16, Set(decoded.map(\.selection)).count == decoded.count else { throw NativeFailure.storageUnavailable }
        for value in decoded {
            guard value.selection.isEmpty || LinkBytes.matches(value.selection, "[A-Za-z0-9_-]{1,160}"), value.revision <= LinkBytes.maximumInteger else { throw NativeFailure.storageUnavailable }
            _ = try NativeEventCursor.parse("\(value.cursor.epoch):\(value.cursor.sequence)")
        }
        cursors = decoded; cursorsLoaded = true
    }
    @discardableResult public func closeOpening() async -> Bool {
        if let closingOpening { return await closingOpening.value }
        let dirtyBody: (name: String, detail: NativeJSON, lease: BodyLease)? = {
            guard let state = bodyState, state.lease.valid,
                  let cached = memoryBodies[state.reading.sessionId], cached.dirty,
                  cached.instance == instance, cached.dataScope == currentDataScope else { return nil }
            return (Self.bodyCacheKey(state.reading.sessionId, instance: cached.instance, scope: cached.dataScope), cached.detail, state.lease)
        }()
        let previous = connection, lastSnapshot = acceptedSnapshot
        connection = nil; reopen = nil; acceptedSnapshot = nil; installedKind = nil
        installedTransport?.withdraw(); installedTransport = nil
        attempt = UUID(); epoch = UUID(); instance = nil; revision = 0
        bodyAttempt = UUID(); bodyState?.withdraw(); bodyState = nil
        metadata = .null; metadataEtag = nil
        for (_, item) in inflightPrefetches { item.task.cancel() }
        inflightPrefetches.removeAll()
        detailRevisions = [:]; detailOrder = []; appliedRevisions = [:]
        memoryBodies.removeAll(); memoryBodyOrder.removeAll(); lastBodyDiskWrite.removeAll()
        let closing = Task {
            if let dirtyBody, dirtyBody.lease.valid, let bytes = try? dirtyBody.detail.stored() {
                try? await vault.storeBody(bytes, name: dirtyBody.name, lease: dirtyBody.lease)
            }
            await verification.closeOpening()
            await directoryResolver.close()
            await cancelFileTransfer()
            await previous?.close()
            // The regular writer may still be crossing to the vault. Flush the last accepted projection before locking it.
            var cacheSafe = revocation == nil
            if let lastSnapshot, cacheSafe {
                // Forced: an unchanged list skipped while connected is stored here with its newest `hostTime`.
                do { try await vault.storeSnapshot(lastSnapshot, force: true) }
                catch {
                    do { try await vault.remove(name: "snapshot", body: false) }
                    catch { cacheSafe = false }
                }
            }
            await flushCursors()
            await vault.lock()
            return cacheSafe
        }
        closingOpening = closing
        return await closing.value
    }
    func cancelFileTransfer() async {
        if let operation = bulkRun { operation.cancel(); _ = try? await operation.value }
        if let operation = uploadRun { uploadInterrupted = true; operation.cancel(); _ = try? await operation.value }
        await closeCompanion()
        await closeUploadLane()
    }
    /** Returns once the explicit-transfer companions' cover has ended and the connections have closed. */
    public func waitForCompanion() async {
        await bulkCover?.value; await bulkClosing?.value
        await uploadCover?.value; await uploadClosing?.value
    }
    func closeCompanion() async {
        bulkCover?.cancel(); bulkCover = nil
        if let closing = bulkClosing { await closing.value; return }
        let previous = bulk; bulk = nil
        guard let previous else { return }
        let closing = Task { await previous.connection.close() }; bulkClosing = closing
        await closing.value; bulkClosing = nil
    }
    private func transport() throws -> (NativeHTTPConnection, UUID) {
        guard revocation == nil else { throw NativeFailure.revoked }
        guard let connection else { throw NativeFailure.unavailable }; return (connection, epoch)
    }
    private func responseFailure(_ response: NativeHTTPResponse, lease: BodyLease?) async -> NativeFailure {
        let value = try? NativeJSON.decode(response.body)
        let code = value?["error"].string
        if ["native-verification-required", "native-verification-invalid", "native-verification-superseded"].contains(code ?? "") {
            // An old response cannot invalidate a newer local verification lease.
            _ = await verification.invalidate(lease)
            return .expired
        }
        if ["workspace-changed", "workspace-disabled", "permission-drift"].contains(code ?? "") { return .contextChanged }
        if ["transcript-page-changed", "agent-changed", "agent-memory-deleted", "automation-changed", "queue-order", "queue-steer-unavailable", "queue-content-changed",
            "queue-run-changed", "side-question-page-changed"].contains(code ?? "") { return .changedElsewhere }
        if code == "terminal-running" { return .terminalOpen }
        if response.status == 429 { return .busy }
        if code == "subagent-not-stoppable" { return .notStoppable }
        if code == "background-not-stoppable" { return .workNotStoppable }
        if code == "command-not-movable" { return .commandNotMovable }
        if code == "session-archived" { return .sessionArchived }
        if code == "harness-session-lost" { return .sessionLost }
        if code == "task-state-too-large" { return .tooLarge }
        if response.status == 401 || response.status == 403 { return .forbidden }
        if response.status == 408 || response.status >= 500 { return .resultUnknown }
        return .unsupported
    }
    private func beginSnapshotRead() -> UInt64 {
        snapshotRead += 1
        return snapshotRead
    }
    private static func validSnapshotEtag(_ value: String?) -> String? {
        guard let value, LinkBytes.matches(value, "\"snap-[a-f0-9]{32}\"") else { return nil }
        return value
    }
    private func candidateSnapshotEtag(windowOpen: Bool) -> String? {
        guard let state = metadataEtag, metadata != .null,
              state.instance == instance, state.dataScope == currentDataScope,
              state.windowOpen == windowOpen else { return nil }
        return state.etag
    }
    private func resolveSnapshotResponse(
        _ response: NativeHTTPResponse,
        expectedEtag: String?,
        expectedWindowOpen: Bool,
        on connection: NativeHTTPConnection
    ) async throws -> (snapshot: NativeJSON, etag: String?, from304: Bool) {
        if response.status == 304 {
            if let expectedEtag,
               let state = metadataEtag,
               state.etag == expectedEtag,
               let currentInstance = instance,
               state.instance == currentInstance,
               state.dataScope == currentDataScope,
               state.windowOpen == expectedWindowOpen,
               response.headers["etag"] == expectedEtag,
               response.headers["x-latch-instance"] == currentInstance,
               response.headers["x-latch-window"] == (expectedWindowOpen ? "1" : "0"),
               let revText = response.headers["x-latch-revision"],
               let rev = UInt64(revText), rev <= LinkBytes.maximumInteger, rev >= revision,
               metadata != .null,
               metadata["device"]["id"].string == device.deviceId,
               metadata["device"]["dataScope"].string == currentDataScope {
                var object = metadata.object
                object["revision"] = .number(Double(rev))
                if let hostTime = response.headers["x-latch-host-time"], !hostTime.isEmpty, hostTime.utf8.count <= 64 {
                    object["hostTime"] = .string(hostTime)
                }
                if metadata["tasksComplete"].bool,
                   let tasksAsOf = response.headers["x-latch-tasks-as-of"], !tasksAsOf.isEmpty, tasksAsOf.utf8.count <= 64 {
                    object["tasksAsOf"] = .string(tasksAsOf)
                }
                return (.object(object), expectedEtag, true)
            }
            metadataEtag = nil
            let full = try await connection.request(.get, path: "/link/api/snapshot")
            let value = try parseCheckpoint(full)
            return (value, Self.validSnapshotEtag(full.headers["etag"]), false)
        }
        let value = try parseCheckpoint(response)
        return (value, Self.validSnapshotEtag(response.headers["etag"]), false)
    }
    /** A later read can finish listing the Harnesses without a revision bump. A late equal-revision reply must not undo it. */
    private func acceptSnapshot(
        _ value: NativeJSON,
        read: UInt64,
        installing: Bool = false,
        etag: String? = nil,
        windowOpen: Bool = false
    ) throws -> NativeSnapshotWrite {
        guard let instance = value["instanceId"].string, let revision = value["revision"].integer else { throw NativeFailure.invalidRecord }
        if let acceptedSnapshot, self.instance == instance,
           (revision <= self.revision && read < acceptedRead) || (installing && revision < self.revision) {
            return acceptedSnapshot
        }
        let projection = Self.listMetadata(value)
        try adoptCheckpoint(value)
        acceptedRead = read
        snapshotOrder += 1
        // Never cache an ETag for an incomplete initial Harness listing (`tasksComplete != true`), so startup recovery
        // polls always read unconditionally until the Host reports a complete listing.
        metadataEtag = value["tasksComplete"].bool
            ? etag.map {
                SnapshotEtagState(etag: $0, instance: instance, dataScope: value["device"]["dataScope"].string ?? "", windowOpen: windowOpen)
            }
            : nil
        var content = projection.object; content.removeValue(forKey: "hostTime")
        let write = NativeSnapshotWrite(order: snapshotOrder, instance: instance, revision: revision, projection: projection, content: .object(content))
        acceptedSnapshot = write
        return write
    }
    private func persistCurrentSnapshot(_ write: NativeSnapshotWrite, epoch expected: UUID) async throws -> NativeListCheckpoint {
        var pending = write
        for _ in 0..<8 {
            try await vault.storeSnapshot(pending)
            guard epoch == expected, let transport = installedTransport, transport.valid, let latest = acceptedSnapshot else {
                throw NativeFailure.unavailable
            }
            // A newer snapshot may have arrived while the vault was busy. Return only the current, stored projection.
            if pending.order == latest.order { return NativeListCheckpoint(value: metadata, order: latest.order, transport: transport) }
            pending = latest
        }
        throw NativeFailure.unavailable
    }

    private func parseCheckpoint(_ response: NativeHTTPResponse) throws -> NativeJSON {
        guard response.status == 200 else { throw NativeFailure.unavailable }
        let value = try NativeJSON.decode(response.body)
        guard value["device"]["id"].string == device.deviceId, let id = value["instanceId"].string,
              LinkBytes.matches(id, "[A-Za-z0-9_-]{1,128}"), value["revision"].integer != nil else { throw NativeFailure.identityMismatch }
        return value
    }
    private func adoptCheckpoint(_ value: NativeJSON) throws {
        guard let id = value["instanceId"].string, let next = value["revision"].integer else { throw NativeFailure.invalidRecord }
        if instance == id, next < revision { throw NativeFailure.invalidRecord }
        let changedAccess = metadata != .null && ["status", "scopes", "dataScope"].contains { metadata["device"][$0] != value["device"][$0] }
        if instance != id || changedAccess {
            accessEpoch = UUID()
            metadataEtag = nil
            for (_, item) in inflightPrefetches { item.task.cancel() }
            inflightPrefetches.removeAll()
            memoryBodies.removeAll(); memoryBodyOrder.removeAll(); lastBodyDiskWrite.removeAll()
            let previous = bodyState?.stream
            bodyAttempt = UUID(); bodyState?.withdraw(accessChanged: instance == id && changedAccess); bodyState = nil
            if let previous { Task { await previous.cancel() } }
        }
        if instance != id { detailRevisions = [:]; detailOrder = []; appliedRevisions = [:] }
        instance = id; revision = next; metadata = value
    }
    private static func listMetadata(_ value: NativeJSON) -> NativeJSON {
        func select(_ value: NativeJSON, keys: [String]) -> NativeJSON {
            .object(Dictionary(uniqueKeysWithValues: keys.map { ($0, value[$0]) }))
        }
        var result: [String: NativeJSON] = ["instanceId": value["instanceId"], "revision": value["revision"], "approvals": .array([]),
            "device": select(value["device"], keys: ["id", "status", "scopes", "dataScope"]),
            "tasks": .array(value["tasks"].array.filter { $0["projectCoordinatorOf"] == .null }.map { select($0, keys: ["id", "title", "status", "updatedAt", "pinned", "archived", "pendingQuestions", "harnessId", "workspaceId", "runId", "level", "personal", "pluginIds", "mode", "branch", "runOutcome", "runEnd", "permissionDrift", "agent", "generalChat", "automationId", "origin", "reviewOf", "roomOf"]) }),
            // Enough to draw the shelves, the tabs and the engine's name offline; paths, models and settings stay out.
            "catalog": .object(["workspaces": .array(value["catalog"]["workspaces"].array.map { select($0, keys: ["id", "name"]) }),
                "harnesses": .array(value["catalog"]["harnesses"].array.map { .object(["id": $0["id"], "level": $0["level"], "capabilities": .object(["display": $0["capabilities"]["display"]])]) }),
                "features": select(value["catalog"]["features"], keys: ["customAgents", "agentRooms", "agentRoomsRemote", "automations", "appPages", "workItems", "workItemTurns", "workProposals", "teams", "autoTeam", "autoTeamEdits", "sideQuestions"])]),
            "apps": .array(value["apps"].array.filter { $0["placement"].string != "settings" }
                .map { select($0, keys: ["pluginId", "appId", "title", "icon", "pluginName", "version", "revision", "capabilities", "dataVersion", "status", "bundleHash"]) }),
            "hostTime": value["hostTime"]]
        if PhoneWorkItems.supported(value) { result["items"] = PhoneWorkItems.withoutBody(value)["items"] }
        return .object(result)
    }
}

/** A chunked upload's progress for its row: the parts the Host has plus the bytes of parts in flight, never backwards. */
final class PhoneUploadProgress: @unchecked Sendable {
    private let lock = NSLock(), total: Int, report: (@Sendable (Int, Int) -> Void)?
    private var confirmed = Set<Int>(), flying: [Int: Int] = [:], shown = 0
    init(total: Int, report: (@Sendable (Int, Int) -> Void)?) { self.total = total; self.report = report }
    private func bytes(_ index: Int) -> Int { min(PhoneAttachments.streamBytes, total - index * PhoneAttachments.streamBytes) }
    /** What the Host has; silent unless a part just landed, so an upload that sends nothing reports nothing. */
    func confirm(_ parts: Set<Int>, publish: Bool = false) {
        lock.lock(); confirmed = parts; flying = flying.filter { !parts.contains($0.key) }
        let value = publish ? next() : nil; lock.unlock()
        if let value { report?(value, total) }
    }
    func sending(_ index: Int, _ done: Int) {
        lock.lock(); if !confirmed.contains(index) { flying[index] = done }
        let value = next(); lock.unlock()
        if let value { report?(value, total) }
    }
    /** The upload starts over on the Host: the row keeps what it showed until this passes it. */
    func restart() { lock.lock(); confirmed = []; flying = [:]; lock.unlock() }
    private func next() -> Int? {
        let value = confirmed.reduce(0) { $0 + bytes($1) } + flying.values.reduce(0, +)
        guard value > shown else { return nil }
        shown = value; return value
    }
}
