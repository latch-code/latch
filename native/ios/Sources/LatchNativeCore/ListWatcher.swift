import Foundation

/** Another computer the list looks at: its own pinned identity and its own ways in, never the selected computer's. */
public struct NativeWatchTarget: Sendable {
    public let id: String
    public let device: PreparedNativeDevice
    public let mode: NativeConnectionMode
    public let candidates: @Sendable () async throws -> [NativePathCandidate]
    public init(id: String, device: PreparedNativeDevice, mode: NativeConnectionMode = .auto,
                candidates: @escaping @Sendable () async throws -> [NativePathCandidate]) {
        self.id = id; self.device = device; self.mode = mode; self.candidates = candidates
    }
}

public enum NativeComputerState: String, Sendable, Equatable {
    case connecting, online, offline, revoked
    case wrongHost = "wrong-host"
}

/** What one other computer's own snapshot said, under the `token` of the `watch` call it was read for. */
public struct NativeWatchReading: Sendable {
    public let token: UUID
    public let id: String
    public let state: NativeComputerState
    /** Rows only (`NativeListWatcher.rows`), from the last snapshot this computer answered; kept while it is away, empty once it is not that computer or has removed this device. */
    public let list: NativeJSON
    public let lastSeen: Date?
    /** The Root-signed removal of this device, bound to that computer and this device; the App retires the profile with it. */
    public let revocation: VerifiedNativeRevocation?
    public init(token: UUID, id: String, state: NativeComputerState, list: NativeJSON, lastSeen: Date?, revocation: VerifiedNativeRevocation? = nil) {
        self.token = token; self.id = id; self.state = state; self.list = list; self.lastSeen = lastSeen; self.revocation = revocation
    }
}

/**
 * Read-only list connections to the computers that are not selected: `GET /link/api/snapshot`, which the Host answers
 * outside a content window, after `GET /link/api/native/revocation`, and nothing else. No window is opened, no detail
 * read, no event stream subscribed and no write sent, not even a revocation acknowledgement; a verified revocation is
 * handed to the App with the reading, and that computer is never dialled again. At most `limit` connections are open:
 * the computers of the current batch are read every `interval`, and with more computers the batch moves on every
 * `rotation`, closing the connections that leave it. A computer that does not answer is tried again after a back-off
 * that doubles up to `backoffCap`. Each read rechecks the token of the `watch` call it belongs to after every wait, so a
 * snapshot that arrives after a change is dropped, and a reading is published under the same isolation as `watch`,
 * `close` and `networkChanged`, never after one of them returned.
 */
