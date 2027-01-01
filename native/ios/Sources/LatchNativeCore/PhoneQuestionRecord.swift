import Foundation

/**
 * Questions of an agent's in reading order, as one line that opens to them: those beside a reply, or the one its turn
 * waited for. The web draws both the same way.
 */
public struct PhoneQuestionRecord: Equatable, Sendable {
    public enum Answer: Equatable, Sendable { case given(String), skipped, open([String]) }
    public struct Row: Equatable, Sendable {
        public let title: String
        public let answer: Answer
    }
    public let words: String
    public let rows: [Row]

    /** The questions a reply came with (`Message.suggestedQuestions`), answered or not. */
    public init?(reply message: NativeJSON) {
        let questions = message["suggestedQuestions"].array, result = message["suggestedAnswer"]
        guard !questions.isEmpty else { return nil }
        let answers = result["answers"].array
        words = result["declined"].bool ? Self.skipped : answers.isEmpty ? "查看 \(questions.count) 个问题" : Self.answered(answers.count)
        rows = questions.prefix(10).enumerated().compactMap { index, question in
            guard let title = question["title"].string else { return nil }
            // Paired by ID: a skipped question must not shift the later answers up by one.
            let answer = answers.first { $0["questionId"].string == "q\(index)" }.map { Answer.given(Self.said($0)) }
            let options = question["options"].array.prefix(20).compactMap(\.string).map { PhoneConversation.visible($0) }
            return Row(title: PhoneConversation.visible(title), answer: answer ?? (result == .null ? .open(options) : .skipped))
        }
    }

    /**
     * The row of a question once it was answered (`QuestionResult` in the protocol). Nil while it is open, and when it
     * closed without an answer: that row has words of its own.
     */
    public init?(asked message: NativeJSON) {
        guard message["toolName"].string == "ask_user", message["state"].string == "completed",
              let text = message["text"].string, text.hasPrefix("{\"kind\":\"latch.question-result\"") else { return nil }
        // The Host keeps up to 100,000 characters of a result. One that came cut says only that there was an answer.
        guard let result = PhoneConversation.ToolPayloadCache.decodeJSON(text, maxBytes: 400_000) else {
            words = "已回答提问"; rows = []
            return
        }
        let answers = result["answers"].array.filter { $0["label"].string != nil }
        words = answers.isEmpty || result["declined"].bool ? Self.skipped : Self.answered(answers.count)
        rows = result["declined"].bool ? [] : answers.map {
            Row(title: PhoneConversation.visible($0["label"].string ?? ""), answer: .given(Self.said($0)))
        }
    }

    private static let skipped = "已跳过提问"
    private static func answered(_ count: Int) -> String { "已回答 \(count) 题" }
    private static func said(_ answer: NativeJSON) -> String {
        PhoneConversation.visible((answer["choices"].array.compactMap(\.string) + [answer["other"].string].compactMap { $0 }).joined(separator: "、"))
    }

    /** What a search reads: each question with its answer. */
    public var text: String {
        rows.isEmpty ? words : rows.map { row in
            if case let .given(answer) = row.answer { row.title + "\n" + answer } else { row.title }
        }.joined(separator: "\n")
    }
}
