import Foundation

/** Fixed execution phase vocabulary for a running session (safe for Lock Screen and Dynamic Island). */
public enum PhoneRunningActivity: String, Equatable, Hashable, Sendable, CaseIterable {
    case starting
    case model
    case command
    case tool
    case queued
    case silent
    case working

    /** Single-session progress headline. */
    public var headline: String {
        switch self {
        case .starting: "正在启动会话"
        case .model: "正在等待模型回复"
        case .command: "正在运行命令"
        case .tool: "正在使用工具"
        case .queued: "正在排队等待"
        case .silent: "长时间无新输出"
        case .working: "会话正在运行"
        }
    }

    /** Short phase word for compact Dynamic Island and multi-session breakdowns. */
    public var shortLabel: String {
        switch self {
        case .starting: "启动中"
        case .model: "等模型"
        case .command: "跑命令"
        case .tool: "用工具"
        case .queued: "排队中"
        case .silent: "无输出"
        case .working: "运行中"
        }
    }

    /** SF Symbol name matching each phase. */
    public var symbol: String {
        switch self {
        case .starting: "power.circle.fill"
        case .model: "sparkles"
        case .command: "terminal.fill"
        case .tool: "wrench.and.screwdriver.fill"
        case .queued: "hourglass"
        case .silent: "clock.badge.exclamationmark"
        case .working: "bolt.horizontal.circle.fill"
        }
    }

    /** Coarse 3-stage lifecycle index (0: 启动, 1: 思考/模型, 2: 执行工具/命令); nil when queued or silent. */
    public var stageIndex: Int? {
        switch self {
        case .starting: 0
        case .model, .working: 1
        case .command, .tool: 2
        case .queued, .silent: nil
        }
    }
}

/** Bounded plan step progress read from an open session's detail. */
public struct PhonePlanProgress: Equatable, Sendable {
    public let done: Int
    public let total: Int
    public init?(done: Int, total: Int) {
        guard (1...999).contains(total), (0...total).contains(done) else { return nil }
        self.done = done
        self.total = total
    }
}

/** Terminal outcome of a recently running session for Live Activity finish cards (zero polling). */
public struct PhoneTerminalOutcome: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case completed
        case failed
    }
    public let kind: Kind
    public let session: String
    public let presetAgent: String?
    public let isPrivate: Bool
    public let publicTitle: String?
    public let reason: String?
}

/** In-memory summary of one running session from the authenticated snapshot. */
public struct PhoneRunningSession: Equatable, Sendable {
    public let session: String
    public let activity: PhoneRunningActivity
    /** Stable timer anchor on the device clock (quantized to 2s to avoid ActivityKit churn). */
    public let startedAt: Date?
    /** Allowlisted preset ID (e.g. "codex", "claude-agent"); nil for custom/unknown harnesses. */
    public let presetAgent: String?
    /** Personal Agent chats and agentPrivate sessions never expose their title outside the app. */
    public let isPrivate: Bool
    /** Sanitized public session title; only sealed via App Group Keychain before leaving the app. */
    public let publicTitle: String?
}

/** Phase counts across all concurrently running sessions (bounded non-negative integers only). */
public struct PhoneRunningBreakdown: Equatable, Sendable {
    public let starting: Int
    public let model: Int
    public let command: Int
    public let tool: Int
    public let queued: Int
    public let silent: Int
    public let working: Int

    public init(starting: Int = 0, model: Int = 0, command: Int = 0, tool: Int = 0, queued: Int = 0, silent: Int = 0, working: Int = 0) {
        self.starting = starting; self.model = model; self.command = command
        self.tool = tool; self.queued = queued; self.silent = silent; self.working = working
    }

    public init(sessions: [PhoneRunningSession]) {
        var starting = 0, model = 0, command = 0, tool = 0, queued = 0, silent = 0, working = 0
        for item in sessions {
            switch item.activity {
            case .starting: starting += 1
            case .model: model += 1
            case .command: command += 1
            case .tool: tool += 1
            case .queued: queued += 1
            case .silent: silent += 1
            case .working: working += 1
            }
        }
        self.init(starting: starting, model: model, command: command, tool: tool, queued: queued, silent: silent, working: working)
    }

