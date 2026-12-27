import Foundation

/** A project ID and the authenticated Host list's time, scoped by the vault's Host and device binding. */
public struct PhoneProjectMarks: Codable, Equatable, Sendable {
    private static let limit = 101
    private var viewed: [String: String] = [:]

    public init() {}

    public func time(for project: String) -> Date? { viewed[project].flatMap { PhoneTime.parse(.string($0)) } }

    public func marking(_ project: String, at timestamp: String) -> Self? {
        guard LinkBytes.matches(project, "[A-Za-z0-9_-]{1,160}"), timestamp.utf8.count <= 40,
              let date = PhoneTime.parse(.string(timestamp)) else { return nil }
        if let previous = time(for: project), previous >= date { return self }
        var next = self
        next.viewed[project] = timestamp
        if next.viewed.count > Self.limit, let oldest = next.viewed.min(by: { $0.value < $1.value }) {
            next.viewed.removeValue(forKey: oldest.key)
        }
        return next
    }

    static func decode(_ data: Data) throws -> Self {
        let value = try JSONDecoder().decode(Self.self, from: data)
        guard value.viewed.count <= limit, value.viewed.allSatisfy({ project, timestamp in
            LinkBytes.matches(project, "[A-Za-z0-9_-]{1,160}") && timestamp.utf8.count <= 40 && PhoneTime.parse(.string(timestamp)) != nil
        }) else { throw NativeFailure.invalidRecord }
        return value
    }
}

public enum PhoneProjectActivity {
    public static let limit = 12
    private static let source = "Host Code project sessions: summary data"
    private static let tools: Set<String> = [
        "list_project_sessions", "mcp__latch-browser__list_project_sessions",
        "latch-browser.list_project_sessions", "latch-browser: list_project_sessions"
    ]

    private static let inspections: Set<String> = [
        "inspect_code_session", "mcp__latch-browser__inspect_code_session",
        "latch-browser.inspect_code_session", "latch-browser: inspect_code_session"
    ]

    public enum Group: Int, CaseIterable, Equatable, Sendable {
        case attention, running, delivery, recent, archived

        public var title: String {
            switch self {
            case .attention: "等你处理"
            case .running: "运行中"
            case .delivery: "待交付"
            case .recent: "最近会话"
            case .archived: "已归档"
            }
        }
    }

    public enum Filter: String, CaseIterable, Equatable, Sendable {
        case all, attention, running, day, marked

        public var chronological: Bool { self == .day || self == .marked }

        public var title: String {
            switch self {
            case .all: "所有状态"
            case .attention: "等你处理"
            case .running: "运行中"
            case .day: "过去 24 小时"
            case .marked: "上次标记后"
            }
        }
    }

    public struct Reference: Hashable, Sendable {
        public let project: String
        public let session: String

        public init(project: String, session: String) {
            self.project = project
            self.session = session
        }
    }

    public struct Row: Equatable, Identifiable, Sendable {
        public let reference: Reference
        public let title: String
        public let group: Group
        public let reason: String?
        public let updatedAt: Date?
        public var id: String { reference.session }
    }

    public struct View: Equatable, Sendable {
        public let rows: [Row]
        public let page: Int
        public let pageCount: Int
        public var hasMore: Bool { page + 1 < pageCount }
    }

    public struct Inspection: Equatable, Sendable {
        public let part: String
        public let changed: Bool

        public var label: String {
            switch part {
            case "changes": "改动"
            case "recent_turns": "最近对话"
            default: "摘要"
            }
        }
    }

    public struct Sources: Equatable, Sendable {
        public var rows: [Row] = []
        public var inspected: [String: Inspection] = [:]
        public var partial = false
        public var needsProject = false
        public var hasResult = false
        public var hasMissing = false
    }

    public static func offered(_ snapshot: NativeJSON) -> Bool {
        snapshot["catalog"]["features"]["projectSessionLookup"].bool
    }

