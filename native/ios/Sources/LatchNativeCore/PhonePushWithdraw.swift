import CoreFoundation
import Foundation

/** The APNs environment this build's device tokens belong to, by the Host's subscription names. */
public enum PhonePushEnvironment: String, Equatable, Sendable {
    case production, sandbox
    /**
     * Reads `aps-environment` from an embedded provisioning profile. The profile is CMS-signed, but the plist inside is
     * plain text, so the entry is found by its bytes. Nil when the profile names none, or a value Apple does not use.
     */
    public static func profile(_ data: Data) -> PhonePushEnvironment? {
        guard data.count <= 1_048_576,
              let key = data.range(of: Data("<key>aps-environment</key>".utf8)) else { return nil }
        var index = key.upperBound
        // Only whitespace may come between the key and its value, so a later unrelated string is never taken.
        while index < data.endIndex, [0x20, 0x09, 0x0a, 0x0d].contains(data[index]) { index = data.index(after: index) }
        let open = Data("<string>".utf8)
        guard data[index...].starts(with: open) else { return nil }
        let start = index + open.count
        guard let close = data.range(of: Data("</string>".utf8), in: start..<min(data.endIndex, start + 64)),
              let value = String(data: data[start..<close.lowerBound], encoding: .utf8) else { return nil }
        switch value.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "development": return .sandbox
        case "production": return .production
        default: return nil
        }
    }
}

/**
 * A background push from a Host that withdraws delivered alerts handled elsewhere:
 * `{ "aps": {"content-available": 1}, "route", "dismiss": [ticket…], "badgeCount"? }`.
 */
public struct PhonePushWithdraw: Equatable, Sendable {
    public static let limit = 16
    public let route: String
    public let tickets: Set<String>
    public let badgeCount: Int?
    /** Whether a push is a withdraw at all, valid or not; one that is never counts as a plain status hint. */
    public static func names(_ userInfo: [AnyHashable: Any]) -> Bool { userInfo["dismiss"] != nil }
    /** Nil unless the route is one this phone registered and every part is well formed. */
    public init?(_ userInfo: [AnyHashable: Any], routes: Set<String>) {
        guard let route = userInfo["route"] as? String, routes.contains(route), UUID(uuidString: route) != nil,
              let list = userInfo["dismiss"] as? [Any], (1...Self.limit).contains(list.count) else { return nil }
        var tickets: Set<String> = []
        for item in list {
            guard let ticket = item as? String, LinkBytes.matches(ticket, "[0-9a-f]{32}") else { return nil }
            tickets.insert(ticket)
        }
        var badgeCount: Int?
        if let raw = userInfo["badgeCount"] {
            // A JSON true would read as 1 through NSNumber.
            guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let count = raw as? Int, (0...999).contains(count) else { return nil }
            badgeCount = count
        }
        self.route = route; self.tickets = tickets; self.badgeCount = badgeCount
    }
}
