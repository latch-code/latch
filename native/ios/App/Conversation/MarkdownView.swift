import LatchNativeCore
import SwiftUI
import UIKit

/**
 * An agent's Markdown as the web draws it (`apps/web/src/MessageContent.tsx`, `styles/markdown.css`): headings in three
 * steps, lists with their markers and tasks, quotes behind a bar, a rule, tables that scroll sideways, and code in a
 * card with its language, a copy button and a fold past 18 lines. Prose that runs together stays one selectable text.
 * Web and mail links open when pressed and a project path previews; pictures load only from the project, never the web.
 * A completed Mermaid fence can be viewed as a diagram. Formulas retain their source.
 */
extension EnvironmentValues {
    /** Optional inline mention pills (`@Agent`, `@用户`, `@#session`) rendered inside Markdown prose runs. */
    @Entry var markdownMentionChips: [PromptMentionChip] = []
    /** When true (compact IM soft bubbles), prose hugs intrinsic text width instead of stretching to infinity. */
    @Entry var markdownHugsContent: Bool = false
}

struct MarkdownView: View {
    let text: String
    var streaming = false
    var size: CGFloat = 16
    /** Previews a project file the reply names; without it a path is words. */
    var open: ((String, String?) -> Void)? = nil
    /** Thoughts, as the web draws reasoning: links and pictures stay words, nothing opens from them. */
    var inert = false
    /** The prose's ink; a thought is in the secondary one. */
    var ink: UIColor = .label
    var knownFiles: Set<Data> = []
    var purpose: PhoneRichText.Purpose = .reply
    private var cacheParsedText: Bool { purpose == .reply }
    var allowsFile: ((String) -> Bool)? = nil
    /** A streamed reply's new words come in at an even pace rather than in the Host's 100 ms lumps (`RevealedMarkdown`). */
    var paced = false
    /** Stable owner scope (e.g. session ID) when `open` does not depend on per-file closures, allowing settled pieces to skip redraws. */
    var equatableScope: String? = nil
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL
    @Environment(\.sizeCategory) private var sizeCategory
    @Environment(\.markdownMentionChips) private var mentionChips
    @Environment(\.markdownHugsContent) private var hugsContent
    @Environment(\.conversationScrollActivity) private var scrollActivity
    /** A long reply's last parse, made off the main thread; while it streams, the one before stays shown. */
    @State private var parsed: MarkdownCache.Parse?
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note(streaming ? "markdown.live" : "markdown.settled")
        #endif
        // Only inspect `scrollActivity?.scrolling` on a settled cache miss past the scroll inline limit so cached
        // settled replies register zero `@Observable` dependency on scroll start/stop transitions.
        let cached: MarkdownCache.Parse? = {
            guard cacheParsedText else { return nil }
            if !streaming, let hit = MarkdownCache.cached(text) { return hit }
            let scrolling = !streaming && text.utf8.count > MarkdownCache.scrollingInline && (scrollActivity?.scrolling == true)
            return MarkdownCache.lookup(text, streaming: streaming, scrolling: scrolling)
        }()
        let result = cached ?? parsed.flatMap { prior in
            guard prior.purpose == purpose else { return nil }
            let canGrow = streaming || (paced && prior.streamed)
            return (canGrow ? text.utf8.starts(with: prior.text.utf8) : text.utf8.elementsEqual(prior.text.utf8)) ? prior : nil
        } ?? (cacheParsedText && !streaming ? MarkdownCache.streamed(text) : nil)
        #if LATCH_SCREENS
        let _ = result == nil ? RenderProbe.note(streaming ? "plain.live" : "plain.settled") : ()
        #endif
        content(result)
            // Keyed on compact UTF-8 fingerprint + streaming flag so SwiftUI diffs never bridge or scan long strings.
            .task(id: MarkdownCache.Key(text: text, streaming: streaming, purpose: purpose)) {
                guard !Task.isCancelled else { return }
                if var cached {
                    // An inline tail can be followed by a longer final answer that needs a background parse.
                    // Keep only this reply's own prefix until the full parse arrives.
                    if paced && streaming { cached.streamed = true; parsed = cached }
                    else if parsed?.streamed == true { parsed = nil }
                    return
                }
                // A parse made while streaming reused earlier blocks: the settled cache holds only full parses.
                if !streaming, let parsed, parsed.purpose == purpose, !parsed.streamed, parsed.text.utf8.elementsEqual(text.utf8) {
                    if cacheParsedText { MarkdownCache.store(parsed) }
                    return
                }
                // Incremental tail parsing runs off the main thread in <1 ms; superseded tasks cancel automatically via `.task(id:)`.
                let next = streaming && cacheParsedText ? await MarkdownCache.parseStreaming(text) : await MarkdownCache.parse(text, purpose: purpose)
                guard !Task.isCancelled else { return }
                parsed = next
            }
    }
    @ViewBuilder private func content(_ parse: MarkdownCache.Parse?) -> some View {
        if let parse, let blocks = parse.blocks {
            // The same view settled or streaming, so a reply that ends keeps its pieces (and a code card its fold).
            RevealedMarkdown(text: parse.text, blocks: blocks, precomputedPieces: parse.pieces, settled: parse.settled, pacing: paced && streaming, streaming: streaming,
                size: scaled, style: inlineStyle,
                ink: ink, inert: inert, open: open, allowsFile: allowsFile,
                equatableScope: allowsFile == nil && cacheParsedText ? equatableScope : nil, hugsContent: hugsContent, follow: follow)
        } else if parse != nil {
            VStack(alignment: .leading, spacing: 6) {
                if text.utf8.count <= PhoneRichText.limit { Text("结构过深，按纯文本显示").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                ConversationText(text: text, size: size, ink: ink, cachesSize: !streaming)
            }
        } else {
            // A long reply's first parse is still running: its words, until their layout is ready.
            ConversationText(text: text, size: size, ink: ink, cachesSize: false)
        }
    }
    private var inlineStyle: MarkdownStyle.Links {
        .init(active: !inert, opensFiles: open != nil, knownFiles: streaming ? [] : knownFiles, dark: colorScheme == .dark,
            allowsFile: allowsFile, mentionChips: inert ? [] : mentionChips)
    }
    private var scaled: CGFloat { _ = sizeCategory; return UIFontMetrics(forTextStyle: .body).scaledValue(for: size) }
    private func follow(_ target: PhoneRichText.LinkTarget) {
        switch target {
        case let .web(url): openURL(url)
        case let .path(path) where allowsFile?(path) != false: open?(path, nil)
        default: break
        }
    }
}

/**
 * A parse's pieces. While a reply streams with `pacing`, only the first drawn characters that `RevealClock` has reached
 * are shown, cut from the parse so no Markdown syntax shows; this view alone redraws as the words come in. Nothing waits
 * under Reduce Motion or VoiceOver, or while the app is not on screen, and a reply that settles shows all of it at once.
 */
private struct RevealedMarkdown: View {
    let text: String
    let blocks: [PhoneRichBlock]
    let precomputedPieces: [MarkdownPiece]?
    let settled: Int
    let pacing: Bool
    let streaming: Bool
    let size: CGFloat
    let style: MarkdownStyle.Links
    let ink: UIColor
    let inert: Bool
    let open: ((String, String?) -> Void)?
    let allowsFile: ((String) -> Bool)?
    let equatableScope: String?
    let hugsContent: Bool
    let follow: (PhoneRichText.LinkTarget) -> Void
    @State private var clock = RevealClock()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.scenePhase) private var phase
    @Environment(\.conversationScrollActivity) private var scrollActivity

    private var still: Bool {
        #if LATCH_SCREENS
        if RenderProbe.revealOff { return true }
        #endif
        return !pacing || reduceMotion || voiceOver || phase != .active
            || (scrollActivity?.away == true) || (scrollActivity?.scrolling == true)
    }

    var body: some View {
        #if LATCH_SCREENS
        let _ = pacing ? RenderProbe.note("reveal") : ()
        let probeStart = RenderProbe.now
        #endif
        let pieces: [MarkdownPiece] = {
            if pacing {
                let layout = clock.layout(blocks, settled: settled)
                let shown = clock.started ? layout.pieces(revealing: clock.shown) : layout.pieces
                #if LATCH_SCREENS
                RenderProbe.spent("reveal", since: probeStart)
                clock.check(layout)
                if clock.started && shown != MarkdownPiece.group(PhoneRichReveal.prefix(blocks, units: clock.shown)) {
                    RenderProbe.note("reveal.mismatch")
                }
                #endif
                return shown
            }
            return precomputedPieces ?? MarkdownPiece.group(blocks)
        }()
        #if LATCH_SCREENS
        let _ = StreamBench.observeLayout(clock, text: text, blocks: blocks, streaming: streaming)
        #endif
        VStack(alignment: .leading, spacing: 12) {
            ForEach(pieces) { piece in
                quoted(piece.quote) {
                    MarkdownPieceView(piece: piece, last: piece.id == pieces.last?.id, streaming: streaming, size: size, style: style,
                        ink: ink, inert: inert, open: open, allowsFile: allowsFile, equatableScope: equatableScope, hugsContent: hugsContent, follow: follow).equatable()
                }
                    .padding(.leading, CGFloat(piece.depth) * MarkdownStyle.indent(size))
            }
        }
        .onChange(of: pacing ? text : "", initial: true) { _, _ in
            if pacing { clock.receive(text: text, units: clock.layout(blocks, settled: settled).measure.total, still: still) }
        }
        .onChange(of: still) { _, now in if now { clock.settle() } }
    }

    @ViewBuilder private func quoted<Content: View>(_ depth: Int, @ViewBuilder _ content: () -> Content) -> some View {
        if depth > 0 {
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: 1.5).fill(PhoneTheme.lineStrong).frame(width: 3)
                content().foregroundStyle(PhoneTheme.ink2)
            }.padding(.leading, CGFloat(depth - 1) * 15).fixedSize(horizontal: false, vertical: true)
        } else { content() }
    }
}

