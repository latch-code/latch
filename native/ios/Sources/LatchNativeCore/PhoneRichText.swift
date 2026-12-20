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
    public static let limit = 200_000
    /** The web's `MAX_TREE_DEPTH` counts nodes; this counts containers on a line, which a far shallower tree exceeds first. */
    static let maxNesting = 24

    /** Text with inline formatting joined back together, as read for search and reply citations. */
    static func plainText(_ body: String) -> String {
        guard let blocks = blocks(body) else { return body }
        return blocks.map { block in
            switch block {
            case let .text(line): return String(line.content.characters)
            case let .code(_, text, _, _, _): return text
            case let .table(table): return ([table.header] + table.rows).map { row in row.map { String($0.characters) }.joined(separator: "\t") }.joined(separator: "\n")
            case let .image(_, alt, _, _): return alt
            case .rule: return ""
            }
        }.joined(separator: "\n")
    }

    public static func blocks(_ text: String) -> [PhoneRichBlock]? {
        guard text.utf8.count <= limit, nesting(text) <= maxNesting else { return nil }
        let source = mathFences(text)
        let diagramLines = source.range(of: "mermaid", options: .caseInsensitive) == nil ? [] :
            source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        guard var parsed = parse(source, diagramLines: diagramLines, positions: !diagramLines.isEmpty, cutLines: nil) else { return nil }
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
        guard tailSafe(bytes, from: max(0, clean - 1)) else { return PhoneRichStream(text: text, blocks: blocks(text)) }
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
        guard let parsed = parse(tail, diagramLines: diagramLines, positions: true, cutLines: lines) else {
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
    private static func parse(_ source: String, diagramLines: [Substring], positions: Bool, cutLines: [Substring]?) -> Parsed? {
        let options = AttributedString.MarkdownParsingOptions(allowsExtendedAttributes: false, interpretedSyntax: .full,
            failurePolicy: .returnPartiallyParsedIfPossible, appliesSourcePositionAttributes: positions)
        guard let parsed = try? AttributedString(markdown: source, options: options) else { return nil }
        // Positions asked for only to find cuts leave the runs as a parse without them has them.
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
