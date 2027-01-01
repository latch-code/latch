import Darwin
import Foundation
import Network

/**
 * Per-phase connection timings in a bounded in-memory ring. Entries are a phase, a path kind, an ordinal and milliseconds:
 * the API takes no strings, so addresses, candidate IDs and secrets cannot reach it.
 */
public final class NativeConnectionTimeline: @unchecked Sendable {
    public enum Phase: String, Sendable, CaseIterable {
        case foreground, storeReady, firstBrowse, candidates, connect, connectFailed, qualify, install, verification, firstEvent
        /** The list, the conversation's body on screen, and the body confirmed by the Host after a return. */
        case listVisible, bodyVisible, bodyLive
        /** The kept window's recheck answered; a replacement dial began beside an unanswered recheck. */
        case recheck, replacement
    }
    public struct Entry: Sendable, Equatable {
        public let round: UInt32
        public let phase: Phase
        public let path: NativePathCandidate.Kind?
        public let ordinal: UInt8
        public let ms: UInt32
    }
    public static let capacity = 64
    private let lock = NSLock()
    private var origin = ContinuousClock.now
    private var round: UInt32 = 0
    private var ring: [Entry] = []
    private var once: Set<Phase> = []
    public init() {}
    /** Starts a new round at the App's return to the foreground. */
    public func begin() {
        lock.lock(); origin = .now; round &+= 1; once = []; lock.unlock()
        record(.foreground)
    }
    public func record(_ phase: Phase, path: NativePathCandidate.Kind? = nil, ordinal: Int = 0) {
        lock.lock(); defer { lock.unlock() }
        let elapsed = origin.duration(to: .now).components
        let ms = UInt32(clamping: max(0, elapsed.seconds) * 1000 + Int64(elapsed.attoseconds / 1_000_000_000_000_000))
        ring.append(Entry(round: round, phase: phase, path: path, ordinal: UInt8(clamping: ordinal), ms: ms))
        if ring.count > Self.capacity { ring.removeFirst(ring.count - Self.capacity) }
    }
    /** The first browse result or event of a round only. */
    public func recordOnce(_ phase: Phase, path: NativePathCandidate.Kind? = nil) {
        lock.lock(); let fresh = once.insert(phase).inserted; lock.unlock()
        if fresh { record(phase, path: path) }
    }
    public func entries() -> [Entry] { lock.lock(); defer { lock.unlock() }; return ring }
    /** The last rounds as text for diagnostics: `round phase[:path] ms`, nothing else. */
    public func lines(rounds: Int = 3) -> [String] {
        let all = entries(), last = all.last?.round ?? 0
        return all.filter { last &- $0.round < UInt32(max(1, rounds)) }.map { entry in
            "\(entry.round) \(entry.phase.rawValue)\(entry.path.map { ":" + $0.rawValue } ?? "") \(entry.ms)ms"
        }
    }
}

/** A selection can open once the Host lists it. Only a short background hold requires the previous lease. */
public struct PhoneResumingSession: Equatable, Sendable {
    public enum Action: Equatable, Sendable { case read, close }
    public let session: String
    public let requiresRetainedLease: Bool
    private let host: UUID, selection: UUID, content: UUID
    private let tab: PhoneTab, agentPath: [String]

    public init(session: String, host: UUID, selection: UUID, content: UUID, tab: PhoneTab, agentPath: [String], requiresRetainedLease: Bool = true) {
        self.requiresRetainedLease = requiresRetainedLease
        self.session = session; self.host = host; self.selection = selection; self.content = content
        self.tab = tab; self.agentPath = agentPath
    }

    public static func resolve(_ pending: inout Self?, current: Self?, snapshot: NativeJSON) -> Action? {
        guard let saved = pending else { return nil }
        guard current == saved else { pending = nil; return nil }
        switch PhoneWorkItems.sourceVisibility(snapshot, sessionId: saved.session) {
        case .unconfirmed: return nil
        case .readable: pending = nil; return .read
        case .unavailable: pending = nil; return .close
        }
    }
}

/** A retry during cold start replaces only the dial. The caller still owns storage, selection and the first checkpoint. */
@MainActor public final class PhoneInitialDial {
    private var attempt: Task<Void, Error>?
    private var retryRequested = false
    private var retryMode: NativeConnectionMode?
    private var networkRestartRequested = false
    private var networkRestarts = 0