/**
 * Display frames for `PhoneRevealPacer`, at most 30 steps a second and only while it is behind; it counts the parse's
 * drawn characters once per arrival, never per frame.
 */
@MainActor @Observable private final class RevealClock {
    private(set) var shown = 0
    private(set) var started = false
    @ObservationIgnored private var pacer = PhoneRevealPacer()
    @ObservationIgnored private var text = ""
    @ObservationIgnored private var link: CADisplayLink?
    @ObservationIgnored private var measured: RevealLayout?

    /** The parse's layout, made once per parse from the one before: a frame reads it again with only the shown count changed. */
    func layout(_ blocks: [PhoneRichBlock], settled: Int) -> RevealLayout {
        if let measured, measured.holds(blocks) { return measured }
        let next = RevealLayout(blocks, settled: settled, after: measured)
        measured = next
        #if LATCH_SCREENS
        unchecked = true
        #endif
        return next
    }

    #if LATCH_SCREENS
    @ObservationIgnored private var unchecked = false
    /** The screens build checks each new layout, once, against one made without the layout before it. */
    func check(_ layout: RevealLayout) {
        guard unchecked else { return }
        unchecked = false
        if layout.kept > 0 { RenderProbe.note("layout.kept") }
        if !layout.matches(RevealLayout(layout.blocks, settled: 0, after: nil)) { RenderProbe.note("layout.mismatch") }
    }
    #endif

    func receive(text: String, units: Int, still: Bool) {
        let continuing = started && text.utf8.starts(with: self.text.utf8)
        self.text = text
        pacer.receive(units, continuing: continuing, at: CACurrentMediaTime())
        if still { pacer.settle() }
        publish()
        if !started { started = true }
        if pacer.caughtUp { stop() } else { start() }
    }

    func settle() { pacer.settle(); publish(); stop() }

    private func publish() {
        guard shown != pacer.shown else { return }
        #if LATCH_SCREENS
        RenderProbe.revealed(pacer.shown - shown)
        #endif
        shown = pacer.shown
    }

