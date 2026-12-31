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
    public let stuck: String?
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

    public var label: String {
        switch kind {
        case .approval: "待审批"
        case .question: "等你回答"
        case .limit: "已暂停"
        case .failed: "回应失败"
        }
    }
}

/** Bounded single-line preview of the latest visible message in a Chat Room (for the unified IM feed). */
public struct PhoneRoomLastMessage: Equatable, Sendable {
    public let id: String
    public let at: String
    public let authorKind: String
    public let authorAgentId: String?
    public let authorName: String?
    public let preview: String
}

public struct PhoneRoomDecision: Equatable, Sendable, Identifiable {
    public let id: String
    public let author: String?
    public let preview: String?
    public let earlier: [PhoneRoomDecision]
    public var choices: [PhoneRoomDecision] { [self] + earlier }

    init?(_ json: NativeJSON, primary: Bool = true) {
        guard let id = json["id"].string, PhoneAgentRooms.validMessageId(id) else { return nil }
        self.id = id
        author = json["authorAgentId"].string
        preview = json["preview"].string.map { String($0.prefix(100)) }
        var seen: Set<String> = [id]
        earlier = primary ? json["earlier"].array.prefix(7).compactMap { row -> PhoneRoomDecision? in
            guard let question = PhoneRoomDecision(row, primary: false), seen.insert(question.id).inserted else { return nil }
            return question
        } : []
    }
}

/** A frozen room audience. User text never changes who will respond to a reviewed post. */
public struct PhoneRoomRound: Sendable, Equatable {
    public enum Mode: String, CaseIterable, Sendable {
        case single, parallel, relay, clarify, decision
    }

    public let roomId: String
    public let project: String?
    public let audience: [String]
    public let mode: Mode
    public let responders: [String]
    public let replyTo: String?

    public init?(room: PhoneRoomSummary, mode: Mode, responders: [String], questionId: String? = nil) {
        guard !room.archived, !room.memberIds.isEmpty, room.memberIds.count <= 8,
              Set(room.memberIds).count == room.memberIds.count, room.memberIds.allSatisfy(PhoneAgents.validId),
              Set(responders).count == responders.count, Set(responders).isSubset(of: Set(room.memberIds)) else { return nil }
        switch mode {
        case .decision: guard responders.isEmpty, (room.decision != nil || questionId != nil) else { return nil }
        case .clarify: guard responders.count == 1, room.decision != nil else { return nil }
        case .single: guard responders.count == 1 else { return nil }
        case .parallel: guard responders.count >= 2 else { return nil }
        case .relay: guard responders.count >= 2, room.autoRelay, room.pausedReason == nil else { return nil }
        }
        roomId = room.id
        project = room.workspaceId
        audience = room.memberIds
        self.mode = mode
        self.responders = responders
        if mode == .decision || mode == .clarify {
            guard let question = questionId ?? room.decision?.id, PhoneAgentRooms.validMessageId(question) else { return nil }
            if mode == .clarify || room.decision != nil {
                guard room.decision?.choices.contains(where: { $0.id == question }) == true else { return nil }
            }
            replyTo = question
        } else {
            guard questionId == nil else { return nil }
            replyTo = nil
        }
    }

    /** A decision and a clarification cannot share a draft, even for the same question. */
    public func draftKey(_ roomKey: String) -> String {
        guard let replyTo else { return roomKey }
        return [roomKey, mode.rawValue, replyTo, project ?? "", audience.sorted().joined(separator: ","), responders.joined(separator: ",")].joined(separator: ":")
    }

    public func matches(_ room: PhoneRoomSummary) -> Bool {
        self == PhoneRoomRound(room: room, mode: mode, responders: responders, questionId: replyTo)
    }

    public var fields: NativeJSON {
        .object([
            "mode": .string(mode.rawValue), "audience": .array(audience.map(NativeJSON.string)),
            "workspaceId": project.map(NativeJSON.string) ?? .null, "responders": .array(responders.map(NativeJSON.string))
        ])
    }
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
    public let lastMessage: PhoneRoomLastMessage?
    public let decision: PhoneRoomDecision?
    public let pinnedAt: String?
    public let revision: Int
    public let liveRevision: Int
    public let createdAt: String
    public let updatedAt: String
    public let archived: Bool