    public init() {}

    public var isDialing: Bool { attempt != nil }

    public func retry(via mode: NativeConnectionMode? = nil) {
        retryRequested = true
        retryMode = mode
        networkRestartRequested = false
        attempt?.cancel()
    }

    /** Restarts an in-flight cold-start dial after a genuine network interface change without flashing offline first. */
    @discardableResult public func restartForNetworkChange() -> Bool {
        guard networkRestarts < 3 else { return false }
        networkRestarts += 1
        networkRestartRequested = true
        attempt?.cancel()
        return true
    }

    public func run(mode: NativeConnectionMode?, dial: @escaping @MainActor (NativeConnectionMode?, Bool) async throws -> Void) async throws {
        while true {
            try Task.checkCancellation()
            let manual = retryRequested, preferred = manual ? retryMode : mode
            retryRequested = false
            networkRestartRequested = false
            let task = Task { try await dial(preferred, manual) }
            attempt = task
            let result = await withTaskCancellationHandler {
                await task.result
            } onCancel: { task.cancel() }
            attempt = nil
            try Task.checkCancellation()
            // A connection installed just before cancellation still wins. Never re-dial on ordinary errors.
            guard (retryRequested || networkRestartRequested), case .failure = result else { return try result.get() }
        }
    }
}

/** Retry and dial-order timing; pure so fixtures can check it. */
public enum NativeReconnectPolicy {
    /** A newly connected Host may still be starting its Harnesses. A complete list, including an empty one, needs no retry. */
    @MainActor public static func recoverIncompleteList(current: () -> NativeJSON?, read: () async throws -> Void) async throws {
        func incomplete() -> Bool {
            guard !Task.isCancelled, let snapshot = current(), case .array = snapshot["tasks"] else { return false }
            return !snapshot["tasksComplete"].bool
        }
        for delay: Duration in [.milliseconds(500), .seconds(2), .seconds(5)] {
            guard incomplete() else { return }
            try await Task.sleep(for: delay)
            guard incomplete() else { return }
            try await read()
        }
    }

    /** A network change retries at once; later failures back off 0.5·2^n s up to 30 s with up to 25% jitter. */
    public static func delay(attempt: Int, afterNetworkChange: Bool, jitter: Double = .random(in: 0...1)) -> Duration {
        if attempt == 0 && afterNetworkChange { return .zero }
        let base = min(30.0, 0.5 * pow(2, Double(min(max(attempt, 0), 6))))
        return .milliseconds(Int((base + base / 4 * min(1, max(0, jitter))) * 1000))
    }
    /** The relay waits only for a direct path this round can actually use or one that won here last time. */
    public static func relayDelay(directKnown: Bool, lastWinner: NativePathCandidate.Kind?) -> Duration {
        if lastWinner == .direct { return .milliseconds(600) }
        return directKnown ? .milliseconds(250) : .zero
    }
    /**
     * Effective relay start delay taking the user's connection mode, manual retry, recovery state, pending notification
     * tap and active network interface into account. Cellular (no Wi-Fi/Ethernet), manual retry, recovery, notification
     * tap and relay-first modes start at 0 ms so navigation never waits behind stale LAN attempts.
     */
    public static func effectiveRelayDelay(
        mode: NativeConnectionMode,
        recovering: Bool,
        manualRetry: Bool,
        onLocalNetwork: Bool,
        directKnown: Bool,
        lastWinner: NativePathCandidate.Kind?,
        notificationPending: Bool = false
    ) -> Duration {
        if mode != .auto || recovering || manualRetry || notificationPending || !onLocalNetwork { return .zero }
        return relayDelay(directKnown: directKnown, lastWinner: lastWinner)
    }
    /** Delay before direct LAN candidates start when the user prefers Relay so a healthy Relay wins without LAN churn. */
    public static func directDelay(mode: NativeConnectionMode, hasRelay: Bool) -> Duration {
        mode == .relayPreferred && hasRelay ? .milliseconds(1500) : .zero
    }
    /** How long a waiting direct candidate waits for a browse result. */
    public static let browseDeadline: Duration = .milliseconds(500)
}

