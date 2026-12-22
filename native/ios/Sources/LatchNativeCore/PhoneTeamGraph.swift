import Foundation

public enum PhoneAutoTeam {
    public static let action = "发送并允许自动组队"
    public static let editsAction = "组队并允许成员编辑文件"
    public static let maxSpecialists = 4

    public struct Specialist: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
    }

    public static func supportedHost(_ snapshot: NativeJSON) -> Bool {
        snapshot["catalog"]["features"]["autoTeam"].bool
    }

    public static func allowsEdits(_ snapshot: NativeJSON, retry: Bool = false) -> Bool {
        supportedHost(snapshot) && snapshot["catalog"]["features"]["autoTeamEdits"].bool
            && (retry || snapshot["device"]["scopes"].array.contains(.string("approve:standard")))
    }

    public static func addEdits(_ enabled: Bool, to fields: inout [String: NativeJSON], snapshot: NativeJSON) throws {
        guard enabled else { return }
        guard fields["autoTeam"]?.bool == true, allowsEdits(snapshot) else { throw NativeFailure.forbidden }
        fields["autoTeamEdits"] = .bool(true)
    }

    public static func supports(_ snapshot: NativeJSON, harnessId: String?, mode: String?) -> Bool {
        supportedHost(snapshot) && harnessId == "standard" && mode == "agent"
    }

    public static func supportsProject(_ snapshot: NativeJSON, workspaceId: String?) -> Bool {
        let catalog = snapshot["catalog"]
        guard let workspaceId, workspaceId != "default" else { return catalog["sessionFolders"].bool }
        guard let workspace = catalog["workspaces"].array.first(where: { $0["id"].string == workspaceId }) else { return false }
        return workspace["unavailable"] == .null && workspace["branch"].string != nil && workspace["folders"].array.count <= 1
    }

    public static func allowsOwner(_ snapshot: NativeJSON, owner: String) -> Bool {
        guard snapshot["device"]["dataScope"].string == "all" else { return false }
        if owner == PhoneAgents.generalId { return snapshot["generalAgent"]["canDispatchCode"].bool }
        guard let agent = snapshot["customAgents"].array.first(where: { $0["id"].string == owner }) else { return false }
        return agent["canDispatchCode"].bool && PhoneAgentDestination(agent) == .local
    }

    public static func supportsTurn(_ snapshot: NativeJSON, detail: NativeJSON, session: String?) -> Bool {
        let summary = detail["summary"]
        guard let session, summary["id"].string == session,
              supports(snapshot, harnessId: summary["harnessId"].string, mode: summary["mode"].string),
              supportsProject(snapshot, workspaceId: summary["workspaceId"].string), !summary["archived"].bool,
              summary["personal"] == .null, summary["teamOf"] == .null, !PhoneSpaces.isHiddenAuxiliary(summary), summary["automationId"] == .null,
              !["running", "waiting-approval"].contains(summary["status"].string ?? ""),
              detail["permission"]["drift"] == .null, detail["permission"]["expectedMode"].string != "plan",
              !snapshot["teams"].array.contains(where: {
                  $0["leadSessionId"].string == session && ["running", "returning", "stopping"].contains($0["state"].string ?? "")
              }) else { return false }
        guard let owner = PhoneAgentChat.owner(summary) else { return true }
        return allowsOwner(snapshot, owner: owner) && PhoneAgentChat.isCurrent(snapshot, task: summary)
    }

    public static func specialists(_ snapshot: NativeJSON, privateLead: Bool, owner: String?) -> [Specialist] {
        guard privateLead, snapshot["device"]["dataScope"].string == "all" else { return [] }
        return snapshot["customAgents"].array.compactMap { agent in
            guard agent["available"].bool, PhoneAgentDestination(agent) == .local,
                  let id = agent["id"].string, PhoneAgents.validId(id), id != owner,
                  id != PhoneAgents.generalId, let name = agent["name"].string else { return nil }
            return Specialist(id: id, name: name)
        }
    }

    public static func addSpecialists(_ chosen: [String], to fields: inout [String: NativeJSON], available: [Specialist]) throws {
        guard !chosen.isEmpty else { return }
        guard chosen.count <= maxSpecialists, Set(chosen).count == chosen.count,
              chosen.allSatisfy({ id in available.contains(where: { $0.id == id }) }) else { throw NativeFailure.changedElsewhere }
        fields["autoTeamAgents"] = .array(chosen.map(NativeJSON.string))
    }
}