    private func start() {
        guard link == nil else { return }
        let next = CADisplayLink(target: RevealTicker(self), selector: #selector(RevealTicker.step(_:)))
        next.preferredFrameRateRange = CAFrameRateRange(minimum: 20, maximum: 30, preferred: 30)
        next.add(to: .main, forMode: .common)
        link = next
    }

    fileprivate func step(_ now: CFTimeInterval) {
        pacer.advance(to: now)
        publish()
        if pacer.caughtUp { stop() }
    }

    private func stop() { link?.invalidate(); link = nil }
}

/** The display link's target: it holds the clock weakly, so a reply that leaves the screen ends its link. */
@MainActor private final class RevealTicker: NSObject {
    weak var clock: RevealClock?
    init(_ clock: RevealClock) { self.clock = clock }
    @objc func step(_ link: CADisplayLink) {
        guard let clock else { link.invalidate(); return }
        clock.step(link.targetTimestamp)
    }
}

/**
 * A scoped reply can retain unchanged earlier pieces when the tail settles. File previews have no such scope:
 * their actions capture the file they belong to, which the piece's words do not show.
 */
private struct MarkdownPieceView: View, Equatable {
    let piece: MarkdownPiece
    let last: Bool
    let streaming: Bool
    let size: CGFloat
    let style: MarkdownStyle.Links
    let ink: UIColor
    let inert: Bool
    let open: ((String, String?) -> Void)?
    let allowsFile: ((String) -> Bool)?
    let equatableScope: String?
    let hugsContent: Bool
    let follow: (PhoneRichText.LinkTarget) -> Void
    nonisolated static func == (a: Self, b: Self) -> Bool {
        let samePresentation = a.streaming == b.streaming || (!a.last && !b.last)
        let reusable = (a.streaming && b.streaming) || (a.equatableScope != nil && a.equatableScope == b.equatableScope && samePresentation)
        return reusable && a.piece == b.piece && a.last == b.last && a.size == b.size && a.style == b.style
            && a.ink.isEqual(b.ink) && a.inert == b.inert && a.hugsContent == b.hugsContent
    }
    var body: some View {
        // The piece still arriving is new every frame: it stays out of the caches that keep settled text drawn.
        let settled = !(streaming && last)
        switch piece.kind {
        case let .prose(lines):
            if !settled && lines.count > 1 {
                // While streaming a multi-paragraph prose block, keep all preceding lines cached (O(1) pointer hit in both
                // ProseCache and ConversationTextSizeCache) and run TextKit 2 layout ONLY on the single active tail line.
                // Once settled, the whole prose run coalesces back into one continuous selectable UITextView.
                let prefixLines = Array(lines.dropLast())
                let tailLine = lines[lines.count - 1]
                let gap = MarkdownStyle.proseGap(after: prefixLines[prefixLines.count - 1], before: tailLine)
                #if LATCH_SCREENS
                let probeStart = RenderProbe.now
                #endif
                let (prefixRich, prefixLinks) = MarkdownStyle.prose(prefixLines, size: size, style: style, ink: ink, cached: true)
                let (tailRich, tailLinks) = MarkdownStyle.prose([tailLine], size: size, style: style, ink: ink, cached: false)
                #if LATCH_SCREENS
                let _ = RenderProbe.spent("prose.live", since: probeStart)
                #endif
                VStack(alignment: .leading, spacing: gap) {
                    if hugsContent {
                        ConversationText(rich: prefixRich, links: prefixLinks, onLink: follow, cachesSize: true)
                        ConversationText(rich: tailRich, links: tailLinks, onLink: follow, cachesSize: false)
                    } else {
                        ConversationText(rich: prefixRich, links: prefixLinks, onLink: follow, cachesSize: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        ConversationText(rich: tailRich, links: tailLinks, onLink: follow, cachesSize: false)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else {
                #if LATCH_SCREENS
                let probeStart = RenderProbe.now
                #endif
                let (rich, links) = MarkdownStyle.prose(lines, size: size, style: style, ink: ink, cached: settled)
                #if LATCH_SCREENS
                let _ = RenderProbe.spent(streaming ? "prose.live" : "prose.settled", since: probeStart)
                #endif
                if hugsContent {
                    ConversationText(rich: rich, links: links, onLink: follow, cachesSize: settled)
                } else {
                    ConversationText(rich: rich, links: links, onLink: follow, cachesSize: settled).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        case let .code(language, code, open):
            if LatchUIParser.isFenceLanguage(language) {
                GenerativeUIFenceView(language: language ?? "latch-ui", source: code, open: open, inert: inert)
            } else if language?.lowercased() == "mermaid", !open, !inert {
                MermaidDiagramView(source: code)
            } else {
                MarkdownCode(code: code, language: language, arriving: open && streaming && last, cached: settled)
            }
        case let .table(table):
            MarkdownTable(table: table, size: size, style: style, onLink: follow, cached: settled)
        case .rule:
            Rectangle().fill(PhoneTheme.line).frame(height: 1).padding(.vertical, 6)
        case let .image(source, alt):
            MarkdownPicture(source: source, alt: alt, open: inert || allowsFile?(source) == false ? nil : open)
        }
    }
}

/**
 * Parsing is cached by compact UTF-8 fingerprint (`PhoneMarkdownCache` + pre-grouped `MarkdownPiece`s): a long
 * transcript redraws often, and a streaming reply changes only its last message.
 * Settled text only: a streamed reply passes through a prefix per tick, and those would evict the replies above it.
 * A streamed prefix is kept apart, with the blocks that can no longer change, so the next prefix parses only its tail.
 */
@MainActor enum MarkdownCache {
    private final class PieceEntry: NSObject {
        let text: String
        let pieces: [MarkdownPiece]?
        init(text: String, pieces: [MarkdownPiece]?) { self.text = text; self.pieces = pieces }
    }
    private static let piecesCache: NSCache<NSString, PieceEntry> = {
        let cache = NSCache<NSString, PieceEntry>(); cache.countLimit = 256; cache.totalCostLimit = 8_000_000; return cache
    }()
    /** The reply and file discovery can need the same parse on the same frame. Only share pending work. */
    private static var parsing: [String: Task<Parse, Never>] = [:]
    private static var window = UUID()
    static func clear() {
        window = UUID()
        parsing.removeAll()
        piecesCache.removeAllObjects()
        PhoneMarkdownCache.clear()
        streams.removeAll()
    }
    private static func fingerprintKey(_ text: String) -> String {
        let fp = PhoneMarkdownCache.fingerprint(text)
        return "\(fp.utf8Count):\(fp.hash)"
    }
    static func cached(_ text: String) -> Parse? {
        guard let entry = PhoneMarkdownCache.cached(text) else { return nil }
        let key = fingerprintKey(text)
        let pieces: [MarkdownPiece]?
        if let hit = piecesCache.object(forKey: key as NSString), hit.text.utf8.elementsEqual(text.utf8) {
            pieces = hit.pieces
        } else {
            let grouped = entry.blocks.map { MarkdownPiece.group($0) }
            piecesCache.setObject(PieceEntry(text: text, pieces: grouped), forKey: key as NSString, cost: max(1, text.utf8.count))
            pieces = grouped
        }
        return Parse(text: text, blocks: entry.blocks, pieces: pieces, fileCandidates: entry.fileCandidates)
    }
    /** The streamed prefixes last parsed here, newest first: a reply, its thoughts and a member's reply can stream at once. */
    private static var streams: [PhoneRichStream] = []
    /** `settled`: a streamed parse's leading blocks that lie before its cut (`PhoneRichStream.settled`). */
    struct Parse: Sendable {
        let text: String
        let blocks: [PhoneRichBlock]?
        var pieces: [MarkdownPiece]? = nil
        var fileCandidates: [String] = []
        var streamed = false
        var settled = 0
        var purpose: PhoneRichText.Purpose = .reply
    }
    struct Key: Equatable {
        let hash: UInt64
        let utf8Count: Int
        let streaming: Bool
        let purpose: PhoneRichText.Purpose
        init(text: String, streaming: Bool, purpose: PhoneRichText.Purpose) {
            self.purpose = purpose
            let fp = PhoneMarkdownCache.fingerprint(text)
            self.hash = fp.hash; self.utf8Count = fp.utf8Count; self.streaming = streaming
        }
    }
    /** Settled cache misses up to 4 KB (1.5 KB while scrolling) parse inline; larger misses parse off MainActor to keep 120 Hz scrolling fluid. */
    private static let inline = 4_096
    static let scrollingInline = 1_536
    private static let streamingInline = 3_000
    /** A parse to draw now: cached, or made here for short text or a streamed tail; nil sends a long one to `parse`. */
    static func lookup(_ text: String, streaming: Bool = false, scrolling: Bool = false) -> Parse? {
        if let hit = cached(text) { return hit }
        let bytes = text.utf8.count
        if streaming {
            if let same = streams.first(where: { $0.text.utf8.count == bytes && $0.text.utf8.elementsEqual(text.utf8) }) {
                return Parse(text: same.text, blocks: same.blocks, streamed: true, settled: same.settled)
            }
            let prior = prior(of: text)
            guard bytes - (prior?.cut ?? 0) <= streamingInline else { return nil }
            #if LATCH_SCREENS
            let begin = DispatchTime.now().uptimeNanoseconds
            #endif
            let next = PhoneRichText.stream(text, after: prior)
            #if LATCH_SCREENS
            RenderProbe.parsed(bytes: bytes - (prior?.cut ?? 0), nanoseconds: DispatchTime.now().uptimeNanoseconds - begin)
            #endif
            remember(next)
            return Parse(text: text, blocks: next.blocks, streamed: true, settled: next.settled)
        }
        guard bytes <= (scrolling ? scrollingInline : inline) else { return nil }
        let entry = PhoneMarkdownCache.parseSync(text, storeResult: true)
        let pieces = entry.blocks.map { MarkdownPiece.group($0) }
        let key = fingerprintKey(text)
        piecesCache.setObject(PieceEntry(text: text, pieces: pieces), forKey: key as NSString, cost: max(1, bytes))
        return Parse(text: text, blocks: entry.blocks, pieces: pieces, fileCandidates: entry.fileCandidates)
    }
    /**
     * A reply that just settled, as its last streamed parse drew it: shown while the full parse runs, so a long reply does
     * not fall back to plain words for a moment. Never stored as the settled parse.
     */
    static func streamed(_ text: String) -> Parse? {
        let bytes = text.utf8.count
        return streams.first { $0.text.utf8.count == bytes && $0.text.utf8.elementsEqual(text.utf8) }.map { Parse(text: $0.text, blocks: $0.blocks, streamed: true, settled: $0.settled) }
    }
    static func store(_ parse: Parse) {
        let pieces = parse.pieces ?? parse.blocks.map { MarkdownPiece.group($0) }
        let candidates = !parse.fileCandidates.isEmpty ? parse.fileCandidates : nil
        PhoneMarkdownCache.store(parse.text, blocks: parse.blocks, fileCandidates: candidates)
        let key = fingerprintKey(parse.text)
        piecesCache.setObject(PieceEntry(text: parse.text, pieces: pieces), forKey: key as NSString, cost: max(1, parse.text.utf8.count))
    }
    /** Installs an already-parsed & pre-grouped background entry without re-running `MarkdownPiece.group` on MainActor. */
    static func installPrepared(text: String, blocks: [PhoneRichBlock]?, pieces: [MarkdownPiece]?, fileCandidates: [String]) {
        if PhoneMarkdownCache.cached(text) == nil {
            PhoneMarkdownCache.store(text, blocks: blocks, fileCandidates: fileCandidates.isEmpty ? nil : fileCandidates)
        }
        let key = fingerprintKey(text)
        if let hit = piecesCache.object(forKey: key as NSString), hit.text.utf8.elementsEqual(text.utf8) { return }
        piecesCache.setObject(PieceEntry(text: text, pieces: pieces), forKey: key as NSString, cost: max(1, text.utf8.count))
    }
    static func parse(_ text: String, purpose: PhoneRichText.Purpose = .reply) async -> Parse {
        let storeResult = purpose == .reply
        let current = window
        let key = fingerprintKey(text)
        if storeResult {
            if let hit = cached(text) { return hit }
            if let task = parsing[key] {
                let result = await task.value
                if result.text.utf8.elementsEqual(text.utf8) { return result }
            }
        }
        #if LATCH_SCREENS
        StreamBench.startedParse(text)
        #endif
        let task = Task.detached(priority: .userInitiated) { () -> Parse in
            let blocks = PhoneRichText.blocks(text, purpose: purpose)
            let pieces = blocks.map { MarkdownPiece.group($0) }
            let candidates = (blocks != nil && text.utf8.contains(0x60)) ? PhoneRichText.fileCandidates(in: blocks!) : []
            return Parse(text: text, blocks: blocks, pieces: pieces, fileCandidates: candidates, purpose: purpose)
        }
        let shared = storeResult && parsing.count < 16
        if shared { parsing[key] = task }
        let parse = await task.value
        if current == window {
            if shared { parsing[key] = nil }
            if storeResult && !Task.isCancelled { store(parse) }
        }
        return parse
    }
    /** A streamed prefix too long to parse here: its tail after the last settled block, off the main thread. */
    static func parseStreaming(_ text: String) async -> Parse {
        let current = window
        let prior = prior(of: text)
        #if LATCH_SCREENS
        let begin = DispatchTime.now().uptimeNanoseconds
        #endif
        let next = await Task.detached(priority: .userInitiated) { PhoneRichText.stream(text, after: prior) }.value
        #if LATCH_SCREENS
        RenderProbe.parsed(bytes: text.utf8.count - (prior?.cut ?? 0), nanoseconds: DispatchTime.now().uptimeNanoseconds - begin)
        #endif
        if current == window && !Task.isCancelled { remember(next) }
        return Parse(text: text, blocks: next.blocks, streamed: true, settled: next.settled)
    }
    /** The parse this text grew from: the whole of its text is the start of this one. */
    private static func prior(of text: String) -> PhoneRichStream? {
        streams.first { $0.cut > 0 && $0.text.utf8.count <= text.utf8.count && text.utf8.starts(with: $0.text.utf8) }
    }
    private static func remember(_ stream: PhoneRichStream) {
        // The prefix this one grew from is spent.
        streams.removeAll { $0.text.utf8.count <= stream.text.utf8.count && stream.text.utf8.starts(with: $0.text.utf8) }
        streams.insert(stream, at: 0)
        if streams.count > 8 { streams.removeLast(streams.count - 8) }
    }
}

/** Blocks as drawn: runs of prose in one quote share a text view; everything else stands alone. */
struct MarkdownPiece: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case prose([PhoneRichLine])
        case code(language: String?, text: String, open: Bool)
        case table(PhoneRichTable)
        case rule
        case image(source: String, alt: String)
    }
    var kind: Kind
    var quote: Int
    var depth: Int
    /**
     * Its kind and how many of that kind came before it. A streamed reply changes its last piece every tick and can turn
     * prose into a table, so neither its words nor its place would keep a code card's fold with that card.
     */
    var id = ""
    fileprivate var tag: String {
        switch kind {
        case .prose: "prose"
        case .code: "code"
        case .table: "table"
        case .rule: "rule"
        case .image: "image"
        }
    }
    static func group(_ blocks: [PhoneRichBlock]) -> [MarkdownPiece] { grouping(blocks[...]).pieces }
    /**
     * The pieces, and for each block the index of the piece it is drawn in. A run of prose lines is collected, then wrapped
     * once. `counts` and `first` carry on from the pieces of the blocks before these: how many of each kind, how many in all.
     */
    static func grouping(_ blocks: ArraySlice<PhoneRichBlock>, counts: [String: Int] = [:], first: Int = 0)
        -> (pieces: [MarkdownPiece], owner: [Int], counts: [String: Int]) {
        var pieces: [MarkdownPiece] = [], owner: [Int] = [], lines: [PhoneRichLine] = [], counts = counts
        owner.reserveCapacity(blocks.count)
        func add(_ kind: Kind, quote: Int, depth: Int) {
            var piece = MarkdownPiece(kind: kind, quote: quote, depth: depth)
            let tag = piece.tag, ordinal = counts[tag, default: 0]
            counts[tag] = ordinal + 1
            piece.id = tag + ":" + String(ordinal)
            pieces.append(piece)
        }
        func flush() {
            guard let first = lines.first else { return }
            add(.prose(lines), quote: first.quote, depth: 0); lines = []
        }
        for block in blocks {
            if case let .text(line) = block {
                if let first = lines.first, first.quote != line.quote { flush() }
                lines.append(line); owner.append(first + pieces.count)
                continue
            }
            flush()
            owner.append(first + pieces.count)
            switch block {
            case .text: break
            case let .code(language, text, open, depth, quote): add(.code(language: language, text: text, open: open), quote: quote, depth: depth)
            case let .table(table): add(.table(table), quote: table.quote, depth: 0)
            case let .rule(quote): add(.rule, quote: quote, depth: 0)
            case let .image(source, alt, depth, quote): add(.image(source: source, alt: alt), quote: quote, depth: depth)
            }
        }
        flush()
        return (pieces, owner, counts)
    }
}

/**
 * One parse measured and grouped once. A reveal frame keeps the pieces before the one it has reached as they are, so they
 * compare equal at once and are not drawn again, and groups only that piece's blocks with the last of them cut: the
 * same pieces as grouping the whole cut parse.
 */
private struct RevealLayout {
    let blocks: [PhoneRichBlock]
    let settled: Int
    let measure: PhoneRichReveal.Measure
    let pieces: [MarkdownPiece]
    /** Leading blocks carried over from the layout before. */
    let kept: Int
    /** Per block, its piece; per piece, its first block; how many pieces of each kind. */
    private let owner: [Int], starts: [Int], counts: [String: Int]

    /**
     * A streamed parse keeps the blocks before its cut, the same storage as in the parse before, so comparing them is
     * quick; blocks after the cut are parsed again and are not compared. Those found equal keep their counts and every
     * piece that ends before the last of them; the rest is measured and grouped.
     */
    init(_ blocks: [PhoneRichBlock], settled: Int, after previous: RevealLayout?) {
        self.blocks = blocks
        self.settled = settled
        var kept = 0
        if let previous {
            let bound = min(settled, previous.settled, blocks.count, previous.blocks.count)
            while kept < bound, blocks[kept] == previous.blocks[kept] { kept += 1 }
        }
        self.kept = kept
        guard let previous, kept > 0 else {
            measure = PhoneRichReveal.Measure(blocks)
            (pieces, owner, counts) = MarkdownPiece.grouping(blocks[...])
            var starts: [Int] = []
            for (index, piece) in owner.enumerated() where piece == starts.count { starts.append(index) }
            self.starts = starts
            return
        }
        // The piece holding the last kept block may go on past it: it is grouped again from its first block.
        let piece = previous.owner[kept - 1], from = previous.starts[piece]
        var counts = previous.counts
        for dropped in previous.pieces[piece...] {
            let left = counts[dropped.tag, default: 0] - 1
            counts[dropped.tag] = left > 0 ? left : nil
        }
        let rest = MarkdownPiece.grouping(blocks[from...], counts: counts, first: piece)
        measure = PhoneRichReveal.Measure(blocks, keeping: kept, of: previous.measure)
        pieces = Array(previous.pieces[..<piece]) + rest.pieces
        owner = Array(previous.owner[..<from]) + rest.owner
        self.counts = rest.counts
        var starts = Array(previous.starts[..<piece])
        for (offset, owner) in rest.owner.enumerated() where owner == starts.count { starts.append(from + offset) }
        self.starts = starts
    }

    #if LATCH_SCREENS
    func matches(_ other: RevealLayout) -> Bool {
        pieces == other.pieces && measure.ends == other.measure.ends && owner == other.owner && starts == other.starts && counts == other.counts
    }
    #endif

    /** The same parse: its blocks are this layout's storage, which the layout keeps alive. */
    func holds(_ other: [PhoneRichBlock]) -> Bool {
        blocks.count == other.count && blocks.withUnsafeBufferPointer { mine in
            other.withUnsafeBufferPointer { $0.baseAddress == mine.baseAddress }
        }
    }

    func pieces(revealing units: Int) -> [MarkdownPiece] {
        let count = measure.reached(units)
        guard count > 0 else { return [] }
        let last = count - 1, piece = owner[last]
        if measure.ends[last] <= units, last + 1 == blocks.count || owner[last + 1] != piece {
            return piece + 1 == pieces.count ? pieces : Array(pieces[...piece])
        }
        let reached = MarkdownPiece.group(measure.prefix(blocks, units: units, from: starts[piece]))
        guard reached.count == 1, var tail = reached.first else { return MarkdownPiece.group(measure.prefix(blocks, units: units)) }
        tail.id = pieces[piece].id
        return Array(pieces[..<piece]) + [tail]
    }
}

/** The web's measures: 20 and 18 for the first two headings, 600 weight, markers in the muted ink, 22 points a level. */
enum MarkdownStyle {
    /** One level of a list: 22 points at the body size, growing with the text so a marker always fits before its words. */
    static func indent(_ size: CGFloat) -> CGFloat { (size * 1.4).rounded() }
    /** Equal by its values and by whether a file filter is set; the filter itself is the reply's own. */
    struct Links: Equatable {
        let active: Bool
        let opensFiles: Bool
        let knownFiles: Set<Data>
        let dark: Bool
        var allowsFile: ((String) -> Bool)? = nil
        var mentionChips: [PromptMentionChip] = []
        static func == (a: Self, b: Self) -> Bool {
            a.active == b.active && a.opensFiles == b.opensFiles && a.knownFiles == b.knownFiles && a.dark == b.dark
                && (a.allowsFile == nil) == (b.allowsFile == nil) && a.mentionChips == b.mentionChips
        }
    }
    private final class ProseCacheEntry: NSObject {
        let lines: [PhoneRichLine]
        let size: CGFloat
        let style: Links
        let ink: UIColor
        let rich: NSAttributedString
        let links: [PhoneRichText.LinkTarget]
        init(lines: [PhoneRichLine], size: CGFloat, style: Links, ink: UIColor, rich: NSAttributedString, links: [PhoneRichText.LinkTarget]) {
            self.lines = lines; self.size = size; self.style = style; self.ink = ink; self.rich = rich; self.links = links
        }
    }
    private nonisolated(unsafe) static let proseCache: NSCache<NSString, ProseCacheEntry> = {
        let cache = NSCache<NSString, ProseCacheEntry>()
        cache.countLimit = 512
        return cache
    }()
    struct TableCell {
        let text: NSAttributedString
        let links: [PhoneRichText.LinkTarget]
        let needsTextView: Bool
    }
    /** Precomputed single-pass table geometry (widths, row heights, cell frames) built off MainActor for O(1) layout. */
    final class FormattedTable: NSObject {
        let header: [TableCell]
        let rows: [[TableCell]]
        let widths: [CGFloat]
        let columnXs: [CGFloat]
        let headerHeight: CGFloat
        let rowHeights: [CGFloat]
        let headerFrames: [CGRect]
        let rowFrames: [[CGRect]]
        let dividerYs: [CGFloat]
        let contentWidth: CGFloat
        let totalHeight: CGFloat
        let accessibilitySummary: String
        init(header: [TableCell], rows: [[TableCell]], widths: [CGFloat]) {
            self.header = header; self.rows = rows; self.widths = widths
            let spacing: CGFloat = 16
            var xs: [CGFloat] = []
            xs.reserveCapacity(widths.count)
            var cursorX: CGFloat = 0
            for (idx, w) in widths.enumerated() {
                if idx > 0 { cursorX += spacing }
                xs.append(cursorX)
                cursorX += w
            }
            self.columnXs = xs
            self.contentWidth = cursorX

            func measureRow(_ cells: [TableCell], topY: CGFloat, vPad: CGFloat) -> (height: CGFloat, frames: [CGRect]) {
                var maxH: CGFloat = 16
                var heights: [CGFloat] = []
                heights.reserveCapacity(cells.count)
                for (col, cell) in cells.enumerated() {
                    let w = col < widths.count ? widths[col] : 64
                    let rect = cell.text.boundingRect(
                        with: CGSize(width: w, height: .greatestFiniteMagnitude),
                        options: [.usesLineFragmentOrigin, .usesFontLeading],
                        context: nil
                    )
                    let h = max(14, ceil(rect.height))
                    heights.append(h)
                    if h > maxH { maxH = h }
                }
                var frames: [CGRect] = []
                frames.reserveCapacity(cells.count)
                for (col, h) in heights.enumerated() {
                    let x = col < xs.count ? xs[col] : 0
                    let w = col < widths.count ? widths[col] : 64
                    frames.append(CGRect(x: x, y: topY + vPad, width: w, height: h))
                }
                return (maxH + vPad * 2, frames)
            }

            let hMeasure = measureRow(header, topY: 0, vPad: 6)
            self.headerHeight = hMeasure.height
            self.headerFrames = hMeasure.frames

            var y = hMeasure.height + 1 // 1 pt strong rule below header
            var rHeights: [CGFloat] = []
            var rFrames: [[CGRect]] = []
            var dividers: [CGFloat] = []
            rHeights.reserveCapacity(rows.count)
            rFrames.reserveCapacity(rows.count)
            dividers.reserveCapacity(max(0, rows.count - 1))
            for (idx, row) in rows.enumerated() {
                let m = measureRow(row, topY: y, vPad: 9)
                rHeights.append(m.height)
                rFrames.append(m.frames)
                y += m.height
                if idx < rows.count - 1 {
                    dividers.append(y)
                    y += 1
                }
            }
            self.rowHeights = rHeights
            self.rowFrames = rFrames
            self.dividerYs = dividers
            self.totalHeight = y

            var summaryParts: [String] = []
            summaryParts.reserveCapacity(1 + rows.count)
            summaryParts.append(header.map { $0.text.string }.joined(separator: "，"))
            for row in rows.prefix(12) {
                summaryParts.append(row.map { $0.text.string }.joined(separator: "，"))
            }
            self.accessibilitySummary = summaryParts.joined(separator: "；")
        }
    }
    private final class TableCacheEntry: NSObject {
        let table: PhoneRichTable
        let size: CGFloat
        let style: Links
        let formatted: FormattedTable
        init(table: PhoneRichTable, size: CGFloat, style: Links, formatted: FormattedTable) {
            self.table = table; self.size = size; self.style = style; self.formatted = formatted
        }
    }
    private nonisolated(unsafe) static let tableCache: NSCache<NSString, TableCacheEntry> = {
        let cache = NSCache<NSString, TableCacheEntry>()
        cache.countLimit = 256
        return cache
    }()
    @MainActor static func clearCache() {
        proseCache.removeAllObjects()
        tableCache.removeAllObjects()
        ConversationTextSizeCache.clear()
        CodeHighlight.clearCache()
    }
    /** Pre-warms prose attributed strings and formatted Markdown table column widths + row geometry off MainActor before scroll materialization. */
    nonisolated static func warmPieces(_ pieces: [MarkdownPiece], bodySize: CGFloat, dark: Bool, knownFiles: Set<Data> = [], displayScale: CGFloat = 2) {
        let style = Links(active: true, opensFiles: true, knownFiles: knownFiles, dark: dark)
        let ink = UIColor.label
        for piece in pieces {
            if Task.isCancelled { return }
            switch piece.kind {
            case let .prose(lines):
                _ = proseCore(lines, size: bodySize, style: style, ink: ink, cached: true, displayScale: displayScale, renderMentions: nil)
            case let .table(table):
                _ = formattedTableCore(table, size: bodySize - 1, style: style, cached: true, displayScale: displayScale, renderMentions: nil)
            default: break
            }
        }
    }
    @MainActor static func formattedTable(_ table: PhoneRichTable, size fontSize: CGFloat, style linksStyle: Links,
                                          cached: Bool = true) -> FormattedTable {
        let scale = UITraitCollection.current.displayScale
        let mentionRenderer: MentionRenderer? = linksStyle.mentionChips.isEmpty ? nil : { words, font, attributes, result in
            appendMentions(words, chips: linksStyle.mentionChips, font: font, dark: linksStyle.dark, displayScale: scale, attributes: attributes, to: result)
        }
        return formattedTableCore(table, size: fontSize, style: linksStyle, cached: cached, displayScale: scale, renderMentions: mentionRenderer)
    }
    private typealias MentionRenderer = (String, UIFont, [NSAttributedString.Key: Any], NSMutableAttributedString) -> Void
    private nonisolated static func formattedTableCore(_ table: PhoneRichTable, size fontSize: CGFloat, style linksStyle: Links,
                                                       cached: Bool, displayScale: CGFloat, renderMentions: MentionRenderer?) -> FormattedTable {
        let cacheKey: NSString? = {
            guard cached, linksStyle.allowsFile == nil else { return nil }
            var hasher = Hasher()
            hasher.combine(table)
            hasher.combine(Int((fontSize * 10).rounded()))
            hasher.combine(linksStyle.active); hasher.combine(linksStyle.opensFiles); hasher.combine(linksStyle.dark)
            hasher.combine(linksStyle.knownFiles.count)
            var filesXor = 0
            for name in linksStyle.knownFiles { filesXor ^= name.hashValue }
            hasher.combine(filesXor)
            hasher.combine(linksStyle.mentionChips)
            return "tbl:\(table.rows.count):\(hasher.finalize())" as NSString
        }()
        if let cacheKey, let hit = tableCache.object(forKey: cacheKey),
           hit.size == fontSize, hit.style == linksStyle, hit.table == table {
            return hit.formatted
        }
        func hasInlineCode(_ attributed: NSAttributedString) -> Bool {
            var found = false
            attributed.enumerateAttribute(.inlineCodeSurface, in: NSRange(location: 0, length: attributed.length)) { value, _, stop in
                if value != nil { found = true; stop.pointee = true }
            }
            return found
        }
        func formatCells(_ cells: [AttributedString], header: Bool) -> [TableCell] {
            let font = UIFont.systemFont(ofSize: fontSize, weight: header ? .semibold : .regular)
            return cells.enumerated().map { column, cell in
                let formatted = inlineCore(cell, font: font, color: header ? PhoneTheme.uiInk : PhoneTheme.uiInk2, style: linksStyle, displayScale: displayScale, renderMentions: renderMentions)
                let text = NSMutableAttributedString(attributedString: formatted.text)
                let align = table.alignments.indices.contains(column) ? table.alignments[column] : .leading
                let paragraph = NSMutableParagraphStyle()
                paragraph.alignment = align == .center ? .center : align == .trailing ? .right : .left
                paragraph.lineSpacing = 3
                text.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: text.length))
                let needsTextView = !formatted.links.isEmpty || hasInlineCode(text)
                return TableCell(text: text, links: formatted.links, needsTextView: needsTextView)
            }
        }
        let header = formatCells(table.header, header: true)
        let rows = table.rows.map { formatCells($0, header: false) }
        let allRows = [header] + rows
        let count = max(table.alignments.count, allRows.map(\.count).max() ?? 0)
        var widths = Array(repeating: fontSize * 4, count: count)
        for row in allRows {
            for (column, cell) in row.enumerated() {
                let width = cell.text.boundingRect(with: CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude),
                    options: [.usesLineFragmentOrigin], context: nil).width
                widths[column] = min(fontSize * 15, max(widths[column], ceil(width) + 2))
            }
        }
        let formatted = FormattedTable(header: header, rows: rows, widths: widths)
        if let cacheKey {
            tableCache.setObject(TableCacheEntry(table: table, size: fontSize, style: linksStyle, formatted: formatted), forKey: cacheKey)
        }
        return formatted
    }
    /** Exact vertical gap between two consecutive prose paragraphs, matching `paragraphStyle.paragraphSpacing`. */
    static func proseGap(after first: PhoneRichLine, before second: PhoneRichLine) -> CGFloat {
        if case .heading = first.kind { return 8 }
        if case .heading = second.kind { return 18 }
        return first.depth > 0 && second.depth > 0 ? 5 : 11
    }
    @MainActor static func prose(_ lines: [PhoneRichLine], size: CGFloat, style linksStyle: Links, ink: UIColor,
                                 cached: Bool = true) -> (NSAttributedString, [PhoneRichText.LinkTarget]) {
        let scale = UITraitCollection.current.displayScale
        let mentionRenderer: MentionRenderer? = linksStyle.mentionChips.isEmpty ? nil : { words, font, attributes, result in
            appendMentions(words, chips: linksStyle.mentionChips, font: font, dark: linksStyle.dark, displayScale: scale, attributes: attributes, to: result)
        }
        return proseCore(lines, size: size, style: linksStyle, ink: ink, cached: cached, displayScale: scale, renderMentions: mentionRenderer)
    }
    private nonisolated static func proseCore(_ lines: [PhoneRichLine], size: CGFloat, style linksStyle: Links, ink: UIColor,
                                              cached: Bool, displayScale: CGFloat, renderMentions: MentionRenderer?) -> (NSAttributedString, [PhoneRichText.LinkTarget]) {
        let cacheKey: NSString? = {
            guard cached, linksStyle.allowsFile == nil else { return nil }
            var hasher = Hasher()
            hasher.combine(lines.count)
            for line in lines { hasher.combine(line) }
            hasher.combine(Int((size * 10).rounded()))
            hasher.combine(linksStyle.active); hasher.combine(linksStyle.opensFiles); hasher.combine(linksStyle.dark)
            hasher.combine(linksStyle.knownFiles.count)
            // Order-independent combine so Set iteration order never causes spurious cache misses.
            var filesXor = 0
            for name in linksStyle.knownFiles { filesXor ^= name.hashValue }
            hasher.combine(filesXor)
            hasher.combine(linksStyle.mentionChips)
            hasher.combine(ink.hash)
            return "\(lines.count):\(hasher.finalize())" as NSString
        }()
        if let cacheKey, let hit = proseCache.object(forKey: cacheKey),
           hit.size == size, hit.style == linksStyle, hit.ink.isEqual(ink), hit.lines == lines {
            return (hit.rich, hit.links)
        }
        let result = NSMutableAttributedString()
        var links: [PhoneRichText.LinkTarget] = []
        let bodyFont = UIFont.systemFont(ofSize: size)
        let h1Font = UIFont.systemFont(ofSize: size + 4, weight: .semibold)
        let h2Font = UIFont.systemFont(ofSize: size + 2, weight: .semibold)
        let h3Font = UIFont.systemFont(ofSize: size, weight: .semibold)
        let headingInk = PhoneTheme.uiInk
        let step = indent(size)
        for (index, line) in lines.enumerated() {
            if index > 0 { result.append(NSAttributedString(string: "\n")) }
            let next = index + 1 < lines.count ? lines[index + 1] : nil
            let font: UIFont
            switch line.kind {
            case let .heading(level): font = level == 1 ? h1Font : level == 2 ? h2Font : h3Font
            default: font = bodyFont
            }
            let style = NSMutableParagraphStyle()
            style.lineHeightMultiple = 1.18
            let inList = line.depth > 0, nextInList = (next?.depth ?? 0) > 0
            style.paragraphSpacing = next == nil ? 0 : { if case .heading = next?.kind { return 18 } else { return inList && nextInList ? 5 : 11 } }()
            if case .heading = line.kind { style.paragraphSpacing = next == nil ? 0 : 8 }
            let body = CGFloat(line.depth) * step
            style.headIndent = body; style.firstLineHeadIndent = body
            let piece = NSMutableAttributedString()
            if case let .item(marker) = line.kind {
                style.firstLineHeadIndent = body - step
                style.tabStops = [NSTextTab(textAlignment: .left, location: body)]
                piece.append(markerText(marker, depth: line.depth, font: font))
                piece.append(NSAttributedString(string: "\t", attributes: [.font: font]))
            }
            let color: UIColor = if case .heading = line.kind { headingInk } else { ink }
            let (words, found) = inlineCore(line.content, font: font, color: color, linkBase: links.count, style: linksStyle, displayScale: displayScale, renderMentions: renderMentions)
            links += found
            piece.append(words)
            piece.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: piece.length))
            result.append(piece)
        }
        if let cacheKey, result.length <= 32_768 {
            proseCache.setObject(ProseCacheEntry(lines: lines, size: size, style: linksStyle, ink: ink, rich: result, links: links), forKey: cacheKey)
        }
        return (result, links)
    }
    private static func markerText(_ marker: PhoneRichMarker, depth: Int, font: UIFont) -> NSAttributedString {
        let muted = PhoneTheme.uiMuted
        switch marker {
        case .bullet:
            let glyph = ["•", "◦", "▪︎"][(max(depth, 1) - 1) % 3]
            return NSAttributedString(string: glyph, attributes: [.font: font, .foregroundColor: muted])
        case let .number(number):
            return NSAttributedString(string: "\(number).", attributes: [.font: UIFont.monospacedDigitSystemFont(ofSize: font.pointSize, weight: .regular), .foregroundColor: muted])
        case let .task(done):
            let configuration = UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.95, weight: .regular)
            let image = UIImage(systemName: done ? "checkmark.square.fill" : "square", withConfiguration: configuration)?
                .withTintColor(done ? PhoneTheme.uiAccent : muted, renderingMode: .alwaysOriginal)
            guard let image else { return NSAttributedString(string: done ? "☑" : "☐", attributes: [.font: font]) }
            let attachment = NSTextAttachment(image: image)
            attachment.bounds = CGRect(x: 0, y: (font.capHeight - image.size.height) / 2, width: image.size.width, height: image.size.height)
            attachment.accessibilityLabel = done ? "已完成" : "未完成"
            return NSAttributedString(attachment: attachment)
        }
    }
    /**
     * Foundation's inline runs in UIKit attributes. A link keeps its words and becomes `latch-link:<n>` into the returned
     * targets; a picture in a sentence is the words 图片 or 外部图片 with its name, opening as its link would.
     */
    typealias Inline = (text: NSAttributedString, links: [PhoneRichText.LinkTarget])
    @MainActor static func inline(_ value: AttributedString, font: UIFont, color: UIColor, linkBase: Int = 0, style: Links) -> Inline {
        let scale = UITraitCollection.current.displayScale
        let mentionRenderer: MentionRenderer? = style.mentionChips.isEmpty ? nil : { words, font, attributes, result in
            appendMentions(words, chips: style.mentionChips, font: font, dark: style.dark, displayScale: scale, attributes: attributes, to: result)
        }
        return inlineCore(value, font: font, color: color, linkBase: linkBase, style: style, displayScale: scale, renderMentions: mentionRenderer)
    }
    private nonisolated static func inlineCore(_ value: AttributedString, font: UIFont, color: UIColor, linkBase: Int = 0, style: Links, displayScale: CGFloat, renderMentions: MentionRenderer?) -> Inline {
        let result = NSMutableAttributedString()
        var links: [PhoneRichText.LinkTarget] = []
        let mono = UIFont.monospacedSystemFont(ofSize: font.pointSize * 0.88, weight: .regular)
        var previousTarget: PhoneRichText.LinkTarget?
        for run in value.runs {
            var words = String(value[run.range].characters)
            let intent = run.inlinePresentationIntent ?? []
            var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
            var traits: UIFontDescriptor.SymbolicTraits = []
            if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            if !traits.isEmpty {
                let weight: UIFont.Weight = traits.contains(.traitBold) ? .semibold : .regular
                var descriptor = UIFont.systemFont(ofSize: font.pointSize, weight: weight).fontDescriptor
                if traits.contains(.traitItalic) { descriptor = descriptor.withSymbolicTraits(.traitItalic) ?? descriptor }
                attributes[.font] = UIFont(descriptor: descriptor, size: font.pointSize)
                if traits.contains(.traitBold) { attributes[.foregroundColor] = PhoneTheme.uiInk }
            }
            if intent.contains(.code) { attributes[.font] = mono }
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            let target: PhoneRichText.LinkTarget? = {
                if let url = run.imageURL {
                    let local = PhoneRichText.localReference(url)
                    let name = words.trimmingCharacters(in: .whitespaces)
                    words = (local == nil ? "外部图片：" : "图片：") + (name.isEmpty ? (url.lastPathComponent.isEmpty ? "图片" : url.lastPathComponent) : name)
                    return PhoneRichText.linkTarget(url)
                }
                if let url = run.link { return PhoneRichText.linkTarget(url) }
                if style.opensFiles, !style.knownFiles.isEmpty, intent.contains(.code),
                   let candidate = PhoneRichText.codeFileCandidate(words), style.knownFiles.contains(Data(candidate.utf8)) { return .path(candidate) }
                return nil
            }()
            let continues: Bool = switch (previousTarget, target) {
            case let (.path(a), .path(b)): a.utf8.elementsEqual(b.utf8)
            case let (.web(a), .web(b)): a == b
            default: false
            }
            var prefix: NSMutableAttributedString?
            var actionable = false
            if style.active, let target {
                switch target {
                case .web:
                    actionable = true
                    attributes[.foregroundColor] = PhoneTheme.accentInk
                    attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
                    attributes[.underlineColor] = PhoneTheme.accentInk.withAlphaComponent(0.55)
                case let .path(path) where style.opensFiles && style.allowsFile?(path) != false:
                    actionable = true
                    if run.link == nil || !intent.contains(.code) { attributes[.font] = font }
                    attributes[.underlineStyle] = NSUnderlineStyle.single.union(.patternDot).rawValue
                    attributes[.underlineColor] = PhoneTheme.uiMuted
                    if !continues {
                        let mark = MarkdownFileMark.attachment(for: path, font: font, dark: style.dark, scale: displayScale)
                        prefix = NSMutableAttributedString(attachment: mark)
                        // The mark and the first letter move onto the next line together.
                        prefix?.append(NSAttributedString(string: "\u{2060}"))
                    }
                default: break
                }
                if actionable {
                    if !continues { links.append(target) }
                    attributes[.link] = URL(string: "latch-link:\(linkBase + links.count - 1)")
                }
            }
            if let prefix {
                let range = NSRange(location: 0, length: prefix.length)
                prefix.addAttribute(.inlineDecoration, value: true, range: range)
                if let link = attributes[.link] { prefix.addAttribute(.link, value: link, range: range) }
                result.append(prefix)
            }
            if intent.contains(.code), target == nil {
                attributes[.inlineCodeSurface] = mono
                // NBSP is sized like a body-text space; only these marked padding characters are omitted when copied.
                let pad = NSAttributedString(string: "\u{00a0}", attributes: [.font: UIFont.systemFont(ofSize: mono.pointSize),
                    .inlineDecoration: true, .inlineCodeSurface: mono])
                result.append(pad)
                appendCode(words, attributes: attributes, to: result)
                result.append(pad)
            } else if target == nil, let renderMentions, words.contains("@") || words.contains("＠") {
                renderMentions(words, font, attributes, result)
            } else {
                result.append(NSAttributedString(string: words, attributes: attributes))
            }
            previousTarget = actionable ? target : nil
        }
        return (result, links)
    }

    /** Renders recognized `@Agent`, `@用户`, and `@#session` tokens inside Markdown prose as native rounded `PromptMentionChip` pills. */
    @MainActor private static func appendMentions(
        _ words: String,
        chips: [PromptMentionChip],
        font: UIFont,
        dark: Bool,
        displayScale: CGFloat,
        attributes: [NSAttributedString.Key: Any],
        to result: NSMutableAttributedString
    ) {
        let matches = PromptMentionDocument.matches(chips, in: words)
        guard !matches.isEmpty else {
            result.append(NSAttributedString(string: words, attributes: attributes))
            return
        }
        let ns = words as NSString
        let traits = UITraitCollection(traitsFrom: [
            UITraitCollection(userInterfaceStyle: dark ? .dark : .light),
            UITraitCollection(displayScale: max(1, displayScale)),
        ])
        var cursor = 0
        for match in matches {
            if match.range.location > cursor {
                let plain = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                result.append(NSAttributedString(string: plain, attributes: attributes))
            }
            let attachment = match.chip.attachment(font: font, traits: traits, maxWidth: 260)
            let token = NSMutableAttributedString(attachment: attachment)
            token.addAttribute(.font, value: font, range: NSRange(location: 0, length: token.length))
            result.append(token)
            cursor = NSMaxRange(match.range)
        }
        if cursor < ns.length {
            result.append(NSAttributedString(string: ns.substring(from: cursor), attributes: attributes))
        }
    }
    private static let longIdentifier = try! NSRegularExpression(pattern: #"\S{20,}"#)
    /** TextKit otherwise sends an entire identifier to the next line and can strand just its leading pad. */
    private static func appendCode(_ words: String, attributes: [NSAttributedString.Key: Any], to result: NSMutableAttributedString) {
        guard words.utf16.count >= 20 else {
            result.append(NSAttributedString(string: words, attributes: attributes))
            return
        }
        var cursor = words.startIndex
        for match in longIdentifier.matches(in: words, range: NSRange(words.startIndex..., in: words)) {
            guard let range = Range(match.range, in: words) else { continue }
            var previous: Character?, uninterrupted = 0
            for index in words[range].indices {
                let char = words[index]
                let natural = previous.map { "._/-".contains($0) || ($0.isLowercase && char.isUppercase) } ?? false
                if uninterrupted >= 14 || (uninterrupted >= 4 && natural) {
                    result.append(NSAttributedString(string: String(words[cursor..<index]), attributes: attributes))
                    var separator = attributes; separator[.inlineDecoration] = true
                    result.append(NSAttributedString(string: "\u{200b}", attributes: separator))
                    cursor = index; uninterrupted = 0
                }
                previous = char; uninterrupted += 1
            }
        }
        result.append(NSAttributedString(string: String(words[cursor...]), attributes: attributes))
    }
}