/** User-selectable transport preference per paired computer (enum string only; no addresses or secrets). */
public enum NativeConnectionMode: String, CaseIterable, Identifiable, Sendable {
    /// Smart default: races LAN direct + Relay, silently upgrades Relay -> LAN when quiet.
    case auto
    /// Starts Relay at 0 ms with no background hijack back to LAN; falls back to LAN only if Relay stalls or fails.
    case relayPreferred
    /// Uses Relay exclusively and skips LAN/Bonjour probing.
    case relayOnly

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .auto: "自动（直连优先）"
        case .relayPreferred: "优先中继"
        case .relayOnly: "仅经中继"
        }
    }

    public var shortLabel: String {
        switch self {
        case .auto: "自动"
        case .relayPreferred: "优先中继"
        case .relayOnly: "仅中继"
        }
    }

    public var explanation: String {
        switch self {
        case .auto: "同一局域网优先直连，跨网或直连不可用时自动经中继连接。"
        case .relayPreferred: "优先立即经中继连接，不在后台切回局域网；中继不可用时再回退局域网。"
        case .relayOnly: "始终仅经中继连接，跳过局域网探测，适合隔离 Wi-Fi、VPN 或移动网络。"
        }
    }

    /** Effective mode given whether the computer's verified address book has any usable relays. */
    public func effective(hasRelay: Bool) -> Self {
        hasRelay ? self : .auto
    }
}

/** Keep the current page during brief recovery while blocking requests to the interrupted connection. */
public struct PhoneReconnectPresentation: Sendable {
    /** Brief sub-2 s handoffs stay completely quiet; longer Relay recoveries surface a calm reconnecting banner. */
    public static let noticeDelay: Duration = .milliseconds(2000)

    public struct Interruption: Sendable, Equatable {
        private let id = UUID()
        fileprivate let startedAt: ContinuousClock.Instant
        public var deadline: ContinuousClock.Instant { startedAt.advanced(by: .seconds(6)) }

        fileprivate init(startedAt: ContinuousClock.Instant) { self.startedAt = startedAt }
    }

    public private(set) var interruption: Interruption?
    private var relayRounds = 0
    public init() {}

    public func permitsRequests(connected: Bool, transportValid: Bool) -> Bool {
        connected && transportValid && interruption == nil
    }

    public mutating func begin(at now: ContinuousClock.Instant = .now) -> Interruption? {
        guard interruption == nil else { return nil }
        let current = Interruption(startedAt: now)
        interruption = current
        return current
    }

    public func reconnectingDeadline(for expected: Interruption) -> ContinuousClock.Instant? {
        guard interruption == expected else { return nil }
        return expected.startedAt.advanced(by: Self.noticeDelay)
    }

    public func shouldShowReconnecting(at now: ContinuousClock.Instant = .now, for expected: Interruption) -> Bool {
        guard let deadline = reconnectingDeadline(for: expected) else { return false }
        return now >= deadline
    }

    public func shouldShowOffline(afterFailedRound startedWith: Interruption?, connected: Bool) -> Bool {
        guard startedWith == interruption else { return false }
        guard interruption != nil else { return !connected }
        return relayRounds != 1
    }

    /** Allow one automatic retry of an eligible relay. The deadline stays anchored to the first lost connection. */
    public mutating func beginRound(withRelay: Bool) {
        guard interruption != nil else { return }
        relayRounds = withRelay ? min(2, relayRounds + 1) : 0
    }

    public func offlineDeadline(for expected: Interruption) -> ContinuousClock.Instant? {
        guard interruption == expected else { return nil }
        return relayRounds > 0 ? expected.startedAt.advanced(by: .seconds(24)) : expected.deadline
    }

    public func shouldShowOffline(at now: ContinuousClock.Instant = .now, for expected: Interruption) -> Bool {
        guard let deadline = offlineDeadline(for: expected) else { return false }
        return now >= deadline
    }

    public mutating func reset() { interruption = nil; relayRounds = 0 }