    /** Crisp Chinese summary of non-zero phases, prioritizing active work and silent warnings. */
    public var summaryText: String? {
        let parts: [(Int, String)] = [
            (command, "跑命令"),
            (tool, "用工具"),
            (model, "等模型"),
            (starting, "启动中"),
            (queued, "排队中"),
            (silent, "无输出"),
            (working, "运行中"),
        ].filter { $0.0 > 0 }
        guard !parts.isEmpty else { return nil }
        return parts.prefix(3).map { "\($0.0) \($0.1)" }.joined(separator: " · ")
    }
}

/** In-memory targets from the selected computer's authenticated list. Only fixed status facts and sealed previews leave the app. */
public struct PhoneQuestionAttention: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        public let session: String
        public let count: Int
    }
    public let computer: String
    public let entries: [Entry]
    public let approvalSessions: [String]
    public let runningSessions: [String]
    public let runningDetails: [PhoneRunningSession]
    public let runningBreakdown: PhoneRunningBreakdown
    public var sessions: [String] { entries.map(\.session) }
    public var primaryRunning: PhoneRunningSession? { runningDetails.first }

    public init?(computer: String, snapshot: NativeJSON, hostClockOffset: TimeInterval = 0, now: Date = Date()) {
        let device = snapshot["device"], scopes = device["scopes"].array
        guard device["status"].string == "active", scopes.contains(.string("view")), scopes.contains(.string("run")),
              snapshot["tasksComplete"].bool, case let .array(tasks) = snapshot["tasks"] else { return nil }
        self.computer = computer
        var seenQuestions = Set<String>()
        var seenApprovals = Set<String>()
        var seenRunning = Set<String>()
        var questionList: [Entry] = []
        var approvalList: [String] = []
        var runningList: [String] = []
        var detailList: [PhoneRunningSession] = []
        let explicitApprovalSessions = Set(snapshot["approvals"].array.compactMap { $0["sessionId"].string })
        let catalog = snapshot["catalog"]
        for task in tasks {
            guard !task["archived"].bool, let id = task["id"].string, PhoneComputers.listable(id) else { continue }
            let cancelling = task["live"]["activity"].string == "cancelling"
            let count = task["pendingQuestions"].integer ?? 0
            if PhoneSessions.waitsOnYou(task), count > 0, seenQuestions.insert(id).inserted {
                questionList.append(Entry(session: id, count: Int(clamping: count)))
            } else if !cancelling, (task["status"].string == "waiting-approval" || explicitApprovalSessions.contains(id)),
                      seenApprovals.insert(id).inserted {
                approvalList.append(id)
            } else if !cancelling, task["status"].string == "running", task["teamOf"] == .null, seenRunning.insert(id).inserted {
                runningList.append(id)
                detailList.append(Self.runningDetail(id: id, task: task, catalog: catalog, hostClockOffset: hostClockOffset, now: now))
            }
        }
        entries = questionList
        approvalSessions = approvalList
        runningSessions = runningList
        runningDetails = detailList
        runningBreakdown = PhoneRunningBreakdown(sessions: detailList)
    }

    public func newlyWaiting(since previous: Self?, excluding visibleSession: String?) -> Entry? {
        guard let previous, previous.computer == computer else { return nil }
        let old = Dictionary(uniqueKeysWithValues: previous.entries.map { ($0.session, $0.count) })
        return entries.first { $0.session != visibleSession && $0.count > old[$0.session, default: 0] }
    }

    /**
     * Detects whether a previously running session settled cleanly (`completed`) or abnormally (`failed`)
     * so a companion Live Activity can linger briefly with its final outcome before iOS auto-dismisses it.
     * Intentional cancellations without unknown results return `nil` for immediate dismissal.
     */
    public static func terminalOutcome(for previousRunning: [PhoneRunningSession], in snapshot: NativeJSON) -> PhoneTerminalOutcome? {
        guard !previousRunning.isEmpty, case let .array(tasks) = snapshot["tasks"] else { return nil }
        let byId = Dictionary(uniqueKeysWithValues: tasks.compactMap { task -> (String, NativeJSON)? in
            guard let id = task["id"].string else { return nil }
            return (id, task)
        })
        var completedCandidate: PhoneTerminalOutcome?
        for prev in previousRunning {
            guard let task = byId[prev.session], !task["archived"].bool else { continue }
            let status = task["status"].string ?? ""
            guard status != "running" && status != "waiting-approval" else { continue }
            let runOutcome = task["runOutcome"].string
            let endReason = task["runEnd"]["reason"].string
            let unknownCount = task["runEnd"]["unknownResultCount"].integer.map { Int(clamping: $0) }
                ?? task["runEnd"]["unknownResults"].array.count
            let isPrivate = prev.isPrivate || task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil
            let title = isPrivate ? nil : (sanitizedPublicTitle(task["title"].string) ?? prev.publicTitle)
            if unknownCount > 0 {
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: "unknown-outcome")
            }
            if status == "failed" || runOutcome == "failed" {
                let safeReason = (endReason == "login-required" || endReason == "process-exited" || endReason == "turn-ended") ? endReason : nil
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: safeReason)
            }
            if status == "interrupted", endReason == "login-required" || endReason == "process-exited" || endReason == "turn-ended" {
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: endReason)
            }
            if status == "idle", runOutcome == nil || runOutcome == "completed", completedCandidate == nil {
                completedCandidate = PhoneTerminalOutcome(kind: .completed, session: prev.session, presetAgent: prev.presetAgent,
                                                          isPrivate: isPrivate, publicTitle: title, reason: nil)
            }
        }
        return completedCandidate
    }

    /** Reads bounded plan step counts from an open session's detail. */
    public static func planProgress(from detail: NativeJSON, matching sessionId: String) -> PhonePlanProgress? {
        guard detail["summary"]["id"].string == sessionId, case let .array(steps) = detail["plan"], !steps.isEmpty else { return nil }
        let total = min(steps.count, 999)
        let done = steps.prefix(total).reduce(0) { count, entry in
            count + (entry["status"].string == "completed" ? 1 : 0)
        }
        return PhonePlanProgress(done: done, total: total)
    }

    private static func runningDetail(
        id: String, task: NativeJSON, catalog: NativeJSON, hostClockOffset: TimeInterval, now: Date
    ) -> PhoneRunningSession {
        let live = task["live"]
        let activity = classifyActivity(live)
        let startedAt = timerAnchor(live: live, activity: activity, hostClockOffset: hostClockOffset, now: now)
        let harnessId = task["account"].string ?? task["harnessId"].string
        let preset = presetAgent(harnessId: harnessId, catalog: catalog)
        let isPrivate = task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil
        let title: String? = isPrivate ? nil : sanitizedPublicTitle(task["title"].string)
        return PhoneRunningSession(session: id, activity: activity, startedAt: startedAt,
                                   presetAgent: preset, isPrivate: isPrivate, publicTitle: title)
    }

    private static func classifyActivity(_ live: NativeJSON) -> PhoneRunningActivity {
        if live["silent"].bool { return .silent }
        if live["queued"].bool || live["harnessQueue"] != .null || (live["queuedFor"].string.map { !$0.isEmpty } ?? false) {
            return .queued
        }
        switch live["activity"].string {
        case "starting": return .starting
        case "model": return .model
        case "command": return .command
        case "tool": return .tool
        default: return .working
        }
    }

    private static func timerAnchor(
        live: NativeJSON, activity: PhoneRunningActivity, hostClockOffset: TimeInterval, now: Date
    ) -> Date? {
        guard activity != .silent, live["runWaitingSince"] == .null,
              let hostStart = PhoneTime.parse(live["runStartedAt"]) else { return nil }
        let waitSeconds = Double(live["runWaitMs"].integer ?? 0) / 1000
        let rawAnchor = hostStart.timeIntervalSince1970 + waitSeconds - hostClockOffset
        let clamped = min(rawAnchor, now.timeIntervalSince1970)
        // Quantize to 2-second buckets so slight RTT/clock-offset jitter does not churn ActivityKit updates.
        let quantized = (clamped / 2).rounded() * 2
        return Date(timeIntervalSince1970: quantized)
    }

    private static func presetAgent(harnessId: String?, catalog: NativeJSON) -> String? {
        guard let harnessId else { return nil }
        let info = PhoneStart.harness(catalog, harnessId)
        for candidate in [info["presetId"].string, info["capabilities"]["display"]["mark"].string, PhoneStart.removedMark(harnessId)] {
            if let candidate, PhoneStart.presetName(candidate) != nil { return candidate }
        }
        return nil
    }

    private static func sanitizedPublicTitle(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let clean = PhoneConversation.visible(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean != "会话", clean != "新会话" else { return nil }
        let clipped = String(clean.unicodeScalars.prefix(96)).trimmingCharacters(in: .whitespacesAndNewlines)
        return clipped.isEmpty ? nil : clipped
    }
}

