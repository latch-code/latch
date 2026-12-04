import Foundation
import LatchNativeCore

/** Each case's blocks as short strings, so the test reads what the phone draws without reaching into Foundation's types. */
func phoneRichTextFixture(_ input: Data) throws -> [String: Any] {
    let vectors = try NativeJSON.decode(input)
    func inline(_ value: AttributedString) -> String {
        value.runs.map { run in
            let words = String(value[run.range].characters)
            let intent = run.inlinePresentationIntent ?? []
            if run.imageURL != nil { return "![" + words + "]" }
            if run.link != nil { return "[" + words + "]" }
            if intent.contains(.code) { return "`" + words + "`" }
            if intent.contains(.stronglyEmphasized) { return "**" + words + "**" }
            if intent.contains(.strikethrough) { return "~~" + words + "~~" }
            if intent.contains(.emphasized) { return "_" + words + "_" }
            return words
        }.joined()
    }
    func describe(_ block: PhoneRichBlock) -> String {
        switch block {
        case let .text(line):
            let kind: String = switch line.kind {
            case .paragraph: "p"
            case let .heading(level): "h\(level)"
            case .continuation: "more"
            case .item(.bullet): "bullet"
            case let .item(.number(number)): "number \(number)"
            case let .item(.task(done)): done ? "done" : "todo"
            }
            return "\(kind) d\(line.depth) q\(line.quote): " + inline(line.content)
        case let .code(language, text, open, depth, quote):
            return "code \(language ?? "-")\(open ? " open" : "") d\(depth) q\(quote): " + text
        case let .table(table):
            let align = table.alignments.map { $0 == .center ? "c" : $0 == .trailing ? "r" : "l" }.joined()
            return "table \(align) q\(table.quote): " + ([table.header] + table.rows).map { $0.map(inline).joined(separator: " | ") }.joined(separator: " / ")
        case let .rule(quote): return "rule q\(quote)"
        case let .image(source, alt, depth, quote): return "image d\(depth) q\(quote): \(source) (\(alt))"
        }
    }
    let cases: [Any] = vectors["cases"].array.map { item in
        guard let blocks = PhoneRichText.blocks(item.string ?? "") else { return NSNull() }
        return blocks.map(describe)
    }
    let links: [String] = vectors["links"].array.map { item in
        guard let value = item.string, let url = URL(string: value) else { return "invalid" }
        return switch PhoneRichText.linkTarget(url) {
        case let .web(url): "web " + url.absoluteString
        case let .path(path): "path " + path
        case .text: "text"
        }
    }
    let candidates: [Any] = vectors["fileCandidates"].array.map { item in
        item.string.flatMap(PhoneRichText.codeFileCandidate).map { $0 as Any } ?? NSNull()
    }
    let diagrams: [Any] = vectors["diagrams"].array.map { item in
        item.string.flatMap(PhoneDiagramSource.prepare).map { $0 as Any } ?? NSNull()
    }
    return ["cases": cases, "links": links, "fileCandidates": candidates, "diagrams": diagrams]
}

/** Team results as the phone reads them: which message is one, its rows, a member's reply to a round. */
func phoneTeamReturnFixture(_ input: Data) throws -> [String: Any] {
    let vectors = try NativeJSON.decode(input)
    let teams = vectors["teams"].array
    let cards: [Any] = vectors["messages"].array.map { message in
        guard let card = PhoneTeamReturn.card(message, teams: teams) else { return NSNull() }
        return ["title": card.title, "rows": card.rows.map { "\($0.name) \($0.state) \($0.said ?? "-") \($0.requestId ?? "-") \($0.sessionId ?? "-")" }] as [String: Any]
    }
    let replies = vectors["replies"].array.map { PhoneTeamReturn.reply(vectors["session"].array, requestId: $0.string) }
    return ["heading": PhoneTeamReturn.heading, "cards": cards, "replies": replies,
            "words": ["queued", "starting", "running", "waiting", "done", "failed", "cancelled", "unknown", "unstarted"].map(PhoneTeamReturn.words)]
}