    public static func bannerState(
        connected: Bool,
        offline: Bool,
        restoring: Bool,
        reconnectingVisible: Bool,
        hasHostNotice: Bool,
        hasSelectedHost: Bool,
        retryInitiated: Bool,
        connectingVisible: Bool
    ) -> PhoneConnectionBannerState {
        if hasHostNotice && (!connected || restoring) { return .hostNotice }
        if offline && !connected { return .offline }
        if restoring && hasSelectedHost {
            return (reconnectingVisible || retryInitiated) ? .reconnecting : .hidden
        }
        if !connected && hasSelectedHost {
            return (connectingVisible || retryInitiated) ? .connecting : .hidden
        }
        return .hidden
    }
}

/** Shared connection banner states across Inbox, Work, Agents and Conversation. */
public enum PhoneConnectionBannerState: Equatable, Sendable {
    case hidden
    case hostNotice
    case offline
    case reconnecting
    case connecting
}

/**
 * Non-shifting presentation of connection and list-sync status across home tabs (Code, Board, Agents, Apps):
 * - `navActivity`: quiet fixed-slot navigation indicator that never shifts list rows.
 * - `dockCard`: floating bottom recovery surface that keeps top shelves and sessions anchored.
 * - `centeredColdConnect`: centered zero-shift waiting state only when no cached rows exist yet.
 */
public struct PhoneHomeConnectionSurface: Equatable, Sendable {
    public enum NavActivity: Equatable, Sendable {
        case none
        case connecting
        case syncingList
        case reconnecting
    }

    public enum DockCard: Equatable, Sendable {
        case none
        case hostNotice
        case offline(retrying: Bool)
        case reconnecting
        case slowConnecting
    }

    public let navActivity: NavActivity
    public let dockCard: DockCard
    public let centeredColdConnect: Bool

    public init(navActivity: NavActivity, dockCard: DockCard, centeredColdConnect: Bool) {
        self.navActivity = navActivity
        self.dockCard = dockCard
        self.centeredColdConnect = centeredColdConnect
    }

    /** Quiet delay before showing the subtle navigation-bar connecting indicator on a cached list. */
    public static let navIndicatorDelay: Duration = .milliseconds(300)
    /** Delay before surfacing the compact floating bottom connecting pill on a slow cold connect with cached rows. */
    public static let slowConnectingDockDelay: Duration = .milliseconds(2500)
    /** Minimum interval between duplicate manual retry taps while a dial is actively running. */
    public static let manualRetryCoalesce: Duration = .milliseconds(1500)

    public static func resolve(
        connected: Bool,
        offline: Bool,
        restoring: Bool,
        reconnectingVisible: Bool,
        hasHostNotice: Bool,
        hasSelectedHost: Bool,
        retryInitiated: Bool,
        retryingFromOffline: Bool,
        connectingQuietVisible: Bool,
        slowConnectingVisible: Bool,
        recoveringInitialList: Bool,
        hasVisibleRows: Bool
    ) -> Self {
        if hasHostNotice && (!connected || restoring) {
            return Self(navActivity: .none, dockCard: .hostNotice, centeredColdConnect: false)
        }
        if offline && !connected {
            return Self(navActivity: .none, dockCard: .offline(retrying: false), centeredColdConnect: false)
        }
        if restoring && hasSelectedHost {
            let showCard = reconnectingVisible || retryInitiated
            // Each state appears once: once the bottom reconnecting card is visible, suppress the duplicate nav spinner.
            return Self(navActivity: showCard ? .none : .reconnecting, dockCard: showCard ? .reconnecting : .none, centeredColdConnect: false)
        }
        if !connected && hasSelectedHost {
            if retryingFromOffline {
                return Self(navActivity: .none, dockCard: .offline(retrying: true), centeredColdConnect: false)
            }
            if !hasVisibleRows {
                return Self(navActivity: .none, dockCard: .none, centeredColdConnect: true)
            }
            let showDock = slowConnectingVisible || retryInitiated
            let nav: NavActivity = (!showDock && connectingQuietVisible) ? .connecting : .none
            let dock: DockCard = showDock ? .slowConnecting : .none
            return Self(navActivity: nav, dockCard: dock, centeredColdConnect: false)
        }
        if connected && recoveringInitialList && hasVisibleRows {
            return Self(navActivity: .syncingList, dockCard: .none, centeredColdConnect: false)
        }
        return Self(navActivity: .none, dockCard: .none, centeredColdConnect: false)
    }
}