/** Tracks the Host's authoritative `notifications` feed in memory for foreground non-modal banners on iPhone and iPad. */
public struct PhoneForegroundFeed: Sendable {
    public enum Kind: String, Equatable, Sendable {
        case approval
        case question
        case completed
        case failed

        public var rank: Int {
            switch self {
            case .approval, .question: 3
            case .failed: 2
            case .completed: 1
            }
        }

        public var isStateful: Bool {
            self != .completed
        }
    }

    public struct Banner: Equatable, Sendable {
        public let computer: String
        public let eventId: String
        public let session: String
        public let kind: Kind
        public let stateful: Bool
        public let feedKind: String?
        public let endReason: String?
        public let unknownCount: Int?
        public let projectName: String?
        public let agentName: String?
        public let risk: String?
        public let questionCount: Int?

        public init(
            computer: String,
            eventId: String,
            session: String,
            kind: Kind,
            stateful: Bool,
            feedKind: String? = nil,
            endReason: String? = nil,
            unknownCount: Int? = nil,
            projectName: String? = nil,
            agentName: String? = nil,
            risk: String? = nil,
            questionCount: Int? = nil
        ) {
            self.computer = computer
            self.eventId = eventId
            self.session = session
            self.kind = kind
            self.stateful = stateful
            self.feedKind = feedKind
            self.endReason = endReason
            self.unknownCount = unknownCount
            self.projectName = projectName
            self.agentName = agentName
            self.risk = risk
            self.questionCount = questionCount
        }
    }

