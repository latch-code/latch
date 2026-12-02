import Foundation

/// A successful utterance may extend only the unchanged draft where it began.
public struct PhoneDictationDraft {
    private let text: String
    private let before: String
    private let after: String

    public init(_ text: String, after selection: NSRange? = nil) {
        self.text = text
        let end = selection.flatMap { selection -> String.Index? in
            let units = text.utf16, count = units.count
            guard selection.location >= 0, selection.location <= count,
                  selection.length >= 0, selection.length <= count - selection.location else { return nil }
            return String.Index(units.index(units.startIndex, offsetBy: NSMaxRange(selection)), within: text)
        } ?? text.endIndex
        before = String(text[..<end])
        after = String(text[end...])
    }

    public func matches(_ current: String) -> Bool { text.utf8.elementsEqual(current.utf8) }

    public func inserting(_ transcription: String, in current: String) -> (text: String, caret: NSRange)? {
        guard matches(current) else { return nil }
        let words = transcription.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return nil }
        let afterMention = before.last?.isWhitespace == false && before.split(whereSeparator: \.isWhitespace).last?.first == "@"
        let gapBefore = afterMention ? " " : Self.gap(before.last, words.first)
        let gapAfter = Self.gap(words.last, after.first)
        let inserted = before + gapBefore + words
        return (inserted + gapAfter + after, NSRange(location: inserted.utf16.count, length: 0))
    }

    private static func gap(_ before: Character?, _ after: Character?) -> String {
        guard let before, let after, !before.isWhitespace, !after.isWhitespace else { return "" }
        if after == "@" { return " " }
        func word(_ character: Character) -> Bool {
            String(character).range(of: "[\\p{Latin}\\p{Nd}]", options: .regularExpression) != nil
        }
        return word(before) && word(after) ? " " : ""
    }
}