/** User-initiated session mutations tracked per row so slow or interrupted Relay requests never look ignored. */
public enum PhoneSessionActionKind: Equatable, Sendable {
    case delete
    case archive(Bool)
    case pin(Bool)
    case rename
    case updateMetadata

    public var inFlightLabel: String {
        switch self {
        case .delete: "正在删除…"
        case .archive(true): "正在归档…"
        case .archive(false): "正在取消归档…"
        case .pin(true): "正在置顶…"
        case .pin(false): "正在取消置顶…"
        case .rename: "正在重命名…"
        case .updateMetadata: "正在更新…"
        }
    }

    public var noun: String {
        switch self {
        case .delete: "删除会话"
        case .archive(true): "归档会话"
        case .archive(false): "取消归档"
        case .pin(true): "置顶会话"
        case .pin(false): "取消置顶"
        case .rename: "重命名会话"
        case .updateMetadata: "更新会话信息"
        }
    }

    /** Pin, archive, rename and metadata updates set an explicit value, so re-sending after a transport failure is safe; delete is not auto-retried. */
    public var setsValue: Bool {
        switch self {
        case .delete: false
        case .archive, .pin, .rename, .updateMetadata: true
        }
    }

    public func blockedWords(restoring: Bool, offline: Bool, computer: String) -> String {
        PhoneReconnectCopy.actionBlocked(action: noun, restoring: restoring, offline: offline, computer: computer)
    }

    public func unknownResultWords(computer: String) -> String {
        "连接中断，未能确认是否已\(noun)，重连后自动核对。"
    }

    public func unavailableWords(computer: String) -> String {
        "暂时无法连接 \(computer)，未能\(noun)。"
    }
}

/** Honest, actionable copy whenever a user action cannot proceed due to Relay recovery or offline state. */
public enum PhoneReconnectCopy {
    public static func actionBlocked(action: String, restoring: Bool, offline: Bool, computer: String) -> String {
        if restoring { return "连接中断，正在重连 \(computer)，请稍后再\(action)。" }
        if offline { return "\(computer) 不在线，连上后才能\(action)。" }
        return "正在连接 \(computer)，请稍后再\(action)。"
    }

    public static func menuUnavailableReason(restoring: Bool, offline: Bool) -> String {
        if restoring { return "正在重连…" }
        if offline { return "电脑不在线" }
        return "正在连接…"
    }
}

/** The last winning path kind per (hostId, gateway hash), in memory only. It never holds an address and is never dialed. */
public struct NativeWinningPaths: Sendable {
    private var entries: [(hostId: String, gateway: Data, kind: NativePathCandidate.Kind)] = []
    public init() {}
    public func winner(gateway: Data?, hostId: String = "") -> NativePathCandidate.Kind? {
        guard let gateway else { return nil }
        return entries.last { $0.hostId == hostId && $0.gateway == gateway }?.kind
    }
    public mutating func record(_ kind: NativePathCandidate.Kind?, gateway: Data?, hostId: String = "") {
        guard let kind, let gateway, gateway.count == 32 else { return }
        entries.removeAll { $0.hostId == hostId && $0.gateway == gateway }
        entries.append((hostId, gateway, kind))
        if entries.count > 16 { entries.removeFirst(entries.count - 16) }
    }
}

