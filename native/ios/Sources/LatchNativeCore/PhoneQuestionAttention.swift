import Foundation

/** In-memory targets from the selected computer's authenticated list. Only the presence of a question leaves the app. */
public struct PhoneQuestionAttention: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        public let session: String
        public let count: Int
    }
    public let computer: String
    public let entries: [Entry]
    public let approvalSessions: [String]
    public let runningSessions: [String]
    public var sessions: [String] { entries.map(\.session) }

    public init?(computer: String, snapshot: NativeJSON) {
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
        let explicitApprovalSessions = Set(snapshot["approvals"].array.compactMap { $0["sessionId"].string })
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
            }
        }
        entries = questionList
        approvalSessions = approvalList
        runningSessions = runningList
    }

    public func newlyWaiting(since previous: Self?, excluding visibleSession: String?) -> Entry? {
        guard let previous, previous.computer == computer else { return nil }
        let old = Dictionary(uniqueKeysWithValues: previous.entries.map { ($0.session, $0.count) })
        return entries.first { $0.session != visibleSession && $0.count > old[$0.session, default: 0] }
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
