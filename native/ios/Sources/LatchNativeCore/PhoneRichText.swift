import Foundation

/** How a list item starts: a bullet, its number, or a task's box. */
public enum PhoneRichMarker: Hashable, Sendable {
    case bullet
    case number(Int)
    case task(done: Bool)
}

/** A line of prose: a paragraph, a heading, a list item's first paragraph or a later paragraph of one. */
public struct PhoneRichLine: Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case paragraph
        case heading(Int)
        case item(PhoneRichMarker)
        /** A further paragraph of the list item above, indented with it. */
        case continuation
    }
    public var kind: Kind
    /** How many lists hold it; zero outside any list. */
    public var depth: Int
    /** How many quotes hold it. */
    public var quote: Int
    /** Inline Markdown as Foundation reads it: emphasis, code, strikethrough, links and pictures. */
    public var content: AttributedString
}

public struct PhoneRichTable: Hashable, Sendable {
    public enum Alignment: Hashable, Sendable { case leading, center, trailing }
    public var alignments: [Alignment]
    public var header: [AttributedString]
    public var rows: [[AttributedString]]
    public var quote: Int
}

public enum PhoneRichBlock: Equatable, Sendable {
    case text(PhoneRichLine)
    /** `open` only for a fence still arriving at the end of a reply. */
    case code(language: String?, text: String, open: Bool, depth: Int, quote: Int)
    case table(PhoneRichTable)
    case rule(quote: Int)
    /** A paragraph that is only a local picture; a web address never loads. */
    case image(source: String, alt: String, depth: Int, quote: Int)
}

/**
 * A reply's Markdown as blocks, read by Foundation's GitHub-flavoured parser, under the web's rules
 * (`apps/web/src/MessageContent.tsx`): raw HTML never becomes elements and its words never vanish (a line break breaks
 * the line, a comment says nothing, a disclosure is its words, anything else reads as the HTML it is); a list item that
 * starts with `[ ]` or `[x]` is a task; `$$` blocks are shown as their source, labelled 公式. Text past `limit`, or that
 * nests deeper than the web draws, is nil and is shown plain.
 */
/** A streamed reply's parse that a longer text continues (`PhoneRichText.stream`): the blocks before `cut` are final. */
public struct PhoneRichStream: Sendable {
    public let text: String
    public let blocks: [PhoneRichBlock]?
    /** Bytes of `text` known to hold no token that lets later text change earlier lines. */
    let clean: Int
    /** UTF-8 bytes of `text` that `head` covers; the next parse starts there. */
    public let cut: Int
    let head: [PhoneRichBlock]
    /**
     * How many leading `blocks` lie before the cut: a parse that grows from this one starts with them, the last perhaps
     * marked as a fence still arriving.
     */
    public var settled: Int { head.count }
    let headNesting: Int
    let headFence: PhoneRichText.FenceScan
    init(text: String, blocks: [PhoneRichBlock]?, clean: Int = 0, cut: Int = 0, head: [PhoneRichBlock] = [], headNesting: Int = 0,
         headFence: PhoneRichText.FenceScan = .init()) {
        self.text = text; self.blocks = blocks; self.clean = clean; self.cut = cut
        self.head = head; self.headNesting = headNesting; self.headFence = headFence
    }
}

public enum PhoneRichText {
    public enum Purpose: Sendable { case reply, document }
    public static let limit = 200_000
    /** The web's `MAX_TREE_DEPTH` counts nodes; this counts containers on a line, which a far shallower tree exceeds first. */
    static let maxNesting = 24

    /** Search and quotes may reuse a settled reply. A miss must not fill the cache with live or offscreen text. */
    static func readingBlocks(_ body: String) -> [PhoneRichBlock]? {
        guard body.utf8.count <= limit else { return nil }
        if let entry = PhoneMarkdownCache.cached(body) { return entry.blocks }
        return blocks(body)
    }

    /** Text with inline formatting joined back together, as read for search and reply citations. */
    static func plainText(_ body: String) -> String {
        guard let blocks = readingBlocks(body) else { return body }
        return plainText(blocks)
    }

    /** Only rebuild the legacy projection through a repeated quote's offset, from the same parsed runs. */
    static func plainText(_ blocks: [PhoneRichBlock], legacyThrough: Int? = nil) -> String {
        func words(_ block: PhoneRichBlock) -> String {
            switch block {
            case let .text(line):
                guard legacyThrough != nil else { return String(line.content.characters) }
                return line.content.runs[RecoveredStars.self].map { stars, range in
                    let marker = stars ?? ""
                    return marker + String(line.content[range].characters) + marker
                }.joined()
            case let .code(_, text, _, _, _): return text
            case let .table(table): return ([table.header] + table.rows).map { row in row.map { String($0.characters) }.joined(separator: "\t") }.joined(separator: "\n")
            case let .image(_, alt, _, _): return alt
            case .rule: return ""
            }
        }
        guard let legacyThrough else { return blocks.map(words).joined(separator: "\n") }
        var result = "", length = 0
        for (index, block) in blocks.enumerated() {
            if index > 0 { result.append("\n"); length += 1 }
            let part = words(block)
            result += part; length += part.utf16.count
            if length >= legacyThrough { break }
        }
        return result
    }

    public static func blocks(_ text: String, purpose: Purpose = .reply) -> [PhoneRichBlock]? {
        guard text.utf8.count <= limit else { return nil }
        let input = purpose == .reply && mayHaveCodexDirectives(text) ? normalizeCodexDirectives(text) : text
        let repair = purpose == .reply && mayHaveBracketEmphasis(input)
        if repair, let plain = simpleParagraphs(input) { return plain }
        guard nesting(input) <= maxNesting else { return nil }
        let source = mathFences(input)
        let diagramLines = source.range(of: "mermaid", options: .caseInsensitive) == nil ? [] :
            source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        guard var parsed = parse(source, diagramLines: diagramLines, repair: repair, cutLines: nil) else { return nil }
        markOpenFence(&parsed.blocks, open: fenceOpen(source))
        return parsed.blocks.compactMap(images)
    }