/** What a path callback says about reachability: its usability, interfaces and gateways. Kept in memory only. */
public struct NativeNetworkSignature: Sendable, Equatable {
    public let usable: Bool
    let interfaces: [String]
    let gateways: [String]
    public init(usable: Bool, interfaces: [String], gateways: [String]) {
        // Preserve each preferred route. Enumerating the same secondary choices in a different order is not a handoff.
        func routes(_ values: [String]) -> [String] {
            guard let first = values.first else { return [] }
            return [first] + values.dropFirst().prefix(7).sorted()
        }
        self.usable = usable; self.interfaces = routes(interfaces); self.gateways = routes(gateways)
    }
    public init(_ path: NWPath) {
        let used = path.availableInterfaces.filter { path.usesInterfaceType($0.type) }.prefix(8).map { "\($0.type)/\($0.name)" }
        let routers = path.gateways.prefix(8).map { "\($0)" }
        self.init(usable: path.status == .satisfied, interfaces: used, gateways: routers)
    }
    /**
     * True when usability, primary active interface and primary gateway match. Secondary gateway churn, auxiliary utun
     * updates, and dual-stack IPv4/IPv6 gateway reordering on the same router (e.g. IPv6 RA refresh) must not abort an
     * in-flight dial or drop healthy background watcher sockets, while real IPv4 or IPv6-only router changes still do.
     */
    public func samePrimaryRoute(as other: Self) -> Bool {
        guard usable == other.usable && interfaces.first == other.interfaces.first else { return false }
        if gateways.first == other.gateways.first { return true }
        // On wake, NWPathMonitor often emits the active interface with `gateways: []` first and fills `[gw]` a few
        // milliseconds later on the exact same active interface; treat that deferred gateway population as the same route.
        if usable, interfaces.first != nil, gateways.isEmpty, !other.gateways.isEmpty { return true }
        guard !gateways.isEmpty, !other.gateways.isEmpty else { return false }
        let v4Self = gateways.filter { !Self.isIPv6Gateway($0) }
        let v4Other = other.gateways.filter { !Self.isIPv6Gateway($0) }
        if !v4Self.isEmpty && !v4Other.isEmpty {
            // Both paths have IPv4 gateways: if both lead with IPv4, require the same primary IPv4 router; if an IPv6
            // gateway jumped to the front on dual-stack, check that the IPv4 router set still overlaps.
            if let firstSelf = gateways.first, let firstOther = other.gateways.first,
               !Self.isIPv6Gateway(firstSelf), !Self.isIPv6Gateway(firstOther) {
                return firstSelf == firstOther
            }
            return !Set(v4Self).isDisjoint(with: v4Other)
        }
        return !Set(gateways).isDisjoint(with: other.gateways)
    }
    private static func isIPv6Gateway(_ value: String) -> Bool {
        if value.contains("[") { return true }
        var colons = 0
        for char in value where char == ":" {
            colons += 1
            if colons >= 2 { return true }
        }
        return false
    }
}

/**
 * A path monitor's first callback is its baseline: everything the App built after it started already uses this network,
 * so it cancels nothing. Later callbacks count only when interfaces, gateways or usability change.
 */
public struct NativeNetworkChangeFilter: Sendable {
    public enum Change: Sendable, Equatable { case baseline, unchanged, changed }
    private var last: NativeNetworkSignature?
    public init() {}
    public mutating func reset() { last = nil }
    public mutating func observe(_ signature: NativeNetworkSignature) -> Change {
        defer { last = signature }
        guard let last else { return .baseline }
        return last == signature ? .unchanged : .changed
    }
}

/** A path monitor is a hint. Avoid repeated automatic dials while offline but probe if its recovery callback is lost. */
@MainActor public final class PhoneRouteWait {
    private let wait: @Sendable (Duration) async throws -> Void
    private var pending: Task<Void, Error>?

    public init() { wait = { try await Task.sleep(for: $0) } }
    package init(wait: @escaping @Sendable (Duration) async throws -> Void) { self.wait = wait }

    public var isWaiting: Bool { pending != nil && pending?.isCancelled == false }

    /** The ordinary backoff or an announced Host delay has already elapsed. */
    public func beforeDial(offline: Bool, manual: Bool) async throws {
        try Task.checkCancellation()
        guard offline, !manual else { return }
        let wait = wait
        let timer = Task { try await wait(.seconds(30)) }
        pending?.cancel()
        pending = timer
        _ = await withTaskCancellationHandler { await timer.result } onCancel: { timer.cancel() }
        guard pending == timer else { throw CancellationError() }
        pending = nil
        try Task.checkCancellation()
    }

    /** Resume this round after refreshing discovery and cooldowns instead of also starting a second round. */
    @discardableResult public func routeAvailable() -> Bool {
        guard let pending, !pending.isCancelled else { return false }
        pending.cancel()
        return true
    }
}

/**
 * The App's stay in the background. Content and the in-memory window stay (`PhoneReturnRetention`); the connection stays
 * for at most `limit`. Then, or when the connection dies first, `park` drops only the connection and `finish` (the
 * background task) runs, each exactly once. The stay ends once: by return, or by release for lock, revocation or a switch.
 */
