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
        public let lark: Bool
        public let revision: Int
        public var deliveredToLark: Bool { lark && status == .sent }
        public init?(_ value: NativeJSON, session: String) {
            guard let target = Target(value), target.session == session, let destination = value["destination"].string, !destination.isEmpty,
                  let raw = value["status"].string, let status = Status(rawValue: raw),
                  let revision = Int(exactly: value["revision"].integer ?? 0) else { return nil }
            self.target = target; self.destination = destination; self.status = status
            self.lark = value["pluginId"].string == "lark"
            self.revision = revision
            self.statusText = status == .sent && value["automatic"].bool ? "已直接回复" : status.words
        }
    }
    public struct Conversation: Identifiable, Equatable, Sendable {
        public let id: String
        public let owner: String
        public let ownerName: String
        public let ownerAvatar: PhoneAgentAvatar
        public let kindWords: String?
        public let title: String
        public let preview: String
        public let status: Status
        public let received: Date
        public let conversationId: String?
        public let draftCount: Int
        public let unknownCount: Int
    }

    /** Presentation only. Selecting a topic keeps the original session, target and reply authorization. */
    public struct ConversationGroup: Identifiable, Equatable, Sendable {
        public let id: String
        public let latest: Conversation
        public let topics: [Conversation]
        public let draftCount: Int
        public let unknownCount: Int
        public func matchingTopic(_ query: String) -> Conversation? {
            if query.isEmpty { return latest }
            return topics.first {
                $0.title.localizedCaseInsensitiveContains(query) || $0.preview.localizedCaseInsensitiveContains(query)
                    || $0.ownerName.localizedCaseInsensitiveContains(query)
            }
        }
    }

    public static func groupedConversations(_ response: NativeJSON, snapshot: NativeJSON) -> [ConversationGroup] {
        let rows = conversations(response, snapshot: snapshot)
        var order: [String] = []
        var buckets: [String: [Conversation]] = [:]
        for row in rows {
            let key = row.conversationId.map { row.owner + ":chat:" + $0 } ?? "session:" + row.id
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(row)
        }
        return order.compactMap { key in
            guard let topics = buckets[key], let latest = topics.first else { return nil }
            return ConversationGroup(id: key, latest: latest, topics: topics,
                draftCount: topics.reduce(0) { $0 + $1.draftCount },
                unknownCount: topics.reduce(0) { $0 + $1.unknownCount })
        }
    }

    public static func conversations(_ response: NativeJSON, snapshot: NativeJSON) -> [Conversation] {
        let tasks = snapshot["tasks"].array.reduce(into: [String: NativeJSON]()) { tasks, task in
            if let id = task["id"].string, !task["archived"].bool { tasks[id] = task }
        }
        let arrivals = snapshot["pluginTopics"].array.reduce(into: [String: Date]()) { arrivals, row in
            if let id = row["sessionId"].string, let date = PhoneTime.parse(row["receivedAt"]) { arrivals[id] = date }
        }
        var agentsById: [String: (name: String, avatar: PhoneAgentAvatar)] = [:]
        for agent in snapshot["customAgents"].array {
            if let id = agent["id"].string {
                agentsById[id] = (agent["name"].string ?? "Agent", PhoneAgentAvatar.parse(agent["avatar"]))
            }
        }
        let general = snapshot["generalAgent"]
        if general != .null {
            agentsById[PhoneAgents.generalId] = (general["name"].string ?? "通用", PhoneAgentAvatar.parse(general["avatar"]))
        }
        var drafts: [String: Int] = [:]
        var seenTargets = Set<String>()
        for row in snapshot["sourceReplyAttention"].array {
            guard let target = Target(row), let task = tasks[target.session],
                  let owner = row["agentId"].string, PhoneAgentChat.owner(task) == owner,
                  seenTargets.insert(target.id).inserted else { continue }
            drafts[target.session, default: 0] += 1
        }
        var conversations: [Conversation] = []
        var seen = Set<String>()
        for row in response["conversations"].array {
            guard let id = row["sessionId"].string, let task = tasks[id], let received = arrivals[id],
                  let owner = PhoneAgentChat.owner(task), let preview = row["preview"].string,
                  let rawStatus = row["status"].string, let status = Status(rawValue: rawStatus),
                  seen.insert(id).inserted else { continue }
            let kind = row["kind"].string, sender = row["sender"].string
            let kindWords = kind == "private" ? "飞书私聊" : kind == "group" ? "飞书群" : nil
            let title = row["title"].string ?? (kind == "private" ? sender : nil) ?? task["title"].string ?? "飞书对话"
            let author = row["outgoing"].bool ? "回复" : (kind == "group" ? sender : nil)
            let agentInfo = agentsById[owner] ?? ("Agent", .unknown)
            conversations.append(Conversation(
                id: id,
                owner: owner,
                ownerName: agentInfo.name,
                ownerAvatar: agentInfo.avatar,
                kindWords: kindWords,
                title: title,
                preview: author.map { $0 + " · " + preview } ?? preview,
                status: status,
                received: received,
                conversationId: row["conversationId"].string.flatMap { LinkBytes.matches($0, "[a-f0-9]{64}") ? $0 : nil },
                draftCount: drafts[id] ?? (status == .draft ? 1 : 0),
                unknownCount: max(status == .unknown ? 1 : 0, Int(min(row["unknownCount"].integer ?? 0, 512)))
            ))
        }
        return conversations.sorted { $0.received == $1.received ? $0.id < $1.id : $0.received > $1.received }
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
    public let lark: Bool
    public let deliveredMarkdown: Bool
    public let chatBody: String?
    public let chatName: String?
    public let chatByline: String
    public let chatTruncated: Bool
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
        self.lark = value["pluginId"].string == "lark"
        self.deliveredMarkdown = self.lark && status == .sent && value["format"].string == "markdown"
        let chat = value["chat"]
        self.chatBody = chat["body"].string
        let title = chat["title"].string, sender = chat["sender"].string
        self.chatName = sender ?? title
        let kind = chat["kind"].string
        let channel = kind == "group" ? "飞书群聊" : kind == "private" ? "飞书私聊" : "飞书来信"
        self.chatByline = [channel, title, sender == title ? nil : sender].compactMap { $0 }.joined(separator: " · ")
        self.chatTruncated = chat["truncated"].bool
        self.target = target; self.account = account; self.destination = destination; self.message = message
        self.text = text; self.receipt = receipt; self.status = status; self.revision = rev
    }
    /** Show what the assistant wrote only when the delivered answer differs. This never selects text to send. */
    public func differingDraft(_ original: String?) -> String? {
        guard let original, !original.isEmpty, original != text else { return nil }
        let trimmed = original.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("```"), let blocks = PhoneRichText.blocks(trimmed), blocks.count == 1,
           case let .code(language, body, false, 0, 0) = blocks[0], language == "latch-reply" {
            let draft = body.trimmingCharacters(in: .whitespacesAndNewlines)
            return draft == text ? nil : draft
        }
        return original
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