    /**
     * A streamed reply, parsed from where the previous, shorter parse stopped being able to change. A cut sits before a
     * line that Foundation's parse starts a new outermost block on, after a blank line, in the first column, and whose
     * first character can neither continue a list or quote above it nor open HTML: nothing after such a line reaches
     * back. Text that holds a link reference definition, a `$$` formula or a carriage return is parsed whole, since
     * each can change lines above it. The blocks are those `blocks(text)` gives.
     */
    public static func stream(_ text: String, after previous: PhoneRichStream?) -> PhoneRichStream {
        let bytes = text.utf8
        guard bytes.count <= limit else { return PhoneRichStream(text: text, blocks: nil) }
        // Only text that grew from the previous one may reuse it: the line after its cut is what closed the blocks before.
        let grown = previous.map { $0.clean > 0 && bytes.count >= $0.text.utf8.count && bytes.starts(with: $0.text.utf8) } ?? false
        // Only the new bytes, and one before them for a token across the boundary, still need the guard scan.
        var clean = grown ? previous?.clean ?? 0 : 0
        guard !mayHaveCodexDirectives(text), tailSafe(bytes, from: max(0, clean - 1)) else { return PhoneRichStream(text: text, blocks: blocks(text)) }
        clean = bytes.count
        var start = 0, head: [PhoneRichBlock] = [], headNesting = 0, fence = FenceScan()
        if grown, let previous, previous.cut > 0 {
            start = previous.cut; head = previous.head; headNesting = previous.headNesting; fence = previous.headFence
        }
        let tail = String(text[bytes.index(bytes.startIndex, offsetBy: start)...])
        guard max(headNesting, nesting(tail)) <= maxNesting else { return PhoneRichStream(text: text, blocks: nil, clean: clean) }
        let lines = tail.split(separator: "\n", omittingEmptySubsequences: false)
        let diagramLines = tail.range(of: "mermaid", options: .caseInsensitive) == nil ? [] :
            tail.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        guard let parsed = parse(tail, diagramLines: diagramLines, repair: mayHaveBracketEmphasis(tail), cutLines: lines) else {
            return PhoneRichStream(text: text, blocks: blocks(text))
        }
        var tailFence = fence
        for line in lines { tailFence.feed(line) }
        // The carried head already resolved standalone images. Inspect only new paragraphs, once.
        let fresh = parsed.blocks.map { images($0) ?? $0 }
        var all = head + fresh
        markOpenFence(&all, open: tailFence.open != nil)
        guard let cut = parsed.cuts.last else {
            return PhoneRichStream(text: text, blocks: all, clean: clean, cut: start, head: head, headNesting: headNesting, headFence: fence)
        }
        // Everything before the cut is final: its blocks, its deepest nesting and the fence scan at its end.
        var offset = 0
        for line in lines.prefix(cut.line - 1) { offset += line.utf8.count + 1 }
        var nextFence = fence
        for line in lines.prefix(cut.line - 1) { nextFence.feed(line) }
        let headTail = lines.prefix(cut.line - 1).joined(separator: "\n")
        return PhoneRichStream(text: text, blocks: all, clean: clean, cut: start + offset,
            head: head + fresh.prefix(cut.count), headNesting: max(headNesting, nesting(headTail)), headFence: nextFence)
    }

    /** No link reference definition, `$$` or carriage return from `from` on: the tokens that let later text change earlier lines. */
    private static func tailSafe(_ bytes: String.UTF8View, from: Int) -> Bool {
        var previous: UInt8 = 0
        for byte in bytes.dropFirst(from) {
            if byte == 13 || (previous == 36 && byte == 36) || (previous == 93 && byte == 58) { return false }
            previous = byte
        }
        return true
    }

    /** A last code block whose fence never closed is still arriving; a Mermaid fence decides that from its own position. */
    private static func markOpenFence(_ blocks: inout [PhoneRichBlock], open: Bool) {
        if open, let last = blocks.indices.last, case let .code(language, code, _, depth, quote) = blocks[last], language?.lowercased() != "mermaid" {
            blocks[last] = .code(language: language, text: code, open: true, depth: depth, quote: quote)
        }
    }

    private struct Parsed {
        var blocks: [PhoneRichBlock]
        /** Lines (1-based) a cut may precede, with how many blocks came before each. */
        var cuts: [(line: Int, count: Int)] = []
    }

    /** `cutLines`, the source split on line feeds, also collects where a stream may cut. */
    private static func parse(_ source: String, diagramLines: [Substring], repair: Bool, cutLines: [Substring]?) -> Parsed? {
        let positions = cutLines != nil || !diagramLines.isEmpty || repair
        let options = AttributedString.MarkdownParsingOptions(allowsExtendedAttributes: false, interpretedSyntax: .full,
            failurePolicy: .returnPartiallyParsedIfPossible, appliesSourcePositionAttributes: positions)
        guard let parsed = try? AttributedString(markdown: source, options: options) else { return nil }
        // Source positions used only for cuts or emphasis must not fragment the displayed text.
        let strip = positions && diagramLines.isEmpty
        var builder = Builder(), cuts: [(line: Int, count: Int)] = [], outermost: Int?
        for run in parsed.runs {
            var slice = AttributedString(parsed[run.range])
            if strip { slice.markdownSourcePosition = nil }
            let inline = run.inlinePresentationIntent ?? []
            let components = run.presentationIntent?.components ?? []
            if let cutLines, let outer = components.last?.identity, !inline.contains(.blockHTML), outer != outermost {
                if outermost != nil, let position = run.markdownSourcePosition, position.startColumn == 1,
                   cutBefore(position.startLine, in: cutLines) {
                    builder.close()
                    cuts.append((position.startLine, builder.blocks.count))
                }
                outermost = outer
            }
            let quote = components.filter { $0.kind == .blockQuote }.count
            let depth = components.filter { if case .listItem = $0.kind { return true } else { return false } }.count
            if inline.contains(.blockHTML) {
                builder.html(String(slice.characters), depth: depth, quote: quote)
                continue
            }
            if let table = components.first(where: { if case .table = $0.kind { return true } else { return false } }) {
                builder.tableRun(slice, components: components, table: table, quote: quote)
                continue
            }
            guard let leaf = components.first else { continue }
            if repair, leaf.kind == .paragraph, inline.isEmpty, run.link == nil, run.imageURL == nil,
               let position = run.markdownSourcePosition, position.startLine == position.endLine {
                if slice.characters.contains("*"), let range = Range<String.Index>(position, in: source),
                   source[..<range.lowerBound].last != ">", source[range.upperBound...].first != "<",
                   source[range].utf8.elementsEqual(String(slice.characters).utf8),
                   let repaired = bracketEmphasis(source[range], attributes: run.attributes) {
                    slice = repaired
                    if strip { slice.markdownSourcePosition = nil }
                }
            }
            switch leaf.kind {
            case let .codeBlock(language):
                let name = language?.split(whereSeparator: \.isWhitespace).first.map(String.init)
                let open = name?.lowercased() == "mermaid" && !closedDiagramFence(run.markdownSourcePosition, in: diagramLines)
                builder.code(String(slice.characters), language: name, identity: leaf.identity, depth: depth, quote: quote, open: open)
            case .thematicBreak:
                builder.rule(identity: leaf.identity, quote: quote)
            case let .header(level):
                builder.line(slice, inline: inline, kind: .heading(level), identity: leaf.identity, item: nil, depth: depth, quote: quote)
            default:
                let item = components.first { if case .listItem = $0.kind { return true } else { return false } }
                var marker: PhoneRichMarker?
                if let item, case let .listItem(ordinal) = item.kind {
                    // The nearest list decides: a bullet list inside a numbered item still has bullets.
                    let nearest = components.first { $0.kind == .unorderedList || $0.kind == .orderedList }
                    marker = nearest?.kind == .orderedList ? .number(ordinal) : .bullet
                }
                builder.line(slice, inline: inline, kind: .paragraph, identity: leaf.identity, item: item.map { ($0.identity, marker ?? .bullet) }, depth: depth, quote: quote)
            }
        }
        return Parsed(blocks: builder.finish(), cuts: cuts)
    }

