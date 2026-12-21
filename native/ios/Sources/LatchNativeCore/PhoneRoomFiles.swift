import Foundation

/** Room attachments are originals. A generated file always keeps its originating member's private scope. */
public struct PhoneRoomFiles: Sendable {
    public struct Attachment: Identifiable, Sendable {
        public var id: String { chip.id }
        public let chip: PhoneAttachChip
        public let messageId: String
        public let at: Date?
    }

    public struct Output: Identifiable, Sendable {
        public var id: String { root + "\u{0}" + path }
        public let root: String
        public let path: String
        public let exists: Bool
        public let changedSince: Bool
        public let messageId: String?
    }

    public struct Source: Identifiable, Sendable {
        public let id: String
        public let name: String
        public let agentId: String
        public let lastActivity: Date?
        fileprivate let messages: [String: String]
        public var path: String { "/link/api/tasks/" + id + "/outputs" }

        public func outputs(_ value: NativeJSON) -> [Output]? {
            guard case let .array(records) = value["files"] else { return nil }
            var seen = Set<String>()
            return records.compactMap { file in
                guard let root = file["root"].string, !root.isEmpty, !root.hasPrefix("@"), !root.contains("\u{0}"),
                      let path = file["path"].string, !path.isEmpty, !path.hasPrefix("/"), !path.contains("\u{0}"),
                      !path.split(separator: "/").contains(".."), case let .bool(exists) = file["exists"] else { return nil }
                let output = Output(root: root, path: path, exists: exists, changedSince: file["changedSince"].bool,
                    messageId: file["turnId"].string.flatMap { messages[$0] })
                return seen.insert(output.id).inserted ? output : nil
            }
        }
    }

    public let attachments: [Attachment]
    public let nextBefore: String?
    public let sources: [Source]

    public static func path(room: String, before: String? = nil) -> String? {
        guard PhoneAgentRooms.validRoomId(room) else { return nil }
        let base = "/link/api/agent-rooms/" + room + "/files"
        guard let before else { return base }
        return PhoneAgentRooms.validMessageId(before) ? base + "?before=" + before : nil
    }

    public init?(_ value: NativeJSON) {
        guard case let .array(items) = value["attachments"], items.count <= 64,
              case let .array(members) = value["sources"] else { return nil }
        var seen = Set<String>()
        let rows: [Attachment] = items.compactMap { item in
            guard let message = item["messageId"].string, PhoneAgentRooms.validMessageId(message),
                  let chip = PhoneAttachments.chips(.object(["attachments": .array([item["attachment"]])])).first,
                  seen.insert(chip.id).inserted else { return nil }
            return Attachment(chip: chip, messageId: message, at: PhoneTime.parse(item["at"]))
        }
        if value["nextBefore"] != .null {
            guard let cursor = value["nextBefore"].string, rows.last?.messageId == cursor else { return nil }
            nextBefore = cursor
        } else { nextBefore = nil }
        attachments = rows
        var ids = Set<String>()
        sources = members.compactMap { member in
            guard let id = member["sessionId"].string, LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}"),
                  let agentId = member["agentId"].string, PhoneAgents.validId(agentId), ids.insert(id).inserted else { return nil }
            var messages: [String: String] = [:]
            let turns = member["turns"].array
            for turn in turns {
                guard let turnId = turn["turnId"].string, !turnId.isEmpty, let message = turn["messageId"].string,
                      PhoneAgentRooms.validMessageId(message) else { continue }
                messages[turnId] = message
            }
            return Source(id: id, name: member["agentName"].string ?? "Agent", agentId: agentId,
                lastActivity: turns.first.flatMap { PhoneTime.parse($0["at"]) }, messages: messages)
        }
    }
}
