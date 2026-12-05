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
    static func start() {
        counts = [:]; timings = [:]; parseNanoseconds = 0; parsedBytes = 0; counting = true
    }
    /** Ends the streaming count and starts one for the reply settling, which `settled` writes out with it. */
    static func finish(seconds: Double, ticks: Int, settledTurns: Int, replyBytes: Int) {
        let perSecond = counts.mapValues { (Double($0) / seconds * 10).rounded() / 10 }
        streamed = [
            "seconds": seconds, "ticks": ticks, "settledTurns": settledTurns, "replyBytes": replyBytes,
            "counts": counts, "perSecond": perSecond,
            "milliseconds": timings.mapValues { (Double($0) / 1_000_000 * 10).rounded() / 10 },
            "parsedBytes": parsedBytes, "parseMilliseconds": (Double(parseNanoseconds) / 1_000_000 * 10).rounded() / 10,
        ]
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
