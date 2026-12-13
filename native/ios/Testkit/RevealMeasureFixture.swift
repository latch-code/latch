import Foundation
import LatchNativeCore

/**
 * A reveal frame's cut from the blocks counted once (`PhoneRichReveal.Measure`), from any block on, against walking every
 * block and counting it again, at every unit of each reply. Each reply also streams in steps: a parse keeps the parse
 * before's settled blocks, and counts carried over for those blocks match counting the whole parse again.
 */
func revealMeasureFixture(_ input: Data) throws -> [String: Any] {
    func walk(_ blocks: [PhoneRichBlock], _ budget: Int) -> [PhoneRichBlock] {
        var left = budget, out: [PhoneRichBlock] = []
        for block in blocks {
            guard left > 0 else { break }
            let size = PhoneRichReveal.units(block)
            if size <= left { out.append(block); left -= size; continue }
            out.append(contentsOf: PhoneRichReveal.prefix([block], units: left))
            break
        }
        return out
    }
    var checked = 0, mismatches: [String] = [], zeroUnitBlocks = 0, keptBlocks = 0
    for (index, item) in try NativeJSON.decode(input)["texts"].array.enumerated() {
        guard let blocks = PhoneRichText.blocks(item.string ?? "") else { mismatches.append("\(index): no parse"); continue }
        let measure = PhoneRichReveal.Measure(blocks)
        zeroUnitBlocks += blocks.filter { PhoneRichReveal.units($0) == 0 }.count
        if measure.total != PhoneRichReveal.units(blocks) { mismatches.append("\(index): total") }
        for budget in -1...(measure.total + 1) {
            let expected = walk(blocks, budget)
            if PhoneRichReveal.prefix(blocks, units: budget) != expected { mismatches.append("\(index)@\(budget)") }
            if measure.reached(budget) != expected.count { mismatches.append("\(index)@\(budget): reached") }
            for first in 0...blocks.count where measure.prefix(blocks, units: budget, from: first) != Array(expected.dropFirst(first)) {
                mismatches.append("\(index)@\(budget) from \(first)")
            }
            checked += 1
        }
        let characters = Array(item.string ?? "")
        for step in [1, 7, 40] {
            var previous: PhoneRichStream?, end = 0
            while end < characters.count {
                end = min(characters.count, end + step)
                let next = PhoneRichText.stream(String(characters[..<end]), after: previous)
                defer { previous = next }
                guard let previous, let earlier = previous.blocks, let later = next.blocks else { continue }
                // Only the last settled block may differ: a fence opened after it marks it as still arriving.
                let bound = min(previous.settled, next.settled)
                var kept = 0
                while kept < bound, earlier[kept] == later[kept] { kept += 1 }
                if kept + 1 < bound { mismatches.append("\(index) step \(step)@\(end): settled") }
                for count in Set([0, kept / 2, kept]) {
                    let carried = PhoneRichReveal.Measure(later, keeping: count, of: PhoneRichReveal.Measure(earlier))
                    if carried.ends != PhoneRichReveal.Measure(later).ends { mismatches.append("\(index) step \(step)@\(end): kept \(count)") }
                }
                keptBlocks += kept
            }
        }
    }
    return ["checked": checked, "zeroUnitBlocks": zeroUnitBlocks, "keptBlocks": keptBlocks, "mismatches": Array(mismatches.prefix(10))]
}
