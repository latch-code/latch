import Foundation

/** Private questions belong to their source device. Only an accepted answer explicitly brought into a draft leaves this surface. */
public enum PhoneSideQuestions {
    public static func path(_ session: String) -> String? {
        guard LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}") else { return nil }
        return "/link/api/tasks/" + session + "/side-questions"
    }

    public static func recognizes(_ write: NativePendingWrite) -> Bool {
        write.method == "POST" && LinkBytes.matches(write.path, "/link/api/tasks/[A-Za-z0-9_-]{1,160}/side-questions")
    }

    public static func available(_ snapshot: NativeJSON) -> Bool {
        snapshot["catalog"]["features"]["sideQuestions"].bool && snapshot["device"]["dataScope"].string == "all"
            && snapshot["device"]["scopes"].array.contains(.string("view"))
    }

    public static let questionLimit = 4_000
    public static let answerHeading = "我的 Agent 回答："

    public static func quote(_ answer: String) -> String {
        quote(answer.trimmingCharacters(in: .whitespacesAndNewlines), heading: answerHeading)
    }

    public static func followUpQuestion(_ question: String, quoting answer: String?) -> String {
        let words = phonePromptTrim(question)
        guard !words.isEmpty, let answer = answer.map(phonePromptTrim), !answer.isEmpty else { return words }
        return words + "\n\n" + quote(answer, heading: "旁支回答：")
    }

    public enum ChatDestination: Equatable, Sendable {
        case ready(String)
        case firstMessage

        public var session: String? {
            if case let .ready(session) = self { return session }
            return nil
        }
    }

    /** A handoff targets the local fixed chat or its first-message draft. */
    public static func chatDestination(_ snapshot: NativeJSON, owner: String) -> ChatDestination? {
        guard available(snapshot), snapshot["device"]["status"].string == "active",
              snapshot["device"]["scopes"].array.contains(.string("run")),
              let entry = PhoneAgents.entry(snapshot, id: owner), entry.available, entry.destination == .local else { return nil }
        let slot = PhoneAgentChat.slot(snapshot, owner: owner)
        switch slot["state"].string {
        case "ready":
            guard let session = PhoneAgentChat.session(snapshot, owner: owner),
                  snapshot["tasks"].array.contains(where: {
                      $0["id"].string == session && PhoneAgentChat.owner($0) == owner && $0["harnessId"].string == "standard"
                          && !$0["archived"].bool && !$0["permissionDrift"].bool && $0["imported"] == .null && $0["forkOf"] == .null
                  }) else { return nil }
            return .ready(session)
        case "empty":
            let catalog = snapshot["catalog"]
            if entry.general {
                guard PhoneAgentChat.generalBlocker(catalog, choice: PhoneAgentChat.generalChoice(catalog), connected: true, canRun: true) == nil
                else { return nil }
            } else {
                guard let agent = snapshot["customAgents"].array.first(where: { $0["id"].string == owner }),
                      agent["harnessId"].string == "standard",
                      PhoneAgents.blocker(catalog, agent: agent, choice: PhoneAgents.choice(catalog, agent: agent),
                          connected: true, canRun: true) == nil else { return nil }
            }
            return .firstMessage
        default: return nil
        }
    }

    private static let handoffQuoteLimit = 11_000
    private static let chatQuoteHeading = "来自 Code 的引用（仅供参考）："

    public static func chatQuote(excerpt: String?, answer: String?) -> String {
        let evidence = [("所选内容", excerpt), ("旁问回答", answer)].compactMap { label, value -> String? in
            guard let value, !phonePromptTrim(value).isEmpty else { return nil }
            let lines = value.replacingOccurrences(of: #"\r\n|[\r\x{85}\x{2028}\x{2029}]"#, with: "\n", options: .regularExpression)
            return label + "\n" + lines
        }
        guard !evidence.isEmpty else { return "" }
        return quote(evidence.joined(separator: "\n\n"), heading: chatQuoteHeading)
    }

    private static let chatQuoteLines = try! NSRegularExpression(pattern: #"[^\r\n\x{85}\x{2028}\x{2029}]+"#)

    public static func firstChatQuoteLine(_ draft: String) -> NSRange? {
        let english = "Quoted Code context (reference only):"
        guard draft.contains(chatQuoteHeading) || draft.contains(english) else { return nil }
        let text = draft as NSString
        var range: NSRange?
        chatQuoteLines.enumerateMatches(in: draft, range: NSRange(location: 0, length: text.length)) { hit, _, stop in
            guard let hit else { return }
            let heading = phonePromptTrim(text.substring(with: hit.range))
            if heading == chatQuoteHeading || heading == english {
                range = hit.range
                stop.pointee = true
            }
        }
        return range
    }

    /** A marked draft already on the destination keeps its quotes separate from the next authored question. */
    public static func joinChatDraft(_ draft: String, question: String, quote: String) -> String? {
        let previous = firstChatQuoteLine(draft)
        let source = draft as NSString
        let personal = previous.map { source.substring(to: $0.location).trimmingCharacters(in: .newlines) } ?? draft
        let oldQuote = previous.map { source.substring(from: NSMaxRange($0)).trimmingCharacters(in: .newlines) } ?? ""
        let quoteBody = String(quote.dropFirst(min(quote.count, chatQuoteHeading.count + 1)))
        let evidence = [oldQuote, quoteBody].filter { !$0.isEmpty }.joined(separator: "\n>\n")
        let authored = [personal, phonePromptTrim(question)].filter { !$0.isEmpty }.joined(separator: "\n\n")
        let context = evidence.isEmpty ? "" : chatQuoteHeading + "\n" + evidence
        let combined = [authored, context].filter { !$0.isEmpty }.joined(separator: "\n\n")
        guard context.utf16.count <= handoffQuoteLimit, PhoneConversation.promptLengthIssue(combined) == nil else { return nil }
        return combined
    }

    private static func quote(_ answer: String, heading: String) -> String {
        heading + "\n" + answer.components(separatedBy: "\n")
            .map { $0.isEmpty ? ">" : "> " + $0 }.joined(separator: "\n")
    }

    /** A Code draft can outlive an approval arriving in its conversation. Its quoted answer never becomes a reason. */
    public static func withoutAnswers(_ draft: String) -> String {
        guard draft.contains(answerHeading) else { return draft }
        let heading = NSRegularExpression.escapedPattern(for: answerHeading)
        return draft.replacingOccurrences(of: #"(?:^|\n\n|\n)"# + heading + #"\n>(?: [^\n]*)?(?:\n>(?: [^\n]*)?)*"#,
            with: "", options: .regularExpression)
    }

    public static func matches(_ value: NativeJSON, write: NativePendingWrite) -> Bool {
        guard let input = try? NativeJSON.decode(write.body) else { return false }
        return value["requestId"].string == write.requestId && value["target"]["id"] == input["targetAgentId"]
            && value["question"].string == input["question"].string && value["anchor"] == input["anchor"]
    }

    /** A styled block may omit source markup. Both ends of the possible mapping must agree on the selected range. */
    public static func textRange(raw: String, shown: String, selection: String, offset: Int) -> Range<Int>? {
        let selected = Array(selection.utf16), visible = Array(shown.utf16)
        guard !selected.isEmpty, selected.count <= 8000, !selection.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              offset >= 0, offset <= visible.count - selected.count else { return nil }
        let end = offset + selected.count
        guard visible[offset..<end].elementsEqual(selected) else { return nil }
        let source = Array(raw.utf16)
        if source == visible { return offset..<end }

        var left = -1, first = -1
        for index in 0..<end {
            left += 1
            while left < source.count && source[left] != visible[index] { left += 1 }
            guard left < source.count else { return nil }
            if index == offset { first = left }
        }
        var right = source.count, last = -1
        for index in stride(from: visible.count - 1, through: offset, by: -1) {
            right -= 1
            while right >= 0 && source[right] != visible[index] { right -= 1 }
            guard right >= 0 else { return nil }
            if index == end - 1 { last = right }
        }
        return first == right && left == last && last - first + 1 == selected.count ? first..<(last + 1) : nil
    }

    /** The review displays a flattened diff. Match the Host's hunk and line numbers before converting to UTF-16 offsets. */
    public static func diffAnchor(_ detail: NativeJSON, scope: String, turn: String?, root: String, path: String,
                                  selection: PhoneLineSelection) -> NativeJSON? {
        guard let revision = detail["revision"].string, !revision.isEmpty else { return nil }
        for (hunk, value) in detail["hunks"].array.enumerated() {
            let raws = value["lines"].array
            let lines = raws.compactMap(PhoneReviewLine.init)
            guard raws.count == lines.count,
                  let first = lines.firstIndex(where: { $0.number(on: selection.side) == selection.start }),
                  let last = lines.lastIndex(where: { $0.number(on: selection.side) == selection.end }), first <= last,
                  lines[first...last].allSatisfy(selection.contains) else { continue }
            let texts = raws.map { $0["text"].string ?? "" }
            let text = texts[first...last].joined(separator: "\n")
            let start = texts.prefix(first).reduce(0) { $0 + $1.utf16.count + 1 }
            guard !text.isEmpty, text.utf16.count <= 8000 else { return nil }
            var anchor: [String: NativeJSON] = ["kind": .string("diff"), "scope": .string(scope), "root": .string(root),
                "path": .string(path), "revision": .string(revision), "hunk": .number(Double(hunk)), "text": .string(text),
                "start": .number(Double(start)), "end": .number(Double(start + text.utf16.count))]
            if scope == "turn", let turn { anchor["turnId"] = .string(turn) }
            return .object(anchor)
        }
        return nil
    }
}
