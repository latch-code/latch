import Foundation
import LatchNativeCore
import Network
import SwiftUI
import UIKit

/** The loading row observes progress, the transcript observes its turns. Neither invalidates the entire workspace. */
@MainActor @Observable final class PhoneConversationHistory {
    fileprivate(set) var state = PhoneEarlierState.idle
    fileprivate var reader: PhoneBodyRead?
    fileprivate var earlier: PhoneEarlierMessages?
    fileprivate var transcript = PhoneTranscriptTurns() {
        didSet {
            if oldValue.settledGeneration != transcript.settledGeneration { cachedDelegations = nil }
        }
    }
    @ObservationIgnored private var cachedDelegations: [PhoneSubagents.Delegation]?
    var delegations: [PhoneSubagents.Delegation] {
        let current = transcript
        if let cachedDelegations { return cachedDelegations }
        let groups = PhoneSubagents.delegations(current.turns)
        cachedDelegations = groups
        return groups
    }
}

@MainActor private final class PhoneBodyRead {
    let id: UUID
    let workspace: NativeWorkspace
    let reading: NativeBodyReading
    let host: UUID
    let selection: UUID
    let content: UUID
    let session: String
    let lease: BodyLease
    var update: NativeBodyUpdate?
    var publication: Task<Void, Never>?
    var notice: NativeBodyNotice?
    var metadata: Task<Void, Never>?
    var noticeDelay: Task<Void, Error>?
    var repaired = false
    var pendingGeneration = UUID()
    var sourceId = UUID()
    var source: NativeWorkspaceEvents?
    var readFailure: Error?
    /** When a notice last read a windowed session again: each live update of a long session reads its newest messages. */
    var windowRead: ContinuousClock.Instant?
    /** Timestamp of the last published body frame so leading updates render in 0ms while bursts coalesce smoothly. */
    var lastPublishedAt: ContinuousClock.Instant?
    init(id: UUID, workspace: NativeWorkspace, reading: NativeBodyReading, host: UUID, selection: UUID, content: UUID, session: String, lease: BodyLease) {
        self.id = id; self.workspace = workspace; self.reading = reading; self.host = host
        self.selection = selection; self.content = content; self.session = session; self.lease = lease
    }
    func cancelPending() {
        pendingGeneration = UUID()
        publication?.cancel(); publication = nil; update = nil
        metadata?.cancel(); metadata = nil; notice = nil
        noticeDelay?.cancel(); noticeDelay = nil
    }
}

enum PhoneStoreState: Equatable { case opening, ready, unavailable(NativeStoreFailure) }

/** Opening state for the full-page new-session conversation view. */
struct PhoneNewSessionDraft: Identifiable, Equatable {
    let id: UUID
    var initialChoice: PhoneStartChoice? = nil
    var initialPrompt: String? = nil

    init(id: UUID = UUID(), initialChoice: PhoneStartChoice? = nil, initialPrompt: String? = nil) {
        self.id = id
        self.initialChoice = initialChoice
        self.initialPrompt = initialPrompt
    }

    /** Stable identity for the iPad split-view home canvas so redraws do not recreate draft values. */
    static let homeID = UUID(uuidString: "00000000-0000-4000-8000-000000000001")!
}

/** Keeps the first sent message visible in place while the newly started session's detail loads. */
struct PhoneStartingSessionPreview: Equatable {
    let prompt: String
    let attachmentCount: Int
    var engineName: String? = nil
    var projectName: String? = nil
    var sessionId: String? = nil
}

/** How a person's own action ended, to be felt: never for streaming or anything the Host did by itself. */
struct PhoneActionFeedback: Equatable {
    enum Kind { case success, warning, error }
    let kind: Kind
    let id = UUID()
    var sensory: SensoryFeedback {
        switch kind {
        case .success: .success
        case .warning: .warning
        case .error: .error
        }
    }
}

/**
 * Isolated per-room live streaming revision tracker.
 * Only an active `AgentRoomView` reading `revision(for:)` observes updates for that room, preventing 260 ms room
 * SSE hints from firing `PhoneModel.objectWillChange` across `PhoneRootView`, `InboxView`, and `ConversationView`.
 */
@MainActor @Observable final class PhoneRoomLiveTracker {
    private var revisions: [String: Int] = [:]

    func revision(for roomId: String) -> Int {
        revisions[roomId] ?? 0
    }

    func advance(roomId: String, to next: Int) {
        if (revisions[roomId] ?? 0) < next {
            revisions[roomId] = next
        }
    }

    func remove(_ roomId: String) {
        if revisions[roomId] != nil {
            revisions.removeValue(forKey: roomId)
        }
    }

    func clear() {
        if !revisions.isEmpty {
            revisions.removeAll()
        }
    }
}

/**
 * Isolated observable stream overlay for pure liveText/liveReasoning deltas.
 * Only the single active streaming leaf view observes this object, so 10 Hz token deltas never trigger
 * `PhoneModel.objectWillChange` or re-evaluate ConversationView, AgentChat, PromptComposer, or settled turns.
 */
@MainActor @Observable final class PhoneLiveStream {
    private(set) var sessionId: String?
    private(set) var messageId: String?
    private(set) var text: String = ""
    private(set) var reasoning: String = ""
    private(set) var revision: UInt64 = 0
    @ObservationIgnored private(set) var detail: NativeJSON = .null

    func sync(session: String?, detail: NativeJSON) {
        self.detail = detail
        guard let session, detail["summary"]["id"].string == session, PhoneConversation.isLive(detail) else {
            if sessionId != nil { sessionId = nil }
            if messageId != nil { messageId = nil }
            if !text.isEmpty { text = "" }
            if !reasoning.isEmpty { reasoning = "" }
            if revision != 0 { revision = 0 }
            return
        }
        let id = detail["liveMessageId"].string ?? "live:" + session
        let nextText = detail["liveText"].string ?? ""
        let nextReasoning = detail["liveReasoning"].string ?? ""
        let rev = detail["sync"]["revision"].integer ?? 0
        if sessionId != session { sessionId = session }
        if messageId != id { messageId = id }
        if !text.utf8.elementsEqual(nextText.utf8) { text = nextText }
        if !reasoning.utf8.elementsEqual(nextReasoning.utf8) { reasoning = nextReasoning }
        if revision != rev { revision = rev }
    }
}

struct PhoneWindowKey: Equatable {
    let generation: UUID
    let windowEpoch: UUID
    let lease: BodyLease
    let instanceId: String
    let dataScope: String

    var valid: Bool { lease.valid }

    static func == (lhs: PhoneWindowKey, rhs: PhoneWindowKey) -> Bool {
        lhs.generation == rhs.generation && lhs.windowEpoch == rhs.windowEpoch
            && lhs.lease.sameWindow(as: rhs.lease)
            && lhs.instanceId == rhs.instanceId
            && lhs.dataScope == rhs.dataScope
    }
}

/**
 * Strictly window-scoped in-memory SWR cache for secondary surfaces (Agents, Lark receipts, Usage, Session files,
 * immutable commit evidence, and CLI history import). Any lock, background hold, disconnect, scope change, or
 * window expiry purges every entry immediately.
 */
@MainActor final class PhoneWindowCache {
    private var boundKey: PhoneWindowKey?
    private var agentParts: [String: NativeJSON] = [:]
    private var agentPartOrder: [String] = []
    private var usageSummaries: [String: PhoneUsageSummary] = [:]
    private var sessionDirectories: [String: PhoneFileDirectory] = [:]
    private var sessionDirectoryOrder: [String] = []
    private var commitEvidence: [String: NativeJSON] = [:]
    private var commitEvidenceOrder: [String] = []
    private var historyPages: [(source: String, list: PhoneHistoryList, expires: ContinuousClock.Instant)] = []

    func clear() {
        boundKey = nil
        agentParts.removeAll()
        agentPartOrder.removeAll()
        usageSummaries.removeAll()
        sessionDirectories.removeAll()
        sessionDirectoryOrder.removeAll()
        commitEvidence.removeAll()
        commitEvidenceOrder.removeAll()
        historyPages.removeAll()
    }

    private func validate(_ key: PhoneWindowKey?) -> Bool {
        guard let key, key.valid else {
            if boundKey != nil { clear() }
            return false
        }
        if let boundKey, boundKey != key {
            clear()
        }
        self.boundKey = key
        return true
    }

    func agentPart(_ path: String, key: PhoneWindowKey?) -> NativeJSON? {
        guard validate(key), let value = agentParts[path] else { return nil }
        agentPartOrder.removeAll { $0 == path }
        agentPartOrder.append(path)
        return value
    }

    func storeAgentPart(_ value: NativeJSON, for path: String, key: PhoneWindowKey?) {
        guard validate(key) else { return }
        agentParts[path] = value
        agentPartOrder.removeAll { $0 == path }
        agentPartOrder.append(path)
        while agentPartOrder.count > 72 {
            let evicted = agentPartOrder.removeFirst()
            agentParts.removeValue(forKey: evicted)
        }
    }

    func invalidateAgentParts(prefix: String? = nil) {
        guard let prefix else {
            agentParts.removeAll()
            agentPartOrder.removeAll()
            return
        }
        let matching = agentParts.keys.filter { $0.hasPrefix(prefix) }
        for path in matching {
            agentParts.removeValue(forKey: path)
        }
        agentPartOrder.removeAll { $0.hasPrefix(prefix) }
    }

    func usage(period: String, group: String, key: PhoneWindowKey?) -> PhoneUsageSummary? {
        guard validate(key) else { return nil }
        return usageSummaries["\(period)|\(group)"]
    }

    func storeUsage(_ summary: PhoneUsageSummary, period: String, group: String, key: PhoneWindowKey?) {
        guard validate(key) else { return }
        usageSummaries["\(period)|\(group)"] = summary
    }

    func sessionDirectory(session: String, folder: PhoneFileFolder, key: PhoneWindowKey?) -> PhoneFileDirectory? {
        let cacheKey = "\(session)|\(folder.root ?? "")|\(folder.dir ?? "")"
        guard validate(key), let page = sessionDirectories[cacheKey] else { return nil }
        sessionDirectoryOrder.removeAll { $0 == cacheKey }
        sessionDirectoryOrder.append(cacheKey)
        return page
    }

    func storeSessionDirectory(_ page: PhoneFileDirectory, session: String, folder: PhoneFileFolder, key: PhoneWindowKey?) {
        guard validate(key) else { return }
        let cacheKey = "\(session)|\(folder.root ?? "")|\(folder.dir ?? "")"
        sessionDirectories[cacheKey] = page
        sessionDirectoryOrder.removeAll { $0 == cacheKey }
        sessionDirectoryOrder.append(cacheKey)
        while sessionDirectoryOrder.count > 48 {
            let evicted = sessionDirectoryOrder.removeFirst()
            sessionDirectories.removeValue(forKey: evicted)
        }
    }

    func commit(key cacheKey: String, windowKey: PhoneWindowKey?) -> NativeJSON? {
        guard validate(windowKey), let value = commitEvidence[cacheKey] else { return nil }
        commitEvidenceOrder.removeAll { $0 == cacheKey }
        commitEvidenceOrder.append(cacheKey)
        return value
    }

    func storeCommit(_ value: NativeJSON, key cacheKey: String, windowKey: PhoneWindowKey?) {
        guard validate(windowKey) else { return }
        commitEvidence[cacheKey] = value
        commitEvidenceOrder.removeAll { $0 == cacheKey }
        commitEvidenceOrder.append(cacheKey)
        while commitEvidenceOrder.count > 32 {
            let evicted = commitEvidenceOrder.removeFirst()
            commitEvidence.removeValue(forKey: evicted)
        }
    }

    func history(source: String, key: PhoneWindowKey?) -> PhoneHistoryList? {
        guard validate(key) else { return nil }
        let now = ContinuousClock.now
        historyPages.removeAll { $0.expires <= now }
        return historyPages.first { $0.source == source }?.list
    }

    func storeHistory(_ list: PhoneHistoryList, source: String, key: PhoneWindowKey?, started: ContinuousClock.Instant) {
        guard validate(key) else { return }
        historyPages.removeAll { $0.source == source }
        // A read does not renew the Host's handles. Count from before the request to allow for transport time.
        historyPages.append((source, list, started.advanced(by: .seconds(600))))
        if historyPages.count > 8 { historyPages.removeFirst() }
    }

    func invalidateHistory() {
        historyPages.removeAll()
    }
}

/** Isolated observable timestamp for last confirmed Host contact so heartbeats never fire `PhoneModel.objectWillChange`. */
@MainActor @Observable final class PhoneConnectionClock {
    var lastConfirmed: Date?
}

@MainActor final class PhoneModel: ObservableObject {
    @Published var hosts: [RegisteredHost] = []
    var forgettingComputers: Set<String> = []
    @Published var selectedHost: RegisteredHost? {
        didSet { if oldValue?.id != selectedHost?.id { hostClock.reset() } }
    }
    private(set) var snapshotVersion: UInt64 = 0
    @Published var snapshot = NativeJSON.null {
        didSet {
            #if LATCH_SCREENS
            RenderProbe.note("publish.snapshot")
            #endif
            currentSummaryCache = nil
            snapshotVersion &+= 1
            deferredSummarySession = nil
            shelfCache = nil
            projectDirectoryCache = nil
            inboxDerivedCache = nil
            agentsDashboardCache = nil
            agentRoomsSummaryCache = nil
            unifiedChatsCache = nil
            roomSnapshotIndexCache = nil
            appsDashboardCache = nil
            larkConversationsCache = nil
            boardSnapshotCache = nil
            teamGraphsCache = nil
            pushOfferedCache = nil
            tabsDerivedCache = nil
            projectSourceCache.updateList(snapshot, replacing: oldValue)
        }
    }
    var agentsDashboardCache: (windowOpen: Bool, connected: Bool, controls: Set<String>, value: PhoneAgentsDashboard)?
    var agentRoomsSummaryCache: [PhoneRoomSummary]?
    var unifiedChatsCache: (windowOpen: Bool, connected: Bool, controls: Set<String>, optimisticPins: [String: String?], value: (pinned: [PhoneUnifiedChatItem], feed: [PhoneUnifiedChatItem]))?
    var roomSnapshotIndexCache: PhoneRoomSnapshotIndex?
    var agentRoomCache: [String: (host: UUID, window: UUID, detail: PhoneRoomDetail)] = [:]
    var agentRoomCacheOrder: [String] = []
    var agentRoomEtags: [String: (host: UUID, window: UUID, path: String, etag: String)] = [:]
    var inflightRoomReads: [String: (host: UUID, window: UUID, task: Task<Result<PhoneRoomDetail, Error>, Never>)] = [:]
    /** Monotonic per-room live streaming revisions isolated in `@Observable` so room ticks never broadcast `PhoneModel.objectWillChange`. */
    let roomLive = PhoneRoomLiveTracker()
    var appsDashboardCache: (connected: Bool, controls: Set<String>, value: PhoneAppsDashboard)?
    private var pushOfferedCache: [Bool]?
    private var tabsDerivedCache: (selected: PhoneTab, entries: [PhoneTabEntry], codeDot: Bool, agentsDot: Bool)?

    func cachedPushOffered() -> [Bool] {
        if let hit = pushOfferedCache { return hit }
        let computed = PhonePush.offered(snapshot)
        pushOfferedCache = computed
        return computed
    }

    func cachedTabsDerived(selected: PhoneTab) -> (entries: [PhoneTabEntry], codeDot: Bool, agentsDot: Bool) {
        if let hit = tabsDerivedCache, hit.selected == selected {
            return (hit.entries, hit.codeDot, hit.agentsDot)
        }
        let entries = PhoneTabs.entries(snapshot, selected: selected)
        let shown = entries.contains { $0.id == selected } ? selected : .code
        let codeDot = PhoneTabs.codeDot(snapshot, current: shown)
        let agentsDot = PhoneTabs.agentsDot(snapshot, current: shown)
        tabsDerivedCache = (selected, entries, codeDot, agentsDot)
        return (entries, codeDot, agentsDot)
    }
    var larkConversationsCache: (window: UUID, snapshotVersion: UInt64, replyRevision: String, raw: NativeJSON, value: [PhoneSourceReply.ConversationGroup])?
    var warmedAgentSessions = Set<String>()
    var canHydrateSelectedBody: Bool { storageAvailable && !hold.holding }
    var boardSnapshotCache: (privateAllowed: Bool, windowOpen: Bool, value: PhoneBoardSnapshot)?
    /** Cached per-snapshot Inbox derivations so high-frequency streaming ticks do O(1) work instead of O(N²) array scans. */
    struct InboxDerived {
        let codeTasks: [NativeJSON]
        let listedApprovals: Set<String>
        let awaitingReturn: Set<String>
        let archivedCount: Int
        let harnessesById: [String: NativeJSON]
        let projectByTaskId: [String: String]
        let engineByTaskId: [String: (mark: String?, name: String)]
        let originLabelByTaskId: [String: String]
    }
    private var inboxDerivedCache: InboxDerived?
    func inboxDerived() -> InboxDerived {
        if let hit = inboxDerivedCache { return hit }
        let tasks = PhoneSpaces.tasks(snapshot, in: .code)
        let catalogHarnesses = snapshot["catalog"]["harnesses"].array
        let workspaces = snapshot["catalog"]["workspaces"].array
        var harnesses: [String: NativeJSON] = [:]
        for item in catalogHarnesses {
            if let id = item["id"].string, harnesses[id] == nil { harnesses[id] = item }
        }
        var appTitles: [String: String] = [:]
        for app in snapshot["apps"].array {
            if let pid = app["pluginId"].string, let aid = app["appId"].string {
                appTitles["\(pid)/\(aid)"] = app["title"].string ?? aid
            }
        }
        var projects: [String: String] = [:]
        var engines: [String: (mark: String?, name: String)] = [:]
        var origins: [String: String] = [:]
        projects.reserveCapacity(tasks.count)
        engines.reserveCapacity(tasks.count)
        for task in tasks {
            guard let id = task["id"].string else { continue }
            if let name = PhoneSessions.project(of: task, workspaces: workspaces)?["name"].string {
                projects[id] = name
            }
            if let originApp = task["origin"]["app"].string, !originApp.isEmpty {
                origins[id] = "来自 " + (appTitles[originApp] ?? "插件页面")
            }
            let hid = PhoneSessionAccounts.running(task, harnesses: catalogHarnesses)
            let info = hid.flatMap { harnesses[$0] } ?? .null
            let mark = info != .null ? PhoneStart.mark(info) : hid.map(PhoneStart.removedMark)
            let name = info != .null ? PhoneStart.engineName(info) : (hid ?? "Harness")
            engines[id] = (mark: mark, name: name)
        }
        let computed = InboxDerived(
            codeTasks: tasks,
            listedApprovals: PhoneSessions.listedApprovals(snapshot),
            awaitingReturn: PhoneHandoffs.awaiting(snapshot),
            archivedCount: PhoneSessions.archived(tasks).count,
            harnessesById: harnesses,
            projectByTaskId: projects,
            engineByTaskId: engines,
            originLabelByTaskId: origins
        )
        inboxDerivedCache = computed
        return computed
    }
    let windowCache = PhoneWindowCache()
    var currentWindowKey: PhoneWindowKey? {
        #if LATCH_SCREENS
        if staged, hasContentWindow {
            return nil
        }
        #endif
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhoneWindowKey(
            generation: generation,
            windowEpoch: privateSnapshot.epoch,
            lease: lease,
            instanceId: snapshot["instanceId"].string ?? "",
            dataScope: snapshot["device"]["dataScope"].string ?? ""
        )
    }
    @Published private(set) var questionAttention: PhoneQuestionAttention?
    /** Increments once per newly installed transport's first live snapshot so badge reconciliation never misses an unchanged reconnect. */
    @Published private(set) var liveSnapshotVersion: UInt64 = 0
    private var lastLiveTransportId: ObjectIdentifier?
    /** In-progress question selections and custom answers preserved across reconnects inside one content window. */
    var questionDrafts: [String: PhoneQuestionDraft] = [:]
    private var settlingPendingIds = Set<String>()
    private var transportBlockedNoticeId: UUID?
    /** The approval or question a notification or a delegated task opened; `intent` is what was chosen there, if anything. */
    @Published var decisionFocus: (target: PhonePushTarget, intent: PhonePushHint.Intent)?
    @Published var agentTopicToOpen: String?
    enum PendingLinkTarget { case any, running, list, settled, session(String) }
    private var pendingQuestionLink: (computer: String?, target: PendingLinkTarget, expires: Date)?
    func queuePendingQuestionLink(computer: String?, target: PendingLinkTarget) {
        pendingQuestionLink = (computer, target, Date().addingTimeInterval(60))
    }
    /** True when the primary transport is live, foreground return settled, and a live snapshot is hydrated. */
    private var readyForNotificationNavigation: Bool {
        transportReady && hasLiveSnapshot && storageAvailable && !hold.holding
            && !restoringTransport && !resumingHold && !returningFromPark && !awaitingReturnSnapshot
    }
    /** In-memory reference to the most recently settled running session for opaque Live Activity taps. */
    private var lastSettledSession: (computer: String, session: String)?
    private var preservingCachedFlag = false
    /** Observable live-stream overlay updated on body-only deltas without firing PhoneModel.objectWillChange. */
    let liveStream = PhoneLiveStream()
    /** The newest accepted detail, including body-only streaming deltas held in `liveStream`. */
    var freshestDetail: NativeJSON {
        let live = liveStream.detail
        return live != .null && live["summary"]["id"].string == sessionId ? live : detail
    }
    /** Current transcript turns overlaid with the freshest live streaming text/reasoning (for Find & Copy). */
    var freshestTurns: [PhoneTurn] {
        var copy = transcriptTurns
        let newest = freshestDetail
        if newest != detail { copy.update(newest, earlier: earlier?.messages ?? []) }
        return copy.turns
    }
    // The composer, queue and transcript share one list scan. An equal revision can carry
    // different visibility or team membership, so invalidate on assignment, not just revision.
    private var currentSummaryCache: NativeJSON?
    var currentSummary: NativeJSON {
        if let hit = currentSummaryCache { return hit }
        #if LATCH_SCREENS
        StreamBench.resolvedSummary(self)
        #endif
        let value = PhoneSessions.currentSummary(snapshot: snapshot, detail: detail, sessionId: sessionId, cached: detailCached)
        currentSummaryCache = value
        return value
    }