    private static let openBrackets = "（【〔〖"
    private static let closeBrackets = "）】〕〗"
    private static let bracketBoundary = try! NSRegularExpression(pattern: #"\*[\#(openBrackets)]|[\#(closeBrackets)]\*"#)

    static func mayHaveBracketEmphasis(_ source: String) -> Bool {
        source.utf8.contains(42) && firstMatchRange(bracketBoundary, in: source) != nil
    }

    /** Only the stars we recovered were visible in replies quoted before bracket support. */
    private enum RecoveredStars: AttributedStringKey {
        static let name = "LatchRecoveredStars"
        typealias Value = String
    }

    /** Only single-line prose separated by blank lines. Any other Markdown syntax goes through Foundation. */
    private static func simpleParagraphs(_ source: String) -> [PhoneRichBlock]? {
        // The only ASCII allowed is letters, digits, spaces, LF and the emphasis markers.
        guard source.unicodeScalars.allSatisfy({ scalar in
            switch scalar.value {
            case 0x85, 0x2028, 0x2029, 0xFEFF: false
            case 10, 32, 42, 48...57, 65...90, 97...122, 128...: true
            default: false
            }
        }) else { return nil }
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
        var blocks: [PhoneRichBlock] = []
        for (i, line) in lines.enumerated() {
            if !i.isMultiple(of: 2) { guard line.isEmpty else { return nil }; continue }
            guard line.first?.isWhitespace == false, line.last?.isWhitespace == false, !line.hasPrefix("* ") else { return nil }
            var attributes = AttributeContainer()
            attributes.presentationIntent = PresentationIntent(.paragraph, identity: blocks.count + 1)
            let value: AttributedString
            if line.utf8.contains(42) {
                // An asterisk in a combined character (e.g. a keycap) may still consume another delimiter.
                guard !line.contains(where: { $0 != "*" && $0.utf8.contains(42) }),
                      let recovered = bracketEmphasis(line, attributes: attributes) else { return nil }
                value = recovered
            } else {
                value = AttributedString(line, attributes: attributes)
            }
            blocks.append(.text(PhoneRichLine(kind: .paragraph, depth: 0, quote: 0, content: value)))
        }
        return blocks
    }

    /** Foundation leaves both markers literal when a bracket inside the span meets a Han character outside it.
     * Only recover one unambiguous pair. The caller verifies the full original text before modifying the display. */
    private static func bracketEmphasis(_ words: Substring, attributes: AttributeContainer) -> AttributedString? {
        guard let start = words.firstIndex(of: "*"), let end = words.lastIndex(of: "*"), start < end else { return nil }
        let span = words[start...end]
        let strong = span.hasPrefix("**")
        let width = strong ? 2 : 1
        let inner = span.dropFirst(width).dropLast(width)
        guard span.hasSuffix("**") == strong, let first = inner.first, let last = inner.last,
              !first.isWhitespace, !last.isWhitespace, !inner.contains("*"),
              !words.contains(where: { #"\`[]<>$"#.contains($0) }) else { return nil }

        func flanks(_ inside: Character, _ outside: Character?) -> Bool {
            guard let outside, inside.isPunctuation || inside.isSymbol else { return true }
            return outside.isWhitespace || outside.isPunctuation || outside.isSymbol
        }
        let before = words[..<start].last, after = words[span.endIndex...].first
        let opens = openBrackets.contains(first) && before?.unicodeScalars.first?.properties.isUnifiedIdeograph == true
        let closes = closeBrackets.contains(last) && after?.unicodeScalars.first?.properties.isUnifiedIdeograph == true
        guard opens || closes, opens || flanks(first, before), closes || flanks(last, after) else { return nil }
        var emphasis = attributes
        emphasis.inlinePresentationIntent = strong ? .stronglyEmphasized : .emphasized
        emphasis[RecoveredStars.self] = strong ? "**" : "*"
        return AttributedString(words[..<start], attributes: attributes)
            + AttributedString(inner, attributes: emphasis)
            + AttributedString(words[span.endIndex...], attributes: attributes)
    }

    /**
     * Line `number` (1-based) follows a blank line and starts in the first column with a character that cannot continue
     * a list (`-`, `+`, `*`, a digit), a quote (`>`), a table (`|`) or HTML (`<`), and is not indented code.
     */
    private static func cutBefore(_ number: Int, in lines: [Substring]) -> Bool {
        guard number >= 2, number <= lines.count, lines[number - 2].utf8.allSatisfy({ $0 == 32 || $0 == 9 }),
              let first = lines[number - 1].utf8.first else { return false }
        switch first {
        case 32, 9, 45, 43, 42, 62, 124, 60, 48...57: return false
        default: return true
        }
    }

    /** Foundation also emits a code block when a quote/list ends without a closing fence. Only a real delimiter enables drawing. */
    private static func closedDiagramFence(_ position: AttributedString.MarkdownSourcePosition?, in lines: [Substring]) -> Bool {
        guard let position, position.startLine > 0, position.startColumn > 0,
              position.endLine > position.startLine, position.endLine <= lines.count else { return false }
        let opening = lines[position.startLine - 1].utf8.dropFirst(position.startColumn - 1)
        guard let marker = opening.first, marker == 96 || marker == 126 else { return false }
        let length = opening.prefix { $0 == marker }.count
        let closing = lines[position.endLine - 1].utf8.drop { $0 == 32 || $0 == 9 || $0 == 62 }
        let run = closing.prefix { $0 == marker }.count
        return length >= 3 && run >= length && closing.dropFirst(run).allSatisfy { $0 == 32 || $0 == 9 }
    }

    /** A paragraph of nothing but local pictures becomes the pictures; a web picture stays inline as words. */
    private static func images(_ block: PhoneRichBlock) -> PhoneRichBlock? {
        guard case let .text(line) = block, line.kind == .paragraph else { return block }
        var found: (String, String)?
        for run in line.content.runs {
            let words = String(line.content[run.range].characters)
            if let url = run.imageURL {
                guard found == nil, let reference = localReference(url) else { return block }
                found = (reference, words)
            } else if !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return block }
        }
        guard let found else { return block }
        return .image(source: found.0, alt: found.1, depth: line.depth, quote: line.quote)
    }

    /** A picture or link target in the project: a relative or absolute path, or a `file:` URL. Never a web address. */
    public static func localReference(_ url: URL) -> String? {
        let raw = url.absoluteString.removingPercentEncoding ?? url.absoluteString
        if let scheme = url.scheme?.lowercased() {
            guard scheme == "file" else { return nil }
            return url.path.isEmpty ? nil : url.path
        }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("//"), !trimmed.hasPrefix("#"),
              trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F && $0 != "\\" }) else { return nil }
        return trimmed.split(separator: "#", maxSplits: 1).first.map(String.init)
    }

