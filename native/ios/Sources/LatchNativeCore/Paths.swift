import Foundation

public struct NativePathCandidate: Sendable {
    public enum Kind: String, Sendable { case direct, relay }
    public let id: String
    public let kind: Kind
    public let connect: @Sendable () async throws -> NativeHTTPConnection
    let didInstall: (@MainActor @Sendable () -> Void)?
    public init(id: String, kind: Kind, didInstall: (@MainActor @Sendable () -> Void)? = nil, connect: @escaping @Sendable () async throws -> NativeHTTPConnection) throws {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,128}") else { throw NativeFailure.invalidRecord }
        self.id = id; self.kind = kind; self.didInstall = didInstall; self.connect = connect
    }
}

/**
 * Direct candidates that are not known yet: `wait` returns once browsing has a result or its own deadline passed. An empty
 * answer is not a failure and leaves no negative memory.
 */
public struct NativeLateDirects: Sendable {
    public let wait: @Sendable () async -> [NativePathCandidate]
    public init(wait: @escaping @Sendable () async -> [NativePathCandidate]) { self.wait = wait }
}

/**
 * The sole dial owner: two direct slots and two staggered relay slots, finite negative memory and generation cancellation.
 * A background upgrade builds the new path before the installed one goes.
 */
public actor NativePathOwner {
    private enum Outcome: Sendable {
        case path(NativePathCandidate, QualifiedNativePath?)
        case late([NativePathCandidate])
        case directDeadline
        case relayDeadline(Int)
    }
    /** Stagger before dialing a secondary usable relay if the primary relay has not qualified yet. */
    public static let backupRelayStagger: Duration = .milliseconds(1500)
    /** Failed direct candidates cool for 60 s; transient relay glitches recover faster (15 s). */
    public static let directCooldown: Duration = .seconds(60)
    public static let relayCooldown: Duration = .seconds(15)
    private var round: Task<NativeJSON, Error>?
    private var upgrading: Task<NativeJSON, Error>?
    private var generation = UUID()
    private var failures: [String: ContinuousClock.Instant] = [:]
    private var prematureLosses: [String: (count: Int, until: ContinuousClock.Instant)] = [:]
    private weak var workspace: NativeWorkspace?
    private let timeline: NativeConnectionTimeline?
    private let wait: @Sendable (Duration) async throws -> Void
    public init(timeline: NativeConnectionTimeline? = nil) {
        self.timeline = timeline
        self.wait = { try await Task.sleep(for: $0) }
    }
    package init(wait: @escaping @Sendable (Duration) async throws -> Void) {
        self.timeline = nil
        self.wait = wait
    }
    /**
     * Clears dial cooldowns. On a benign secondary route update (`preservePremature: true`), active premature-loss
     * penalties survive so a flapping LAN IP on the same Wi-Fi cannot immediately reconnect and drop again.
     */
    public func forgetFailures(preservePremature: Bool = false) {
        if !preservePremature {
            failures.removeAll()
            prematureLosses.removeAll()
            return
        }
        let now = ContinuousClock.now
        prematureLosses = prematureLosses.filter { $0.value.until > now }
        // A successful dial clears the cooldown but retains the strike count for another early drop.
        failures = failures.filter { prematureLosses[$0.key] != nil }
    }
    /** Places a newly installed path that dropped shortly after connecting on escalating cooldown so reconnects do not flap onto it. */
    public func recordPrematureLoss(candidateId: String, kind: NativePathCandidate.Kind) {
        let now = ContinuousClock.now
        let nextCount = min((prematureLosses[candidateId]?.count ?? 0) + 1, 4)
        let cooldown: Duration
        if kind == .relay {
            switch nextCount {
            case 1: cooldown = Self.relayCooldown
            case 2: cooldown = .seconds(45)
            default: cooldown = .seconds(120)
            }
        } else {
            switch nextCount {
            case 1: cooldown = .seconds(30)
            case 2: cooldown = .seconds(120)
            default: cooldown = .seconds(300)
            }
        }
        let until = now.advanced(by: cooldown)
        prematureLosses[candidateId] = (nextCount, until)
        if prematureLosses.count > 64, let first = prematureLosses.min(by: { $0.value.until < $1.value.until }) {
            prematureLosses.removeValue(forKey: first.key)
        }
        cool(candidateId, until: until)
    }
    public func networkChanged() async {
        forgetFailures()
        let current = UUID(); generation = current
        let previous = round, upgrade = upgrading
        previous?.cancel(); upgrade?.cancel()
        await workspace?.cancelFileTransfer()
        if let previous { _ = await previous.result }
        if let upgrade { _ = await upgrade.result }
        if generation == current { round = nil; upgrading = nil }
    }
    public func close() async { await networkChanged() }
    public func migrate(_ candidates: [NativePathCandidate], later: NativeLateDirects? = nil, relayDelay: Duration? = nil,
        directDelay: Duration = .zero, recovering: Bool = false, workspace: NativeWorkspace) async throws -> NativeJSON {
        guard candidates.count <= 12 else { throw NativeFailure.invalidRecord }
        self.workspace = workspace
        let current = UUID(); generation = current
        let previous = round, upgrade = upgrading
        previous?.cancel(); upgrade?.cancel()
        if let previous { _ = await previous.result }
        if let upgrade { _ = await upgrade.result }
        guard generation == current, !Task.isCancelled else { throw NativeFailure.unavailable }
        round = nil; upgrading = nil
        let relays = pathsForRound(candidates.filter { $0.kind == .relay }, retryCooling: recovering)
        let directOnlyRecovery = recovering && relays.isEmpty
        let directs = pathsForRound(candidates.filter { $0.kind == .direct }, retryCooling: directOnlyRecovery)
        let selected = directs + relays
        guard !selected.isEmpty || later != nil else { throw NativeFailure.unavailable }
        let allDirectsCooling = directs.isEmpty && later == nil && candidates.contains { $0.kind == .direct }
        let delay = allDirectsCooling ? .zero : relayDelay ?? NativeReconnectPolicy.relayDelay(directKnown: !directs.isEmpty, lastWinner: nil)
        timeline?.record(.candidates, ordinal: selected.count)
        let task = Task {
            try await self.dial(selected, later: later, relayDelay: delay, directDelay: directDelay, upgrade: false,
                retryLateDirect: directOnlyRecovery && directs.isEmpty, workspace: workspace, generation: current)
        }
        round = task
        do {
            let result = try await withTaskCancellationHandler {
                try await task.value
            } onCancel: { task.cancel() }
            guard generation == current else { throw NativeFailure.unavailable }
            round = nil; return result
        } catch { if generation == current { round = nil }; throw error }
    }
    /**
     * Moves an installed relay path to a direct one or to a newly preferred #1 relay in the background. When both a
     * direct candidate and a preferred relay exist, direct gets a 250 ms head start and an unreachable direct candidate
     * still falls back to `preferredRelay` in the same round. Never pre-empts a dial round or busy transfer.
     */
    public func upgrade(_ candidates: [NativePathCandidate], preferredRelay: NativePathCandidate? = nil, workspace: NativeWorkspace) async -> Bool {
        guard round == nil, upgrading == nil, candidates.count <= 12 else { return false }
        guard await workspace.installedPathKind() == .relay else { return false }
        let directs = Array(candidates.filter { $0.kind == .direct && usable($0) }.prefix(2))
        let relayTarget: NativePathCandidate?
        if let relay = preferredRelay, relay.kind == .relay, usable(relay), await workspace.installedPathId() != relay.id {
            relayTarget = relay
        } else {
            relayTarget = nil
        }
        let targets = directs + (relayTarget.map { [$0] } ?? [])
        guard !targets.isEmpty else { return false }
        guard await workspace.quiet() else { return false }
        guard round == nil, upgrading == nil, !Task.isCancelled else { return false }
        self.workspace = workspace
        let current = generation
        let relayDelay: Duration = directs.isEmpty ? .zero : .milliseconds(250)
        let task = Task { try await self.dial(targets, later: nil, relayDelay: relayDelay, directDelay: .zero, upgrade: true, workspace: workspace, generation: current) }
        upgrading = task
        let result = await withTaskCancellationHandler {
            await task.result
        } onCancel: { task.cancel() }
        if generation == current { upgrading = nil }
        if case .success = result { return true }
        return false
    }
    /** A cooldown is not a dial attempt. Wake when any better path is eligible, then recheck the current book and network. */
    public func upgradeDeadline(_ directs: [NativePathCandidate], preferredRelay: NativePathCandidate?) -> ContinuousClock.Instant? {
        let targets = directs + (preferredRelay.map { [$0] } ?? [])
        let now = ContinuousClock.now
        guard let first = targets.map({ failures[$0.id] ?? now }).min(), first > now else { return nil }
        return first
    }
    /** The reconnect loop already backs off. If nothing is ready, retry at most one path, preferring a relay. */
    private func pathsForRound(_ candidates: [NativePathCandidate], retryCooling: Bool) -> [NativePathCandidate] {
        let ready = Array(candidates.filter(usable).prefix(2))
        guard retryCooling, ready.isEmpty else { return ready }
        let now = ContinuousClock.now
        guard let first = candidates.min(by: { (failures[$0.id] ?? now) < (failures[$1.id] ?? now) }) else { return [] }
        return [first]
    }
    private func usable(_ candidate: NativePathCandidate) -> Bool { failures[candidate.id].map { ContinuousClock.now >= $0 } ?? true }
    private func remember(_ candidate: NativePathCandidate) {
        let cooldown = candidate.kind == .relay ? Self.relayCooldown : Self.directCooldown
        cool(candidate.id, until: ContinuousClock.now.advanced(by: cooldown))
    }
    private func cool(_ id: String, until: ContinuousClock.Instant) {
        // The last remaining candidate can be retried during cooldown. A failed retry cannot erase a longer penalty.
        failures[id] = max(failures[id] ?? until, until)
        if failures.count > 64, let first = failures.min(by: { $0.value < $1.value }) {
            failures.removeValue(forKey: first.key)
        }
    }
    private func dial(_ candidates: [NativePathCandidate], later: NativeLateDirects?, relayDelay: Duration, directDelay: Duration, upgrade: Bool,
        retryLateDirect: Bool = false, workspace: NativeWorkspace, generation current: UUID) async throws -> NativeJSON {
        if await workspace.verifiedRevocation() != nil { throw NativeFailure.revoked }
        guard generation == current, !Task.isCancelled else { throw NativeFailure.unavailable }
        let ticket = await workspace.beginPathRound(cancelTransfers: !upgrade)
        guard generation == current, !Task.isCancelled else { throw NativeFailure.unavailable }
        let timeline = timeline, wait = wait
        return try await withThrowingTaskGroup(of: Outcome.self) { group in
            let relays = candidates.filter { $0.kind == .relay }
            var pendingDirects = candidates.filter { $0.kind == .direct }, waitingForBrowse = later != nil
            var directReady = relays.isEmpty || directDelay <= .zero
            var dialed = Set<String>(), directs = 0, nextRelay = 0
            var activeDirects = 0, activeRelays = 0
            func schedule(_ deadline: Outcome, after delay: Duration) {
                group.addTask {
                    try? await wait(delay)
                    return deadline
                }
            }
            func start(_ candidate: NativePathCandidate) {
                dialed.insert(candidate.id)
                if candidate.kind == .direct { directs += 1; activeDirects += 1 }
                else { activeRelays += 1 }
                let ordinal = dialed.count
                group.addTask {
                    do {
                        try Task.checkCancellation()
                        let connection = try await NativeHTTPConnection.$workspaceDirectDial.withValue(candidate.kind == .direct) { try await candidate.connect() }
                        guard !Task.isCancelled else { await connection.close(); return .path(candidate, nil) }
                        timeline?.record(.connect, path: candidate.kind, ordinal: ordinal)
                        let path = try await workspace.qualify(connection, ticket: ticket, kind: candidate.kind, candidateId: candidate.id, upgrade: upgrade, reopen: candidate.connect)
                        timeline?.record(.qualify, path: candidate.kind, ordinal: ordinal)
                        return .path(candidate, path)
                    } catch {
                        if !Task.isCancelled { timeline?.record(.connectFailed, path: candidate.kind, ordinal: ordinal) }
                        return .path(candidate, nil)
                    }
                }
            }
            func releaseDirects() {
                directReady = true
                for candidate in pendingDirects where directs < 2 && !dialed.contains(candidate.id) { start(candidate) }
                pendingDirects.removeAll()
            }
            func releaseRelay(_ index: Int) {
                // A deadline can arrive after a failure already released this slot.
                guard index == nextRelay, relays.indices.contains(index) else { return }
                start(relays[index])
                nextRelay += 1
                if nextRelay < relays.count { schedule(.relayDeadline(nextRelay), after: Self.backupRelayStagger) }
            }
            if directReady { releaseDirects() }
            else if !pendingDirects.isEmpty || waitingForBrowse { schedule(.directDeadline, after: directDelay) }
            if !relays.isEmpty {
                if relayDelay > .zero { schedule(.relayDeadline(0), after: relayDelay) }
                else { releaseRelay(0) }
            }
            if let later { group.addTask { .late(await later.wait()) } }
            var installed: NativeJSON?
            var revoked = false
            while let outcome = try await group.next() {
                if case let .path(candidate, path) = outcome {
                    if candidate.kind == .direct { activeDirects -= 1 } else { activeRelays -= 1 }
                    if let path {
                        if installed == nil, !revoked, generation == current, !Task.isCancelled {
                            do {
                                installed = try await workspace.installQualified(path)
                                if generation == current { failures.removeValue(forKey: candidate.id) }
                                timeline?.record(.install, path: candidate.kind)
                                group.cancelAll()
                                await candidate.didInstall?()
                            } catch {
                                if (error as? NativeFailure) == .revoked { revoked = true; group.cancelAll() }
                            }
                        } else { await path.connection.close() }
                    } else if !Task.isCancelled, !group.isCancelled, installed == nil, generation == current {
                        remember(candidate)
                    }
                }
                if await workspace.verifiedRevocation() != nil { revoked = true; group.cancelAll() }
                guard !Task.isCancelled, !group.isCancelled, generation == current, installed == nil else { continue }
                // Head starts are upper bounds. A failed path must not leave the rest of the round asleep.
                switch outcome {
                case .directDeadline: releaseDirects()
                case let .relayDeadline(index): releaseRelay(index)
                case let .late(found):
                    waitingForBrowse = false
                    pendingDirects += pathsForRound(found.filter { $0.kind == .direct }, retryCooling: retryLateDirect)
                    if directReady { releaseDirects() }
                    if activeDirects == 0 && pendingDirects.isEmpty { releaseRelay(0) }
                case let .path(candidate, _):
                    if candidate.kind == .direct {
                        if activeDirects == 0 && !waitingForBrowse { releaseRelay(0) }
                    } else if activeRelays == 0 {
                        if nextRelay < relays.count { releaseRelay(nextRelay) }
                        else { releaseDirects() }
                    }
                }
                if activeDirects == 0, activeRelays == 0, !waitingForBrowse, pendingDirects.isEmpty, nextRelay == relays.count {
                    group.cancelAll()
                }
            }
            if revoked { throw NativeFailure.revoked }
            guard generation == current, !Task.isCancelled, let installed else { throw NativeFailure.unavailable }
            return installed
        }
    }
}
