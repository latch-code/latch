import Foundation
import LatchNativeCore

/**
 * Runs `PhoneRevealPacer` on a frame clock: each scenario's arrivals (`[ms, total, continuing]`) and settles land at their
 * own times, the pacer advances once a frame, and every frame's shown and arrived totals come back for the test to judge.
 * `reveal` cuts each Markdown case at every unit and reports any cut whose drawn words are not the start of the whole
 * reply's, counted in grapheme clusters, or that changes a run's styling.
 */
func phoneRevealFixture(_ input: Data) throws -> [String: Any] {
    let vectors = try NativeJSON.decode(input)
    func number(_ value: NativeJSON) -> Double? { if case let .number(result) = value { result } else { nil } }
    let scenarios: [[String: Any]] = vectors["scenarios"].array.map { scenario in
        let frame = number(scenario["frameMs"]) ?? 1000.0 / 60
        let until = number(scenario["untilMs"]) ?? 2000
        var arrivals = scenario["arrivals"].array.map { entry in
            let parts = entry.array
            return (number(parts[0]) ?? 0, Int(number(parts[1]) ?? 0), parts.count < 3 || parts[2] != .bool(false))
        }
        var settles = scenario["settles"].array.compactMap(number)
        var pacer = PhoneRevealPacer()
        var samples: [[Double]] = []
        var at = 0.0
        while at <= until {
            while let next = arrivals.first, next.0 <= at {
                pacer.receive(next.1, continuing: next.2, at: next.0 / 1000)
                arrivals.removeFirst()
            }
            while let next = settles.first, next <= at { pacer.settle(); settles.removeFirst() }
            pacer.advance(to: at / 1000)
            samples.append([at, Double(pacer.shown), Double(pacer.target)])
            at += frame
        }
        return ["samples": samples]
    }

    func plain(_ blocks: [PhoneRichBlock]) -> String {
        blocks.map { block -> String in
            switch block {
            case let .text(line): String(line.content.characters)
            case let .code(_, text, _, _, _): text
            case let .table(table): ([table.header] + table.rows).map { $0.map { String($0.characters) }.joined(separator: "|") }.joined(separator: "/")
            case .rule: "—"
            case let .image(_, alt, _, _): alt
            }
        }.joined(separator: "\n")
    }
    func styles(_ blocks: [PhoneRichBlock]) -> [String] {
        blocks.flatMap { block -> [String] in
            guard case let .text(line) = block else { return [] }
            return line.content.runs.map { "\($0.inlinePresentationIntent?.rawValue ?? 0)|\($0.link?.absoluteString ?? "")" }
        }
    }
    var mismatches: [String] = []
    var units: [Int] = []
    for (index, item) in vectors["reveal"].array.enumerated() {
        guard let blocks = PhoneRichText.blocks(item.string ?? "") else { mismatches.append("\(index): no parse"); continue }
        let total = PhoneRichReveal.units(blocks)
        units.append(total)
        let whole = plain(blocks), wholeStyles = styles(blocks)
        var previous = 0
        for count in 0...total {
            let cut = PhoneRichReveal.prefix(blocks, units: count)
            let shown = PhoneRichReveal.units(cut)
            if shown != count { mismatches.append("\(index)@\(count): \(shown) units") }
            if shown < previous { mismatches.append("\(index)@\(count): shrank") }
            previous = shown
            let words = plain(cut)
            // Only prose and code are cut inside: their words must be the reply's own first characters.
            if cut.allSatisfy({ if case .text = $0 { true } else if case .code = $0 { true } else { false } }),
               !whole.hasPrefix(words) { mismatches.append("\(index)@\(count): \(words)") }
            // A cut keeps each run's styling: emphasis or a link never shows as the syntax that made it.
            let cutStyles = styles(cut)
            if cutStyles.count > wholeStyles.count || zip(cutStyles, wholeStyles).contains(where: { $0 != $1 }) {
                mismatches.append("\(index)@\(count): styles \(cutStyles)")
            }
        }
        if PhoneRichReveal.prefix(blocks, units: total) != blocks { mismatches.append("\(index): whole differs") }
    }
    return ["scenarios": scenarios, "units": units, "mismatches": mismatches]
}
