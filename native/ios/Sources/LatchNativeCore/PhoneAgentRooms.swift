import Foundation

/** Remote work-computer execution state mirrored from a bounded room turn receipt (HTTPS or managed SSH tunnel). */
public enum PhoneRoomRemoteStatus: String, Equatable, Sendable {
    case prepared
    case offline
    case unknown
    case running
    case waitingApproval = "waiting-approval"
    case completed
    case failed
    case cancelled
    case interrupted

    public var isUnsettled: Bool {
        switch self {
        case .prepared, .offline, .unknown, .running, .waitingApproval: true
        case .completed, .failed, .cancelled, .interrupted: false
        }
    }

    public func label(hasSession: Bool) -> String {
        switch self {
        case .prepared: "待发送"
        case .offline: "工作电脑离线"
        case .unknown: "未确认送达"
        case .running: "执行中"
        case .waitingApproval: "等你审批"
        case .completed: "已完成"
        case .failed: hasSession ? "执行失败" : "没有送达"
        case .cancelled: "已取消"
        case .interrupted: "执行中断"
        }
    }
}

public struct PhoneRoomRemoteTurn: Equatable, Sendable {
    public let customAgentId: String
    public let hostId: String
    public let agentId: String
    public let status: PhoneRoomRemoteStatus
    public let revision: Int
    public let deviceId: String?
    public let mentionId: String?
    public let sessionId: String?
    public let messageId: String?
}

public struct PhoneRoomDeliverySummary: Equatable, Sendable {
    public let branch: String?
    public let files: Int
    public let add: Int
    public let del: Int
    public let paths: [String]
}

public struct PhoneRoomActiveSpeaker: Equatable, Sendable, Identifiable {
    public let agentId: String
    public let sessionId: String
    public let messageId: String?
    public let startedAt: String
    public let activity: String?
    public let toolCount: Int
    public let remoteHostId: String?
    public let waitingApproval: Bool
    public var id: String { messageId ?? "\(agentId):\(sessionId)" }
}

public struct PhoneRoomAttention: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case approval, question, limit, failed
    }
    public let kind: Kind
    public let count: Int
    public let sessionId: String?
    public let remoteHostId: String?
    public let messageId: String?
}

public struct PhoneRoomSummary: Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let workspaceId: String?
    public let worktree: Bool
    public let memberIds: [String]
    public let remoteHosts: [String]
    public let autoRelay: Bool
    public let relayLimit: Int
    public let consecutiveBotTurns: Int
    public let pausedReason: String?
    public let activeSpeakers: [PhoneRoomActiveSpeaker]
    public let attention: PhoneRoomAttention?
    public let messageCount: Int
    public let revision: Int
    public let liveRevision: Int
    public let createdAt: String
    public let updatedAt: String
    public let archived: Bool

    /** Stable composite sync key for zero-polling delta updates driven strictly by snapshot revision/liveRevision changes. */
    public var syncStamp: String {
        let speakersKey = activeSpeakers.map { "\($0.agentId):\($0.activity ?? ""):\($0.toolCount):\($0.waitingApproval)" }.joined(separator: ",")
        return "\(id)|\(revision)|\(liveRevision)|\(speakersKey)|\(attention?.kind.rawValue ?? ""):\(attention?.count ?? 0)"
    }
}

public struct PhoneRoomMember: Equatable, Sendable, Identifiable {
    public let agentId: String
    public let addedAt: String
    public let sessionId: String?
    public let harnessOverride: String?
    public let modeOverride: String?
    public var id: String { agentId }
}

public enum PhoneRoomMessageAuthor: Equatable, Sendable {
    case person(deviceId: String)
    case agent(agentId: String, agentName: String?, harnessId: String, sessionId: String)
    case system
}

public struct PhoneRoomMessage: Equatable, Sendable, Identifiable {
    public let id: String
    public let at: String
    public let author: PhoneRoomMessageAuthor
    public let letter: String?
    public let text: String
    public let mentions: [String]
    public let replyToId: String?
    public let sideSessionId: String?
    public let status: String?
    public let toolCount: Int
    public let liveActivity: String?
    public let error: String?
    public let requestId: String?
    public let relayDepth: Int
    public let dispatchGroupId: String?
    public let triggerMessageId: String?
    public let remote: PhoneRoomRemoteTurn?
    public let delivery: PhoneRoomDeliverySummary?
    public let durationMs: Int?

