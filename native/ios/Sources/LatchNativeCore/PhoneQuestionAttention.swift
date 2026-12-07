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
    }

    private var computer: String?
    private var watermark: UInt64?
    private var previousQuestionAttention: PhoneQuestionAttention?

    public init() {}

    public mutating func reset() {
        computer = nil
        watermark = nil
        previousQuestionAttention = nil
    }

    public mutating func observe(
        computer currentComputer: String?,
        snapshot: NativeJSON,
        visibleSession: String?,
        currentBanner: Banner?
    ) -> Banner? {
        guard let currentComputer else {
            reset()
            return nil
        }
        if computer != currentComputer {
            computer = currentComputer
            watermark = nil
            previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
        }
        var activeBanner = currentBanner
        if let banner = activeBanner, banner.computer != currentComputer || banner.session == visibleSession {
            activeBanner = nil
        }
        let taskIds = Set(snapshot["tasks"].array.filter { !$0["archived"].bool }.compactMap { $0["id"].string })
        if let banner = activeBanner, !taskIds.contains(banner.session) {
            activeBanner = nil
        }

        let feed = snapshot["notifications"]
        if let sequence = feed["sequence"].integer, case let .array(rawItems) = feed["items"], case let .array(rawActive) = feed["activeIds"] {
            let activeIds = Set(rawActive.compactMap(\.string))
            if let banner = activeBanner, banner.stateful, !activeIds.contains(banner.eventId) {
                activeBanner = nil
            }
            defer { previousQuestionAttention = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot) }
            guard let prevWatermark = watermark, sequence >= prevWatermark else {
                watermark = sequence
                return activeBanner
            }
            watermark = max(prevWatermark, sequence)
            var chosen: Banner?
            for item in rawItems {
                guard let seq = item["seq"].integer, seq > prevWatermark,
                      let eventId = item["eventId"].string, !eventId.isEmpty,
                      let session = item["sessionId"].string, PhoneComputers.listable(session),
                      session != visibleSession, taskIds.contains(session),
                      let rawKind = item["kind"].string,
                      let mapped = Self.mapKind(rawKind, category: item["category"].string) else { continue }
                let stateful = Self.isStatefulFeedKind(rawKind)
                if stateful && !item["active"].bool { continue }
                let candidate = Banner(computer: currentComputer, eventId: eventId, session: session, kind: mapped, stateful: stateful)
                if let existing = chosen {
                    if candidate.kind.rank >= existing.kind.rank { chosen = candidate }
                } else {
                    chosen = candidate
                }
            }
            if let chosen {
                if let existing = activeBanner, existing.kind.rank > chosen.kind.rank { return existing }
                return chosen
            }
            return activeBanner
        }

        // Legacy fallback when `snapshot.notifications` is absent.
        let nextQuestions = PhoneQuestionAttention(computer: currentComputer, snapshot: snapshot)
        defer { previousQuestionAttention = nextQuestions }
        if let banner = activeBanner, banner.kind == .question,
           !(nextQuestions?.sessions.contains(banner.session) ?? false) {
            activeBanner = nil
        }
        if let fresh = nextQuestions?.newlyWaiting(since: previousQuestionAttention, excluding: visibleSession) {
            return Banner(computer: currentComputer, eventId: "qst:\(fresh.session):\(fresh.count)", session: fresh.session, kind: .question, stateful: true)
        }
        return activeBanner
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
