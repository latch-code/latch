import Foundation

/** What an agent's question accepts, by the rules `questionProblem` applies again on the Host. */
extension PhoneQuestionField {
    /** What the answer is read as: it chooses the keyboard, and a date is picked as well as typed. */
    public enum Kind: Equatable, Sendable { case words, number, email, uri, date, dateTime }

    public static func kind(_ item: NativeJSON) -> Kind {
        switch item["input"].string {
        case "integer", "number": return .number
        case "note", "options": return .words
        default: break
        }
        // The Host reads a format only when the words are the answer, not a remark beside a choice.
        guard item["options"].array.isEmpty else { return .words }
        switch item["format"].string {
        case "email": return .email
        case "uri": return .uri
        case "date": return .date
        case "date-time": return .dateTime
        default: return .words
        }
    }

    /** What the agent proposed: the card opens with it, and only a press of the button sends it. */
    public static func opening(_ question: NativeJSON) -> (choices: [String: Set<String>], other: [String: String]) {
        var choices: [String: Set<String>] = [:], other: [String: String] = [:]
        for item in question["questions"].array {
            guard let id = item["id"].string else { continue }
            let offered = Set(item["options"].array.compactMap { $0["id"].string })
            let proposed = item["initialOptionIds"].array.compactMap(\.string).filter(offered.contains)
            let chosen = item["multiple"].bool ? proposed : Array(proposed.prefix(1))
            if !chosen.isEmpty { choices[id] = Set(chosen) }
            // One answer is either a choice or words, unless the words are a note beside it.
            let takesBoth = item["multiple"].bool || item["input"].string == "note"
            if let text = item["initialText"].string, item["input"].string != "options", chosen.isEmpty || takesBoth { other[id] = text }
        }
        return (choices, other)
    }

    static func limit(_ value: NativeJSON) -> Int? {
        guard case let .number(number) = value, number >= 0, number <= Double(Int32.max) else { return nil }
        return Int(number)
    }

    /** The limits of a question in a few words, or nil when it has none. */
    public static func hint(_ item: NativeJSON) -> String? {
        if let number = numberHint(item) { return number }
        let options = item["options"].array
        if !options.isEmpty {
            guard item["multiple"].bool else { return nil }
            let answers = options.count + (item["input"].string == "options" ? 0 : 1)
            let least = limit(item["minAnswers"]).flatMap { $0 > 1 ? $0 : nil }
            let most = limit(item["maxAnswers"]).flatMap { $0 < answers ? $0 : nil }
            return range(least, most, unit: "项", verb: "选")
        }
        guard item["input"].string == nil else { return nil }
        let format: String? = switch kind(item) {
        case .email: "邮箱地址"
        case .uri: "完整网址"
        case .date: "日期，如 2026-12-31"
        case .dateTime: "日期和时间，如 2026-12-31T09:30Z"
        case .words, .number: nil
        }
        let least = limit(item["minLength"]).flatMap { $0 > 1 ? $0 : nil }
        let parts = [format, range(least, limit(item["maxLength"]), unit: "个字", verb: nil)].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func range(_ least: Int?, _ most: Int?, unit: String, verb: String?) -> String? {
        let prefix = verb.map { $0 + " " } ?? ""
        switch (least, most) {
        case let (least?, most?): return prefix + (least == most ? "\(least) \(unit)" : "\(least)–\(most) \(unit)")
        case let (least?, nil): return "至少" + prefix.trimmingCharacters(in: .whitespaces) + " \(least) \(unit)"
        case let (nil, most?): return "最多" + prefix.trimmingCharacters(in: .whitespaces) + " \(most) \(unit)"
        case (nil, nil): return nil
        }
    }

    private static func short(_ words: String, _ item: NativeJSON) -> String { ([words] + [hint(item)].compactMap { $0 }).joined(separator: " · ") }

    /** Why the Host would refuse this count, length or format. Text beside a choice counts as one answer of its own. */
    static func limitProblem(_ item: NativeJSON, chosen: Int, own: String) -> String? {
        let count = chosen + (own.isEmpty ? 0 : 1)
        if item["multiple"].bool {
            if let least = limit(item["minAnswers"]), count < least { return short("还差 \(least - count) 项", item) }
            if let most = limit(item["maxAnswers"]), count > most { return short("多了 \(count - most) 项", item) }
        }
        guard !own.isEmpty, item["input"].string != "note", item["options"].array.isEmpty else { return nil }
        // Code points, as the Host counts them: an emoji made of several counts as several.
        let length = own.unicodeScalars.count
        if let least = limit(item["minLength"]), length < least { return short("还差 \(least - length) 个字", item) }
        if let most = limit(item["maxLength"]), length > most { return short("多了 \(length - most) 个字", item) }
        switch kind(item) {
        case .email: return matches(own, #"[^\s@]+@[^\s@]+"#) ? nil : "请填写邮箱地址"
        case .uri: return matches(own, #"[A-Za-z][A-Za-z0-9+.-]*:\S+"#) ? nil : "请填写完整网址，如 https://"
        case .date: return isDate(own) ? nil : "请填写日期，如 2026-12-31"
        case .dateTime: return isDateTime(own) ? nil : "请填写日期和时间，如 2026-12-31T09:30Z"
        case .words, .number: return nil
        }
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: "\\A(?:" + pattern + ")\\z", options: .regularExpression) != nil
    }

    private static func isDate(_ text: String) -> Bool {
        guard matches(text, "[0-9]{4}-[0-9]{2}-[0-9]{2}") else { return false }
        let parts = text.split(separator: "-").compactMap { Int($0) }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        guard (1...12).contains(parts[1]), let first = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: 1)),
              let days = calendar.range(of: .day, in: .month, for: first) else { return false }
        return days.contains(parts[2])
    }

    /** ISO 8601 with an optional zone. The Host's own parser takes a few looser spellings that nobody types here. */
    private static func isDateTime(_ text: String) -> Bool {
        let day = "[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
        let time = "(([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?|24:00(:00([.]0+)?)?)"
        return matches(text, "(?i)" + day + "T" + time + "(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])?")
    }

    /** A picked day or moment as the text the question takes; a moment keeps this phone's own offset. */
    public static func text(_ date: Date, kind: Kind, zone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = zone
        formatter.dateFormat = kind == .date ? "yyyy-MM-dd" : "yyyy-MM-dd'T'HH:mm:ssXXX"
        return formatter.string(from: date)
    }

    /** The day or moment already written, for the picker to open on. */
    public static func date(_ text: String, kind: Kind, zone: TimeZone = .current) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = zone
        let own = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The formatter would read February 30 as March 2.
        guard kind == .date ? isDate(own) : isDateTime(own) else { return nil }
        for format in kind == .date ? ["yyyy-MM-dd"] : ["yyyy-MM-dd'T'HH:mm:ssXXX", "yyyy-MM-dd'T'HH:mmXXX", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm"] {
            formatter.dateFormat = format
            if let date = formatter.date(from: own) { return date }
        }
        return nil
    }
}