    private static let schemeRegex = try! NSRegularExpression(pattern: #"^[a-z][a-z0-9+.\-]*:"#, options: .caseInsensitive)
    private static let lineSuffixRegex = try! NSRegularExpression(pattern: #":[0-9]+(:[0-9]+)?$"#)
    private static let hashLineRegex = try! NSRegularExpression(pattern: #"^#L[0-9]+(C[0-9]+)?$"#)
    private static let bareStripRegex = try! NSRegularExpression(pattern: #"(#L[0-9]+(C[0-9]+)?|:[0-9]+(:[0-9]+)?)$"#)
    private static let extNameRegex = try! NSRegularExpression(pattern: #"^.+\.[A-Za-z0-9]{1,10}$"#)
    private static let alphaRegex = try! NSRegularExpression(pattern: #"[A-Za-z]"#)
    private static let htmlCommentRegex = try! NSRegularExpression(pattern: #"<!--[\s\S]*?-->"#)
    private static let htmlBrRegex = try! NSRegularExpression(pattern: #"^<br\s*/?>$"#, options: .caseInsensitive)
    private static let htmlDisclosureRegex = try! NSRegularExpression(pattern: #"</?(?:details|summary)(?:\s[^<>]*)?>"#, options: .caseInsensitive)

    private static func firstMatchRange(_ regex: NSRegularExpression, in text: String) -> Range<String.Index>? {
        guard let m = regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) else { return nil }
        return Range(m.range, in: text)
    }

    private static func firstMatchRange(_ regex: NSRegularExpression, in slice: Substring) -> Range<Substring.Index>? {
        let s = String(slice)
        guard let m = regex.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)),
              let r = Range(m.range, in: s) else { return nil }
        let start = slice.index(slice.startIndex, offsetBy: s.distance(from: s.startIndex, to: r.lowerBound))
        let end = slice.index(slice.startIndex, offsetBy: s.distance(from: s.startIndex, to: r.upperBound))
        return start..<end
    }

    private static func replacing(_ regex: NSRegularExpression, in text: String, with replacement: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: replacement)
    }

    /** Inline code worth asking the Host about. Only its positive answer makes this a file in the reply. */
    public static func codeFileCandidate(_ text: String) -> String? {
        guard (3...512).contains(text.utf16.count),
              text.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)
                .union(CharacterSet(charactersIn: #"\"'<>|*?$`{}=;,()[]"#))) == nil,
              !text.hasPrefix("//") else { return nil }
        var path = text
        if text.lowercased().hasPrefix("file:") {
            guard let url = URLComponents(string: text), url.host == nil || url.host == "" || url.host == "localhost" else { return nil }
            path = url.percentEncodedPath + (url.percentEncodedFragment.map { "#" + $0 } ?? "")
        } else if let scheme = firstMatchRange(schemeRegex, in: text) {
            guard let suffix = firstMatchRange(lineSuffixRegex, in: text),
                  text.index(after: suffix.lowerBound) == scheme.upperBound, text[scheme].contains(".") else { return nil }
        }
        if let hash = path.firstIndex(of: "#"), firstMatchRange(hashLineRegex, in: path[hash...]) == nil {
            path = String(path[..<hash])
        }
        path = path.removingPercentEncoding ?? path
        guard path.rangeOfCharacter(from: .controlCharacters) == nil,
              !path.hasSuffix("/") else { return nil }
        let bare = replacing(bareStripRegex, in: path, with: "")
        let name = bare.split(separator: "/").last.map(String.init) ?? ""
        guard firstMatchRange(extNameRegex, in: name) != nil,
              let ext = name.split(separator: ".").last, firstMatchRange(alphaRegex, in: ext) != nil else { return nil }
        return path
    }

    /** Collects deduplicated inline-code file path candidates across parsed blocks (up to 512). */
    public static func fileCandidates(in blocks: [PhoneRichBlock]) -> [String] {
        var paths: [String] = [], seen = Set<Data>()
        func collect(_ value: AttributedString) {
            for run in value.runs {
                guard paths.count < 512 else { return }
                guard run.link == nil, run.imageURL == nil, run.inlinePresentationIntent?.contains(.code) == true,
                      let path = codeFileCandidate(String(value[run.range].characters)),
                      seen.insert(Data(path.utf8)).inserted else { continue }
                paths.append(path)
            }
        }
        for block in blocks {
            if paths.count == 512 { break }
            switch block {
            case let .text(line): collect(line.content)
            case let .table(table):
                for cell in table.header { collect(cell) }
                for row in table.rows { for cell in row { collect(cell) } }
            default: break
            }
        }
        return paths
    }

    /** What a link does when pressed: a web or mail address opens, a project path previews, anything else is words. */
    public enum LinkTarget: Equatable, Sendable { case web(URL), path(String), text }
    public static func linkTarget(_ url: URL) -> LinkTarget {
        switch url.scheme?.lowercased() {
        case "http", "https": return url.host?.isEmpty == false ? .web(url) : .text
        case "mailto": return .web(url)
        case nil, "file": return localReference(url).map(LinkTarget.path) ?? .text
        default: return .text
        }
    }

    /** The deepest run of quote and list markers that opens any line; indentation alone is not nesting. */
    static func nesting(_ text: String) -> Int {
        var deepest = 0
        for line in text.split(separator: "\n", omittingEmptySubsequences: true) {
            var count = 0, rest = Substring(line)
            while true {
                rest = rest.drop { $0 == " " || $0 == "\t" }
                if rest.first == ">" { count += 1; rest = rest.dropFirst(); continue }
                if let first = rest.first, "-*+".contains(first), rest.dropFirst().first == " " { count += 1; rest = rest.dropFirst(2); continue }
                let digits = rest.prefix { $0.isASCII && $0.isNumber }
                if !digits.isEmpty, digits.count <= 9, let mark = rest.dropFirst(digits.count).first, mark == "." || mark == ")",
                   rest.dropFirst(digits.count + 1).first == " " { count += 1; rest = rest.dropFirst(digits.count + 2); continue }
                break
            }
            deepest = max(deepest, count)
            if deepest > maxNesting { break }
        }
        return deepest
    }

    /** Whether the reply ends inside a fence, so its last code block is still arriving. */
    static func fenceOpen(_ text: String) -> Bool {
        var scan = FenceScan()
        for raw in text.split(separator: "\n", omittingEmptySubsequences: false) { scan.feed(raw) }
        return scan.open != nil
    }
    /** `fenceOpen` a line at a time, so a stream can keep the state at its cut. */
    struct FenceScan: Sendable {
        var open: (marker: Character, length: Int)?
        mutating func feed(_ raw: Substring) {
            let line = raw.drop { $0 == " " || $0 == ">" }
            guard let first = line.first, first == "`" || first == "~" else { return }
            let run = line.prefix { $0 == first }.count
            guard run >= 3 else { return }
            if let fence = open {
                if fence.marker == first, run >= fence.length, line.dropFirst(run).allSatisfy(\.isWhitespace) { open = nil }
            } else if first == "~" || !line.dropFirst(run).contains("`") { open = (first, run) }
        }
    }

    /** `$$` on a line of its own, outside fences, opens and closes a formula: shown as a fenced block labelled math. */
    static func mathFences(_ text: String) -> String {
        guard text.contains("$$") else { return text }
        var lines = text.components(separatedBy: "\n"), fence: (Character, Int)?, mathOpen: Int?
        for index in lines.indices {
            let line = lines[index].drop { $0 == " " }
            if let first = line.first, first == "`" || first == "~", mathOpen == nil {
                let run = line.prefix { $0 == first }.count
                if run >= 3 {
                    if let open = fence { if open.0 == first, run >= open.1 { fence = nil } } else { fence = (first, run) }
                    continue
                }
            }
            guard fence == nil, line.trimmingCharacters(in: .whitespaces) == "$$" else { continue }
            if let open = mathOpen { lines[open] = "```math"; lines[index] = "```"; mathOpen = nil } else { mathOpen = index }
        }
        return lines.joined(separator: "\n")
    }

    private static let codexDirectiveHint = try! NSRegularExpression(
        pattern: #"::(?:browser-complete|code-comment)\b|:(?:codex-file-citation|codex-followup)\b"#
    )
    private static let codexBlockPrefix = try! NSRegularExpression(
        pattern: #"^ {0,3}::(browser-complete|code-comment)(?=$|[ \t\[{])"#
    )

    static func mayHaveCodexDirectives(_ text: String) -> Bool {
        text.utf8.contains(58) && firstMatchRange(codexDirectiveHint, in: text) != nil
    }

    private static func escapeDirectiveMarkdown(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        for ch in text {
            if ch == "\n" || ch == "\r" {
                out.append(" ")
            } else if #"\*_`[]<>~#"#.contains(ch) {
                out.append("\\")
                out.append(ch)
            } else {
                out.append(ch)
            }
        }
        return out
    }

    private static func parseBracketLabel(_ text: String, from start: String.Index) -> (String, String.Index)? {
        guard start < text.endIndex, text[start] == "[" else { return nil }
        var i = text.index(after: start)
        var out = ""
        var count = 0
        while i < text.endIndex && count < 512 {
            let ch = text[i]
            if ch == "\n" || ch == "\r" || ch == "[" { return nil }
            if ch == "\\" {
                let next = text.index(after: i)
                guard next < text.endIndex, text[next] != "\n", text[next] != "\r" else { return nil }
                out.append(text[next])
                i = text.index(after: next)
                count += 1
                continue
            }
            if ch == "]" { return (out, text.index(after: i)) }
            out.append(ch)
            i = text.index(after: i)
            count += 1
        }
        return nil
    }

    private static func parseAttributeBlock(_ text: String, from start: String.Index) -> ([String: String], String.Index)? {
        guard start < text.endIndex, text[start] == "{" else { return nil }
        var i = text.index(after: start)
        var attrs: [String: String] = [:]
        var scanned = 0
        func isKeyChar(_ ch: Character, first: Bool) -> Bool {
            guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
            let v = scalar.value
            if (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) || v == 0x5F { return true }
            return !first && ((0x30...0x39).contains(v) || v == 0x2D)
        }
        while i < text.endIndex && scanned < 4096 {
            while i < text.endIndex && (text[i] == " " || text[i] == "\t" || text[i] == ",") {
                i = text.index(after: i); scanned += 1
            }
            guard i < text.endIndex else { return nil }
            if text[i] == "}" { return (attrs, text.index(after: i)) }
            if text[i] == "\n" || text[i] == "\r" || attrs.count >= 16 { return nil }
            guard isKeyChar(text[i], first: true) else { return nil }
            let keyStart = i
            i = text.index(after: i); scanned += 1
            var keyLen = 1
            while i < text.endIndex && keyLen < 32 && isKeyChar(text[i], first: false) {
                i = text.index(after: i); scanned += 1; keyLen += 1
            }
            let key = String(text[keyStart..<i])
            while i < text.endIndex && (text[i] == " " || text[i] == "\t") {
                i = text.index(after: i); scanned += 1
            }
            guard i < text.endIndex else { return nil }
            var value = ""
            if text[i] == "=" {
                i = text.index(after: i); scanned += 1
                while i < text.endIndex && (text[i] == " " || text[i] == "\t") {
                    i = text.index(after: i); scanned += 1
                }
                guard i < text.endIndex else { return nil }
                if text[i] == "\"" || text[i] == "'" {
                    let quote = text[i]
                    i = text.index(after: i); scanned += 1
                    var closed = false
                    while i < text.endIndex && scanned < 4096 {
                        let ch = text[i]
                        if ch == "\n" || ch == "\r" { return nil }
                        if ch == "\\" {
                            let next = text.index(after: i)
                            guard next < text.endIndex, text[next] != "\n", text[next] != "\r" else { return nil }
                            let esc = text[next]
                            if esc == "n" { value.append("\n") }
                            else if esc == "t" { value.append("\t") }
                            else if esc != "r" { value.append(esc) }
                            i = text.index(after: next); scanned += 2
                            continue
                        }
                        if ch == quote { i = text.index(after: i); scanned += 1; closed = true; break }
                        value.append(ch); i = text.index(after: i); scanned += 1
                    }
                    guard closed else { return nil }
                } else {
                    let valStart = i
                    while i < text.endIndex && scanned < 4096 {
                        let ch = text[i]
                        if ch == " " || ch == "\t" || ch == "," || ch == "}" { break }
                        if ch == "\n" || ch == "\r" || ch == "\"" || ch == "'" || ch == "{" || ch == "<" || ch == ">" { return nil }
                        i = text.index(after: i); scanned += 1
                    }
                    guard i > valStart else { return nil }
                    value = String(text[valStart..<i])
                }
                if i < text.endIndex && text[i] != " " && text[i] != "\t" && text[i] != "," && text[i] != "}" { return nil }
            } else if text[i] != " " && text[i] != "\t" && text[i] != "," && text[i] != "}" {
                return nil
            }
            attrs[key] = value
        }
        return nil
    }

    private static func formatCodexFileTarget(_ path: String, start: Int?, end: Int?) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, let start else { return trimmed }
        if firstMatchRange(bareStripRegex, in: trimmed) != nil { return trimmed }
        if let end, end > start { return "\(trimmed)#L\(start)-L\(end)" }
        return "\(trimmed)#L\(start)"
    }

    private static func parsePositiveInt(_ raw: String?) -> Int? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.count <= 8, trimmed.allSatisfy({ $0.isASCII && $0.isNumber }),
              let value = Int(trimmed), value >= 1, value <= 10_000_000 else { return nil }
        return value
    }

    private static func codexBlockReplacement(_ line: String) -> String? {
        guard let match = codexBlockPrefix.firstMatch(in: line, range: NSRange(location: 0, length: (line as NSString).length)),
              let fullRange = Range(match.range, in: line),
              let nameRange = Range(match.range(at: 1), in: line) else { return nil }
        let name = String(line[nameRange])
        var at = fullRange.upperBound
        var label: String?
        if at < line.endIndex && line[at] == "[" {
            guard let parsed = parseBracketLabel(line, from: at) else { return nil }
            let trimmed = parsed.0.trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty { label = trimmed }
            at = parsed.1
        }
        var attrs: [String: String]?
        if at < line.endIndex && line[at] == "{" {
            guard let parsed = parseAttributeBlock(line, from: at) else { return nil }
            attrs = parsed.0
            at = parsed.1
        }
        guard line[at...].allSatisfy({ $0 == " " || $0 == "\t" }) else { return nil }
        if name == "browser-complete" {
            let title = attrs?["title"]?.trimmingCharacters(in: .whitespaces)
            let shown = (title?.isEmpty == false ? title! : label) ?? "Browser step finished"
            return "> \(escapeDirectiveMarkdown(shown))"
        }
        guard let attrs else { return nil }
        let rawTitle = attrs["title"]?.trimmingCharacters(in: .whitespaces)
        let title = rawTitle?.isEmpty == false ? rawTitle : label
        let rawBody = attrs["body"]?.trimmingCharacters(in: .whitespaces)
        let body = rawBody?.isEmpty == false ? rawBody : nil
        guard title != nil || body != nil else { return nil }
        var headParts: [String] = []
        if let rawP = attrs["priority"]?.trimmingCharacters(in: .whitespaces).uppercased() {
            let digit = rawP.hasPrefix("P") ? String(rawP.dropFirst()) : rawP
            if ["0", "1", "2", "3"].contains(digit),
               !(title?.range(of: #"^\[?P[0-3]\]?\b"#, options: [.regularExpression, .caseInsensitive]) != nil) {
                headParts.append("[P\(digit)]")
            }
        }
        if let title { headParts.append(title) }
        let file = (attrs["file"] ?? attrs["path"])?.trimmingCharacters(in: .whitespaces)
        let start = parsePositiveInt(attrs["start"] ?? attrs["line"])
        let rawEnd = parsePositiveInt(attrs["end"])
        let end = (start != nil && rawEnd != nil && rawEnd! >= start!) ? rawEnd : nil
        let location = file?.isEmpty == false ? formatCodexFileTarget(file!, start: start, end: end) : nil
        let head = headParts.joined(separator: " ")
        let joined = [head, body].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " — ")
        let summary = location != nil && !joined.isEmpty ? "\(joined) (\(location!))" : (!joined.isEmpty ? joined : (location ?? ""))
        return "> \(escapeDirectiveMarkdown(summary))"
    }

    private static func replaceCodexInlineInChunk(_ chunk: String) -> String {
        guard chunk.contains(":codex-") else { return chunk }
        var out = ""
        var cursor = chunk.startIndex
        var searchFrom = chunk.startIndex
        while let hit = chunk.range(of: ":codex-", range: searchFrom..<chunk.endIndex) {
            var colonStart = hit.lowerBound
            if colonStart > chunk.startIndex && chunk[chunk.index(before: colonStart)] == ":" {
                colonStart = chunk.index(before: colonStart)
            }
            let validBefore: Bool = {
                guard colonStart > chunk.startIndex else { return true }
                let prev = chunk[chunk.index(before: colonStart)]
                return !(prev.isASCII && (prev.isLetter || prev.isNumber || prev == "_" || prev == ":" || prev == "-"))
            }()
            var at = colonStart
            var colons = 0
            while at < chunk.endIndex && chunk[at] == ":" { colons += 1; at = chunk.index(after: at) }
            guard validBefore, colons == 1 || colons == 2 else {
                searchFrom = hit.upperBound
                continue
            }
            let isCitation = chunk[at...].hasPrefix("codex-file-citation")
            let isFollowup = !isCitation && chunk[at...].hasPrefix("codex-followup")
            guard isCitation || isFollowup else {
                searchFrom = hit.upperBound
                continue
            }
            at = chunk.index(at, offsetBy: isCitation ? 19 : 14)
            guard at < chunk.endIndex && (chunk[at] == "[" || chunk[at] == "{") else {
                searchFrom = hit.upperBound
                continue
            }
            var label: String?
            if chunk[at] == "[" {
                guard let parsed = parseBracketLabel(chunk, from: at) else { searchFrom = hit.upperBound; continue }
                let trimmed = parsed.0.trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty { label = trimmed }
                at = parsed.1
            }
            var attrs: [String: String]?
            if at < chunk.endIndex && chunk[at] == "{" {
                guard let parsed = parseAttributeBlock(chunk, from: at) else { searchFrom = hit.upperBound; continue }
                attrs = parsed.0
                at = parsed.1
            }
            let replacement: String
            if isCitation {
                let rawPath = (attrs?["path"] ?? attrs?["file"])?.trimmingCharacters(in: .whitespaces)
                guard let rawPath, !rawPath.isEmpty else { searchFrom = hit.upperBound; continue }
                let start = parsePositiveInt(attrs?["start"] ?? attrs?["line"])
                let rawEnd = parsePositiveInt(attrs?["end"])
                let end = (start != nil && rawEnd != nil && rawEnd! >= start!) ? rawEnd : nil
                let target = formatCodexFileTarget(rawPath, start: start, end: end)
                let shown = label ?? target
                if let url = URL(string: target), localReference(url) != nil, !target.contains(")"), !target.contains(" ") {
                    replacement = "[\(escapeDirectiveMarkdown(shown))](\(target))"
                } else {
                    replacement = escapeDirectiveMarkdown(shown)
                }
            } else {
                let prompt = attrs?["prompt"]?.trimmingCharacters(in: .whitespaces)
                let shown = label ?? (prompt?.isEmpty == false ? prompt : nil)
                guard let shown else { searchFrom = hit.upperBound; continue }
                replacement = escapeDirectiveMarkdown(shown)
            }
            out += chunk[cursor..<colonStart]
            out += replacement
            cursor = at
            searchFrom = at
        }
        if cursor == chunk.startIndex { return chunk }
        out += chunk[cursor...]
        return out
    }

    private static func replaceCodexInlineOutsideCode(_ line: String) -> String {
        guard line.contains(":codex-") else { return line }
        var out = ""
        var i = line.startIndex
        while i < line.endIndex {
            guard let tick = line[i...].firstIndex(of: "`") else {
                out += replaceCodexInlineInChunk(String(line[i...]))
                break
            }
            out += replaceCodexInlineInChunk(String(line[i..<tick]))
            var runEnd = tick
            while runEnd < line.endIndex && line[runEnd] == "`" { runEnd = line.index(after: runEnd) }
            let ticks = String(line[tick..<runEnd])
            let escaped = tick > line.startIndex && line[line.index(before: tick)] == "\\"
            if !escaped, let close = line.range(of: ticks, range: runEnd..<line.endIndex) {
                out += line[tick..<close.upperBound]
                i = close.upperBound
            } else {
                out += line[tick..<runEnd]
                i = runEnd
            }
        }
        return out
    }

    /** Rewrites known Codex directives outside fenced and inline code into clean Markdown before Foundation parses. */
    static func normalizeCodexDirectives(_ text: String) -> String {
        var fence = FenceScan()
        let lines = text.components(separatedBy: "\n")
        var out: [String] = []
        out.reserveCapacity(lines.count)
        for index in lines.indices {
            let raw = lines[index]
            let line = raw.hasSuffix("\r") ? String(raw.dropLast()) : raw
            let wasOpen = fence.open != nil
            fence.feed(Substring(line))
            if wasOpen || fence.open != nil {
                out.append(raw)
                continue
            }
            if let block = codexBlockReplacement(line) {
                if let prev = out.last, !prev.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append("") }
                out.append(block)
                if index + 1 < lines.count, !lines[index + 1].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append("") }
            } else {
                out.append(replaceCodexInlineOutsideCode(raw))
            }
        }
        return out.joined(separator: "\n")
    }

    private struct Builder {
        var blocks: [PhoneRichBlock] = []
        /** The block being filled, by its identity in Foundation's parse. */
        var current: Int?
        var tableIdentity: Int?
        var table: PhoneRichTable?
        var cell: (row: Int, column: Int)?
        var startedItems: Set<Int> = []
        var htmlOpen = false
        /** The line being filled, held apart so each run appends in place rather than copying the line. */
        var pending: PhoneRichLine?

        mutating func close() {
            if let pending { blocks.append(.text(pending)) }
            if let table { blocks.append(.table(table)) }
            pending = nil; table = nil; tableIdentity = nil; cell = nil; current = nil; htmlOpen = false
        }
        mutating func code(_ text: String, language: String?, identity: Int, depth: Int, quote: Int, open: Bool = false) {
            if current == identity, case let .code(lang, existing, open, d, q) = blocks.last {
                blocks[blocks.count - 1] = .code(language: lang, text: existing + text, open: open, depth: d, quote: q); return
            }
            close(); current = identity
            var body = text
            if body.hasSuffix("\n") { body.removeLast() }
            blocks.append(.code(language: language, text: body, open: open, depth: depth, quote: quote))
        }
        mutating func rule(identity: Int, quote: Int) {
            guard current != identity else { return }
            close(); current = identity; blocks.append(.rule(quote: quote))
        }
        mutating func line(_ slice: AttributedString, inline: InlinePresentationIntent, kind: PhoneRichLine.Kind, identity: Int,
                           item: (Int, PhoneRichMarker)?, depth: Int, quote: Int) {
            let piece = Self.literal(slice, inline: inline)
            if current == identity, pending != nil { pending!.content += piece; return }
            close(); current = identity
            var shown = kind, content = piece
            if case let (itemId, marker)? = item, case .paragraph = kind {
                if startedItems.insert(itemId).inserted {
                    shown = .item(marker)
                    let words = String(content.characters)
                    if marker == .bullet, let box = ["[ ] ", "[x] ", "[X] "].first(where: words.hasPrefix) {
                        shown = .item(.task(done: box != "[ ] "))
                        content = AttributedString(content[content.characters.index(content.startIndex, offsetBy: 4)...])
                    }
                } else { shown = .continuation }
            }
            pending = PhoneRichLine(kind: shown, depth: depth, quote: quote, content: content)
        }
        mutating func tableRun(_ slice: AttributedString, components: [PresentationIntent.IntentType], table intent: PresentationIntent.IntentType, quote: Int) {
            if tableIdentity != intent.identity {
                close(); tableIdentity = intent.identity
                var alignments: [PhoneRichTable.Alignment] = []
                if case let .table(columns) = intent.kind {
                    alignments = columns.map { $0.alignment == .center ? .center : $0.alignment == .right ? .trailing : .leading }
                }
                table = PhoneRichTable(alignments: alignments, header: Array(repeating: AttributedString(), count: alignments.count), rows: [], quote: quote)
            }
            // Moved out while filled, so the cell appends in place rather than copying the whole table.
            guard var table = self.table.take() else { return }
            var row = 0, column = 0
            for component in components {
                switch component.kind {
                case let .tableCell(index): column = index
                case let .tableRow(index): row = index
                case .tableHeaderRow: row = 0
                default: break
                }
            }
            let width = max(table.alignments.count, column + 1)
            if table.alignments.count < width { table.alignments += Array(repeating: .leading, count: width - table.alignments.count) }
            if row == 0 {
                while table.header.count < width { table.header.append(AttributedString()) }
                table.header[column] += slice
            } else {
                while table.rows.count < row { table.rows.append(Array(repeating: AttributedString(), count: width)) }
                while table.rows[row - 1].count < width { table.rows[row - 1].append(AttributedString()) }
                table.rows[row - 1][column] += slice
            }
            self.table = table
        }
        /**
         * Block HTML by the web's `literalNode`: comments go, a disclosure is its words, any other markup is code. Foundation
         * joins neighbouring HTML blocks into one run, so a line that is only a disclosure tag, a comment or a line break
         * goes on its own, as it would as its own block.
         */
        mutating func html(_ value: String, depth: Int, quote: Int) {
            let withoutComments = PhoneRichText.replacing(PhoneRichText.htmlCommentRegex, in: value, with: "")
            var kept: [String] = [], words: [String] = []
            for raw in withoutComments.components(separatedBy: "\n") {
                let line = raw.trimmingCharacters(in: .whitespaces)
                if line.isEmpty || PhoneRichText.firstMatchRange(PhoneRichText.htmlBrRegex, in: line) != nil { continue }
                let stripped = PhoneRichText.replacing(PhoneRichText.htmlDisclosureRegex, in: line, with: "").trimmingCharacters(in: .whitespaces)
                if stripped.isEmpty { continue }
                kept.append(raw); words.append(stripped)
            }
            guard !kept.isEmpty else { return }
            if !words.contains(where: { $0.contains("<") }) {
                close()
                for paragraph in words { blocks.append(.text(PhoneRichLine(kind: .paragraph, depth: depth, quote: quote, content: AttributedString(paragraph)))) }
                return
            }
            let code = kept.joined(separator: "\n")
            if htmlOpen, case let .code(language, existing, open, d, q) = blocks.last, language == "html" {
                blocks[blocks.count - 1] = .code(language: language, text: existing + "\n" + code, open: open, depth: d, quote: q); return
            }
            close()
            blocks.append(.code(language: "html", text: code, open: false, depth: depth, quote: quote)); htmlOpen = true
        }
        /** Inline HTML reads as its characters, except that a line break breaks the line and a comment says nothing. */
        static func literal(_ slice: AttributedString, inline: InlinePresentationIntent) -> AttributedString {
            guard inline.contains(.inlineHTML) else { return slice }
            let value = String(slice.characters).trimmingCharacters(in: .whitespaces)
            if value.hasPrefix("<!--") { return AttributedString() }
            if PhoneRichText.firstMatchRange(PhoneRichText.htmlBrRegex, in: value) != nil { return AttributedString("\n") }
            var plain = slice; plain.inlinePresentationIntent = nil
            return plain
        }
        mutating func finish() -> [PhoneRichBlock] { close(); return blocks }
    }
}

/**
 * Bounded, thread-safe settled Markdown parse cache shared by pre-warmers and views.
 *
 * Keys by compact `(utf8Count, FNV-1a 64)` fingerprint with exact UTF-8 verification on hit so hot lookups never
 * bridge large reply bodies to `NSString`. Pre-warming runs off the caller's actor so earlier history pages and
 * newly settled turns arrive already parsed before `LazyVStack` materializes them.
 */
public enum PhoneMarkdownCache {
    public struct Entry: Sendable {
        public let text: String
        public let blocks: [PhoneRichBlock]?
        public let fileCandidates: [String]
        public init(text: String, blocks: [PhoneRichBlock]?, fileCandidates: [String]) {
            self.text = text; self.blocks = blocks; self.fileCandidates = fileCandidates
        }
    }