    public var isUnsettled: Bool {
        if let status, ["running", "sending", "waiting-approval", "unknown"].contains(status) { return true }
        if let remote, remote.status.isUnsettled { return true }
        return false
    }
}

public struct PhoneRoomDetail: Equatable, Sendable {
    public let room: PhoneRoomSummary
    public let members: [PhoneRoomMember]
    public let messages: [PhoneRoomMessage]
    public let hasOlder: Bool
    public let delta: Bool
}

/** Timeline unit grouping parallel/multi-computer fan-outs into a compact orchestration card while keeping text replies readable. */
public enum PhoneRoomTimelineBlock: Equatable, Sendable, Identifiable {
    case message(PhoneRoomMessage)
    case dispatch(groupId: String, messages: [PhoneRoomMessage])

    public var id: String {
        switch self {
        case let .message(msg): "m:\(msg.id)"
        case let .dispatch(groupId, _): "d:\(groupId)"
        }
    }
}

/** Pure value-layer helpers for Agent Chat Rooms: parsing, incremental delta sync, pagination, and multi-host grouping. */
public enum PhoneAgentRooms {
    public static func supported(_ snapshot: NativeJSON) -> Bool {
        snapshot["catalog"]["features"]["agentRooms"].bool
    }

    public static func validRoomId(_ id: String) -> Bool {
        LinkBytes.matches(id, "rm_[A-Za-z0-9_-]{22}")
    }

    public static func validMessageId(_ id: String) -> Bool {
        LinkBytes.matches(id, "rmsg_[A-Za-z0-9_-]{16,32}")
    }

    public static func detailPath(roomId: String, limit: Int? = nil, before: String? = nil, after: String? = nil) -> String? {
        guard validRoomId(roomId) else { return nil }
        var params: [String] = []
        if let limit {
            let clamped = max(10, min(400, limit))
            params.append("limit=\(clamped)")
        }
        if let before {
            guard validMessageId(before) else { return nil }
            params.append("before=\(before)")
        }
        if let after {
            guard validMessageId(after) else { return nil }
            params.append("after=\(after)")
        }
        let base = "/link/api/agent-rooms/\(roomId)"
        return params.isEmpty ? base : base + "?" + params.joined(separator: "&")
    }

    public static func summaries(from snapshot: NativeJSON) -> [PhoneRoomSummary] {
        guard supported(snapshot) else { return [] }
        return snapshot["agentRooms"].array
            .compactMap(parseSummary)
            .filter { !$0.archived }
            .sorted { lhs, rhs in
                if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
                return lhs.id < rhs.id
            }
    }

    public static func parseSummary(_ json: NativeJSON) -> PhoneRoomSummary? {
        guard let id = json["id"].string, validRoomId(id),
              let title = json["title"].string, !title.isEmpty else { return nil }
        let memberIds = json["memberIds"].array.compactMap(\.string)
        let remoteHosts = json["remoteHosts"].array.compactMap(\.string)
        var speakers = json["activeSpeakers"].array.compactMap(parseSpeaker)
        if speakers.isEmpty, let single = parseSpeaker(json["activeSpeaker"]) {
            speakers = [single]
        }
        let attention = parseAttention(json["attention"])
        return PhoneRoomSummary(
            id: id,
            title: title,
            workspaceId: json["workspaceId"].string,
            worktree: json["worktree"].bool,
            memberIds: memberIds,
            remoteHosts: remoteHosts,
            autoRelay: json["autoRelay"].bool,
            relayLimit: Int(json["relayLimit"].integer ?? 6),
            consecutiveBotTurns: Int(json["consecutiveBotTurns"].integer ?? 0),
            pausedReason: json["pausedReason"].string,
            activeSpeakers: speakers,
            attention: attention,
            messageCount: Int(json["messageCount"].integer ?? 0),
            revision: Int(json["revision"].integer ?? 1),
            liveRevision: Int(json["liveRevision"].integer ?? 0),
            createdAt: json["createdAt"].string ?? "",
            updatedAt: json["updatedAt"].string ?? "",
            archived: json["archived"].bool
        )
    }

    public static func parseDetail(_ json: NativeJSON) -> PhoneRoomDetail? {
        guard let room = parseSummary(json["room"]) else { return nil }
        let members = json["members"].array.compactMap { row -> PhoneRoomMember? in
            guard let agentId = row["agentId"].string else { return nil }
            return PhoneRoomMember(
                agentId: agentId,
                addedAt: row["addedAt"].string ?? "",
                sessionId: row["sessionId"].string,
                harnessOverride: row["harnessOverride"].string,
                modeOverride: row["modeOverride"].string
            )
        }
        let messages = json["messages"].array.compactMap(parseMessage)
        return PhoneRoomDetail(
            room: room,
            members: members,
            messages: messages,
            hasOlder: json["hasOlder"].bool,
            delta: json["delta"].bool
        )
    }

