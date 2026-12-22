import Foundation

/** Remembers which draft the person sent. A changed draft or a later opening never gets cleared by a late answer. */
public struct PhoneTeamRoundReceipt: Codable, Equatable, Sendable {
    public let session: String
    public let team: String
    public let opening: UUID
    let draftDigest: Data

    public init(session: String, team: String, opening: UUID, draft: String) throws {
        guard LinkBytes.matches(team, "tem_[A-Za-z0-9_-]{22}"), LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}") else {
            throw NativeFailure.invalidRecord
        }
        self.session = session; self.team = team; self.opening = opening
        draftDigest = LinkBytes.hash(Data(draft.utf8))
    }
    public func write(itemIds: [String], prompt: String) throws -> NativePendingWrite {
        guard (1...8).contains(itemIds.count), Set(itemIds).count == itemIds.count, itemIds.allSatisfy(PhoneWorkItems.validItem),
              !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, prompt.utf16.count <= 4_000 else { throw NativeFailure.invalidRecord }
        let sends = itemIds.map { NativeJSON.object(["itemId": .string($0), "prompt": .string(prompt)]) }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/" + team + "/rounds", fields: ["sends": .array(sends)], teamRound: self)
    }
    func confirmed(by answer: NativeJSON) -> Bool {
        answer["team"]["id"].string == team && answer["team"]["leadSessionId"].string == session && (answer["team"]["round"].integer ?? 0) >= 2
    }
    @MainActor public func clearSentDraft(in drafts: PhoneConversationDrafts) {
        guard drafts.opening == opening else { return }
        let current = drafts.text(for: session, visible: true)
        if LinkBytes.hash(Data(current.utf8)) == draftDigest { _ = drafts.take(for: session, matching: current) }
    }
}

/**
 * Idempotent team card operations on `/link/api/teams/<id>...`. Every write carries its device-bound `requestId` so a
 * retry after an unknown response replays the Host's stored receipt (`stopReceipt`, `opReceipts`, `roundReceipts`)
 * instead of executing a second time.
 */
public struct PhoneTeamControl: Equatable, Sendable {
    public enum Action: String, Equatable, Sendable {
        case stopTeam, deleteTeam, dispatch, acceptance, notesShared, holdAll, resumeAll, round
        case addMember, stopMember, continueMember, steerMember, releaseMember, startMember
    }
    public enum Delivery: String, Equatable, Sendable {
        case queue, steer, interrupt
    }

    public let team: String
    public let action: Action

    private static func validTeam(_ id: String) -> Bool { LinkBytes.matches(id, "tem_[A-Za-z0-9_-]{22}") }
    private static func validHarness(_ id: String) -> Bool { LinkBytes.matches(id, "[A-Za-z0-9][A-Za-z0-9._-]{0,63}") }
    private static func checkedPrompt(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 4_000 else { throw NativeFailure.invalidRecord }
        return trimmed
    }

    public init?(_ write: NativePendingWrite) {
        guard write.teamRound == nil else { return nil }
        let parts = write.path.split(separator: "/").map(String.init)
        guard parts.count >= 4, parts[0] == "link", parts[1] == "api", parts[2] == "teams",
              Self.validTeam(parts[3]),
              let body = try? NativeJSON.decode(write.body),
              body["requestId"].string == write.requestId else { return nil }
        team = parts[3]
        if parts.count == 4, write.method == "PATCH" {
            if body.object["agentDispatch"] != nil { action = .dispatch }
            else if body.object["acceptance"] != nil { action = .acceptance }
            else if body.object["notesShared"] != nil { action = .notesShared }
            else { return nil }
            return
        }
        if parts.count == 4, write.method == "DELETE" {
            action = .deleteTeam
            return
        }
        guard write.method == "POST" else { return nil }
        if parts.count == 5 {
            switch parts[4] {
            case "stop": action = .stopTeam
            case "hold": action = .holdAll
            case "resume": action = .resumeAll
            case "rounds": action = .round
            case "members": action = .addMember
            default: return nil
            }
            return
        }
        if parts.count == 6, parts[4] == "members", PhoneWorkItems.validItem(parts[5]) {
            switch body["op"].string {
            case "stop": action = .stopMember
            case "continue": action = .continueMember
            case "steer": action = .steerMember
            case "release": action = .releaseMember
            case "start-now": action = .startMember
            default: return nil
            }
            return
        }
        return nil
    }

    public func confirmed(by answer: NativeJSON) -> Bool {
        if action == .deleteTeam {
            return answer["deleted"].bool == true && answer["id"].string == team
        }
        return answer["team"]["id"].string == team
    }