    private final class Box: NSObject {
        let entry: Entry
        init(_ entry: Entry) { self.entry = entry }
    }

    private final class Store: @unchecked Sendable {
        let cache: NSCache<NSString, Box> = {
            let store = NSCache<NSString, Box>()
            store.countLimit = 256
            store.totalCostLimit = 12_000_000
            return store
        }()
        let lock = NSLock()
        var generation: UInt64 = 0
        var inFlight: [String: Task<Entry, Never>] = [:]
        var hits = 0
        var misses = 0
        var prewarmed = 0
    }

    private static let store = Store()

    public static func fingerprint(_ text: String) -> (hash: UInt64, utf8Count: Int) {
        (PhoneConversation.fnv1a64(text), text.utf8.count)
    }

    private static func cacheKey(_ text: String) -> (key: String, bytes: Int) {
        let fp = fingerprint(text)
        return ("\(fp.utf8Count):\(fp.hash)", fp.utf8Count)
    }

    private static func makeEntry(_ text: String, blocks: [PhoneRichBlock]?, fileCandidates: [String]? = nil) -> Entry {
        let candidates: [String]
        if let fileCandidates {
            candidates = fileCandidates
        } else if let blocks, text.utf8.contains(0x60) {
            candidates = PhoneRichText.fileCandidates(in: blocks)
        } else {
            candidates = []
        }
        return Entry(text: text, blocks: blocks, fileCandidates: candidates)
    }