@MainActor public final class NativeBackgroundHold {
    public nonisolated static let limit: Duration = .seconds(30)
    public enum Return: Equatable, Sendable { case none, kept, parked }
    private let limit: Duration
    private var timer: Task<Void, Never>?
    private var returnCheck: Task<NativeReturnRace.Outcome, Never>?
    private var finish: (@MainActor () -> Void)?
    private var park: (@MainActor () -> Void)?
    private var staying = false
    public init(limit: Duration = NativeBackgroundHold.limit) { self.limit = min(limit, Self.limit) }
    /** In the background with content kept, whether or not the connection still is. */
    public var holding: Bool { staying }
    /** The connection was dropped; the window and the body were not. */
    public private(set) var parked = false
    public func enter(prepare: () -> Void, finish: @escaping @MainActor () -> Void, park: @escaping @MainActor () -> Void) {
        release()
        prepare()
        staying = true; parked = false
        self.finish = finish; self.park = park
        let limit = limit
        timer = Task { [weak self] in
            do { try await Task.sleep(for: limit) } catch { return }
            self?.expired()
        }
    }
    /** Back in the foreground: whether the connection was still held. The window is the Host's to recheck either way. */
    public func resume() -> Return {
        guard staying else { return .none }
        let kept = !parked
        end(); return kept ? .kept : .parked
    }
    /** The scene's active notification can outlive its foreground interval. Only the current return may publish. */
    public func checkReturn(_ check: @escaping @MainActor () async -> NativeReturnRace.Outcome) async -> NativeReturnRace.Outcome? {
        guard !staying, returnCheck == nil else { return nil }
        let task = Task { await check() }
        returnCheck = task
        let outcome = await withTaskCancellationHandler {
            await task.value
        } onCancel: { task.cancel() }
        guard returnCheck == task else { return nil }
        returnCheck = nil
        return outcome
    }
    /** A new hold, lock, revocation, computer switch or sign-out ends any outstanding foreground check. */
    public func release() {
        returnCheck?.cancel(); returnCheck = nil
        end()
    }
    /** The time ran out or the held connection died: only the connection goes, and the background task ends. */
    public func expired() {
        guard staying, !parked else { return }
        parked = true
        timer?.cancel(); timer = nil
        let drop = park, done = finish
        park = nil; finish = nil
        drop?(); done?()
    }
    private func end() {
        timer?.cancel(); timer = nil
        let done = finish
        finish = nil; park = nil; staying = false; parked = false
        done?()
    }
}

/** The foreground, path monitor and retry button may all request the same blocking lookup before it finishes. */
package final class NativeRelayLookups: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = Set<String>()
    package init() {}
    package func begin(_ name: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return pending.count < 6 && pending.insert(name).inserted
    }
    package func finish(_ name: String) {
        lock.lock(); defer { lock.unlock() }
        pending.remove(name)
    }
}

/** Warms the system resolver for the relays' origin names when a path becomes usable. Names only; nothing is dialed. */
public enum NativeRelayWarmup {
    private static let lookups = NativeRelayLookups()
    public static func warm(_ book: NativeAddressBook?) {
        warm([book])
    }
    public static func warm(_ books: [NativeAddressBook?]) {
        var names: [String] = []
        for book in books {
            for relay in NativeRelayOrder.available(book).prefix(2) {
                for url in NativeEdgeOrigins.ordered(relay) {
                    guard let host = url.host, !AddressBookCodec.isIP(host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))),
                          !names.contains(host) else { continue }
                    names.append(host)
                }
            }
        }
        // getaddrinfo blocks; it runs on a dispatch queue, never on the Swift concurrency pool.
        for name in names.prefix(6) where lookups.begin(name) {
            DispatchQueue.global(qos: .utility).async {
                defer { lookups.finish(name) }
                var hints = addrinfo(), result: UnsafeMutablePointer<addrinfo>?
                hints.ai_socktype = SOCK_STREAM
                if getaddrinfo(name, "443", &hints, &result) == 0 { freeaddrinfo(result) }
            }
        }
    }
}