/** Team cards as the phone places them in the lead's conversation: which turn each follows, its rows and its end. */
func phoneTeamGraphFixture(_ input: Data) throws -> [String: Any] {
    let vectors = try NativeJSON.decode(input)
    let teams = vectors["teams"].array
    func value(_ text: String?) -> Any { text.map { $0 as Any } ?? NSNull() }
    func describe(_ card: PhoneTeamGraph.Card) -> [String: Any] {
        var described = describeCard(card)
        if card.notesShared { described["notesShared"] = true }
        let blockers = card.members.compactMap(\.blocker)
        if !blockers.isEmpty { described["blockers"] = blockers }
        let marks = card.members.compactMap { one -> String? in
            one.stuck == nil && one.conflicts == 0 && one.overlaps == 0 ? nil : "\(one.name) \(one.stuck ?? "-") \(one.conflicts) \(one.overlaps)"
        }
        if !marks.isEmpty { described["marks"] = marks }
        return described
    }
    func describeCard(_ card: PhoneTeamGraph.Card) -> [String: Any] {
        ["id": card.id, "title": card.title, "count": card.count, "round": value(card.roundWords), "by": value(card.byWords),
         "end": card.endWords, "endCount": value(card.endCount), "endWire": card.endWire.rawValue, "kept": value(card.kept),
         "returned": value(card.returnedMessageId), "dispatch": card.dispatch,
         "members": card.members.map { "\($0.name) \($0.state) \($0.wire.rawValue) \($0.refused ? "refused" : "said") \($0.line ?? "-") \($0.sessionId ?? "-")" }]
    }
    let placements: [Any] = vectors["placements"].array.map { item in
        let messages = item["messages"].array
        let turnIds = PhoneConversation.turns(messages).map(\.id)
        let placed = PhoneTeamGraph.place(teams, session: item["session"].string ?? "", messages: messages, turnIds: turnIds)
        return placed.mapValues { $0.map(\.id) }
    }
    let cards = PhoneTeamGraph.teams(teams, session: vectors["session"].string ?? "").map { team in
        PhoneTeamGraph.card(team, newest: team["id"].string == vectors["newest"].string).map { describe($0) as Any } ?? NSNull()
    }
    let ends: [String] = vectors["ends"].array.map { item in
        PhoneTeamGraph.end(state: item["state"].string ?? "", members: item["members"].array.compactMap(\.string), held: item["held"].bool).rawValue
    }
    let words = [PhoneTeamGraph.End.members, .you, .stopping, .pending, .returned, .kept].map(PhoneTeamGraph.words)
    var output: [String: Any] = ["placements": placements, "cards": cards, "ends": ends, "words": words]
    if case let .array(cases) = vectors["autoTeamTurns"] {
        output["autoTeamTurns"] = cases.map { value in
            PhoneAutoTeam.supportsTurn(value["snapshot"], detail: value["detail"], session: value["session"].string)
        }
    }
    if case let .array(cases) = vectors["autoTeamSpecialists"] {
        output["autoTeamSpecialists"] = try cases.map { value -> Any in
            let available = PhoneAutoTeam.specialists(value["snapshot"], privateLead: value["privateLead"].bool, owner: value["owner"].string)
            var fields: [String: NativeJSON] = ["autoTeam": .bool(true)]
            do { try PhoneAutoTeam.addSpecialists(value["chosen"].array.compactMap(\.string), to: &fields, available: available) }
            catch { return "refused" }
            let write = try NativePendingWrite(method: .post, path: "/link/api/tasks/ses_lead/prompt", fields: fields)
            let recovered = try JSONDecoder().decode(NativePendingWrite.self, from: JSONEncoder().encode(write))
            return try NativeJSON.decode(recovered.body)["autoTeamAgents"].array.compactMap(\.string)
        }
    }
    if case let .array(cases) = vectors["autoTeamEdits"] {
        output["autoTeamEdits"] = try cases.map { value -> Any in
            var fields: [String: NativeJSON] = value["autoTeam"].bool ? ["autoTeam": .bool(true)] : [:]
            do { try PhoneAutoTeam.addEdits(value["edits"].bool, to: &fields, snapshot: value["snapshot"]) }
            catch { return "refused" }
            let write = try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: fields)
            let recovered = try JSONDecoder().decode(NativePendingWrite.self, from: JSONEncoder().encode(write))
            return try NativeJSON.decode(recovered.body)["autoTeamEdits"].bool
        }
    }
    if case let .array(cases) = vectors["autoTeamEditRetries"] {
        output["autoTeamEditRetries"] = cases.map { PhoneAutoTeam.allowsEdits($0, retry: true) }
    }
    if vectors["controls"].bool {
        let validTeam = "tem_aaaaaaaaaaaaaaaaaaaaaa"
        let validItem = "itm_bbbbbbbbbbbbbbbbbbbbbb"
        func inspect(_ make: () throws -> NativePendingWrite) -> Any {
            guard let write = try? make() else { return "refused" }
            let control = PhoneTeamControl(write)
            var body = (try? NativeJSON.decode(write.body)) ?? .null
            if case var .object(fields) = body {
                fields["requestId"] = fields["requestId"] == nil ? nil : .string("<id>")
                body = .object(fields)
            }
            let json = (try? JSONSerialization.jsonObject(with: body.encoded(), options: .fragmentsAllowed)) ?? NSNull()
            return [
                "method": write.method,
                "path": write.path,
                "action": control?.action.rawValue ?? "none",
                "words": PhonePending.words(write),
                "confirmed": control?.confirmed(by: .object(["team": .object(["id": .string(validTeam)])])) ?? false,
                "wrongTeam": control?.confirmed(by: .object(["team": .object(["id": .string("tem_cccccccccccccccccccccc")])])) ?? true,
                "body": json,
            ] as [String: Any]
        }
        output["controls"] = [
            inspect { try PhoneTeamControl.stopTeam(validTeam) },
            inspect { try PhoneTeamControl.setDispatch(validTeam, enabled: true) },
            inspect { try PhoneTeamControl.setAcceptance(validTeam, acceptance: "  跑通全量测试  ") },
            inspect { try PhoneTeamControl.setAcceptance(validTeam, acceptance: "   ") },
            inspect { try PhoneTeamControl.setNotesShared(validTeam, enabled: true) },
            inspect { try PhoneTeamControl.holdAll(validTeam) },
            inspect { try PhoneTeamControl.resumeAll(validTeam, prompts: [(validItem, "先查日志")]) },
            inspect { try PhoneTeamControl.sendRound(validTeam, itemId: validItem, prompt: "再核对一遍") },
            inspect { try PhoneTeamControl.addMember(validTeam, prompt: "查网关超时\n看上游连接池", harnessId: "codex") },
            inspect { try PhoneTeamControl.stopMember(validTeam, itemId: validItem) },
            inspect { try PhoneTeamControl.stopMember(validTeam, itemId: validItem, afterTurn: true) },
            inspect { try PhoneTeamControl.continueMember(validTeam, itemId: validItem, prompt: "改看缓存") },
            inspect { try PhoneTeamControl.steerMember(validTeam, itemId: validItem, prompt: "补查幂等", delivery: .steer) },
            inspect { try PhoneTeamControl.releaseMember(validTeam, itemId: validItem) },
            inspect { try PhoneTeamControl.startMemberNow(validTeam, itemId: validItem) },
            inspect { try PhoneTeamControl.stopTeam("bad") },
            inspect { try PhoneTeamControl.sendRound(validTeam, itemId: validItem, prompt: "   ") },
            inspect { try PhoneTeamControl.setAcceptance(validTeam, acceptance: String(repeating: "a", count: 4001)) },
        ]
    }
    return output
}