    package static var stats: (hits: Int, misses: Int, prewarmed: Int) {
        store.lock.withLock { (store.hits, store.misses, store.prewarmed) }
    }

    package static func resetStats() {
        store.lock.withLock { store.hits = 0; store.misses = 0; store.prewarmed = 0 }
    }

    public static func clear() {
        let pending = store.lock.withLock { () -> [Task<Entry, Never>] in
            store.generation &+= 1
            let tasks = Array(store.inFlight.values)
            store.inFlight.removeAll()
            return tasks
        }
        for task in pending { task.cancel() }
        store.cache.removeAllObjects()
    }

    /** O(1) settled cache probe without parsing. */
    public static func cached(_ text: String) -> Entry? {
        let (key, _) = cacheKey(text)
        guard let box = store.cache.object(forKey: key as NSString),
              box.entry.text.utf8.elementsEqual(text.utf8) else { return nil }
        store.lock.withLock { store.hits += 1 }
        return box.entry
    }

    public static func store(_ text: String, blocks: [PhoneRichBlock]?, fileCandidates: [String]? = nil) {
        let (key, bytes) = cacheKey(text)
        let entry = makeEntry(text, blocks: blocks, fileCandidates: fileCandidates)
        store.cache.setObject(Box(entry), forKey: key as NSString, cost: max(1, bytes))
    }

