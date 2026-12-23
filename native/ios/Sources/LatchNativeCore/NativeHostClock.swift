import Foundation

/**
 * How far the Host's clock is ahead of this device's, from the `hostTime` its answers carry. Transit, a joined prefetch
 * and a 304 answered from a held body only make a sample smaller, so the largest recent one is the closest to the truth
 * and a smaller one changes nothing by itself.
 */
public struct NativeHostClock: Equatable, Sendable {
    /**
     * How long samples must stay below the estimate before the largest of them replaces it, so a clock set back on
     * either side is followed. The first lower sample only starts the count, so one late or held answer is never adopted
     * alone, however long it has been quiet; and answers that are all late for this long are a clock change, not transit.
     */
    public static let bound: Duration = .seconds(30)

    public private(set) var offset: TimeInterval = 0
    private var known = false
    /** Samples below the estimate since it was taken. */
    private struct Lower: Equatable { let since: ContinuousClock.Instant; var largest: TimeInterval }
    private var lower: Lower?

    public init() {}

    /** `now` counts time asleep and never jumps, unlike the wall clock `receivedAt` is read from. */
    public mutating func observe(hostTime: Date, receivedAt: Date = Date(), now: ContinuousClock.Instant = .now) {
        let sample = hostTime.timeIntervalSince(receivedAt)
        guard known, sample < offset else {
            adopt(sample)
            return
        }
        guard var run = lower else {
            lower = Lower(since: now, largest: sample)
            return
        }
        run.largest = max(run.largest, sample)
        if run.since.duration(to: now) >= Self.bound { adopt(run.largest) } else { lower = run }
    }

    /** Another computer or Host instance has its own clock. */
    public mutating func reset() { self = NativeHostClock() }

    private mutating func adopt(_ sample: TimeInterval) {
        offset = sample; known = true; lower = nil
    }
}