public actor NativeListWatcher {
    public static let paths: Set<String> = ["/link/api/native/revocation", "/link/api/snapshot"]
    private struct Known {
        var state: NativeComputerState
        var list: NativeJSON = .null
        var lastSeen: Date?
        var instance: String?
        var revision: UInt64 = 0
        var etag: String?
        var revocation: VerifiedNativeRevocation?
        /** The watch token the removal was last handed over under: once per watch. */
        var reported: UUID?
        var failures = 0
        var due = ContinuousClock.now
    }
    /** Not that computer: the snapshot names another device. A failed dial is never this; it says only that the way in did not work. */
    private struct NotThatComputer: Error {}
    private let limit: Int
    private let interval: Duration
    private let relayInterval: Duration
    private let rotation: Duration
    private let backoffCap: Duration
    private let dialTimeout: Duration
    private let requestTimeout: Int64
    private let publish: @Sendable (NativeWatchReading) -> Void
    private var token = UUID()
    private var paddingMode: NativePaddingMode = .adaptive
    private var targets: [NativeWatchTarget] = []
    private var start = 0
    private var connections: [String: NativeHTTPConnection] = [:]
    private var known: [String: Known] = [:]
    private var loop: Task<Void, Never>?
    private var sent: [String] = []
    private var dials: [String: Int] = [:]
    public init(limit: Int = 3, interval: Duration = .seconds(15), relayInterval: Duration? = nil, rotation: Duration = .seconds(60), backoffCap: Duration = .seconds(300),
        dialTimeout: Duration = .seconds(16), requestTimeout: Int64 = 8, publish: @escaping @Sendable (NativeWatchReading) -> Void) {
        self.limit = max(1, min(limit, 3)); self.interval = interval; self.relayInterval = relayInterval ?? max(interval, .seconds(45))
        self.rotation = rotation; self.backoffCap = backoffCap
        self.dialTimeout = dialTimeout; self.requestTimeout = max(1, min(requestTimeout, 30)); self.publish = publish
    }
    /** Updates the relay padding mode for active and future watched computer connections. */
    public func setPaddingMode(_ mode: NativePaddingMode) async {
        paddingMode = mode
        for connection in connections.values { await connection.setPaddingMode(mode) }
    }
    /** Replaces the computers looked at; connections to the ones left out close now. */
    public func watch(_ next: [NativeWatchTarget], token value: UUID) {
        token = value
        let keep = Set(next.map(\.id))
        for target in next where targets.contains(where: { $0.id == target.id && $0.mode != target.mode }) {
            if let connection = connections.removeValue(forKey: target.id) { Task { await connection.close() } }
            known[target.id]?.failures = 0
            known[target.id]?.due = .now
        }
        for (id, connection) in connections where !keep.contains(id) { connections[id] = nil; Task { await connection.close() } }
        known = known.filter { keep.contains($0.key) }
        targets = Array(next.prefix(16)); start = 0
        restart()
    }
    /** Immediately drops and closes one computer's watcher connection before switching primary focus to it. */
    public func drop(id: String) async {
        targets.removeAll { $0.id == id }
        known.removeValue(forKey: id)
        if let connection = connections.removeValue(forKey: id) {
            await connection.close()
        }
    }
    /** The network changed: every connection closes, back-offs reset, and the same computers are read again on the new path. */
    public func networkChanged(deferRestart: Bool = false) {
        for connection in connections.values { Task { await connection.close() } }
        connections = [:]
        for id in known.keys { known[id]?.failures = 0; known[id]?.due = .now }
        if deferRestart {
            loop?.cancel(); loop = nil
        } else {
            restart()
        }
    }
    /** Resumes polling after a deferred network-change stagger once the primary computer has settled. */
    public func resumeAfterNetworkChange() {
        guard !targets.isEmpty, loop == nil else { return }
        restart()
    }
    /** Background or a lock: every connection closes and nothing more is published until the next `watch`. */
    public func close() {
        token = UUID(); loop?.cancel(); loop = nil; targets = []
        for connection in connections.values { Task { await connection.close() } }
        connections = [:]
    }
    /** Method and path of every request sent, oldest first, at most 64; and how often each computer was dialled. For tests. */
    public func requests() -> [String] { sent }
    public func dialCount(_ id: String) -> Int { dials[id] ?? 0 }
    public func openConnections() -> Int { connections.count }
    /** What the list keeps of a snapshot: the rows 等你处理 is judged from, and nothing of a session's content, path or project. */
    public static func rows(_ value: NativeJSON) -> NativeJSON {
        func select(_ value: NativeJSON, _ keys: [String]) -> NativeJSON {
            .object(Dictionary(uniqueKeysWithValues: keys.compactMap { value[$0] == .null ? nil : ($0, value[$0]) }))
        }
        let tasks = value["tasks"].array.prefix(2_000).compactMap { task -> NativeJSON? in
            if task["reviewOf"] != .null { return nil }
            var row = select(task, ["id", "title", "status", "updatedAt", "archived", "pendingQuestions"]).object
            if task["roomOf"] != .null { row["roomOf"] = .bool(true) }
            let live = task["live"]
            if live != .null {
                var kept = select(live, ["activity", "silent", "lastEventAt"]).object
                if live["unrecognized"]["at"] != .null { kept["unrecognized"] = .object(["at": live["unrecognized"]["at"]]) }
                row["live"] = .object(kept)
            }
            return .object(row)
        }
        return .object(["instanceId": value["instanceId"], "revision": value["revision"], "hostTime": value["hostTime"],
            "device": select(value["device"], ["id", "status"]), "tasks": .array(Array(tasks))])
    }
    /** Primary and backup from this computer's own signed book. No directory lookup or parallel dialing. */
    public static func relayCandidates(device: PreparedNativeDevice, keys: any NativeIdentityProvider) -> [NativePathCandidate] {
        let now = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        guard let book = try? AddressBookCodec.verify(device.signedAddressBook, rootSpki: device.rootSpki, deviceId: device.deviceId,
            nowMs: now, priorGeneration: device.bookGeneration, priorHash: device.bookHash) else { return [] }
        var relays: [NativePathCandidate] = []
        for endpoint in NativeRelayOrder.available(book) {
            guard (try? NativeRelayAdmission.current(endpoint: endpoint, bookExpiresAt: book.expiresAt, nowMs: now)) != nil else { continue }
            let candidate = try? NativePathCandidate(id: "relay-" + LinkBytes.hex(endpoint.relayId), kind: .relay) {
                let pass = try NativeRelayAdmission.current(endpoint: endpoint, bookExpiresAt: book.expiresAt,
                    nowMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000)))
                return try await NativeHTTPConnection.relay(endpoint: endpoint, admission: pass, rootSpki: device.rootSpki, knockKey: device.knockKey, identity: keys.identity())
            }
            if let candidate { relays.append(candidate) }
            if relays.count == 2 { break }
        }
        return relays
    }
    /** Watchers try one route at a time, with the same preference as the selected computer. */
    public static func orderedCandidates(_ candidates: [NativePathCandidate], mode: NativeConnectionMode) -> [NativePathCandidate] {
        let relays = candidates.filter { $0.kind == .relay }.prefix(2)
        let directs = candidates.filter { $0.kind == .direct }.prefix(2)
        switch mode {
        case .auto: return Array(directs + relays)
        case .relayPreferred: return Array(relays + directs)
        case .relayOnly: return Array(relays)
        }
    }
    private func restart() {
        loop?.cancel(); loop = nil
        guard !targets.isEmpty else { return }
        let current = token
        loop = Task { await self.run(current) }
    }
    private func run(_ current: UUID) async {
        var moved = ContinuousClock.now
        while !Task.isCancelled, token == current {
            let active = window(), ids = Set(active.map(\.id))
            // Only the batch holds connections: never more than `limit` open.
            for (id, connection) in connections where !ids.contains(id) { connections[id] = nil; await connection.close() }
            guard token == current, !Task.isCancelled else { return }
            await withTaskGroup(of: Void.self) { group in
                for target in active { group.addTask { await self.poll(target, current) } }
            }
            guard !Task.isCancelled, token == current else { return }
            if targets.count > limit, moved.duration(to: .now) >= rotation {
                start = (start + limit) % max(1, targets.count); moved = .now
                continue
            }
            let now = ContinuousClock.now
            let fastRetry = active.compactMap { target -> Duration? in
                guard let entry = known[target.id], entry.failures == 1, entry.state != .revoked, entry.state != .wrongHost else { return nil }
                return entry.due > now ? now.duration(to: entry.due) : .milliseconds(10)
            }.min()
            try? await Task.sleep(for: min(interval, fastRetry ?? interval))
        }
    }
    private func window() -> [NativeWatchTarget] {
        guard targets.count > limit else { return targets }
        return (0..<limit).map { targets[(start + $0) % targets.count] }
    }
    private func current(_ id: String, _ value: UUID) -> Bool { token == value && !Task.isCancelled && targets.contains { $0.id == id } }
    private func emit(_ id: String, _ value: UUID) {
        guard current(id, value), let entry = known[id] else { return }
        publish(NativeWatchReading(token: value, id: id, state: entry.state, list: entry.list, lastSeen: entry.lastSeen, revocation: entry.revocation))
    }
    private func poll(_ target: NativeWatchTarget, _ value: UUID) async {
        // A removal is final for this identity: it is never dialled again, only reported once more to a new watch.
        if let entry = known[target.id], entry.state == .revoked {
            if entry.reported != value { known[target.id]?.reported = value; emit(target.id, value) }
            return
        }
        if let entry = known[target.id], ContinuousClock.now < entry.due { return }
        if known[target.id] == nil { known[target.id] = Known(state: .connecting); emit(target.id, value) }
        var reusedOpenConnection = connections[target.id] != nil
        for attempt in 0..<2 {
            do {
                let connection = try await connection(target, value)
                let existing = known[target.id]
                let candidateTag: String? = {
                    guard let existing, existing.instance != nil, existing.list != .null,
                          let tag = existing.etag, LinkBytes.matches(tag, "\"snap-[a-f0-9]{32}\"") else { return nil }
                    return tag
                }()
                let snapTimeout: Int64 = connection.usesRelay ? max(requestTimeout, 20) : requestTimeout
                var response = try await get(connection, "/link/api/snapshot", target.id, value,
                    headers: candidateTag.map { ["if-none-match": $0] } ?? [:], timeoutSeconds: snapTimeout)
                // Removed while connected: the same connection still reads the removal, so it is known without dialling again.
                if [401, 403].contains(response.status) { try await readRevocation(connection, target, value) }
                if response.status == 304 {
                    if let candidateTag, let existing, let cachedInstance = existing.instance,
                       response.headers["etag"] == candidateTag,
                       response.headers["x-latch-instance"] == cachedInstance,
                       response.headers["x-latch-window"] == "0",
                       let revText = response.headers["x-latch-revision"],
                       let rev = UInt64(revText), rev <= LinkBytes.maximumInteger,
                       rev >= existing.revision,
                       current(target.id, value), connections[target.id] === connection {
                        var entry = existing
                        entry.failures = 0
                        entry.due = connection.usesRelay && paddingMode == .adaptive
                            ? ContinuousClock.now.advanced(by: relayInterval)
                            : ContinuousClock.now.advanced(by: interval)
                        entry.state = .online
                        entry.lastSeen = Date()
                        entry.revision = rev
                        var listObject = entry.list.object
                        listObject["revision"] = .number(Double(rev))
                        if let hostTime = response.headers["x-latch-host-time"], !hostTime.isEmpty, hostTime.utf8.count <= 64 {
                            listObject["hostTime"] = .string(hostTime)
                        }
                        entry.list = .object(listObject)
                        known[target.id] = entry; emit(target.id, value)
                        return
                    }
                    // Any header drift falls back to an unconditional snapshot read without reusing the stale tag.
                    known[target.id]?.etag = nil
                    response = try await get(connection, "/link/api/snapshot", target.id, value, timeoutSeconds: snapTimeout)
                    if [401, 403].contains(response.status) { try await readRevocation(connection, target, value) }
                }
                guard response.status == 200 else { throw NativeFailure.unavailable }
                let snapshot = try NativeJSON.decode(response.body)
                guard current(target.id, value), connections[target.id] === connection else { return }
                // The connection is pinned to this computer's Root and this device's credential; the snapshot names the same device.
                guard snapshot["device"]["id"].string == target.device.deviceId else { throw NotThatComputer() }
                guard let instance = snapshot["instanceId"].string, LinkBytes.matches(instance, "[A-Za-z0-9_-]{1,128}"),
                      let revision = snapshot["revision"].integer else { throw NativeFailure.invalidRecord }
                var entry = known[target.id] ?? Known(state: .online)
                entry.failures = 0
                // Space relay watcher polls out past the 30 s adaptive idle tier so background computers do not wake relays every 15 s.
                entry.due = connection.usesRelay && paddingMode == .adaptive
                    ? ContinuousClock.now.advanced(by: relayInterval)
                    : ContinuousClock.now.advanced(by: interval)
                if entry.instance == instance, revision < entry.revision { known[target.id] = entry; return }
                let tag = response.headers["etag"].flatMap { LinkBytes.matches($0, "\"snap-[a-f0-9]{32}\"") ? $0 : nil }
                entry.state = .online; entry.list = Self.rows(snapshot); entry.lastSeen = Date(); entry.instance = instance; entry.revision = revision; entry.etag = tag
                known[target.id] = entry; emit(target.id, value)
                return
            } catch {
                guard current(target.id, value) else { return }
                if let connection = connections.removeValue(forKey: target.id) { Task { await connection.close() } }
                if attempt == 0, reusedOpenConnection, !(error is Revoked), !(error is NotThatComputer) {
                    reusedOpenConnection = false
                    continue
                }
                var entry = known[target.id] ?? Known(state: .offline)
                if let proof = (error as? Revoked)?.proof {
                    entry.state = .revoked; entry.list = .null; entry.etag = nil; entry.revocation = proof; entry.reported = value
                    entry.failures += 1
                    entry.due = ContinuousClock.now.advanced(by: min(backoffCap, interval * (1 << min(entry.failures - 1, 10))))
                    known[target.id] = entry; emit(target.id, value)
                    return
                } else if error is NotThatComputer {
                    // Nothing it said is shown as that computer's; it is looked at again after the back-off.
                    entry.state = .wrongHost; entry.list = .null; entry.etag = nil
                    entry.failures += 1
                    entry.due = ContinuousClock.now.advanced(by: min(backoffCap, interval * (1 << min(entry.failures - 1, 10))))
                    known[target.id] = entry; emit(target.id, value)
                    return
                }
                entry.failures += 1
                if entry.failures == 1 {
                    // Retry once quickly (<= 3 s) before exponential backoff, and keep an already-online secondary
                    // computer `.online` across a single transient glitch instead of flash-disconnecting it.
                    entry.due = ContinuousClock.now.advanced(by: min(backoffCap, min(interval, .seconds(3))))
                    if entry.state != .online {
                        entry.state = .offline
                        known[target.id] = entry; emit(target.id, value)
                    } else {
                        known[target.id] = entry
                    }
                    return
                }
                entry.state = .offline
                let delay = min(backoffCap, interval * (1 << min(entry.failures - 2, 10)))
                entry.due = ContinuousClock.now.advanced(by: delay)
                known[target.id] = entry; emit(target.id, value)
                return
            }
        }
    }
    private struct Revoked: Error { let proof: VerifiedNativeRevocation }
    private func get(_ connection: NativeHTTPConnection, _ path: String, _ id: String, _ value: UUID, headers: [String: String] = [:], timeoutSeconds: Int64? = nil) async throws -> NativeHTTPResponse {
        guard Self.paths.contains(path) else { throw NativeFailure.invalidRecord }
        sent.append("GET " + path); if sent.count > 64 { sent.removeFirst(sent.count - 64) }
        let response = try await connection.request(.get, path: path, headers: headers, timeoutSeconds: timeoutSeconds ?? requestTimeout)
        guard current(id, value) else { throw CancellationError() }
        return response
    }
    /** The removal notice: a Root-signed proof bound to this computer and this device throws `Revoked`; none returns. */
    private func readRevocation(_ connection: NativeHTTPConnection, _ target: NativeWatchTarget, _ value: UUID) async throws {
        let notice = try await get(connection, "/link/api/native/revocation", target.id, value)
        if notice.status == 200 {
            let body = try NativeJSON.decode(notice.body)
            guard Set(body.object.keys) == Set(["revocation"]) else { throw NativeFailure.invalidRecord }
            if body["revocation"] != .null {
                // Verified against this computer's Root, its hostId and this device: nothing less clears a profile.
                guard let proof = try? VerifiedNativeRevocation.verify(body["revocation"], rootSpki: target.device.rootSpki,
                    hostId: target.device.hostId, deviceId: target.device.deviceId) else { throw NativeFailure.invalidRecord }
                throw Revoked(proof: proof)
            }
        } else if ![401, 403, 404].contains(notice.status) { throw NativeFailure.unavailable }
    }
    private func dial(_ candidate: NativePathCandidate, until deadline: ContinuousClock.Instant) async throws -> NativeHTTPConnection {
        let mode = paddingMode
        let opened = await withTaskGroup(of: NativeHTTPConnection?.self) { group -> NativeHTTPConnection? in
            group.addTask {
                await NativeHTTPConnection.$defaultPaddingMode.withValue(mode) {
                    try? await candidate.connect()
                }
            }
            group.addTask { try? await Task.sleep(until: deadline, clock: .continuous); return nil }
            let first = await group.next() ?? nil
            group.cancelAll()
            // A connection that finished after the time ran out is closed, never kept.
            for await late in group { if let late { await late.close() } }
            return first
        }
        guard let opened else { throw NativeFailure.unavailable }
        return opened
    }
    private func recordDial(_ id: String) {
        dials[id, default: 0] += 1
    }
    private func dialVerified(_ candidate: NativePathCandidate, until limitDeadline: ContinuousClock.Instant,
        target: NativeWatchTarget, value: UUID) async throws -> NativeHTTPConnection? {
        guard current(target.id, value) else { throw CancellationError() }
        recordDial(target.id)
        guard let opened = try? await dial(candidate, until: limitDeadline) else { return nil }
        guard current(target.id, value), connections[target.id] == nil else {
            await opened.close()
            throw CancellationError()
        }
        do {
            try await readRevocation(opened, target, value)
            return opened
        } catch {
            await opened.close()
            throw error
        }
    }
    private func connection(_ target: NativeWatchTarget, _ value: UUID) async throws -> NativeHTTPConnection {
        if let open = connections[target.id] { return open }
        var candidates = try await target.candidates()
        // Bonjour answers a moment after a browse starts.
        for _ in 0..<8 where candidates.isEmpty {
            try await Task.sleep(for: .milliseconds(250))
            guard current(target.id, value) else { throw CancellationError() }
            candidates = try await target.candidates()
        }
        let ordered = Self.orderedCandidates(candidates, mode: target.mode)
        let roundBudget = max(dialTimeout + .seconds(8), .seconds(24))
        let deadline = ContinuousClock.now.advanced(by: roundBudget)
        let directs = ordered.filter { $0.kind == .direct }
        let relays = ordered.filter { $0.kind == .relay }
        if target.mode == .auto, !directs.isEmpty, !relays.isEmpty {
            // Give direct LAN a 500 ms head-start, then dial relay concurrently so unreachable saved LAN IPs never stall relay by 3-6 s.
            return try await withThrowingTaskGroup(of: NativeHTTPConnection?.self) { group in
                group.addTask {
                    for (index, candidate) in directs.enumerated() {
                        let now = ContinuousClock.now
                        guard now < deadline, !Task.isCancelled else { break }
                        let share = now.duration(to: deadline) / max(1, directs.count - index)
                        let limit = min(.seconds(3), min(self.dialTimeout, share))
                        if let opened = try await self.dialVerified(candidate, until: now.advanced(by: limit), target: target, value: value) {
                            return opened
                        }
                    }
                    return nil
                }
                group.addTask {
                    do { try await Task.sleep(for: .milliseconds(500)) } catch { return nil }
                    for (index, candidate) in relays.enumerated() {
                        let now = ContinuousClock.now
                        guard now < deadline, !Task.isCancelled else { break }
                        let remaining = now.duration(to: deadline)
                        let share = remaining / max(1, relays.count - index)
                        let limit = min(self.dialTimeout, max(share, min(remaining, self.dialTimeout)))
                        if let opened = try await self.dialVerified(candidate, until: now.advanced(by: limit), target: target, value: value) {
                            return opened
                        }
                    }
                    return nil
                }
                var winner: NativeHTTPConnection?
                var terminalError: (any Error)?
                while let outcome = await group.nextResult() {
                    switch outcome {
                    case let .success(opened):
                        if let opened {
                            if winner == nil, terminalError == nil {
                                winner = opened
                                group.cancelAll()
                            } else {
                                await opened.close()
                            }
                        }
                    case let .failure(error):
                        if error is Revoked || error is NotThatComputer {
                            terminalError = error
                            group.cancelAll()
                        }
                    }
                }
                if let terminalError {
                    if let winner { await winner.close() }
                    throw terminalError
                }
                if let winner {
                    guard self.current(target.id, value), self.connections[target.id] == nil else {
                        await winner.close()
                        throw CancellationError()
                    }
                    self.connections[target.id] = winner
                    return winner
                }
                throw NativeFailure.unavailable
            }
        }
        let hasRelayFallback = !relays.isEmpty
        for (index, candidate) in ordered.enumerated() {
            guard current(target.id, value) else { throw CancellationError() }
            let now = ContinuousClock.now
            guard now < deadline else { break }
            let remaining = now.duration(to: deadline)
            let share = remaining / (ordered.count - index)
            let limit: Duration
            if candidate.kind == .direct, hasRelayFallback, ordered[(index + 1)...].contains(where: { $0.kind == .relay }) {
                limit = min(.seconds(3), min(dialTimeout, share))
            } else {
                limit = min(dialTimeout, max(share, min(remaining, dialTimeout)))
            }
            if let opened = try await dialVerified(candidate, until: now.advanced(by: limit), target: target, value: value) {
                connections[target.id] = opened
                return opened
            }
        }
        throw NativeFailure.unavailable
    }
}