/**
 * A team in its lead's conversation, the phone form of the web's `TeamGraph` (`apps/web/src/teams/`): this session as a
 * node, a pill per member down a rail, and the node where the results are. A card stands after the turn its latest round
 * came from (`placeTeams`), or after the last turn when that message is not in the record.
 */
public enum PhoneTeamGraph {
    /** Where the results are, as the card's end says it (the web's `endMark`). */
    public enum End: String, Sendable {
        case members, you, stopping, pending, returned, kept
    }
    /** How a wire down the rail is drawn: what went in to a member, or how the results stand. */
    public enum Wire: String, Sendable {
        case none, waiting, flow, done, quiet, idle
    }

    /** Host-computed Git diff totals for a member's worktree. */
    public struct Diff: Equatable, Sendable {
        public let files: Int
        public let added: Int
        public let removed: Int
        public var hasChanges: Bool { files > 0 || added > 0 || removed > 0 }
        public static func parse(_ value: NativeJSON) -> Diff? {
            guard case .object = value,
                  let files = value["files"].integer.map(Int.init),
                  let added = value["added"].integer.map(Int.init),
                  let removed = value["removed"].integer.map(Int.init),
                  files >= 0, added >= 0, removed >= 0 else { return nil }
            return Diff(files: files, added: added, removed: removed)
        }
    }

    public struct Member: Equatable, Sendable, Identifiable {
        public var id: String { itemId }
        public let itemId: String
        public let sessionId: String?
        /** What it is called: its name, or its title where it has none. */
        public let name: String
        public let title: String
        public let harnessId: String
        public let state: String
        /** Held back by the person's 停下 so the round waits until continued or released. */
        public let held: Bool
        /** The person's 「这一轮做完再停」: it is held once its turn ends. */
        public let stopAfterTurn: Bool
        /** The latest instruction it was sent, when its session is readable: what 「改了再继续」 opens on. */
        public let prompt: String?
        public let mode: String?
        public let diff: Diff?
        /**
         * The pill's second line: why it did not start; for a queued one, why it is held or whom it waits for; else the
         * first line of its last reply.
         */
        public let line: String?
        /** `line` is the Host's refusal. */
        public let refused: Bool
        /** `line` says why a queued member is held, for the person to decide: in amber. */
        public let holding: Bool
        /** The members (`itemId`) it waits for. */
        public let after: [String]
        /** What its agent wrote it is stuck on in its current turn (`team_note`, kind `blocker`): for the person. */
        public var blocker: String? = nil
        /** While it runs, for the person only: `quiet` (nothing new for long) or `failing` (one tool failing in a row). */
        public var stuck: String? = nil
        /** Members it would conflict with in Git, and members it changed the same files as, from the last results' check. */
        public var conflicts = 0
        public var overlaps = 0
        /** When it started, for its clock while it runs. */
        public let startedAt: String?
        public let wire: Wire

        public var atWork: Bool { PhoneTeamGraph.atWork(state) }
        public var ended: Bool { PhoneTeamGraph.memberEnded(state) }
        /** No session yet: it waits for others, or for room. */
        public var queued: Bool { state == "queued" }
        public var canStop: Bool { atWork }
        /** A queued member not held: 「停下」 holds it so it is not started. */
        public var canHoldQueued: Bool { queued && !held }
        public var canStartNow: Bool { queued }
        public var canContinue: Bool { (sessionId != nil && ended) || (queued && held) }
        public var canRelease: Bool { held }

        func with(line: String, holding: Bool) -> Member {
            var copy = Member(itemId: itemId, sessionId: sessionId, name: name, title: title, harnessId: harnessId, state: state, held: held,
                              stopAfterTurn: stopAfterTurn, prompt: prompt, mode: mode, diff: diff, line: line, refused: refused, holding: holding,
                              after: after, startedAt: startedAt, wire: wire)
            copy.blocker = blocker
            copy.stuck = stuck
            copy.conflicts = conflicts
            copy.overlaps = overlaps
            return copy
        }
    }