/** A table: hairline rows, a header at 600 over a stronger rule, no column lines; wider than the column, it scrolls. */
struct MarkdownTable: View {
    let table: PhoneRichTable
    let size: CGFloat
    let style: MarkdownStyle.Links
    let onLink: (PhoneRichText.LinkTarget) -> Void
    /** Off while its rows still arrive: each frame's table is new and stays out of the caches. */
    var cached = true
    var body: some View {
        let fontSize = size - 1
        let layout = MarkdownStyle.formattedTable(table, size: fontSize, style: style, cached: cached)
        MarkdownTableCanvas(layout: layout, onLink: onLink)
            .contextMenu { Button { LocalClipboard.copy(source) } label: { Label("复制表格", systemImage: "doc.on.doc") } }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("表格，可横向滚动")
    }
    private var source: String {
        func line(_ cells: [AttributedString]) -> String { "| " + cells.map { String($0.characters).replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |" }
        let rule = "|" + table.alignments.map { $0 == .center ? ":---:" : $0 == .trailing ? "---:" : "---" }.joined(separator: "|") + "|"
        return ([line(table.header), rule] + table.rows.map(line)).joined(separator: "\n")
    }
}

/** Bounded pool of single-canvas Markdown table scroll containers so scroll materialization creates 1 view instead of 30+ SwiftUI cells. */
@MainActor enum MarkdownTablePool {
    private static let limit = 12
    private static var containers: [MarkdownTableContainerView] = []
    private static var observerInstalled = false
    private static var warmTask: Task<Void, Never>?

    private static func installObserverIfNeeded() {
        guard !observerInstalled else { return }
        observerInstalled = true
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                warmTask?.cancel(); warmTask = nil
                containers.removeAll()
            }
        }
    }

