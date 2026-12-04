import Foundation

/** Byte positions keep a reader's earlier page in place when more text arrives. Cuts are always between Characters. */
public struct PhoneTranscriptTextPage {
    public enum Cursor: Equatable, Sendable {
        case first, last, before(Int), after(Int)
    }

    public let text: Substring
    public let earlier: Cursor?
    public let later: Cursor?

    public init(_ source: String, at cursor: Cursor, limit: Int = 16_000) {
        precondition(limit > 0)
        let bytes = source.utf8
        func index(_ offset: Int) -> String.Index? {
            guard offset >= 0, let position = bytes.index(bytes.startIndex, offsetBy: offset, limitedBy: bytes.endIndex)
            else { return nil }
            return String.Index(position, within: source)
        }
        func before(_ end: String.Index) -> Range<String.Index> {
            (source.index(end, offsetBy: -limit, limitedBy: source.startIndex) ?? source.startIndex)..<end
        }
        func after(_ start: String.Index) -> Range<String.Index> {
            start..<(source.index(start, offsetBy: limit, limitedBy: source.endIndex) ?? source.endIndex)
        }
        let range: Range<String.Index>
        switch cursor {
        case .first: range = after(source.startIndex)
        case .last: range = before(source.endIndex)
        case .before(let offset):
            if let end = index(offset), end > source.startIndex { range = before(end) }
            else { range = before(source.endIndex) }
        case .after(let offset):
            if let start = index(offset), start < source.endIndex { range = after(start) }
            else { range = before(source.endIndex) }
        }
        text = source[range]
        earlier = range.lowerBound == source.startIndex ? nil : .before(bytes.distance(from: bytes.startIndex, to: range.lowerBound))
        later = range.upperBound == source.endIndex ? nil : .after(bytes.distance(from: bytes.startIndex, to: range.upperBound))
    }
}