    public struct Card: Equatable, Sendable, Identifiable {
        public let id: String
        public let state: String
        public let newest: Bool
        public let goal: String?
        public let acceptance: String?
        public let members: [Member]
        /** The latest round, only once there is more than one. */
        public let round: Int?
        /** The lead's agent sent that round, on the switch the person turned on. */
        public let byAgent: Bool
        public let end: End
        /** Members that have ended. */
        public let ended: Int
        public let returnedMessageId: String?
        /** Why the results were kept, in words. */
        public let kept: String?
        public let endWire: Wire
        /** The person lets the lead's agent send work to the members; said only on the session's newest team. */
        public let dispatch: Bool
        /** The person lets members' notes reach the members they concern (`notesShared`). */
        public var notesShared: Bool = false
        /** Open by default while active or belonging to the latest exchange; folded on historical turns (like Plan). */
        public var defaultOpen: Bool = true

        public var isOpen: Bool { PhoneTeamGraph.teamOpen(state) }
        public var title: String { goal ?? "团队分工" }
        public var count: String { "\(members.count) 个成员" }
        public var roundWords: String? { round.map { "第 \($0) 轮" } }
        public var byWords: String? { round == nil ? nil : byAgent ? "Agent 派的" : "你派的" }
        public var endWords: String { PhoneTeamGraph.words(end) }
        /** 「2/3」 beside the end while members are still at work or held. */
        public var endCount: String? { end == .members || end == .you ? "\(ended)/\(members.count)" : nil }

        public var canToggleDispatch: Bool { newest && state != "kept" }
        public var canHoldAll: Bool { state == "running" && members.contains(where: { $0.atWork || $0.canHoldQueued }) }
        public var canResumeAll: Bool {
            state == "running" && !members.contains(where: { $0.atWork || $0.canHoldQueued }) && members.contains(where: \.held)
        }
        public var canStopTeam: Bool { isOpen && state != "stopping" }
        public var canDelete: Bool { !isOpen }
        public var canEditAcceptance: Bool { isOpen }
        public var canAddMember: Bool { newest && state != "kept" && members.count < 8 }
        public var canSendRound: Bool { newest && state == "returned" }
    }

    /** A team whose results have neither gone back nor been kept. */
    public static func teamOpen(_ state: String) -> Bool {
        state != "returned" && state != "kept"
    }

    /** The teams this session started, oldest first. */
    public static func teams(_ teams: [NativeJSON], session: String) -> [NativeJSON] {
        teams.enumerated().filter { $0.element["leadSessionId"].string == session }
            .sorted { a, b in
                let (left, right) = (a.element["createdAt"].string ?? "", b.element["createdAt"].string ?? "")
                return left == right ? a.offset < b.offset : left < right
            }
            .map(\.element)
    }

    /** The turn owning `messageId`: the non-steered user turn holding it, or the lead turn before any prompt. */
    public static func turnKey(forMessage messageId: String, in messages: [NativeJSON]) -> String? {
        guard let at = messages.firstIndex(where: { $0["id"].string == messageId }) else { return nil }
        if let user = messages[...at].last(where: { $0["role"].string == "user" && !$0["steered"].bool }) { return user["id"].string }
        // Before any prompt: the lead content's own turn, as `PhoneConversation.turns` keys it.
        return messages.first.map { "lead:" + ($0["id"].string ?? "") }
    }

    /**
     * The turn a team's card follows: the one that holds its latest round's message (the team's own before there is a
     * later round). Nil when that message is not in the record.
     */
    public static func turnKey(_ team: NativeJSON, messages: [NativeJSON]) -> String? {
        guard let messageId = team["rounds"].array.last?["messageId"].string ?? team["messageId"].string else { return nil }
        return turnKey(forMessage: messageId, in: messages)
    }

    private static func returnedMessageId(_ team: NativeJSON) -> String? {
        team["rounds"].array.last?["returnedMessageId"].string ?? team["returnedMessageId"].string
    }