    static func clear() {
        warmTask?.cancel()
        warmTask = nil
        containers.removeAll()
    }

    static func warm(target: Int = 4) {
        installObserverIfNeeded()
        let goal = min(target, limit)
        guard containers.count < goal, warmTask == nil else { return }
        warmTask = Task { @MainActor in
            defer { warmTask = nil }
            while !Task.isCancelled && containers.count < goal {
                containers.append(MarkdownTableContainerView())
                try? await Task.sleep(for: .milliseconds(16))
            }
        }
    }

    static func acquire() -> MarkdownTableContainerView {
        installObserverIfNeeded()
        if let reused = containers.popLast() { return reused }
        return MarkdownTableContainerView()
    }

    static func recycle(_ view: MarkdownTableContainerView) {
        view.prepareForReuse()
        guard containers.count < limit else { return }
        containers.append(view)
    }
}

@MainActor final class MarkdownTableContainerView: UIView {
    let scrollView = UIScrollView()
    let canvasView = MarkdownTableDrawView()
    private var interactiveCells: [(view: MarkdownTextView, delegate: ConversationText.Coordinator)] = []
    private weak var currentLayout: MarkdownStyle.FormattedTable?
    private let fadeMask = CAGradientLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        scrollView.backgroundColor = .clear
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.alwaysBounceHorizontal = false
        scrollView.alwaysBounceVertical = false
        scrollView.bounces = true
        scrollView.isDirectionalLockEnabled = true
        addSubview(scrollView)
        scrollView.addSubview(canvasView)

