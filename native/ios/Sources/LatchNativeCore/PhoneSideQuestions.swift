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
