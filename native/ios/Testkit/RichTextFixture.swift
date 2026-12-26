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
    // Reconstructing Markdown in inline() cannot distinguish literal stars from a successful strong span.
    let runs = vectors["runs"].array.map { item -> [[String]] in
        let purpose: PhoneRichText.Purpose = vectors["document"].bool ? .document : .reply
        guard case let .text(line) = PhoneRichText.blocks(item.string ?? "", purpose: purpose)?.first else { return [] }
        return line.content.runs.map { run in
            let intent = run.inlinePresentationIntent ?? []
            let style = intent.contains(.stronglyEmphasized) ? "strong" : intent.contains(.emphasized) ? "em" : "plain"
            return [style, String(line.content[run.range].characters)]
        }
    }
    let changed = vectors["unchanged"].array.compactMap { item -> String? in
        guard let text = item.string else { return nil }
        return PhoneRichText.blocks(text) == PhoneRichText.blocks(text, purpose: .document) ? nil : text
    }
    for item in vectors["settled"].array {
        if let body = item.string { _ = PhoneMarkdownCache.parseSync(body) }
    }
    let hits = PhoneMarkdownCache.stats.hits
    let quotes: [Any] = vectors["quotes"].array.map { item in
        let quote = PhoneReplyQuote.parse(item["wire"].string ?? "").first
        return quote?.original(in: item["body"].string ?? "")?.range.location as Any? ?? NSNull()
    }
    return ["cases": cases, "links": links, "fileCandidates": candidates, "diagrams": diagrams,
            "runs": runs, "changed": changed, "quotes": quotes, "cacheHits": PhoneMarkdownCache.stats.hits - hits]
}

/**
 * Streams each text a few bytes at a time through `PhoneRichText.stream` and compares every step with a whole parse of
 * the same prefix, as drawn: block kinds, nesting, and each run's words, emphasis, code, link and picture. Reports
 * every step that differs, and how many steps reused a head.
 */
func phoneRichStreamFixture(_ input: Data) throws -> [String: Any] {
    let vectors = try NativeJSON.decode(input)
    func inline(_ value: AttributedString) -> String {
        var pieces: [(String, String)] = []
        for run in value.runs {
            let intent = run.inlinePresentationIntent?.rawValue ?? 0
            let style = "\(intent)|\(run.link?.absoluteString ?? "")|\(run.imageURL?.absoluteString ?? "")"
            let words = String(value[run.range].characters)
            if let last = pieces.last, last.1 == style { pieces[pieces.count - 1].0 += words } else { pieces.append((words, style)) }
        }
        return pieces.map { "<\($0.1)>\($0.0)" }.joined()
    }
    func describe(_ blocks: [PhoneRichBlock]?) -> [String]? {
        blocks?.map { block in
            switch block {
            case let .text(line): "\(line.kind) d\(line.depth) q\(line.quote): " + inline(line.content)
            case let .code(language, text, open, depth, quote): "code \(language ?? "-") \(open) d\(depth) q\(quote): \(text)"
            case let .table(table):
                "table \(table.alignments) q\(table.quote): " + ([table.header] + table.rows).map { $0.map(inline).joined(separator: " | ") }.joined(separator: " / ")
            case let .rule(quote): "rule q\(quote)"
            case let .image(source, alt, depth, quote): "image d\(depth) q\(quote): \(source) (\(alt))"
            }
        }
    }
    var mismatches: [String] = [], ticks = 0, reused = 0
    for (index, item) in vectors["cases"].array.enumerated() {
        let text = item.string ?? ""
        for step in vectors["steps"].array.compactMap(\.integer).map(Int.init) {
            var stream: PhoneRichStream?, end = text.utf8.startIndex
            while end < text.utf8.endIndex {
                end = text.utf8.index(end, offsetBy: step, limitedBy: text.utf8.endIndex) ?? text.utf8.endIndex
                while end < text.utf8.endIndex, text.utf8[end] & 0xC0 == 0x80 {
                    end = text.utf8.index(after: end)
                }
                let prefix = String(text[..<end])
                if (stream?.cut ?? 0) > 0 { reused += 1 }
                let next = PhoneRichText.stream(prefix, after: stream)
                ticks += 1
                if describe(next.blocks) != describe(PhoneRichText.blocks(prefix)) {
                    mismatches.append("case \(index) step \(step) at \(prefix.utf8.count)")
                }
                stream = next
            }
        }
    }
    // A parse handed text that did not grow from it (another reply, an edit) must not lend that text its blocks.
    for (index, pair) in vectors["pairs"].array.enumerated() {
        guard let first = pair.array.first?.string, let second = pair.array.last?.string else { continue }
        let previous = PhoneRichText.stream(first, after: nil)
        if previous.cut == 0 { mismatches.append("pair \(index) has no cut") }
        if describe(PhoneRichText.stream(second, after: previous).blocks) != describe(PhoneRichText.blocks(second)) {
            mismatches.append("pair \(index)")
        }
    }
    return ["mismatches": mismatches, "ticks": ticks, "reused": reused]
}

