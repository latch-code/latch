import Foundation

/**
 * How much of a streamed reply to show: the Host's deltas land about every 100 ms, and showing each whole makes the words
 * arrive in lumps. Each arrival is spread over a short window instead, as long as the gap since the one before but kept
 * within 120–180 ms, and nothing that arrived is held back more than 250 ms. Units are whatever the caller counts (the
 * phone counts drawn characters of the parsed reply); what is shown never shrinks while the text grows, and never passes
 * what arrived. The first arrival is shown whole, so opening a reply mid-stream does not replay it.
 */
public struct PhoneRevealPacer: Equatable, Sendable {
    public static let shortest = 0.12, longest = 0.18, maxLag = 0.25
    /** A backlog longer than this (a return, a catch-up replay) is shown at once: pacing it would only spill it fast. */
    public static let catchUp = 1500

    struct Arrival: Equatable, Sendable { let at: Double; let total: Int }

    public private(set) var shown = 0
    public private(set) var target = 0
    private var started = false
    private var rate = 0.0
    private var carry = 0.0
    private var tick = 0.0
    private var lastArrival = 0.0
    private var arrivals: [Arrival] = []

    public init() {}

    public var caughtUp: Bool { shown >= target }

    /**
     * `total` units have arrived by `now`. Text that does not continue what came before (a different reply, or text the
     * Host rewrote) is shown whole at once, as is a total that shrank once it is no longer behind.
     */
    public mutating func receive(_ total: Int, continuing: Bool = true, at now: Double) {
        let total = max(0, total)
        guard started, continuing else { reset(total, at: now); return }
        advance(to: now)
        if total - shown > Self.catchUp { reset(total, at: now); return }
        if total <= target {
            // Markdown that closes (`**word` becoming bold) draws fewer characters: never show more than there is.
            target = total; shown = min(shown, total)
            arrivals.removeAll { $0.total > total }
            if caughtUp { rate = 0; carry = 0 }
            return
        }
        let window = min(Self.longest, max(Self.shortest, now - lastArrival))
        lastArrival = now
        target = total
        arrivals.append(Arrival(at: now, total: total))
        rate = Double(target - shown) / window
        tick = now
    }

    /** Moves the reveal on to `now`: the even pace, but never more than `maxLag` behind any arrival. */
    public mutating func advance(to now: Double) {
        guard started, now > tick else { return }
        if shown < target {
            carry += rate * (now - tick)
            let step = Int(carry)
            carry -= Double(step)
            var next = shown + step
            if let due = arrivals.last(where: { $0.at + Self.maxLag <= now }) { next = max(next, due.total) }
            shown = min(target, next)
        }
        arrivals.removeAll { $0.at + Self.maxLag <= now || $0.total <= shown }
        tick = now
        if caughtUp { rate = 0; carry = 0 }
    }

    /** The reply ended, was cancelled, or must not move (Reduce Motion, VoiceOver, the app leaving the screen). */
    public mutating func settle() {
        shown = target; rate = 0; carry = 0; arrivals = []
    }

    private mutating func reset(_ total: Int, at now: Double) {
        started = true; target = total; shown = total; rate = 0; carry = 0; arrivals = []
        tick = now; lastArrival = now
    }
}

/**
 * A parsed reply's first `units` drawn characters, so pacing never shows Markdown syntax that its parse would hide.
 * Prose and code count their characters (whole grapheme clusters); a table counts its header and each row; a rule and a
 * picture count one.
 */
public enum PhoneRichReveal {
    public static func units(_ block: PhoneRichBlock) -> Int {
        switch block {
        case let .text(line): line.content.characters.count
        case let .code(_, text, _, _, _): text.count
        case let .table(table): 1 + table.rows.count
        case .rule, .image: 1
        }
    }

    public static func units(_ blocks: [PhoneRichBlock]) -> Int { blocks.reduce(0) { $0 + units($1) } }

    /** The blocks that `units` characters reach, the last one cut at a character; blocks not yet reached are left out. */
    public static func prefix(_ blocks: [PhoneRichBlock], units budget: Int) -> [PhoneRichBlock] {
        Measure(blocks).prefix(blocks, units: budget)
    }

    /**
     * A parse's blocks counted once, so that a reveal frame finds the block it has reached by search and cuts only that
     * one, instead of counting every character again at 30 frames a second.
     */
    public struct Measure: Sendable {
        /** Where each block's units end, counted from the parse's start. */
        public let ends: [Int]
        public init(_ blocks: [PhoneRichBlock]) {
            var total = 0
            ends = blocks.map { total += PhoneRichReveal.units($0); return total }
        }
        /** `blocks` whose first `count` are equal to the blocks `earlier` measured: only the blocks after them are counted. */
        public init(_ blocks: [PhoneRichBlock], keeping count: Int, of earlier: Measure) {
            var ends = Array(earlier.ends.prefix(max(0, min(count, blocks.count))))
            ends.reserveCapacity(blocks.count)
            var total = ends.last ?? 0
            for block in blocks[ends.count...] { total += PhoneRichReveal.units(block); ends.append(total) }
            self.ends = ends
        }
        public var total: Int { ends.last ?? 0 }
        private func start(_ index: Int) -> Int { index == 0 ? 0 : ends[index - 1] }

        /** How many blocks `units` reaches: each that starts before it, the last cut when it ends past it. */
        public func reached(_ units: Int) -> Int {
            var low = 0, high = ends.count
            while low < high {
                let middle = (low + high) / 2
                if start(middle) < units { low = middle + 1 } else { high = middle }
            }
            return low
        }

        /** `PhoneRichReveal.prefix` of `blocks`, the parse measured here, from the block at `first` on. */
        public func prefix(_ blocks: [PhoneRichBlock], units: Int, from first: Int = 0) -> [PhoneRichBlock] {
            let count = reached(units)
            guard count > first else { return [] }
            var out = Array(blocks[first..<count])
            if ends[count - 1] > units { out[out.count - 1] = PhoneRichReveal.cut(blocks[count - 1], to: units - start(count - 1)) }
            return out
        }
    }

    private static func cut(_ block: PhoneRichBlock, to count: Int) -> PhoneRichBlock {
        switch block {
        case var .text(line):
            let characters = line.content.characters
            let end = characters.index(characters.startIndex, offsetBy: count)
            line.content = AttributedString(line.content[line.content.startIndex..<end])
            return .text(line)
        case let .code(language, text, _, depth, quote):
            // A cut card is still arriving whatever its fence says, so a diagram is drawn only once all of it is shown.
            return .code(language: language, text: String(text.prefix(count)), open: true, depth: depth, quote: quote)
        case var .table(table):
            table.rows = Array(table.rows.prefix(max(0, count - 1)))
            return .table(table)
        case .rule, .image:
            return block
        }
    }
}