    public var pendingWords: String {
        switch action {
        case .stopTeam: "结束团队的结果待确认"
        case .deleteTeam: "删除团队记录的结果待确认"
        case .dispatch: "派活开关的结果待确认"
        case .acceptance: "验收要求的结果待确认"
        case .notesShared: "互通说明开关的结果待确认"
        case .holdAll, .stopMember: "停下成员的结果待确认"
        case .resumeAll, .continueMember: "继续成员的结果待确认"
        case .round: "派给团队成员的结果待确认"
        case .addMember: "加成员的结果待确认"
        case .steerMember: "发给成员的结果待确认"
        case .releaseMember: "放行成员的结果待确认"
        case .startMember: "开始成员的结果待确认"
        }
    }

    public static func stopTeam(_ team: String) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/stop", fields: [:])
    }

    public static func deleteTeam(_ team: String) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .delete, path: "/link/api/teams/\(team)", fields: [:])
    }

    public static func setDispatch(_ team: String, enabled: Bool) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .patch, path: "/link/api/teams/\(team)", fields: ["agentDispatch": .bool(enabled)])
    }

    /** 「成员之间互通说明」: members' notes reach the members they concern, or only go back to the lead. */
    public static func setNotesShared(_ team: String, enabled: Bool) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .patch, path: "/link/api/teams/\(team)", fields: ["notesShared": .bool(enabled)])
    }

    public static func setAcceptance(_ team: String, acceptance: String?) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        let trimmed = (acceptance ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.utf16.count <= 4_000 else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .patch, path: "/link/api/teams/\(team)",
            fields: ["acceptance": trimmed.isEmpty ? .null : .string(trimmed)])
    }

    public static func holdAll(_ team: String) throws -> NativePendingWrite {
        guard validTeam(team) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/hold", fields: [:])
    }

    public static func resumeAll(_ team: String, prompts: [(itemId: String, prompt: String?)] = []) throws -> NativePendingWrite {
        guard validTeam(team), prompts.count <= 8 else { throw NativeFailure.invalidRecord }
        var fields: [String: NativeJSON] = [:]
        if !prompts.isEmpty {
            var rows: [NativeJSON] = []
            for entry in prompts {
                guard PhoneWorkItems.validItem(entry.itemId) else { throw NativeFailure.invalidRecord }
                var item: [String: NativeJSON] = ["itemId": .string(entry.itemId)]
                if let raw = entry.prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                    guard raw.utf16.count <= 4_000 else { throw NativeFailure.invalidRecord }
                    item["prompt"] = .string(raw)
                }
                rows.append(.object(item))
            }
            fields["prompts"] = .array(rows)
        }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/resume", fields: fields)
    }

    public static func sendRound(_ team: String, itemId: String, prompt: String) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        let checked = try checkedPrompt(prompt)
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/rounds",
            fields: ["sends": .array([.object(["itemId": .string(itemId), "prompt": .string(checked)])])])
    }

    public static func addMember(_ team: String, title: String? = nil, prompt: String, harnessId: String) throws -> NativePendingWrite {
        guard validTeam(team), validHarness(harnessId) else { throw NativeFailure.invalidRecord }
        let checked = try checkedPrompt(prompt)
        let firstLine = checked.components(separatedBy: .newlines).first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? checked
        let derived = (title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? String(firstLine.prefix(120))
        guard !derived.isEmpty, derived.utf8.count <= 4_096 else { throw NativeFailure.invalidRecord }
        let task: [String: NativeJSON] = ["title": .string(derived), "prompt": .string(checked), "harnessId": .string(harnessId)]
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members", fields: ["tasks": .array([.object(task)])])
    }

    /** `afterTurn`: 「这一轮做完再停」, the member ends its turn and is then held; otherwise it is stopped now. */
    public static func stopMember(_ team: String, itemId: String, afterTurn: Bool = false) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        var fields: [String: NativeJSON] = ["op": .string("stop")]
        if afterTurn { fields["when"] = .string("after-turn") }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members/\(itemId)", fields: fields)
    }

    public static func continueMember(_ team: String, itemId: String, prompt: String? = nil) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        var fields: [String: NativeJSON] = ["op": .string("continue")]
        if let raw = prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            guard raw.utf16.count <= 4_000 else { throw NativeFailure.invalidRecord }
            fields["prompt"] = .string(raw)
        }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members/\(itemId)", fields: fields)
    }

    public static func steerMember(_ team: String, itemId: String, prompt: String, delivery: Delivery = .queue) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        let checked = try checkedPrompt(prompt)
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members/\(itemId)",
            fields: ["op": .string("steer"), "prompt": .string(checked), "delivery": .string(delivery.rawValue)])
    }

    /** 「现在开始」 on a queued member: started now, without waiting for those it waits for. */
    public static func startMemberNow(_ team: String, itemId: String) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members/\(itemId)", fields: ["op": .string("start-now")])
    }

    public static func releaseMember(_ team: String, itemId: String) throws -> NativePendingWrite {
        guard validTeam(team), PhoneWorkItems.validItem(itemId) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/teams/\(team)/members/\(itemId)", fields: ["op": .string("release")])
    }
}