    public static let maxQueueSize = 6

    private var computer: String?
    private var watermark: UInt64?
    private var previousQuestionAttention: PhoneQuestionAttention?

    public init() {}

    public mutating func reset() {
        computer = nil
        watermark = nil
        previousQuestionAttention = nil
    }

    /** Advances the feed and merges fresh items into a bounded priority queue (decision > problem > completed). */
    public mutating func observeQueue(
        computer currentComputer: String?,
        snapshot: NativeJSON,
        visibleSession: String?,
        currentQueue: [Banner]
    ) -> [Banner] {
        guard let currentComputer else {
            reset()
            return []
        }
        if computer != currentComputer {
            computer = currentComputer
            watermark = nil
            previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
        }
        let taskIds = Set(snapshot["tasks"].array.filter { !$0["archived"].bool }.compactMap { $0["id"].string })
        var queue = currentQueue.filter { banner in
            banner.computer == currentComputer && banner.session != visibleSession && taskIds.contains(banner.session)
        }

        let feed = snapshot["notifications"]
        if let sequence = feed["sequence"].integer, case let .array(rawItems) = feed["items"], case let .array(rawActive) = feed["activeIds"] {
            let activeIds = Set(rawActive.compactMap(\.string))
            queue.removeAll { $0.stateful && !activeIds.contains($0.eventId) }
            defer { previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot) }
            guard let prevWatermark = watermark, sequence >= prevWatermark else {
                watermark = sequence
                return queue
            }
            watermark = max(prevWatermark, sequence)
            var byEventId = Dictionary(uniqueKeysWithValues: queue.map { ($0.eventId, $0) })
            for item in rawItems {
                guard let banner = Self.banner(from: item, computer: currentComputer, prevWatermark: prevWatermark,
                                               visibleSession: visibleSession, taskIds: taskIds) else { continue }
                byEventId[banner.eventId] = banner
            }
            return Self.sortQueue(Array(byEventId.values))
        }

