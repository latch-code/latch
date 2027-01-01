import Foundation

/** What a session's Harness goes on with beside or after its turn (`BackgroundWork`). Only the Harness's own list ends one. */
public struct PhoneBackgroundWork: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable { case command, agent, task, timer }
    public let id: String
    public let kind: Kind
    /** The Harness's words, with hidden characters drawn. */
    public let label: String
    /** Since when it runs; a timer runs nothing until it is due. */
    public let since: Date?
    public let stoppable: Bool
    public let stopping: Bool

    /** `BACKGROUND_LIMIT` in the protocol. */
    private static let limit = 64

    /** `stops`: what this phone asked to stop and the list does not show yet. */
    public static func list(_ detail: NativeJSON, stops: PhoneSubagentStops) -> [Self] {
        detail["background"].array.prefix(limit).compactMap { row in
            guard let id = row["id"].string, !id.isEmpty, let kind = row["kind"].string.flatMap(Kind.init(rawValue:)) else { return nil }
            return Self(id: id, kind: kind, label: PhoneConversation.visible(String((row["label"].string ?? "").prefix(4_000))),
                since: kind == .timer ? nil : PhoneTime.parse(row["since"]), stoppable: row["stoppable"].bool,
                stopping: row["stopping"].bool || stops.contains(stopKey(id)))
        }
    }
    /** 「后台 3 项」. */
    public static func words(_ count: Int) -> String { "后台 \(count) 项" }
    /** How much a session at rest still has going, for its row; one that works shows that anyway. */
    public static func atRest(_ task: NativeJSON, status: PhoneRowStatus) -> Int? {
        switch status {
        case .running, .silent, .stopping, .waiting, .frozen: return nil
        case .failed, .ended, .unknown, .read: break
        }
        let count = task["background"]
        let going = min(1_000, count["tasks"].integer ?? 0) + min(1_000, count["commands"].integer ?? 0)
        return going > 0 ? Int(going) : nil
    }
    /** Its name among the stops, apart from the rows of subagents. */
    public static func stopKey(_ id: String) -> String { "background " + id }
}
