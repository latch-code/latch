/** Lines both sides share: where the run starts in each, and how long it is. */
struct PhoneCommonRun {
    let old: Int, new: Int, length: Int
}

/** The comparison `apps/web/src/diff.ts` makes; both read `packages/testkit/vectors/line-diff-v1.json`. */
enum PhoneLineDiff {
    /** A changed middle that takes more added and removed lines than this is shown as replaced. */
    private static let maximumEdits = 1000

    /**
     * Every line two texts share, in order; the last run is their common end, which may be empty. `complete` is false
     * when the middle took more than the limit, so that what it shares is not known.
     */
    static func commonRuns(_ old: [String], _ new: [String]) -> (runs: [PhoneCommonRun], complete: Bool) {
        // Compared byte for byte: to Swift two lines are equal when they only look the same.
        var numbers: [[UInt8]: Int32] = [:]
        func numbered(_ lines: [String]) -> [Int32] {
            lines.map { line in
                let bytes = Array(line.utf8)
                if let known = numbers[bytes] { return known }
                let next = Int32(numbers.count)
                numbers[bytes] = next
                return next
            }
        }
        let a = numbered(old), b = numbered(new)
        var start = 0
        while start < a.count, start < b.count, a[start] == b[start] { start += 1 }
        var endA = a.count, endB = b.count
        while endA > start, endB > start, a[endA - 1] == b[endB - 1] { endA -= 1; endB -= 1 }
        let middle = start == endA || start == endB ? [] : middleRuns(a[start..<endA], b[start..<endB], lines: numbers.count)
        return ([PhoneCommonRun(old: 0, new: 0, length: start)] + (middle ?? []) + [PhoneCommonRun(old: endA, new: endB, length: a.count - endA)], middle != nil)
    }

    /** The edits no script between two middles can do without: the lines that only one of them has, wherever they stand. */
    private static func fewestEdits(_ a: ArraySlice<Int32>, _ b: ArraySlice<Int32>, lines: Int) -> Int {
        var surplus = [Int](repeating: 0, count: lines)
        for line in a { surplus[Int(line)] += 1 }
        for line in b { surplus[Int(line)] -= 1 }
        return surplus.reduce(0) { $0 + abs($1) }
    }

    /** The common runs of the shortest edit script between two middles (Myers), or nil when it takes more than the limit. */
    private static func middleRuns(_ a: ArraySlice<Int32>, _ b: ArraySlice<Int32>, lines: Int) -> [PhoneCommonRun]? {
        if a.count + b.count > maximumEdits, fewestEdits(a, b, lines: lines) > maximumEdits { return nil }
        /** Whether the furthest path to diagonal `k` after `edits` comes from the one above it, by adding a line. */
        func fromAbove(_ k: Int, _ edits: Int, _ reached: (Int) -> Int32) -> Bool {
            k == -edits || (k != edits && reached(k - 1) < reached(k + 1))
        }
        // `reach[k + maximumEdits + 1]`: how far into `a` a path ending on diagonal `k` (`a` minus `b`) gets so far.
        var reach = [Int32](repeating: 0, count: 2 * maximumEdits + 3)
        var rounds: [[Int32]] = []
        for edits in 0...maximumEdits {
            for diagonal in stride(from: -edits, through: edits, by: 2) {
                let at = diagonal + maximumEdits + 1
                var x = Int(fromAbove(diagonal, edits) { reach[$0 + maximumEdits + 1] } ? reach[at + 1] : reach[at - 1] + 1)
                while x < a.count, x - diagonal < b.count, a[a.startIndex + x] == b[b.startIndex + x - diagonal] { x += 1 }
                reach[at] = Int32(x)
                if x < a.count || x - diagonal < b.count { continue }
                var runs: [PhoneCommonRun] = [], k = diagonal
                // The first lines differ, so no run comes before the first edit.
                for round in stride(from: edits, to: 0, by: -1) {
                    let before = rounds[round - 1], above = fromAbove(k, round) { before[$0 + round - 1] }
                    let from = Int(above ? before[k + round] : before[k + round - 2] + 1)
                    if x > from { runs.append(PhoneCommonRun(old: a.startIndex + from, new: b.startIndex + from - k, length: x - from)) }
                    x = above ? from : from - 1
                    k += above ? 1 : -1
                }
                return runs.reversed()
            }
            rounds.append(Array(reach[(maximumEdits + 1 - edits)...(maximumEdits + 1 + edits)]))
        }
        return nil
    }
}