        // Legacy fallback when `snapshot.notifications` is absent.
        let nextQuestions = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
        defer { previousQuestionAttention = nextQuestions }
        queue.removeAll { $0.kind == .question && !(nextQuestions?.sessions.contains($0.session) ?? false) }
        if let fresh = nextQuestions?.newlyWaiting(since: previousQuestionAttention, excluding: visibleSession) {
            let banner = Banner(computer: currentComputer, eventId: "qst:\(fresh.session):\(fresh.count)",
                                session: fresh.session, kind: .question, stateful: true, questionCount: fresh.count)
            queue.removeAll { $0.eventId == banner.eventId }
            queue.append(banner)
            return Self.sortQueue(queue)
        }
        return queue
    }

    /**
     * Observes newly arrived feed events while the app is still connected during its 30s background grace window,
     * returning fresh items eligible for a local fallback notification when APNs is not active.
     */
    public mutating func observeBackground(computer currentComputer: String?, snapshot: NativeJSON) -> [Banner] {
        guard let currentComputer else {
            reset()
            return []
        }
        if computer != currentComputer {
            computer = currentComputer
            watermark = nil
            previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
            return []
        }
        let feed = snapshot["notifications"]
        guard let sequence = feed["sequence"].integer, case let .array(rawItems) = feed["items"] else { return [] }
        guard let prevWatermark = watermark, sequence >= prevWatermark else {
            watermark = sequence
            return []
        }
        watermark = max(prevWatermark, sequence)
        let taskIds = Set(snapshot["tasks"].array.filter { !$0["archived"].bool }.compactMap { $0["id"].string })
        var fresh: [Banner] = []
        for item in rawItems {
            guard let banner = Self.banner(from: item, computer: currentComputer, prevWatermark: prevWatermark,
                                           visibleSession: nil, taskIds: taskIds) else { continue }
            fresh.append(banner)
        }
        return Self.sortQueue(fresh)
    }

    public mutating func observe(
        computer currentComputer: String?,
        snapshot: NativeJSON,
        visibleSession: String?,
        currentBanner: Banner?
    ) -> Banner? {
        let initial = currentBanner.map { [$0] } ?? []
        return observeQueue(computer: currentComputer, snapshot: snapshot, visibleSession: visibleSession, currentQueue: initial).first
    }

    private static func banner(
        from item: NativeJSON,
        computer currentComputer: String,
        prevWatermark: UInt64,
        visibleSession: String?,
        taskIds: Set<String>
    ) -> Banner? {
        guard let seq = item["seq"].integer, seq > prevWatermark,
              let eventId = item["eventId"].string, !eventId.isEmpty,
              let session = item["sessionId"].string, PhoneComputers.listable(session),
              session != visibleSession, taskIds.contains(session),
              let rawKind = item["kind"].string,
              let mapped = Self.mapKind(rawKind, category: item["category"].string) else { return nil }
        let stateful = Self.isStatefulFeedKind(rawKind)
        if stateful && !item["active"].bool { return nil }
        return Banner(
            computer: currentComputer,
            eventId: eventId,
            session: session,
            kind: mapped,
            stateful: stateful,
            feedKind: rawKind,
            endReason: item["endReason"].string,
            unknownCount: item["unknownCount"].integer.map { Int(clamping: $0) },
            projectName: item["projectName"].string,
            agentName: item["agentName"].string,
            risk: item["risk"].string,
            questionCount: item["questionCount"].integer.map { Int(clamping: $0) }
        )
    }

    private static func sortQueue(_ items: [Banner]) -> [Banner] {
        Array(items.sorted { lhs, rhs in
            if lhs.kind.rank != rhs.kind.rank { return lhs.kind.rank > rhs.kind.rank }
            return lhs.eventId > rhs.eventId
        }.prefix(maxQueueSize))
    }

    private static func mapKind(_ rawKind: String, category: String?) -> Kind? {
        switch rawKind {
        case "approval", "plan-approval", "proposal-ready": return .approval
        case "question", "stuck": return .question
        case "completed", "team-ready", "schedule-result", "pr-feedback": return .completed
        case "failed", "unknown-outcome", "schedule-paused": return .failed
        default:
            switch category {
            case "decision": return .approval
            case "ready": return .completed
            case "problem": return .failed
            default: return nil
            }
        }
    }

    private static func isStatefulFeedKind(_ rawKind: String) -> Bool {
        switch rawKind {
        case "approval", "plan-approval", "question", "proposal-ready", "stuck", "unknown-outcome", "failed", "schedule-paused":
            return true
        default:
            return false
        }
    }
}