    public static func readable(_ snapshot: NativeJSON) -> Bool {
        offered(snapshot) && snapshot["device"]["status"].string == "active"
            && snapshot["device"]["dataScope"].string == "all"
            && snapshot["device"]["scopes"].array.contains(.string("view"))
    }

    public static func projects(_ snapshot: NativeJSON) -> [PhoneStartEntry] {
        guard readable(snapshot) else { return [] }
        return PhoneStart.projects(snapshot["catalog"])
    }

    public struct QuestionRecipient: Equatable, Identifiable, Sendable {
        public let id: String
        public let name: String
    }

    /** Only current local chats that can use the Host's Code project lookup. */
    public static func questionRecipients(_ snapshot: NativeJSON) -> [QuestionRecipient] {
        guard readable(snapshot), snapshot["device"]["scopes"].array.contains(.string("run")),
              PhoneAgents.access(snapshot) == .ready else { return [] }
        let catalog = snapshot["catalog"]
        var currentChats: [String: NativeJSON] = [:]
        for task in snapshot["tasks"].array {
            guard let owner = PhoneAgentChat.owner(task), let id = task["id"].string,
                  PhoneAgentChat.session(snapshot, owner: owner) == id else { continue }
            currentChats[owner] = task
        }
        func acceptsQuestion(_ owner: String, whenEmpty: () -> Bool) -> Bool {
            switch PhoneAgentChat.slot(snapshot, owner: owner)["state"].string {
            case "ready":
                guard let task = currentChats[owner] else { return false }
                return task["harnessId"].string == "standard" && task["mode"].string == "agent" && !task["archived"].bool
                    && !task["permissionDrift"].bool && task["forkOf"] == .null && task["imported"] == .null
            case "empty": return whenEmpty()
            default: return false
            }
        }

        var recipients: [QuestionRecipient] = []
        // Only Agents this Host lists: a kept 通用 first, as the list shows it, then the others.
        let general = PhoneAgents.record(snapshot, id: PhoneAgents.generalId)
        for agent in (general == .null ? [] : [general]) + snapshot["customAgents"].array.filter({ $0["id"].string != PhoneAgents.generalId }) {
            guard let id = agent["id"].string, PhoneAgents.validId(id),
                  let name = agent["name"].string, agent["available"].bool, PhoneAgentDestination(agent) == .local,
                  acceptsQuestion(id, whenEmpty: {
                      guard agent["harnessId"].string == "standard", agent["mode"].string != "chat" else { return false }
                      return PhoneAgents.blocker(catalog, agent: agent, choice: PhoneAgents.choice(catalog, agent: agent),
                          connected: true, canRun: true) == nil
                  }) else { continue }
            recipients.append(.init(id: id, name: name))
        }
        return recipients
    }

    /** A timestamp for the whole list the person can see, never the later time the response got sent. */
    public static func markTimestamp(_ snapshot: NativeJSON, project: String) -> String? {
        guard snapshot["tasksComplete"].bool, projects(snapshot).contains(where: { $0.id == project }),
              let timestamp = snapshot["tasksAsOf"].string, PhoneTime.parse(.string(timestamp)) != nil else { return nil }
        return timestamp
    }

    public static func row(_ reference: Reference, snapshot: NativeJSON) -> Row? {
        guard projects(snapshot).contains(where: { $0.id.utf8.elementsEqual(reference.project.utf8) }),
              let task = snapshot["tasks"].array.first(where: { $0["id"].string?.utf8.elementsEqual(reference.session.utf8) == true }) else { return nil }
        return row(task, project: reference.project, approvals: PhoneSessions.listedApprovals(snapshot))
    }