    /** How far apart `detail` is published while all that changes is the output of a running tool. */
    private static let runningOutputPace: Duration = .milliseconds(150)
    private var lastDetailPublishedAt: ContinuousClock.Instant?
    private var runningOutputFlush: Task<Void, Never>?
    /**
     * Behind `freshestDetail` by at most streamed prose and, for `runningOutputPace`, a running tool's output. Whatever a
     * decision reads (approvals, questions, queue, status, run, permission, message IDs) is the same in both.
     */
    @Published var detail = NativeJSON.null {
        didSet {
            #if LATCH_SCREENS
            RenderProbe.note("publish.detail")
            #endif
            // Newer than what a flush would show, or content being taken down: either way nothing is left to flush.
            runningOutputFlush?.cancel(); runningOutputFlush = nil
            lastDetailPublishedAt = .now
            currentSummaryCache = nil
            if !preservingCachedFlag && detailCached { detailCached = false }
            if detail != .null && detailFailed != nil { detailFailed = nil }
            detailDerivedCache = nil
            teamGraphsCache = nil
            if detail != .null && startingSessionPreview != nil { startingSessionPreview = nil }
            // Writing the property publishes, even when `observe` has nothing to do.
            if !subagentStops.requested.isEmpty { subagentStops.observe(detail) }
            if let earlier, !earlier.joins(detail) { history.earlier = nil; clearPrefetchedEarlier() }
            var transcript = history.transcript
            if let adoptedTranscript { transcript.adopt(adoptedTranscript) }
            transcript.update(detail, earlier: earlier?.messages ?? [])
            history.transcript = transcript
            liveStream.sync(session: detail["summary"]["id"].string, detail: detail)
            if detail == .null {
                historySourcesCache = nil
                projectSourceCache = PhoneProjectActivity.SourceCache()
            } else if PhoneProjectActivity.offered(snapshot), PhoneAgentChat.owner(detail["summary"]) != nil {
                projectSourceCache.observe(detail["messages"], replacing: oldValue["messages"])
            }
        }
    }
    struct DetailDerived {
        let hasFiles: Bool
        let plan: [PhonePlanEntry]
    }
    private var detailDerivedCache: DetailDerived?
    func detailDerived() -> DetailDerived {
        if let hit = detailDerivedCache { return hit }
        let computed = DetailDerived(hasFiles: PhoneConversation.hasFiles(detail), plan: PhoneConversation.plan(detail))
        detailDerivedCache = computed
        return computed
    }
    private var historySourcesCache: (session: String, count: Int, generation: Int, value: [String: [PhoneChatHistorySource]])?
    func cachedHistorySources(session: String) -> [String: [PhoneChatHistorySource]] {
        let turns = transcriptTurns.turns
        if let hit = historySourcesCache, hit.session == session, hit.count == turns.count, hit.generation == transcriptTurns.settledGeneration {
            return hit.value
        }
        let computed = PhoneConversation.historySources(turns, session: session)
        historySourcesCache = (session, turns.count, transcriptTurns.settledGeneration, computed)
        return computed
    }
    private var teamGraphsCache: (session: String, teamsVisible: Bool, earlierStart: Int?, turnCount: Int, settledGeneration: Int, value: [String: [PhoneTeamGraph.Card]])?
    func cachedTeamGraphs(session: String) -> [String: [PhoneTeamGraph.Card]] {
        let visible = hasContentWindow && privateSnapshot.confirmed
        let turns = transcriptTurns.turns
        let earlierStart = earlier?.start
        let generation = transcriptTurns.settledGeneration
        if let hit = teamGraphsCache,
           hit.session == session,
           hit.teamsVisible == visible,
           hit.earlierStart == earlierStart,
           hit.turnCount == turns.count,
           hit.settledGeneration == generation {
            return hit.value
        }
        let teams = visible ? snapshot["teams"].array : []
        let loadedMessages = (earlier?.messages ?? []) + detail["messages"].array
        let hasEarlier = PhoneEarlierMessages.next(detail: detail, held: earlier) != nil
        let computed = PhoneTeamGraph.place(teams, session: session, messages: loadedMessages, turns: turns, hasEarlier: hasEarlier)
        teamGraphsCache = (session, visible, earlierStart, turns.count, generation, computed)
        return computed
    }
    /** Incremented when batched Markdown image revalidation invalidates a stale or restricted image. */
    @Published var pictureRevision: UInt64 = 0
    /** Directional lookahead & local warm-up coordinator for active conversations and Inbox prefetch. */
    let conversationPrefetcher = ConversationPrefetcher()
    private struct SessionBodyCacheEntry {
        let lease: BodyLease
        let instance: String
        let dataScope: String
        let detail: NativeJSON
        /** `detail`'s turns when they are already built, so opening it does not build them in the tap. */
        var transcript: PhoneTranscriptTurns?
    }
    private var sessionBodyCache: [String: SessionBodyCacheEntry] = [:]
    private var sessionBodyOrder: [String] = []
    private var prefetchedSummaryStamps: [String: String] = [:]
    private static let maxSessionBodies = 12
    private var sessionMemoryObserverInstalled = false
    private var inboxPrefetchRequest: Task<Void, Never>?
    private var inboxPrefetchTask: Task<Void, Never>?
    /** Which loop the prefetch state belongs to: a cancelled one still unwinding must not clear its successor's. */
    private var inboxPrefetchLoop: UUID?
    private var inboxPrefetchCurrentId: String?
    /** What the loop has yet to hold, the read in flight included. */
    private var inboxPrefetchTargets: [String] = []
    private var roomPrefetchTask: Task<Void, Never>?
    private var roomPrefetchCurrentId: String?
    private var roomPrefetchTargets: [String] = []
    struct EarlierPage: Equatable {
        let reader: UUID
        let before: Int
        let following: String?
        static func == (a: Self, b: Self) -> Bool {
            guard a.reader == b.reader, a.before == b.before else { return false }
            guard let lhs = a.following, let rhs = b.following else { return a.following == b.following }
            return lhs.utf8.elementsEqual(rhs.utf8)
        }
    }
    private var earlierPrefetch: (page: EarlierPage, task: Task<EarlierOffer?, Never>)?
    private func installSessionMemoryObserverIfNeeded() {
        guard !sessionMemoryObserverInstalled else { return }
        sessionMemoryObserverInstalled = true
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let current = self.sessionId, let kept = self.sessionBodyCache[current] {
                    self.sessionBodyCache = [current: kept]
                    self.sessionBodyOrder = [current]
                } else {
                    self.sessionBodyCache.removeAll()
                    self.sessionBodyOrder.removeAll()
                }
                self.prefetchedSummaryStamps.removeAll()
                self.cancelInboxPrefetch()
                self.clearPrefetchedEarlier()
            }
        }
    }
    func cacheSessionBody(_ detail: NativeJSON, for session: String) {
        guard let lease = bodyLease, lease.valid, detail["summary"]["id"].string == session else { return }
        installSessionMemoryObserverIfNeeded()
        let instance = snapshot["instanceId"].string ?? ""
        let dataScope = snapshot["device"]["dataScope"].string ?? ""
        let messages = detail["messages"].array
        let transcript = [history.transcript, sessionBodyCache[session]?.transcript].lazy.compactMap { $0 }.first { $0.holds(messages) }
        sessionBodyCache[session] = SessionBodyCacheEntry(lease: lease, instance: instance, dataScope: dataScope, detail: detail, transcript: transcript)
        sessionBodyOrder.removeAll { $0 == session }
        sessionBodyOrder.append(session)
        while sessionBodyOrder.count > Self.maxSessionBodies {
            let victim = sessionBodyOrder.removeFirst()
            if victim != session { sessionBodyCache.removeValue(forKey: victim) }
        }
    }
    /** Turns built off the main actor, kept only beside the very messages they were built from. */
    func keepTranscript(_ transcript: PhoneTranscriptTurns, of session: String) {
        guard let entry = sessionBodyCache[session], entry.transcript == nil, transcript.holds(entry.detail["messages"].array) else { return }
        sessionBodyCache[session]?.transcript = transcript
    }
    func cachedSessionBody(_ session: String) -> NativeJSON? { cachedSessionEntry(session)?.detail }
    private func cachedSessionEntry(_ session: String) -> SessionBodyCacheEntry? {
        PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: session) ? heldSessionEntry(session) : nil
    }
    /** The caller has checked `mayReadBody`, which scans the whole list. */
    private func heldSessionEntry(_ session: String) -> SessionBodyCacheEntry? {
        guard hasContentWindow, let lease = bodyLease, lease.valid, let entry = sessionBodyCache[session],
              entry.lease.sameWindow(as: lease), entry.lease.valid,
              entry.instance == (snapshot["instanceId"].string ?? ""),
              entry.dataScope == (snapshot["device"]["dataScope"].string ?? "") else { return nil }
        sessionBodyOrder.removeAll { $0 == session }
        sessionBodyOrder.append(session)
        return entry
    }
    func cancelInboxPrefetch(except keepSessionId: String? = nil) {
        inboxPrefetchRequest?.cancel(); inboxPrefetchRequest = nil
        if let keepSessionId, inboxPrefetchCurrentId == keepSessionId {
            // Preserve the active HTTP/2 prefetch stream so `Workspace.fetchReaderDetail(joinPrefetch: true)` joins it
            // instead of aborting a 90%-complete download; the loop exits on the next iteration because `openingSessionId != nil`.
            inboxPrefetchTargets = []
        } else {
            inboxPrefetchTask?.cancel()
            inboxPrefetchTask = nil
            inboxPrefetchCurrentId = nil
            inboxPrefetchTargets = []
        }
        cancelRoomPrefetch()
    }
    func cancelRoomPrefetch(except keepRoomId: String? = nil) {
        if let keepRoomId, roomPrefetchCurrentId == keepRoomId {
            // Let the in-flight prefetch finish so `loadAgentRoom` joins it via `inflightRoomReads` instead of duplicating HTTP I/O.
            roomPrefetchTargets = []
        } else {
            roomPrefetchTask?.cancel()
            roomPrefetchTask = nil
            roomPrefetchCurrentId = nil
            roomPrefetchTargets = []
        }
    }
    private func clearPrefetchedEarlier() {
        earlierPrefetch?.task.cancel()
        earlierPrefetch = nil
    }
    private func clearSessionBodyCaches() {
        sessionBodyCache.removeAll()
        sessionBodyOrder.removeAll()
        prefetchedSummaryStamps.removeAll()
        cancelInboxPrefetch()
        clearPrefetchedEarlier()
        conversationPrefetcher.cancelAll()
    }
    private static func inboxPrefetchStamp(for task: NativeJSON) -> String {
        "\(task["updatedAt"].string ?? "")|\(task["status"].string ?? "")|\(task["pendingApprovals"].integer ?? 0)"
    }
    /** A running session moves with every list revision: one body is enough to open it from, and opening reads it live. */
    private func holdsBody(_ id: String, task: NativeJSON) -> Bool {
        heldSessionEntry(id) != nil
            && (task["status"].string == "running" || prefetchedSummaryStamps[id] == Self.inboxPrefetchStamp(for: task))
    }
    /** On a compact width an open conversation covers the list, so nobody is about to tap a row. Closing it asks again. */
    private var conversationCoversList: Bool {
        guard sessionId != nil, (tab == .code && !workItemsShown) || (tab == .agents && !agentPath.isEmpty) else { return false }
        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
        return windows.first?.traitCollection.horizontalSizeClass == .compact
    }
    /**
     * Warms top visible Inbox sessions with concurrency = 1 under strict window/scope guards.
     * Never opens a content window, never triggers Face ID, and never touches Core cursors or read state.
     * Every row asks as it appears: only the last call of a scroll orders its rows and scans the list.
     */
    func scheduleInboxPrefetch(candidates: @autoclosure @escaping @MainActor () -> [String]) {
        inboxPrefetchRequest?.cancel()
        inboxPrefetchRequest = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            self.inboxPrefetchRequest = nil
            self.startInboxPrefetch(candidates)
        }
    }
    private func startInboxPrefetch(_ candidates: () -> [String]) {
        guard connected, transportReady, projectListConfirmed, hasContentWindow,
              let lease = bodyLease, lease.valid, let workspace,
              !hold.holding, !verifying, !busy, !restoringTransport, !resumingHold,
              openingSessionId == nil, !waitingForTappedSession, pending.isEmpty, !conversationCoversList,
              snapshot["device"]["status"].string == "active", hasScope("view") else { return }
        let current = generation
        let tasks = Dictionary(snapshot["tasks"].array.compactMap { task in task["id"].string.map { ($0, task) } }, uniquingKeysWith: { first, _ in first })
        let targets = candidates().filter { id in
            guard id != sessionId, let task = tasks[id] else { return false }
            return !holdsBody(id, task: task)
        }
        guard !targets.isEmpty else { return }
        let batch = Array(targets.prefix(4))
        // A running loop that still has all of these ahead of it finishes them; restarting would abort the read in flight.
        if inboxPrefetchTask != nil, Set(batch).isSubset(of: inboxPrefetchTargets) { return }
        inboxPrefetchTask?.cancel()
        let loop = UUID()
        inboxPrefetchLoop = loop
        inboxPrefetchCurrentId = nil
        inboxPrefetchTargets = batch
        let delay = relayCoverBackoff(minimum: .milliseconds(100))
        inboxPrefetchTask = Task { [weak self] in
            defer {
                if let self, self.inboxPrefetchLoop == loop {
                    self.inboxPrefetchLoop = nil
                    self.inboxPrefetchCurrentId = nil
                    self.inboxPrefetchTargets = []
                    self.inboxPrefetchTask = nil
                }
            }
            do { try await Task.sleep(for: delay) } catch { return }
            for id in batch {
                guard let self, !Task.isCancelled, self.generation == current,
                      self.connected, self.transportReady, self.projectListConfirmed,
                      self.hasContentWindow, self.bodyLease?.sameWindow(as: lease) == true, lease.valid,
                      !self.hold.holding, !self.verifying, !self.busy,
                      self.openingSessionId == nil, !self.waitingForTappedSession, self.pending.isEmpty,
                      id != self.sessionId, !self.conversationCoversList,
                      PhoneSessions.mayReadBody(snapshot: self.snapshot, sessionId: id),
                      let task = self.snapshot["tasks"].array.first(where: { $0["id"].string == id }) else { return }
                if self.holdsBody(id, task: task) {
                    self.inboxPrefetchTargets.removeAll { $0 == id }
                    continue
                }
                let stamp = Self.inboxPrefetchStamp(for: task)
                await BackgroundStreamGate.shared.acquire()
                if self.inboxPrefetchLoop == loop { self.inboxPrefetchCurrentId = id }
                let prefetched: NativeJSON?
                do {
                    prefetched = try await workspace.prefetchDetail(id)
                    if self.inboxPrefetchLoop == loop, self.inboxPrefetchCurrentId == id { self.inboxPrefetchCurrentId = nil }
                    await BackgroundStreamGate.shared.release()
                } catch {
                    if self.inboxPrefetchLoop == loop, self.inboxPrefetchCurrentId == id { self.inboxPrefetchCurrentId = nil }
                    await BackgroundStreamGate.shared.release()
                    if Task.isCancelled { return }
                    continue
                }
                guard !Task.isCancelled, self.generation == current,
                      self.hasContentWindow, self.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                if let prefetched, prefetched["summary"]["id"].string == id {
                    self.cacheSessionBody(prefetched, for: id)
                    self.prefetchedSummaryStamps[id] = stamp
                    self.inboxPrefetchTargets.removeAll { $0 == id }
                    self.conversationPrefetcher.warmMessagesLocalOnly(
                        prefetched["messages"].array, session: id, tailLimit: 3, model: self)
                }
            }
        }
    }

    /** Speculatively warms top visible/pinned Agent Chat Rooms into memory + MarkdownCache under `BackgroundStreamGate`. */
    func scheduleRoomPrefetch(roomIds: [String]) {
        guard offersAgentRooms, connected, transportReady, projectListConfirmed, hasContentWindow,
              let lease = bodyLease, lease.valid,
              !hold.holding, !verifying, !busy, !restoringTransport, !resumingHold,
              openingSessionId == nil, selectedRoomId == nil, pending.isEmpty else { return }
        let current = generation
        let targets = roomIds.filter { id in
            guard PhoneAgentRooms.validRoomId(id), let summary = agentRoomSummary(id) else { return false }
            if let cached = cachedAgentRoom(id), cached.room.syncStamp == summary.syncStamp { return false }
            return true
        }
        guard !targets.isEmpty else { return }
        let batch = Array(targets.prefix(4))
        if roomPrefetchTask != nil, roomPrefetchTargets == batch { return }
        roomPrefetchTask?.cancel()
        roomPrefetchCurrentId = nil
        roomPrefetchTargets = batch
        let delay = relayCoverBackoff(minimum: .milliseconds(300))
        roomPrefetchTask = Task { [weak self] in
            defer {
                if let self {
                    self.roomPrefetchCurrentId = nil
                    self.roomPrefetchTargets = []
                    self.roomPrefetchTask = nil
                }
            }
            do { try await Task.sleep(for: delay) } catch { return }
            for roomId in batch {
                guard let self, !Task.isCancelled, self.generation == current,
                      self.offersAgentRooms, self.connected, self.transportReady, self.hasContentWindow,
                      self.bodyLease?.sameWindow(as: lease) == true, lease.valid,
                      self.selectedRoomId == nil, self.openingSessionId == nil else { return }
                await BackgroundStreamGate.shared.acquire()
                self.roomPrefetchCurrentId = roomId
                _ = await self.loadAgentRoom(roomId, incremental: self.cachedAgentRoom(roomId) != nil, isPrefetch: true)
                if self.roomPrefetchCurrentId == roomId { self.roomPrefetchCurrentId = nil }
                await BackgroundStreamGate.shared.release()
            }
        }
    }
    func applyCachedDetail(_ cached: NativeJSON) {
        timeline.recordOnce(.bodyVisible)
        preservingCachedFlag = true
        if !detailCached { detailCached = true }
        if let prepared = cached["summary"]["id"].string.flatMap({ cachedSessionEntry($0)?.transcript }), prepared.holds(cached["messages"].array) {
            adoptedTranscript = prepared
        }
        detail = cached
        adoptedTranscript = nil
        preservingCachedFlag = false
    }
    /** Set only while `applyCachedDetail` assigns `detail`. */
    private var adoptedTranscript: PhoneTranscriptTurns?
    private var projectSourceCache = PhoneProjectActivity.SourceCache()
    /** The conversation's turns, kept with `detail`: a streaming delta changes only the live reply, not the settled turns. */
    let history = PhoneConversationHistory()
    var transcriptTurns: PhoneTranscriptTurns { history.transcript }
    func projectSources() -> [String: PhoneProjectActivity.Sources] { projectSourceCache.sources(snapshot) }
    /** The conversation on screen is what this window read before the Mac went away. */
    @Published var detailCached = false {
        didSet { currentSummaryCache = nil }
    }
    /** The session whose content could not be read, with the Mac still in reach. */
    @Published var detailFailed: String? {
        didSet {
            if detailFailed != nil && startingSessionPreview != nil { startingSessionPreview = nil }
        }
    }
    /** Messages loaded above a windowed detail as the person scrolls up. Memory only; they always join `detail`. */
    var earlier: PhoneEarlierMessages? { history.earlier }
    private func replaceEarlier(_ value: PhoneEarlierMessages?) {
        teamGraphsCache = nil
        history.earlier = value
        history.transcript.update(detail, earlier: value?.messages ?? [])
    }
    /** A clipped message opened whole over the conversation. */
    @Published var fullText: PhoneFullText?
    /** Counts prepends, so the reader keeps the person's place while the content above grows. */
    private(set) var earlierPrepends = 0
    private var earlierRequest = UUID()
    @Published var previewProgress: PhonePreviewProgress?
    var previewJob: UUID?
    @Published var newSessionDraft: PhoneNewSessionDraft?
    @Published var startingSessionPreview: PhoneStartingSessionPreview?
    @Published var sessionId: String? {
        didSet {
            currentSummaryCache = nil
            if resumeAfterListing?.requiresRetainedLease == false { resumeAfterListing = nil }
            if sessionId != nil && newSessionDraft != nil { newSessionDraft = nil }
            if oldValue != sessionId {
                if !questionDrafts.isEmpty { questionDrafts = questionDrafts.filter { $0.value.asyncSession == nil } }
                if let preview = startingSessionPreview, sessionId == nil || (preview.sessionId != nil && preview.sessionId != sessionId) {
                    startingSessionPreview = nil
                }
                if agentProjectReturn?.target.session != sessionId { agentProjectReturn = nil }
                clearBodyReading()
                if let focus = decisionFocus, focus.target.session != sessionId { decisionFocus = nil }
            }
        }
    }
    /** Selects without publishing a session that is selected already, which still ends what waited for a selection. */
    func select(_ id: String) {
        guard sessionId == id else { sessionId = id; return }
        if resumeAfterListing?.requiresRetainedLease == false { resumeAfterListing = nil }
        if newSessionDraft != nil { newSessionDraft = nil }
    }
    @Published var pending: [NativePendingWrite] = []
    @Published var controlPending = NativeJSON.null
    @Published var draft: PairingDraft?
    /** The pairing flow on screen; nil when there is none. */
    @Published var pairing: PhonePairingPhase? {
        didSet {
            // Felt once as a pairing settles: success when the Mac took this device, error when it did not.
            guard pairing != oldValue else { return }
            if case .connected? = pairing { feel(.success) } else if case .failed? = pairing { feel(.error) }
        }
    }
    /** The Mac removed this phone. */
    @Published var removedByMac = false
    var status = "选择一台电脑"
    /** A failure that needs a decision or a step on the Mac, shown as an alert; ordinary ones go to `notices`. */
    @Published var error: String?
    /** Passing notices (`PhoneNotices`): their own object, so showing one does not redraw what observes the model. */
    let notices = PhoneNotices()
    @Published var connected = false {
        didSet {
            if connected {
                if offline { offline = false }
                if retryInitiated { retryInitiated = false }
                if retryingFromOffline { retryingFromOffline = false }
                if hostNotice != nil { hostNotice = nil }
                lastConfirmed = Date()
            } else if oldValue {
                if questionAttention != nil { questionAttention = nil }
                if agentTopicToOpen != nil { agentTopicToOpen = nil }
                withdrawDisconnectedWork()
            }
        }
    }
    @Published private var reconnectPresentation = PhoneReconnectPresentation()
    var restoringTransport: Bool { reconnectPresentation.interruption != nil }
    /** True once an active Relay/transport recovery exceeds `PhoneReconnectPresentation.noticeDelay` so users see calm reconnecting feedback. */
    @Published private(set) var reconnectingNoticeVisible = false
    /** True while a calm reconnecting banner should stay visible across Inbox, Work, Agents and Conversation. */
    var showsReconnectingBanner: Bool {
        restoringTransport && (reconnectingNoticeVisible || retryInitiated) && !offline && hostNotice == nil && selectedHost != nil
            && !returnUpdating
    }
    /** True when an inline reconnecting or offline recovery surface with its own retry button is already visible. */
    var hasVisibleReconnectSurface: Bool {
        guard selectedHost != nil, tab != .settings else { return false }
        return showsReconnectingBanner || offline || retryingFromOffline
    }
    /** True while returning from a <=30 s background hold and rechecking the window over Relay. */
    @Published private(set) var resumingHold = false
    /** True while dialing back after a >30 s intentional background park so UI shows calm reconnecting copy instead of a drop. */
    @Published private(set) var returningFromPark = false
    /** True from entering background hold until the first fresh live foreground snapshot confirms post-wake state. */
    @Published private(set) var awaitingReturnSnapshot = false
    /** True across automatic content-window reopen (Face ID off), spanning verify + refresh/openSession. */
    @Published private(set) var reopeningContent = false
    /** Tracks the active reopen task separately from the visual flag so `prepareForeground` can never wedge reopen. */
    private var reopenContentTask: Task<Void, Never>?
    /** True while `recoverInitialList()` is polling for a complete task list. */
    @Published private(set) var recoveringInitialList = false
    /** True while `openWorkWindow()` is verifying and refreshing private work items. */
    @Published var openingWorkWindow = false
    /** True when the user explicitly tapped 重试 so connecting feedback appears immediately without 800 ms hide. */
    @Published private(set) var retryInitiated = false
    /** True while retrying from an offline state so the floating offline card updates in place instead of collapsing. */
    @Published private(set) var retryingFromOffline = false
    /** Live transport kind of the installed connection (`.direct` vs `.relay`), updated on install and upgrade. */
    @Published private(set) var activePathKind: NativePathCandidate.Kind?
    /** Candidate ID and install timestamp of the active transport, used to cool down paths that flap right after connecting. */
    private var installedCandidateId: String?
    private var installedPathAt: ContinuousClock.Instant?
    private var upgradeStabilizeUntil: ContinuousClock.Instant?
    /** Single-flight coalescer for list-only `refresh(includeSelectedBody: false)` calls on the same transport & window. */
    private var inflightListRefresh: (transport: NativeTransportEpoch, windowEpoch: UUID, task: Task<Bool, Never>)? {
        willSet { inflightListRefresh?.task.cancel() }
    }
    /** Defers non-critical background reads past Relay's initial 3.5 s small-cell cover window without slowing Direct LAN. */
    func relayCoverBackoff(minimum: Duration) -> Duration {
        guard activePathKind == .relay, let installedAt = installedPathAt else { return minimum }
        let remaining = Duration.seconds(4) - installedAt.duration(to: .now)
        return remaining > minimum ? remaining : minimum
    }
    private func remainingUpgradeStabilizationDelay() -> Duration {
        guard let until = upgradeStabilizeUntil else { return .zero }
        let remaining = ContinuousClock.now.duration(to: until)
        return remaining > .zero ? remaining : .zero
    }
    private func shouldForceBookRefresh(for host: RegisteredHost?) -> Bool {
        guard let host else { return false }
        guard let book = host.device.currentAddressBook() else { return true }
        let nowMs = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        return book.expiresAt <= nowMs + 7 * 86_400_000
    }
    /** Relay inner cell padding mode (`adaptive` low-power default vs `strict` constant cover). */
    private static let paddingModeKey = "LatchRelayPaddingMode"
    @Published private(set) var paddingMode: NativePaddingMode = UserDefaults.standard.string(forKey: PhoneModel.paddingModeKey)
        .flatMap(NativePaddingMode.init(rawValue:)) ?? .adaptive
    func setPaddingMode(_ mode: NativePaddingMode) {
        guard paddingMode != mode else { return }
        paddingMode = mode
        if mode == .adaptive {
            UserDefaults.standard.removeObject(forKey: Self.paddingModeKey)
        } else {
            UserDefaults.standard.set(mode.rawValue, forKey: Self.paddingModeKey)
        }
        if let workspace { Task { await workspace.setPaddingMode(mode) } }
        if let watcher { Task { await watcher.setPaddingMode(mode) } }
    }
    /** Per-computer transport preference persisted by host ID (enum rawValue only; no addresses or secrets). */
    @Published private var connectionModeOverrides: [String: NativeConnectionMode] = [:]
    private static func connectionModeKey(_ hostId: String) -> String { "LatchConnectionMode." + hostId }
    /** Per-computer collapsed preference for the fixed 置顶 shelf (boolean UI state only; no session or project IDs). */
    static func pinnedShelfCollapsedKey(_ hostId: String) -> String { "LatchPinnedShelfCollapsed." + hostId }
    /** Per-computer collapsed preference for the 我的 Agent 置顶 dock (boolean UI state only; no agent or room IDs). */
    static func agentPinsCollapsedKey(_ hostId: String) -> String { "LatchAgentPinsCollapsed." + hostId }
    func connectionMode(for hostId: String) -> NativeConnectionMode {
        if let cached = connectionModeOverrides[hostId] { return cached }
        return UserDefaults.standard.string(forKey: Self.connectionModeKey(hostId))
            .flatMap(NativeConnectionMode.init(rawValue:)) ?? .auto
    }
    func effectiveConnectionMode(for host: RegisteredHost) -> NativeConnectionMode {
        let mode = connectionMode(for: host.id)
        guard mode != .auto else { return mode }
        return mode.effective(hasRelay: !NativeRelayOrder.available(host.device.currentAddressBook()).isEmpty)
    }
    func hasConfiguredRelay(for host: RegisteredHost) -> Bool {
        #if LATCH_SCREENS
        if staged, let ways = stagedHostWays { return ways.relayCount > 0 }
        #endif
        guard let book = host.device.currentAddressBook() else { return false }
        let now = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        return NativeRelayOrder.available(book).contains {
            (try? NativeRelayAdmission.current(endpoint: $0, bookExpiresAt: book.expiresAt, nowMs: now)) != nil
        }
    }
    func configuredRelayCount(for host: RegisteredHost) -> Int {
        #if LATCH_SCREENS
        if staged, let ways = stagedHostWays { return ways.relayCount }
        #endif
        guard let book = host.device.currentAddressBook() else { return 0 }
        let now = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        return NativeRelayOrder.available(book).filter {
            (try? NativeRelayAdmission.current(endpoint: $0, bookExpiresAt: book.expiresAt, nowMs: now)) != nil
        }.count
    }
    func hasConfiguredLAN(for host: RegisteredHost) -> Bool {
        #if LATCH_SCREENS
        if staged, let ways = stagedHostWays { return ways.lan }
        #endif
        return !NativeDirectEndpoint.signed(host.device.currentAddressBook()).isEmpty
    }
    func setConnectionMode(_ mode: NativeConnectionMode, for host: RegisteredHost) {
        if manualRelayOverrideHostId == host.id { manualRelayOverrideHostId = nil }
        connectionModeOverrides[host.id] = mode
        if mode == .auto {
            UserDefaults.standard.removeObject(forKey: Self.connectionModeKey(host.id))
        } else {
            UserDefaults.standard.set(mode.rawValue, forKey: Self.connectionModeKey(host.id))
        }
        guard selectedHost?.id == host.id else {
            if storageAvailable, !hold.holding { watchOthers() }
            return
        }
        try? startDiscovery(host)
        if mode != .auto { cancelUpgrade() }
        if connected && transportReady {
            if mode == .auto, activePathKind == .relay {
                tryUpgrade()
            } else if mode != .auto, activePathKind == .direct, hasConfiguredRelay(for: host) {
                Task { @MainActor [weak self] in
                    _ = await self?.reconnectViaRelay(host)
                }
            }
        } else if !transportReady {
            retryConnection()
        }
    }
    /** True while cached detail is shown on screen and fresh detail is actively loading over a live connection. */
    var revalidatingDetail: Bool { detailCached && connected && (openingSessionId == sessionId || waitingForTappedSession) }
    /** True when the given session is actively loading/opening/resuming rather than genuinely locked. */
    func isLoadingSession(_ id: String) -> Bool {
        openingSessionId == id || waitingForTappedSession || (resumeAfterListing?.session == id && waitingForSessionList)
            || verifying || resumingHold || reopeningContent || restoringTransport
    }
    var transportReady: Bool {
        #if LATCH_SCREENS
        if staged { return reconnectPresentation.permitsRequests(connected: connected, transportValid: true) }
        #endif
        return reconnectPresentation.permitsRequests(connected: connected, transportValid: installedTransport?.valid == true)
    }
    #if LATCH_SCREENS
    var stagedHostWays: (lan: Bool, relayCount: Int)?
    func stageEarlier(_ value: PhoneEarlierMessages?) { replaceEarlier(value); earlierPrepends += 1 }
    func stageReconnect() { _ = reconnectPresentation.begin(); reconnectingNoticeVisible = true }
    func stageSessionActionInFlight(_ id: String, kind: PhoneSessionActionKind) { sessionActionsInFlight[id] = kind }
    func stageActivePathKind(_ kind: NativePathCandidate.Kind?) { activePathKind = kind }
    func stagePublishedDetail(_ detail: NativeJSON, session: String) { showPublishedDetail(detail, session: session) }
    #endif
    /** The store has answered, so an empty host list means this phone has none. */
    @Published var storeState: PhoneStoreState = .opening
    /** Reaching the Mac has failed at least once; the list shows what it last knew. */
    @Published var offline = false
    /** Session currently running `openSession` so ConversationView shows loading instead of flashing locked. */
    @Published var openingSessionId: String?
    /** Post-verification book refresh & proximity probe deferred until an active `openSession` finishes reading. */
    private var deferredPostOpenWork = false
    /** Isolated observable clock for `lastConfirmed` so 5–15 s heartbeats never trigger full-app `objectWillChange`. */
    let connectionClock = PhoneConnectionClock()
    /** The last time this phone heard the Mac. */
    var lastConfirmed: Date? {
        get { connectionClock.lastConfirmed }
        set { connectionClock.lastConfirmed = newValue }
    }
    /** The paths of stops and rejections this phone has sent and the Host has not answered yet. */
    @Published var controlsInFlight: Set<String> = []
    /** Set when the Host's receipt for a decision arrives, or when an action a person took fails. */
    @Published private(set) var actionFeedback: PhoneActionFeedback?
    /** Writes refused or failed; a tap compares the count before and after. A result still unknown is not a failure. */
    private(set) var writeFailures = 0
    /** Writes the Host answered with a receipt. `submit` returns true for a result still unknown too, so a decision's haptic waits on this. */
    private(set) var writeReceipts = 0
    func noteWriteReceipt() { writeReceipts += 1 }
    func feel(_ kind: PhoneActionFeedback.Kind) { actionFeedback = PhoneActionFeedback(kind: kind) }
    func noteWriteFailure(_ failure: Error? = nil) {
        if failure is CancellationError { return }
        if let known = failure as? NativeFailure, known == .resultUnknown || known == .expired { return }
        writeFailures += 1
    }
    /** The core keeps one unconfirmed control at a time, so they go out in the order they were asked for. */
    var controlTail: Task<Void, Never>?
    /** The root place on screen; Code when the one chosen is not offered. */
    @Published var tab = PhoneTab.code {
        didSet {
            if oldValue != tab {
                if oldValue == .code { agentProjectReturn = nil; agentProjectSelection = nil }
                if oldValue == .agents { agentDraftDestination = nil }
                withdrawCachedSelection()
                // Pre-arm loading synchronously on switch to 我的 Agent (Face ID off) so Frame 1 never flashes Locked.
                if tab == .agents, connected, (!hasContentWindow || !privateSnapshot.confirmed), !PhoneFaceID.isOn,
                   snapshot["catalog"]["features"]["customAgents"].bool, openingAgentsFor != generation {
                    openingAgentsFor = generation
                    Task { await openAgents(prearmed: true) }
                }
            }
        }
    }
    /** 我的 Agent's pushed pages, by Agent; 聊天室 by room ID; 应用's, by page. */
    @Published var agentPath: [String] = []
    @Published var selectedRoomId: String?
    @Published var roomHandoffTick: UInt64 = 0
    @Published var agentInitialMode: (token: UUID, owner: String, mode: AgentViewMode, profilePart: AgentProfileSheet.Part?)?
    @Published var agentDraftDestination: AgentDraftDestination?
    var codeSideQuestionDrafts: [String: CodeSideQuestionForm] = [:]
    /** Preserves explicit @ file mention choices per composer across session/view switches within the same content window. */
    var heldMentions: [String: (context: MentionContext, picks: [PhoneFileMatches.Hit])] = [:]
    func clearHeldMentions(for key: String) { heldMentions.removeValue(forKey: key) }
    /** Host-uploaded ready attachment refs (no local bytes/thumbnails) kept only across a valid 30s background hold. */
    private var heldReadyAttachments: (lease: BodyLease, trays: [String: PhoneAttachTray])?
    @Published var agentProjectSelection: AgentProjectSelection?
    @Published var agentProjectReturn: AgentProjectReturn?
    @Published var agentProjectMarks: PhoneProjectMarks?
    /** Covers both verification and the subsequent private list read for this computer. */
    @Published var openingAgentsFor: UUID?
    /** The computer whose last 查看 of 我的 Agent failed, so the list says so until a read of it succeeds. */
    @Published var agentsReadFailed: UUID?
    @Published var teamListRead: NativeTransportEpoch?
    @Published var teamListRetry: NativeTransportEpoch?
    var teamListOpening: (transport: NativeTransportEpoch, task: Task<Void, Error>)?
    /** Memory proposals by owner, read inside a content window and dropped with it. */
    @Published var proposals = PhoneProposalStore()
    /** Result cards waiting for an owner's next topic, read inside a content window and dropped with it. */
    @Published var agentResults = PhoneResultStore()
    @Published var appPath: [String] = []
    @Published var workItemsShown = false
    @Published var workItemId: String?
    /** Standalone session opened directly from the Kanban board (kept inside the board stack for instant return). */
    @Published var boardSessionId: String?
    @Published var workPath: [PhoneWorkDestination] = [] {
        didSet { if oldValue != workPath { workPathGeneration = UUID() } }
    }
    var workSelection = UUID()
    var workConnection = UUID()
    var workPathGeneration = UUID()
    /** Window-scoped in-memory cache for WorkItem detail + posts, cleared immediately on window expiry / lock / disconnect. */
    var workItemReadCache: [String: CachedWorkItemReadout] = [:]
    var workItemReadOrder: [String] = []
    var workItemPrefetchTask: Task<Void, Never>?
    var inflightWorkItemLoads: [String: (stamp: PhoneWorkReadStamp, task: Task<(PhoneWorkItemDetail, PhoneWorkPostPage), Error>)] = [:]
    @Published var workBoardFilter = PhoneBoardFilter()
    @Published var workBoardFocusedGroup: PhoneWorkGroup? = nil
    var workBoardFocusInitialized = false
    /** The clipboard's change count when a pairing code was pasted, so a successful pairing clears it only if it still holds that code. */
    var pastedPairing: Int?
    #if LATCH_SCREENS
    /** A screenshot scene: canned Host data, no network, no keys. Only the LatchScreens target compiles this. */
    @Published var staged = false
    /** A scene's team members' sessions, read when a result row opens. */
    var stagedMemberSessions: [String: [NativeJSON]] = [:]
    #endif
    /** A lost native session blocks input until an explicit history rebuild or same-account recovery. In memory only. */
    @Published var lostSessions: Set<String> = []
    /** Previews to let go of on the Host, kept for the next window when none is open. In memory only. */
    var historyCloser = PhoneHistoryCloser()
    /** A session brought in from a sheet or cover, opened once they are gone: opening it under them leaves it loading. */
    var openAfterDismiss: String?
    /** Sessions whose next message starts a new context, chosen on this phone and not yet sent. In memory only. */
    @Published var clearing: Set<String> = []
    /** Subagents this phone asked to stop that the Host has not shown stopping yet, by row ID. */
    @Published var subagentStops = PhoneSubagentStops()
    @Published var forcedStop = PhoneForcedStop()
    var sessionWarmth = PhoneSessionWarmth()
    /** The fork being drafted from a turn, the rename and the delete being asked about. */
    @Published var forkDraft: PhoneForkDraft?
    /** The session whose models were asked for away from its input, which opens them. */
    @Published var choosingModel: String?
    @Published var renaming: NativeJSON? { didSet { if renaming?["id"] != oldValue?["id"] { renameDraft = renaming?["title"].string ?? "" } } }
    /** The rename field's text, starting from the session's title. */
    @Published var renameDraft = ""
    @Published var deleting: NativeJSON?
    @Published var releasingWorktreeTask: NativeJSON?
    /** Per-session mutating actions (delete, archive, pin, rename) currently in flight so rows show progress and block duplicate taps. */
    @Published var sessionActionsInFlight: [String: PhoneSessionActionKind] = [:]
    /** Session config option currently saving over the connection (model, thinking, permission) so its chip shows subtle progress. */
    @Published var configInFlight: String?
    func isSessionActionInFlight(_ id: String) -> Bool { sessionActionsInFlight[id] != nil }
    /** 内容中包含: hits beside the open window only, gone with it. */
    @Published var contentSearch = PhoneContentSearch()
    /** The list shows 已归档 in place of the shelves. */
    @Published var showArchived = false
    /** The review page over the list, and 提交 over it. */
    @Published var reviewTarget: PhoneReviewTarget?
    /** 「复核 N 处改动」 by session, worked out from the turn records read for the list. */
    @Published var reviewShortcuts: [String: String] = [:]
    /** Turn records by session and `updatedAt`; nil where they could not be read. */
    var turnRecords: [String: [NativeJSON]?] = [:]
    var turnReads: Set<String> = []
    var turnBatchQueue: [(id: String, key: String)] = []
    var turnBatchTask: Task<Void, Never>?
    /** What this device looked at on this computer; from the vault. */
    var seenState: PhoneSeen?
    /** The Host said it will not answer for a while: the list says why and reconnects by its `retryAfter`. */
    @Published var hostNotice: PhoneHostNotice?
    /** The open session's handoffs as this device may see them, and the signature they were read for. */
    @Published var sessionHandoffs: (sessionId: String, list: [NativeJSON])?
    var handoffSignature = ""
    /** The handoff being drafted from a turn. */
    @Published var handoffDraft: PhoneHandoffDraft?
    /** Each composer's attachments, by session or the new-session sheet; their bytes live only in memory and go with the window. */
    @Published var attachTrays: [String: PhoneAttachTray] = [:]
    /** What each composer may attach, as the Host last said for its selection. */
    @Published var attachStates: [String: PhoneAttachState] = [:]
    /** Cross-session capability cache keyed by selection + harness revision so opening another session never needs a double-tap. */
    var attachCapsCache: [String: PhoneAttachCaps] = [:]
    /** Count of freshly picked items currently preparing off-main-actor per composer key (shown as instant preparing tiles). */
    @Published var attachPreparing: [String: Int] = [:]
    var attachPrepJobs: [String: [UUID: Task<Void, Never>]] = [:]
    var uploadJobs: [UUID: Task<Void, Never>] = [:]
    var uploadTail: Task<Void, Never>?
    /** Places whose message with attachments is being sent now; their attachments are locked. */
    @Published var attachSending: [String: UUID] = [:]
    /** A start's text the Host proved was not delivered (its attachments were released), by the place that takes it back. */
    @Published var returnedText: [String: String] = [:]
    /**
     * Unsent text the composer took off the screen with a closed window, back when the next window opens. Leaving the App
     * seals it into this computer's vault (`archiveDrafts`); only a later live window of that computer reads it back.
     */
    let heldDrafts = PhoneConversationDrafts()
    @Published var requestedProject: PhoneProjectRoute?
    @Published var projectPins: PhoneProject.Pins?
    @Published var projectPinWrite: UUID?
    var pendingProjectDrafts: [String: (window: UUID, milestone: UInt64, text: String, direct: Bool)] = [:]
    private struct DraftArchiveState { let opening: UUID; var restored: Bool; var stored: Bool }
    /** The vault copy of the drafts: whether this opening took it back yet, and whether it wrote one since. */
    private var draftArchive: DraftArchiveState?
    /** Writes and reads of that copy, one after another, so a removal never overtakes a save. */
    private var draftArchiveTail: Task<Void, Never>?
    /** Uploads that leaving the App cut short, by place; said beside that place's composer once content opens again. */
    private var interruptedUploads: [String: Int] = [:]
    /** The App is coming back after a lock: the list's outline shows while the store opens, not a blank screen. */
    @Published private(set) var reopening = false
    /** Text put into a session's draft from the commit page or a returned result, not yet in its composer. In memory only. */
    @Published var draftInserts: [String: String] = [:]
    /** Where a pending file save's text was meant to go, for 核对并放下. In memory only. */
    var editPaths: [String: (reference: String, root: String?)] = [:]
    /** Other computers' list readings by saved computer, each from that computer's own read-only connection (`NativeListWatcher`), and their guards. */
    @Published var computerDesk = PhoneComputerDesk()
    var watcher: NativeListWatcher?
    var watchTail: Task<Void, Never>?
    var watchDiscoveries: [String: NativeDiscovery] = [:]
    /** An item of 其他电脑 being opened: a later tap or switch replaces it, and a late connection opens nothing. */
    var otherOpening: UUID?
    /** A notification tapped before the store was open again: opened once it is. */
    var pendingOther: (computer: String, session: String)?
    private var shelfCache: (query: String, archived: Bool, window: Bool, list: ShelfList)?
    struct ShelfList {
        let shelves: [PhoneShelf]
        let otherProjects: [PhoneProject]
    }
    private var projectDirectoryCache: PhoneProject.Directory?
    var projectDirectory: PhoneProject.Directory {
        if let hit = projectDirectoryCache { return hit }
        let index = PhoneProject.Directory(snapshot)
        projectDirectoryCache = index
        return index
    }
    private var hostClock = NativeHostClock()
    var hostClockOffset: TimeInterval { hostClock.offset }
    /** Where to come back to after the App returns from the background: within this process only. */
    private var resumeSession: String?
    /** Preserves Agent / Room navigation across `lock()` -> `connect()` on the same computer. */
    private var resumeAgentPath: [String] = []
    private var resumeRoomId: String?
    /** Host explicitly switched to Relay via "改用中继连接"; suppresses auto-LAN upgrade until mode/network/host changes. */
    private var manualRelayOverrideHostId: String?
    /** Settled notifications acknowledged while Face ID window was closed; flushed as soon as a content window opens. */
    var pendingAttendTargets: [(sessionId: String, settle: String)] = []
    /** The quiet 「更新中」 of a return, raised only when nothing confirmed within `PhoneReturnPresentation.updatingDelay`. */
    @Published private(set) var returnUpdating = false
    /** In the background the kept window still counts nothing private toward alerts or the badge, as before it was kept. */
    var notifiesPrivate: Bool { hasContentWindow && privateSnapshot.confirmed && !hold.holding }
    /** When the App left the foreground with content kept, on the clock that counts sleep. */
    private var backgroundedAt: ContinuousClock.Instant?
    private var returnPresentation: Task<Void, Never>?
    /** What the open conversation showed when the App left the foreground, and the first message that came after it. */
    var awayMark: PhoneAwayMark?
    @Published var awayFirstNew: (session: String, message: String)?
    private var pendingLoadedLease: BodyLease?
    var usageWarmupLease: BodyLease?
    /** A session was open when the App locked and reopens by itself: its outline stands in while the store opens. */
    var resumingSessionAfterLock: Bool { resumeSession != nil }
    var resumeAfterListing: PhoneResumingSession?
    func visibleSessionIntent(requiresRetainedLease: Bool = true) -> PhoneResumingSession? {
        guard let sessionId, storageAvailable, !hold.holding, !requiresRetainedLease || (hasContentWindow && connected),
              (tab == .code && !workItemsShown) || (tab == .agents && !agentPath.isEmpty) else { return nil }
        return PhoneResumingSession(session: sessionId, host: generation, selection: contentGeneration,
            content: privateSnapshot.epoch, tab: tab, agentPath: agentPath, requiresRetainedLease: requiresRetainedLease)
    }
    private var lastHostId: String?
    private var defaultHost: RegisteredHost? {
        let available = hosts.filter { !forgettingComputers.contains($0.id) }
        return available.first { $0.id == lastHostId } ?? available.first
    }
    /** When a window that ran out last opened again by itself; a clock far off the Mac's cannot make it spin. */
    private var lastReopen: ContinuousClock.Instant?
    /** Drawn on every update of anything, so it is worked out once per list and search. */
    func shelfList(query: String, archived: Bool = false) -> ShelfList {
        let window = connected && hasContentWindow && privateSnapshot.confirmed
        if let shelfCache, shelfCache.query == query, shelfCache.archived == archived, shelfCache.window == window { return shelfCache.list }
        let shelves = PhoneSessions.shelves(in: snapshot, teamsVisible: window, archived: archived, query: query)
        let rest = archived ? [] : projectDirectory.remaining(shelves: shelves, query: query)
        let list = ShelfList(shelves: shelves, otherProjects: rest)
        shelfCache = (query, archived, window, list)
        return list
    }
    func hostNow() -> Date { Date().addingTimeInterval(hostClockOffset) }
    func hostNow(at date: Date) -> Date { date.addingTimeInterval(hostClockOffset) }
    /** A prompt or queue action still awaiting its first reply. Only the window-scoped pending store holds its body. */
    @Published var submittingRequestId: String?
    var writesAwaitingConfirmation: [NativePendingWrite] {
        pending.filter { $0.requestId != submittingRequestId }
    }
    @Published var busy = false
    @Published var verifying = false
    @Published var verifiedUntil: Date? {
        didSet {
            if verifiedUntil == nil {
                bodyLease = nil
                if startingSessionPreview != nil { startingSessionPreview = nil }
            }
            else if oldValue == nil { flushHistoryCloses() }
        }
    }
    @Published var privateSnapshot = PhonePrivateSnapshot()
    @Published var createdHelper: CreatedHelper?
    private(set) var bodyLease: BodyLease?
    var currentFileAccess: NativeFileAccess? {
        guard transportReady, let bodyLease, bodyLease.valid, let installedTransport, installedTransport.valid else { return nil }
        return NativeFileAccess(lease: bodyLease, transport: installedTransport)
    }
    var hasContentWindow: Bool {
        #if LATCH_SCREENS
        if staged { return verifiedUntil.map { $0 > Date() } ?? false }
        #endif
        return bodyLease?.valid == true
    }
    @Published var contentGeneration = UUID() {
        didSet {
            guard oldValue != contentGeneration else { return }
            clearBodyReading()
            // The old open's defer must not finish a replacement read, even if it is for the same session.
            if openingSessionId != nil {
                openingSessionId = nil
                if deferredPostOpenWork {
                    Task { @MainActor [weak self] in self?.flushPostOpenBackgroundWork() }
                }
            }
        }
    }
    private var bodyRead: PhoneBodyRead? {
        get { history.reader }
        set { history.reader = newValue }
    }
    private var bodyOpening: (id: UUID, host: UUID, selection: UUID, content: UUID, session: String, lease: BodyLease, workspace: NativeWorkspace, task: Task<NativeBodyReading, Error>)?
    var canRun: Bool { connected && snapshot["device"]["status"].string == "active" && hasScope("run") }
    var canApproveStandard: Bool { connected && snapshot["device"]["status"].string == "active" && hasScope("approve:standard") }
    var canApproveElevated: Bool { connected && snapshot["device"]["status"].string == "active" && hasScope("approve:elevated") }
    func hasScope(_ scope: String) -> Bool { snapshot["device"]["scopes"].array.contains(.string(scope)) }
    private(set) var store: PhoneStore?
    private(set) var workspace: NativeWorkspace?
    private let storageOpening = NativeStorageOpening()
    private var retiringHostClosings: [String: (id: UUID, task: Task<Void, Never>)] = [:]
    private var protectedDataLocked = false
    private var offlineCacheBlocked: Set<String> = []
    @Published private(set) var installedTransport: NativeTransportEpoch?
    /** Connection phases of the last rounds, in memory: phase, path kind and milliseconds only. */
    let timeline = NativeConnectionTimeline()
    private(set) lazy var paths = NativePathOwner(timeline: timeline)
    private var initialDial: PhoneInitialDial?
    private let discovery = NativeDiscovery()
    private var networkFilter = NativeNetworkChangeFilter()
    private var winners = NativeWinningPaths()
    private var upgradeTask: (id: UUID, task: Task<Void, Never>, waitingForCooldown: Bool)?
    /** A short background that keeps the connection; see `enterBackground`. */
    private let hold = NativeBackgroundHold()
    var isHolding: Bool { hold.holding }
    private var holdTask = UIBackgroundTaskIdentifier.invalid
    /** Drafts still being written after leaving without a hold; each ends once, by its write or by iOS. */
    private var draftWriteTasks: [UUID: UIBackgroundTaskIdentifier] = [:]
    private var transportWatch: Task<Void, Never>?
    private(set) var generation = UUID() {
        didSet {
            if resumingHold { resumingHold = false }
            projectPins = nil; projectPinWrite = nil
            submittingRequestId = nil
            initialDial = nil
        }
    }
    private(set) var networkGeneration = UUID()
    private var directHints: [String: NativeDirectHints] = [:]
    var eventTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var streamGeneration = UUID()
    private var streamSessionId: String?
    private var streamTransport: NativeTransportEpoch?
    private var streamHasLease = false
    private var eventRetryAttempt = 0
    var previewing = false
    private var refreshId: UUID?
    private var pendingEvent: (NativeEvent, NativeWorkspaceEvents, String?, NativeJSON)?
    /** Running sessions send an event for every phase; each refresh republishes the whole list, so they start this far apart. */
    private static let eventRefreshFloor: Duration = .milliseconds(500)
    private var lastEventRefreshAt: ContinuousClock.Instant?
    private var eventRefreshDelay: Task<Void, Error>?
    private var expiryTask: Task<Void, Never>?
    private let listPublication = NativeListPublication()
    private var initialListTask: Task<Void, Never>?
    private var reconnectTask: (id: UUID, task: Task<Void, Never>)?
    private var reconnectDelay: Task<Void, Error>?
    private let reconnectRoute = PhoneRouteWait()
    private var reconnectBookChanged = false
    private var offlineTask: Task<Void, Never>?
    var pairingTask: Task<Void, Never>?
    var pairingCleanup: Task<Void, Never>?
    var pairingConnection: NativeHTTPConnection?
    private var monitor: NWPathMonitor?
    private var monitorGeneration = UUID()
    private(set) var currentNetworkPath: NWPath?
    private var lastNetworkSignature: NativeNetworkSignature?
    private var networkBaselineWaiters: [CheckedContinuation<Void, Never>] = []
    private var renewalTask: Task<Void, Never>?
    private var lastManualRetryAt: ContinuousClock.Instant?
    private var preopenedHostVault: (hostId: String, vault: EncryptedVault, hydratedSnapshot: Bool)?
    /** The computer just paired, until its first live list says whether it has lock-screen push. */
    var pushMentionAfterPairing: String?
    /**
     * Why the selected computer is offline as far as this phone can tell (`PhoneComputers.offlineReason`). Nearby counts
     * as unknown while nothing browses, so the row never says it looked when it did not.
     */
    func offlineReason(hasRelay: Bool) -> String? {
        let path = currentNetworkPath
        let local = path.map { $0.usesInterfaceType(.wifi) || $0.usesInterfaceType(.wiredEthernet) } ?? false
        return PhoneComputers.offlineReason(networkDown: path.map { $0.status != .satisfied } ?? false, onLocalNetwork: local,
                                            seenNearby: !discovery.browsing || discovery.hasResults, hasRelay: hasRelay, device: thisDevice)
    }
    private var proximityTask: Task<Void, Never>?
    private var bookRefresher: NativeBookRefresher?

    var storageAvailable: Bool {
        !protectedDataLocked && UIApplication.shared.isProtectedDataAvailable && UIApplication.shared.applicationState != .background
    }
    func protectedDataChanged(available: Bool) {
        protectedDataLocked = !available
        if available { Task { await open() } }
        else { lock() }
    }
    func open() async {
        if hold.holding {
            if UIApplication.shared.applicationState != .background { await returnFromHold() }
            return
        }
        guard store == nil, storageAvailable else { return }
        timeline.begin()
        let current = generation
        await storageOpening.open(when: { self.canOpenStore(current) }) {
            await self.prepareStore(current)
        }
    }
    private func canOpenStore(_ current: UUID) -> Bool {
        generation == current && store == nil && storageAvailable && !Task.isCancelled
    }
    private func prepareStore(_ current: UUID) async {
        await pairingCleanup?.value
        guard canOpenStore(current) else { return }
        storeState = .opening
        // Off the main actor, beside the store. Every way out of here waits for both: one still running after `.ready`, or
        // into the next opening, could delete an attachment staged since.
        async let previews: Void = PreviewFiles.purgeAbandoned()
        // Copies a document picker left when its callback never came.
        async let inbox = PhoneAttachLoader.purgeInbox(temporary: FileManager.default.temporaryDirectory)
        var provisional: PhoneStore?
        do {
            let opened = try await PhoneStore.open()
            provisional = opened
            _ = await (previews, inbox)
            guard canOpenStore(current) else { await opened.lock(); return }
            let saved = await opened.list(), pending = try await opened.draft()
            guard canOpenStore(current) else { await opened.lock(); return }
            let notificationHost = pending == nil ? PhonePush.shared.targetHost(in: saved) : nil
            let preferredHost = notificationHost ?? RegisteredHost.preferred(in: saved, lastID: lastHostId)
            lastHostId = preferredHost?.id
            observeNetwork()
            if pending == nil, let host = preferredHost { try? startDiscovery(host) }
            // Pre-open the default host vault and hydrate its validated cached list BEFORE exposing `.ready` so Frame 0
            // renders the real tabs, segmented bar, toolbar and cached rows with zero placeholder or chrome jump.
            var preopened: (hostId: String, vault: EncryptedVault, cached: NativeJSON?)?
            if pending == nil && pendingOther == nil, let host = preferredHost {
                if let vault = try? await opened.hostVault(host) {
                    let cached: NativeJSON? = offlineCacheBlocked.contains(host.id)
                        ? nil
                        : (try? await NativeWorkspace.readCachedSnapshot(from: vault, deviceId: host.device.deviceId))
                    guard canOpenStore(current) else { await vault.lock(); await opened.lock(); return }
                    preopened = (host.id, vault, cached)
                } else {
                    guard canOpenStore(current) else { await opened.lock(); return }
                }
            }
            store = opened; hosts = saved; draft = pending
            if let preopened, let host = preferredHost {
                selectedHost = host
                preopenedHostVault = (preopened.hostId, preopened.vault, preopened.cached != nil)
                if let cached = preopened.cached { displaySnapshot(cached, live: false) }
            } else if pending == nil && pendingOther == nil, let host = preferredHost {
                selectedHost = host
            }
            storeState = .ready; reopening = false
            timeline.record(.storeReady)
            if pending != nil { resumePairing() }
            else {
                Task {
                    guard generation == current, store === opened, storageAvailable else { return }
                    let other = pendingOther; pendingOther = nil
                    if let other, hosts.contains(where: { $0.id == other.computer }) {
                        await openOther(computer: other.computer, session: other.session)
                    } else if let target = PhonePush.shared.targetHost(in: hosts) {
                        await connect(target)
                    } else { await connectLast() }
                }
            }
        } catch {
            await provisional?.lock()
            _ = await (previews, inbox)
            if canOpenStore(current) { storeState = .unavailable(NativeStoreFailure(error)); reopening = false }
        }
    }
    /** The Mac this phone last used, or the first saved one. */
    func connectLast() async {
        if let host = defaultHost { await connect(host) }
    }
    /**
     * Going to the background draws the privacy cover only (`PhoneReturnRetention`). With the Mac connected and the data
     * unlocked, the body, earlier pages, caches and the in-memory window token stay; the connection stays for at most 30 s,
     * passively: no dial or poll. Then only the connection goes. Lock, revocation, a computer switch or sign-out tear
     * everything down; the window's own timer withdraws the body when it runs out, connection or not.
     */
    func enterBackground() {
        notices.clear()
        // The default path may look identical after moving to another Wi-Fi while the process was suspended.
        networkGeneration = UUID(); directHints.removeAll()
        let wasTransportReady = transportReady
        guard workspace != nil, store != nil, pairing == nil, draft == nil, !protectedDataLocked,
              UIApplication.shared.isProtectedDataAvailable,
              wasTransportReady || !PhoneFaceID.isOn else { lock(); finishDraftWrite(); return }
        if let bodyLease, PhoneReturnRetention.onBackground(protectedData: true, windowValid: bodyLease.valid) == .withdraw {
            closeBodyWindow(bodyLease, current: generation)
        }
        backgroundedAt = .now
        awaitingReturnSnapshot = true
        hold.enter(prepare: { prepareForHold() }, finish: { [weak self] in
            guard let self, self.holdTask != .invalid else { return }
            UIApplication.shared.endBackgroundTask(self.holdTask); self.holdTask = .invalid
        }, park: { [weak self] in self?.parkConnection() })
        guard wasTransportReady else {
            // Already reconnecting or offline with Face ID off: park cleanly without losing vault, draft, or navigation.
            hold.expired()
            finishDraftWrite()
            return
        }
        holdTask = UIApplication.shared.beginBackgroundTask(withName: "latch-hold") { [weak self] in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.hold.expired() }
            } else {
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.hold.expired() } }
            }
        }
        if holdTask == .invalid { hold.expired() }
    }
    /**
     * Leaving without a connection to hold: iOS may suspend the process, and later end it, before the drafts just archived
     * reach the vault. Covers that local write only; the connection, the window and the lock's teardown never wait for it.
     */
    private func finishDraftWrite() {
        guard let saving = draftArchiveTail else { return }
        let id = UUID()
        let task = UIApplication.shared.beginBackgroundTask(withName: "latch-drafts") { [weak self] in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.endDraftWrite(id) }
            } else {
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.endDraftWrite(id) } }
            }
        }
        guard task != .invalid else { return }
        draftWriteTasks[id] = task
        Task { await saving.value; endDraftWrite(id) }
    }
    private func endDraftWrite(_ id: UUID) {
        guard let task = draftWriteTasks.removeValue(forKey: id) else { return }
        UIApplication.shared.endBackgroundTask(task)
    }
    private func prepareForHold() {
        if resumingHold { resumingHold = false }
        settleReturnPresentation()
        // The process may not come back from the background: unsent text goes to the vault while the window is open.
        archiveDrafts(to: workspace)
        rememberInterruptedUploads()
        withdrawCachedSelection()
        questionAttention = nil; agentTopicToOpen = nil
        awayMark = sessionId.flatMap { PhoneAwayMark(session: $0, detail: detail) }
        // Staged picks are files on disk: keep only already-Host-uploaded ready refs (no thumbnails) bound to this lease.
        if let lease = bodyLease, lease.valid {
            var kept: [String: PhoneAttachTray] = [:]
            for (key, tray) in attachTrays {
                let ready = tray.readyOnly()
                if !ready.isEmpty { kept[key] = ready }
            }
            heldReadyAttachments = kept.isEmpty ? nil : (lease, kept)
        } else {
            heldReadyAttachments = nil
        }
        eventTask?.cancel(); eventTask = nil; streamTransport = nil; streamHasLease = false; bodyRead?.cancelPending()
        inflightListRefresh = nil
        refreshTask?.cancel(); renewalTask?.cancel(); renewalTask = nil; initialListTask?.cancel(); cancelReconnect()
        // The process may not come back from the background: flush dirty session bodies and stream cursors now.
        if let workspace {
            Task { [weak self] in
                if let self, self.hold.holding, self.workspace === workspace { await workspace.setPaddingStandby(true) }
                await workspace.flushDirtyBodies()
                await workspace.flushCursors()
            }
        }
        proximityTask?.cancel(); proximityTask = nil; cancelUpgrade()
        streamGeneration = UUID(); stopWatching(forget: false)
        // Decrypted previews and staged attachments are files on disk: they never outlast the foreground.
        cancelPreview(); PreviewFiles.clear(); clearAttachments()
        // Only watch list events during the 30s background hold when APNs is not confirmed for this computer
        // or a local companion Live Activity is active; otherwise keep the socket strictly quiet (0 frames).
        let needsHoldWatch = (selectedHost.map { !PhonePush.shared.confirmed($0) } ?? true)
            || QuestionLiveActivity.shared.hasActiveCompanionActivity
        if needsHoldWatch, let workspace, let transport = installedTransport, transport.valid {
            startHoldStatusEvents(workspace: workspace, transport: transport, current: generation)
        }
    }
    /**
     * Thirty seconds in the background, or the held connection died: only the connection goes, never the window. With
     * Face ID on, the window and the body go with it (`PhoneReturnRetention.locksAfterAway`).
     */
    private func parkConnection() {
        eventTask?.cancel(); eventTask = nil; streamGeneration = UUID(); streamSessionId = nil; streamTransport = nil; streamHasLease = false
        inflightListRefresh = nil
        transportWatch?.cancel(); transportWatch = nil
        guard !protectedDataLocked, UIApplication.shared.isProtectedDataAvailable, !PhoneFaceID.isOn else { lock(); return }
        if let workspace { Task { await workspace.dropConnection() } }
    }
    private func startHoldStatusEvents(workspace: NativeWorkspace, transport: NativeTransportEpoch, current: UUID) {
        let streamId = streamGeneration
        eventTask = Task { [weak self] in
            guard let self else { return }
            do {
                if let streamLease = await workspace.lease(), streamLease.valid {
                    let stream = try await workspace.events(sessionId: nil, expectedLease: streamLease)
                    defer { Task { await stream.cancel() } }
                    for try await event in stream.events {
                        guard !Task.isCancelled, self.generation == current, self.streamGeneration == streamId,
                              self.hold.holding, self.installedTransport === transport, transport.valid else { return }
                        guard try await workspace.accepts(event, from: stream, sessionId: nil) else { continue }
                        if event.type == "heartbeat" || event.type == "resumed" { continue }
                        let checkpoint = try await workspace.listCheckpoint()
                        guard !Task.isCancelled, self.generation == current, self.streamGeneration == streamId,
                              self.hold.holding, self.installedTransport === transport, transport.valid else { return }
                        // Evaluate alerts/Live Activity from a stripped local projection without wiping `privateSnapshot.confirmed`.
                        if let applied = self.handleBackgroundCheckpoint(checkpoint) {
                            try? await workspace.acknowledge(event, from: stream, sessionId: nil, appliedRevision: applied)
                        }
                    }
                } else {
                    // No body window was open (e.g. Face ID on and left from session list): fall back to at most two
                    // lightweight metadata checkpoints during the 30s hold (0 private content, 0 dummy padding).
                    for _ in 0..<2 {
                        try await Task.sleep(for: .seconds(10))
                        guard !Task.isCancelled, self.generation == current, self.streamGeneration == streamId,
                              self.hold.holding, self.installedTransport === transport, transport.valid else { return }
                        let checkpoint = try await workspace.listCheckpoint()
                        guard !Task.isCancelled, self.generation == current, self.streamGeneration == streamId,
                              self.hold.holding, self.installedTransport === transport, transport.valid else { return }
                        _ = self.handleBackgroundCheckpoint(checkpoint)
                    }
                }
            } catch {
                // Background hold is best-effort; if the socket drops, the hold parks the connection.
            }
        }
    }
    /**
     * Processes a background-hold checkpoint for local grace alerts, icon badge and Live Activity without mutating the
     * retained foreground `snapshot` or clearing `privateSnapshot.confirmed`. Still withdraws immediately if scopes or
     * instanceId changed on the Host.
     */
    private func handleBackgroundCheckpoint(_ checkpoint: NativeListCheckpoint) -> UInt64? {
        guard hold.holding, checkpoint.transport === installedTransport, checkpoint.transport.valid else { return nil }
        let value = checkpoint.value
        let keys = ["status", "scopes", "dataScope"]
        let changedScope = snapshot != .null && keys.contains(where: { snapshot["device"][$0] != value["device"][$0] })
        let changedInstance = snapshot["instanceId"].string.map { $0 != value["instanceId"].string } ?? false
        if changedScope || changedInstance {
            clearPrivateContent()
            heldDrafts.clear()
            return nil
        }
        let publicSnapshot = PhoneAgents.withoutPrivate(value)
        PhoneNotificationCoordinator.shared.handleBackgroundSnapshot(
            host: selectedHost,
            snapshot: publicSnapshot,
            otherComputerUrgentCount: otherComputerGroups.reduce(0) { $0 + $1.items.count }
        )
        if let hostId = selectedHost?.id {
            QuestionLiveActivity.shared.reconcileBackground(
                computer: hostId,
                snapshot: publicSnapshot,
                hostClockOffset: hostClockOffset,
                onSettled: { [weak self] computer, session in
                    self?.noteSettledSession(computer: computer, session: session)
                }
            )
        }
        return value["revision"].integer
    }
    /**
     * Before the privacy cover lifts, in the same main-thread turn: a device that is locked shows nothing, and a window
     * that ran out while the process was suspended takes its body down before the first frame draws.
     */
    func prepareForeground() {
        guard hold.holding else { return }
        guard !protectedDataLocked, UIApplication.shared.isProtectedDataAvailable else { lock(); return }
        // A suspended process runs no timer: the time away is read from the clock, which counts sleep.
        if let since = backgroundedAt, PhoneReturnRetention.locksAfterAway(faceID: PhoneFaceID.isOn, away: since.duration(to: .now)) {
            lock(); return
        }
        if let bodyLease,
           PhoneReturnRetention.onReturn(protectedData: true, windowValid: bodyLease.valid) == .withdraw {
            if PhoneReturnRetention.reopensAfterExpiry(faceID: PhoneFaceID.isOn, foreground: true),
               (sessionId != nil || tab == .agents || workItemsShown) {
                reopeningContent = true
            }
            closeBodyWindow(bodyLease, current: generation)
        }
    }
    /**
     * Back in the foreground: what was on screen still is. The Host rechecks the window on the kept connection, which
     * never extends it; unanswered after `probeDuration(for: activePathKind)`, a replacement dials beside it. Without a
     * kept connection one dials at once and its qualify resumes the still-valid window. A refused recheck withdraws at once.
     */
    private func returnFromHold() async {
        prepareForeground()
        let resumed = hold.resume()
        guard resumed != .none else { return }
        awaitingReturnSnapshot = true
        eventTask?.cancel(); eventTask = nil; streamGeneration = UUID()
        timeline.begin()
        noteReturnVisible()
        guard let workspace, let host = selectedHost, storageAvailable else { lock(); await open(); return }
        let current = generation
        // If the user tapped a notification for another computer while backgrounded, skip probing/reconnecting the old
        // computer and switch straight to the notification's target computer.
        if let pushTarget = PhonePush.shared.targetHost(in: hosts), pushTarget.id != host.id {
            reopenContentTask?.cancel(); reopenContentTask = nil; reopeningContent = false
            returningFromPark = false; awaitingReturnSnapshot = false
            settleReturnPresentation()
            await connect(pushTarget, resumePreviousSession: false)
            return
        }
        let heldSince = backgroundedAt
        func currentReturn() -> Bool {
            generation == current && backgroundedAt == heldSince && storageAvailable && !hold.holding && !Task.isCancelled
        }
        await workspace.setPaddingStandby(false)
        guard currentReturn() else { return }
        returningFromPark = (resumed == .parked)
        beginReturnPresentation(current)
        // Ready attachments come back with the window they were bound to; a refused window takes them down with it.
        if let stashed = heldReadyAttachments, let lease = bodyLease, lease.valid, lease.sameWindow(as: stashed.lease) {
            for (key, tray) in stashed.trays where attachTrays[key] == nil { attachTrays[key] = tray }
        }
        heldReadyAttachments = nil
        noteInterruptedUploads()
        guard resumed == .kept, let transport = installedTransport, transportReady else {
            // The connection went at 30 s: dial at once; adoptTransport binds the resumed window, reopens streams, and
            // schedules secondary computer watchers once the primary transport settles.
            if let transport = installedTransport, transportReady {
                recoverTransport(on: transport)
            } else if connected, let displaced = installedTransport, !displaced.valid {
                // A replacement may have withdrawn this epoch while the App was going into the background.
                await recoverFailedHandoff(from: displaced)
            } else {
                retryConnection()
                if transportReady { settleReturnPresentation() }
            }
            return
        }
        // Probe the kept socket uncontested first (no concurrent `/snapshot` or body SSE crowding the padded Relay
        // pipe), so healthy connections answer well inside `probeWindow` without spawning duplicate replacement dials.
        let probeWindow = NativeReturnRace.probeDuration(for: activePathKind)
        resumingHold = true
        let report = await hold.checkReturn { [weak self] in
            await NativeReturnRace.run(
                recheck: { try await workspace.recheckWindow() },
                replace: { [weak self] in
                    guard let self, self.generation == current, !self.hold.holding, self.storageAvailable else { throw CancellationError() }
                    try await self.dialRound(host, workspace: workspace, current: current, recovering: true)
                },
                replacing: { [weak self] in self?.timeline.record(.replacement) },
                probe: probeWindow)
        }
        guard generation == current, backgroundedAt == heldSince else { return }
        resumingHold = false
        guard let report, currentReturn() else { return }
        // Re-enable the close watcher before checking the winner, so a close during this await is also handled.
        let winner = installedTransport
        let outcome = await workspace.resolveReturn(report, held: transport)
        guard currentReturn(), installedTransport === winner else { return }
        switch outcome {
        case .replaced:
            settleReturnPresentation()
            scheduleWatchOthersAfterConnect(current: current)
            await bookRefresher?.connectionChanged()
            guard currentReturn(), installedTransport === winner else { return }
            await refreshControlPending()
            return
        case .failed:
            if let proof = await workspace.verifiedRevocation() { await retire(host, proof: proof); return }
            guard currentReturn(), installedTransport === winner else { return }
            if let winner, winner.valid { recoverTransport(on: winner) }
            else { await recoverFailedHandoff(from: winner) }
            return
        case let .kept(kept):
            timeline.record(.recheck)
            guard installedTransport === transport, transport.valid else { return }
            let lease = kept ? await workspace.lease() : nil
            guard currentReturn(), installedTransport === transport, transport.valid else { return }
            if let lease, (try? bindBodyLease(lease, current: current)) != nil {
                // Same window: nothing on screen changes, and the renewal timer starts again.
            } else if let bodyLease {
                // The Host no longer holds the window: withdraw now (Face ID off reopens through the usual entry).
                closeBodyWindow(bodyLease, current: current)
            }
            settleReturnPresentation()
            let listed = await refresh(includeSelectedBody: false)
            guard currentReturn(), installedTransport === transport, transportReady else { return }
            if !listed {
                guard await refresh(includeSelectedBody: false), currentReturn(), installedTransport === transport, transportReady else { return }
                startEvents(forceRestart: true)
            } else {
                startEvents()
            }
            let notificationPending = PhonePush.shared.hasPendingTarget(for: host.id, in: hosts)
            if bodyLease == nil, !notificationPending,
               PhoneReturnRetention.reopensAfterExpiry(faceID: PhoneFaceID.isOn, foreground: true),
               (sessionId != nil || tab == .agents || workItemsShown) {
                startReopenContent(current)
            } else if reopenContentTask == nil, reopeningContent {
                reopeningContent = false
            }
            recoverInitialList()
            scheduleWatchOthersAfterConnect(current: current)
            if !notificationPending { tryUpgrade() }
        }
    }
    /** A body still on screen at the return is visible at once; the round's later phases measure from here. */
    private func noteReturnVisible() {
        if snapshot != .null { timeline.recordOnce(.listVisible) }
        if let sessionId, detail["summary"]["id"].string == sessionId, hasContentWindow { timeline.recordOnce(.bodyVisible) }
    }
    /** Nothing is said for the first 500 ms; a return confirmed by then never flashes a banner. */
    private func beginReturnPresentation(_ current: UUID) {
        returnPresentation?.cancel()
        returnPresentation = Task { [weak self] in
            do { try await Task.sleep(for: PhoneReturnPresentation.updatingDelay) } catch { return }
            guard let self, self.generation == current, !Task.isCancelled else { return }
            self.returnUpdating = true
        }
    }
    func settleReturnPresentation() {
        returnPresentation?.cancel(); returnPresentation = nil
        if returnUpdating { returnUpdating = false }
    }
    func openNewSession(choice: PhoneStartChoice? = nil, prompt: String? = nil) {
        PhoneKeyboard.dismiss()
        resumeAfterListing = nil
        showWorkItems(false)
        reviewTarget = nil
        tab = .code
        if sessionId != nil { closeSession() }
        startingSessionPreview = nil
        newSessionDraft = PhoneNewSessionDraft(initialChoice: choice, initialPrompt: prompt)
    }
    func selectInboxSession(_ id: String) {
        if sessionActionsInFlight[id] == .delete {
            inform("正在删除这条会话…")
            return
        }
        guard tab == .code, !workItemsShown, storageAvailable, !hold.holding,
              PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: id) else { return }
        cancelInboxPrefetch()
        if newSessionDraft != nil { newSessionDraft = nil }
        if startingSessionPreview != nil { startingSessionPreview = nil }
        // Capture the tap on this screen before an asynchronous connection, tab switch or second tap can replace it.
        if sessionId != id { sessionId = id }
        if detailFailed != nil { detailFailed = nil }
        contentGeneration = UUID(); PreviewFiles.clear()
        // Hydrate synchronously on Frame 0 only when the current transport has displayed a live list and a valid window is open.
        if transportReady, projectListConfirmed, hasContentWindow, let hit = cachedSessionBody(id) {
            applyCachedDetail(hit)
        } else if detail != .null {
            detail = .null
        }
        resumeAfterListing = visibleSessionIntent(requiresRetainedLease: false)
        if transportReady { Task { await restoreListedSession() } }
    }
    var waitingForTappedSession: Bool { resumeAfterListing?.requiresRetainedLease == false && waitingForSessionList }
    private var waitingForSessionList: Bool {
        guard let intent = resumeAfterListing else { return false }
        return intent == visibleSessionIntent(requiresRetainedLease: intent.requiresRetainedLease)
    }
    private func restoreListedSession() async {
        guard transportReady, let intent = resumeAfterListing else { return }
        if let transport = installedTransport, !listPublication.hasDisplayed(on: transport) { return }
        let current = visibleSessionIntent(requiresRetainedLease: intent.requiresRetainedLease)
        guard let action = PhoneResumingSession.resolve(&resumeAfterListing, current: current, snapshot: snapshot) else { return }
        switch action {
        case .close: closeSession()
        case .read:
            guard !intent.requiresRetainedLease || bodyLease?.valid == true else { return }
            await openSession(intent.session, resuming: intent.requiresRetainedLease ? bodyLease : nil, fromInbox: !intent.requiresRetainedLease,
                              continuing: intent.requiresRetainedLease ? nil : contentGeneration)
        }
    }
    private func withdrawCachedSelection() {
        if let intent = resumeAfterListing, !intent.requiresRetainedLease {
            resumeAfterListing = nil
            if intent.session == sessionId { sessionId = nil }
        }
    }
    /** The selection `reading` began is still the one on screen and nothing has been read for it, so it can go on as it is. */
    func continues(_ reading: UUID?, session: String) -> Bool {
        reading == contentGeneration && sessionId == session && openingSessionId == nil
            && bodyRead == nil && bodyOpening == nil && streamSessionId == nil
    }
    func lock() {
        // Before the connection and its window close: what is unsent goes to this computer's vault.
        let savingDrafts = archiveDrafts(to: workspace)
        rememberInterruptedUploads()
        if !hosts.isEmpty { reopening = true }
        heldReadyAttachments = nil
        pendingLoadedLease = nil
        awayMark = nil; awayFirstNew = nil; settleReturnPresentation()
        usageWarmupLease = nil
        deferredPostOpenWork = false
        withdrawCachedSelection()
        questionAttention = nil; agentTopicToOpen = nil
        // Preserve an unexpired Live Activity / notification deep-link across Lock Screen unlock, matching PhonePush.hint.
        if let link = pendingQuestionLink, link.expires <= Date() { pendingQuestionLink = nil }
        hold.release(); transportWatch?.cancel(); transportWatch = nil; cancelUpgrade()
        if let sessionId, !workPath.contains(where: { $0.openedSession == sessionId }) { resumeSession = sessionId }
        if !agentPath.isEmpty { resumeAgentPath = agentPath }
        if let selectedRoomId { resumeRoomId = selectedRoomId }
        if let selectedHost { lastHostId = selectedHost.id }
        reopenContentTask?.cancel(); reopenContentTask = nil; reopeningContent = false
        manualRelayOverrideHostId = nil; pendingAttendTargets.removeAll(); returningFromPark = false; resumingHold = false; awaitingReturnSnapshot = false
        generation = UUID(); eventTask?.cancel(); eventTask = nil; streamTransport = nil; streamHasLease = false; inflightListRefresh = nil; refreshTask?.cancel(); expiryTask?.cancel(); renewalTask?.cancel(); renewalTask = nil; initialListTask?.cancel(); cancelReconnect(); pairingTask?.cancel(); pairingTask = nil
        monitorGeneration = UUID(); monitor?.cancel(); monitor = nil
        currentNetworkPath = nil; lastNetworkSignature = nil; resolveNetworkBaselineWaiters(); proximityTask?.cancel(); proximityTask = nil
        resetBookRefresh(); stopWatching(forget: true)
        discovery.stop(); networkGeneration = UUID(); directHints.removeAll()
        let previous = workspace, link = pairingConnection, previousStore = store, previousHost = selectedHost?.id
        let pendingVault = preopenedHostVault?.vault; preopenedHostVault = nil
        if previous != nil || link != nil || previousStore != nil || pendingVault != nil || !retiringHostClosings.isEmpty {
            storageOpening.close {
                await savingDrafts?.value
                await self.drainRetiringHostClosings()
                await pendingVault?.lock()
                await self.closeConnection(previous, hostId: previousHost)
                await link?.close()
                await previousStore?.lock()
            }
        } else { storageOpening.close() }
        store = nil; workspace = nil; installedTransport = nil; pairingConnection = nil
        cancelPreview()
        sessionId = nil; newSessionDraft = nil; startingSessionPreview = nil; detail = .null; snapshot = .null; verifiedUntil = nil; pairing = nil; pending = []; controlPending = .null; hosts = []; draft = nil; selectedHost = nil
        agentPath = []; selectedRoomId = nil; appPath = []; resetWorkItems(); proposals.clear(); agentResults.clear(); resetSessionActions(); resetReview()
        connected = false; offline = false; retryingFromOffline = false; retryInitiated = false; lastManualRetryAt = nil; activePathKind = nil; installedCandidateId = nil; installedPathAt = nil; upgradeStabilizeUntil = nil; controlsInFlight = []; controlTail = nil; heldDrafts.clear(); draftInserts = [:]; storeState = .opening; busy = false; verifying = false; status = "正在连接…"
        PreviewFiles.clear(); clearAttachments(); clearSessionBodyCaches(); windowCache.clear(); MarkdownCache.clear(); MarkdownStyle.clearCache(); PhoneConversation.clearCaches()
    }
    private func closeConnection(_ previous: NativeWorkspace?, hostId: String?) async {
        await paths.close()
        if let previous, !(await previous.closeOpening()), let hostId { offlineCacheBlocked.insert(hostId) }
    }
    private func drainRetiringHostClosings(for hostId: String? = nil) async {
        if let hostId {
            while let entry = retiringHostClosings[hostId] {
                await entry.task.value
                if retiringHostClosings[hostId]?.id == entry.id {
                    retiringHostClosings.removeValue(forKey: hostId)
                }
            }
            return
        }
        while !retiringHostClosings.isEmpty {
            let snapshot = retiringHostClosings
            for (key, entry) in snapshot {
                await entry.task.value
                if retiringHostClosings[key]?.id == entry.id {
                    retiringHostClosings.removeValue(forKey: key)
                }
            }
        }
    }
    func connect(_ host: RegisteredHost, resumePreviousSession: Bool = true, requested: NativeDirectHints? = nil, modeOverride: NativeConnectionMode? = nil) async {
        guard let store, !busy, storageAvailable, !forgettingComputers.contains(host.id),
              hosts.contains(where: { $0.id == host.id }) else { return }
        hold.release(); transportWatch?.cancel(); transportWatch = nil; cancelUpgrade()
        busy = true
        generation = UUID(); let current = generation
        let first = PhoneInitialDial()
        initialDial = first
        defer {
            if initialDial === first { initialDial = nil }
            if generation == current { busy = false }
        }
        eventRetryAttempt = 0
        eventTask?.cancel(); eventTask = nil; streamTransport = nil; streamHasLease = false; inflightListRefresh = nil; expiryTask?.cancel(); renewalTask?.cancel(); renewalTask = nil; initialListTask?.cancel(); cancelReconnect()
        resetBookRefresh()
        let previous = workspace, previousHost = selectedHost?.id
        let preopened: (vault: EncryptedVault, hydrated: Bool)? = {
            guard let held = preopenedHostVault else { return nil }
            preopenedHostVault = nil
            if held.hostId == host.id { return (held.vault, held.hydratedSnapshot) }
            Task { await held.vault.lock() }
            return nil
        }()
        let sameHost = previousHost == host.id
        // The drafts of the computer being left stay in its own vault; they never follow to another computer.
        let savingDrafts = archiveDrafts(to: previous)
        if !sameHost {
            interruptedUploads = [:]
            ConversationScrollMemory.shared.clear()
            resumeAgentPath = []
            resumeRoomId = nil
            manualRelayOverrideHostId = nil
            pendingAttendTargets.removeAll()
            await paths.close()
            if let watcher {
                let previousWatch = watchTail
                let dropTask = Task { await previousWatch?.value; await watcher.drop(id: host.id) }
                watchTail = dropTask
                await dropTask.value
            }
            if let previousHost, (previous != nil || savingDrafts != nil) {
                let prior = retiringHostClosings[previousHost]?.task
                let closeId = UUID()
                let task = Task { @MainActor [weak self] in
                    await prior?.value
                    await savingDrafts?.value
                    if let previous, !(await previous.closeOpening()) {
                        self?.offlineCacheBlocked.insert(previousHost)
                    }
                    if self?.retiringHostClosings[previousHost]?.id == closeId {
                        self?.retiringHostClosings.removeValue(forKey: previousHost)
                    }
                }
                retiringHostClosings[previousHost] = (closeId, task)
            } else {
                await savingDrafts?.value
                _ = await previous?.closeOpening()
            }
        } else {
            storageOpening.close {
                await self.drainRetiringHostClosings(for: host.id)
                await savingDrafts?.value
                await self.closeConnection(previous, hostId: previousHost)
            }
        }
        workspace = nil; installedTransport = nil; lastLiveTransportId = nil; activePathKind = nil; installedCandidateId = nil; installedPathAt = nil; upgradeStabilizeUntil = nil; pendingLoadedLease = nil; usageWarmupLease = nil; deferredPostOpenWork = false
        reopenContentTask?.cancel(); reopenContentTask = nil; reopeningContent = false
        clearPrivateContent(); resetWorkItems(); resetSessionActions(); resetReview(); sessionId = nil; newSessionDraft = nil; agentPath = []; selectedRoomId = nil; appPath = []; controlPending = .null; controlsInFlight = []; controlTail = nil; heldDrafts.clear(); draftInserts = [:]; verifiedUntil = nil; connected = false; offline = false; retryingFromOffline = false; awaitingReturnSnapshot = false
        // Preserve already-hydrated cached list for the same host (cold start / reconnect) unless offline cache is blocked.
        if !sameHost || offlineCacheBlocked.contains(host.id) {
            if sameHost { snapshot = .null; lastConfirmed = nil }
        }
        let resume = resumePreviousSession ? resumeSession : nil, initialSelection = contentGeneration; resumeSession = nil
        let savedAgentPath = resumePreviousSession ? resumeAgentPath : []
        let savedRoomId = resumePreviousSession ? resumeRoomId : nil
        resumeAgentPath = []; resumeRoomId = nil
        QuotaWidgetWriter.connecting(to: host.id, computers: hosts.count)
        if sameHost {
            selectedHost = host; lastHostId = host.id; hostNotice = nil; status = "正在连接…"; error = nil
        } else {
            lastHostId = host.id; hostNotice = nil; status = "正在连接…"; error = nil
        }
        warmRelays()
        // Defer watching secondary computers until the primary dial completes so background Relay+TLS handshakes never
        // contend with cold-start connect bandwidth or mobile radio setup.
        // A preference-write failure should still let the reader open the workspace.
        try? await store.rememberSelection(host.id)
        await drainRetiringHostClosings(for: host.id)
        guard await storageOpening.waitForClose(), generation == current, self.store === store, storageAvailable else {
            if let preopened { await preopened.vault.lock() }
            return
        }
        do {
            let vault: EncryptedVault
            if let preopened {
                vault = preopened.vault
            } else {
                vault = try await store.hostVault(host)
            }
            guard generation == current, self.store === store, storageAvailable, !Task.isCancelled else { await vault.lock(); return }
            let next = try NativeWorkspace(device: host.device, keys: PhoneKeys.provider(host.keys, askOwner: { PhoneFaceID.isOn }), vault: vault,
                onRevoked: { [weak self, store] proof in Task { @MainActor in await self?.retire(host, proof: proof, retiredStore: store) } },
                onTransportInstalled: { [weak self] path in self?.adoptTransport(path, current: current) },
                prefetchChallenge: { !PhoneFaceID.isOn })
            await next.setPaddingMode(paddingMode)
            workspace = next
            bookRefresher = NativeBookRefresher(workspace: next, persist: { device in
                var saved = host; saved.device = device; saved.prepared = false
                try await store.update(saved)
                if let pending = try await store.draft(), pending.keys.connectionTag == host.keys.connectionTag,
                   pending.keys.verificationTag == host.keys.verificationTag { try await store.clearDraft(matching: pending.payload) }
            }, updated: { [weak self] device in
                await self?.receiveBook(device, host: host, store: store, current: current)
            }, failed: { [weak self] failure in
                await self?.bookFailed(failure, current: current)
            })
            if preopened?.hydrated != true {
                let cached: NativeJSON? = offlineCacheBlocked.contains(host.id) ? nil : (try? await next.cachedSnapshot())
                guard generation == current, self.store === store, storageAvailable else { return }
                if selectedHost?.id != host.id {
                    // Atomically swap selectedHost and target cached snapshot in one turn so switching computers never flashes empty.
                    selectedHost = host
                    snapshot = .null
                    lastConfirmed = nil
                }
                if let cached, installedTransport == nil, !offlineCacheBlocked.contains(host.id) { displaySnapshot(cached, live: false) }
            }
            if !connected {
                try await first.run(mode: modeOverride) { mode, manual in
                    if manual { await self.paths.forgetFailures() }
                    guard self.generation == current, self.storageAvailable, !Task.isCancelled else { throw CancellationError() }
                    if self.transportReady { return }
                    do {
                        try await self.dialRound(host, workspace: next, current: current, requested: requested, modeOverride: mode, manualRetry: manual)
                    } catch {
                        let latest = self.hosts.first { $0.id == host.id } ?? host
                        let hasRelay = !NativeRelayOrder.available(latest.device.currentAddressBook()).isEmpty
                        guard !manual, hasRelay, Self.outOfReach(error), !Task.isCancelled,
                              self.generation == current, self.storageAvailable, !self.hold.holding,
                              self.currentNetworkPath?.status != .unsatisfied else { throw error }
                        if self.transportReady { return }
                        try await self.dialRound(host, workspace: next, current: current, recovering: true, requested: requested, modeOverride: mode, manualRetry: false)
                    }
                }
            }
            guard generation == current, storageAvailable else { return }
            initialDial = nil
            scheduleWatchOthersAfterConnect(current: current)
            await refreshControlPending()
            if generation == current, storageAvailable, contentGeneration == initialSelection, sessionId == nil, selectedRoomId == nil,
               !PhonePush.shared.hasPendingTarget(for: host.id, in: hosts) {
                // `lock()` leaves `tab` alone, so it is still where the person was or has gone since: 我的 Agent's pages come
                // back under it without bringing that tab forward.
                if let savedRoomId, offersAgentRooms {
                    selectedRoomId = savedRoomId
                    if tab != .agents, let resume, snapshot["tasks"].array.contains(where: { $0["id"].string == resume }) {
                        await openSession(resume)
                    }
                } else if !savedAgentPath.isEmpty, snapshot["catalog"]["features"]["customAgents"].bool {
                    agentPath = savedAgentPath
                    // Someone who went to Code since does not find an Agent's topic open there, as switching tabs closes it.
                    if let resume, snapshot["tasks"].array.contains(where: { $0["id"].string == resume }),
                       tab != .code || !PhoneSpaces.belongsElsewhere(snapshot, sessionId: resume, from: .code) {
                        await openSession(resume)
                    }
                } else if let resume, snapshot["tasks"].array.contains(where: { $0["id"].string == resume }) {
                    await openSession(resume)
                }
            }
        } catch {
            guard generation == current, storageAvailable else { return }
            if selectedHost?.id != host.id {
                selectedHost = host; snapshot = .null; lastConfirmed = nil
            }
            watchOthers()
            if let workspace, let proof = await workspace.verifiedRevocation() { await retire(host, proof: proof, retiredStore: store); return }
            guard generation == current, storageAvailable, !(connected && installedTransport?.valid == true) else { return }
            if retryInitiated { retryInitiated = false }
            if retryingFromOffline { retryingFromOffline = false }
            if connected { connected = false }
            if !offline { offline = true }
            status = "不在线"
            if !Self.outOfReach(error) { report(error, retry: { @MainActor [weak self] in self?.retryConnection() }, connection: true) }
            startReconnect()
        }
    }
    private func scheduleWatchOthersAfterConnect(current: UUID) {
        guard !otherHosts.isEmpty else { watchOthers(); return }
        if activePathKind != .relay {
            watchOthers()
            return
        }
        Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
            guard let self, self.generation == current, self.storageAvailable, !self.hold.holding else { return }
            self.watchOthers()
        }
    }
    private func adoptTransport(_ path: NativeInstalledTransport, current: UUID) {
        guard generation == current, let workspace else { return }
        // The short background hold can keep only the connection it entered with.
        if hold.holding { hold.expired(); return }
        guard storageAvailable else { return }
        _ = path.epoch.whileCurrent {
            _ = withdrawWorkSessionBody()
            let wasRestoring = restoringTransport
            let wasReturningFromPark = returningFromPark
            let restored = path.lease.map { (try? bindBodyLease($0, current: current)) != nil } ?? false
            if !restored {
                if verifiedUntil != nil { clearPrivateContent() }
                if verifiedUntil != nil { verifiedUntil = nil }
                expiryTask?.cancel(); renewalTask?.cancel(); renewalTask = nil
            }
            inflightListRefresh = nil
            installedTransport = path.epoch
            let now = ContinuousClock.now
            installedPathAt = now
            upgradeStabilizeUntil = now.advanced(by: wasRestoring ? .seconds(15) : .seconds(5))
            if let kind = path.kind, activePathKind != kind { activePathKind = kind }
            if let candidateId = path.candidateId { installedCandidateId = candidateId }
            if returningFromPark { returningFromPark = false }
            settleReturnPresentation()
            if let selectedHost { offlineCacheBlocked.remove(selectedHost.id) }
            adoptSnapshot(path.checkpoint, windowOpen: bodyLease?.valid == true)
            if !connected { connected = true }
            status = "已连接"
            clearTransportRecovery()
            if path.kind == nil || path.candidateId == nil {
                Task { @MainActor [weak self] in
                    guard let self, self.generation == current, self.installedTransport === path.epoch else { return }
                    let kind = await workspace.installedPathKind()
                    if self.activePathKind != kind { self.activePathKind = kind }
                    self.installedCandidateId = await workspace.installedPathId()
                }
            }
            watchTransport(workspace, transport: path.epoch, current: current)
            startEvents()
            recoverInitialList()
            if wasReturningFromPark || wasRestoring { scheduleWatchOthersAfterConnect(current: current) }
            let notificationPending = PhonePush.shared.hasPendingTarget(for: selectedHost?.id, in: hosts)
            // A cached tap or pending notification has its own navigation path. Let it take over without first reopening
            // an unrelated prior session. Guard on `reopenContentTask == nil` so `prepareForeground` cannot wedge reopen.
            if !restored, !waitingForSessionList, !notificationPending, PhoneUnlock.reopensAtExpiry(faceID: PhoneFaceID.isOn),
               (sessionId != nil || tab == .agents || workItemsShown) {
                startReopenContent(current)
            } else if reopenContentTask == nil, reopeningContent {
                reopeningContent = false
            }
        }
    }
    private func watchTransport(_ workspace: NativeWorkspace, transport: NativeTransportEpoch, current: UUID) {
        transportWatch?.cancel()
        transportWatch = Task { [weak self] in
            guard await workspace.transportEnded(on: transport), !Task.isCancelled,
                  let self, self.generation == current, self.workspace === workspace, self.installedTransport === transport else { return }
            if self.hold.holding { self.hold.expired() }
            else { self.recoverTransport(on: transport) }
        }
    }
    /** Retry a partial first checkpoint even when there is no body window for the list event stream. */
    private func recoverInitialList() {
        initialListTask?.cancel()
        recoveringInitialList = false
        guard let workspace, let transport = installedTransport, connected, !snapshot["tasksComplete"].bool else { return }
        func current() -> Bool {
            !Task.isCancelled && installedTransport === transport && transport.valid && connected && storageAvailable && !hold.holding
        }
        recoveringInitialList = true
        initialListTask = Task {
            defer { if self.installedTransport === transport { self.recoveringInitialList = false } }
            do {
                try await NativeReconnectPolicy.recoverIncompleteList(current: { current() ? self.snapshot : nil }) {
                    let reading = self.privateSnapshot.epoch, lease = self.bodyLease
                    let value = try await workspace.listCheckpoint()
                    guard current(), self.privateSnapshot.accepts(reading) else { throw CancellationError() }
                    self.adoptSnapshot(value, captured: reading, windowOpen: lease?.valid == true)
                }
            } catch {
                if current(), wentAway(error) { recoverTransport(on: transport) }
            }
        }
    }
    func refreshControlPending() async {
        guard let workspace else { return }
        let current = generation
        do {
            let value = try await workspace.pendingControl() ?? .null
            if generation == current, value != controlPending { controlPending = value }
        }
        catch { if generation == current { report(error, retry: { @MainActor [weak self] in await self?.refreshControlPending() }) } }
    }
    func retryControl(path expectedPath: String? = nil, run expectedRun: String? = nil, whileCurrent: () -> Bool = { true }) async {
        guard let workspace, transportReady, !busy, whileCurrent() else { return }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        do {
            guard let saved = try await workspace.pendingControl(), let path = saved["path"].string else { await refreshControlPending(); return }
            guard generation == current, transportReady, whileCurrent(), expectedPath.map({ path == $0 }) != false,
                  expectedRun.map({ saved["fields"]["runId"].string == $0 }) != false,
                  !path.hasSuffix("/cancel") || !controlsInFlight.contains(path) else { return }
            controlsInFlight.insert(path); defer { if generation == current { controlsInFlight.remove(path) } }
            _ = try await workspace.freeAction(path: path, fields: saved["fields"].object)
            guard generation == current else { return }
            await refreshControlPending(); _ = await refresh()
        } catch { if generation == current { await refreshControlPending(); report(error) } }
    }
    /** User-confirmed release of a pending free control (`cancel` or `reject`) on this device. */
    func abandonPendingControl() async {
        guard let workspace, !busy, controlsInFlight.isEmpty, controlPending != .null else { return }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        do {
            try await workspace.settlePendingControl()
            guard generation == current else { return }
            controlPending = .null
            if transportReady { await refresh() }
        } catch { if generation == current { report(error) } }
    }
    func ensureVerified(resuming retained: BodyLease? = nil, whileCurrent: () -> Bool = { true }) async throws {
        guard whileCurrent(), !restoringTransport else { throw CancellationError() }
        guard let workspace, let transport = installedTransport, transport.valid else { throw NativeFailure.unavailable }
        guard hasScope("view") else { throw NativeFailure.forbidden }
        let current = generation, openingWindow = privateSnapshot.epoch
        func restore(_ lease: BodyLease) async throws {
            let windowMatches = privateSnapshot.accepts(openingWindow) || bodyLease?.sameWindow(as: lease) == true
            guard whileCurrent(), !restoringTransport, installedTransport === transport, transport.valid, windowMatches else { throw CancellationError() }
            let alreadyLoadedPending = bodyLease?.sameWindow(as: lease) == true && pendingLoadedLease?.sameWindow(as: lease) == true
            if alreadyLoadedPending, generation == current, !hold.holding, bodyLease?.valid == true,
               verifiedUntil == lease.verifiedUntil, expiryTask?.isCancelled == false {
                try lease.requireValid()
                return
            }
            try bindBodyLease(lease, current: current)
            if alreadyLoadedPending { return }
            let window = privateSnapshot.epoch
            let saved = try await workspace.pendingWrites()
            guard whileCurrent(), current == generation, !restoringTransport, installedTransport === transport, transport.valid, !hold.holding, !Task.isCancelled,
                  bodyLease?.sameWindow(as: lease) == true, privateSnapshot.accepts(window) else { throw CancellationError() }
            try lease.requireValid()
            pending = saved
            pendingLoadedLease = lease
            if !detailCached, let activeSession = sessionId, detail["summary"]["id"].string == activeSession {
                reconcilePendingWrites(with: detail, session: activeSession)
            }
        }
        if let lease = await workspace.lease() {
            guard retained?.sameWindow(as: lease) != false else { throw CancellationError() }
            try await restore(lease)
            return
        }
        guard whileCurrent(), retained == nil, generation == current, !restoringTransport, installedTransport === transport, transport.valid, !hold.holding else {
            throw CancellationError()
        }
        if !privateSnapshot.accepts(openingWindow) {
            if let lease = await workspace.lease(), lease.valid, bodyLease?.sameWindow(as: lease) == true {
                try await restore(lease)
                return
            }
            throw CancellationError()
        }
        verifying = true; defer { verifying = false }
        let lease = try await workspace.verify()
        try await restore(lease)
        timeline.record(.verification)
        if openingSessionId == nil {
            startEvents()
            scheduleBookRefresh(
                hint: snapshot["host"]["native"]["discoveryEpoch"].string,
                directoryHint: snapshot["host"]["native"]["directoryEpoch"].string,
                relayHint: snapshot["host"]["native"]["relayEpoch"].string,
                force: shouldForceBookRefresh(for: selectedHost)
            )
            scheduleProximity(workspace)
        } else {
            // Defer non-essential post-verification transport work until the initial session body has been read.
            deferredPostOpenWork = true
        }
    }
    func flushPostOpenBackgroundWork() {
        guard deferredPostOpenWork, openingSessionId == nil, let workspace, transportReady, hasContentWindow, !hold.holding else { return }
        deferredPostOpenWork = false
        scheduleBookRefresh(
            hint: snapshot["host"]["native"]["discoveryEpoch"].string,
            directoryHint: snapshot["host"]["native"]["directoryEpoch"].string,
            relayHint: snapshot["host"]["native"]["relayEpoch"].string,
            force: shouldForceBookRefresh(for: selectedHost)
        )
        scheduleProximity(workspace)
    }
    private func bindBodyLease(_ lease: BodyLease, current: UUID) throws {
        // A verification that answers while the App is in the background opens nothing on screen.
        guard current == generation, !hold.holding else { throw NativeFailure.expired }; try lease.requireValid()
        if bodyLease?.sameWindow(as: lease) != true {
            questionDrafts.removeAll()
            clearBodyReading()
            clearSessionBodyCaches()
            windowCache.clear()
            pendingLoadedLease = nil
            usageWarmupLease = nil
            PhonePictures.clear()
            MarkdownCache.clear()
            MarkdownStyle.clearCache()
            PhoneConversation.clearCaches()
#if LATCH_SCREENS
            PhoneLive.connectionCheckpoint(.windowBound, leaseValid: lease.valid, connected: connected)
#endif
            // Verification does not change the caller's selected session, draft or attachments.
            privateSnapshot.clear()
            requestedProject = nil; pendingProjectDrafts.removeAll(); projectPins = nil; projectPinWrite = nil
            if let intent = resumeAfterListing, !intent.requiresRetainedLease {
                resumeAfterListing = visibleSessionIntent(requiresRetainedLease: false)
            }
            clearWorkContent()
            createdHelper = nil
            detail = .null; detailFailed = nil; PreviewFiles.clear()
            snapshot = PhoneAgents.takeDown(snapshot, proposals: &proposals, results: &agentResults)
        }
        bodyLease = lease
        verifiedUntil = lease.verifiedUntil; expiryTask?.cancel()
        expiryTask = Task {
            do { try await lease.waitForInvalidation() } catch { return }
            guard !Task.isCancelled, current == generation else { return }
            closeBodyWindow(lease, current: current)
        }
        scheduleWindowRenewal(lease, current: current)
        restoreArchivedDrafts(current)
        flushPendingAttends()
        // Back from the short hold, its own merge of the kept attachments says this afterwards.
        if !resumingHold { noteInterruptedUploads() }
        warmDefaultUsageIfNeeded(lease: lease)
    }
    private func flushPendingAttends() {
        guard hasContentWindow, transportReady, let workspace, !pendingAttendTargets.isEmpty else { return }
        let current = generation
        let queued = pendingAttendTargets
        pendingAttendTargets.removeAll()
        Task { @MainActor [weak self] in
            for (id, settle) in queued {
                if PhoneAgentRooms.validRoomId(id) {
                    await self?.attendAgentRoom(id, opened: true)
                } else {
                    await workspace.attendOpened(sessionId: id, settle: settle)
                }
            }
            guard let self, self.generation == current, self.transportReady else { return }
            _ = await self.refresh(includeSelectedBody: false)
        }
    }
    /**
     * Proactively renews the reading window in place ~150 s before its 10-minute expiry when Face ID is off and the App
     * is active in the foreground. Keeps the padded Relay connection, SSE streams and caches alive without a 10-minute reset.
     */
    private func scheduleWindowRenewal(_ lease: BodyLease, current: UUID) {
        renewalTask?.cancel()
        renewalTask = nil
        guard !PhoneFaceID.isOn else { return }
        renewalTask = Task { [weak self] in
            var attempts = 0
            while !Task.isCancelled {
                guard let self, self.generation == current,
                      self.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                let remaining = lease.remainingSeconds
                let lead: TimeInterval = 150
                if remaining > lead {
                    let wait = max(5, remaining - lead)
                    do { try await Task.sleep(for: .seconds(wait)) } catch { return }
                    continue
                }
                guard remaining > 10 else { return }
                guard self.generation == current, self.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                guard !PhoneFaceID.isOn, self.storageAvailable, !self.hold.holding,
                      UIApplication.shared.applicationState == .active,
                      self.transportReady, let workspace = self.workspace else {
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    continue
                }
                let canSign: @Sendable () async -> Bool = { [weak self] in
                    await MainActor.run {
                        guard let self else { return false }
                        return self.generation == current
                            && self.storageAvailable
                            && !self.hold.holding
                            && !PhoneFaceID.isOn
                            && UIApplication.shared.applicationState == .active
                            && self.transportReady
                            && self.bodyLease?.sameWindow(as: lease) == true
                    }
                }
                do {
                    let result = try await workspace.renewWindow(canSign: canSign)
                    guard !Task.isCancelled, self.generation == current,
                          self.bodyLease?.sameWindow(as: lease) == true else { return }
                    switch result {
                    case let .renewed(until):
                        attempts = 0
                        self.verifiedUntil = until
                    case .early:
                        do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    case .unknown:
                        attempts += 1
                        guard attempts < 3 else { return }
                        do { try await Task.sleep(for: .seconds(20)) } catch { return }
                    case .expired:
                        return
                    }
                } catch {
                    guard !Task.isCancelled, self.generation == current else { return }
                    if (error as? NativeFailure) == .declined || (error as? NativeFailure) == .notVerified {
                        // Legacy `.userPresence` key or Face ID enabled: stop silent renewal and let normal expiry handle it.
                        return
                    }
                    attempts += 1
                    guard attempts < 3 else { return }
                    do { try await Task.sleep(for: .seconds(20)) } catch { return }
                }
            }
        }
    }
    /**
     * Drafts and 拒绝说明 are sealed into this computer's vault with the window still open, so a lock, a long absence or
     * an offline stretch does not lose them; only a later live window of the same computer reads them back, after Face ID
     * when it is on, and removing the computer removes the vault with them.
     */
    @discardableResult private func archiveDrafts(to workspace: NativeWorkspace?) -> Task<Void, Never>? {
        guard let workspace else { return draftArchiveTail }
        let opening = heldDrafts.opening, data = heldDrafts.archive()
        let restored = draftArchive?.opening == opening && draftArchive?.restored == true
        // Nothing written and nothing taken back yet: a copy this opening never read stays as it is.
        guard data != nil || restored else { return draftArchiveTail }
        if draftArchive?.opening == opening { draftArchive?.stored = data != nil }
        let previous = draftArchiveTail
        let task = Task { await previous?.value; try? await workspace.storeDrafts(data, replacing: restored) }
        draftArchiveTail = task
        return task
    }
    /** Once a window opens: what an earlier opening of this computer kept comes back where nothing is written, and the copy goes. */
    private func restoreArchivedDrafts(_ current: UUID) {
        guard let workspace else { return }
        let opening = heldDrafts.opening
        if let state = draftArchive, state.opening == opening {
            // Taken back already. Back from the short hold everything is in memory again, so the copy made on leaving goes.
            guard state.restored, state.stored else { return }
            draftArchive?.stored = false
            let previous = draftArchiveTail
            draftArchiveTail = Task { await previous?.value; try? await workspace.storeDrafts(nil, replacing: true) }
            return
        }
        draftArchive = DraftArchiveState(opening: opening, restored: false, stored: false)
        let previous = draftArchiveTail
        draftArchiveTail = Task { [weak self] in
            await previous?.value
            let saved: Data?
            do { saved = try await workspace.storedDrafts() } catch {
                // No window to read it with after all: the next one tries again.
                if let self, self.draftArchive?.opening == opening, self.draftArchive?.restored == false { self.draftArchive = nil }
                return
            }
            guard let self, self.generation == current, self.workspace === workspace, self.heldDrafts.opening == opening else { return }
            if let saved { self.heldDrafts.adopt(saved, opening: opening) }
            self.draftArchive = DraftArchiveState(opening: opening, restored: true, stored: false)
            if saved != nil { try? await workspace.storeDrafts(nil, replacing: true) }
        }
    }
    /** Rows the Host has not kept yet do not survive leaving the App; how many is remembered by place. */
    private func rememberInterruptedUploads() {
        for key in Set(attachTrays.keys).union(attachPreparing.keys) {
            let count = PhoneAttachments.interrupted(tray(key)) + attachPreparingCount(key)
            if count > 0 { interruptedUploads[key] = max(interruptedUploads[key] ?? 0, count) }
        }
    }
    /** Said once, beside the composer the uploads were in, so the message does not go without them unnoticed. */
    private func noteInterruptedUploads() {
        guard !interruptedUploads.isEmpty else { return }
        for (key, count) in interruptedUploads where attachTrays[key]?.note == nil {
            attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachments.interruptedWords(count)
        }
        interruptedUploads = [:]
    }
    private func closeBodyWindow(_ lease: BodyLease, current: UUID) {
        guard current == generation, bodyLease?.sameWindow(as: lease) == true else { return }
#if LATCH_SCREENS
        PhoneLive.connectionCheckpoint(.windowClosed, leaseValid: lease.valid, connected: connected)
#endif
        // In the background nothing signs: the return reopens it (Face ID off) or offers 查看 (Face ID on).
        let foreground = !hold.holding && UIApplication.shared.applicationState != .background
        let willReopen = PhoneReturnRetention.reopensAfterExpiry(faceID: PhoneFaceID.isOn, foreground: foreground)
            && !PhonePush.shared.hasPendingTarget(for: selectedHost?.id, in: hosts)
            && (lastReopen.map { $0.duration(to: .now) >= .seconds(60) } ?? true)
            && (sessionId != nil || tab == .agents || workItemsShown)
        bodyLease = nil; pendingLoadedLease = nil; expiryTask?.cancel(); renewalTask?.cancel(); renewalTask = nil; clearPrivateContent(); if verifiedUntil != nil { verifiedUntil = nil }
        eventTask?.cancel(); eventTask = nil; streamSessionId = nil; streamTransport = nil; streamHasLease = false
        if willReopen {
            startReopenContent(current)
        } else {
            // Nothing reopens it now: the expired token and the bodies read under it leave memory too.
            if let workspace { Task { await workspace.invalidateContentWindow(lease) } }
            startEvents()
        }
    }
    /** Starts automatic content reopen once per transition; resets `reopeningContent` cleanly even when skipped or cancelled. */
    private func startReopenContent(_ current: UUID) {
        guard reopenContentTask == nil else { return }
        reopeningContent = true
        reopenContentTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.generation == current {
                    self.reopenContentTask = nil
                    self.reopeningContent = false
                }
            }
            await self?.reopenContent(current)
        }
    }
    /** What was on screen when its window ran out comes back without a tap; nothing asks the person. */
    private func reopenContent(_ current: UUID) async {
        guard current == generation, transportReady, verifiedUntil == nil, !verifying else { return }
        if let lastReopen, lastReopen.duration(to: .now) < .seconds(60) { return }
        lastReopen = .now
        if tab == .code, workItemsShown { await openWorkWindow(); return }
        let selectedTab = tab, selectedPath = agentPath, selected = sessionId, reading = contentGeneration
        let target: PhoneContentReopen = tab == .agents ? .agents(sessionId: agentPath.isEmpty ? nil : selected)
            : selected.map(PhoneContentReopen.session) ?? .none
        func stillReading() -> Bool {
            current == generation && connected && tab == selectedTab && agentPath == selectedPath
                && sessionId == selected && contentGeneration == reading && !PhoneFaceID.isOn
        }
        do {
            try await PhoneUnlock.reopenContent(target, faceID: PhoneFaceID.isOn, current: stillReading,
                verify: { try await self.ensureVerified() }, refreshPrivate: { await self.refresh() },
                openSession: { await self.openSession($0) })
        } catch {
            guard stillReading(), !(error is CancellationError) else { return }
            if !wentAway(error) { report(error, retry: { @MainActor [weak self] in await self?.reopenContent(current) }, connection: true) }
        }
    }
    /** Selection changes withdraw App candidates immediately; the old handles can only close their own Core reader. */
    func clearBodyReading() {
        earlierRequest = UUID()
        if earlier != nil { replaceEarlier(nil) }
        if history.state != .idle { history.state = .idle }
        if fullText != nil { fullText = nil }
        clearPrefetchedEarlier()
        conversationPrefetcher.cancelAll()
        let previous = bodyRead, opening = bodyOpening
        bodyRead = nil; bodyOpening = nil; streamSessionId = nil
        previous?.cancelPending(); opening?.task.cancel()
        if let previous { Task { await previous.workspace.endBody(previous.reading) } }
        if let opening { Task { if let reading = try? await opening.task.value { await opening.workspace.endBody(reading) } } }
    }
    private func bodyIntentIsCurrent(_ value: PhoneBodyRead) -> Bool {
        bodyRead === value && generation == value.host && contentGeneration == value.selection
            && privateSnapshot.accepts(value.content) && sessionId == value.session
            && bodyLease?.sameWindow(as: value.lease) == true
    }
    private func bodyIsCurrent(_ value: PhoneBodyRead) -> Bool { bodyIntentIsCurrent(value) && value.lease.valid }
    private func bodyContext(_ selected: String, workspace: NativeWorkspace) async throws -> PhoneBodyRead {
        guard sessionId == selected, let lease = bodyLease, lease.valid else { throw NativeFailure.expired }
        if let bodyRead, bodyIsCurrent(bodyRead), bodyRead.workspace === workspace { return bodyRead }
        let host = generation, selection = contentGeneration, content = privateSnapshot.epoch
        let opening: (id: UUID, host: UUID, selection: UUID, content: UUID, session: String, lease: BodyLease, workspace: NativeWorkspace, task: Task<NativeBodyReading, Error>)
        if let existing = bodyOpening, existing.host == host, existing.selection == selection,
           existing.content == content, existing.session == selected, existing.workspace === workspace, existing.lease.sameWindow(as: lease) {
            opening = existing
        } else {
            clearBodyReading()
            opening = (UUID(), host, selection, content, selected, lease, workspace, Task { try await workspace.beginBody(selected) })
            bodyOpening = opening
        }
        do {
            let reading = try await opening.task.value
            if let bodyRead, bodyRead.id == opening.id, bodyIsCurrent(bodyRead) { return bodyRead }
            guard bodyOpening?.id == opening.id, generation == host, contentGeneration == selection,
                  privateSnapshot.accepts(content), sessionId == selected, lease.valid, bodyLease?.sameWindow(as: lease) == true else {
                await workspace.endBody(reading); throw CancellationError()
            }
            let value = PhoneBodyRead(id: opening.id, workspace: workspace, reading: reading,
                host: host, selection: selection, content: content, session: selected, lease: lease)
            bodyRead = value; bodyOpening = nil
            if projectListConfirmed, let seed = try? await workspace.currentCheckpointOffer(for: reading), bodyIsCurrent(value) {
                _ = try? await publishBody(seed, context: value)
            }
            return value
        } catch {
            if bodyOpening?.id == opening.id { bodyOpening = nil }
            throw error
        }
    }
    @discardableResult private func publishBody(_ update: NativeBodyUpdate, context: PhoneBodyRead) async throws -> Bool {
        guard let receipt = context.reading.publication.apply(update, to: { value in
            guard self.bodyIsCurrent(context) else { return false }
            if let checkpoint = value.checkpoint {
                guard self.adoptSnapshot(checkpoint, captured: context.content, windowOpen: context.lease.valid) else { return false }
                // Adopting changed scopes takes content down synchronously, before the body's assignment.
                guard self.bodyIsCurrent(context) else { return false }
            }
            if let detail = value.detail {
                self.showPublishedDetail(detail, session: context.session)
                self.noteAwayCatchUp(detail, session: context.session)
            }
            return true
        }) else { return false }
        try await context.workspace.applied(receipt)
        timeline.recordOnce(.bodyLive)
        return bodyIsCurrent(context)
    }
    private var lastVolatileSummaryProjectionAt: ContinuousClock.Instant?
    private var deferredSummarySession: String?

    /** Flushes any deferred timestamp-only summary projection when leaving the open session. */
    func flushDeferredSummaryProjectionIfNeeded() {
        let session = deferredSummarySession
        deferredSummarySession = nil
        lastVolatileSummaryProjectionAt = nil
        if let session, session == sessionId,
           let next = PhoneSessions.projectedCurrentSummary(snapshot: snapshot, detail: freshestDetail, sessionId: session, cached: detailCached) {
            snapshot = next
        }
    }

    /**
     * True when two summaries for the same running task differ only in transient in-run telemetry (`updatedAt`, `usage`,
     * and `live` activity/tool/timestamp ticks) without changing status, runId, shelf placement, title, or attention state.
     */
    private static func isVolatileRunningSummaryChange(from before: NativeJSON, to after: NativeJSON) -> Bool {
        guard case let .object(a) = before, case let .object(b) = after,
              a["status"]?.string == "running", b["status"]?.string == "running" else { return false }
        let volatileTop: Set<String> = ["updatedAt", "usage", "live"]
        for (key, lhs) in a where !volatileTop.contains(key) {
            if b[key] != lhs { return false }
        }
        for key in b.keys where !volatileTop.contains(key) && a[key] == nil { return false }
        guard case let .object(la) = a["live"], case let .object(lb) = b["live"] else { return false }
        // If an unrecognized request is present, `lastEventAt` clears `stuckOnRequest`: project immediately.
        if (la["unrecognized"] != nil && la["unrecognized"] != .null)
            || (lb["unrecognized"] != nil && lb["unrecognized"] != .null) { return false }
        let volatileLive: Set<String> = ["lastEventAt", "lastOutputAt", "activity", "toolName", "title", "silent"]
        for (key, lhs) in la where !volatileLive.contains(key) {
            if lb[key] != lhs { return false }
        }
        for key in lb.keys where !volatileLive.contains(key) && la[key] == nil { return false }
        return true
    }

    /** What an accepted body publication changes: the detail, the list row it projects, attention and the Host's clock. */
    private func showPublishedDetail(_ detail: NativeJSON, session: String) {
        timeline.recordOnce(.bodyVisible)
        // A prefetched body, or one a 304 confirmed, still carries the time it was first read (`NativeHostClock`).
        if let time = PhoneTime.parse(detail["sync"]["hostTime"]) { hostClock.observe(hostTime: time) }
        // Pure streaming text/reasoning delta: update only the leaf `@Observable` overlay so the full
        // conversation tree, PromptComposer, AgentChat, and settled TurnViews do 0 body evaluations.
        if !detailCached, self.detail["summary"]["id"].string == session,
           PhoneConversation.isBodyOnlyChange(from: freshestDetail, to: detail) {
            liveStream.sync(session: session, detail: detail)
            cacheSessionBody(detail, for: session)
            noteHeard()
            return
        }
        // Output of a running tool arrives every few frames and redraws the whole conversation: show it a few times a
        // second. Everything that reads the newest body already has it, and any other change publishes at once.
        if !detailCached, self.detail["summary"]["id"].string == session, let last = lastDetailPublishedAt,
           case let wait = Self.runningOutputPace - last.duration(to: .now), wait > .zero,
           PhoneConversation.isRunningOutputChange(from: freshestDetail, to: detail) {
            liveStream.sync(session: session, detail: detail)
            cacheSessionBody(detail, for: session)
            reconcilePendingWrites(with: detail, session: session)
            noteHeard()
            scheduleRunningOutputFlush(after: wait, session: session)
            return
        }
        publishDetail(detail, session: session)
        reconcilePendingWrites(with: detail, session: session)
        noteHeard()
    }
    /** One trailing publication of the newest body. Taking content down replaces `detail`, which cancels it. */
    private func scheduleRunningOutputFlush(after wait: Duration, session: String) {
        guard runningOutputFlush == nil else { return }
        runningOutputFlush = Task { [weak self] in
            do { try await Task.sleep(for: wait) } catch { return }
            guard let self, !Task.isCancelled else { return }
            self.runningOutputFlush = nil
            guard self.sessionId == session, !self.detailCached, self.hasContentWindow,
                  self.detail["summary"]["id"].string == session else { return }
            self.publishDetail(self.freshestDetail, session: session)
        }
    }
    private func publishDetail(_ detail: NativeJSON, session: String) {
        // What was loaded above the window stays through a new read of it, re-keyed by absolute index.
        if let held = earlier {
            history.earlier = held.carried(from: freshestDetail, into: detail)
        }
        self.detail = detail
        cacheSessionBody(detail, for: session)
        conversationPrefetcher.warmTailIfSettled(turns: history.transcript.turns, session: session, model: self)
        // Defer transient in-run telemetry projections so tool bursts do not clone `tasks` and wipe global caches on every step.
        let now = ContinuousClock.now
        let isTransientRunningTick: Bool = {
            guard let existing = snapshot["tasks"].array.first(where: { $0["id"].string == session }) else { return false }
            return Self.isVolatileRunningSummaryChange(from: existing, to: detail["summary"])
        }()
        if isTransientRunningTick,
           let last = lastVolatileSummaryProjectionAt, last.duration(to: now) < .seconds(4) {
            deferredSummarySession = session
        } else {
            deferredSummarySession = nil
            if let projected = PhoneSessions.projectedCurrentSummary(snapshot: snapshot, detail: detail, sessionId: session, cached: false) {
                lastVolatileSummaryProjectionAt = now
                snapshot = projected
                updateQuestionAttention()
            }
        }
    }
    /**
     * Settles unknown pending writes automatically when live Host session detail provides direct evidence of completion:
     * exact `requestId` in `detail["messages"]` for prompts, or `questionId` no longer `pending` in `detail["questions"]`.
     * Never auto-settles approvals or writes without Host evidence.
     */
    private func reconcilePendingWrites(with detail: NativeJSON, session: String) {
        guard !detailCached, hasContentWindow, let workspace, !writesAwaitingConfirmation.isEmpty else { return }
        let current = generation, window = privateSnapshot.epoch
        for write in writesAwaitingConfirmation where !settlingPendingIds.contains(write.requestId) {
            let deliveredPrompt = PhonePending.delivered(write, detail: detail)
            let answeredQuestion = !deliveredPrompt && PhonePending.questionAnswered(write, detail: detail)
            guard deliveredPrompt || answeredQuestion else { continue }
            let requestId = write.requestId
            let questionId = PhonePending.questionAnswerTarget(write)?.questionId
            settlingPendingIds.insert(requestId)
            Task { @MainActor [weak self] in
                defer { self?.settlingPendingIds.remove(requestId) }
                guard let self, self.generation == current, self.privateSnapshot.accepts(window),
                      self.pending.contains(where: { $0.requestId == requestId }) else { return }
                do {
                    try await workspace.settlePending(requestId)
                    guard self.generation == current, self.privateSnapshot.accepts(window) else { return }
                    self.pending.removeAll { $0.requestId == requestId }
                    if deliveredPrompt {
                        self.clearing.remove(session)
                        self.inform("上次消息已送达")
                    } else {
                        if let questionId { self.questionDrafts.removeValue(forKey: questionId) }
                        self.inform("上次回答已生效")
                    }
                } catch {}
            }
        }
    }
    /** The Mac answered just now: 「上次确认」 moves on, at most every few seconds; a cached Host clock ahead of ours is replaced. */
    private func noteHeard() {
        let now = Date()
        if let last = lastConfirmed, abs(now.timeIntervalSince(last)) < 5 { return }
        lastConfirmed = now
        PhonePush.shared.noteHeard(self)
    }
    /** HTTP and stream candidates use one publication floor; a completed fetch is not consumption evidence. */
    @discardableResult func readSelectedBody(_ selected: String, workspace: NativeWorkspace) async throws -> Bool {
        let context = try await bodyContext(selected, workspace: workspace)
        guard !Task.isCancelled, bodyIsCurrent(context) else { throw CancellationError() }
        _ = try await publishBody(workspace.readBody(for: context.reading), context: context)
        return bodyIsCurrent(context)
    }
    /** A cached tail can be visible before the reader exists. It cannot authorize a history request. */
    var earlierPage: EarlierPage? {
        guard !detailCached, connected, let sessionId, detail["summary"]["id"].string == sessionId,
              let next = PhoneEarlierMessages.next(detail: detail, held: earlier) else { return nil }
        #if LATCH_SCREENS
        if staged {
            guard hasContentWindow, stagedEarlierRead != nil else { return nil }
            return EarlierPage(reader: contentGeneration, before: next.before, following: next.following)
        }
        #endif
        guard let context = bodyRead, bodyIsCurrent(context),
              PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: sessionId) else { return nil }
        return EarlierPage(reader: context.id, before: next.before, following: next.following)
    }

    typealias EarlierOffer = @MainActor ((NativeMessageRange) -> Bool) -> Bool
    #if LATCH_SCREENS
    /** A stage replaces only the network read; joining, prepending and anchoring stay the product's. */
    typealias EarlierRead = (_ before: Int, _ following: String?) async throws -> EarlierOffer
    var stagedEarlierRead: EarlierRead?
    #endif

    /** Keep one keyed task, including its completed offer. Cancellation never clears a newer reader's task. */
    func prefetchEarlier() {
        guard history.state == .idle, let page = earlierPage, earlierPrefetch?.page != page else { return }
        #if LATCH_SCREENS
        let isStaged = staged && stagedEarlierRead != nil
        #else
        let isStaged = false
        #endif
        let liveContext = bodyRead.flatMap { $0.id == page.reader ? $0 : nil }
        guard isStaged || liveContext != nil else { return }
        let session = sessionId
        clearPrefetchedEarlier()
        earlierPrefetch = (page, Task { [weak self] in
            let apply: EarlierOffer
            do {
                if let liveContext {
                    let offer = try await liveContext.workspace.readEarlier(for: liveContext.reading, before: page.before, following: page.following)
                    apply = { publish in offer.apply(to: publish) }
                } else {
                    guard let self else { return nil }
                    apply = try await self.readEarlier(page)
                }
            } catch {
                self?.handleEarlierAccessLoss(error, page: page)
                return nil
            }
            guard !Task.isCancelled, let self, self.earlierPage == page else { return nil }
            var extracted: [NativeJSON]?
            _ = apply { range in
                extracted = range.messages
                return true
            }
            if let extracted, let session {
                await self.conversationPrefetcher.warmMessagesBeforeCommit(extracted, session: session, model: self)
            }
            guard !Task.isCancelled, self.earlierPage == page else { return nil }
            return apply
        })
    }

    /** Expiry can invalidate the lease before the read throws. Only the same window may be withdrawn. */
    private func handleEarlierAccessLoss(_ error: Error, page: EarlierPage) {
        guard let context = bodyRead, context.id == page.reader, bodyIntentIsCurrent(context) else { return }
        if [NativeFailure.expired, .forbidden, .revoked].contains(error as? NativeFailure)
            || (error as? NativeReadFailure) == .bodyAccessChanged { clearPrivateContent() }
    }

    private func readEarlier(_ page: EarlierPage) async throws -> EarlierOffer {
        #if LATCH_SCREENS
        if staged, let stagedEarlierRead { return try await stagedEarlierRead(page.before, page.following) }
        #endif
        guard let context = bodyRead, context.id == page.reader else { throw CancellationError() }
        let offer = try await context.workspace.readEarlier(for: context.reading, before: page.before, following: page.following)
        return { publish in offer.apply(to: publish) }
    }

    func loadEarlierIfIdle(for session: String, filling: Bool = false) {
        guard sessionId == session, history.state == .idle, let page = earlierPage else { return }
        Task {
            guard earlierPage == page, history.state == .idle else { return }
            await loadEarlier(filling: filling)
        }
    }

    /** A live tail can advance mid-read. Recheck the exact join, then allow at most one fresh read. */
    func loadEarlier(filling: Bool = false) async {
        guard history.state != .loading, let initial = earlierPage else { return }
        let id = UUID()
        earlierRequest = id
        history.state = .loading
        defer {
            if earlierRequest == id, history.state == .loading { history.state = .idle }
        }
        do {
            for _ in 0...1 {
                guard let page = earlierPage, page.reader == initial.reader, !Task.isCancelled else { return }
                let apply: EarlierOffer
                var alreadyPrewarmed = false
                if let prefetch = earlierPrefetch, prefetch.page == page, let prefetchedApply = await prefetch.task.value {
                    apply = prefetchedApply
                    alreadyPrewarmed = true
                } else {
                    guard earlierRequest == id, !Task.isCancelled, let current = earlierPage, current.reader == initial.reader else { return }
                    if current != page { continue }
                    apply = try await readEarlier(page)
                }
                guard earlierRequest == id, !Task.isCancelled, let now = earlierPage, now.reader == initial.reader else { return }
                clearPrefetchedEarlier()
                if now != page { continue }
                if !alreadyPrewarmed, let session = sessionId {
                    var extracted: [NativeJSON]?
                    _ = apply { range in
                        extracted = range.messages
                        return true
                    }
                    if let extracted {
                        await conversationPrefetcher.warmMessagesBeforeCommit(extracted, session: session, model: self)
                    }
                    guard earlierRequest == id, !Task.isCancelled, let still = earlierPage, still.reader == initial.reader else { return }
                    if still != page { continue }
                }
                var stale = false
                let joined = apply { range in
                    if let window = PhoneConversation.messageWindow(detail), range.total < window.total {
                        stale = true
                        return false
                    }
                    guard let next = history.transcript.prepend(range, to: earlier, detail: detail) else { return false }
                    teamGraphsCache = nil
                    history.earlier = next
                    earlierPrepends += 1
                    return true
                }
                if joined {
                    history.state = .idle
                    if !filling { prefetchEarlier() }
                    return
                }
                if !stale { break }
            }
            history.state = .failed
        } catch {
            handleEarlierAccessLoss(error, page: initial)
            guard earlierRequest == id, !Task.isCancelled, !(error is CancellationError),
                  earlierPage?.reader == initial.reader else { return }
            clearPrefetchedEarlier()
            if (error as? NativeFailure) == .changedElsewhere { replaceEarlier(nil) }
            history.state = .failed
        }
    }
    /** Where a shown message sits in the whole session, for reading it by row. */
    func absoluteIndex(of messageId: String) -> Int? {
        let tail = detail["messages"].array, held = earlier?.messages ?? []
        guard let window = PhoneConversation.messageWindow(detail) else { return nil }
        if let position = tail.firstIndex(where: { $0["id"].string == messageId }) { return window.start + position }
        if let earlier, let position = held.firstIndex(where: { $0["id"].string == messageId }) { return earlier.start + position }
        return nil
    }
    /** One page of a field of a clipped message, for the sheet that shows it whole. Memory only. */
    func readFullText(index: Int, messageId: String, field: NativeTranscriptPage.Field, part: Int, version: String?) async throws -> NativeTranscriptPage? {
        #if LATCH_SCREENS
        if staged { return ScreensStage.fullText(index: index, messageId: messageId, field: field, part: part) }
        #endif
        guard let context = bodyRead, bodyIsCurrent(context) else { throw NativeFailure.expired }
        let offer = try await context.workspace.readTranscript(for: context.reading, index: index, messageId: messageId,
            field: field, part: part, version: version)
        var page: NativeTranscriptPage?
        _ = offer.apply { value in
            guard bodyIsCurrent(context), PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: context.session) else { return false }
            page = value
            return true
        }
        return page
    }
    private func queueBody(_ update: NativeBodyUpdate, context: PhoneBodyRead) {
        guard bodyIsCurrent(context) else { return }
        context.update = update
        guard context.publication == nil else { return }
        let pending = context.pendingGeneration
        context.publication = Task {
            defer { if context.pendingGeneration == pending { context.publication = nil } }
            do {
                while context.update != nil {
                    if let last = context.lastPublishedAt {
                        let wait = Duration.milliseconds(24) - last.duration(to: .now)
                        if wait > .zero {
                            try await Task.sleep(for: wait)
                        }
                    }
                    guard !Task.isCancelled, bodyIsCurrent(context), let update = context.update else { return }
                    context.update = nil
                    context.lastPublishedAt = .now
                    _ = try await publishBody(update, context: context)
                }
            } catch { if !Task.isCancelled, bodyIsCurrent(context) { report(error) } }
        }
    }
    private func queueBodyNotice(_ notice: NativeBodyNotice, context: PhoneBodyRead) {
        guard bodyIsCurrent(context) else { return }
        context.notice = notice
        guard context.metadata == nil else { return }
        let pending = context.pendingGeneration, source = context.sourceId
        context.metadata = Task {
            defer { if context.pendingGeneration == pending { context.metadata = nil } }
            do {
                while var notice = context.notice {
                    context.notice = nil
                    // A long session comes back whole for each live update: at most once a second, the newest notice.
                    if self.detail["messageWindow"] != .null, let last = context.windowRead,
                       case let wait = Duration.seconds(1) - last.duration(to: .now), wait > .zero {
                        let delay = Task { try await Task.sleep(for: wait) }
                        context.noticeDelay = delay
                        _ = await delay.result
                        guard !Task.isCancelled, context.pendingGeneration == pending else { return }
                        context.noticeDelay = nil
                        if let newer = context.notice { notice = newer; context.notice = nil }
                    }
                    context.windowRead = .now
                    let update = try await PhoneUnlock.retryBodyRead(current: {
                        !Task.isCancelled && self.bodyIsCurrent(context) && context.pendingGeneration == pending && context.sourceId == source
                    }) { try await context.workspace.readPendingBody(for: context.reading, after: notice) }
                    guard !Task.isCancelled, bodyIsCurrent(context) else { return }
                    guard let update else { context.windowRead = nil; continue }
                    _ = try await publishBody(update, context: context)
                    await refreshControlPending()
                }
            } catch { if !Task.isCancelled { await failBodyRead(error, context: context, source: source) } }
        }
    }
    /** A failed metadata read cannot leave an unconsumed barrier waiting for another event. */
    private func failBodyRead(_ error: Error, context: PhoneBodyRead, source: UUID) async {
        guard bodyIsCurrent(context), context.sourceId == source, let stream = context.source else { return }
        context.readFailure = (error as? NativeReadFailure) == .failed ? NativeFailure.unavailable : error
        await stream.cancel()
    }
    private func recoverBodyAccess(_ context: PhoneBodyRead, stream streamId: UUID) async {
        guard bodyIsCurrent(context), streamGeneration == streamId else { return }
        let host = generation, selected = context.session, repaired = context.repaired
        // A validated access checkpoint withdrew this reader. Hide its content before any recovery await.
        clearPrivateContent()
        var reading = contentGeneration, content = privateSnapshot.epoch
        do {
            let value = try await context.workspace.listCheckpoint()
            guard generation == host, streamGeneration == streamId, sessionId == selected,
                  contentGeneration == reading, privateSnapshot.accepts(content) else { return }
            try context.lease.requireValid()
            guard bodyLease?.sameWindow(as: context.lease) == true else { return }
            adoptSnapshot(value, captured: content, windowOpen: true)
            reading = contentGeneration; content = privateSnapshot.epoch
            guard PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: selected) else { detailFailed = selected; return }
            let next = try await bodyContext(selected, workspace: context.workspace)
            next.repaired = repaired
            let update = try await context.workspace.readBody(for: next.reading)
            _ = try await publishBody(update, context: next)
            if bodyIsCurrent(next) { startEvents(forceRestart: true) }
        } catch {
            guard generation == host, streamGeneration == streamId, sessionId == selected,
                  contentGeneration == reading, privateSnapshot.accepts(content), !Task.isCancelled else { return }
            detailFailed = selected; report(error)
        }
    }
    @discardableResult func refresh(includeSelectedBody: Bool = true) async -> Bool {
        // In the background the kept window opens nothing new; the return rechecks it first. A wake (a push) that finds
        // the data locked takes everything down then, without waiting for the return.
        if hold.holding, protectedDataLocked || !UIApplication.shared.isProtectedDataAvailable { lock(); return false }
        guard let workspace, !restoringTransport, !hold.holding else { return false }
        if !includeSelectedBody, let transport = installedTransport, transport.valid {
            let windowEpoch = privateSnapshot.epoch
            if let existing = inflightListRefresh, existing.transport === transport, existing.windowEpoch == windowEpoch {
                return await existing.task.value
            }
            let task = Task { @MainActor [weak self] () -> Bool in
                guard let self, !Task.isCancelled else { return false }
                return await self.performRefresh(workspace: workspace, includeSelectedBody: false)
            }
            inflightListRefresh = (transport, windowEpoch, task)
            let result = await task.value
            if inflightListRefresh?.task == task { inflightListRefresh = nil }
            return result
        }
        return await performRefresh(workspace: workspace, includeSelectedBody: includeSelectedBody)
    }
    private func performRefresh(workspace: NativeWorkspace, includeSelectedBody: Bool) async -> Bool {
        let current = generation, selected = sessionId, transport = installedTransport, heldSince = backgroundedAt
        func sameConnection() -> Bool {
            !Task.isCancelled && !hold.holding && backgroundedAt == heldSince && generation == current
                && !restoringTransport && installedTransport === transport && transport?.valid != false
        }
        var reading = privateSnapshot.epoch
        do {
            let lease = await workspace.lease()
            guard sameConnection() else { return false }
            if let lease { try bindBodyLease(lease, current: current) }
            else {
                if let bodyLease { closeBodyWindow(bodyLease, current: current) }
                else if verifiedUntil != nil { clearPrivateContent() }
                else { detail = .null; pending = []; PreviewFiles.clear(); clearAttachments() }
                if verifiedUntil != nil { verifiedUntil = nil }
            }
            reading = privateSnapshot.epoch
            let value = try await workspace.listCheckpoint()
            guard sameConnection() else { return false }
            guard privateSnapshot.accepts(reading) else { return true }
            adoptSnapshot(value, captured: reading, windowOpen: lease?.valid == true)
            await refreshControlPending()
            guard sameConnection(), privateSnapshot.accepts(reading) else { return false }
            if includeSelectedBody, !waitingForSessionList, let selected, lease?.valid == true {
                // Metadata just succeeded. Let an isolated body timeout recover on this same session and lease.
                let body = contentGeneration
                func stillSelected() -> Bool {
                    sameConnection() && sessionId == selected && contentGeneration == body && lease?.valid == true
                        && privateSnapshot.accepts(reading)
                }
                do {
                    let applied = try await PhoneUnlock.retryBodyRead(current: stillSelected) {
                        try await readSelectedBody(selected, workspace: workspace)
                    }
                    guard applied, stillSelected() else { return false }
                } catch where !stillSelected() {
                    // The old body may fail after the user opens a different session on the same connection.
                    return false
                }
            }
            return true
        } catch {
            guard sameConnection(), privateSnapshot.accepts(reading), !Task.isCancelled, !(error is CancellationError) else { return false }
            if wentAway(error) {
                if let transport { recoverTransport(on: transport) }
            } else {
                report(error, retry: { @MainActor [weak self] in _ = await self?.refresh() }, connection: true)
                if selected == sessionId, detail == .null, verifiedUntil != nil { detailFailed = selected }
            }
            return false
        }
    }
    /** A read that never came back says only that the Mac is out of reach, in the words of a request or of the connection. */
    static func outOfReach(_ failure: Error) -> Bool {
        [NativeFailure.unavailable, .resultUnknown].contains(failure as? NativeFailure)
    }
    /** Only a failed connection or a current list/stream probe starts recovery. Individual reads can fail on their own. */
    @discardableResult func wentAway(_ failure: Error) -> Bool {
        guard Self.outOfReach(failure) else { return false }
#if LATCH_SCREENS
        PhoneLive.connectionCheckpoint(.readUnavailable, leaseValid: bodyLease?.valid == true, connected: connected)
#endif
        return true
    }
    /** True when the active SSE event task is bound to `id`'s live body reading. */
    func hasLiveBodyStream(for id: String) -> Bool {
        guard sessionId == id, eventTask != nil, streamSessionId == id else { return false }
        if let bodyRead, bodyIsCurrent(bodyRead) { return true }
        if let bodyOpening, bodyOpening.session == id, bodyOpening.host == generation,
           bodyOpening.selection == contentGeneration, privateSnapshot.accepts(bodyOpening.content),
           bodyLease?.sameWindow(as: bodyOpening.lease) == true, bodyOpening.lease.valid {
            return true
        }
        return false
    }

    /**
     * True when `id` still needs `openSession` to fetch live content and bind its body SSE stream.
     * Catches Frame-0 cache hydration (`selectAgent`) where `sessionId` was pre-assigned before `openSession` ran.
     */
    func needsOpenSession(_ id: String) -> Bool {
        PhoneAgentChat.needsSessionOpen(
            target: id,
            sessionId: sessionId,
            openingSessionId: openingSessionId,
            detailSessionId: detail["summary"]["id"].string,
            detailCached: detailCached,
            hasLiveBodyStream: hasLiveBodyStream(for: id)
        )
    }

    func startEvents(listOnly: Bool = false, forceRestart: Bool = false) {
        guard let workspace, let transport = installedTransport, !hold.holding, !restoringTransport else {
            eventTask?.cancel(); eventTask = nil
            bodyRead?.cancelPending()
            refreshTask?.cancel(); refreshTask = nil; refreshId = nil; pendingEvent = nil
            streamGeneration = UUID()
            streamSessionId = nil; streamTransport = nil; streamHasLease = false
            return
        }
        let current = generation
        let selected = !listOnly && verifiedUntil != nil && !waitingForSessionList ? sessionId : nil
        let targetHasLease = bodyLease?.valid == true
        // Keep an already-running equivalent stream intact instead of cancelling & reopening the same HTTP/2 SSE stream.
        if !forceRestart, let existing = eventTask, !existing.isCancelled,
           streamTransport === transport, streamSessionId == selected, streamHasLease == targetHasLease {
            if selected == nil { return }
            if let bodyRead, bodyRead.session == selected, bodyIsCurrent(bodyRead) { return }
        }
        eventTask?.cancel()
        bodyRead?.cancelPending()
        refreshTask?.cancel(); refreshTask = nil; refreshId = nil; pendingEvent = nil; lastEventRefreshAt = nil
        streamGeneration = UUID()
        let streamId = streamGeneration
        streamSessionId = selected
        streamTransport = transport
        streamHasLease = targetHasLease
        eventTask = Task {
            defer {
                if self.streamGeneration == streamId {
                    self.eventTask = nil
                    self.streamSessionId = nil
                    self.streamTransport = nil
                    self.streamHasLease = false
                }
            }
            var streamLease: BodyLease?
            var selectedBody: PhoneBodyRead?
            let openedAt = ContinuousClock.now
            do {
                // The Host offers metadata snapshots without a body window, never an unverified SSE stream.
                streamLease = await workspace.lease()
                if streamLease == nil {
                    self.streamSessionId = nil
                    self.streamHasLease = false
                    while !Task.isCancelled, generation == current, streamGeneration == streamId {
                        let pollInterval: Duration = activePathKind == .relay && paddingMode == .adaptive ? .seconds(35) : .seconds(15)
                        try await Task.sleep(for: pollInterval)
                        guard !Task.isCancelled, generation == current, streamGeneration == streamId else { return }
                        let ok = await refresh(includeSelectedBody: false)
                        guard !Task.isCancelled, generation == current, streamGeneration == streamId,
                              installedTransport === transport, transport.valid, !restoringTransport, !hold.holding else { return }
                        if !ok { continue }
                    }
                    return
                }
                self.streamHasLease = true
                if let selected {
                    let context = try await bodyContext(selected, workspace: workspace)
                    selectedBody = context
                    guard !Task.isCancelled, generation == current, streamGeneration == streamId else { return }
                    try await consumeBodyEvents(context, stream: streamId, openedAt: openedAt)
                    return
                }
                let stream = try await workspace.events(sessionId: selected, expectedLease: streamLease)
                defer { Task { await stream.cancel() } }
                for try await event in stream.events {
                    guard !Task.isCancelled, generation == current, streamGeneration == streamId else { return }
                    if let payload = try await workspace.acceptEvent(event, from: stream, sessionId: selected) {
                        timeline.recordOnce(.firstEvent)
                        if event.type == "heartbeat" || openedAt.duration(to: .now) >= .seconds(15) { eventRetryAttempt = 0 }
                        if event.type == "heartbeat" || event.type == "resumed" {
                            // Neither control frame changes the list. Its cursor moves on only once nothing before it
                            // waits to be applied; otherwise the next event's acknowledgement covers it.
                            noteHeard()
                            if pendingEvent == nil, refreshTask == nil, let applied = snapshot["revision"].integer {
                                try? await workspace.acknowledge(event, from: stream, sessionId: selected, appliedRevision: applied)
                            }
                            continue
                        }
                        if event.type == "host-state" { hostNotice = PhoneHostNotice.parse(payload) }
                        if event.type == "tasks-invalidated", selected == nil,
                           case let .object(liveObj) = payload["roomLive"],
                           let roomId = liveObj["roomId"]?.string,
                           PhoneAgentRooms.validRoomId(roomId),
                           let liveRev = liveObj["liveRevision"]?.integer {
                            noteHeard()
                            roomLive.advance(roomId: roomId, to: Int(liveRev))
                            if pendingEvent == nil, refreshTask == nil, let applied = snapshot["revision"].integer {
                                try? await workspace.acknowledge(event, from: stream, sessionId: nil, appliedRevision: applied)
                            }
                            continue
                        }
                        if event.type == "refresh", payload != .null {
                            scheduleBookRefresh(
                                hint: payload["discoveryEpoch"].string,
                                directoryHint: payload["directoryEpoch"].string,
                                relayHint: payload["relayEpoch"].string,
                                force: shouldForceBookRefresh(for: selectedHost)
                            )
                            // Skip a duplicate HTTP snapshot round-trip when the stream's opening `refresh` matches a live,
                            // complete, window-consistent checkpoint we already displayed.
                            if selected == nil,
                               !payload["resumeRequired"].bool,
                               let eventInstance = payload["instanceId"].string,
                               let eventRev = payload["revision"].integer,
                               eventInstance == snapshot["instanceId"].string,
                               let currentRev = snapshot["revision"].integer,
                               currentRev >= eventRev,
                               snapshot["tasksComplete"].bool,
                               projectListConfirmed,
                               (!hasContentWindow || privateSnapshot.confirmed || openingAgentsFor == current) {
                                noteHeard()
                                if pendingEvent == nil, refreshTask == nil {
                                    try? await workspace.acknowledge(event, from: stream, sessionId: nil, appliedRevision: currentRev)
                                }
                                continue
                            }
                        }
                        pendingEvent = (event, stream, selected, payload)
                        scheduleEventRefresh(workspace: workspace, generation: current, stream: streamId)
                    }
                }
            } catch {
                guard !Task.isCancelled, generation == current, streamGeneration == streamId,
                      installedTransport === transport, transport.valid else { return }
                if let selectedBody, !bodyIntentIsCurrent(selectedBody) { return }
                selectedBody?.cancelPending()
                if (error as? NativeReadFailure) == .bodyAccessChanged, let selectedBody {
                    await recoverBodyAccess(selectedBody, stream: streamId); return
                }
                if selectedBody?.repaired == true, (error as? NativeFailure) == .invalidRecord {
                    report(error); return
                }
#if LATCH_SCREENS
                PhoneLive.connectionCheckpoint((error as? NativeFailure) == .expired ? .streamExpired
                    : (error as? NativeFailure) == .unavailable ? .streamUnavailable : .streamOther,
                    leaseValid: streamLease?.valid == true, connected: connected)
#endif
                let reading = privateSnapshot.epoch
                guard let recovery = await PhoneUnlock.recoverStream(error, current: {
                    !Task.isCancelled && self.generation == current && self.streamGeneration == streamId && self.privateSnapshot.accepts(reading)
                        && self.installedTransport === transport && transport.valid
                }, isConnectionAlive: {
                    await workspace.hasActiveConnection()
                }, readCheckpoint: { try await workspace.listCheckpoint() }) else { return }
                if recovery.action == .eventOverflow {
                    try? await workspace.forgetCursor(sessionId: selected)
                    if selectedBody?.repaired == true {
                        eventRetryAttempt = min(eventRetryAttempt + 1, 6)
                        let delay = min(15.0, 0.5 * pow(2, Double(eventRetryAttempt - 1)))
                        do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                        guard !Task.isCancelled, generation == current, streamGeneration == streamId,
                              installedTransport === transport, transport.valid else { return }
                    }
                    if await refresh() {
                        if let selected, bodyLease?.valid == true, selectedBody?.repaired == true {
                            _ = try? await readSelectedBody(selected, workspace: workspace)
                        }
                        startEvents(forceRestart: true)
                    }
                    return
                }
                if recovery.action == .contentExpired, let streamLease {
                    await workspace.invalidateContentWindow(streamLease)
                    guard !Task.isCancelled, generation == current, streamGeneration == streamId else { return }
                    closeBodyWindow(streamLease, current: current)
                    return
                }
                if recovery.action == .retryEvents, let value = recovery.snapshot {
#if LATCH_SCREENS
                    PhoneLive.connectionCheckpoint(.metadataConfirmed, leaseValid: bodyLease?.valid == true, connected: connected)
#endif
                    adoptSnapshot(value, captured: reading, windowOpen: bodyLease?.valid == true)
                    if !connected { connected = true }
                    status = "已连接"
                    if let streamLease, !streamLease.valid, bodyLease?.sameWindow(as: streamLease) == true {
                        closeBodyWindow(streamLease, current: current)
                        return
                    }
                    eventRetryAttempt = min(eventRetryAttempt + 1, 7)
                    let delay = min(30.0, 0.5 * pow(2, Double(eventRetryAttempt - 1)))
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                    guard !Task.isCancelled, generation == current, streamGeneration == streamId else { return }
                    startEvents(forceRestart: true)
                    return
                }
#if LATCH_SCREENS
                PhoneLive.connectionCheckpoint(.reconnectRequired, leaseValid: bodyLease?.valid == true, connected: connected)
#endif
                recoverTransport(on: transport)
            }
        }
    }
    private func consumeBodyEvents(_ context: PhoneBodyRead, stream streamId: UUID, openedAt: ContinuousClock.Instant) async throws {
        var repairing = false
        while !Task.isCancelled, bodyIsCurrent(context), streamGeneration == streamId {
            let source = try await context.workspace.events(for: context.reading, incremental: !context.repaired,
                messages: !context.repaired, resume: repairing ? .repair : .ifApplied)
            let sourceId = UUID()
            context.sourceId = sourceId; context.source = source; context.readFailure = nil
            defer {
                if context.sourceId == sourceId { context.source = nil }
                Task { await source.cancel() }
            }
            var repair = false
            do {
                for try await event in source.events {
                    guard !Task.isCancelled, bodyIsCurrent(context), streamGeneration == streamId else { return }
                    let result = try await context.workspace.receiveForDisplay(event, from: source, for: context.reading)
                    guard !Task.isCancelled, bodyIsCurrent(context), streamGeneration == streamId else { return }
                    timeline.recordOnce(.firstEvent); timeline.recordOnce(.bodyLive)
                    if event.type == "heartbeat" || openedAt.duration(to: .now) >= .seconds(15) { eventRetryAttempt = 0 }
                    if event.type == "heartbeat" { noteHeard() }
                    // The replay after the applied cursor is over: what arrives from here on is not 「新」 since leaving.
                    if event.type == "heartbeat" || event.type == "resumed",
                       context.publication == nil, context.update == nil,
                       context.metadata == nil, context.notice == nil { awayMark = nil }
                    switch result.event {
                    case let .update(update): queueBody(update, context: context)
                    case let .notice(notice):
                        let payload = notice.payload
                        if payload["resumeRequired"].bool { try await context.workspace.forgetCursor(sessionId: context.session) }
                        scheduleBookRefresh(
                            hint: payload["discoveryEpoch"].string,
                            directoryHint: payload["directoryEpoch"].string,
                            relayHint: payload["relayEpoch"].string,
                            force: shouldForceBookRefresh(for: selectedHost)
                        )
                        queueBodyNotice(notice, context: context)
                    case let .hostState(value): hostNotice = value.decoded.flatMap(PhoneHostNotice.parse) ?? PhoneHostNotice.parse(value.data)
                    case .ignore: break
                    case let .repair(diagnostic):
#if LATCH_SCREENS
                        PhoneLive.bodyRepairCheckpoint(diagnostic)
#endif
                        repair = true
                    }
                    if repair { break }
                    if result.shouldDrain {
                        // Backpressure at the reader, before a ninth frame can force a full recovery.
                        context.windowRead = nil
                        context.noticeDelay?.cancel()
                        await context.publication?.value
                        await context.metadata?.value
                    }
                }
            } catch {
                let failure = context.readFailure ?? error
                if context.readFailure == nil, (failure as? NativeFailure) == .unavailable, !Task.isCancelled {
                    try await context.workspace.checkBodyReading(context.reading)
                }
                guard !context.repaired, [NativeFailure.invalidRecord, .eventOverflow].contains(failure as? NativeFailure) else { throw failure }
#if LATCH_SCREENS
                PhoneLive.connectionCheckpoint(context.readFailure != nil ? .bodyReadRepair
                    : (failure as? NativeFailure) == .eventOverflow ? .eventBufferRepair : .eventRecordRepair,
                    leaseValid: context.lease.valid, connected: connected)
#endif
                repair = true
            }
            guard !Task.isCancelled, bodyIsCurrent(context), streamGeneration == streamId else { return }
            if !repair {
                if let failure = context.readFailure { throw failure }
                try await context.workspace.checkBodyReading(context.reading)
                throw NativeFailure.unavailable
            }
            guard !context.repaired else { throw NativeFailure.invalidRecord }
            context.repaired = true; context.cancelPending()
            await source.cancel()
            guard !Task.isCancelled, bodyIsCurrent(context), streamGeneration == streamId else { return }
            // The fresh stream's initial refresh drives one snapshot + body read, like every other checkpoint.
            repairing = true
        }
    }
    /** The first event after a quiet spell waits 25 ms; a burst waits out the floor, unless the Host asks for a new checkpoint. */
    private func waitForEventRefresh() async throws {
        if pendingEvent?.3["resumeRequired"].bool != true, let last = lastEventRefreshAt,
           case let wait = Self.eventRefreshFloor - .milliseconds(25) - last.duration(to: .now), wait > .zero {
            let delay = Task { try await Task.sleep(for: wait) }
            eventRefreshDelay = delay
            // A cancelled refresh must end at once: while it lives, `scheduleEventRefresh` starts no other.
            _ = await withTaskCancellationHandler { await delay.result } onCancel: { delay.cancel() }
            if eventRefreshDelay == delay { eventRefreshDelay = nil }
        }
        try await Task.sleep(for: .milliseconds(25))
    }
    private func scheduleEventRefresh(workspace: NativeWorkspace, generation current: UUID, stream streamId: UUID) {
        if pendingEvent?.3["resumeRequired"].bool == true { eventRefreshDelay?.cancel() }
        guard refreshTask == nil else { return }
        let id = UUID(); refreshId = id
        refreshTask = Task {
            defer { if refreshId == id { refreshId = nil; refreshTask = nil } }
            do {
                while pendingEvent != nil {
                    try await waitForEventRefresh()
                    guard current == generation, streamGeneration == streamId, let (event, source, selected, value) = pendingEvent else { return }
                    pendingEvent = nil
                    if value["resumeRequired"].bool { try await workspace.forgetCursor(sessionId: selected) }
                    lastEventRefreshAt = .now
                    guard await refresh(includeSelectedBody: selected != nil), current == generation, streamGeneration == streamId else { return }
                    let applied = selected == nil ? snapshot["revision"].integer : detail["sync"]["revision"].integer
                    guard let applied else { return }
                    try await workspace.acknowledge(event, from: source, sessionId: selected, appliedRevision: applied)
                }
            } catch { if !(error is CancellationError), current == generation { report(error, retry: { @MainActor [weak self] in _ = await self?.refresh() }, connection: true) } }
        }
    }
    func refreshInbox() async {
        if transportReady { _ = await refresh() }
        else if restoringTransport || offline { retryConnection() }
    }
    /** A failed save or a background transition can leave the old epoch withdrawn without a new close watcher. */
    private func recoverFailedHandoff(from previous: NativeTransportEpoch?) async {
        guard let previous, !previous.valid, let workspace, await workspace.verifiedRevocation() == nil, !Task.isCancelled else { return }
        beginTransportRecovery(on: previous)
    }
    private func recoverTransport(on transport: NativeTransportEpoch) {
        guard transport.valid else { return }
        beginTransportRecovery(on: transport)
    }
    private func beginTransportRecovery(on transport: NativeTransportEpoch) {
        guard installedTransport === transport, connected, storageAvailable, !hold.holding, !resumingHold,
              let interruption = reconnectPresentation.begin() else { return }
        if reconnectingNoticeVisible { reconnectingNoticeVisible = false }
        eventTask?.cancel(); eventTask = nil; streamSessionId = nil; streamTransport = nil; streamHasLease = false; inflightListRefresh = nil; refreshTask?.cancel(); initialListTask?.cancel()
        bodyRead?.cancelPending(); cancelUpgrade()
        let current = generation
        // If a newly installed path died shortly after connecting (60 s for Direct LAN so weak/isolated Wi-Fi cannot
        // loop `Relay <-> Direct` every 20-40 s; 20 s for Relay), cool it down BEFORE the next dial round starts.
        var premature: (id: String, kind: NativePathCandidate.Kind)?
        if transport.valid, !returningFromPark, let installedAt = installedPathAt,
           let candidateId = installedCandidateId, let kind = activePathKind {
            let prematureWindow: Duration = kind == .direct ? .seconds(60) : .seconds(20)
            if installedAt.duration(to: .now) < prematureWindow {
                if kind == .direct { winners.record(.relay, gateway: currentGateway(), hostId: selectedHost?.id ?? "") }
                premature = (candidateId, kind)
            }
        }
        // Brief sub-second handoffs stay quiet; longer Relay recoveries surface a calm reconnecting banner before offline.
        offlineTask = Task { [weak self] in
            if let noticeAt = self?.reconnectPresentation.reconnectingDeadline(for: interruption) {
                do { try await Task.sleep(until: noticeAt, clock: .continuous) } catch { return }
                guard let self, self.generation == current, self.installedTransport === transport else { return }
                if self.reconnectPresentation.shouldShowReconnecting(for: interruption) {
                    self.settleReturnPresentation()
                    self.reconnectingNoticeVisible = true
                    if self.showsReconnectingBanner && (self.sessionId != nil || self.selectedRoomId != nil) {
                        self.dismissTransportBlockedNotice()
                    }
                }
            }
            while let deadline = self?.reconnectPresentation.offlineDeadline(for: interruption) {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                guard let self, self.generation == current, self.installedTransport === transport else { return }
                if self.reconnectPresentation.shouldShowOffline(for: interruption) {
                    self.publishOffline()
                    return
                }
            }
        }
        startReconnect(immediately: true, prematureLoss: premature)
    }
    private func publishOffline() {
        guard !offline else { return }
        if returningFromPark { returningFromPark = false }
        if awaitingReturnSnapshot { awaitingReturnSnapshot = false }
        if reopenContentTask == nil, reopeningContent { reopeningContent = false }
        settleReturnPresentation()
        offlineTask?.cancel(); offlineTask = nil
        if reconnectingNoticeVisible { reconnectingNoticeVisible = false }
        if retryInitiated { retryInitiated = false }
        if retryingFromOffline { retryingFromOffline = false }
        if activePathKind != nil { activePathKind = nil }
        if connected { connected = false }
        offline = true; status = "不在线"
    }
    private func clearTransportRecovery() {
        if returningFromPark { returningFromPark = false }
        offlineTask?.cancel(); offlineTask = nil
        if reconnectingNoticeVisible { reconnectingNoticeVisible = false }
        if retryInitiated { retryInitiated = false }
        if retryingFromOffline { retryingFromOffline = false }
        if reconnectPresentation.interruption != nil { reconnectPresentation.reset() }
        dismissTransportBlockedNotice()
    }
    private func cancelReconnect() {
        reconnectTask?.task.cancel()
        reconnectTask = nil
        reconnectDelay?.cancel(); reconnectDelay = nil
        reconnectBookChanged = false
        clearTransportRecovery()
    }
    /** Reconnecting is automatic; this wakes backoff immediately, coalesces rapid duplicate taps, and clears cooldowns. */
    func retryConnection() {
        guard let selectedHost, !busy || initialDial != nil, !transportReady, !forgettingComputers.contains(selectedHost.id) else { return }
        let activelyDialing = (initialDial?.isDialing == true)
            || (reconnectTask != nil && reconnectDelay == nil && !reconnectRoute.isWaiting)
        if activelyDialing, let last = lastManualRetryAt,
           last.duration(to: .now) < PhoneHomeConnectionSurface.manualRetryCoalesce {
            // Avoid tearing down an in-flight TLS/Relay handshake that the user just started moments ago.
            return
        }
        lastManualRetryAt = .now
        retryInitiated = true
        warmRelays()
        if let initialDial {
            initialDial.retry()
            return
        }
        let current = generation
        let wakeSleepingLoop = reconnectTask != nil && (reconnectDelay != nil || reconnectRoute.isWaiting)
        if restoringTransport {
            reconnectingNoticeVisible = true
            if showsReconnectingBanner && (sessionId != nil || selectedRoomId != nil) {
                dismissTransportBlockedNotice()
            }
            if wakeSleepingLoop {
                reconnectBookChanged = true
                Task { @MainActor [weak self] in
                    guard let self, self.generation == current else { return }
                    await self.paths.forgetFailures()
                    guard self.generation == current, self.restoringTransport else { return }
                    self.reconnectDelay?.cancel()
                    _ = self.reconnectRoute.routeAvailable()
                }
                return
            }
            reconnectTask?.task.cancel()
            reconnectTask = nil
            reconnectDelay?.cancel(); reconnectDelay = nil
            reconnectBookChanged = false
            Task { @MainActor [weak self] in
                guard let self, self.generation == current else { return }
                await self.paths.networkChanged()
                guard self.generation == current, self.restoringTransport else { return }
                self.startReconnect(immediately: true, manualRetry: true)
            }
            return
        }
        let wasOffline = offline
        if wakeSleepingLoop, workspace != nil {
            if wasOffline { retryingFromOffline = true; offline = false; status = "正在连接…" }
            reconnectBookChanged = true
            Task { @MainActor [weak self] in
                guard let self, self.generation == current else { return }
                await self.paths.forgetFailures()
                guard self.generation == current, !self.connected else { return }
                self.reconnectDelay?.cancel()
                _ = self.reconnectRoute.routeAvailable()
            }
            return
        }
        cancelReconnect()
        if workspace == nil { Task { await connect(selectedHost) } }
        else {
            if wasOffline { retryingFromOffline = true }
            offline = false; status = "正在连接…"
            Task { @MainActor [weak self] in
                guard let self, self.generation == current else { return }
                await self.paths.networkChanged()
                guard self.generation == current, !self.connected else { return }
                self.startReconnect(immediately: true, manualRetry: true)
            }
        }
    }
    private func startReconnect(
        immediately: Bool = false,
        manualRetry: Bool = false,
        prematureLoss: (id: String, kind: NativePathCandidate.Kind)? = nil
    ) {
        guard reconnectTask == nil, storageAvailable, !hold.holding, let workspace, let host = selectedHost else { return }
        let current = generation, id = UUID()
        reconnectTask = (id, Task {
            defer { if reconnectTask?.id == id { reconnectTask = nil } }
            if let prematureLoss {
                await paths.recordPrematureLoss(candidateId: prematureLoss.id, kind: prematureLoss.kind)
                guard current == generation, reconnectTask?.id == id, !Task.isCancelled, storageAvailable, !hold.holding else { return }
            }
            for attempt in 0..<1000 {
                // An announced restart, update, stop or sleep says when to look again.
                let delay: Duration
                if manualRetry && attempt == 0 { delay = .zero }
                else if let notice = hostNotice, attempt == 0 { delay = .seconds(notice.retryAfter) }
                else { delay = reconnectBookChanged ? .zero : NativeReconnectPolicy.delay(attempt: attempt, afterNetworkChange: immediately) }
                let waiting = Task { try await Task.sleep(for: delay) }
                reconnectDelay = waiting
                _ = await waiting.result
                guard current == generation, reconnectTask?.id == id, !Task.isCancelled, storageAvailable, !hold.holding else { return }
                reconnectDelay = nil
                do { try await reconnectRoute.beforeDial(offline: currentNetworkPath?.status == .unsatisfied, manual: manualRetry && attempt == 0) }
                catch { return }
                guard current == generation, reconnectTask?.id == id, !Task.isCancelled, storageAvailable, !hold.holding else { return }
                reconnectBookChanged = false
                let previous = installedTransport, interruption = reconnectPresentation.interruption
                do {
                    try await dialRound(
                        host, workspace: workspace, current: current,
                        recovering: restoringTransport || !connected,
                        manualRetry: manualRetry && attempt == 0
                    )
                    guard current == generation, !Task.isCancelled else { return }
                    await bookRefresher?.connectionChanged()
                    guard current == generation, !Task.isCancelled else { return }
                    // `adoptTransport` already applied the fresh checkpoint and started events (which resyncs body via delta-v2/replay).
                    // Avoid double-fetching the full session body when a body is already on screen or actively opening.
                    if let selected = sessionId, bodyLease?.valid == true, !waitingForSessionList,
                       !reopeningContent, openingSessionId != selected, detail["summary"]["id"].string != selected {
                        _ = try? await readSelectedBody(selected, workspace: workspace)
                    }
                    await refreshControlPending()
                    guard current == generation, !Task.isCancelled else { return }
                    if !transportReady || reconnectBookChanged { continue }
                    resumeWatchingOthersIfDeferred()
                    scheduleProximity(workspace); return
                } catch {
                    if Task.isCancelled || current != generation { return }
                    let proof = await workspace.verifiedRevocation()
                    guard current == generation, !Task.isCancelled else { return }
                    if let proof { await retire(host, proof: proof); return }
                    if !reconnectBookChanged, installedTransport === previous,
                       reconnectPresentation.shouldShowOffline(afterFailedRound: interruption, connected: connected) { publishOffline() }
                }
            }
        })
    }
    private func resolveNetworkBaselineWaiters() {
        guard !networkBaselineWaiters.isEmpty else { return }
        let waiters = networkBaselineWaiters
        networkBaselineWaiters = []
        for waiter in waiters { waiter.resume() }
    }
    /** Briefly waits for NWPathMonitor's initial baseline (~5-20 ms) so cold start knows Wi-Fi vs Cellular and gateway winner. */
    private func waitForNetworkBaseline(maxWait: Duration = .milliseconds(150)) async {
        guard currentNetworkPath == nil, monitor != nil else { return }
        let timeout = Task { @MainActor [weak self] in
            try? await Task.sleep(for: maxWait)
            self?.resolveNetworkBaselineWaiters()
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if currentNetworkPath != nil || monitor == nil || Task.isCancelled {
                    continuation.resume()
                } else {
                    networkBaselineWaiters.append(continuation)
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.resolveNetworkBaselineWaiters() }
        }
        timeout.cancel()
    }
    /**
     * A monitor's first callback is its baseline: the round already dialing uses this network, so it is not cancelled.
     * Later callbacks with the same interfaces, gateways and usability are ignored too; secondary-only route updates
     * (same primary interface and primary gateway) clear path cooldowns without tearing down active dials or watchers.
     */
    private func observeNetwork() {
        monitor?.cancel()
        resolveNetworkBaselineWaiters()
        let next = NWPathMonitor(); monitor = next; networkFilter.reset(); lastNetworkSignature = nil
        monitorGeneration = UUID(); let current = monitorGeneration
        next.pathUpdateHandler = { [weak self] path in Task { @MainActor in
            guard let self, self.monitorGeneration == current else { return }
            let previousStatus = self.currentNetworkPath?.status
            let previousSignature = self.lastNetworkSignature
            self.currentNetworkPath = path
            let signature = NativeNetworkSignature(path)
            self.lastNetworkSignature = signature
            self.resolveNetworkBaselineWaiters()
            let change = self.networkFilter.observe(signature)
            if path.status == .satisfied, change != .unchanged { self.warmRelays() }
            guard change == .changed else {
                // Neither status is satisfied, but the latter needs a dial. A duplicate satisfied callback must
                // leave the wake to the original callback, which may still be refreshing the network below.
                if previousStatus == .unsatisfied, path.status == .requiresConnection { self.reconnectRoute.routeAvailable() }
                return
            }
#if LATCH_SCREENS
            PhoneLive.connectionCheckpoint(.networkChanged, leaseValid: self.bodyLease?.valid == true, connected: self.connected)
#endif
            let primaryUnchanged = previousSignature.map { $0.samePrimaryRoute(as: signature) } ?? false
            if primaryUnchanged && path.status == .satisfied {
                // Benign secondary interface / IPv6 RA churn on the same primary route must neither kill a 30 s
                // background hold nor wipe premature-loss cooldowns or hammer immediate upgrade dials.
                if self.hold.holding { return }
                await self.paths.forgetFailures(preservePremature: true)
                return
            }
            // A real primary route change ends only the held connection; the window and the body stay, and the return dials.
            if self.hold.holding { self.hold.expired(); return }
            self.proximityTask?.cancel(); self.proximityTask = nil
            self.manualRelayOverrideHostId = nil
            self.networkGeneration = UUID(); self.directHints.removeAll(); self.discovery.stop()
            if path.status == .satisfied, let host = self.selectedHost { try? self.startDiscovery(host) }
            self.othersNetworkChanged(deferUntilPrimaryReady: !self.transportReady, networkSatisfied: path.status == .satisfied)
            let network = self.networkGeneration
            if self.transportReady {
                await self.paths.forgetFailures()
            } else {
                // If a cold-start dial is active and the new network is satisfied, restart it cleanly instead of flashing offline.
                if path.status == .satisfied, let first = self.initialDial {
                    first.restartForNetworkChange()
                }
                // Abort any dial stuck on the previous network interface so reconnect starts fresh on the new path.
                await self.paths.networkChanged()
            }
            guard self.monitorGeneration == current, self.networkGeneration == network else { return }
            if path.status != .unsatisfied, self.reconnectRoute.routeAvailable() { return }
            guard path.status == .satisfied else { return }
            if self.transportReady, let workspace = self.workspace {
                self.scheduleProximity(workspace)
                self.tryUpgrade()
            } else if self.hostNotice == nil {
                if !self.busy {
                    self.reconnectTask?.task.cancel()
                    self.reconnectTask = nil
                    self.reconnectDelay?.cancel()
                    self.reconnectDelay = nil
                    self.startReconnect(immediately: true)
                }
            }
        } }
        next.start(queue: DispatchQueue(label: "app.latch.path-monitor"))
    }
    private func scheduleProximity(_ workspace: NativeWorkspace) {
        proximityTask?.cancel()
        guard let path = currentNetworkPath else { return }
        let hashes = NativeDiscoveryWire.currentGatewayHashes(path), current = generation, network = networkGeneration
        guard !hashes.isEmpty else { return }
        proximityTask = Task { [weak self] in
            if self?.activePathKind == .relay {
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
            }
            for hash in hashes {
                guard let self, !Task.isCancelled, self.generation == current, self.networkGeneration == network else { return }
                if await workspace.noteProximity(gatewayHash: hash) { return }
            }
        }
    }
    private func resetBookRefresh() {
        let previous = bookRefresher; bookRefresher = nil
        Task { await previous?.close() }
    }
    private func scheduleBookRefresh(hint: String?, directoryHint: String? = nil, relayHint: String? = nil, force: Bool = false) {
        guard let bookRefresher else { return }
        Task { await bookRefresher.observe(hint, directoryHint: directoryHint, relayHint: relayHint, force: force) }
    }
    private func receiveBook(_ device: PreparedNativeDevice, host: RegisteredHost, store: PhoneStore, current: UUID) async {
        guard generation == current else { return }
        let savedHosts = await store.list()
        let pendingDraft = try? await store.draft()
        guard generation == current else { return }
        let previous = selectedHost ?? host
        let now = UInt64(Date().timeIntervalSince1970 * 1000)
        let oldKey = try? AddressBookCodec.discoveryKey(previous.device.signedAddressBook, rootSpki: previous.device.rootSpki,
            deviceId: previous.device.deviceId, nowMs: now, priorGeneration: previous.device.bookGeneration, priorHash: previous.device.bookHash)
        // Verify signature/binding even when the previous book expired so routine pass renewal never tears down a healthy matching path.
        let oldBook = try? AddressBookCodec.verifyIdentity(previous.device.signedAddressBook, rootSpki: previous.device.rootSpki,
            deviceId: previous.device.deviceId, nowMs: now, priorGeneration: previous.device.bookGeneration, priorHash: previous.device.bookHash)
        let newBook = try? AddressBookCodec.verify(device.signedAddressBook, rootSpki: device.rootSpki,
            deviceId: device.deviceId, nowMs: now, priorGeneration: device.bookGeneration, priorHash: device.bookHash)
        var saved = host; saved.device = device; saved.prepared = false
        selectedHost = saved; hosts = savedHosts; draft = pendingDraft
        guard let newBook, let workspace else { return }
        guard storageAvailable, !hold.holding else { return }
        let installedKind = await workspace.installedPathKind()
        let installedPathId = await workspace.installedPathId()
        if !NativeBookPathChange.invalidatesInstalledPath(
            previous: oldBook,
            current: newBook,
            installedKind: installedKind,
            installedPathId: installedPathId
        ) {
            if oldKey != newBook.discoveryKey {
                discovery.stop()
                try? startDiscovery(saved)
            }
            if installedKind == .relay, NativeBookPathChange.changesUpgradeTargets(previous: oldBook, current: newBook) {
                // Only re-evaluate upgrades when direct endpoints, discovery key or #1 preferred relay actually changed.
                cancelUpgrade()
                tryUpgrade(after: remainingUpgradeStabilizationDelay())
            }
            return
        }
        do {
            if oldKey != newBook.discoveryKey { discovery.stop(); try startDiscovery(saved) }
            // Avoid tearing down an in-flight first-open read or notification navigation when an address book refresh lands.
            var waited = 0
            while (openingSessionId != nil || PhonePush.shared.isOpeningOrPending) && waited < 24 && !Task.isCancelled && generation == current {
                try? await Task.sleep(for: .milliseconds(250))
                waited += 1
            }
            guard generation == current, storageAvailable, !hold.holding else { return }
            try await dialRound(saved, workspace: workspace, current: current, changedBook: true)
            guard generation == current else { return }
            await bookRefresher?.connectionChanged()
            guard generation == current else { return }
            if let selected = sessionId, bodyLease?.valid == true, !waitingForSessionList,
               !reopeningContent, openingSessionId != selected, detail["summary"]["id"].string != selected {
                _ = try? await readSelectedBody(selected, workspace: workspace)
            }
            await refreshControlPending()
        } catch { if generation == current, !Task.isCancelled, !(error is CancellationError) { startReconnect() } }
    }
    private func bookFailed(_ failure: NativeFailure, current: UUID) {
#if LATCH_SCREENS
        if generation == current { PhoneLive.connectionCheckpoint(.bookFailed, leaseValid: bodyLease?.valid == true, connected: connected) }
#endif
        if generation == current, !wentAway(failure) { report(failure, retry: { @MainActor [weak self] in self?.retryConnection() }, connection: true) }
    }
    private func startDiscovery(_ host: RegisteredHost, mode: NativeConnectionMode? = nil, book: NativeAddressBook? = nil) throws {
        guard (mode ?? effectiveConnectionMode(for: host)) != .relayOnly else {
            discovery.stop()
            return
        }
        let key = try book?.discoveryKey ?? AddressBookCodec.discoveryKey(host.device.signedAddressBook, rootSpki: host.device.rootSpki,
            deviceId: host.device.deviceId, nowMs: UInt64(Date().timeIntervalSince1970 * 1000), priorGeneration: host.device.bookGeneration, priorHash: host.device.bookHash)
        discovery.onChange = { [weak self] in self?.discoveryChanged() }
        try discovery.start(key: key)
    }
    private func currentGateway() -> Data? { currentNetworkPath.flatMap { NativeDiscoveryWire.currentGatewayHashes($0).first } }
    func isOnLocalNetwork() -> Bool {
        currentNetworkPath.map { $0.usesInterfaceType(.wifi) || $0.usesInterfaceType(.wiredEthernet) } ?? false
    }
    /**
     * One dial round: known direct candidates and the relay, or, while browsing has no result yet, a direct candidate that
     * waits up to its deadline. On recovery, manual retry, cellular networks or relay-preferred modes the relay starts at 0 ms.
     */
    private func dialRound(_ host: RegisteredHost, workspace: NativeWorkspace, current: UUID, recovering: Bool = false, changedBook: Bool = false,
        requested: NativeDirectHints? = nil, modeOverride: NativeConnectionMode? = nil, manualRetry: Bool = false) async throws {
        if currentNetworkPath == nil && monitor != nil {
            await waitForNetworkBaseline(maxWait: .milliseconds(150))
            guard generation == current, storageAvailable, !hold.holding, self.workspace === workspace, !Task.isCancelled else { throw NativeFailure.unavailable }
        }
        let latest = hosts.first { $0.id == host.id } ?? host
        let book = latest.device.currentAddressBook()
        let hasRelay = !NativeRelayOrder.available(book).isEmpty
        let mode = (modeOverride ?? connectionMode(for: latest.id)).effective(hasRelay: hasRelay)
        try? startDiscovery(latest, mode: mode, book: book)
        let available = try await candidates(latest, requested: modeOverride == .relayOnly ? nil : requested, mode: mode, book: book)
        guard generation == current, storageAvailable, !hold.holding, self.workspace === workspace, !Task.isCancelled else { throw NativeFailure.unavailable }
        if changedBook, reconnectTask != nil {
            // The active recovery can finish its attempt, then use the newly verified book.
            reconnectBookChanged = true
            if hostNotice == nil { reconnectDelay?.cancel() }
            throw CancellationError()
        }
        let known = available.contains { $0.kind == .direct }, gateway = currentGateway(), network = networkGeneration
        let later = mode == .relayOnly || known || !discovery.browsing ? nil : discovery.lateCandidates(device: latest.device, keys: PhoneKeys.provider(latest.keys))
        let delay = NativeReconnectPolicy.effectiveRelayDelay(
            mode: mode,
            recovering: recovering,
            manualRetry: manualRetry,
            onLocalNetwork: isOnLocalNetwork(),
            directKnown: known,
            lastWinner: winners.winner(gateway: gateway, hostId: latest.id),
            notificationPending: PhonePush.shared.hasPendingTarget(for: latest.id, in: hosts)
        )
        let directDelay = requested != nil ? .zero : NativeReconnectPolicy.directDelay(mode: mode, hasRelay: hasRelay)
        let replacing = recovering && restoringTransport
        if replacing {
            reconnectPresentation.beginRound(withRelay: available.contains { $0.kind == .relay } && currentNetworkPath?.status != .unsatisfied)
        }
        // Pass `recovering` (not `replacing`) so offline reconnect rounds still retry cooled-down relays instead of skipping all relays for 60 s.
        let previous = installedTransport
        do { _ = try await paths.migrate(available, later: later, relayDelay: delay, directDelay: directDelay, recovering: recovering, workspace: workspace) }
        catch { await recoverFailedHandoff(from: previous); throw error }
        let kind = await workspace.installedPathKind()
        guard generation == current else { return }
        if activePathKind != kind { activePathKind = kind }
        if networkGeneration == network, mode == .auto { winners.record(kind, gateway: gateway, hostId: latest.id) }
        // Wait calmly before attempting a background Relay -> LAN upgrade so a freshly recovered Relay stabilizes first.
        // Never silently bounce a user back to LAN after they explicitly asked to use Relay.
        if kind == .relay, modeOverride != .relayOnly, manualRelayOverrideHostId != latest.id {
            let stabilize: Duration = recovering ? .seconds(30) : .seconds(10)
            upgradeStabilizeUntil = ContinuousClock.now.advanced(by: stabilize)
            tryUpgrade(after: stabilize)
        }
    }
    private func discoveryChanged() {
        timeline.recordOnce(.firstBrowse)
        tryUpgrade(after: remainingUpgradeStabilizationDelay())
    }
    private func cancelUpgrade() {
        upgradeTask?.task.cancel()
        upgradeTask = nil
    }
    /**
     * An upgrade waits for the installed path to become quiet. Only dial attempts count against its retry budget.
     */
    private func tryUpgrade(after delay: Duration = .zero) {
        // Discovery or a network change can make an earlier candidate available while we sleep.
        if upgradeTask?.waitingForCooldown == true { cancelUpgrade() }
        guard upgradeTask == nil, transportReady, !hold.holding, storageAvailable, let workspace,
              let transport = installedTransport, let host = selectedHost else { return }
        let current = generation, id = UUID()
        upgradeTask = (id, Task { [weak self] in
            defer { if self?.upgradeTask?.id == id { self?.upgradeTask = nil } }
            if delay > .zero { do { try await Task.sleep(for: delay) } catch { return } }
            var attempts = 0
            while attempts < 2 {
                guard let self, !Task.isCancelled, self.generation == current, self.transportReady, !self.hold.holding, self.storageAvailable,
                      self.workspace === workspace, self.installedTransport === transport, await workspace.installedPathKind() == .relay else { return }
                let latest = self.hosts.first { $0.id == host.id } ?? host
                let book = latest.device.currentAddressBook()
                let mode = self.connectionMode(for: latest.id).effective(hasRelay: !NativeRelayOrder.available(book).isEmpty)
                let allowDirectUpgrade = mode == .auto && self.manualRelayOverrideHostId != latest.id
                let directs = allowDirectUpgrade ? ((try? await self.directCandidates(latest, browser: self.discovery)) ?? []) : []
                let installedId = await workspace.installedPathId()
                let preferredRelay: NativePathCandidate? = await {
                    guard let book,
                          let first = NativeRelayOrder.available(book).first,
                          installedId != LinkBytes.hex(first.relayId),
                          (try? NativeRelayAdmission.current(
                              endpoint: first,
                              bookExpiresAt: book.expiresAt,
                              nowMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000))
                          )) != nil else { return nil }
                    return try? await workspace.relayCandidate(relayId: first.relayId)
                }()
                guard !directs.isEmpty || preferredRelay != nil else { return }
                if let deadline = await self.paths.upgradeDeadline(directs, preferredRelay: preferredRelay) {
                    guard self.upgradeTask?.id == id else { return }
                    self.upgradeTask?.waitingForCooldown = true
                    do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                    guard self.upgradeTask?.id == id else { return }
                    self.upgradeTask?.waitingForCooldown = false
                    continue
                }
                do { try await workspace.waitUntilQuiet(on: transport) } catch { return }
                // Wait for an active `openSession` or notification navigation to finish before swapping transports.
                var openWait = 0
                while (self.openingSessionId != nil || PhonePush.shared.isOpeningOrPending) && openWait < 24 && !Task.isCancelled && self.generation == current && self.installedTransport === transport {
                    do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                    openWait += 1
                }
                guard !Task.isCancelled, self.generation == current, self.transportReady, !self.hold.holding, self.storageAvailable,
                      self.workspace === workspace, self.installedTransport === transport, self.openingSessionId == nil,
                      !PhonePush.shared.isOpeningOrPending else { return }
                attempts += 1
                if await self.paths.upgrade(directs, preferredRelay: preferredRelay, workspace: workspace) {
                    guard self.generation == current, self.workspace === workspace else { return }
                    let kind = await workspace.installedPathKind() ?? .direct
                    self.activePathKind = kind
                    if mode == .auto { self.winners.record(kind, gateway: self.currentGateway(), hostId: latest.id) }
                    await self.bookRefresher?.connectionChanged()
                    guard self.generation == current else { return }
                    if let selected = self.sessionId, self.bodyLease?.valid == true, !self.waitingForSessionList,
                       self.detail["summary"]["id"].string != selected {
                        _ = try? await self.readSelectedBody(selected, workspace: workspace)
                    }
                    await self.refreshControlPending()
                    if kind == .direct { self.scheduleProximity(workspace) }
                    return
                }
                await self.recoverFailedHandoff(from: transport)
                guard attempts < 2 else { return }
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
            }
        }, false)
    }
    private func warmRelays() {
        var targets: [RegisteredHost] = []
        if let primary = selectedHost ?? defaultHost { targets.append(primary) }
        for other in otherHosts.prefix(3) where !targets.contains(where: { $0.id == other.id }) {
            targets.append(other)
        }
        guard !targets.isEmpty else { return }
        let nowMs = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        let books: [NativeAddressBook?] = targets.map { host in
            try? AddressBookCodec.verify(host.device.signedAddressBook, rootSpki: host.device.rootSpki, deviceId: host.device.deviceId,
                nowMs: nowMs, priorGeneration: host.device.bookGeneration, priorHash: host.device.bookHash)
        }
        NativeRelayWarmup.warm(books)
    }
    func candidates(_ host: RegisteredHost, requested: NativeDirectHints? = nil, mode: NativeConnectionMode? = nil, book: NativeAddressBook? = nil) async throws -> [NativePathCandidate] {
        let host = hosts.first { $0.id == host.id } ?? host
        let now = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
        let book = book ?? host.device.currentAddressBook()
        let relays = NativeRelayOrder.available(book)
        let mode = mode ?? connectionMode(for: host.id).effective(hasRelay: !relays.isEmpty)
        // Explicitly selected signed addresses or a matching QR are one-shot choices, never a reason to start Bonjour.
        var result: [NativePathCandidate] = []
        if mode != .relayOnly || requested != nil {
            result = try await directCandidates(host, browser: mode == .relayOnly ? nil : discovery, requested: requested)
        }
        for endpoint in relays {
            let expiresAt = book?.expiresAt ?? 0
            guard (try? NativeRelayAdmission.current(endpoint: endpoint, bookExpiresAt: expiresAt, nowMs: now)) != nil else { continue }
            guard let workspace else { throw NativeFailure.unavailable }
            result.append(try await workspace.relayCandidate(relayId: endpoint.relayId))
        }
        return Array(result.prefix(12))
    }
    func rememberPairingAddress(_ address: PairingInvitation.Address, invitation: PairingInvitation, host: RegisteredHost) {
        directHints[host.id] = NativeDirectHints(addresses: [.init(host: address.host, port: address.port)], network: networkGeneration,
            expiresAt: invitation.expiresAt, justPaired: true, fromQR: true)
    }
    func reconnectScannedHost(_ invitation: PairingInvitation, resumingDraft: Bool) async -> Bool {
        guard let host = RegisteredHost.forPairingScan(in: hosts, rootSpki: invitation.rootSpki, resumingDraft: resumingDraft,
            lastID: selectedHost?.id ?? lastHostId) else { return false }
        guard pairingTask == nil else { return true }
        let hints = NativeDirectHints(addresses: invitation.lan.map { .init(host: $0.host, port: $0.port) },
            network: networkGeneration, expiresAt: invitation.expiresAt, fromQR: true)
        pairing = .reconnecting
        clearPastedPairing()
        pairingTask = Task {
            defer { if !Task.isCancelled { pairingTask = nil } }
            if !(selectedHost?.id == host.id && transportReady) {
                guard await readyForDirectAttempt(hints) else {
                    if !Task.isCancelled, storageAvailable { pairing = .failed(invitation.expiresAt <= Date() ? .expired : .unreachable) }
                    return
                }
                if !(selectedHost?.id == host.id && transportReady) { await connect(host, requested: hints) }
            }
            guard !Task.isCancelled, storageAvailable else { return }
            guard selectedHost?.id == host.id, transportReady else {
                if host.prepared, let draft, draft.keys.connectionTag == host.keys.connectionTag,
                   draft.keys.verificationTag == host.keys.verificationTag {
                    // A lost reply may precede the Host commit. Resume the original enrollment and keys at the freshly scanned address.
                    let current = generation
                    Task { @MainActor in
                        guard generation == current, pairing == .reconnecting, storageAvailable else { return }
                        resumePairing(addresses: invitation.lan)
                    }
                } else { pairing = .failed(.unreachable) }
                return
            }
            pairing = .connected(computerName(host))
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { pairing = nil }
        }
        return true
    }
    func reconnectUsingBook(_ host: RegisteredHost) async -> Bool {
        if manualRelayOverrideHostId == host.id { manualRelayOverrideHostId = nil }
        guard let book = host.device.currentAddressBook() else { return false }
        let hints = NativeDirectHints(addresses: NativeDirectEndpoint.signed(book), network: networkGeneration,
            expiresAt: Date(timeIntervalSince1970: Double(book.expiresAt) / 1_000))
        guard await readyForDirectAttempt(hints) else { return false }
        // If already connected over Relay on this computer, try switching to LAN in place without dropping the active Relay on failure.
        if selectedHost?.id == host.id, transportReady, activePathKind == .relay, let workspace {
            let current = generation
            cancelUpgrade()
            await paths.forgetFailures()
            guard generation == current, storageAvailable, !hold.holding else { return false }
            let directs = (try? await directCandidates(host, browser: discovery, requested: hints)) ?? []
            guard !directs.isEmpty else { return false }
            let previous = installedTransport
            if await paths.upgrade(directs, preferredRelay: nil, workspace: workspace) {
                guard generation == current else { return false }
                let kind = await workspace.installedPathKind()
                activePathKind = kind
                return kind == .direct
            }
            await recoverFailedHandoff(from: previous)
            return false
        }
        if !(selectedHost?.id == host.id && transportReady) { await connect(host, requested: hints) }
        return selectedHost?.id == host.id && transportReady
    }
    /** Explicitly dials Relay at 0 ms (skipping LAN probes and clearing cooldowns); preserves open chat & draft when switching in place. */
    func reconnectViaRelay(_ host: RegisteredHost) async -> Bool {
        let latest = hosts.first { $0.id == host.id } ?? host
        guard hasConfiguredRelay(for: latest) else { return false }
        manualRelayOverrideHostId = latest.id
        let first = selectedHost?.id == latest.id && !transportReady ? initialDial : nil
        if let first {
            retryInitiated = true
            status = "正在经中继连接…"
            first.retry(via: .relayOnly)
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(15))
        while busy && storageAvailable && ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        guard !Task.isCancelled, !busy, storageAvailable, !hold.holding, !forgettingComputers.contains(latest.id) else { return false }
        if first != nil {
            guard selectedHost?.id == latest.id, transportReady else { return false }
            if activePathKind == .relay { return true }
        }
        NativeRelayWarmup.warm(latest.device.currentAddressBook())
        if selectedHost?.id == latest.id, let workspace {
            let current = generation
            let wasOffline = !connected
            cancelUpgrade()
            reconnectTask?.task.cancel(); reconnectTask = nil
            reconnectDelay?.cancel(); reconnectDelay = nil
            reconnectBookChanged = false
            retryInitiated = true
            if wasOffline { retryingFromOffline = true; offline = false; status = "正在经中继连接…" }
            await paths.networkChanged()
            guard generation == current, storageAvailable, !hold.holding else { return false }
            do {
                try await dialRound(latest, workspace: workspace, current: current, recovering: true, modeOverride: .relayOnly, manualRetry: true)
                guard generation == current else { return false }
                await bookRefresher?.connectionChanged()
                guard generation == current else { return false }
                if let selected = sessionId, bodyLease?.valid == true, !waitingForSessionList,
                   !reopeningContent, openingSessionId != selected, detail["summary"]["id"].string != selected {
                    _ = try? await readSelectedBody(selected, workspace: workspace)
                }
                await refreshControlPending()
                return generation == current && transportReady
            } catch {
                guard generation == current, storageAvailable else { return false }
                if let proof = await workspace.verifiedRevocation() { await retire(latest, proof: proof); return false }
                if !connected {
                    offline = true; retryInitiated = false; retryingFromOffline = false; status = "不在线"
                    startReconnect()
                } else if restoringTransport {
                    startReconnect()
                }
                return false
            }
        }
        await connect(latest, modeOverride: .relayOnly)
        return selectedHost?.id == latest.id && transportReady
    }
    private func readyForDirectAttempt(_ hints: NativeDirectHints) async -> Bool {
        // A tap or scan may arrive during the automatic opening of the last computer.
        let deadline = ContinuousClock.now.advanced(by: .seconds(30))
        while busy && storageAvailable && hints.network == networkGeneration && hints.expiresAt > Date() && ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        return !Task.isCancelled && !busy && storageAvailable && hints.network == networkGeneration && hints.expiresAt > Date()
    }
    func directCandidates(_ host: RegisteredHost, browser: NativeDiscovery?, requested: NativeDirectHints? = nil) async throws -> [NativePathCandidate] {
        let keys = PhoneKeys.provider(host.keys)
        let discovered = try await browser?.candidates(device: host.device, keys: keys) ?? []
        guard let hints = requested ?? directHints[host.id], hints.network == networkGeneration, hints.expiresAt > Date() else { return discovered }
        let current = generation
        let routes = try hints.addresses.filter { directRoute(to: $0, hints: hints) != nil }.prefix(2).enumerated().map { index, address in
            try NativePathCandidate(id: "address-\(index)", kind: .direct, didInstall: { [weak self] in
                guard let self, generation == current, selectedHost?.id == host.id else { return }
                let book = hosts.first { $0.id == host.id }?.device.currentAddressBook()
                let signedUntil = book.flatMap { NativeDirectEndpoint.signed($0).contains(address) ? Date(timeIntervalSince1970: Double($0.expiresAt) / 1_000) : nil }
                if let confirmed = hints.installed(address, network: networkGeneration, signedUntil: signedUntil) { directHints[host.id] = confirmed }
            }) { [weak self] in
                guard let route = await self?.reopenDirectRoute(to: address, hints: hints, host: host.id) else { throw NativeFailure.unavailable }
                return try await NativeHTTPConnection.open(host: address.host, port: address.port, rootSpki: host.device.rootSpki,
                    knockKey: host.device.knockKey, identity: keys.identity(), interface: route.interface)
            }
        }
        return requested == nil ? discovered + routes : routes + discovered
    }
    private enum DirectRoute {
        case physical(NWInterface), hotspot
        var interface: NWInterface? { if case let .physical(value) = self { return value }; return nil }
    }
    private func reopenDirectRoute(to address: NativeDirectEndpoint, hints: NativeDirectHints, host: String) -> DirectRoute? {
        guard hints.network == networkGeneration, let registered = hosts.first(where: { $0.id == host }) else { return nil }
        let active: NativeDirectHints
        if let installed = directHints[host], installed.request == hints.request, installed.addresses == [address] {
            active = installed
        } else { active = hints }
        if active.requiresSignedEndpoint && !NativeDirectEndpoint.signed(registered.device.currentAddressBook()).contains(address) { return nil }
        return directRoute(to: address, hints: active)
    }
    private func directRoute(to endpoint: NativeDirectEndpoint, hints: NativeDirectHints) -> DirectRoute? {
        guard hints.network == networkGeneration, hints.expiresAt > Date(), storageAvailable else { return nil }
        // iOS can keep a cellular default while the Mac is on the iPhone's own point-to-point hotspot.
        if hints.justPaired && NativeDiscoveryWire.isHotspotPeer(endpoint.host) { return .hotspot }
        if let interface = NativeDiscoveryWire.directInterface(to: endpoint.host, path: currentNetworkPath) { return .physical(interface) }
        return nil
    }
    func retire(_ host: RegisteredHost, proof: VerifiedNativeRevocation, retiredStore: PhoneStore? = nil, removedHere: Bool = false) async {
        guard let currentStore = retiredStore ?? store, currentStore === store, !forgettingComputers.contains(host.id) else { return }
        _ = await removeComputer(host, from: currentStore, showRevocation: !removedHere) {
            try await currentStore.retire(host, proof: proof)
        }
    }
    func forgetComputer(_ host: RegisteredHost) async -> Bool {
        guard let store, storageAvailable, !busy, pairingTask == nil,
              selectedHost?.id != host.id || !connected,
              hosts.contains(where: { $0.id == host.id }), forgettingComputers.insert(host.id).inserted else { return false }
        watchOthers()
        let removed = await removeComputer(host, from: store, showRevocation: false, localOnly: true) { try await store.forget(host.id) }
        forgettingComputers.remove(host.id)
        if !removed, self.store === store, storageAvailable {
            watchOthers()
            if selectedHost == nil { await connectLast() }
            if self.store === store, storageAvailable, !hosts.contains(where: { $0.id == host.id }) {
                error = "本机资料未清理完。请重新打开 Latch 继续清理。"
            }
        }
        return removed
    }
    private func removeComputer(_ host: RegisteredHost, from currentStore: PhoneStore, showRevocation: Bool, localOnly: Bool = false,
                                remove: @escaping @MainActor () async throws -> Void) async -> Bool {
        let isCurrent = selectedHost?.id == host.id
        let old = isCurrent ? workspace : nil
        offlineCacheBlocked.insert(host.id)
        directHints.removeValue(forKey: host.id)
        if manualRelayOverrideHostId == host.id { manualRelayOverrideHostId = nil }
        if pendingOther?.computer == host.id { pendingOther = nil }
        if pendingQuestionLink?.computer == host.id { pendingQuestionLink = nil }
        if isCurrent {
            resumeAgentPath = []; resumeRoomId = nil; pendingAttendTargets.removeAll()
            reopenContentTask?.cancel(); reopenContentTask = nil; reopeningContent = false
            generation = UUID(); cancelReconnect(); initialListTask?.cancel(); eventTask?.cancel(); expiryTask?.cancel(); renewalTask?.cancel(); renewalTask = nil; refreshTask?.cancel()
            resetBookRefresh(); proximityTask?.cancel(); proximityTask = nil
            hold.release(); transportWatch?.cancel(); transportWatch = nil; cancelUpgrade()
            pendingLoadedLease = nil; usageWarmupLease = nil
            if let held = preopenedHostVault, held.hostId == host.id {
                preopenedHostVault = nil
                Task { await held.vault.lock() }
            }
            clearPrivateContent(); resetWorkItems(); resetSessionActions(); resetReview()
            controlPending = .null; snapshot = .null; verifiedUntil = nil; selectedHost = nil; connected = false; offline = false; retryingFromOffline = false; awaitingReturnSnapshot = false; activePathKind = nil
            sessionId = nil; newSessionDraft = nil; resumeSession = nil; lastHostId = nil; agentPath = []; selectedRoomId = nil; appPath = []; heldDrafts.clear()
            interruptedUploads = [:]; ConversationScrollMemory.shared.clear()
            returnedText = [:]; openAfterDismiss = nil
            controlsInFlight = []; controlTail = nil; discovery.stop()
            workspace = nil; installedTransport = nil; busy = false
        }
        let current = generation
        var removed = false
        let finish = { @MainActor in
            do { try await remove(); removed = true }
            // Removing a computer takes access away: its failure stays an alert.
            catch { if !localOnly, self.generation == current { self.report(error, blocking: true) } }
        }
        if isCurrent {
            storageOpening.close {
                await self.drainRetiringHostClosings(for: host.id)
                await self.closeConnection(old, hostId: host.id)
                await finish()
            }
            guard await storageOpening.waitForClose() else { return false }
        } else {
            await drainRetiringHostClosings(for: host.id)
            await watchTail?.value
            await finish()
        }
        let saved = await currentStore.list()
        guard store === currentStore, storageAvailable else { return false }
        if !saved.contains(where: { $0.id == host.id }) {
            hosts.removeAll { $0.id == host.id }
            connectionModeOverrides.removeValue(forKey: host.id)
            UserDefaults.standard.removeObject(forKey: Self.connectionModeKey(host.id))
            UserDefaults.standard.removeObject(forKey: Self.pinnedShelfCollapsedKey(host.id))
            UserDefaults.standard.removeObject(forKey: Self.agentPinsCollapsedKey(host.id))
            PhonePush.shared.forget(host)
            if hosts.isEmpty {
                ApprovalSessionPreview.removeCompanionKey()
                PhonePush.shared.syncBadge(count: 0, force: true)
            }
            QuotaWidgetWriter.forget()
            if let draft, draft.keys.connectionTag == host.keys.connectionTag,
               draft.keys.verificationTag == host.keys.verificationTag { self.draft = nil }
            forgetNotices(host, onlyThisComputer: localOnly)
            watchOthers()
        }
        guard generation == current else { return removed }
        if isCurrent || selectedHost == nil {
            removedByMac = showRevocation
            status = "选择一台电脑"
            await connectLast()
        }
        return removed
    }
    /**
     * A failed action, told once: trust, identity, storage and results not yet known stop the person with an alert; any
     * other is a passing notice (`PhoneFailures.shown`). `retry` asks again: only a read or a request that sets a value,
     * never a write whose result is unknown. `blocking` keeps an alert for an action that grants or removes access.
     */
    func report(_ failure: Error, retry: (@MainActor () async -> Void)? = nil, blocking: Bool = false, connection: Bool = false) {
        guard !(failure is CancellationError) else { return }
        if (failure as? NativeFailure) == .expired {
            // The conversation offers the way back in; a closed window is not an error to report.
            if let bodyLease, !bodyLease.valid { closeBodyWindow(bodyLease, current: generation) }
            else if bodyLease == nil { verifiedUntil = nil; clearPrivateContent(); startEvents() }
            return
        } else if (failure as? NativeFailure) == .forbidden || (failure as? NativeFailure) == .contextChanged { clearPrivateContent() }
        let words = PhoneFailures.words(failure)
        switch blocking ? .alert : connection ? PhoneFailures.shownOnConnection(failure, retryable: retry != nil)
            : PhoneFailures.shown(failure, retryable: retry != nil) {
        case .alert: error = words
        case let .notice(again): notify(words, retry: again ? retry : nil)
        }
    }
    /** An ordinary failure in its own words, as a passing notice; `retry` only where asking again is safe. */
    func notify(_ words: String, retry: (@MainActor () async -> Void)? = nil) {
        let current = generation
        notices.show(PhoneNotice(kind: .failure, words: words, action: retry.map { run in
            ("重试", { @MainActor [weak self] in
                // Another computer, or this one again after a reconnect, is not where the failure happened.
                guard let self, self.generation == current else { return }
                await run()
            })
        }))
    }
    /** Dismisses any active transport-blocked toast once an inline reconnect banner takes over or transport recovers. */
    private func dismissTransportBlockedNotice() {
        guard let id = transportBlockedNoticeId else { return }
        notices.dismiss(id)
        transportBlockedNoticeId = nil
    }
    /** Explains why a user-initiated action could not run during Relay recovery or offline, avoiding duplicate reconnect surfaces. */
    func notifyTransportBlocked(_ words: String) {
        // When any inline reconnecting banner is already visible, suppress stacked reconnect toasts.
        if showsReconnectingBanner && hasVisibleReconnectSurface {
            dismissTransportBlockedNotice()
            return
        }
        let current = generation
        let canRetry = selectedHost != nil && !transportReady && !busy && !hasVisibleReconnectSurface
        let notice = PhoneNotice(
            kind: offline ? .failure : .warning,
            words: words,
            action: canRetry ? ("重试", { @MainActor [weak self] in
                guard let self, self.generation == current else { return }
                self.retryConnection()
            }) : nil
        )
        transportBlockedNoticeId = notice.id
        notices.show(notice)
    }
    /** A transient warning or uncertain-outcome notice in amber, with an optional safe follow-up action. */
    func notifyWarning(_ words: String, actionTitle: String? = nil, action: (@MainActor () async -> Void)? = nil) {
        let current = generation
        notices.show(PhoneNotice(
            kind: .warning,
            words: words,
            action: actionTitle.flatMap { title in
                action.map { run in
                    (title, { @MainActor [weak self] in
                        guard let self, self.generation == current else { return }
                        await run()
                    })
                }
            }
        ))
    }
    /** A plain fact in a passing notice, where nothing failed. */
    func inform(_ words: String) { notices.show(PhoneNotice(kind: .info, words: words)) }
    /** A list read from the computer just paired says once whether it can reach this phone with the App in the background. */
    private func mentionPushAfterPairing(_ value: NativeJSON) {
        guard let hostId = pushMentionAfterPairing, selectedHost?.id == hostId, value["host"] != .null else { return }
        pushMentionAfterPairing = nil
        if let reason = PhonePushOffer(value).reason(currentComputerName) { inform(reason) }
    }
    /** A change to the list just made, with 撤销 for five seconds; on another computer, or after a reconnect, it does nothing. */
    func offerUndo(_ words: String, undo: @escaping @MainActor () async -> Void) {
        let current = generation
        notices.show(PhoneNotice(kind: .undo, words: words, action: ("撤销", { @MainActor [weak self] in
            guard let self, self.generation == current else { return }
            await undo()
        })))
    }
    func withdrawWorkContent() {
        clearPrivateContent()
        Task { await refresh() }
    }
    private func clearPrivateContent() {
        notices.clear()
        transportBlockedNoticeId = nil
        questionDrafts.removeAll()
        requestedProject = nil; pendingProjectDrafts.removeAll(); projectPins = nil; projectPinWrite = nil
        settlingPendingIds.removeAll()
        agentDraftDestination = nil; codeSideQuestionDrafts.removeAll(); heldMentions.removeAll()
        agentProjectSelection = nil
        agentProjectReturn = nil
        agentProjectMarks = nil
        if questionAttention != nil { questionAttention = nil }
        agentTopicToOpen = nil
        agentInitialMode = nil
        agentsDashboardCache = nil
        agentRoomsSummaryCache = nil
        unifiedChatsCache = nil
        roomSnapshotIndexCache = nil
        agentRoomCache.removeAll()
        agentRoomCacheOrder.removeAll()
        agentRoomEtags.removeAll()
        for entry in inflightRoomReads.values { entry.task.cancel() }
        inflightRoomReads.removeAll()
        roomLive.clear()
        larkConversationsCache = nil
        warmedAgentSessions.removeAll()
        decisionFocus = nil
        resumeAfterListing = nil
        privateSnapshot.clear()
        boardSnapshotCache = nil
        clearWorkItemCache()
        clearWorkContent()
        createdHelper = nil
        cancelPreview()
        submittingRequestId = nil
        startingSessionPreview = nil
        deferredSummarySession = nil
        lastVolatileSummaryProjectionAt = nil
        detail = .null; detailFailed = nil; pending = []; pendingLoadedLease = nil; usageWarmupLease = nil; contentGeneration = UUID(); PreviewFiles.clear(); clearAttachments(); clearSessionBodyCaches(); windowCache.clear(); MarkdownCache.clear(); MarkdownStyle.clearCache(); PhoneConversation.clearCaches()
        awayMark = nil; awayFirstNew = nil
        // Reading positions are offsets by session, not content: they stay for this computer, so a session reopens where it was read.
        contentSearch = PhoneContentSearch(); forkDraft = nil; draftInserts = [:]; editPaths = [:]
        // Diffs, notes and handoffs are content: they go with the window, and the review page with them.
        reviewTarget = nil; sessionHandoffs = nil; handoffSignature = ""; handoffDraft = nil
        // Agents' names, duties and schedules came with the window and go with it.
        snapshot = PhoneAgents.takeDown(snapshot, proposals: &proposals, results: &agentResults)
    }
    var projectListConfirmed: Bool {
        #if LATCH_SCREENS
        if staged { return connected && privateSnapshot.confirmed }
        #endif
        return installedTransport.map { listPublication.hasDisplayed(on: $0) } == true
    }
    /** True once a live authenticated snapshot (never an offline cache or pre-sleep snapshot) is confirmed in foreground. */
    var hasLiveSnapshot: Bool {
        #if LATCH_SCREENS
        if staged { return connected }
        #endif
        return PhoneBadgePolicy.hasConfirmedLiveSnapshot(
            connected: connected,
            holding: hold.holding,
            parked: hold.parked,
            returningFromPark: returningFromPark,
            resumingHold: resumingHold,
            awaitingReturnSnapshot: awaitingReturnSnapshot,
            hasDisplayedList: installedTransport.map { listPublication.hasDisplayed(on: $0) } == true
        )
    }

    @discardableResult private func adoptSnapshot(_ checkpoint: NativeListCheckpoint, captured: UUID? = nil, windowOpen: Bool) -> Bool {
        guard captured.map(privateSnapshot.accepts) ?? true else { return false }
        return listPublication.apply(checkpoint, on: installedTransport) { value in
            self.displaySnapshot(value, live: true, captured: captured, windowOpen: windowOpen)
        }
    }
    @discardableResult private func displaySnapshot(_ value: NativeJSON, live: Bool, captured: UUID? = nil, windowOpen: Bool = false) -> Bool {
        if let instance = value["instanceId"].string, snapshot["instanceId"].string == instance,
           let revision = value["revision"].integer, let applied = snapshot["revision"].integer, revision < applied { return false }
        let keys = ["status", "scopes", "dataScope"]
        let changedScope = snapshot != .null && keys.contains(where: { snapshot["device"][$0] != value["device"][$0] })
        let changedInstance = snapshot["instanceId"].string.map { $0 != value["instanceId"].string } ?? false
        let withdraw = changedScope || changedInstance
        if withdraw {
            if waitingForSessionList { sessionId = nil }
            clearPrivateContent(); heldDrafts.clear()
        }
        // Adopted on a copy: an unchanged window state must not publish the model again on every list read.
        var adopting = privateSnapshot
        guard let projected = adopting.adopt(value, captured: withdraw ? privateSnapshot.epoch : captured ?? privateSnapshot.epoch,
            windowOpen: windowOpen && !withdraw) else { return false }
        if adopting.confirmed != privateSnapshot.confirmed { privateSnapshot = adopting }
        if changedInstance { hostClock.reset() }
        let hostTime = PhoneTime.parse(value["hostTime"])
        // A cached list is old by definition: it says when it was true, not what the Host's clock reads now.
        if live, let hostTime { hostClock.observe(hostTime: hostTime) }
        let previousSources = workItemsShown ? snapshot["tasks"].array : []
        timeline.recordOnce(.listVisible)
        let next = PhoneSessions.projectingCurrentSummary(snapshot: projected, detail: detail, sessionId: sessionId, cached: detailCached)
        // A reading that moved only the Host's clock keeps the list, its caches and every view drawn from it.
        if !PhoneSessions.sameListing(next, snapshot) { snapshot = next }
        reconcileWorkSources(previousSources)
        if live {
            var bumpedLiveVersion = false
            if let transport = installedTransport {
                let transportId = ObjectIdentifier(transport)
                if lastLiveTransportId != transportId {
                    lastLiveTransportId = transportId
                    liveSnapshotVersion &+= 1
                    bumpedLiveVersion = true
                }
            }
            if !hold.holding, awaitingReturnSnapshot {
                awaitingReturnSnapshot = false
                if !bumpedLiveVersion { liveSnapshotVersion &+= 1 }
            }
            if hold.holding {
                // Drive local grace alerts, Home Screen badge and companion Live Activity finish cards directly in the
                // data layer while backgrounded (SwiftUI view updates are suspended in `.background`).
                PhoneNotificationCoordinator.shared.handleBackgroundSnapshot(
                    host: selectedHost,
                    snapshot: snapshot,
                    otherComputerUrgentCount: otherComputerGroups.reduce(0) { $0 + $1.items.count }
                )
                if let hostId = selectedHost?.id {
                    QuestionLiveActivity.shared.reconcileBackground(
                        computer: hostId,
                        snapshot: snapshot,
                        hostClockOffset: hostClockOffset,
                        onSettled: { [weak self] computer, session in
                            self?.noteSettledSession(computer: computer, session: session)
                        }
                    )
                }
            } else {
                updateQuestionAttention()
                refreshReviewShortcuts()
                flushPendingAttends()
                if resumeAfterListing != nil { Task { await restoreListedSession() } }
                mentionPushAfterPairing(value)
            }
        }
        if live { noteHeard() } else if let hostTime { lastConfirmed = hostTime }
        if live, let computer = selectedHost?.id {
            QuotaWidgetWriter.note(snapshot["catalog"], computer: computer, hostNow: hostNow(), hostOffset: hostClockOffset)
            if let bodyLease, bodyLease.valid { warmDefaultUsageIfNeeded(lease: bodyLease) }
        }
        scheduleBookRefresh(
            hint: value["host"]["native"]["discoveryEpoch"].string,
            directoryHint: value["host"]["native"]["directoryEpoch"].string,
            relayHint: value["host"]["native"]["relayEpoch"].string,
            force: live && shouldForceBookRefresh(for: selectedHost)
        )
        return true
    }

    func updateQuestionAttention(computer: String? = nil) {
        let next = (computer ?? selectedHost?.id).flatMap {
            PhoneQuestionAttention(computer: $0, snapshot: snapshot, hostClockOffset: hostClockOffset)
        }
        if next != questionAttention { questionAttention = next }
        if let link = pendingQuestionLink {
            guard link.expires > Date() else { pendingQuestionLink = nil; return }
            guard readyForNotificationNavigation else { return }
            let hostId = computer ?? selectedHost?.id
            guard let hostId, link.computer == nil || link.computer == hostId else { return }
            switch link.target {
            case let .session(session):
                if snapshot["tasks"].array.contains(where: { $0["id"].string == session && !$0["archived"].bool }) {
                    pendingQuestionLink = nil
                    Task { await openNotifiedSession(computer: hostId, session: session) }
                } else if snapshot["tasksComplete"].bool {
                    pendingQuestionLink = nil
                }
            case .list:
                pendingQuestionLink = nil
                openPendingList()
            case .running:
                guard let next else { return }
                pendingQuestionLink = nil
                if let session = next.runningSessions.first ?? next.sessions.first ?? next.approvalSessions.first {
                    Task { await openNotifiedSession(computer: next.computer, session: session) }
                }
            case .settled:
                guard let next else { return }
                pendingQuestionLink = nil
                if let settled = lastSettledSession, settled.computer == next.computer,
                   snapshot["tasks"].array.contains(where: { $0["id"].string == settled.session && !$0["archived"].bool }) {
                    Task { await openNotifiedSession(computer: settled.computer, session: settled.session) }
                } else {
                    openPendingList()
                }
            case .any:
                guard let next else { return }
                pendingQuestionLink = nil
                if let session = next.sessions.first ?? next.approvalSessions.first ?? next.runningSessions.first {
                    Task { await openNotifiedSession(computer: next.computer, session: session) }
                }
            }
        }
    }

    /** Opens the Code session list (e.g. from a multi-session Live Activity tap) without exposing session identifiers. */
    func openPendingList() {
        guard storageAvailable, !hold.holding else {
            queuePendingQuestionLink(computer: selectedHost?.id, target: .list)
            return
        }
        PhoneKeyboard.dismiss()
        resumeAfterListing = nil
        showWorkItems(false)
        reviewTarget = nil
        newSessionDraft = nil
        tab = .code
        if sessionId != nil { closeSession() }
    }

    func noteSettledSession(computer: String, session: String) {
        lastSettledSession = (computer, session)
    }

    /** Opens the recently completed/failed session from a Live Activity finish card, falling back to the list. */
    func openPendingSettled() async {
        guard readyForNotificationNavigation else {
            queuePendingQuestionLink(computer: selectedHost?.id, target: .settled)
            return
        }
        if let settled = lastSettledSession, settled.computer == selectedHost?.id,
           snapshot["tasks"].array.contains(where: { $0["id"].string == settled.session && !$0["archived"].bool }) {
            await openNotifiedSession(computer: settled.computer, session: settled.session)
        } else {
            openPendingList()
        }
    }

    /** Opens the active running session through the live authenticated list (falls back to list when none runs). */
    func openPendingRunning() async {
        guard let attention = questionAttention, readyForNotificationNavigation else {
            queuePendingQuestionLink(computer: selectedHost?.id, target: .running)
            return
        }
        if let target = attention.runningSessions.first {
            await openNotifiedSession(computer: attention.computer, session: target)
        } else {
            openPendingList()
        }
    }

    func openDelegatedTask(_ task: PhoneDelegatedTask, sourceId: String? = nil) async {
        guard tab == .agents, connected, storageAvailable, !hold.holding, sourceId == nil || sessionId == sourceId,
              delegatedAttention(sourceId: sourceId).contains(task) else { return }
        PhoneKeyboard.dismiss()
        showWorkItems(false); reviewTarget = nil; tab = .code
        // Opened from the list, not from a notification's 核对并批准: nothing is marked as chosen.
        decisionFocus = task.approval.map { ($0, PhonePushHint.Intent.view) }
        await openSession(task.id, fromInbox: true)
    }

    /** Opens a notified session on the selected computer through its live, authorized list. */
    func openNotifiedSession(computer: String? = nil, session: String? = nil) async {
        guard readyForNotificationNavigation, hasScope("view") else {
            if let session {
                queuePendingQuestionLink(computer: computer ?? selectedHost?.id, target: .session(session))
            } else if computer == nil {
                queuePendingQuestionLink(computer: selectedHost?.id, target: .any)
            }
            return
        }
        guard computer == nil || computer == selectedHost?.id else { return }
        let target: String
        if let session {
            target = session
        } else if let attention = questionAttention,
                  let defaultTarget = attention.sessions.first ?? attention.approvalSessions.first ?? attention.runningSessions.first {
            target = defaultTarget
        } else {
            if computer == nil { queuePendingQuestionLink(computer: selectedHost?.id, target: .any) }
            return
        }
        if PhoneAgentRooms.validRoomId(target) {
            if agentRoomSummary(target) == nil, !privateSnapshot.confirmed {
                queuePendingQuestionLink(computer: computer ?? selectedHost?.id, target: .session(target))
                return
            }
            resumeAfterListing = nil
            showWorkItems(false); reviewTarget = nil
            _ = openNotifiedRoom(target)
            return
        }
        guard let row = snapshot["tasks"].array.first(where: { $0["id"].string == target && !$0["archived"].bool }) else {
            if !snapshot["tasksComplete"].bool {
                queuePendingQuestionLink(computer: computer ?? selectedHost?.id, target: .session(target))
            }
            return
        }
        resumeAfterListing = nil
        showWorkItems(false); reviewTarget = nil
        if openRoomMember(row) { return }
        if PhoneSpaces.split(snapshot), let owner = PhoneAgentChat.owner(row) {
            selectAgent(owner, topic: target)
        } else {
            tab = .code
        }
        if sessionId != target || !hasContentWindow || detailCached || detail["summary"]["id"].string != target {
            await openSession(target)
        }
    }

    /** Taps navigate only through a live, authorized list. The widget URL never carries an identifier. */
    func requestPendingQuestion(computer: String? = nil, session: String? = nil) async {
        guard let attention = questionAttention, readyForNotificationNavigation else {
            if computer == nil && session == nil {
                queuePendingQuestionLink(computer: selectedHost?.id, target: .any)
            }
            return
        }
        if session == nil && attention.sessions.isEmpty {
            await openNotifiedSession(computer: computer, session: nil)
            return
        }
        guard computer == nil || computer == attention.computer, let target = session ?? attention.sessions.first,
              attention.sessions.contains(target), let row = snapshot["tasks"].array.first(where: { $0["id"].string == target }) else { return }
        resumeAfterListing = nil
        showWorkItems(false); reviewTarget = nil
        if openRoomMember(row) { return }
        if PhoneSpaces.split(snapshot), let owner = PhoneAgentChat.owner(row) {
            selectAgent(owner, topic: target)
        } else {
            tab = .code
        }
        if sessionId != target || !hasContentWindow || detailCached || detail["summary"]["id"].string != target || detail["questions"].array.isEmpty {
            await openSession(target)
        }
    }
}
