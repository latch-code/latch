import Foundation

/** Only the bound message and display fields cross into a phone's verified content window. */
public struct PhoneSourceReply: Identifiable, Equatable, Sendable {
    public enum Status: String, Sendable {
        case available, draft, sending, unknown, sent, unavailable, rejected, expired
        public var words: String {
            switch self {
            case .available: "可起草"
            case .draft: "待审批"
            case .sending: "发送中"
            case .unknown: "发送结果未知"
            case .sent: "已发送"
            case .unavailable: "无法发送"
            case .rejected: "已拒绝"
            case .expired: "已过期"
            }
        }
        public var editable: Bool { self == .available || self == .draft }
    }
    public struct Target: Identifiable, Hashable, Sendable {
        public let id: String
        public let session: String
        public let turn: String
        public var path: String { "/link/api/tasks/" + session + "/source-replies/" + id }
        public init?(_ value: NativeJSON) {
            guard let id = value["id"].string, UUID(uuidString: id) != nil,
                  let session = value["sessionId"].string, LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}"),
                  let turn = value["turnRequestId"].string, UUID(uuidString: turn) != nil else { return nil }
            self.id = id; self.session = session; self.turn = turn
        }
    }
    public struct Summary: Identifiable, Equatable, Sendable {
        public var id: String { target.id }
        public let target: Target
        public let destination: String
        public let status: Status
        public let statusText: String
        public init?(_ value: NativeJSON, session: String) {
            guard let target = Target(value), target.session == session, let destination = value["destination"].string, !destination.isEmpty,
                  let raw = value["status"].string, let status = Status(rawValue: raw) else { return nil }
            self.target = target; self.destination = destination; self.status = status
            self.statusText = status == .sent && value["automatic"].bool ? "已直接回复" : status.words
        }
    }
    public struct Attention: Identifiable, Hashable, Sendable {
        public var id: String { target.id }
        public let target: Target
        public let owner: String
    }
    public let target: Target
    public var id: String { target.id }
    public struct Policy: Equatable, Sendable {
        public let direct: Bool
        public let groupMentions: Bool
        public let revision: Int
        init?(_ value: NativeJSON) {
            guard let mode = value["mode"].string, ["direct", "review"].contains(mode),
                  let audience = value["audience"].string, ["private", "group-mention"].contains(audience),
                  let number = value["revision"].integer, let revision = Int(exactly: number), revision >= 0 else { return nil }
            self.direct = mode == "direct"; self.groupMentions = audience == "group-mention"; self.revision = revision
        }
    }
    public let policy: Policy?
    public let account: String
    public let destination: String
    public let message: String
    public let text: String
    public let receipt: String?
    public let revision: Int
    public let status: Status
    public let statusText: String
    public init?(_ value: NativeJSON, session: String) {
        guard let target = Target(value), target.session == session,
              let raw = value["status"].string, let status = Status(rawValue: raw),
              let account = value["account"].string, !account.isEmpty, let destination = value["destination"].string, !destination.isEmpty,
              let message = value["message"].string, !message.isEmpty, let revision = value["revision"].integer,
              revision > 0, let rev = Int(exactly: revision) else { return nil }
        let text = value["text"].string ?? "", receipt = value["receipt"].string
        guard status != .draft || !text.isEmpty, status != .sent || (receipt?.isEmpty == false && !text.isEmpty) else { return nil }
        self.statusText = status == .sent && value["automatic"].bool ? "已直接回复" : status.words
        self.policy = Policy(value["policy"])
        self.target = target; self.account = account; self.destination = destination; self.message = message
        self.text = text; self.receipt = receipt; self.status = status; self.revision = rev
    }
    public static func visibleSession(_ snapshot: NativeJSON, session: String) -> Bool {
        guard snapshot["catalog"]["features"]["sourceReplies"].bool, PhoneAgents.access(snapshot) == .ready,
              PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: session),
              let task = snapshot["tasks"].array.first(where: { $0["id"].string == session }),
              let owner = PhoneAgentChat.owner(task), PhoneAgents.record(snapshot, id: owner) != .null else { return false }
        return !PhoneAgentChat.isCurrent(snapshot, task: task) && task["automationId"].string == nil
    }
    public static func attention(_ snapshot: NativeJSON) -> [Attention] {
        snapshot["sourceReplyAttention"].array.compactMap { row in
            guard let target = Target(row), visibleSession(snapshot, session: target.session), let owner = row["agentId"].string,
                  let task = snapshot["tasks"].array.first(where: { $0["id"].string == target.session }),
                  PhoneAgentChat.owner(task) == owner else { return nil }
            return Attention(target: target, owner: owner)
        }
    }
    public static func listPath(_ session: String) -> String? {
        LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}") ? "/link/api/tasks/" + session + "/source-replies?summary=1" : nil
    }
    public func requireReview() throws -> NativePendingWrite {
        guard let policy, policy.direct else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: target.path + "/policy",
            fields: ["baseRevision": .number(Double(policy.revision)), "mode": .string("review")], requestId: UUID().uuidString.lowercased())
    }

    public enum Action { case save(String), approve, reject }

    public func write(_ action: Action) throws -> NativePendingWrite {
        guard status.editable else { throw NativeFailure.invalidRecord }
        var fields = ["baseRevision": NativeJSON.number(Double(revision))]
        let step: String
        switch action {
        case let .save(draft):
            guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, draft.utf16.count <= 4000 else { throw NativeFailure.invalidRecord }
            fields["text"] = .string(draft); step = "draft"
        case .approve:
            guard status == .draft else { throw NativeFailure.invalidRecord }
            fields["decision"] = .string("allow"); step = "decision"
        case .reject:
            fields["decision"] = .string("reject"); step = "decision"
        }
        return try NativePendingWrite(method: .post, path: target.path + "/" + step, fields: fields, requestId: UUID().uuidString.lowercased())
    }

    public struct Write: Sendable {
        public let session: String
        public let id: String
        public let step: String
        public init?(_ request: NativePendingWrite) {
            let parts = request.path.split(separator: "/")
            guard request.method == "POST", parts.count == 7, parts[2] == "tasks", parts[4] == "source-replies",
                  ["draft", "decision", "policy"].contains(parts[6]), UUID(uuidString: String(parts[5])) != nil,
                  PhoneSourceReply.listPath(String(parts[3])) != nil else { return nil }
            session = String(parts[3]); id = String(parts[5]); step = String(parts[6])
        }
        public func permitted(_ request: NativePendingWrite, in snapshot: NativeJSON) -> Bool {
            guard PhoneSourceReply.visibleSession(snapshot, session: session),
                  let input = try? NativeJSON.decode(request.body) else { return false }
            let scopes = snapshot["device"]["scopes"].array
            if step == "policy" { return scopes.contains(.string("admin")) && input["mode"].string == "review" }
            if step == "draft" { return scopes.contains(.string("run")) }
            return input["decision"].string == "reject" || (input["decision"].string == "allow" && scopes.contains(.string("approve:elevated")))
        }
        public func confirms(_ value: NativeJSON, request: NativePendingWrite) -> Bool {
            guard value["requestId"].string == request.requestId, let reply = PhoneSourceReply(value["reply"], session: session),
                  reply.id == id, let input = try? NativeJSON.decode(request.body), let base = input["baseRevision"].integer else { return false }
            if step == "policy" {
                guard input["mode"].string == "review", let policy = reply.policy else { return false }
                return !policy.direct && policy.revision > base
            }
            guard reply.revision > base else { return false }
            if step == "draft" {
                return reply.status != .available && (reply.revision > base + 1 || reply.text.utf8.elementsEqual((input["text"].string ?? "").utf8))
            }
            return input["decision"].string == "reject" ? reply.status == .rejected : [.sending, .unknown, .unavailable, .sent].contains(reply.status)
        }
    }
}