    private static func parseSpeaker(_ json: NativeJSON) -> PhoneRoomActiveSpeaker? {
        guard let agentId = json["agentId"].string else { return nil }
        return PhoneRoomActiveSpeaker(
            agentId: agentId,
            sessionId: json["sessionId"].string ?? "",
            messageId: json["messageId"].string,
            startedAt: json["startedAt"].string ?? "",
            activity: json["activity"].string,
            toolCount: Int(json["toolCount"].integer ?? 0),
            remoteHostId: json["remoteHostId"].string,
            waitingApproval: json["waitingApproval"].bool
        )
    }

    private static func parseAttention(_ json: NativeJSON) -> PhoneRoomAttention? {
        guard let rawKind = json["kind"].string, let kind = PhoneRoomAttention.Kind(rawValue: rawKind) else { return nil }
        return PhoneRoomAttention(
            kind: kind,
            count: max(1, Int(json["count"].integer ?? 1)),
            sessionId: json["sessionId"].string,
            remoteHostId: json["remoteHostId"].string,
            messageId: json["messageId"].string
        )
    }

    private static func parseRemote(_ json: NativeJSON) -> PhoneRoomRemoteTurn? {
        guard let customAgentId = json["customAgentId"].string,
              let hostId = json["hostId"].string,
              let agentId = json["agentId"].string,
              let rawStatus = json["status"].string,
              let status = PhoneRoomRemoteStatus(rawValue: rawStatus) else { return nil }
        return PhoneRoomRemoteTurn(
            customAgentId: customAgentId,
            hostId: hostId,
            agentId: agentId,
            status: status,
            revision: Int(json["revision"].integer ?? 1),
            deviceId: json["deviceId"].string,
            mentionId: json["mentionId"].string,
            sessionId: json["sessionId"].string,
            messageId: json["messageId"].string
        )
    }

    private static func parseDelivery(_ json: NativeJSON) -> PhoneRoomDeliverySummary? {
        guard let files = json["files"].integer, files > 0 else { return nil }
        return PhoneRoomDeliverySummary(
            branch: json["branch"].string,
            files: Int(files),
            add: Int(json["add"].integer ?? 0),
            del: Int(json["del"].integer ?? 0),
            paths: Array(json["paths"].array.compactMap(\.string).prefix(8))
        )
    }

    public static func parseMessage(_ json: NativeJSON) -> PhoneRoomMessage? {
        guard let id = json["id"].string, validMessageId(id),
              let at = json["at"].string else { return nil }
        let authorJSON = json["author"]
        let author: PhoneRoomMessageAuthor
        switch authorJSON["kind"].string {
        case "person":
            author = .person(deviceId: authorJSON["deviceId"].string ?? "")
        case "agent":
            guard let agentId = authorJSON["agentId"].string else { return nil }
            author = .agent(
                agentId: agentId,
                agentName: authorJSON["agentName"].string,
                harnessId: authorJSON["harnessId"].string ?? "",
                sessionId: authorJSON["sessionId"].string ?? ""
            )
        case "system":
            author = .system
        default:
            return nil
        }
        return PhoneRoomMessage(
            id: id,
            at: at,
            author: author,
            letter: json["letter"].string,
            text: json["text"].string ?? "",
            mentions: json["mentions"].array.compactMap(\.string),
            replyToId: json["replyToId"].string,
            sideSessionId: json["sideSessionId"].string,
            status: json["status"].string,
            toolCount: Int(json["toolCount"].integer ?? 0),
            liveActivity: json["liveActivity"].string,
            error: json["error"].string,
            requestId: json["requestId"].string,
            relayDepth: Int(json["relayDepth"].integer ?? 0),
            dispatchGroupId: json["dispatchGroupId"].string,
            triggerMessageId: json["triggerMessageId"].string,
            remote: parseRemote(json["remote"]),
            delivery: parseDelivery(json["delivery"]),
            durationMs: json["durationMs"].integer.map(Int.init)
        )
    }