/** Pure value-type Notification Center model for iOS derived directly from `snapshot.notifications` and live tasks. */
public struct PhoneNotificationEntry: Identifiable, Equatable, Sendable {
    public enum Category: String, Equatable, Hashable, Sendable, CaseIterable {
        case decision
        case problem
        case ready

        public var rank: Int {
            switch self {
            case .decision: 3
            case .problem: 2
            case .ready: 1
            }
        }
    }

    public let id: String
    public let category: Category
    public let kind: String
    public let sessionId: String
    public let sessionTitle: String?
    public let projectName: String?
    public let agentName: String?
    public let endReason: String?
    public let unknownCount: Int?
    public let questionCount: Int?
    public let risk: String?
    public let at: Date?
    public let active: Bool
    public let unread: Bool
    public let isPrivate: Bool

    public var headline: String {
        switch kind {
        case "approval":
            return risk == "elevated" ? "高风险审批等你确认" : "有审批等你处理"
        case "plan-approval":
            return "实现方案已就绪，等你确认"
        case "proposal-ready":
            return "团队分工草案待确认"
        case "question":
            if let count = questionCount, count > 1 { return "有 \(count) 个问题等你回答" }
            return "有问题等你回答"
        case "stuck":
            return "会话遇到阻塞，等你处理"
        case "unknown-outcome":
            if let count = unknownCount, count > 0 { return "有 \(count) 条结果未知待核对" }
            return "有结果未知待核对"
        case "schedule-paused":
            return "定时任务已暂停"
        case "schedule-result":
            return "定时任务已完成"
        case "team-ready":
            return "团队本轮已完成汇总"
        case "pr-feedback":
            return "PR 有新反馈"
        case "failed":
            switch endReason {
            case "login-required": return "需要重新登录后继续"
            case "process-exited": return "Agent 进程意外退出"
            case "turn-ended": return "会话回合意外中断"
            default: return "会话执行失败"
            }
        default:
            return category == .problem ? "会话需要你查看" : "会话已完成"
        }
    }
}

public struct PhoneNotificationSummary: Equatable, Sendable {
    public let entries: [PhoneNotificationEntry]
    public let decisionCount: Int
    public let problemCount: Int
    public let readyUnreadCount: Int
    public let badgeCount: Int
    public let urgentBadgeCount: Int
    public let unreadCount: Int

    public static let empty = PhoneNotificationSummary(
        entries: [], decisionCount: 0, problemCount: 0, readyUnreadCount: 0, badgeCount: 0, urgentBadgeCount: 0, unreadCount: 0
    )
}

public enum PhoneNotificationInbox {
    private static let maxItems = 40

