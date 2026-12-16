import Foundation

/** A receipt belongs to exactly one Agent and source message. It never grants access to a target session. */
public struct PhoneAgentBatch: Identifiable, Equatable, Sendable {
    public enum Action: String, Sendable { case pause, resume, stop, revoke }
    public struct Item: Identifiable, Equatable, Sendable {
        public let id: String
        public let consult: Bool
        public let name: String
        public let goal: String
        public let status: String
        public let target: String?
        public let mentionId: String?
        public let handoffId: String?
        public let summary: String?
        public let delivery: String?
        public let after: [String]
        public let mode: PhoneAgentConsultation.Mode?
        public let worktree: Bool
        public var settled: Bool { ["returned", "completed", "failed", "cancelled", "blocked"].contains(status) }
        public var pending: Bool { status == "queued" || status == "waiting" }
        public var words: String {
            switch status {
            case "queued": "排队中"
            case "waiting": "等前置任务"
            case "starting": "正在启动"
            case "running": "进行中"
            case "waiting-approval": "待审批"
            case "returned": "已交回"
            case "completed": "已完成"
            case "failed": "失败"
            case "cancelled": "已取消"
            case "blocked": "前置任务未完成"
            case "stopping": "正在停止"
            default: "结果未知"
            }
        }
        init?(_ raw: NativeJSON) {
            guard let id = raw["id"].string, !id.isEmpty, let name = raw["name"].string, let goal = raw["goal"].string,
                  let kind = raw["kind"].string, kind == "consult" || kind == "code", let status = raw["status"].string else { return nil }
            self.id = id; self.name = name.isEmpty ? (kind == "consult" ? "咨询" : "代码任务") : name; self.goal = goal; self.status = status; consult = kind == "consult"
            target = raw["targetSessionId"].string.flatMap(PhoneWorkItems.session)
            mentionId = consult ? raw["mentionId"].string : nil
            handoffId = consult ? nil : raw["handoffId"].string
            summary = raw["summary"].string; delivery = raw["delivery"].string; after = raw["after"].array.compactMap(\.string)
            mode = raw["mode"].string.flatMap(PhoneAgentConsultation.Mode.init(rawValue:))
            worktree = raw["worktree"].bool
        }
    }
    public let id: String
    public let owner: String
    public let session: String
    public let message: String
    public let revision: UInt64
    public let paused: Bool
    public let stopping: Bool
    public let allowAdditions: Bool
    public let items: [Item]
    public let names: [String: String]
    public let completed: Int
    public let approvals: Int
    public var active: Bool { completed < items.count }
    public var canPause: Bool { !stopping && (paused || items.contains(where: \.pending)) }
    public var canStop: Bool { !stopping && items.contains { !$0.settled && (!$0.consult || $0.pending) } }
    public static func path(_ owner: String) -> String? {
        PhoneAgents.validId(owner) ? "/link/api/custom-agents/\(owner)/batches" : nil
    }
    public init?(_ raw: NativeJSON, owner: String) {
        guard Self.path(owner) != nil, raw["sourceAgentId"].string == owner, let id = raw["id"].string,
              UUID(uuidString: id) != nil, let session = raw["sourceSessionId"].string.flatMap(PhoneWorkItems.session),
              let message = raw["sourceMessageId"].string, !message.isEmpty, let revision = raw["revision"].integer,
              case let .bool(paused) = raw["paused"], case let .bool(stopping) = raw["stopping"],
              case let .bool(allowAdditions) = raw["allowAdditions"], case let .array(rows) = raw["items"], !rows.isEmpty else { return nil }
        let items = rows.compactMap(Item.init)
        guard Set(items.map(\.id)).count == rows.count else { return nil }
        self.id = id; self.owner = owner; self.session = session; self.message = message; self.revision = revision
        self.paused = paused; self.stopping = stopping; self.allowAdditions = allowAdditions
        self.items = items
        names = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0.name) })
        completed = items.filter(\.settled).count
        approvals = items.filter { $0.status == "waiting-approval" }.count
    }
    public static func owner(of write: NativePendingWrite) -> String? {
        guard write.method == "POST", write.path.contains("/batches/") else { return nil }
        let parts = write.path.split(separator: "/").map(String.init)
        guard parts.count == 6, let path = path(parts[3]), UUID(uuidString: parts[5]) != nil,
              write.path == path + "/" + parts[5] else { return nil }
        return parts[3]
    }
    public func write(_ action: Action) throws -> NativePendingWrite {
        let allowed = switch action {
        case .pause: canPause && !paused
        case .resume: canPause && paused
        case .stop: canStop
        case .revoke: allowAdditions
        }
        guard allowed, let path = Self.path(owner) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: path + "/" + id,
            fields: ["revision": .number(Double(revision)), "action": .string(action.rawValue)])
    }
}