/**
 * Updates the turn cache through a sequence of details and checks each against deriving turns from scratch. `{"delta": text}`
 * changes only the previous detail's live text, as a streaming delta does, so its messages keep their storage.
 */
func phoneTranscriptTurnsFixture(_ input: Data) throws -> [String: Any] {
    func sharesFirstReplies(_ a: PhoneTurn?, _ b: PhoneTurn?) -> Bool {
        guard let a, let b, a.id == b.id, a.replies.count == b.replies.count, !a.replies.isEmpty else { return false }
        return a.replies.withUnsafeBufferPointer { first in b.replies.withUnsafeBufferPointer { first.baseAddress == $0.baseAddress } }
    }
    let vectors = try NativeJSON.decode(input)
    var memo = PhoneTranscriptTurns(), current = NativeJSON.null, held: [NativeJSON] = []
    var counts: [Int] = []
    var matches: [Bool] = [], rebuilt: [Bool] = [], keptFirst: [Bool] = []
    for step in vectors["details"].array {
        if case let .array(nextHeld) = step["earlier"] {
            held = nextHeld
        }
        if let text = step["delta"].string {
            var detail = current.object
            detail["liveText"] = .string(text)
            current = .object(detail)
        } else if step["detail"] != .null {
            current = step["detail"]
        } else {
            current = step
        }
        let generation = memo.settledGeneration
        let priorFirst = memo.turns.first
        memo.update(current, earlier: held)
        counts.append(memo.messageCount)
        let combined = held.isEmpty ? PhoneConversation.rendered(current) : held + PhoneConversation.rendered(current)
        let expected = PhoneConversation.turns(combined)
        matches.append(memo.turns == expected && memo.switches == PhoneConversation.switches(expected))
        rebuilt.append(memo.settledGeneration != generation)
        keptFirst.append(sharesFirstReplies(priorFirst, memo.turns.first))
    }
    return ["matches": matches, "rebuilt": rebuilt, "keptFirst": keptFirst, "counts": counts]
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
        let turns = PhoneConversation.turns(messages)
        let placed = PhoneTeamGraph.place(teams, session: item["session"].string ?? "", messages: messages,
                                          turns: turns, hasEarlier: item["hasEarlier"].bool)
        if item["describeOpen"].bool {
            return placed.mapValues { $0.map { ["id": $0.id, "defaultOpen": $0.defaultOpen, "canDelete": $0.canDelete] as [String: Any] } }
        }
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
            let okAnswer: NativeJSON = control?.action == .deleteTeam
                ? .object(["deleted": .bool(true), "id": .string(validTeam)])
                : .object(["team": .object(["id": .string(validTeam)])])
            let wrongAnswer: NativeJSON = control?.action == .deleteTeam
                ? .object(["deleted": .bool(true), "id": .string("tem_cccccccccccccccccccccc")])
                : .object(["team": .object(["id": .string("tem_cccccccccccccccccccccc")])])
            return [
                "method": write.method,
                "path": write.path,
                "action": control?.action.rawValue ?? "none",
                "words": PhonePending.words(write),
                "confirmed": control?.confirmed(by: okAnswer) ?? false,
                "wrongTeam": control?.confirmed(by: wrongAnswer) ?? true,
                "body": json,
            ] as [String: Any]
        }
        output["controls"] = [
            inspect { try PhoneTeamControl.stopTeam(validTeam) },
            inspect { try PhoneTeamControl.deleteTeam(validTeam) },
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