        fadeMask.colors = [UIColor.black.cgColor, UIColor.black.cgColor, UIColor.clear.cgColor]
        fadeMask.startPoint = CGPoint(x: 0, y: 0.5)
        fadeMask.endPoint = CGPoint(x: 1, y: 0.5)
    }

    required init?(coder: NSCoder) { nil }

    func prepareForReuse() {
        recycleInteractiveCells()
        currentLayout = nil
        canvasView.layout = nil
        scrollView.contentOffset = .zero
        scrollView.contentSize = .zero
        layer.mask = nil
    }

    private func recycleInteractiveCells() {
        for item in interactiveCells {
            item.view.removeFromSuperview()
            MarkdownTextViewPool.recycle(item.view)
        }
        interactiveCells.removeAll(keepingCapacity: true)
    }

    func apply(layout: MarkdownStyle.FormattedTable, onLink: @escaping (PhoneRichText.LinkTarget) -> Void) {
        let same = currentLayout === layout
        if same {
            for item in interactiveCells { item.delegate.onLink = onLink }
            return
        }
        currentLayout = layout
        recycleInteractiveCells()
        canvasView.layout = layout
        canvasView.accessibilityLabel = layout.accessibilitySummary
        let contentSize = CGSize(width: max(1, layout.contentWidth), height: max(1, layout.totalHeight))
        canvasView.frame = CGRect(origin: .zero, size: contentSize)
        scrollView.contentSize = contentSize
        scrollView.contentOffset = .zero
        canvasView.setNeedsDisplay()

        // Only cells with links or inline-code background chips allocate pooled MarkdownTextViews; plain cells draw on the single canvas.
        func mountInteractive(_ cells: [MarkdownStyle.TableCell], frames: [CGRect]) {
            for (idx, cell) in cells.enumerated() where cell.needsTextView && idx < frames.count {
                let tv = MarkdownTextViewPool.acquire()
                let delegate = ConversationText.Coordinator()
                delegate.links = cell.links
                delegate.onLink = onLink
                tv.delegate = delegate
                tv.textContainer.lineBreakMode = .byWordWrapping
                tv.textContainer.widthTracksTextView = true
                tv.display(cell.text)
                tv.frame = frames[idx]
                canvasView.addSubview(tv)
                interactiveCells.append((tv, delegate))
            }
        }
        mountInteractive(layout.header, frames: layout.headerFrames)
        for (rowIdx, cells) in layout.rows.enumerated() where rowIdx < layout.rowFrames.count {
            mountInteractive(cells, frames: layout.rowFrames[rowIdx])
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scrollView.frame = bounds
        let overflows = scrollView.contentSize.width > bounds.width + 1
        scrollView.isScrollEnabled = overflows
        if overflows && bounds.width > 24 {
            let stop = NSNumber(value: Double(max(0, (bounds.width - 18) / bounds.width)))
            fadeMask.locations = [0, stop, 1]
            fadeMask.frame = bounds
            if layer.mask !== fadeMask { layer.mask = fadeMask }
        } else if layer.mask != nil {
            layer.mask = nil
        }
    }
}

