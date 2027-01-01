import Foundation

/** 立即结束: ends a run that was asked to stop and goes on. Its request stands beside the stop's own, and either may be answered first. */
public struct PhoneForcedStop: Equatable, Sendable {
    /** How long a stop is waited for before this is offered. */
    public static let patience = Duration.seconds(5)
    private var run: String?
    private var requestId = ""
    public private(set) var busy = false
    public init() {}

    /** The run to offer it for: one that stops, on a Host that takes it. `stopping`: this phone or the Host says so. */
    public static func offered(_ summary: NativeJSON, catalog: NativeJSON, stopping: Bool) -> String? {
        guard stopping, catalog["features"]["forceStop"].bool, PhoneSessionMenu.active(summary) else { return nil }
        return summary["runId"].string
    }
    /** The ID to ask with, nil while one is on its way. Asked again after no answer, it is the same request. */
    public mutating func begin(_ run: String) -> String? {
        guard !busy else { return nil }
        if self.run != run { self.run = run; requestId = UUID().uuidString }
        busy = true
        return requestId
    }
    public mutating func end(unknown: Bool) {
        busy = false
        if !unknown { run = nil }
    }
}

/** The sessions whose Harness was asked to start while the person writes. Nobody waits for it, and nothing says how it went. */
public struct PhoneSessionWarmth: Sendable {
    private static let interval: TimeInterval = 60
    private var asked: [String: Date] = [:]
    public init() {}

    /** Whether to ask now: a session at rest of an external Harness, once a minute at most. */
    public mutating func begin(_ summary: NativeJSON, catalog: NativeJSON, now: Date) -> Bool {
        guard let id = summary["id"].string, catalog["features"]["sessionWarm"].bool, !summary["archived"].bool, !PhoneSessionMenu.active(summary),
              PhoneStart.harness(catalog, summary["harnessId"].string)["level"].string == "L3" else { return false }
        if let last = asked[id], now.timeIntervalSince(last) < Self.interval { return false }
        asked[id] = now
        return true
    }
}