    public static func view(_ snapshot: NativeJSON, project: String, filter: Filter, hostNow: Date, page: Int = 0, mark: Date? = nil) -> View {
        guard projects(snapshot).contains(where: { $0.id.utf8.elementsEqual(project.utf8) }) else { return View(rows: [], page: 0, pageCount: 0) }
        let approvals = PhoneSessions.listedApprovals(snapshot)
        let since = filter == .marked ? mark : hostNow.addingTimeInterval(-86_400)
        let rows = snapshot["tasks"].array.compactMap { row($0, project: project, approvals: approvals) }.filter { row in
            switch filter {
            case .all: true
            case .attention: row.group == .attention
            case .running: row.group == .running
            case .day, .marked:
                if let updated = row.updatedAt, let since { row.group != .archived && updated >= since }
                else { false }
            }
        }.sorted { first, second in
            if !filter.chronological, first.group != second.group { return first.group.rawValue < second.group.rawValue }
            let left = first.updatedAt ?? .distantPast, right = second.updatedAt ?? .distantPast
            if left != right { return left > right }
            return first.id.utf8.lexicographicallyPrecedes(second.id.utf8)
        }
        let pages = (rows.count + limit - 1) / limit
        let current = min(max(0, page), max(0, pages - 1))
        return View(rows: Array(rows.dropFirst(current * limit).prefix(limit)), page: current, pageCount: pages)
    }

    private struct Receipt: Equatable {
        let project: String?
        let sessions: [String]
        let partial: Bool
        var part: String? = nil
        var at: Date? = nil
        var run: String? = nil
    }

    public struct SourceCache {
        private var receipts: [String: [Receipt]] = [:]
        private var visible: [String: Sources]?

        public init() {}

        /** Live assistant tokens leave the committed messages intact. Cache only identities, never the tool's raw output. */
        public mutating func observe(_ messages: NativeJSON, replacing previous: NativeJSON) {
            guard messages != previous else { return }
            let next = PhoneProjectActivity.receipts(PhoneConversation.turns(messages.array))
            guard next != receipts else { return }
            receipts = next
            visible = nil
        }

        public mutating func updateList(_ snapshot: NativeJSON, replacing previous: NativeJSON) {
            guard !receipts.isEmpty else { return }
            if previous["tasks"] != snapshot["tasks"] || previous["approvals"] != snapshot["approvals"]
                || previous["catalog"]["workspaces"] != snapshot["catalog"]["workspaces"]
                || PhoneProjectActivity.readable(previous) != PhoneProjectActivity.readable(snapshot) {
                visible = nil
            }
        }

        public mutating func sources(_ snapshot: NativeJSON) -> [String: Sources] {
            // Most conversations never ask for project activity; skip the session list entirely.
            guard !receipts.isEmpty, PhoneProjectActivity.readable(snapshot) else { return [:] }
            if let visible { return visible }
            let projected = PhoneProjectActivity.resolve(receipts, snapshot: snapshot)
            visible = projected
            return projected
        }
    }

    private static func receipts(_ turns: [PhoneTurn]) -> [String: [Receipt]] {
        var result: [String: [Receipt]] = [:]
        for turn in turns {
            let found = turn.replies.compactMap { message -> Receipt? in
                guard message["role"].string == "tool", message["state"].string == "completed",
                      let tool = message["toolName"].string, tools.contains(tool) || inspections.contains(tool),
                      let output = message["tool"]["output"].string ?? message["text"].string, output.utf8.count <= 32_768,
                      let decoded = try? NativeJSON.decode(Data(output.utf8)) else { return nil }
                if inspections.contains(tool) {
                    guard decoded["source"].string == "Host Code session: read-only inspection data",
                          decoded["status"].string == "ok",
                          let project = decoded["project"]["id"].string, !project.isEmpty, project.utf8.count <= 256,
                          let session = decoded["sessionId"].string, !session.isEmpty, session.utf8.count <= 256,
                          let part = decoded["part"].string, ["summary", "changes", "recent_turns"].contains(part),
                          let date = PhoneTime.parse(decoded["updatedAt"]) else { return nil }
                    let run = decoded["runId"].string
                    if decoded["runId"] != .null && (run?.isEmpty != false || (run?.utf8.count ?? 0) > 256) { return nil }
                    return Receipt(project: project, sessions: [session], partial: decoded["partial"].bool,
                                   part: part, at: date, run: run)
                }
                guard decoded["source"].string == source else { return nil }
                if decoded["status"].string == "choose-project" {
                    return Receipt(project: nil, sessions: [], partial: decoded["partial"].bool)
                }
                guard decoded["status"].string == "ok", let project = decoded["project"]["id"].string, !project.isEmpty,
                      case let .array(hits) = decoded["sessions"] else { return nil }
                return Receipt(project: project, sessions: hits.prefix(limit).compactMap { $0["sessionId"].string },
                    partial: decoded["partial"].bool || decoded["hasMore"].bool || hits.count > limit)
            }
            if !found.isEmpty {
                // A later listing does not erase the evidence, even when the list is fetched repeatedly.
                let reads = found.filter { $0.part != nil }
                result[turn.id] = reads + found.filter { $0.part == nil }
            }
        }
        return result
    }