@MainActor final class MarkdownTableDrawView: UIView {
    var layout: MarkdownStyle.FormattedTable?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        backgroundColor = .clear
        contentMode = .redraw
        isAccessibilityElement = true
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: MarkdownTableDrawView, _) in
            view.setNeedsDisplay()
        }
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ rect: CGRect) {
        guard let layout else { return }
        let width = max(layout.contentWidth, bounds.width)
        // Draw header plain cells.
        for (idx, cell) in layout.header.enumerated() where !cell.needsTextView && idx < layout.headerFrames.count {
            let frame = layout.headerFrames[idx]
            if frame.intersects(rect) {
                cell.text.draw(with: frame, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
            }
        }
        // Strong header rule.
        let headerRule = CGRect(x: 0, y: layout.headerHeight, width: width, height: 1)
        if headerRule.intersects(rect) {
            PhoneTheme.uiLineStrong.resolvedColor(with: traitCollection).setFill()
            UIRectFill(headerRule)
        }
        // Data rows and hairline rules.
        let lineColor = PhoneTheme.uiLine.resolvedColor(with: traitCollection)
        for (rowIdx, cells) in layout.rows.enumerated() where rowIdx < layout.rowFrames.count {
            let frames = layout.rowFrames[rowIdx]
            for (colIdx, cell) in cells.enumerated() where !cell.needsTextView && colIdx < frames.count {
                let frame = frames[colIdx]
                if frame.intersects(rect) {
                    cell.text.draw(with: frame, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
                }
            }
        }
        lineColor.setFill()
        for dividerY in layout.dividerYs {
            let rule = CGRect(x: 0, y: dividerY, width: width, height: 1)
            if rule.intersects(rect) { UIRectFill(rule) }
        }
    }
}

private struct MarkdownTableCanvas: UIViewRepresentable {
    let layout: MarkdownStyle.FormattedTable
    let onLink: (PhoneRichText.LinkTarget) -> Void

    func makeUIView(context: Context) -> MarkdownTableContainerView {
        MarkdownTablePool.acquire()
    }

    static func dismantleUIView(_ uiView: MarkdownTableContainerView, coordinator: ()) {
        MarkdownTablePool.recycle(uiView)
    }

    func updateUIView(_ uiView: MarkdownTableContainerView, context: Context) {
        uiView.apply(layout: layout, onLink: onLink)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: MarkdownTableContainerView, context: Context) -> CGSize? {
        let width = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? layout.contentWidth
        return CGSize(width: width, height: layout.totalHeight)
    }
}

/**
 * Code in a card: its language and a copy button above, lines that scroll sideways, a fold past 18 lines. While a long
 * block still arrives it shows its newest lines. Invisible characters are marked where they are shown, never in a copy.
 */
struct MarkdownCode: View {
    let code: String
    let language: String?
    var arriving = false
    /** Off while the card still arrives: each frame's code is new and stays out of the caches. */
    var cached = true
    @State private var expanded = false
    @State private var copied = false
    @Environment(\.sizeCategory) private var sizeCategory
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    private static let fold = 18
    var body: some View {
        let lines = code.isEmpty ? 0 : Self.lineCount(code)
        let long = lines > Self.fold, tail = long && arriving, collapsed = long && !expanded && !arriving
        let shown: String = {
            if tail { return Self.sliceLines(code, count: Self.fold, fromEnd: true) }
            if collapsed { return Self.sliceLines(code, count: Self.fold, fromEnd: false) }
            return code
        }()
        let visible = PhoneConversation.visible(shown)
        // `PhoneConversation.visible` returns clean strings untouched in O(1) and expands any hidden scalar to `\u{...}` (strictly more UTF-8 bytes).
        let hidden = shown.utf8.count == code.utf8.count
            ? (visible.utf8.count != shown.utf8.count)
            : (visible.utf8.count != shown.utf8.count || PhoneConversation.visible(code).utf8.count != code.utf8.count)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(label).font(.system(.caption, design: .monospaced)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                Spacer(minLength: 8)
                if hidden { Text("含不可见字符").font(.caption).foregroundStyle(PhoneTheme.amber).lineLimit(1) }
                Button {
                    LocalClipboard.copy(code)
                    withAnimation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { copied = true }
                    Task { try? await Task.sleep(for: .seconds(2.5)); withAnimation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { copied = false } }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(PhoneIcon.action).foregroundStyle(copied ? PhoneTheme.accent : PhoneTheme.muted)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.buttonStyle(PhonePressStyle()).disabled(code.isEmpty).accessibilityLabel(copied ? "已复制" : "复制代码")
                    .sensoryFeedback(.success, trigger: copied) { _, now in now }
            }.padding(.leading, 12).padding(.trailing, 2).frame(minHeight: 44)
            ScrollView(.horizontal, showsIndicators: false) {
                ConversationText(rich: CodeHighlight.attributed(visible, language: language, size: fontSize, cached: cached), wraps: false,
                    cachesSize: cached)
                    .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 12)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .overlay(alignment: .trailing) {
                LinearGradient(colors: [PhoneTheme.sunken.opacity(0), PhoneTheme.sunken], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 18)
                    .allowsHitTesting(false)
            }
            if tail {
                Text("前 \(lines - Self.fold) 行已收起")
                    .font(.caption).foregroundStyle(PhoneTheme.muted)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .overlay(alignment: .top) { Rectangle().fill(PhoneTheme.line).frame(height: 1) }
            } else if long {
                Button {
                    scrollStabilizer?.noteDisclosure(expanding: !expanded)
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { expanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text(expanded ? "收起代码" : "展开全部 \(lines) 行")
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").scaledFont(10, weight: .semibold, relativeTo: .caption)
                    }.font(.subheadline).foregroundStyle(PhoneTheme.ink2).frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(PhonePressStyle()).overlay(alignment: .top) { Rectangle().fill(PhoneTheme.line).frame(height: 1) }
                    .accessibilityValue(expanded ? "已展开" : "已收起")
            }
        }
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line))
    }
    private var label: String {
        switch language?.lowercased() {
        case nil, "": "代码"
        case "math", "latex", "tex": "公式 · 源码"
        case "mermaid": "Mermaid · 源码"
        case let name?: name
        }
    }
    private var fontSize: CGFloat { _ = sizeCategory; return UIFontMetrics(forTextStyle: .body).scaledValue(for: 13) }
    private static func lineCount(_ text: String) -> Int {
        var count = 1
        for byte in text.utf8 where byte == 0x0A { count += 1 }
        return count
    }
    private static func sliceLines(_ text: String, count: Int, fromEnd: Bool) -> String {
        guard count > 0 else { return "" }
        let utf8 = text.utf8
        if !fromEnd {
            var seen = 0
            var idx = utf8.startIndex
            while idx < utf8.endIndex {
                if utf8[idx] == 0x0A {
                    seen += 1
                    if seen == count { return String(text[..<idx]) }
                }
                idx = utf8.index(after: idx)
            }
            return text
        } else {
            var seen = 0
            var idx = utf8.endIndex
            while idx > utf8.startIndex {
                let prev = utf8.index(before: idx)
                if utf8[prev] == 0x0A {
                    seen += 1
                    if seen == count { return String(text[idx...]) }
                }
                idx = prev
            }
            return text
        }
    }
}

