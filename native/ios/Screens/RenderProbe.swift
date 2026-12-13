import Foundation

/**
 * Counts SwiftUI `body` evaluations of the transcript while the `stream-bench` scene streams a reply, so one simulator
 * can compare a change before and after. Only the LatchScreens target compiles it, and only `-LatchRenderProbe <uuid>`
 * turns it on; the product has no counter.
 */
@MainActor enum RenderProbe {
    static let nonce: String? = {
        guard let value = UserDefaults.standard.string(forKey: "LatchRenderProbe"), UUID(uuidString: value) != nil else { return nil }
        return value
    }()
    private static var counting = false
    private static var counts: [String: Int] = [:]
    private static var parseNanoseconds: UInt64 = 0
    private static var parsedBytes = 0
    private static var timings: [String: UInt64] = [:]
    private static var streamed: [String: Any] = [:]
    /** `-LatchRevealOff 1`: show each delta whole, as before pacing, so one build measures both. */
    static let revealOff = UserDefaults.standard.bool(forKey: "LatchRevealOff")
    /** Each change of the streamed reply's shown characters: when, and by how many. */
    private static var reveals: [(at: UInt64, step: Int)] = []

    static func note(_ name: String) {
        if counting { counts[name, default: 0] += 1 }
    }
    static var now: UInt64 { DispatchTime.now().uptimeNanoseconds }
    /** Main-thread time spent in a named piece of work since `start` (from `now`). */
    static func spent(_ name: String, since start: UInt64) {
        if counting { timings[name, default: 0] += now - start }
    }
    /** Markdown parsing on the streaming path: how many bytes were handed to Foundation's parser, and how long it took. */
    static func parsed(bytes: Int, nanoseconds: UInt64) {
        guard counting else { return }
        parsedBytes += bytes; parseNanoseconds += nanoseconds
    }
    static func revealed(_ step: Int) {
        if counting { reveals.append((now, step)) }
    }
    static func start() {
        counts = [:]; timings = [:]; parseNanoseconds = 0; parsedBytes = 0; reveals = []; counting = true
    }
    /**
     * How evenly the reply's words appeared: visible updates a second, characters per update (mean, standard deviation,
     * largest) and the time between updates (median, 95th percentile, longest).
     */
    private static func revealSummary(seconds: Double) -> [String: Any] {
        let steps = reveals.map { Double($0.step) }.filter { $0 > 0 }
        guard !steps.isEmpty else { return ["updates": 0] }
        let mean = steps.reduce(0, +) / Double(steps.count)
        let deviation = (steps.map { ($0 - mean) * ($0 - mean) }.reduce(0, +) / Double(steps.count)).squareRoot()
        let gaps = zip(reveals.dropFirst(), reveals).map { Double($0.at - $1.at) / 1_000_000 }.sorted()
        func round(_ value: Double) -> Double { (value * 10).rounded() / 10 }
        func percentile(_ p: Double) -> Double { gaps.isEmpty ? 0 : gaps[min(gaps.count - 1, Int(Double(gaps.count - 1) * p))] }
        return ["updates": steps.count, "updatesPerSecond": round(Double(steps.count) / seconds), "meanStep": round(mean),
                "stepDeviation": round(deviation), "maxStep": Int(steps.max() ?? 0),
                "gapMsP50": round(percentile(0.5)), "gapMsP95": round(percentile(0.95)), "gapMsMax": round(gaps.last ?? 0),
                "paced": !revealOff]
    }
    /** Ends the streaming count and starts one for the reply settling, which `settled` writes out with it. */
    static func finish(seconds: Double, ticks: Int, settledTurns: Int, replyBytes: Int) {
        let perSecond = counts.mapValues { (Double($0) / seconds * 10).rounded() / 10 }
        streamed = [
            "seconds": seconds, "ticks": ticks, "settledTurns": settledTurns, "replyBytes": replyBytes,
            "counts": counts, "perSecond": perSecond,
            "milliseconds": timings.mapValues { (Double($0) / 1_000_000 * 10).rounded() / 10 },
            "parsedBytes": parsedBytes, "parseMilliseconds": (Double(parseNanoseconds) / 1_000_000 * 10).rounded() / 10,
            "reveal": revealSummary(seconds: seconds),
        ]
        reveals = []
        counts = [:]; timings = [:]
    }
    /** What drew while the reply settled: `plain.settled` counts a reply shown as plain words while its parse ran. */
    static func settled() {
        counting = false
        guard let nonce else { return }
        var result = streamed
        result["settle"] = counts
        guard let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) else { return }
        try? data.write(to: FileManager.default.temporaryDirectory.appendingPathComponent("render-\(nonce).json"))
    }
}