    /**
     * Places each team card on the turn its latest round came from. Settled historical teams never fall back onto the
     * newest turn: when a long session is windowed (`hasEarlier`), settled teams whose anchor precedes the loaded tail
     * are omitted until earlier messages load; otherwise they fall back via `returnedMessageId` or timestamp.
     */
    public static func place(
        _ teams: [NativeJSON],
        session: String,
        messages: [NativeJSON],
        turns: [PhoneTurn],
        hasEarlier: Bool = false
    ) -> [String: [Card]] {
        let own = self.teams(teams, session: session)
        guard let newest = own.last?["id"].string else { return [:] }
        let turnIds = turns.map(\.id)
        let turnIndex = Dictionary(uniqueKeysWithValues: turnIds.enumerated().map { ($1, $0) })
        let last = turnIds.last ?? ""
        let turnStarts: [(id: String, at: Date?)] = turns.map {
            ($0.id, PhoneTime.parse($0.user?["createdAt"] ?? $0.replies.first?["createdAt"] ?? .null))
        }
        let firstTimedAt = turnStarts.first(where: { $0.at != nil })?.at
        var placed: [String: [Card]] = [:]
        for team in own {
            let isNewest = team["id"].string == newest
            guard var card = card(team, newest: isNewest) else { continue }
            let key: String? = {
                if let direct = turnKey(team, messages: messages), turnIndex[direct] != nil { return direct }
                if let retId = returnedMessageId(team),
                   let retTurn = turnKey(forMessage: retId, in: messages),
                   let index = turnIndex[retTurn] {
                    // The team ran immediately before its results were handed back.
                    return index > 0 ? turnIds[index - 1] : ""
                }
                if card.isOpen { return last }
                let anchorId = team["rounds"].array.last?["messageId"].string ?? team["messageId"].string ?? returnedMessageId(team)
                let teamAt = PhoneTime.parse(team["rounds"].array.last?["createdAt"] ?? team["createdAt"])
                if hasEarlier {
                    if anchorId != nil { return nil }
                    guard let teamAt else { return nil }
                    if let firstTimedAt, teamAt < firstTimedAt { return nil }
                    return turnStarts.last(where: { $0.at.map { $0 <= teamAt } ?? false })?.id
                }
                if let teamAt, firstTimedAt != nil {
                    return turnStarts.last(where: { $0.at.map { $0 <= teamAt } ?? false })?.id ?? ""
                }
                return ""
            }()
            guard let key else { continue }
            if card.isOpen {
                card.defaultOpen = true
            } else if !isNewest {
                card.defaultOpen = false
            } else if turnIds.isEmpty {
                card.defaultOpen = true
            } else if card.state == "kept" {
                card.defaultOpen = key == last
            } else {
                let retTurn = returnedMessageId(team).flatMap { turnKey(forMessage: $0, in: messages) }
                card.defaultOpen = key == last || (retTurn != nil && retTurn == last)
            }
            placed[key, default: []].append(card)
        }
        return placed
    }

    public static func card(_ team: NativeJSON, newest: Bool) -> Card? {
        guard let id = team["id"].string else { return nil }
        let round = team["rounds"].array.last?["round"].integer.map(Int.init) ?? 1
        let notes = team["notes"].array
        let members = waits(team["members"].array.compactMap(member)).map { one -> Member in
            // A blocker its agent wrote in its current turn, shown until its next turn starts.
            var copy = one
            copy.blocker = notes.last(where: { note in
                note["itemId"].string == one.itemId && note["kind"].string == "blocker"
                    && (note["round"].integer.map(Int.init) ?? 1) == round
                    && (one.startedAt == nil || (note["at"].string ?? "") >= one.startedAt!)
            })?["text"].string
            return copy
        }
        let rounds = team["rounds"].array
        let latest = rounds.count > 1 ? rounds.last : nil
        let goal = team["goal"].string.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        let acceptance = team["acceptance"].string.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        let state = team["state"].string ?? "running"
        let held = members.contains(where: \.held)
        var card = Card(
            id: id, state: state, newest: newest, goal: goal, acceptance: acceptance, members: members,
            round: latest.map { $0["round"].integer.map(Int.init) ?? rounds.count },
            byAgent: latest?["by"].string == "agent", end: end(state: state, members: members.map(\.state), held: held),
            ended: members.filter { !atWork($0.state) && !$0.queued }.count, returnedMessageId: state == "returned" ? team["returnedMessageId"].string : nil,
            kept: state == "kept" ? keptWords(team["kept"].string) : nil, endWire: endWire(state),
            dispatch: newest && team["agentDispatch"].bool)
        card.notesShared = team["notesShared"].bool
        return card
    }