/** The trailing edge thins out, so a line running past it reads as more to scroll to, as the web's code edge does. */
struct EdgeFade: View {
    var body: some View {
        HStack(spacing: 0) {
            Rectangle()
            LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .leading, endPoint: .trailing).frame(width: 18)
        }
    }
}

/** A local picture a reply shows: drawn inline from the project once the Host lets the phone read it, else its chip to open. */
struct MarkdownPicture: View {
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.phoneModel) private var phone
    let source: String
    let alt: String
    let open: ((String, String?) -> Void)?
    @State private var image: UIImage?
    @State private var imageEpoch: UUID?
    @State private var imageRevision: UInt64 = 0
    @State private var failed = false
    @State private var retry = 0
    @State private var showSpinner = false

    private var caption: String {
        alt.isEmpty ? (source.split(separator: "/").last.map(String.init) ?? source) : alt
    }
    private var canLoadInline: Bool {
        guard open != nil, !source.isEmpty else { return false }
        let lower = source.lowercased()
        return !lower.hasPrefix("http://") && !lower.hasPrefix("https://") && !lower.hasPrefix("data:") && !lower.hasPrefix("mailto:")
    }
    private var resolvedImage: UIImage? {
        if let image, imageEpoch == window.epoch, imageRevision == window.pictureRevision { return image }
        guard canLoadInline, window.open, let model = phone.model, let session = window.session ?? model.sessionId else { return nil }
        return model.cachedPicture(file: source, session: session)
    }
    private var knownSize: CGSize? {
        guard canLoadInline, window.open, let model = phone.model, let session = window.session ?? model.sessionId else { return nil }
        return model.knownPictureSize(file: source, session: session)
    }

    var body: some View {
        let shown = resolvedImage
        let reserved = shown?.size ?? knownSize
        Group {
            if let shown {
                Button { open?(source, nil) } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        pictureBox(aspect: shown.size) {
                            Image(uiImage: shown).resizable().scaledToFill()
                        }
                        if !alt.isEmpty {
                            Text(alt)
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(2)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("图片：" + caption)
                .accessibilityHint("点击放大预览")
            } else if canLoadInline && window.open && !failed {
                if let reserved, reserved.width > 0, reserved.height > 0 {
                    VStack(alignment: .leading, spacing: 6) {
                        pictureBox(aspect: reserved) {
                            ZStack {
                                PhoneTheme.sunken
                                VStack(spacing: 6) {
                                    if showSpinner { ProgressView().controlSize(.small) }
                                    else { Image(systemName: "photo").font(.system(size: 20)).foregroundStyle(PhoneTheme.faint) }
                                    if alt.isEmpty {
                                        Text(caption).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                            .lineLimit(1).truncationMode(.middle).padding(.horizontal, 12)
                                    }
                                }
                            }
                        }
                        if !alt.isEmpty {
                            Text(alt)
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(2)
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        if showSpinner { ProgressView().controlSize(.small) }
                        else { Image(systemName: "photo").font(.caption).foregroundStyle(PhoneTheme.faint) }
                        Text(caption).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1).truncationMode(.middle)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .frame(minWidth: 180, minHeight: 160, alignment: .leading)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                }
            } else {
                Button {
                    if failed { failed = false; retry += 1 }
                    else { open?(source, nil) }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "photo").font(.caption)
                        Text(caption).lineLimit(1).truncationMode(.middle)
                    }
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                    .padding(.horizontal, 10).frame(minHeight: 32)
                    .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
                    .frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(open == nil).accessibilityLabel("图片：" + caption)
            }
        }
        .task(id: "\(source)|\(window.open ? "open" : "closed")|\(window.epoch?.uuidString ?? "")|\(window.session ?? "")|\(window.pictureRevision)|\(canLoadInline)|\(retry)") {
            guard canLoadInline, window.open, let model = phone.model, model.hasContentWindow,
                  let session = window.session ?? model.sessionId else {
                image = nil; imageEpoch = nil; failed = false; showSpinner = false
                return
            }
            if let hit = model.cachedPicture(file: source, session: session) {
                image = hit; imageEpoch = window.epoch; imageRevision = window.pictureRevision
                failed = false; showSpinner = false
                return
            }
            failed = false; showSpinner = false
            let delay = Task {
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled { showSpinner = true }
            }
            let found = await model.picture(file: source, session: session, priority: .visible)
            delay.cancel()
            guard !Task.isCancelled else { return }
            showSpinner = false
            if let found {
                // Avoid animated height transitions inside ScrollView so scroll anchor compensation completes in 1 frame.
                image = found; imageEpoch = window.epoch; imageRevision = window.pictureRevision
            } else {
                image = nil; imageEpoch = nil; failed = true
            }
        }
    }

    private func pictureBox<Content: View>(aspect: CGSize, @ViewBuilder content: () -> Content) -> some View {
        let ratio = aspect.height > 0 ? aspect.width / aspect.height : 1
        return Color.clear
            .aspectRatio(max(0.2, min(5.0, ratio)), contentMode: .fit)
            .overlay { content() }
            .frame(maxWidth: 320, maxHeight: 360)
            .clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
}
