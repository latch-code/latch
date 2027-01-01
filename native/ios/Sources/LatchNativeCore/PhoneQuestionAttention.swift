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
        guard total > 0, (0...total).contains(done) else { return nil }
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
    /** Bounded elapsed run seconds (1...86400) for a crisp finish summary; nil when unknown. */
    public let durationSeconds: Int?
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
            guard !task["archived"].bool, task["reviewOf"] == .null, let id = task["id"].string, PhoneComputers.listable(id) else { continue }
            let cancelling = task["live"]["activity"].string == "cancelling"
            let count = task["pendingQuestions"].integer ?? 0
            if PhoneSessions.waitsOnYou(task), count > 0, seenQuestions.insert(id).inserted {
                questionList.append(Entry(session: id, count: Int(clamping: count)))
            } else if !cancelling, (task["status"].string == "waiting-approval" || explicitApprovalSessions.contains(id)),
                      seenApprovals.insert(id).inserted {
                approvalList.append(id)
            } else if !cancelling, task["status"].string == "running", task["teamOf"] == .null, task["roomOf"] == .null, seenRunning.insert(id).inserted {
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
    public static func terminalOutcome(
        for previousRunning: [PhoneRunningSession],
        in snapshot: NativeJSON,
        now: Date = Date()
    ) -> PhoneTerminalOutcome? {
        guard !previousRunning.isEmpty, case let .array(tasks) = snapshot["tasks"] else { return nil }
        let byId = Dictionary(tasks.compactMap { task -> (String, NativeJSON)? in
            guard let id = task["id"].string else { return nil }
            return (id, task)
        }, uniquingKeysWith: { _, last in last })
        func elapsed(_ prev: PhoneRunningSession) -> Int? {
            guard let startedAt = prev.startedAt else { return nil }
            let raw = Int(now.timeIntervalSince(startedAt).rounded())
            guard (1...86_400).contains(raw) else { return nil }
            return raw
        }
        let activeTeamLeads = Set(snapshot["teams"].array.compactMap { team -> String? in
            let state = team["state"].string
            guard state == "running" || state == "returning" else { return nil }
            return team["leadSessionId"].string
        })
        var completedCandidate: PhoneTerminalOutcome?
        for prev in previousRunning {
            guard let task = byId[prev.session], !task["archived"].bool, !PhoneSpaces.isHiddenAuxiliary(task) else { continue }
            let status = task["status"].string ?? ""
            guard status != "running" && status != "waiting-approval" else { continue }
            let runOutcome = task["runOutcome"].string
            let endReason = task["runEnd"]["reason"].string
            let unknownCount = task["runEnd"]["unknownResultCount"].integer.map { Int(clamping: $0) }
                ?? task["runEnd"]["unknownResults"].array.count
            let isPrivate = prev.isPrivate || task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil
            let title = isPrivate ? nil : (sanitizedPublicTitle(task["title"].string) ?? prev.publicTitle)
            let duration = elapsed(prev)
            if unknownCount > 0 {
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: "unknown-outcome",
                                            durationSeconds: duration)
            }
            if status == "failed" || runOutcome == "failed" {
                let safeReason = (endReason == "login-required" || endReason == "process-exited" || endReason == "turn-ended") ? endReason : nil
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: safeReason,
                                            durationSeconds: duration)
            }
            if status == "interrupted", endReason == "login-required" || endReason == "process-exited" || endReason == "turn-ended" {
                return PhoneTerminalOutcome(kind: .failed, session: prev.session, presetAgent: prev.presetAgent,
                                            isPrivate: isPrivate, publicTitle: title, reason: endReason,
                                            durationSeconds: duration)
            }
            if status == "idle", !activeTeamLeads.contains(prev.session),
               runOutcome == nil || runOutcome == "completed", completedCandidate == nil {
                completedCandidate = PhoneTerminalOutcome(kind: .completed, session: prev.session, presetAgent: prev.presetAgent,
                                                          isPrivate: isPrivate, publicTitle: title, reason: nil,
                                                          durationSeconds: duration)
            }
        }
        return completedCandidate
    }

    /** Reads bounded plan step counts for the session's latest turn from an open session's detail. */
    public static func planProgress(from detail: NativeJSON, matching sessionId: String) -> PhonePlanProgress? {
        guard detail["summary"]["id"].string == sessionId else { return nil }
        let messages = detail["messages"].array
        let steps: [NativeJSON]
        if let lastUser = messages.last(where: { $0["role"].string == "user" && !$0["steered"].bool }),
           case let .array(own) = lastUser["turn"]["plan"], !own.isEmpty {
            steps = own
        } else if case let .array(session) = detail["plan"], !session.isEmpty {
            // Never report an earlier turn's checklist when a newer turn has started without one.
            guard !messages.contains(where: { $0["role"].string == "user" && !$0["steered"].bool && !$0["turn"]["plan"].array.isEmpty }) else {
                return nil
            }
            steps = session
        } else {
            return nil
        }
        let total = steps.count
        let done = steps.reduce(0) { count, entry in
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

        /** Auto-dismiss dwell seconds for foreground non-modal banners (decisions and failures linger longer than completions). */
        public var displaySeconds: Int {
            switch self {
            case .completed: 6
            case .approval, .question, .failed: 10
            }
        }
    }

    public struct Banner: Equatable, Sendable {
        public let computer: String
        public let eventId: String
        public let session: String
        public let roomId: String?
        public let kind: Kind
        public let stateful: Bool
        public let feedKind: String?
        public let endReason: String?
        public let unknownCount: Int?
        public let projectName: String?
        public let agentName: String?
        public let risk: String?
        public let questionCount: Int?
        public let sessionTitle: String?
        public let excerpt: String?
        public let isPrivate: Bool

        public init(
            computer: String,
            eventId: String,
            session: String,
            roomId: String? = nil,
            kind: Kind,
            stateful: Bool,
            feedKind: String? = nil,
            endReason: String? = nil,
            unknownCount: Int? = nil,
            projectName: String? = nil,
            agentName: String? = nil,
            risk: String? = nil,
            questionCount: Int? = nil,
            sessionTitle: String? = nil,
            excerpt: String? = nil,
            isPrivate: Bool = false
        ) {
            self.computer = computer
            self.eventId = eventId
            self.session = session
            self.roomId = roomId
            self.kind = kind
            self.stateful = stateful
            self.feedKind = feedKind
            self.endReason = endReason
            self.unknownCount = unknownCount
            self.projectName = projectName
            self.agentName = agentName
            self.risk = risk
            self.questionCount = questionCount
            self.sessionTitle = sessionTitle
            self.excerpt = excerpt
            self.isPrivate = isPrivate
        }
    }

    public static let maxQueueSize = 6
    private static let maxDeliveredBackgroundIds = 128

    private var computer: String?
    private var instanceId: String?
    private var watermark: UInt64?
    private var deliveredBackgroundOrder: [String] = []
    private var deliveredBackgroundIds = Set<String>()
    private var previousQuestionAttention: PhoneQuestionAttention?

    public init() {}

    public mutating func reset() {
        computer = nil
        instanceId = nil
        watermark = nil
        deliveredBackgroundOrder = []
        deliveredBackgroundIds = []
        previousQuestionAttention = nil
    }

    /** Advances the feed and merges fresh items into a bounded priority queue (decision > problem > completed). */
    public mutating func observeQueue(
        computer currentComputer: String?,
        snapshot: NativeJSON,
        visibleSession: String?,
        currentQueue: [Banner],
        readIds: Set<String> = [],
        dismissedIds: Set<String> = []
    ) -> [Banner] {
        guard let currentComputer else {
            reset()
            return []
        }
        let nextInstance = snapshot["instanceId"].string
        if computer != currentComputer || (instanceId != nil && nextInstance != nil && instanceId != nextInstance) {
            computer = currentComputer
            instanceId = nextInstance
            watermark = nil
            deliveredBackgroundOrder = []
            deliveredBackgroundIds = []
            previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
        } else if instanceId == nil {
            instanceId = nextInstance
        }
        let feed = snapshot["notifications"]
        if let sequence = feed["sequence"].integer, currentQueue.isEmpty,
           let prevWatermark = watermark, sequence == prevWatermark {
            return []
        }
        let exec = Self.executionSets(in: snapshot)
        var queue = currentQueue.filter { banner in
            guard banner.computer == currentComputer,
                  banner.session != visibleSession,
                  banner.roomId == nil || banner.roomId != visibleSession,
                  exec.taskIds.contains(banner.session) || exec.agentRoomIds.contains(banner.session) else {
                return false
            }
            if exec.roomIds.contains(banner.session) && !banner.eventId.hasPrefix("err:room:")
                && (banner.kind == .completed || banner.kind == .failed || banner.feedKind == "stuck") {
                return false
            }
            if banner.feedKind == "room-ready" && exec.busyRoomIds.contains(banner.session) {
                return false
            }
            if (banner.kind == .completed || banner.kind == .failed) && banner.feedKind != "schedule-paused" && banner.feedKind != "room-mention" {
                if exec.liveIds.contains(banner.session) || exec.openTeamLeads.contains(banner.session) {
                    return false
                }
            }
            return true
        }

        if let sequence = feed["sequence"].integer, case let .array(rawItems) = feed["items"], case let .array(rawActive) = feed["activeIds"] {
            let activeIds = Set(rawActive.compactMap(\.string))
            let openedIds = Set(rawItems.compactMap { $0["opened"].bool ? $0["eventId"].string : nil })
            queue.removeAll {
                (($0.stateful || Self.isActiveTrackedReadyId($0.eventId)) && !activeIds.contains($0.eventId))
                    || openedIds.contains($0.eventId)
                    || (readIds.contains($0.eventId) && !$0.stateful)
                    || (dismissedIds.contains($0.eventId) && !$0.stateful)
            }
            defer { previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot) }
            guard let prevWatermark = watermark, sequence >= prevWatermark else {
                watermark = sequence
                return queue
            }
            watermark = max(prevWatermark, sequence)
            var byEventId = Dictionary(uniqueKeysWithValues: queue.map { ($0.eventId, $0) })
            for item in rawItems {
                guard let banner = Self.banner(from: item, computer: currentComputer, prevWatermark: prevWatermark,
                                               visibleSession: visibleSession, exec: exec, activeIds: activeIds,
                                               readIds: readIds, dismissedIds: dismissedIds) else { continue }
                if (banner.kind == .completed || banner.kind == .failed) && banner.feedKind != "schedule-paused" {
                    for (existingId, existing) in byEventId
                        where existingId != banner.eventId
                        && existing.session == banner.session
                        && (existing.kind == .completed || existing.kind == .failed)
                        && existing.feedKind != "schedule-paused" {
                        byEventId.removeValue(forKey: existingId)
                    }
                }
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
     * returning deduplicated fresh items eligible for a local fallback notification when APNs is not active.
     */
    public mutating func observeBackground(
        computer currentComputer: String?,
        snapshot: NativeJSON,
        readIds: Set<String> = [],
        dismissedIds: Set<String> = []
    ) -> [Banner] {
        guard let currentComputer else {
            reset()
            return []
        }
        let nextInstance = snapshot["instanceId"].string
        if computer != currentComputer || (instanceId != nil && nextInstance != nil && instanceId != nextInstance) {
            computer = currentComputer
            instanceId = nextInstance
            watermark = nil
            deliveredBackgroundOrder = []
            deliveredBackgroundIds = []
            previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
            return []
        } else if instanceId == nil {
            instanceId = nextInstance
        }
        let feed = snapshot["notifications"]
        guard let sequence = feed["sequence"].integer, case let .array(rawItems) = feed["items"] else { return [] }
        guard let prevWatermark = watermark, sequence >= prevWatermark else {
            watermark = sequence
            return []
        }
        watermark = max(prevWatermark, sequence)
        let activeIds: Set<String>? = {
            guard case let .array(raw) = feed["activeIds"] else { return nil }
            return Set(raw.compactMap(\.string))
        }()
        let exec = Self.executionSets(in: snapshot)
        var bySessionOutcome: [String: Int] = [:]
        var fresh: [Banner] = []
        for item in rawItems {
            guard let banner = Self.banner(from: item, computer: currentComputer, prevWatermark: prevWatermark,
                                           visibleSession: nil, exec: exec, activeIds: activeIds,
                                           readIds: readIds, dismissedIds: dismissedIds) else { continue }
            guard !deliveredBackgroundIds.contains(banner.eventId) else { continue }
            deliveredBackgroundIds.insert(banner.eventId)
            deliveredBackgroundOrder.append(banner.eventId)
            if deliveredBackgroundOrder.count > Self.maxDeliveredBackgroundIds {
                let overflow = deliveredBackgroundOrder.count - Self.maxDeliveredBackgroundIds
                for dropped in deliveredBackgroundOrder.prefix(overflow) {
                    deliveredBackgroundIds.remove(dropped)
                }
                deliveredBackgroundOrder.removeFirst(overflow)
            }
            if (banner.kind == .completed || banner.kind == .failed) && banner.feedKind != "schedule-paused" {
                if let prevIdx = bySessionOutcome[banner.session] {
                    fresh[prevIdx] = banner
                    continue
                }
                bySessionOutcome[banner.session] = fresh.count
            }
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

    private struct ExecutionSets {
        let taskIds: Set<String>
        let roomIds: Set<String>
        let agentRoomIds: Set<String>
        let busyRoomIds: Set<String>
        let liveIds: Set<String>
        let openTeamLeads: Set<String>
        let privateIds: Set<String>
        let titlesById: [String: String]
    }

    private static func executionSets(in snapshot: NativeJSON) -> ExecutionSets {
        var taskIds = Set<String>()
        var roomIds = Set<String>()
        var agentRoomIds = Set<String>()
        var busyRoomIds = Set<String>()
        var liveIds = Set<String>()
        var privateIds = Set<String>()
        var titlesById: [String: String] = [:]
        for task in snapshot["tasks"].array where !task["archived"].bool && task["reviewOf"] == .null {
            guard let id = task["id"].string else { continue }
            taskIds.insert(id)
            if task["roomOf"] != .null { roomIds.insert(id) }
            let status = task["status"].string ?? ""
            if status == "running" || status == "waiting-approval" {
                liveIds.insert(id)
            }
            if task["agentPrivate"].bool || task["personal"] != .null || PhoneAgentChat.owner(task) != nil {
                privateIds.insert(id)
            } else if let raw = task["title"].string {
                let clean = PhoneConversation.visible(raw).trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty && clean != "会话" && clean != "新会话", let clipped = Self.clipped(clean, limit: 80) {
                    titlesById[id] = clipped
                }
            }
        }
        for room in snapshot["agentRooms"].array where !room["archived"].bool {
            guard let id = room["id"].string, PhoneAgentRooms.validRoomId(id) else { continue }
            agentRoomIds.insert(id)
            privateIds.insert(id)
            if PhoneAgentRooms.isExecuting(room) { busyRoomIds.insert(id) }
        }
        let openTeamLeads = Set(snapshot["teams"].array.compactMap { team -> String? in
            let state = team["state"].string
            guard state == "running" || state == "returning" else { return nil }
            return team["leadSessionId"].string
        })
        return ExecutionSets(
            taskIds: taskIds,
            roomIds: roomIds,
            agentRoomIds: agentRoomIds,
            busyRoomIds: busyRoomIds,
            liveIds: liveIds,
            openTeamLeads: openTeamLeads,
            privateIds: privateIds,
            titlesById: titlesById
        )
    }

    private static func banner(
        from item: NativeJSON,
        computer currentComputer: String,
        prevWatermark: UInt64,
        visibleSession: String?,
        exec: ExecutionSets,
        activeIds: Set<String>?,
        readIds: Set<String>,
        dismissedIds: Set<String>
    ) -> Banner? {
        guard let seq = item["seq"].integer, seq > prevWatermark,
              let eventId = item["eventId"].string, !eventId.isEmpty,
              let rawKind = item["kind"].string,
              let mapped = Self.mapKind(rawKind, category: item["category"].string) else { return nil }
        let rawRoomId = item["roomId"].string.flatMap { PhoneAgentRooms.validRoomId($0) ? $0 : nil }
        let rawSessionId = item["sessionId"].string.flatMap { PhoneComputers.listable($0) ? $0 : nil }
        let isRoomEvent = rawRoomId != nil && (rawSessionId == nil || eventId.hasPrefix("err:room:"))
        if let rawRoomId, rawRoomId == visibleSession { return nil }
        guard let session = isRoomEvent ? rawRoomId : rawSessionId,
              session != visibleSession,
              exec.taskIds.contains(session) || exec.agentRoomIds.contains(session) else { return nil }
        if item["opened"].bool { return nil }
        if !isRoomEvent && exec.roomIds.contains(session) && (mapped == .completed || mapped == .failed || rawKind == "stuck") {
            return nil
        }
        let stateful = Self.isStatefulFeedKind(rawKind)
        let actionRequired = stateful && (mapped == .approval || mapped == .question || rawKind == "unknown-outcome")
        if !actionRequired && (readIds.contains(eventId) || dismissedIds.contains(eventId)) { return nil }
        let activeTracked = stateful || Self.isActiveTrackedReadyId(eventId)
        let active = activeIds?.contains(eventId) ?? item["active"].bool
        if activeTracked && !active { return nil }
        if rawKind == "room-ready" && exec.busyRoomIds.contains(session) {
            return nil
        }
        if (mapped == .completed || mapped == .failed) && rawKind != "schedule-paused" && rawKind != "room-mention" {
            if exec.liveIds.contains(session) || exec.openTeamLeads.contains(session) {
                return nil
            }
        }
        let isPrivate = isRoomEvent || item["private"].bool || exec.privateIds.contains(session)
        let rawTitle = isPrivate ? nil : (item["sessionTitle"].string ?? exec.titlesById[session])
        let cleanTitle = rawTitle.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionTitle = cleanTitle.flatMap { !$0.isEmpty && $0 != "会话" && $0 != "新会话" ? Self.clipped($0, limit: 80) : nil }
        let rawExcerpt = isPrivate
            ? nil
            : item["excerpt"].string.map { PhoneConversation.visible($0, preservingLayout: false) }?.trimmingCharacters(in: .whitespacesAndNewlines)
        let excerpt = rawExcerpt.flatMap { Self.clipped($0, limit: 120) }
        return Banner(
            computer: currentComputer,
            eventId: eventId,
            session: session,
            roomId: rawRoomId,
            kind: mapped,
            stateful: stateful,
            feedKind: rawKind,
            endReason: item["endReason"].string,
            unknownCount: item["unknownCount"].integer.map { Int(clamping: $0) },
            projectName: isPrivate ? nil : item["projectName"].string,
            agentName: isPrivate ? nil : item["agentName"].string,
            risk: item["risk"].string,
            questionCount: item["questionCount"].integer.map { Int(clamping: $0) },
            sessionTitle: sessionTitle,
            excerpt: excerpt,
            isPrivate: isPrivate
        )
    }

    private static func clipped(_ raw: String, limit: Int) -> String? {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        let scalars = Array(clean.unicodeScalars)
        if scalars.count <= limit { return clean }
        let prefix = String(String.UnicodeScalarView(scalars.prefix(max(1, limit - 1)))).trimmingCharacters(in: .whitespacesAndNewlines)
        return prefix.isEmpty ? nil : "\(prefix)…"
    }

    private static func sortQueue(_ items: [Banner]) -> [Banner] {
        Array(items.sorted { lhs, rhs in
            if lhs.kind.rank != rhs.kind.rank { return lhs.kind.rank > rhs.kind.rank }
            return lhs.eventId > rhs.eventId
        }.prefix(maxQueueSize))
    }

    private static func mapKind(_ rawKind: String, category: String?) -> Kind? {
        switch rawKind {
        case "approval", "plan-approval", "proposal-ready", "room-limit": return .approval
        case "question", "stuck": return .question
        case "completed", "team-ready", "schedule-result", "pr-feedback", "room-mention", "room-ready": return .completed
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

    fileprivate static func isActiveTrackedReadyId(_ eventId: String) -> Bool {
        eventId.hasPrefix("rdy:") || eventId.hasPrefix("prf:") || eventId.hasPrefix("rwd:")
    }

    private static func isStatefulFeedKind(_ rawKind: String) -> Bool {
        switch rawKind {
        case "approval", "plan-approval", "question", "proposal-ready", "room-limit", "stuck", "unknown-outcome", "failed", "schedule-paused":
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
    public let excerpt: String?
    public let settle: String?

    public init(
        id: String,
        category: Category,
        kind: String,
        sessionId: String,
        sessionTitle: String?,
        projectName: String?,
        agentName: String?,
        endReason: String?,
        unknownCount: Int?,
        questionCount: Int?,
        risk: String?,
        at: Date?,
        active: Bool,
        unread: Bool,
        isPrivate: Bool,
        excerpt: String? = nil,
        settle: String? = nil
    ) {
        self.id = id
        self.category = category
        self.kind = kind
        self.sessionId = sessionId
        self.sessionTitle = sessionTitle
        self.projectName = projectName
        self.agentName = agentName
        self.endReason = endReason
        self.unknownCount = unknownCount
        self.questionCount = questionCount
        self.risk = risk
        self.at = at
        self.active = active
        self.unread = unread
        self.isPrivate = isPrivate
        self.excerpt = excerpt
        self.settle = settle
    }

    public var headline: String {
        switch kind {
        case "approval":
            return risk == "elevated" ? "高风险审批等你确认" : "有审批等你处理"
        case "plan-approval":
            return "实现方案已就绪，等你确认"
        case "proposal-ready":
            return "团队分工草案待确认"
        case "room-limit":
            return "停住了，等你继续"
        case "room-mention":
            return agentName.map { "\($0) @ 了你" } ?? "在聊天室 @ 了你"
        case "room-ready":
            return "聊天室本轮已完成"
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

    /** True while the Host holds an unresolved decision or unverified `unknown-outcome` requiring explicit action. */
    public var isActionRequired: Bool {
        active && (category == .decision || kind == "unknown-outcome")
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
        dismissedIds: Set<String>,
        privateConfirmed: Bool = false
    ) -> PhoneNotificationSummary {
        guard case let .array(tasks) = snapshot["tasks"] else { return .empty }
        var tasksById: [String: NativeJSON] = [:]
        tasksById.reserveCapacity(tasks.count)
        for task in tasks {
            if let id = task["id"].string { tasksById[id] = task }
        }
        var roomsById: [String: NativeJSON] = [:]
        for room in snapshot["agentRooms"].array where !room["archived"].bool {
            if let id = room["id"].string, PhoneAgentRooms.validRoomId(id) { roomsById[id] = room }
        }

        let workspaceNames = Dictionary(snapshot["catalog"]["workspaces"].array.compactMap { ws -> (String, String)? in
            guard let id = ws["id"].string, id != "default", let name = ws["name"].string, !name.isEmpty else { return nil }
            return (id, PhoneConversation.visible(name))
        }, uniquingKeysWith: { _, last in last })

        let activeTeamLeads = Set(snapshot["teams"].array.compactMap { team -> String? in
            let state = team["state"].string
            guard state == "running" || state == "returning" else { return nil }
            return team["leadSessionId"].string
        })

        var agentFailedMuted = Set<String>()
        for agent in snapshot["customAgents"].array {
            if let id = agent["id"].string, case .bool(false) = agent["notifications"]["failed"] {
                agentFailedMuted.insert(id)
            }
        }
        var automationOwners: [String: String] = [:]
        for automation in snapshot["automations"].array {
            if let id = automation["id"].string, let owner = automation["customAgentId"].string {
                automationOwners[id] = owner
            }
        }
        func isFailureMuted(_ task: NativeJSON) -> Bool {
            let owner = task["agent"]["customAgentId"].string ?? task["automationId"].string.flatMap { automationOwners[$0] }
            return owner.map { agentFailedMuted.contains($0) } ?? false
        }

        var byId: [String: PhoneNotificationEntry] = [:]
        var latestSettledBySession: [String: String] = [:]
        var coveredSessionCategories = Set<String>()
        let activeFeedIds: Set<String>? = {
            guard case let .array(raw) = snapshot["notifications"]["activeIds"] else { return nil }
            return Set(raw.compactMap(\.string))
        }()

        // 1. Authoritative Host notification feed items.
        if case let .array(feedItems) = snapshot["notifications"]["items"] {
            for item in feedItems {
                guard let eventId = item["eventId"].string, !eventId.isEmpty,
                      let rawCat = item["category"].string,
                      let category = PhoneNotificationEntry.Category(rawValue: rawCat),
                      let kind = item["kind"].string else { continue }
                let rawRoomId = item["roomId"].string.flatMap { PhoneAgentRooms.validRoomId($0) ? $0 : nil }
                let rawSessionId = item["sessionId"].string.flatMap { PhoneComputers.listable($0) ? $0 : nil }
                let isRoomEvent = rawRoomId != nil && (rawSessionId == nil || eventId.hasPrefix("err:room:"))
                guard let sessionId = isRoomEvent ? rawRoomId : rawSessionId else { continue }
                let task = isRoomEvent ? nil : tasksById[sessionId]
                let room = (rawRoomId.flatMap { roomsById[$0] })
                if rawRoomId != nil && room == nil && task?["archived"].bool == true { continue }
                let roomMode = room?["notifications"].string
                if roomMode == "mute" && (kind == "room-mention" || kind == "room-ready") { continue }
                if roomMode == "mentions" && kind == "room-ready" { continue }
                if task?["archived"].bool == true || (task != nil && (task?["reviewOf"] != .null || task?["personal"] != .null)) { continue }
                if !isRoomEvent && task != nil && task?["roomOf"] != .null && (category != .decision || kind == "stuck") { continue }
                if task != nil && task?["teamOf"] != .null && category != .decision { continue }
                let active = activeFeedIds?.contains(eventId) ?? item["active"].bool
                let readyTracked = category != .ready || PhoneForegroundFeed.isActiveTrackedReadyId(eventId)
                if task == nil && room == nil && !active && readyTracked && kind != "schedule-paused" { continue }
                if (category == .decision || (category == .ready && readyTracked)) && !active { continue }
                let taskStatus = task?["status"].string ?? ""
                let sessionExecuting = isRoomEvent
                    ? (kind == "room-ready" && room.map(PhoneAgentRooms.isExecuting) == true)
                    : (taskStatus == "running" || taskStatus == "waiting-approval" || activeTeamLeads.contains(sessionId))
                // An executing session (or lead waiting on running team members) must never be shown as completed or failed from an earlier turn.
                if category != .decision && kind != "schedule-paused" && sessionExecuting { continue }
                let dedupeSettlement = category != .decision && kind != "schedule-paused" && kind != "room-mention"
                if dedupeSettlement {
                    if let prevId = latestSettledBySession[sessionId], prevId != eventId {
                        byId.removeValue(forKey: prevId)
                    }
                    coveredSessionCategories.insert("\(sessionId)\u{0}ready")
                    coveredSessionCategories.insert("\(sessionId)\u{0}problem")
                } else {
                    coveredSessionCategories.insert("\(sessionId)\u{0}\(category.rawValue)")
                }
                let actionRequired = active && (category == .decision || kind == "unknown-outcome")
                if dismissedIds.contains(eventId) && !actionRequired { continue }
                if dedupeSettlement {
                    latestSettledBySession[sessionId] = eventId
                }
                let isPrivate = isRoomEvent
                    || (task.map { $0["agentPrivate"].bool || $0["personal"] != .null || PhoneAgentChat.owner($0) != nil }
                        ?? (item["private"] == .null ? true : item["private"].bool))
                let rawTitle = item["sessionTitle"].string ?? room?["title"].string ?? task?["title"].string
                let sessionTitle = rawTitle.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanTitle = sessionTitle.flatMap { $0.isEmpty ? nil : $0 }
                let projectName = item["projectName"].string ?? task?["workspaceId"].string.flatMap { workspaceNames[$0] }
                let agentName = item["agentName"].string
                let opened = item["opened"].bool
                let rawExcerpt = (!isPrivate || privateConfirmed)
                    ? item["excerpt"].string.map { PhoneConversation.visible($0, preservingLayout: false) }?.trimmingCharacters(in: .whitespacesAndNewlines)
                    : nil
                let excerpt = rawExcerpt.flatMap { $0.isEmpty ? nil : String($0.unicodeScalars.prefix(120)) }
                let settle = Self.settleFrom(eventId: eventId, sessionId: sessionId, task: task)
                let unread: Bool = switch category {
                case .decision: active
                case .problem: kind == "unknown-outcome" ? active : (active && !opened && !readIds.contains(eventId))
                case .ready: (readyTracked ? active : true) && !opened && !readIds.contains(eventId)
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
                    isPrivate: isPrivate,
                    excerpt: excerpt,
                    settle: settle
                )
            }
        }

        // 2. Hydrate live pending approvals not yet covered by feed.
        for approval in snapshot["approvals"].array {
            guard let id = approval["id"].string, let sessionId = approval["sessionId"].string,
                  let task = tasksById[sessionId], !task["archived"].bool, task["reviewOf"] == .null, task["live"]["activity"].string != "cancelling" else { continue }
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
            guard !task["archived"].bool, task["reviewOf"] == .null, let sessionId = task["id"].string, PhoneComputers.listable(sessionId) else { continue }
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
            // Chat-room backing sessions never hydrate stuck, failed, or unknown entries.
            guard task["roomOf"] == .null else { continue }
            let status = task["status"].string ?? ""
            if status == "running", task["live"]["activity"].string != "cancelling",
               PhoneSessions.stuckOnRequest(task["live"]), !coveredSessionCategories.contains("\(sessionId)\u{0}decision") {
                let askedAt = task["live"]["unrecognized"]["at"].string ?? task["updatedAt"].string ?? ""
                let eventId = "stk:\(sessionId):\(askedAt)"
                if byId[eventId] == nil {
                    byId[eventId] = PhoneNotificationEntry(
                        id: eventId, category: .decision, kind: "stuck", sessionId: sessionId, sessionTitle: title,
                        projectName: projectName, agentName: nil, endReason: nil, unknownCount: nil, questionCount: nil,
                        risk: nil, at: PhoneTime.parse(task["live"]["unrecognized"]["at"]) ?? PhoneTime.parse(task["updatedAt"]),
                        active: true, unread: true, isPrivate: isPrivate
                    )
                }
                continue
            }
            guard task["teamOf"] == .null, task["personal"] == .null else { continue }
            guard status != "running" && status != "waiting-approval" && !activeTeamLeads.contains(sessionId) else { continue }
            let boardGroup = task["board"]["group"].string
            let boardReason = task["board"]["reason"].string
            let settle = task["board"]["settle"].string ?? task["runId"].string ?? task["updatedAt"].string ?? ""
            if boardGroup == "attention", boardReason == "unknown" || boardReason == "failed",
               !coveredSessionCategories.contains("\(sessionId)\u{0}problem"), !isFailureMuted(task) {
                let isUnknown = boardReason == "unknown"
                let eventId = "\(isUnknown ? "unk" : "err"):\(sessionId):\(settle)"
                if isUnknown || !dismissedIds.contains(eventId) {
                    let unknownCount = isUnknown ? Int(clamping: task["runEnd"]["unknownResultCount"].integer ?? 0) : nil
                    byId[eventId] = PhoneNotificationEntry(
                        id: eventId, category: .problem, kind: isUnknown ? "unknown-outcome" : "failed", sessionId: sessionId,
                        sessionTitle: title, projectName: projectName, agentName: nil, endReason: task["runEnd"]["reason"].string,
                        unknownCount: unknownCount, questionCount: nil, risk: nil,
                        at: PhoneTime.parse(task["runEnd"]["at"]) ?? PhoneTime.parse(task["updatedAt"]),
                        active: true, unread: isUnknown ? true : !readIds.contains(eventId), isPrivate: isPrivate,
                        settle: settle.isEmpty ? nil : settle
                    )
                }
            }
        }

        // 4. Hydrate rooms that stopped, and unhandled room failures, on cold load before feed catch-up. One entry a room.
        for (_, room) in roomsById {
            guard let roomId = room["id"].string else { continue }
            let cleanTitle = room["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let roomTitle = cleanTitle.flatMap { $0.isEmpty ? nil : $0 }
            let projectName = room["workspaceId"].string.flatMap { workspaceNames[$0] }
            let updatedAt = PhoneTime.parse(room["updatedAt"])
            if PhoneAgentRooms.waitsToContinue(room) {
                guard !coveredSessionCategories.contains("\(roomId)\u{0}decision") else { continue }
                let rev = room["revision"].integer ?? 0
                let eventId = "lim:live:\(roomId):\(rev)"
                coveredSessionCategories.insert("\(roomId)\u{0}decision")
                byId[eventId] = PhoneNotificationEntry(
                    id: eventId, category: .decision, kind: "room-limit", sessionId: roomId, sessionTitle: roomTitle,
                    projectName: projectName, agentName: nil, endReason: nil, unknownCount: nil, questionCount: nil,
                    risk: nil, at: updatedAt, active: true, unread: true, isPrivate: true
                )
            } else if room["attention"]["kind"].string == "failed", !coveredSessionCategories.contains("\(roomId)\u{0}problem") {
                let marker = room["attention"]["messageId"].string ?? "\(room["revision"].integer ?? 0)"
                let eventId = "err:room:\(roomId):\(marker)"
                if !dismissedIds.contains(eventId) {
                    coveredSessionCategories.insert("\(roomId)\u{0}problem")
                    byId[eventId] = PhoneNotificationEntry(
                        id: eventId, category: .problem, kind: "failed", sessionId: roomId, sessionTitle: roomTitle,
                        projectName: projectName, agentName: nil, endReason: nil, unknownCount: nil, questionCount: nil,
                        risk: nil, at: updatedAt, active: true, unread: !readIds.contains(eventId), isPrivate: true
                    )
                }
            }
        }

        let sorted = Array(byId.values.sorted { a, b in
            let aUrg = a.isActionRequired ? 3 : (!a.unread ? 0 : (a.kind == "room-mention" ? 2 : 1))
            let bUrg = b.isActionRequired ? 3 : (!b.unread ? 0 : (b.kind == "room-mention" ? 2 : 1))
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
            if entry.unread && !entry.isActionRequired { unreadCount += 1 }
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

    /** Extracts the settlement identifier for `POST /tasks/:id/attend` from a settled event ID or its task summary. */
    private static func settleFrom(eventId: String, sessionId: String, task: NativeJSON?) -> String? {
        for prefix in ["rdy:", "err:", "unk:"] {
            let fullPrefix = prefix + sessionId + ":"
            if eventId.hasPrefix(fullPrefix) {
                let candidate = String(eventId.dropFirst(fullPrefix.count))
                if !candidate.isEmpty { return candidate }
            }
        }
        if let boardSettle = task?["board"]["settle"].string, !boardSettle.isEmpty { return boardSettle }
        return nil
    }

    /** Lightweight structural signature so cached summaries invalidate whenever live task execution, decisions, opened marks or settlements change. */
    public static func cacheSignature(snapshot: NativeJSON) -> String {
        let seq = snapshot["notifications"]["sequence"].integer ?? 0
        let activeSig = snapshot["notifications"]["activeIds"].array.compactMap(\.string).joined(separator: ",")
        let openedSig = snapshot["notifications"]["items"].array.compactMap { $0["opened"].bool ? $0["eventId"].string : nil }.joined(separator: ",")
        let approvalCount = snapshot["approvals"].array.count
        var taskCount = 0
        var waitingQuestions = 0
        var attentionProblems = 0
        var liveSig: [String] = []
        if case let .array(tasks) = snapshot["tasks"] {
            taskCount = tasks.count
            for task in tasks where !task["archived"].bool && task["reviewOf"] == .null {
                let id = task["id"].string ?? ""
                let status = task["status"].string ?? ""
                let q = Int(clamping: task["pendingQuestions"].integer ?? 0)
                if q > 0 { waitingQuestions += q }
                guard task["roomOf"] == .null else { continue }
                if status == "running" || status == "waiting-approval" {
                    let stuck = status == "running" && PhoneSessions.stuckOnRequest(task["live"]) ? ":stk" : ""
                    liveSig.append("\(id):\(status)\(stuck)")
                }
                if task["teamOf"] == .null, task["personal"] == .null, task["board"]["group"].string == "attention" {
                    let reason = task["board"]["reason"].string
                    if reason == "failed" || reason == "unknown" { attentionProblems += 1 }
                }
            }
        }
        let teamSig = snapshot["teams"].array.compactMap { team -> String? in
            let state = team["state"].string ?? ""
            guard state == "running" || state == "returning" else { return nil }
            return "\(team["leadSessionId"].string ?? ""):\(state)"
        }.joined(separator: ",")
        let roomSig = snapshot["agentRooms"].array.compactMap { room -> String? in
            guard !room["archived"].bool, let id = room["id"].string else { return nil }
            let busy = PhoneAgentRooms.isExecuting(room) ? 1 : 0
            let rev = room["revision"].integer ?? 0
            let paused = room["pausedReason"].string ?? ""
            let attn = room["attention"]["kind"].string ?? ""
            let held = room["held"].array.count
            let mode = room["notifications"].string ?? ""
            return "\(id):\(rev):\(busy):\(paused):\(attn):\(held):\(mode)"
        }.joined(separator: ",")
        return "\(seq)|\(activeSig)|\(openedSig)|\(approvalCount)|\(taskCount)|\(waitingQuestions)|\(attentionProblems)|\(liveSig.joined(separator: ","))|\(teamSig)|\(roomSig)"
    }
}

/** Per-device preference for what counts toward the iOS Home Screen App Icon badge. */
public enum PhoneBadgeMode: String, CaseIterable, Identifiable, Equatable, Sendable {
    case allUnread
    case urgentOnly
    case off

    public var id: String { rawValue }

    /** Wire enum synced to Host APNs subscriptions (`all` / `urgent` / `off`). */
    public var wireValue: String {
        switch self {
        case .allUnread: "all"
        case .urgentOnly: "urgent"
        case .off: "off"
        }
    }

    public var label: String {
        switch self {
        case .allUnread: "全部未读"
        case .urgentOnly: "仅待处理与异常"
        case .off: "关闭"
        }
    }

    public var explanation: String {
        switch self {
        case .allUnread: "在主屏幕图标角标显示待审批、提问、异常以及未读已完成会话的总数（含其他在线电脑待处理项）。"
        case .urgentOnly: "只在主屏幕图标角标显示待审批、提问和执行异常数量，已完成会话不亮角标。"
        case .off: "主屏幕图标不显示数字角标，应用内通知中心仍照常记录。"
        }
    }
}

/** Pure Home Screen badge calculation shared between foreground reconciliation and local fallback alerts. */
public enum PhoneBadgePolicy {
    public static func iconBadge(
        mode: PhoneBadgeMode,
        summary: PhoneNotificationSummary,
        otherComputerUrgentCount: Int = 0
    ) -> Int {
        let extra = max(0, otherComputerUrgentCount)
        let raw: Int = switch mode {
        case .allUnread: summary.badgeCount + extra
        case .urgentOnly: summary.urgentBadgeCount + extra
        case .off: 0
        }
        return max(0, min(raw, 999))
    }

    /**
     * Foreground badge reconciliation and delivered-alert retraction must run ONLY against a confirmed live snapshot
     * from the current foreground session — never against a pre-sleep snapshot retained across background hold/park
     * or while a return reconnect is still in flight.
     */
    public static func hasConfirmedLiveSnapshot(
        connected: Bool,
        holding: Bool,
        parked: Bool,
        returningFromPark: Bool,
        resumingHold: Bool,
        awaitingReturnSnapshot: Bool,
        hasDisplayedList: Bool
    ) -> Bool {
        connected
            && !holding
            && !parked
            && !returningFromPark
            && !resumingHold
            && !awaitingReturnSnapshot
            && hasDisplayedList
    }

    /**
     * Badge write policy during the 30 s background hold when APNs is not confirmed for this computer:
     * background checkpoints strip private sessions (`withoutPrivate`), so never lower a previously positive badge
     * down to a smaller public-only count; only clear on `.off` or raise when new public items arrive.
     */
    public static func backgroundHoldBadge(
        mode: PhoneBadgeMode,
        publicBadge: Int,
        previousBadge: Int?
    ) -> Int? {
        if mode == .off { return 0 }
        let clamped = max(0, min(publicBadge, 999))
        if let previousBadge, clamped <= max(0, previousBadge) { return nil }
        return clamped > 0 ? clamped : nil
    }

    /** Formats bounded run seconds (`1...86400`) for concise Live Activity and completion notices. */
    public static func formatDuration(seconds: Int?) -> String? {
        guard let seconds, (1...86_400).contains(seconds) else { return nil }
        if seconds < 60 { return "\(seconds) 秒" }
        let minutes = seconds / 60
        let remSeconds = seconds % 60
        if minutes < 60 {
            return remSeconds > 0 ? "\(minutes) 分 \(remSeconds) 秒" : "\(minutes) 分钟"
        }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return remMinutes > 0 ? "\(hours) 小时 \(remMinutes) 分" : "\(hours) 小时"
    }
}