    private static func member(_ member: NativeJSON) -> Member? {
        guard let itemId = member["itemId"].string else { return nil }
        let title = member["title"].string ?? ""
        let name = (member["name"].string ?? "").isEmpty ? title : member["name"].string!
        let state = member["state"].string ?? "unknown"
        let held = member["held"].bool
        let refusal = state == "unstarted" ? member["refusal"].string.flatMap { $0.isEmpty ? nil : $0 } : nil
        var one = Member(itemId: itemId, sessionId: member["sessionId"].string, name: name, title: title, harnessId: member["harnessId"].string ?? "",
                      state: state, held: held, stopAfterTurn: member["stopAfterTurn"].bool,
                      prompt: member["prompt"].string.flatMap { $0.isEmpty ? nil : $0 },
                      mode: member["mode"].string.flatMap { $0.isEmpty ? nil : $0 },
                      diff: Diff.parse(member["diff"]),
                      line: state == "queued" ? member["refusal"].string.flatMap { $0.isEmpty ? nil : $0 }
                          : refusal ?? member["said"].string.flatMap { $0.isEmpty ? nil : $0 },
                      refused: refusal != nil, holding: state == "queued" && !(member["refusal"].string ?? "").isEmpty,
                      after: member["after"].array.compactMap(\.string),
                      startedAt: member["startedAt"].string, wire: wire(state, held: held))
        if state == "running", let stuck = member["stuck"].string, stuck == "quiet" || stuck == "failing" { one.stuck = stuck }
        let met = member["conflicts"].array
        one.conflicts = met.filter { $0["source"].string == "git" }.count
        one.overlaps = met.filter { $0["source"].string == "record" }.count
        return one
    }

    /**
     * A queued member's line where the Host gave no reason: the one it waits for that ended without doing its part, else
     * whom it waits for (the web's `waitWords`).
     */
    private static func waits(_ members: [Member]) -> [Member] {
        members.map { member in
            guard member.queued, member.line == nil else { return member }
            let before = member.after.compactMap { id in members.first { $0.itemId == id } }
            if let failed = before.first(where: { (memberEnded($0.state) || $0.state == "unstarted") && $0.state != "done" && !$0.held }) {
                return member.with(line: "「\(failed.name)」\(PhoneTeamReturn.words(failed.state))", holding: true)
            }
            guard !before.isEmpty else { return member }
            return member.with(line: "等" + before.map { "「\($0.name)」" }.joined(), holding: false)
        }
    }

    /** Where the results are: with the members (or the person, while one waits or is held), on their way, or settled. */
    public static func end(state: String, members: [String], held: Bool = false) -> End {
        switch state {
        case "kept": .kept
        case "returned": .returned
        case "returning": .pending
        case "stopping": .stopping
        default: (members.contains("waiting") || held) ? .you : .members
        }
    }

    public static func atWork(_ state: String) -> Bool { state == "starting" || state == "running" || state == "waiting" }
    public static func memberEnded(_ state: String) -> Bool { state == "done" || state == "failed" || state == "cancelled" || state == "unknown" }

    /** What went in to a member: nothing when it never started, amber while waiting or held, flowing at work, or done. */
    public static func wire(_ state: String, held: Bool = false) -> Wire {
        if held { return .waiting }
        return switch state {
        case "unstarted", "queued": .none
        case "waiting": .waiting
        case "starting", "running": .flow
        default: .done
        }
    }

    /** The wire into the results: on its way while they wait to go back, full once back, quiet when kept. */
    public static func endWire(_ state: String) -> Wire {
        switch state {
        case "returned": .done
        case "returning": .flow
        case "kept": .quiet
        default: .idle
        }
    }

    public static func words(_ end: End) -> String {
        switch end {
        case .members: "等成员"
        case .you: "等你处理"
        case .stopping: "正在停止…"
        case .pending: "结果待发"
        case .returned: "已交回"
        case .kept: "留在这里"
        }
    }

    public static func keptWords(_ kept: String?) -> String? {
        switch kept {
        case "stopped": "已停止"
        case "lead-gone": "这个会话不在了"
        case "device-removed": "开始它的设备已移除"
        default: nil
        }
    }
}