    /** Stable composite sync key for zero-polling delta updates driven strictly by snapshot revision/liveRevision changes. */
    public var syncStamp: String {
        let speakersKey = activeSpeakers.map { "\($0.agentId):\($0.activity ?? ""):\($0.toolCount):\($0.waitingApproval):\($0.stuck ?? "")" }.joined(separator: ",")
        return "\(id)|\(revision)|\(liveRevision)|\(pinnedAt ?? "")|\(lastMessage?.id ?? "")|\(speakersKey)|\(attention?.kind.rawValue ?? ""):\(attention?.count ?? 0)"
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
    public let sessionRefs: [String]
    public let attachments: [PhoneAttachChip]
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

    /** Its turn is still going, so its text may still grow. An unconfirmed remote receipt alone does not count. */
    public var isReplying: Bool {
        status.map { ["running", "sending", "waiting-approval", "queued"].contains($0) } ?? false
    }

    public var isUnsettled: Bool {
        if isReplying { return true }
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

    public init(room: PhoneRoomSummary, members: [PhoneRoomMember], messages: [PhoneRoomMessage], hasOlder: Bool, delta: Bool) {
        self.room = room
        self.members = members
        self.messages = messages
        self.hasOlder = hasOlder
        self.delta = delta
    }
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

public enum PhoneRoomFoldAttention: String, Equatable, Sendable {
    case approval, question, failed, stuck

    public var label: String {
        switch self {
        case .approval: "需要你审批"
        case .question: "需要你回答"
        case .failed: "有步骤未完成"
        case .stuck: "可能卡住"
        }
    }
}

/** Single-line collapsible summary grouping intermediate Agent steps in a multi-turn round while keeping the final substantive reply prominent. */
public struct PhoneRoomProcessFold: Equatable, Sendable, Identifiable {
    public let roundId: String
    public let stepCount: Int
    public let participantIds: [String]
    public let changedFiles: Int
    public let autoExpand: Bool
    public let attention: PhoneRoomFoldAttention?
    public let beforeBlocks: [PhoneRoomTimelineBlock]
    public let featuredBlocks: [PhoneRoomTimelineBlock]
    public let afterBlocks: [PhoneRoomTimelineBlock]
    public var id: String { "f:\(roundId)" }
}

public enum PhoneRoomDisplayBlock: Equatable, Sendable, Identifiable {
    case item(PhoneRoomTimelineBlock)
    case fold(PhoneRoomProcessFold)

    public var id: String {
        switch self {
        case let .item(block): block.id
        case let .fold(fold): fold.id
        }
    }
}

/** Inline token within a room person message for tinted `@mention`, `#session` chips, and tappable web links. */
public enum PhoneRoomInlineSegment: Equatable, Sendable {
    case text(String)
    case mention(name: String, agentId: String)
    case user(label: String)
    case session(label: String, sessionId: String?)
    case link(label: String, url: URL)
}

/** Top-level block within a room person message so fenced code renders cleanly like Code sessions. */
public enum PhoneRoomMessageBlock: Equatable, Sendable {
    case prose([PhoneRoomInlineSegment])
    case code(language: String?, body: String)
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

    public static func isExecuting(_ room: NativeJSON) -> Bool {
        room["activeSpeaker"] != .null || !room["activeSpeakers"].array.isEmpty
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
            lastMessage: parseLastMessage(json["lastMessage"]),
            decision: PhoneRoomDecision(json["decision"]),
            pinnedAt: json["pinnedAt"].string,
            revision: Int(json["revision"].integer ?? 1),
            liveRevision: Int(json["liveRevision"].integer ?? 0),
            createdAt: json["createdAt"].string ?? "",
            updatedAt: json["updatedAt"].string ?? "",
            archived: json["archived"].bool
        )
    }

    private static func parseLastMessage(_ json: NativeJSON) -> PhoneRoomLastMessage? {
        guard let id = json["id"].string, !id.isEmpty,
              let at = json["at"].string, !at.isEmpty,
              let authorKind = json["authorKind"].string, !authorKind.isEmpty,
              let preview = json["preview"].string, !preview.isEmpty else { return nil }
        return PhoneRoomLastMessage(
            id: id,
            at: at,
            authorKind: authorKind,
            authorAgentId: json["authorAgentId"].string,
            authorName: json["authorName"].string,
            preview: preview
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
            waitingApproval: json["waitingApproval"].bool,
            stuck: json["stuck"].string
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
            sessionRefs: json["sessionRefs"].array.compactMap(\.string),
            attachments: PhoneAttachments.chips(json),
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

    /** True when `lhs` was read before `rhs`. The live count only orders two readings of the same revision. */
    public static func isOlder(_ lhs: PhoneRoomSummary, than rhs: PhoneRoomSummary) -> Bool {
        lhs.revision != rhs.revision ? lhs.revision < rhs.revision : lhs.liveRevision < rhs.liveRevision
    }

    /**
     * The room to keep once a Host response arrives, whichever request it answers: a late one never replaces a newer
     * reading, a delta joins what is held, and a full page keeps the earlier messages already loaded.
     */
    public static func merge(current: PhoneRoomDetail?, incoming: PhoneRoomDetail) -> PhoneRoomDetail {
        guard let current, current.room.id == incoming.room.id else { return incoming }
        if isOlder(incoming.room, than: current.room) { return current }
        if incoming.delta { return mergeDelta(previous: current, incoming: incoming) }
        guard let first = incoming.messages.first?.id,
              let overlap = current.messages.firstIndex(where: { $0.id == first }), overlap > 0 else { return incoming }
        return PhoneRoomDetail(
            room: incoming.room,
            members: incoming.members,
            messages: Array(current.messages[..<overlap]) + incoming.messages,
            hasOlder: current.hasOlder,
            delta: false
        )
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
        var byId: [String: PhoneRoomMessage] = Dictionary(
            incoming.messages.map { ($0.id, $0) },
            uniquingKeysWith: { _, latest in latest }
        )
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

    /** Prepends an earlier page fetched via `?before=` without duplicating messages. The page may be late: only its messages are taken. */
    public static func prependOlder(current: PhoneRoomDetail, older: PhoneRoomDetail) -> PhoneRoomDetail {
        guard current.room.id == older.room.id else { return current }
        let existingIds = Set(current.messages.map(\.id))
        let prepended = older.messages.filter { !existingIds.contains($0.id) }
        return PhoneRoomDetail(
            room: current.room,
            members: current.members,
            messages: prepended + current.messages,
            hasOlder: older.hasOlder,
            delta: false
        )
    }

    public static let silentReplyDisplay = "（没有要补充的）"

    public static func isSubstantiveReply(_ msg: PhoneRoomMessage) -> Bool {
        guard case .agent = msg.author, msg.status != "cancelled" else { return false }
        let trimmed = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed != silentReplyDisplay { return true }
        if let files = msg.delivery?.files, files > 0 { return true }
        return false
    }

    /** True when a `person-spoke` system hold line (`author == .system` with `triggerMessageId`) is still actionable. */
    public static func isResumableSystemHold(_ messages: [PhoneRoomMessage], at index: Int) -> Bool {
        guard messages.indices.contains(index) else { return false }
        let msg = messages[index]
        guard case .system = msg.author, let triggerId = msg.triggerMessageId, !triggerId.isEmpty else { return false }
        for later in messages[(index + 1)...] {
            if case .person = later.author { return false }
            if case .agent = later.author, later.triggerMessageId == triggerId, later.status != "cancelled" {
                return false
            }
        }
        return true
    }

    /** Collapses intermediate Agent turns in multi-step rounds while keeping the final substantive reply prominent and auto-expanding on attention. */
    public static func foldTimelineRounds(
        blocks: [PhoneRoomTimelineBlock],
        approvalSessionIds: Set<String> = [],
        questionSessionIds: Set<String> = [],
        stuckAgentIds: Set<String> = [],
        anchoredMessageId: String? = nil
    ) -> [PhoneRoomDisplayBlock] {
        guard blocks.count >= 2 else { return blocks.map(PhoneRoomDisplayBlock.item) }
        var out: [PhoneRoomDisplayBlock] = []
        out.reserveCapacity(blocks.count)

        func flushRound(roundId: String, promptId: String?, roundBlocks: [PhoneRoomTimelineBlock]) {
            guard !roundBlocks.isEmpty else { return }
            var seenIds = Set<String>()
            var agentMsgs: [PhoneRoomMessage] = []
            for block in roundBlocks {
                switch block {
                case let .dispatch(_, list):
                    for m in list where m.status != "cancelled" {
                        if case .agent = m.author, seenIds.insert(m.id).inserted { agentMsgs.append(m) }
                    }
                case let .message(m):
                    if case .agent = m.author, m.status != "cancelled", seenIds.insert(m.id).inserted { agentMsgs.append(m) }
                }
            }
            guard agentMsgs.count >= 2 else {
                out.append(contentsOf: roundBlocks.map(PhoneRoomDisplayBlock.item))
                return
            }

            let hasFollowUp = agentMsgs.contains { m in
                m.relayDepth > 0 || (promptId != nil && m.triggerMessageId != nil && m.triggerMessageId != promptId)
            }
            let unsettled = agentMsgs.filter(\.isUnsettled)
            if !unsettled.isEmpty && !hasFollowUp {
                out.append(contentsOf: roundBlocks.map(PhoneRoomDisplayBlock.item))
                return
            }

            var featuredIds = Set<String>()
            if let lastUnsettled = unsettled.last {
                if let gid = lastUnsettled.dispatchGroupId {
                    for m in unsettled where m.dispatchGroupId == gid { featuredIds.insert(m.id) }
                } else {
                    featuredIds.insert(lastUnsettled.id)
                }
            } else if let featured = agentMsgs.last(where: isSubstantiveReply) ?? agentMsgs.last {
                featuredIds.insert(featured.id)
            }

            let foldedAgentMsgs = agentMsgs.filter { !featuredIds.contains($0.id) }
            guard !foldedAgentMsgs.isEmpty else {
                out.append(contentsOf: roundBlocks.map(PhoneRoomDisplayBlock.item))
                return
            }

            var attention: PhoneRoomFoldAttention?
            for m in agentMsgs {
                let sid = m.sideSessionId ?? ""
                let needsApproval = m.status == "waiting-approval"
                    || m.remote?.status == .waitingApproval
                    || (!sid.isEmpty && approvalSessionIds.contains(sid))
                if needsApproval {
                    attention = .approval
                    break
                }
                if !sid.isEmpty && questionSessionIds.contains(sid) {
                    attention = .question
                    break
                }
                let hasFailed = m.status == "failed"
                    || m.status == "unknown"
                    || m.remote?.status == .failed
                    || m.remote?.status == .interrupted
                    || m.remote?.status == .offline
                    || m.remote?.status == .unknown
                if hasFailed && attention == nil {
                    attention = .failed
                } else if case let .agent(aid, _, _, _) = m.author, stuckAgentIds.contains(aid), attention == nil {
                    attention = .stuck
                }
            }
            let anchorInFold = anchoredMessageId.map { aid in foldedAgentMsgs.contains { $0.id == aid } } ?? false
            let autoExpand = attention != nil || anchorInFold

            func isFoldable(_ block: PhoneRoomTimelineBlock) -> Bool {
                switch block {
                case let .dispatch(_, list):
                    return !list.contains { featuredIds.contains($0.id) && $0.isUnsettled }
                case let .message(m):
                    if case .agent = m.author { return !featuredIds.contains(m.id) }
                    return false
                }
            }

            var firstFeaturedIdx: Int?
            var lastFeaturedIdx: Int?
            for (idx, b) in roundBlocks.enumerated() where !isFoldable(b) {
                let isFeaturedAgent: Bool = {
                    switch b {
                    case let .message(m):
                        if case .agent = m.author { return featuredIds.contains(m.id) }
                        return false
                    case let .dispatch(_, list):
                        return list.contains { featuredIds.contains($0.id) }
                    }
                }()
                if isFeaturedAgent {
                    if firstFeaturedIdx == nil { firstFeaturedIdx = idx }
                    lastFeaturedIdx = idx
                }
            }
            guard firstFeaturedIdx != nil, let lastIdx = lastFeaturedIdx else {
                out.append(contentsOf: roundBlocks.map(PhoneRoomDisplayBlock.item))
                return
            }

            var beforeBlocks: [PhoneRoomTimelineBlock] = []
            var featuredBlocks: [PhoneRoomTimelineBlock] = []
            var afterBlocks: [PhoneRoomTimelineBlock] = []
            for (idx, b) in roundBlocks.enumerated() {
                if isFoldable(b) {
                    if idx > lastIdx { afterBlocks.append(b) }
                    else { beforeBlocks.append(b) }
                } else {
                    featuredBlocks.append(b)
                }
            }
            guard !beforeBlocks.isEmpty || !afterBlocks.isEmpty else {
                out.append(contentsOf: roundBlocks.map(PhoneRoomDisplayBlock.item))
                return
            }

            var participantIds: [String] = []
            var changedFiles = 0
            for m in foldedAgentMsgs {
                if case let .agent(aid, _, _, _) = m.author, !participantIds.contains(aid) {
                    participantIds.append(aid)
                }
                changedFiles += m.delivery?.files ?? 0
            }

            out.append(.fold(PhoneRoomProcessFold(
                roundId: roundId,
                stepCount: foldedAgentMsgs.count,
                participantIds: participantIds,
                changedFiles: changedFiles,
                autoExpand: autoExpand,
                attention: attention,
                beforeBlocks: beforeBlocks,
                featuredBlocks: featuredBlocks,
                afterBlocks: afterBlocks
            )))
        }

        var currentRoundId = "head"
        var currentPromptId: String?
        var currentRound: [PhoneRoomTimelineBlock] = []

        for block in blocks {
            if case let .message(m) = block, case .person = m.author {
                flushRound(roundId: currentRoundId, promptId: currentPromptId, roundBlocks: currentRound)
                currentRound.removeAll(keepingCapacity: true)
                currentRoundId = m.id
                currentPromptId = m.id
                out.append(.item(block))
                continue
            }
            currentRound.append(block)
        }
        flushRound(roundId: currentRoundId, promptId: currentPromptId, roundBlocks: currentRound)
        return out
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

    /**
     * Classifies a Chatroom Agent reply as a compact IM soft bubble (`false`) or a full-width rich surface (`true`).
     * Strictly monotonic as text streams, but it does turn once: a room holds full width while `isReplying`.
     */
    public static func isRichSurface(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return false }
        if trimmed.count >= 180 { return true }
        if trimmed.contains("```") { return true }
        if trimmed.range(of: #"(?:^|\n)#{1,4}\s"#, options: .regularExpression) != nil { return true }
        if trimmed.range(of: #"(?:^|\n)\|[^\n]*\|\s*\n\|[\s:|-]+\|"#, options: .regularExpression) != nil { return true }
        if trimmed.contains("\n\n") && trimmed.count >= 110 { return true }
        var nonEmptyLines = 0
        for line in trimmed.split(separator: "\n", omittingEmptySubsequences: false) {
            if !line.trimmingCharacters(in: .whitespaces).isEmpty {
                nonEmptyLines += 1
                if nonEmptyLines >= 4 { return true }
            }
        }
        return false
    }

    /** Where a message sent at `date` is drawn under `last`, by the rules that place it once the Host lists it. */
    public static func outgoingPlacement(after last: PhoneRoomTimelineBlock?, at date: Date, isReply: Bool) -> (grouped: Bool, divider: String?) {
        guard case let .message(previous)? = last, previous.author != .system,
              let previousDate = PhoneTime.parse(.string(previous.at)) else { return (false, nil) }
        if shouldShowTimeDivider(previousDate: previousDate, currentDate: date) {
            return (false, formatTimeDivider(date: date, now: date))
        }
        guard !isReply, case .person = previous.author else { return (false, nil) }
        let delta = date.timeIntervalSince(previousDate)
        return (delta >= 0 && delta < 300, nil)
    }

    /** True when `current` immediately continues `previous` from the same speaker within 5 min without a quote break. */
    public static func isGroupedContinuation(previous: PhoneRoomMessage?, current: PhoneRoomMessage) -> Bool {
        guard let previous else { return false }
        if current.replyToId != nil { return false }
        if previous.status == "failed" || (previous.delivery?.files ?? 0) > 0 { return false }
        switch (previous.author, current.author) {
        case (.person, .person):
            break
        case let (.agent(prevId, _, prevHarness, _), .agent(curId, _, curHarness, _)):
            if prevId != curId || prevHarness != curHarness { return false }
            if previous.remote?.hostId != current.remote?.hostId { return false }
        default:
            return false
        }
        guard let prevDate = PhoneTime.parse(.string(previous.at)), let curDate = PhoneTime.parse(.string(current.at)) else { return false }
        let delta = curDate.timeIntervalSince(prevDate)
        return delta >= 0 && delta < 300 && Calendar.current.isDate(prevDate, inSameDayAs: curDate)
    }

    /** True when a quiet IM time separator should appear between `previousAt` and `currentAt` (>= 15 min or new day). */
    public static func shouldShowTimeDivider(previousAt: String?, currentAt: String) -> Bool {
        guard let previousAt, let prevDate = PhoneTime.parse(.string(previousAt)), let curDate = PhoneTime.parse(.string(currentAt)) else {
            return false
        }
        return shouldShowTimeDivider(previousDate: prevDate, currentDate: curDate)
    }

    /** Date overload for 1:1 Personal Agent turns without re-parsing ISO strings. */
    public static func shouldShowTimeDivider(previousDate: Date?, currentDate: Date) -> Bool {
        guard let previousDate else { return false }
        if !Calendar.current.isDate(previousDate, inSameDayAs: currentDate) { return true }
        return currentDate.timeIntervalSince(previousDate) >= 900
    }

    /** Formats an IM-style quiet time divider (`HH:mm`, `昨天 HH:mm`, or `M月d日 HH:mm`) with zero DateFormatter churn. */
    public static func formatTimeDivider(_ iso: String, now: Date = Date()) -> String? {
        guard let date = PhoneTime.parse(.string(iso)) else { return nil }
        return formatTimeDivider(date: date, now: now)
    }

    /** Date overload formatting an IM-style quiet time divider without DateFormatter allocation. */
    public static func formatTimeDivider(date: Date, now: Date = Date()) -> String {
        let cal = Calendar.current
        let parts = cal.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let clock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        if cal.isDate(date, inSameDayAs: now) { return clock }
        if let yesterday = cal.date(byAdding: .day, value: -1, to: now), cal.isDate(date, inSameDayAs: yesterday) {
            return "昨天 \(clock)"
        }
        let nowYear = cal.component(.year, from: now)
        if parts.year == nowYear {
            return "\(parts.month ?? 1)月\(parts.day ?? 1)日 \(clock)"
        }
        return "\(parts.year ?? nowYear)年\(parts.month ?? 1)月\(parts.day ?? 1)日 \(clock)"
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
        guard let hit = mentionQuery(in: text, selection: NSRange(location: text.utf16.count, length: 0)),
              let swiftRange = Range(hit.range, in: text) else { return nil }
        return (swiftRange.lowerBound, hit.query)
    }

    /** Caret-aware `@query` (supports ASCII `@` & full-width `＠`, mid-sentence carets, and CJK neighbors like `请@`). */
    public static func mentionQuery(in text: String, selection: NSRange) -> (range: NSRange, query: String)? {
        let ns = text as NSString
        let end = selection.location
        guard selection.length == 0, end > 0, end <= ns.length,
              let prefixRange = Range(NSRange(location: 0, length: end), in: text) else { return nil }
        let prefix = text[prefixRange]
        guard let atIdx = prefix.lastIndex(where: { $0 == "@" || $0 == "＠" }) else { return nil }
        if atIdx > prefix.startIndex {
            let prev = prefix[prefix.index(before: atIdx)]
            if prev.isASCII && (prev.isLetter || prev.isNumber || prev == "." || prev == "_" || prev == "+" || prev == "-") { return nil }
        }
        let after = prefix[prefix.index(after: atIdx)...]
        if after.hasPrefix("#") || after.hasPrefix("＃") || after.count > 32 { return nil }
        // Ignore U+2006 (iOS Chinese Pinyin syllable separator) while blocking real whitespace.
        if after.contains(where: { $0.isWhitespace && $0 != "\u{2006}" }) { return nil }
        let cleaned = after.replacingOccurrences(of: "\u{2006}", with: "")
        return (NSRange(atIdx..<prefix.endIndex, in: text), cleaned)
    }

    /** Detects a trailing `#query` or `@#query` token at the end of the mobile composer draft for Code session linking. */
    public static func trailingSessionQuery(in text: String) -> (startIndex: String.Index, query: String)? {
        guard let hit = sessionQuery(in: text, selection: NSRange(location: text.utf16.count, length: 0)),
              let swiftRange = Range(hit.range, in: text) else { return nil }
        return (swiftRange.lowerBound, hit.query)
    }

    /** Caret-aware `#query` or `@#query` (supports ASCII `#` & full-width `＃`, mid-sentence carets, and CJK neighbors). */
    public static func sessionQuery(in text: String, selection: NSRange) -> (range: NSRange, query: String)? {
        let ns = text as NSString
        let end = selection.location
        guard selection.length == 0, end > 0, end <= ns.length,
              let prefixRange = Range(NSRange(location: 0, length: end), in: text) else { return nil }
        let prefix = text[prefixRange]
        guard let hashIdx = prefix.lastIndex(where: { $0 == "#" || $0 == "＃" }) else { return nil }
        let after = prefix[prefix.index(after: hashIdx)...]
        if after.count > 40 || after.contains(where: { $0.isWhitespace && $0 != "\u{2006}" }) { return nil }
        let cleaned = after.replacingOccurrences(of: "\u{2006}", with: "")
        if hashIdx > prefix.startIndex {
            let prevIdx = prefix.index(before: hashIdx)
            let prev = prefix[prevIdx]
            if prev == "@" || prev == "＠" {
                if prevIdx > prefix.startIndex {
                    let beforeAt = prefix[prefix.index(before: prevIdx)]
                    if beforeAt.isASCII && (beforeAt.isLetter || beforeAt.isNumber || beforeAt == "." || beforeAt == "_" || beforeAt == "-") {
                        return nil
                    }
                }
                return (NSRange(prevIdx..<prefix.endIndex, in: text), cleaned)
            }
            if prev.isASCII && (prev.isLetter || prev.isNumber || prev == "." || prev == "_" || prev == "/" || prev == "-") {
                return nil
            }
        }
        return (NSRange(hashIdx..<prefix.endIndex, in: text), cleaned)
    }

    /** Translates raw room/session status strings to clean Chinese labels so English status codes never leak into UI. */
    public static func statusWords(_ raw: String?) -> String {
        switch raw {
        case "running": "运行中"
        case "sending": "发送中"
        case "waiting-approval": "等你审批"
        case "completed": "已完成"
        case "failed": "执行失败"
        case "cancelled": "已取消"
        case "interrupted": "已中断"
        case "unknown": "状态未知"
        case "idle": "空闲"
        default: raw.map { $0.isEmpty ? "空闲" : $0 } ?? "空闲"
        }
    }

    /** Strips raw Markdown syntax (`**`, `` ` ``, headings, links) for clean single/two-line reply quote previews. */
    public static func plainQuotePreview(_ raw: String) -> String {
        var text = raw.replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\([^\)]+\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: "```", with: "")
        text = text.replacingOccurrences(of: "**", with: "")
        text = text.replacingOccurrences(of: "__", with: "")
        text = text.replacingOccurrences(of: "`", with: "")
        text = text.replacingOccurrences(of: "~~", with: "")
        text = text.replacingOccurrences(of: #"^\s*(?:#{1,6}|>)\s+"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\s{2,}"#, with: " ", options: .regularExpression)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /** Filters and ranks eligible Code sessions for `#` autocomplete (attention -> running -> room project -> recent). */
    public static func eligibleCodeSessions(from tasks: [NativeJSON], query: String, preferWorkspaceId: String?) -> [NativeJSON] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        func priority(_ task: NativeJSON) -> Int {
            let sameProject = (preferWorkspaceId != nil && task["workspaceId"].string == preferWorkspaceId) ? 0 : 1
            let status = task["status"].string ?? ""
            if status == "waiting-approval" || (task["pendingQuestions"].integer ?? 0) > 0 { return sameProject * 10 + 0 }
            if status == "running" { return sameProject * 10 + 1 }
            if status == "failed" { return sameProject * 10 + 2 }
            return sameProject * 10 + 3
        }
        return tasks
            .filter { task in
                guard let id = task["id"].string, !id.isEmpty else { return false }
                if task["archived"].bool || task["reviewOf"] != .null || task["roomOf"] != .null
                    || task["personal"] != .null || task["agent"] != .null || task["agentPrivate"].bool
                    || task["generalChat"].bool || task["automationId"].string != nil || task["pluginCreation"] != .null {
                    return false
                }
                if needle.isEmpty { return true }
                let title = (task["title"].string ?? "").lowercased()
                let branch = (task["worktree"]["branch"].string ?? "").lowercased()
                return title.contains(needle) || branch.contains(needle) || id.lowercased().contains(needle)
            }
            .sorted { lhs, rhs in
                let lp = priority(lhs), rp = priority(rhs)
                if lp != rp { return lp < rp }
                return (lhs["updatedAt"].string ?? "") > (rhs["updatedAt"].string ?? "")
            }
            .prefix(8)
            .map { $0 }
    }

    /** Extracts valid Code session IDs referenced via explicit `sessionRefs`, `@#<id>`, or `[code-session:<id>]`. */
    public static func extractReferencedSessionIds(in text: String, explicit: [String], validIds: Set<String>) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        func push(_ id: String) {
            guard validIds.contains(id), seen.insert(id).inserted else { return }
            out.append(id)
        }
        for id in explicit { push(id) }
        guard text.contains("[code-session:") || text.contains("@#") else { return out }
        let markers = ["[code-session:", "@#"]
        for marker in markers {
            var searchStart = text.startIndex
            while let range = text.range(of: marker, range: searchStart..<text.endIndex) {
                var end = range.upperBound
                while end < text.endIndex {
                    let ch = text[end]
                    if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-") {
                        end = text.index(after: end)
                    } else {
                        break
                    }
                }
                let candidate = String(text[range.upperBound..<end])
                if candidate.count >= 8 { push(candidate) }
                searchStart = end
            }
        }
        return out
    }

    /**
     * Replaces raw `[code-session:<id>]` / `@#<id>` tokens in Agent markdown replies (outside fenced code blocks)
     * with clean inline `` `# <Title>` `` badges whenever `<id>` resolves to a known session title.
     */
    public static func formatAgentSessionRefs(_ text: String, titlesById: [String: String]) -> String {
        guard !titlesById.isEmpty, text.contains("[code-session:") || text.contains("@#") else { return text }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        var out: [String] = []
        out.reserveCapacity(lines.count)
        var inFence = false

        func rewriteProse(_ line: Substring) -> String {
            guard line.contains("[code-session:") || line.contains("@#") else { return String(line) }
            var result = ""
            result.reserveCapacity(line.count)
            var cursor = line.startIndex
            while cursor < line.endIndex {
                let tail = line[cursor...]
                if tail.hasPrefix("[code-session:") {
                    let idStart = line.index(cursor, offsetBy: 14)
                    var end = idStart
                    while end < line.endIndex {
                        let ch = line[end]
                        if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-") {
                            end = line.index(after: end)
                        } else {
                            break
                        }
                    }
                    if end < line.endIndex, line[end] == "]" {
                        let id = String(line[idStart..<end])
                        if let title = titlesById[id] {
                            let clean = title.replacingOccurrences(of: "`", with: "'")
                            result.append("`# \(clean)`")
                            cursor = line.index(after: end)
                            continue
                        }
                    }
                } else if tail.hasPrefix("@#") {
                    let idStart = line.index(cursor, offsetBy: 2)
                    var end = idStart
                    while end < line.endIndex {
                        let ch = line[end]
                        if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-") {
                            end = line.index(after: end)
                        } else {
                            break
                        }
                    }
                    let id = String(line[idStart..<end])
                    if id.count >= 8, let title = titlesById[id] {
                        let clean = title.replacingOccurrences(of: "`", with: "'")
                        result.append("`# \(clean)`")
                        cursor = end
                        continue
                    }
                }
                result.append(line[cursor])
                cursor = line.index(after: cursor)
            }
            return result
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                inFence.toggle()
                out.append(String(line))
            } else if inFence {
                out.append(String(line))
            } else {
                out.append(rewriteProse(line))
            }
        }
        return out.joined(separator: "\n")
    }

    /** Splits a person message into prose (with tinted `@mention`, `#session` & URL tokens) and fenced code blocks. */
    public static func parsePersonBlocks(
        _ text: String,
        agents: [(id: String, name: String)],
        sessionTitles: [String: String] = [:],
        preSortedAgents: Bool = false
    ) -> [PhoneRoomMessageBlock] {
        let sortedAgents = preSortedAgents
            ? agents
            : agents.filter { !$0.name.isEmpty }.sorted { $0.name.count > $1.name.count }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [PhoneRoomMessageBlock] = []
        var proseLines: [String] = []
        var inCode = false
        var codeLang: String?
        var codeLines: [String] = []

        func flushProse() {
            guard !proseLines.isEmpty else { return }
            let joined = proseLines.joined(separator: "\n")
            proseLines.removeAll(keepingCapacity: true)
            if !joined.isEmpty {
                blocks.append(.prose(tokenizePersonInline(joined, agents: sortedAgents, sessionTitles: sessionTitles, preSortedAgents: true)))
            }
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if !inCode, trimmed.hasPrefix("```") {
                flushProse()
                let rest = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                codeLang = rest.isEmpty ? nil : rest
                codeLines.removeAll(keepingCapacity: true)
                inCode = true
            } else if inCode, trimmed == "```" {
                blocks.append(.code(language: codeLang, body: codeLines.joined(separator: "\n")))
                codeLang = nil
                codeLines.removeAll(keepingCapacity: true)
                inCode = false
            } else if inCode {
                codeLines.append(line)
            } else {
                proseLines.append(line)
            }
        }

        if inCode {
            // Unclosed fence falls back to plain prose so nothing is ever lost.
            proseLines.append("```" + (codeLang ?? ""))
            proseLines.append(contentsOf: codeLines)
        }
        flushProse()
        return blocks
    }

    /** Linear-time O(N) inline tokenizer matching `@AgentName`, `@#session`, `[code-session:<id>]`, and `http(s)://` URLs. */
    public static func tokenizePersonInline(
        _ text: String,
        agents: [(id: String, name: String)],
        sessionTitles: [String: String] = [:],
        preSortedAgents: Bool = false
    ) -> [PhoneRoomInlineSegment] {
        guard !text.isEmpty else { return [] }
        let sortedAgents = preSortedAgents
            ? agents
            : agents.filter { !$0.name.isEmpty }.sorted { $0.name.count > $1.name.count }

        let trailingPunct: Set<Character> = [".", ",", "!", "?", ";", ":", ")", "]", "}"]
        let stopURLChars: Set<Character> = ["<", ">", "\"", "'", "`"]
        let stopSessionChars: Set<Character> = [",", "，", "。", "！", "？", "!", "?", "；", ";"]

        func isEmailOrWordChar(_ ch: Character) -> Bool {
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "." || ch == "_" || ch == "+" || ch == "-")
        }

        func isMentionBoundaryBefore(_ idx: String.Index) -> Bool {
            guard idx > text.startIndex else { return true }
            let prev = text[text.index(before: idx)]
            return !isEmailOrWordChar(prev)
        }

        func isMentionBoundaryAfter(_ idx: String.Index, nameEndsASCII: Bool) -> Bool {
            guard idx < text.endIndex else { return true }
            guard nameEndsASCII else { return true }
            let next = text[idx]
            return !(next.isASCII && (next.isLetter || next.isNumber || next == "_" || next == "-"))
        }

        func isURLBoundaryBefore(_ idx: String.Index) -> Bool {
            guard idx > text.startIndex else { return true }
            let prev = text[text.index(before: idx)]
            return !(prev.isASCII && (prev.isLetter || prev.isNumber || prev == "_" || prev == "/"))
        }

        var segments: [PhoneRoomInlineSegment] = []
        var plainStart = text.startIndex
        var cursor = text.startIndex

        func flushPlain(upTo end: String.Index) {
            guard plainStart < end else { return }
            let chunk = String(text[plainStart..<end])
            if case let .text(prev) = segments.last {
                segments[segments.count - 1] = .text(prev + chunk)
            } else {
                segments.append(.text(chunk))
            }
        }

        while cursor < text.endIndex {
            let ch = text[cursor]

            if ch == "[", !sessionTitles.isEmpty, text[cursor...].hasPrefix("[code-session:") {
                if let idStart = text.index(cursor, offsetBy: 14, limitedBy: text.endIndex) {
                    var end = idStart
                    while end < text.endIndex {
                        let c = text[end]
                        if c.isASCII && (c.isLetter || c.isNumber || c == "_" || c == "-") {
                            end = text.index(after: end)
                        } else {
                            break
                        }
                    }
                    if end < text.endIndex, text[end] == "]" {
                        let sid = String(text[idStart..<end])
                        if let title = sessionTitles[sid] {
                            flushPlain(upTo: cursor)
                            segments.append(.session(label: title, sessionId: sid))
                            cursor = text.index(after: end)
                            plainStart = cursor
                            continue
                        }
                    }
                }
            }

            if ch == "@", isMentionBoundaryBefore(cursor) {
                let afterAt = text.index(after: cursor)
                if afterAt < text.endIndex, text[afterAt] == "#" {
                    let tokenStart = text.index(after: afterAt)
                    var end = tokenStart
                    while end < text.endIndex, !text[end].isWhitespace, !stopSessionChars.contains(text[end]) {
                        end = text.index(after: end)
                    }
                    if end > tokenStart {
                        let token = String(text[tokenStart..<end])
                        let resolved = sessionTitles[token]
                        flushPlain(upTo: cursor)
                        segments.append(.session(label: resolved ?? token, sessionId: resolved != nil ? token : nil))
                        cursor = end
                        plainStart = cursor
                        continue
                    }
                }
                if !sortedAgents.isEmpty {
                    var matched: (id: String, name: String, end: String.Index)?
                    for agent in sortedAgents {
                        let endsASCII = agent.name.last?.isASCII == true
                        if let end = text.index(afterAt, offsetBy: agent.name.count, limitedBy: text.endIndex),
                           text[afterAt..<end].localizedCaseInsensitiveCompare(agent.name) == .orderedSame,
                           isMentionBoundaryAfter(end, nameEndsASCII: endsASCII) {
                            matched = (agent.id, agent.name, end)
                            break
                        }
                    }
                    if let m = matched {
                        flushPlain(upTo: cursor)
                        segments.append(.mention(name: m.name, agentId: m.id))
                        cursor = m.end
                        plainStart = cursor
                        continue
                    }
                }
                if text[afterAt...].hasPrefix("用户"), let end = text.index(afterAt, offsetBy: 2, limitedBy: text.endIndex) {
                    flushPlain(upTo: cursor)
                    segments.append(.user(label: "用户"))
                    cursor = end
                    plainStart = cursor
                    continue
                }
                if let end = text.index(afterAt, offsetBy: 4, limitedBy: text.endIndex),
                   text[afterAt..<end].localizedCaseInsensitiveCompare("user") == .orderedSame {
                    let continuesWord: Bool = {
                        guard end < text.endIndex else { return false }
                        let after = text[end]
                        if after.isASCII && (after.isLetter || after.isNumber || after == "_" || after == "-") { return true }
                        if after == "." {
                            let nextIdx = text.index(after: end)
                            if nextIdx < text.endIndex {
                                let nextCh = text[nextIdx]
                                return nextCh.isASCII && (nextCh.isLetter || nextCh.isNumber)
                            }
                        }
                        return false
                    }()
                    if !continuesWord {
                        flushPlain(upTo: cursor)
                        segments.append(.user(label: String(text[afterAt..<end])))
                        cursor = end
                        plainStart = cursor
                        continue
                    }
                }
            }

            if (ch == "h" || ch == "H"), isURLBoundaryBefore(cursor) {
                let tail = text[cursor...]
                if tail.prefix(8).lowercased() == "https://" || tail.prefix(7).lowercased() == "http://" {
                    var end = cursor
                    while end < text.endIndex, text[end].isASCII, !text[end].isWhitespace, !stopURLChars.contains(text[end]) {
                        end = text.index(after: end)
                    }
                    var trimmedEnd = end
                    while trimmedEnd > cursor {
                        let prev = text.index(before: trimmedEnd)
                        if trailingPunct.contains(text[prev]) {
                            trimmedEnd = prev
                        } else {
                            break
                        }
                    }
                    let raw = String(text[cursor..<trimmedEnd])
                    if let url = URL(string: raw), let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https"), url.host != nil {
                        flushPlain(upTo: cursor)
                        segments.append(.link(label: raw, url: url))
                        cursor = trimmedEnd
                        plainStart = cursor
                        continue
                    }
                }
            }

            cursor = text.index(after: cursor)
        }

        flushPlain(upTo: text.endIndex)
        return segments
    }
}