    /** Only completed tool receipts resolve to current, readable Code rows. Display text comes from the live list. */
    private static func resolve(_ receipts: [String: [Receipt]], snapshot: NativeJSON) -> [String: Sources] {
        let projects = Set(projects(snapshot).map(\.id))
        let approvals = PhoneSessions.listedApprovals(snapshot)
        let ids = Set(receipts.values.flatMap { $0.flatMap(\.sessions) })
        var tasks: [String: NativeJSON] = [:]
        if !ids.isEmpty {
            for task in snapshot["tasks"].array {
                if let id = task["id"].string, ids.contains(id) { tasks[id] = task }
            }
        }
        return receipts.mapValues { receipts in
            var found = Sources(), seen = Set<Reference>()
            for receipt in receipts {
                guard let project = receipt.project else { found.needsProject = true; continue }
                found.hasResult = true
                found.partial = found.partial || receipt.partial
                guard projects.contains(project) else { found.hasMissing = true; continue }
                for session in receipt.sessions {
                    guard let task = tasks[session], task["id"].string?.utf8.elementsEqual(session.utf8) == true,
                          let row = row(task, project: project, approvals: approvals) else { found.hasMissing = true; continue }
                    if seen.insert(row.reference).inserted {
                        if found.rows.count < limit { found.rows.append(row) }
                        else { found.partial = true }
                    }
                    if let part = receipt.part, found.rows.contains(where: { $0.reference == row.reference }) {
                        let changed = row.updatedAt != receipt.at || (receipt.run != nil && task["runId"].string != receipt.run)
                        found.inspected[session] = Inspection(part: part, changed: changed)
                    }
                }
            }
            return found
        }
    }

    static func row(_ task: NativeJSON, project: String, approvals: Set<String>) -> Row? {
        let workspace = task["workspaceId"].string ?? "default"
        guard workspace.utf8.elementsEqual(project.utf8), let id = task["id"].string, !id.isEmpty,
              PhoneSpaces.of(task) == .code, !PhoneSpaces.isHiddenAuxiliary(task), task["personal"] == .null, !task["agentPrivate"].bool,
              task["origin"] == .null, task["automationId"] == .null,
              task["pluginCreation"] == .null, task["imported"] == .null else { return nil }
        let group: Group
        let reason = task["board"]["reason"].string
        if task["archived"].bool { group = .archived }
        else if PhoneSessions.inAttention(task, listedApproval: approvals.contains(id)) { group = .attention }
        else if task["board"]["group"].string == "deliver" { group = .delivery }
        else if ["running", "waiting-approval"].contains(task["status"].string ?? "") { group = .running }
        else { group = .recent }
        return Row(reference: Reference(project: project, session: id), title: task["title"].string ?? "会话",
            group: group, reason: reason, updatedAt: PhoneTime.parse(task["updatedAt"]))
    }
}
