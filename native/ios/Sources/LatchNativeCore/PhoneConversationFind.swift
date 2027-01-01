import Foundation

public struct PhoneConversationMatch: Identifiable, Equatable, Sendable {
    public enum ID: Hashable, Sendable { case message(String), row(turn: String, index: Int) }
    public let id: ID
    public let turnId: String
    public let turnNumber: Int
    public let prompt: Bool
    public let before: String
    public let match: String
    public let after: String
}

public struct PhoneConversationFinder: Sendable {
    private struct Excerpt: Sendable {
        let before: String
        let match: String
        let after: String
    }

    private struct MessageText: Sendable {
        let body: String
        let prompt: Bool
        let words: String
        let lastQuery: String
        let excerpt: Excerpt?
    }

    // Keep the display projections for this sheet, so a streaming frame only has to read the changed text again.
    private var texts: [PhoneConversationMatch.ID: MessageText] = [:]

    public init() {}

    /** One excerpt per matching message in the readable transcript, including the live reply and optionally tool/thinking work. */
    public mutating func find(_ query: String, in turns: [PhoneTurn], includeWork: Bool = false) -> [PhoneConversationMatch] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return [] }
        var matches: [PhoneConversationMatch] = []
        var seen: Set<PhoneConversationMatch.ID> = []
        for (index, turn) in turns.enumerated() {
            for (row, message) in ((turn.user.map { [$0] } ?? []) + turn.replies).enumerated() {
                if Task.isCancelled { return [] }
                let role = message["role"].string
                let prompt = role == "user"
                let isTool = role == "tool"
                guard prompt || role == "assistant" || (includeWork && isTool && !PhoneConversation.openQuestion(message)) else { continue }
                let body: String
                if isTool, let record = PhoneQuestionRecord(asked: message) {
                    body = record.text
                } else if isTool {
                    let cmd = PhoneConversation.commandInfo(message)?.command ?? ""
                    let out = PhoneAnsi.strip(message["tool"]["output"].string ?? message["text"].string ?? "")
                    body = [cmd, out].filter { !$0.isEmpty }.joined(separator: "\n")
                } else {
                    let main = message["text"].string ?? ""
                    let thought = includeWork ? (message["reasoning"].string ?? "") : ""
                    body = thought.isEmpty ? main : (main.isEmpty ? thought : main + "\n" + thought)
                }
                guard !body.isEmpty else { continue }
                let id = message["id"].string.map(PhoneConversationMatch.ID.message) ?? .row(turn: turn.id, index: row)
                seen.insert(id)
                let text = prompt ? PhoneHistory.fold(message)?.rest ?? body : body
                guard let excerpt = search(text, prompt: prompt, id: id, query: query) else { continue }
                matches.append(PhoneConversationMatch(id: id, turnId: turn.id, turnNumber: index + 1, prompt: prompt,
                    before: excerpt.before, match: excerpt.match, after: excerpt.after))
            }
        }
        if texts.count != seen.count { texts = texts.filter { seen.contains($0.key) } }
        return matches
    }

    private mutating func search(_ body: String, prompt: Bool, id: PhoneConversationMatch.ID, query: String) -> Excerpt? {
        let words: String
        if let saved = texts[id], saved.body == body, saved.prompt == prompt {
            if saved.lastQuery == query { return saved.excerpt }
            words = saved.words
        } else {
            words = prompt ? PhoneInputReferences.messageParts(body).map { part in
                switch part { case let .text(text): text; case let .reply(quote): quote.text }
            }.joined(separator: "\n") : PhoneRichText.plainText(body)
        }
        let excerpt = makeExcerpt(words, query: query)
        texts[id] = MessageText(body: body, prompt: prompt, words: words, lastQuery: query, excerpt: excerpt)
        return excerpt
    }

    private func makeExcerpt(_ words: String, query: String) -> Excerpt? {
        guard let range = words.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) else { return nil }
        let start = words.index(range.lowerBound, offsetBy: -36, limitedBy: words.startIndex) ?? words.startIndex
        let end = words.index(range.upperBound, offsetBy: 64, limitedBy: words.endIndex) ?? words.endIndex
        func visible(_ text: Substring) -> String {
            let line = text.map { character in
                switch character { case "\n", "\r", "\r\n", "\t": Character(" "); default: character }
            }
            return PhoneConversation.visible(String(line))
        }
        return Excerpt(before: (start == words.startIndex ? "" : "…") + visible(words[start..<range.lowerBound]),
            match: visible(words[range]), after: visible(words[range.upperBound..<end]) + (end == words.endIndex ? "" : "…"))
    }
}