    /** Looks up a settled parse or parses synchronously (caller enforces inline size threshold). */
    public static func parseSync(_ text: String, storeResult: Bool = true) -> Entry {
        if storeResult, let hit = cached(text) { return hit }
        store.lock.withLock { store.misses += 1 }
        let entry = makeEntry(text, blocks: PhoneRichText.blocks(text))
        if storeResult {
            let (key, bytes) = cacheKey(text)
            store.cache.setObject(Box(entry), forKey: key as NSString, cost: max(1, bytes))
        }
        return entry
    }

    /** Parses a settled reply off the caller's actor, coalescing duplicate in-flight work for the same text. */
    public static func parseAsync(_ text: String, storeResult: Bool = true) async -> Entry {
        if storeResult, let hit = cached(text) { return hit }
        let (key, bytes) = cacheKey(text)
        let (generation, existing, shouldShare) = store.lock.withLock { () -> (UInt64, Task<Entry, Never>?, Bool) in
            let gen = store.generation
            if storeResult, let task = store.inFlight[key] {
                return (gen, task, false)
            }
            return (gen, nil, storeResult && store.inFlight.count < 16)
        }
        if let existing {
            let result = await existing.value
            if result.text.utf8.elementsEqual(text.utf8) { return result }
        }
        let task = Task.detached(priority: .userInitiated) {
            Self.makeEntry(text, blocks: PhoneRichText.blocks(text))
        }
        if shouldShare {
            store.lock.withLock {
                if store.generation == generation, store.inFlight[key] == nil {
                    store.inFlight[key] = task
                }
            }
        }
        let entry = await task.value
        let isCurrent = store.lock.withLock { () -> Bool in
            store.misses += 1
            let current = store.generation == generation
            if current && shouldShare { store.inFlight[key] = nil }
            return current
        }
        if isCurrent && storeResult && !Task.isCancelled {
            store.cache.setObject(Box(entry), forKey: key as NSString, cost: max(1, bytes))
        }
        return entry
    }

