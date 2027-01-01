import Foundation

/** Values of one of a Harness's settings that stand together under its own heading. */
public struct PhoneOptionGroup<Row: Sendable>: Identifiable, Sendable {
    public let id: Int
    public let title: String?
    public let rows: [Row]
}

public enum PhoneOptionGroups {
    /** The heading of a reported value as a menu can draw it: one short line, hidden characters written out. */
    public static func title(_ item: NativeJSON) -> String? {
        guard let name = item["group"].string?.split(whereSeparator: \.isWhitespace).joined(separator: " "), !name.isEmpty else { return nil }
        return PhoneConversation.visible(String(name.prefix(80)))
    }
    /** Runs of rows with one heading, in the order given: nothing is sorted or brought together. */
    public static func of<Row>(_ rows: [Row], title: (Row) -> String?) -> [PhoneOptionGroup<Row>] {
        var groups: [(title: String?, rows: [Row])] = []
        for row in rows {
            let name = title(row)
            if let last = groups.indices.last, groups[last].title == name { groups[last].rows.append(row) }
            else { groups.append((name, [row])) }
        }
        return groups.enumerated().map { PhoneOptionGroup(id: $0.offset, title: $0.element.title, rows: $0.element.rows) }
    }
    public static func of(_ rows: [PhoneConfigRow]) -> [PhoneOptionGroup<PhoneConfigRow>] { of(rows, title: \.group) }
    public static func of(_ picks: [PhoneConfigPick]) -> [PhoneOptionGroup<PhoneConfigPick>] { of(picks, title: \.group) }

    /** A search over names, what a list shows beside them, and the headings they stand under. */
    public static func matches(_ query: String, _ words: String?...) -> Bool {
        query.isEmpty || words.contains { $0?.localizedCaseInsensitiveContains(query) == true }
    }
}