    /**
     * Anchors `?after=` strictly BEFORE the earliest unsettled local/remote message so out-of-order parallel completions
     * are never missed during incremental delta sync.
     */
    public static func lastSettledMessageId(_ messages: [PhoneRoomMessage]) -> String? {
        for index in messages.indices {
            if messages[index].isUnsettled {
                return index > 0 ? messages[index - 1].id : nil
            }
        }
        return messages.last?.id
    }

    /** O(k) incremental delta merge keeping identical settled `PhoneRoomMessage` values untouched for SwiftUI diffing. */
    public static func mergeDelta(previous: PhoneRoomDetail?, incoming: PhoneRoomDetail) -> PhoneRoomDetail {
        guard incoming.delta, let previous, previous.room.id == incoming.room.id else {
            return incoming
        }
        guard !incoming.messages.isEmpty else {
            return PhoneRoomDetail(
                room: incoming.room,
                members: incoming.members,
                messages: previous.messages,
                hasOlder: previous.hasOlder,
                delta: false
            )
        }
        var byId: [String: PhoneRoomMessage] = Dictionary(uniqueKeysWithValues: incoming.messages.map { ($0.id, $0) })
        var merged: [PhoneRoomMessage] = []
        merged.reserveCapacity(previous.messages.count + incoming.messages.count)
        for existing in previous.messages {
            if let updated = byId.removeValue(forKey: existing.id) {
                merged.append(updated == existing ? existing : updated)
            } else {
                merged.append(existing)
            }
        }
        // Preserve server order for newly appended messages.
        for msg in incoming.messages where byId[msg.id] != nil {
            merged.append(msg)
        }
        return PhoneRoomDetail(
            room: incoming.room,
            members: incoming.members,
            messages: merged,
            hasOlder: previous.hasOlder,
            delta: false
        )
    }

    /** Prepends an earlier page fetched via `?before=` without duplicating messages. */
    public static func prependOlder(current: PhoneRoomDetail, older: PhoneRoomDetail) -> PhoneRoomDetail {
        guard current.room.id == older.room.id else { return current }
        let existingIds = Set(current.messages.map(\.id))
        let prepended = older.messages.filter { !existingIds.contains($0.id) }
        return PhoneRoomDetail(
            room: older.room,
            members: older.members,
            messages: prepended + current.messages,
            hasOlder: older.hasOlder,
            delta: false
        )
    }

    /** Groups parallel multi-Agent or cross-computer turns sharing `dispatchGroupId` into an orchestration card. */
    public static func groupTimeline(_ messages: [PhoneRoomMessage]) -> [PhoneRoomTimelineBlock] {
        var byGroup: [String: [PhoneRoomMessage]] = [:]
        for msg in messages {
            if let groupId = msg.dispatchGroupId, case .agent = msg.author {
                byGroup[groupId, default: []].append(msg)
            }
        }
        var emittedGroups = Set<String>()
        var blocks: [PhoneRoomTimelineBlock] = []
        blocks.reserveCapacity(messages.count)
        for msg in messages {
            if let groupId = msg.dispatchGroupId, case .agent = msg.author, let group = byGroup[groupId],
               group.count >= 2 || group.contains(where: { $0.remote != nil }) {
                if emittedGroups.insert(groupId).inserted {
                    blocks.append(.dispatch(groupId: groupId, messages: group))
                }
                if msg.remote == nil && !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    blocks.append(.message(msg))
                }
                continue
            }
            blocks.append(.message(msg))
        }
        return blocks
    }

    public static func formatDuration(_ ms: Int?) -> String? {
        guard let ms, ms >= 1_000 else { return nil }
        let sec = Int((Double(ms) / 1_000.0).rounded())
        if sec < 60 { return "\(sec)s" }
        let mins = sec / 60
        let rem = sec % 60
        return rem > 0 ? "\(mins)m\(rem)s" : "\(mins)m"
    }

    /** Detects a trailing `@query` token at the end of the mobile composer draft for instant member suggestions. */
    public static func trailingMentionQuery(in text: String) -> (atIndex: String.Index, query: String)? {
        guard let atIdx = text.lastIndex(of: "@") else { return nil }
        if atIdx > text.startIndex {
            let prev = text[text.index(before: atIdx)]
            if prev.isLetter || prev.isNumber || prev == "." || prev == "_" || prev == "+" || prev == "-" { return nil }
        }
        let after = text[text.index(after: atIdx)...]
        if after.contains(where: \.isWhitespace) || after.count > 32 { return nil }
        return (atIdx, String(after))
    }
}