    /**
     * Pre-warms uncached settled Markdown replies off the calling actor (returning once installed).
     * Cancels cleanly and discards stale results if `clear()` runs mid-batch.
     */
    @discardableResult
    public static func prewarm(texts: [String], priority: TaskPriority = .utility) async -> Int {
        guard !texts.isEmpty else { return 0 }
        let generation = store.lock.withLock { store.generation }
        var todo: [(text: String, key: String, bytes: Int)] = []
        todo.reserveCapacity(texts.count)
        var seen = Set<String>()
        for text in texts where !text.isEmpty && text.utf8.count <= PhoneRichText.limit {
            let (key, bytes) = cacheKey(text)
            if let hit = store.cache.object(forKey: key as NSString), hit.entry.text.utf8.elementsEqual(text.utf8) { continue }
            if seen.insert(key).inserted { todo.append((text, key, bytes)) }
        }
        guard !todo.isEmpty else { return 0 }
        let batch = todo
        let parsed = await Task.detached(priority: priority) { () -> [(key: String, bytes: Int, entry: Entry)] in
            var out: [(String, Int, Entry)] = []
            out.reserveCapacity(batch.count)
            for item in batch {
                if Task.isCancelled { break }
                let blocks = PhoneRichText.blocks(item.text)
                out.append((item.key, item.bytes, Self.makeEntry(item.text, blocks: blocks)))
            }
            return out
        }.value
        guard !Task.isCancelled else { return 0 }
        let current = store.lock.withLock { store.generation == generation }
        guard current else { return 0 }
        var installed = 0
        for item in parsed {
            store.cache.setObject(Box(item.entry), forKey: item.key as NSString, cost: max(1, item.bytes))
            installed += 1
        }
        if installed > 0 {
            store.lock.withLock { store.prewarmed += installed }
        }
        return installed
    }

    /** Pre-warms settled assistant Markdown replies from raw history messages (e.g. an earlier-messages page). */
    @discardableResult
    public static func prewarm(messages: [NativeJSON], priority: TaskPriority = .utility) async -> Int {
        let texts = messages.compactMap { message -> String? in
            guard message["role"].string == "assistant",
                  message["state"].string != "streaming",
                  let text = message["text"].string,
                  !text.isEmpty, text.utf8.count <= PhoneRichText.limit else { return nil }
            return text
        }
        return await prewarm(texts: texts, priority: priority)
    }

    /** Pre-warms settled assistant Markdown replies across turns (excluding live streaming replies). */
    @discardableResult
    public static func prewarm(turns: [PhoneTurn], priority: TaskPriority = .utility) async -> Int {
        var texts: [String] = []
        texts.reserveCapacity(turns.count)
        for turn in turns {
            for reply in turn.replies {
                guard reply["role"].string == "assistant",
                      reply["state"].string != "streaming",
                      let text = reply["text"].string,
                      !text.isEmpty, text.utf8.count <= PhoneRichText.limit else { continue }
                texts.append(text)
            }
        }
        return await prewarm(texts: texts, priority: priority)
    }
}