    public static func build(
        snapshot: NativeJSON,
        readIds: Set<String>,
        dismissedIds: Set<String>
    ) -> PhoneNotificationSummary {
        guard case let .array(tasks) = snapshot["tasks"] else { return .empty }
        var tasksById: [String: NativeJSON] = [:]
        tasksById.reserveCapacity(tasks.count)
        for task in tasks {
            if let id = task["id"].string { tasksById[id] = task }
        }

        let workspaceNames = Dictionary(uniqueKeysWithValues: snapshot["catalog"]["workspaces"].array.compactMap { ws -> (String, String)? in
            guard let id = ws["id"].string, id != "default", let name = ws["name"].string, !name.isEmpty else { return nil }
            return (id, PhoneConversation.visible(name))
        })

        var byId: [String: PhoneNotificationEntry] = [:]
        var coveredSessionCategories = Set<String>()
        let activeFeedIds: Set<String>? = {
            guard case let .array(raw) = snapshot["notifications"]["activeIds"] else { return nil }
            return Set(raw.compactMap(\.string))
        }()

        // 1. Authoritative Host notification feed items.
        if case let .array(feedItems) = snapshot["notifications"]["items"] {
            for item in feedItems {
                guard let eventId = item["eventId"].string, !eventId.isEmpty,
                      let sessionId = item["sessionId"].string, PhoneComputers.listable(sessionId),
                      let rawCat = item["category"].string,
                      let category = PhoneNotificationEntry.Category(rawValue: rawCat),
                      let kind = item["kind"].string else { continue }
                let task = tasksById[sessionId]
                if task?["archived"].bool == true { continue }
                let active = activeFeedIds?.contains(eventId) ?? item["active"].bool
                if category == .decision && !active { continue }
                coveredSessionCategories.insert("\(sessionId)\u{0}\(category.rawValue)")
                if dismissedIds.contains(eventId) && !(category == .decision && active) { continue }
                let isPrivate = task.map { $0["agentPrivate"].bool || $0["personal"] != .null || PhoneAgentChat.owner($0) != nil } ?? false
                let rawTitle = item["sessionTitle"].string ?? task?["title"].string
                let sessionTitle = rawTitle.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanTitle = sessionTitle.flatMap { $0.isEmpty ? nil : $0 }
                let projectName = item["projectName"].string ?? task?["workspaceId"].string.flatMap { workspaceNames[$0] }
                let agentName = item["agentName"].string
                let unread: Bool = switch category {
                case .decision: active
                case .problem: active && !readIds.contains(eventId)
                case .ready: !readIds.contains(eventId)
                }
                byId[eventId] = PhoneNotificationEntry(
                    id: eventId,
                    category: category,
                    kind: kind,
                    sessionId: sessionId,
                    sessionTitle: cleanTitle,
                    projectName: projectName,
                    agentName: agentName,
                    endReason: item["endReason"].string,
                    unknownCount: item["unknownCount"].integer.map { Int(clamping: $0) },
                    questionCount: item["questionCount"].integer.map { Int(clamping: $0) },
                    risk: item["risk"].string,
                    at: PhoneTime.parse(item["at"]),
                    active: active,
                    unread: unread,
                    isPrivate: isPrivate
                )
            }
        }

        // 2. Hydrate live pending approvals not yet covered by feed.
        for approval in snapshot["approvals"].array {
            guard let id = approval["id"].string, let sessionId = approval["sessionId"].string,
                  let task = tasksById[sessionId], !task["archived"].bool, task["live"]["activity"].string != "cancelling" else { continue }
            let eventId = "apr:\(id)"
            if byId[eventId] != nil { continue }
            let isPlan = approval["plan"].bool || approval["tool"]["plan"].bool
            let isElevated = approval["risk"].string == "R2" && !approval["advisory"].bool
            let isPrivate = task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil
            let cleanTitle = task["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
            byId[eventId] = PhoneNotificationEntry(
                id: eventId,
                category: .decision,
                kind: isPlan ? "plan-approval" : "approval",
                sessionId: sessionId,
                sessionTitle: cleanTitle.flatMap { $0.isEmpty ? nil : $0 },
                projectName: task["workspaceId"].string.flatMap { workspaceNames[$0] },
                agentName: nil,
                endReason: nil,
                unknownCount: nil,
                questionCount: nil,
                risk: isElevated ? "elevated" : nil,
                at: PhoneTime.parse(approval["requestedAt"]) ?? PhoneTime.parse(task["updatedAt"]),
                active: true,
                unread: true,
                isPrivate: isPrivate
            )
            coveredSessionCategories.insert("\(sessionId)\u{0}decision")
        }

        // 3. Hydrate live questions & unhandled failed/unknown sessions.
        for task in tasks {
            guard !task["archived"].bool, task["teamOf"] == .null, let sessionId = task["id"].string, PhoneComputers.listable(sessionId) else { continue }
            let isPrivate = task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil
            let cleanTitle = task["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = cleanTitle.flatMap { $0.isEmpty ? nil : $0 }
            let projectName = task["workspaceId"].string.flatMap { workspaceNames[$0] }
            let pendingQ = Int(clamping: task["pendingQuestions"].integer ?? 0)
            if PhoneSessions.waitsOnYou(task), pendingQ > 0, !coveredSessionCategories.contains("\(sessionId)\u{0}decision") {
                let eventId = "qst:live:\(sessionId)"
                byId[eventId] = PhoneNotificationEntry(
                    id: eventId, category: .decision, kind: "question", sessionId: sessionId, sessionTitle: title,
                    projectName: projectName, agentName: nil, endReason: nil, unknownCount: nil, questionCount: pendingQ,
                    risk: nil, at: PhoneTime.parse(task["live"]["lastEventAt"]) ?? PhoneTime.parse(task["updatedAt"]),
                    active: true, unread: true, isPrivate: isPrivate
                )
                continue
            }
            let status = task["status"].string ?? ""
            guard status != "running" && status != "waiting-approval" else { continue }
            let boardGroup = task["board"]["group"].string
            let boardReason = task["board"]["reason"].string
            let settle = task["board"]["settle"].string ?? task["runId"].string ?? task["updatedAt"].string ?? ""
            if boardGroup == "attention", boardReason == "unknown" || boardReason == "failed",
               !coveredSessionCategories.contains("\(sessionId)\u{0}problem") {
                let isUnknown = boardReason == "unknown"
                let eventId = "\(isUnknown ? "unk" : "err"):\(sessionId):\(settle)"
                if !dismissedIds.contains(eventId) {
                    let unknownCount = isUnknown ? Int(clamping: task["runEnd"]["unknownResultCount"].integer ?? 0) : nil
                    byId[eventId] = PhoneNotificationEntry(
                        id: eventId, category: .problem, kind: isUnknown ? "unknown-outcome" : "failed", sessionId: sessionId,
                        sessionTitle: title, projectName: projectName, agentName: nil, endReason: task["runEnd"]["reason"].string,
                        unknownCount: unknownCount, questionCount: nil, risk: nil,
                        at: PhoneTime.parse(task["runEnd"]["at"]) ?? PhoneTime.parse(task["updatedAt"]),
                        active: true, unread: !readIds.contains(eventId), isPrivate: isPrivate
                    )
                }
            }
        }

        let sorted = Array(byId.values.sorted { a, b in
            let aUrg = a.category == .decision && a.active ? 2 : (a.unread ? 1 : 0)
            let bUrg = b.category == .decision && b.active ? 2 : (b.unread ? 1 : 0)
            if aUrg != bUrg { return aUrg > bUrg }
            if aUrg > 0 && a.category.rank != b.category.rank { return a.category.rank > b.category.rank }
            return (a.at ?? .distantPast) > (b.at ?? .distantPast)
        }.prefix(maxItems))

        var decisionCount = 0
        var problemCount = 0
        var readyUnreadCount = 0
        var unreadCount = 0
        for entry in sorted {
            if entry.category == .decision && entry.active { decisionCount += 1 }
            else if entry.category == .problem && entry.unread { problemCount += 1 }
            else if entry.category == .ready && entry.unread { readyUnreadCount += 1 }
            if entry.unread && entry.category != .decision { unreadCount += 1 }
        }
        return PhoneNotificationSummary(
            entries: sorted,
            decisionCount: decisionCount,
            problemCount: problemCount,
            readyUnreadCount: readyUnreadCount,
            badgeCount: decisionCount + problemCount + readyUnreadCount,
            urgentBadgeCount: decisionCount + problemCount,
            unreadCount: unreadCount
        )
    }
}
