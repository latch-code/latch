import Foundation

/**
 * What the session list says, derived from the Host's summaries alone. Nothing is guessed from elapsed time: silence is the
 * Host's own judgement, and a list that may be stale draws nothing live.
 */
public enum PhoneRowStatus: Equatable, Sendable {
    case waiting, silent, stopping, running, failed, unknown
    /** Ended without an answer; `unknown` counts the results nobody can vouch for. */
    case ended(word: String, unknown: Int)
    /** The connection is down, so a row that was live may no longer be. */
    case frozen
    case read
}

public struct PhoneShelf: Equatable, Sendable {
    public struct Row: Identifiable, Equatable, Sendable {
        public var id: String { task["id"].string ?? "invalid" }
        public let task: NativeJSON
        public let parentId: String?
        public let memberCount: Int
        public let isLastMember: Bool
    }
    public let id: String
    public let label: String
    public let rows: [Row]
    public var tasks: [NativeJSON] { rows.map(\.task) }

    init(id: String, label: String, tasks: [NativeJSON], order: PhoneTeamOrder? = nil, projects: [String: String] = [:]) {
        self.id = id; self.label = label
        guard let order else {
            rows = tasks.map { Row(task: $0, parentId: nil, memberCount: 0, isLastMember: false) }
            return
        }
        let here = Set(tasks.compactMap { $0["id"].string })
        var leads: [String: String] = [:]
        for task in tasks {
            let membership = task["teamOf"]
            guard let member = task["id"].string, let lead = membership["leadSessionId"].string,
                  let team = membership["teamId"].string, !team.isEmpty, member != lead,
                  here.contains(lead), projects[member] == projects[lead] else { continue }
            leads[member] = lead
        }
        // A team member cannot lead another team. Keep every row visible if a malformed list contains a chain or cycle.
        let parents = leads.filter { leads[$0.value] == nil }
        var byLead: [String: [NativeJSON]] = [:]
        for task in tasks {
            if let lead = parents[task["id"].string ?? ""] { byLead[lead, default: []].append(task) }
        }
        rows = tasks.flatMap { task -> [Row] in
            let id = task["id"].string ?? "invalid"
            guard parents[id] == nil else { return [] }
            let members = byLead[id].map(order.members) ?? []
            let lead = Row(task: task, parentId: nil, memberCount: members.count, isLastMember: false)
            return [lead] + members.enumerated().map { offset, member in
                Row(task: member, parentId: id, memberCount: 0, isLastMember: offset == members.count - 1)
            }
        }
    }
}

/** A visible roster orders existing members. It never introduces a session or establishes a parent. */
struct PhoneTeamOrder {
    private var places: [String: [String: Int]] = [:]

    init(_ teams: [NativeJSON]) {
        for team in teams {
            guard let id = team["id"].string, places[id] == nil else { continue }
            var ranks: [String: Int] = [:]
            for (rank, entry) in team["members"].array.enumerated() {
                if let session = entry["sessionId"].string, ranks[session] == nil { ranks[session] = rank }
            }
            places[id] = ranks
        }
    }

    func members(_ tasks: [NativeJSON]) -> [NativeJSON] {
        var teamOrder: [String] = [], grouped: [String: [NativeJSON]] = [:]
        for task in tasks {
            guard let team = task["teamOf"]["teamId"].string else { continue }
            if grouped[team] == nil { teamOrder.append(team) }
            grouped[team, default: []].append(task)
        }
        return teamOrder.flatMap { team -> [NativeJSON] in
            let members = grouped[team] ?? []
            guard let ranks = places[team] else { return members }
            return members.sorted { (ranks[$0["id"].string ?? ""] ?? .max) < (ranks[$1["id"].string ?? ""] ?? .max) }
        }
    }
}

/** Presentation state stays in this window (fixed shelf preferences such as `pinned` can also be hydrated per computer). Searching reveals matches without changing the reader's chosen folds. */
public struct PhoneShelfDisclosure: Equatable, Sendable {
    private var collapsed: [String: Set<String>] = [:]
    public init() {}

    public func isCollapsed(_ shelf: String, computer: String, filtering: Bool) -> Bool {
        !filtering && collapsed[computer]?.contains(shelf) == true
    }

    public mutating func setCollapsed(_ shelf: String, computer: String, collapsed isCollapsed: Bool) {
        if isCollapsed {
            collapsed[computer, default: []].insert(shelf)
        } else {
            collapsed[computer]?.remove(shelf)
        }
    }

    @discardableResult
    public mutating func toggle(_ shelf: String, computer: String) -> Bool {
        if collapsed[computer, default: []].insert(shelf).inserted {
            return true
        }
        collapsed[computer]?.remove(shelf)
        return false
    }
}

/** Condensed status badge for a collapsed shelf: waiting/unknown > failed > running > unread, mirroring the web's `foldSummary`. */
public struct PhoneFoldSummary: Equatable, Sendable {
    public enum Mark: Equatable, Sendable { case waiting, failed, running, unread }
    public let mark: Mark
    public let words: String
}

public enum PhoneTime {
    // Fallback formatters for formatting and exotic RFC 3339 variants; the hot parse path is lock-free pure Swift.
    private nonisolated(unsafe) static let fractional = formatter([.withInternetDateTime, .withFractionalSeconds])
    private nonisolated(unsafe) static let whole = formatter([.withInternetDateTime])
    private static func formatter(_ options: ISO8601DateFormatter.Options) -> ISO8601DateFormatter {
        let value = ISO8601DateFormatter()
        value.formatOptions = options
        return value
    }
    private static let gregorian: Calendar = {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = .autoupdatingCurrent
        return value
    }()
    private enum FastParseResult { case date(Date), invalid, fallback }
    /** Lock-free pure-Swift RFC 3339 parser (`YYYY-MM-DDTHH:MM:SS[.frac](Z|±HH:MM)`), rejecting invalid calendar dates without Foundation locks. */
    private static func fastParseRFC3339(_ text: String) -> FastParseResult {
        if let result = text.utf8.withContiguousStorageIfAvailable({ fastParseRFC3339Bytes($0) }) {
            return result
        }
        return Array(text.utf8).withUnsafeBufferPointer { fastParseRFC3339Bytes($0) }
    }
    private static func fastParseRFC3339Bytes(_ bytes: UnsafeBufferPointer<UInt8>) -> FastParseResult {
        let n = bytes.count
        guard n >= 20 else { return .fallback }
        func digit(_ i: Int) -> Int? {
            let b = bytes[i]
            return (b >= 48 && b <= 57) ? Int(b - 48) : nil
        }
        func two(_ i: Int) -> Int? {
            guard let a = digit(i), let b = digit(i + 1) else { return nil }
            return a * 10 + b
        }
        func four(_ i: Int) -> Int? {
            guard let a = two(i), let b = two(i + 2) else { return nil }
            return a * 100 + b
        }
        guard bytes[4] == 45, bytes[7] == 45, (bytes[10] == 84 || bytes[10] == 116 || bytes[10] == 32),
              bytes[13] == 58, bytes[16] == 58,
              let year = four(0), let month = two(5), let day = two(8),
              let hour = two(11), let minute = two(14), let second = two(17) else {
            return .fallback
        }
        if second == 60 { return .fallback }
        guard (1...12).contains(month), (0...23).contains(hour), (0...59).contains(minute), (0...59).contains(second) else {
            return .invalid
        }
        let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
        let maxDay: Int
        switch month {
        case 2: maxDay = leap ? 29 : 28
        case 4, 6, 9, 11: maxDay = 30
        default: maxDay = 31
        }
        guard (1...maxDay).contains(day) else { return .invalid }
        var cursor = 19
        var frac = 0.0
        if cursor < n && bytes[cursor] == 46 {
            cursor += 1
            let start = cursor
            var scale = 0.1
            while cursor < n, let d = digit(cursor) {
                if cursor - start < 9 {
                    frac += Double(d) * scale
                    scale *= 0.1
                }
                cursor += 1
            }
            guard cursor > start else { return .invalid }
        }
        guard cursor < n else { return .invalid }
        let tzOffsetSeconds: Int
        let tz = bytes[cursor]
        if (tz == 90 || tz == 122) && cursor + 1 == n {
            tzOffsetSeconds = 0
        } else if tz == 43 || tz == 45 {
            let sign = tz == 43 ? 1 : -1
            let remaining = n - cursor
            if remaining == 6 && bytes[cursor + 3] == 58,
               let tzH = two(cursor + 1), let tzM = two(cursor + 4),
               (0...23).contains(tzH), (0...59).contains(tzM) {
                tzOffsetSeconds = sign * (tzH * 3600 + tzM * 60)
            } else if remaining == 5,
                      let tzH = two(cursor + 1), let tzM = two(cursor + 3),
                      (0...23).contains(tzH), (0...59).contains(tzM) {
                tzOffsetSeconds = sign * (tzH * 3600 + tzM * 60)
            } else {
                return .invalid
            }
        } else {
            return .invalid
        }
        // Civil date to Unix days (Howard Hinnant's proleptic Gregorian algorithm).
        let y = year - (month <= 2 ? 1 : 0)
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        let days = Int64(era * 146097 + doe - 719468)
        let wholeSeconds = days * 86_400 + Int64(hour * 3600 + minute * 60 + second - tzOffsetSeconds)
        return .date(Date(timeIntervalSince1970: Double(wholeSeconds) + frac))
    }
    public static func parse(_ value: NativeJSON) -> Date? {
        guard let text = value.string, !text.isEmpty else { return nil }
        switch fastParseRFC3339(text) {
        case let .date(date): return date
        case .invalid: return nil
        case .fallback: return fractional.date(from: text) ?? whole.date(from: text)
        }
    }
    /** The protocol's form, to the millisecond, as `parse` reads it back. */
    public static func format(_ date: Date) -> String { fractional.string(from: date) }
    private static func calendar() -> Calendar { gregorian }
    private static func days(from then: Date, to now: Date) -> Int {
        let calendar = calendar()
        return calendar.dateComponents([.day], from: calendar.startOfDay(for: then), to: calendar.startOfDay(for: now)).day ?? 0
    }
    /** 10:42. */
    public static func clock(_ date: Date) -> String {
        let parts = calendar().dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }
    /** When something that waits is sent: 14:31, 明天 03:00, 1月6日 09:00. */
    public static func due(_ date: Date, now: Date) -> String {
        let words = PhoneAgentComputer.when(date, now: now)
        return words.hasPrefix("今天 ") ? clock(date) : words
    }
    /** 刚刚, 12 分钟, 3 小时, 昨天, 3 天, 上周, 10/24. */
    public static func relative(_ date: Date, now: Date = Date()) -> String {
        let elapsed = now.timeIntervalSince(date)
        if elapsed < 60 { return "刚刚" }
        if elapsed < 3600 { return "\(Int(elapsed / 60)) 分钟" }
        let count = days(from: date, to: now)
        if count <= 0 { return "\(Int(elapsed / 3600)) 小时" }
        if count == 1 { return "昨天" }
        if count < 7 { return "\(count) 天" }
        if count < 14 { return "上周" }
        let parts = calendar().dateComponents([.year, .month, .day], from: date), year = calendar().component(.year, from: now)
        let day = String(format: "%02d/%02d", parts.month ?? 0, parts.day ?? 0)
        return parts.year == year ? day : "\(parts.year ?? 0)/\(day)"
    }
    /** 14:32 today, 昨天 14:32, 10月3日 14:32. */
    public static func message(_ date: Date, now: Date = Date()) -> String {
        let count = days(from: date, to: now), parts = calendar().dateComponents([.year, .month, .day], from: date)
        if count <= 0 { return clock(date) }
        if count == 1 { return "昨天 \(clock(date))" }
        let day = "\(parts.month ?? 0)月\(parts.day ?? 0)日 \(clock(date))"
        return parts.year == calendar().component(.year, from: now) ? day : "\(parts.year ?? 0)年\(day)"
    }
    /** Static, past-tense timestamp for Notification Center rows: 刚刚, 10 分钟前, 11:07, 昨天 14:32, 12月18日, 2025/12/18. */
    public static func notificationStamp(_ date: Date, now: Date = Date()) -> String {
        let elapsed = now.timeIntervalSince(date)
        if elapsed < 45 { return "刚刚" }
        if elapsed < 3600 { return "\(max(1, Int(elapsed / 60))) 分钟前" }
        let count = days(from: date, to: now)
        if count <= 0 { return clock(date) }
        if count == 1 { return "昨天 \(clock(date))" }
        let parts = calendar().dateComponents([.year, .month, .day], from: date)
        let year = calendar().component(.year, from: now)
        let day = "\(parts.month ?? 0)月\(parts.day ?? 0)日"
        return parts.year == year ? day : "\(parts.year ?? 0)/\(parts.month ?? 0)/\(parts.day ?? 0)"
    }
    /** The one running clock: 0:47, 12:03, 1:02:03. */
    public static func runClock(seconds: TimeInterval) -> String {
        let total = max(0, Int(seconds)), minutes = total / 60
        if minutes < 60 { return String(format: "%d:%02d", minutes, total % 60) }
        return String(format: "%d:%02d:%02d", minutes / 60, minutes % 60, total % 60)
    }
    /** A settled turn's working time: 1.2 秒, 12 秒, 2 分 13 秒, 1 小时 2 分. Nil under a second. */
    public static func duration(seconds: TimeInterval) -> String? {
        guard seconds.isFinite, seconds >= 1 else { return nil }
        if seconds < 10 {
            let tenths = (seconds * 10).rounded(.down) / 10
            return tenths == tenths.rounded() ? "\(Int(tenths)) 秒" : String(format: "%.1f 秒", tenths)
        }
        let total = Int(seconds)
        if total < 60 { return "\(total) 秒" }
        if total < 3600 { return "\(total / 60) 分 \(total % 60) 秒" }
        return "\(total / 3600) 小时 \(total % 3600 / 60) 分"
    }
}

public enum PhoneSessions {
    /** Only an available metadata row offers an automatic body reopening; the Host still authorizes its actual read. */
    public static func mayReadBody(snapshot: NativeJSON, sessionId: String) -> Bool {
        snapshot["device"]["status"].string == "active" && snapshot["device"]["scopes"].array.contains(.string("view"))
            && snapshot["tasks"].array.contains { $0["id"].string?.utf8.elementsEqual(sessionId.utf8) == true }
    }
    /** Authoritative topic summary for conversation headers: prefers revision-checked `currentSummary` over stale `detail["summary"]`. */
    public static func resolvedTopicSummary(currentSummary: NativeJSON, detailSummary: NativeJSON, hasContent: Bool) -> NativeJSON {
        if currentSummary != .null { return currentSummary }
        return hasContent ? detailSummary : .null
    }
    /** Current conversation facts share the Host's global revision, not the driver's message cursor. */
    public static func currentSummary(snapshot: NativeJSON, detail: NativeJSON, sessionId: String?, cached: Bool) -> NativeJSON {
        guard let sessionId else { return .null }
        let listed = snapshot["tasks"].array.first { $0["id"].string?.utf8.elementsEqual(sessionId.utf8) == true } ?? .null
        guard !cached, detail["summary"]["id"].string?.utf8.elementsEqual(sessionId.utf8) == true,
              let instance = snapshot["instanceId"].string, detail["sync"]["instanceId"].string?.utf8.elementsEqual(instance.utf8) == true,
              let bodyRevision = detail["sync"]["revision"].integer, let listRevision = snapshot["revision"].integer,
              bodyRevision >= listRevision else { return listed }
        if detail["summary"]["teamOf"] == listed["teamOf"] { return detail["summary"] }
        var summary = detail["summary"].object
        // Membership is authorized by the current *list*. A body response cannot create, remove, or restore a team.
        summary["teamOf"] = listed.object["teamOf"]
        return .object(summary)
    }
    /** Two list readings that differ at most in `hostTime`, which every read of an unchanged list moves. */
    public static func sameListing(_ left: NativeJSON, _ right: NativeJSON) -> Bool {
        guard case let .object(a) = left, case let .object(b) = right else { return left == right }
        guard a.count == b.count, (a["hostTime"] == nil) == (b["hostTime"] == nil) else { return false }
        for (key, value) in a where key != "hostTime" { guard b[key] == value else { return false } }
        return true
    }
    /** A displayed body may update its existing list row without inventing a metadata revision or adding hidden rows. */
    public static func projectingCurrentSummary(snapshot: NativeJSON, detail: NativeJSON, sessionId: String?, cached: Bool) -> NativeJSON {
        projectedCurrentSummary(snapshot: snapshot, detail: detail, sessionId: sessionId, cached: cached) ?? snapshot
    }
    /** The projection only when it changes the list; nil leaves the snapshot, and what is drawn from it, as it is. */
    public static func projectedCurrentSummary(snapshot: NativeJSON, detail: NativeJSON, sessionId: String?, cached: Bool) -> NativeJSON? {
        let summary = currentSummary(snapshot: snapshot, detail: detail, sessionId: sessionId, cached: cached)
        guard let id = summary["id"].string,
              let index = snapshot["tasks"].array.firstIndex(where: { $0["id"].string?.utf8.elementsEqual(id.utf8) == true }),
              snapshot["tasks"].array[index] != summary else { return nil }
        var fields = snapshot.object, tasks = snapshot["tasks"].array
        tasks[index] = summary; fields["tasks"] = .array(tasks)
        return .object(fields)
    }
    private static func live(_ task: NativeJSON) -> NativeJSON {
        ["running", "waiting-approval"].contains(task["status"].string ?? "") ? task["live"] : .null
    }
    /** The engine has done nothing since a request Latch could not answer: it may have stopped on it. */
    public static func stuckOnRequest(_ live: NativeJSON) -> Bool {
        guard let asked = PhoneTime.parse(live["unrecognized"]["at"]), let last = PhoneTime.parse(live["lastEventAt"]) else { return false }
        return asked >= last
    }
    /** A question leaves the status at running, so only its count says that the session waits. A stop already asked for answers all of these. */
    public static func waitsOnYou(_ task: NativeJSON, listedApproval: Bool = false) -> Bool {
        waitKind(task, listedApproval: listedApproval) != nil
    }
    /** Live blocking wait reason (`approval`, `question`, or `unrecognized`), matching Web's `waitKindOf`. */
    public static func waitKind(_ task: NativeJSON, listedApproval: Bool = false) -> String? {
        legacyWaitReason(task, listedApproval: listedApproval)
    }
    private static func legacyWaitReason(_ task: NativeJSON, listedApproval: Bool = false) -> String? {
        let status = task["status"].string
        let live = live(task)
        guard status == "running" || status == "waiting-approval", live["activity"].string != "cancelling" else { return nil }
        let questions = (task["pendingQuestions"].integer ?? 0) > 0
        if listedApproval || (status == "waiting-approval" && !questions) { return "approval" }
        if questions { return "question" }
        return status == "running" && stuckOnRequest(live) ? "unrecognized" : nil
    }
    public static func listedApprovals(_ snapshot: NativeJSON) -> Set<String> {
        Set(snapshot["approvals"].array.compactMap { $0["sessionId"].string })
    }
    /** The Host owns placement, including whether a settlement has already been seen or checked. Older summaries describe only live waits. */
    public static func inAttention(_ task: NativeJSON, listedApproval: Bool = false) -> Bool {
        !task["archived"].bool && needsAttention(task, listedApproval: listedApproval)
    }
    private static func needsAttention(_ task: NativeJSON, listedApproval: Bool) -> Bool {
        if let group = task["board"]["group"].string { return group == "attention" }
        return waitsOnYou(task, listedApproval: listedApproval)
    }
    public static func rowStatus(_ task: NativeJSON, frozen: Bool = false, listedApproval: Bool = false) -> PhoneRowStatus {
        let status = task["status"].string, running = status == "running" || status == "waiting-approval", live = live(task)
        if running && frozen { return .frozen }
        if running && live["activity"].string == "cancelling" { return .stopping }
        if running {
            if needsAttention(task, listedApproval: listedApproval) { return .waiting }
            return live["silent"].bool ? .silent : .running
        }
        let outcome = status == "idle" ? task["runOutcome"].string : nil
        if status == "failed" || outcome == "failed" { return .failed }
        let unknown = Int(clamping: unknownResultCount(task))
        if status == "cancelled" || outcome == "cancelled" { return .ended(word: "已停止", unknown: unknown) }
        if status == "interrupted" || outcome == "interrupted" {
            return .ended(word: task["runEnd"]["reason"].string == "forced-stop" ? "已强制停止" : "已中断", unknown: unknown)
        }
        return unknownWords(task) != nil ? .unknown : .read
    }
    /** The run's working time on the Host's clock, without approval waits; frozen while one is open. */
    public static func runElapsed(started: NativeJSON, waited: NativeJSON, waiting: NativeJSON, hostNow: Date) -> TimeInterval? {
        guard let start = PhoneTime.parse(started) else { return nil }
        let wait = Double(waited.integer ?? 0) / 1000
        let open = PhoneTime.parse(waiting).map { max(0, hostNow.timeIntervalSince($0)) } ?? 0
        return max(0, hostNow.timeIntervalSince(start) - wait - open)
    }
    /** 运行中 1:12, or 运行中 alone when the Host did not say when the run began. */
    public static func runningWords(_ live: NativeJSON, hostNow: Date) -> String {
        let words = activityWords(live)
        guard let clock = runningClock(live, hostNow: hostNow) else { return words }
        return words + " " + clock
    }
    /** The run's clock alone (1:12), for a row that says its activity elsewhere; nil when the Host did not say when it began. */
    public static func runningClock(_ live: NativeJSON, hostNow: Date) -> String? {
        runElapsed(started: live["runStartedAt"], waited: live["runWaitMs"], waiting: live["runWaitingSince"], hostNow: hostNow).map { PhoneTime.runClock(seconds: $0) }
    }
    /**
     * What a running row says the run is doing, as the web's `activityWords`: a request queued for a model service says
     * which service it waits for; otherwise the phase; 运行中 when the Host named none.
     */
    public static func activityWords(_ live: NativeJSON) -> String {
        if let reason = live["queuedFor"].string, !reason.isEmpty { return "排队：" + PhoneConversation.visible(reason) }
        if live["queued"].bool { return "排队" }
        switch live["activity"].string {
        case "starting": return "在启动"
        case "model": return "在等模型"
        case "command": return "在跑命令"
        case "tool": return "在用工具"
        default: return "运行中"
        }
    }
    private static func waitReason(_ task: NativeJSON, listedApproval: Bool) -> String? {
        guard let group = task["board"]["group"].string else { return legacyWaitReason(task, listedApproval: listedApproval) }
        return group == "attention" ? task["board"]["reason"].string : nil
    }
    /** If both decisions are visible, the first card should match the Host's reason in the inbox. */
    public static func presentsApprovalFirst(_ task: NativeJSON, detail: NativeJSON) -> Bool {
        !detail["approvals"].array.isEmpty && (detail["questions"].array.isEmpty
            || (task["board"]["group"].string == "attention" && task["board"]["reason"].string == "approval"))
    }
    /** The live decision in 等你处理, from the Host's reason or an older summary's wait. */
    public static func waitWords(_ task: NativeJSON, listedApproval: Bool = false) -> String? {
        switch waitReason(task, listedApproval: listedApproval) {
        case "approval": return "审批"
        case "question":
            let count = task["pendingQuestions"].integer ?? 0
            return count > 0 ? "\(count) 个问题" : "提问"
        case "unrecognized": return "不支持的请求"
        case "silent": return "没有动静"
        default: return nil
        }
    }
    public struct InboxStatus: Equatable, Sendable {
        public enum Tone: Sendable { case amber, red, muted }
        public let text: String
        public let tone: Tone
        public let accessibilityHint: String?
    }
    /** A waiting row can open its conversation. The spoken hint names the available next step. */
    public static func inboxStatus(_ task: NativeJSON, status: PhoneRowStatus, frozen: Bool = false, listedApproval: Bool = false) -> InboxStatus? {
        let attention = inAttention(task, listedApproval: listedApproval)
        func line(_ text: String, _ tone: InboxStatus.Tone, _ hint: String = "打开会话") -> InboxStatus {
            InboxStatus(text: text, tone: tone, accessibilityHint: attention && !frozen ? hint : nil)
        }
        if status == .waiting {
            switch waitReason(task, listedApproval: listedApproval) {
            case "approval":
                if task["board"]["group"].string == nil, (task["pendingQuestions"].integer ?? 0) > 0 {
                    return line("等你审批与回答", .amber)
                }
                return line("等你审批", .amber, "查看审批")
            case "question":
                let count = task["pendingQuestions"].integer ?? 0
                return line(count > 1 ? "\(count) 个问题等你回答" : "等你回答", .amber, "查看提问")
            case "unrecognized": return line("收到了不支持的请求", .amber)
            case "silent": return line("没有动静", .amber)
            default: return line("等待处理", .amber)
            }
        }
        let end: String?
        let failed = status == .failed
        switch status {
        case .failed: end = "上次运行失败"
        case let .ended(word, _): end = word
        case .unknown: end = nil
        default: return nil
        }
        if let unknown = unknownWords(task) {
            if attention && task["board"]["reason"].string == "unknown" {
                let count = unknownResultCount(task)
                let toCheck = count > 0 ? "\(count) 条结果待核对" : "结果待核对"
                return line([toCheck, end].compactMap { $0 }.joined(separator: " · "), .amber, "查看记录")
            }
            let checked = unknownResultsChecked(task)
            let result = unknown + (checked ? " · 已核对" : "")
            if failed && attention && task["board"]["reason"].string == "failed" {
                return line("上次运行失败 · " + result, .red, "查看失败")
            }
            return line([end, result].compactMap { $0 }.joined(separator: " · "), checked ? .muted : failed ? .red : .amber)
        }
        if failed {
            let opened = settlementMatches(task) && settledBoardGroup(task)
            return line(opened ? "上次运行失败 · 已打开" : "上次运行失败", opened ? .muted : .red,
                        task["board"]["reason"].string == "failed" ? "查看失败" : "打开会话")
        }
        return end.map { line($0, $0 == "已强制停止" ? .amber : .muted) }
    }
    /** Under the Host's rule order, only the settlement's remaining failure or a final group can follow a recorded check. */
    public static func unknownResultsChecked(_ task: NativeJSON) -> Bool {
        guard unknownWords(task) != nil, unknownResultCount(task) > 0, settlementMatches(task) else { return false }
        return settledBoardGroup(task) || (task["board"]["group"].string == "attention" && task["board"]["reason"].string == "failed")
    }
    public static func canCheckOnComputer(_ task: NativeJSON) -> Bool {
        let supportedEnd = ["process-exited", "forced-stop", "host-stopped", "turn-ended"].contains(task["runEnd"]["reason"].string ?? "")
        return supportedEnd && unknownWords(task) != nil && unknownResultCount(task) > 0 && task["board"]["group"].string == "attention"
            && task["board"]["reason"].string == "unknown" && settlementMatches(task)
    }
    private static func settledBoardGroup(_ task: NativeJSON) -> Bool {
        let board = task["board"]
        return board["reason"] == .null && ["deliver", "done"].contains(board["group"].string ?? "")
    }
    private static func settlementMatches(_ task: NativeJSON) -> Bool {
        guard let settle = task["board"]["settle"].string, !settle.isEmpty,
              let expected = task["runId"].string ?? task["runEnd"]["at"].string ?? task["updatedAt"].string else { return false }
        return settle.utf8.elementsEqual(expected.utf8)
    }
    /**
     * The mark on a row's Harness icon, as the web's `rowMark`: running work spins, what waits on the person is amber, a
     * failure red, a new answer a quiet dot. Nothing at rest, after a plain stop or while the connection is down.
     */
    public enum Mark: Equatable, Sendable { case running, waiting, silent, unknown, failed, unread }
    public static func mark(_ status: PhoneRowStatus, unread: Bool, unknownChecked: Bool = false) -> Mark? {
        switch status {
        case .running, .stopping: return .running
        case .waiting: return .waiting
        case .silent: return .silent
        case .failed: return .failed
        case .unknown: return unknownChecked ? (unread ? .unread : nil) : .unknown
        case let .ended(_, unknown): return unknown > 0 && !unknownChecked ? .unknown : unread ? .unread : nil
        case .read: return unread ? .unread : nil
        case .frozen: return nil
        }
    }
    /** 没有动静 3 分钟, counted from the engine's last sign of life. */
    public static func silentWords(_ live: NativeJSON, hostNow: Date) -> String {
        guard let last = PhoneTime.parse(live["lastEventAt"]) else { return "没有动静" }
        let minutes = max(1, Int(hostNow.timeIntervalSince(last) / 60))
        return minutes < 60 ? "没有动静 \(minutes) 分钟" : "没有动静 \(minutes / 60) 小时"
    }
    /** What the row's second line adds after the Agent: results nobody can vouch for come first, then its project in 等你处理, otherwise its branch. */
    public static func rowMeta(_ task: NativeJSON, project: String?) -> String? {
        let unknown = task["runEnd"]["unknownResultCount"].integer ?? 0
        if unknown > 0, ["failed", "cancelled", "interrupted", "idle"].contains(task["status"].string ?? "") { return "\(unknown) 条结果未知" }
        return project ?? task["branch"].string
    }
    /** A settlement still describes its unknown results after the Host has moved it out of 等你处理. */
    public static func unknownWords(_ task: NativeJSON) -> String? {
        guard task["status"].string != "running", task["status"].string != "waiting-approval" else { return nil }
        let count = unknownResultCount(task)
        if count > 0 { return "\(count) 条结果未知" }
        return task["board"]["group"].string == "attention" && task["board"]["reason"].string == "unknown" ? "结果未知" : nil
    }
    private static func unknownResultCount(_ task: NativeJSON) -> UInt64 {
        let end = task["runEnd"]
        return end["unknownResultCount"].integer ?? UInt64(end["unknownResults"].array.count)
    }
    private static func trim(_ path: String) -> String {
        var value = path
        while value.count > 1, value.hasSuffix("/") { value.removeLast() }
        return value
    }
    /** Recorded project identity wins over overlapping paths; sessions from before projects use the deepest primary folder. */
    public static func project(of task: NativeJSON, workspaces: [NativeJSON]) -> NativeJSON? {
        if task["mode"].string == "chat" { return nil }
        let recorded = task["workspaceId"].string
        if let recorded, recorded != "default" { return workspaces.first { $0["id"].string == recorded } }
        let saved = workspaces.filter { $0["id"].string != "default" }
        guard let cwd = task["cwd"].string.map(trim) else { return nil }
        if recorded == "default" {
            return saved.first { project in
                let folders = project["folders"].array.compactMap { $0["path"].string } + [project["path"].string].compactMap { $0 }
                return folders.contains { trim($0) == cwd }
            }
        }
        return saved.filter { project in
            guard let root = project["path"].string.map(trim) else { return false }
            return cwd == root || cwd.hasPrefix(root + "/")
        }.max { (trim($0["path"].string ?? "").count) < (trim($1["path"].string ?? "").count) }
    }
    /** Shelves whose header can fold away: 置顶, every saved project and 对话; 等你处理 and 运行中 stay visible. */
    public static func isCollapsibleShelf(_ id: String) -> Bool {
        id == "pinned" || id.hasPrefix("project:") || id == "other"
    }
    /** Highest-priority status indicator and VoiceOver summary for rows hidden inside a collapsed shelf. */
    public static func foldSummary(
        tasks: [NativeJSON],
        frozen: Bool = false,
        listedApprovals: Set<String> = [],
        unread: (NativeJSON) -> Bool = { _ in false }
    ) -> PhoneFoldSummary? {
        var waiting = 0, failed = 0, running = 0, unreadCount = 0
        for task in tasks {
            let id = task["id"].string ?? ""
            let status = rowStatus(task, frozen: frozen, listedApproval: listedApprovals.contains(id))
            guard let rowMark = mark(status, unread: unread(task), unknownChecked: unknownResultsChecked(task)) else { continue }
            switch rowMark {
            case .waiting, .unknown: waiting += 1
            case .failed: failed += 1
            case .running, .silent: running += 1
            case .unread: unreadCount += 1
            }
        }
        let dominant: PhoneFoldSummary.Mark? =
            waiting > 0 ? .waiting :
            failed > 0 ? .failed :
            running > 0 ? .running :
            unreadCount > 0 ? .unread : nil
        guard let dominant else { return nil }
        var parts: [String] = []
        if waiting > 0 { parts.append("\(waiting) 个等你处理") }
        if failed > 0 { parts.append("\(failed) 个失败") }
        if running > 0 { parts.append("\(running) 个运行中") }
        if unreadCount > 0 { parts.append("\(unreadCount) 个有新内容") }
        return PhoneFoldSummary(mark: dominant, words: parts.joined(separator: " · "))
    }
    /**
     * True when two task summaries render identically in an Inbox row. For actively running rows (neither silent nor
     * holding an unrecognized request), volatile heartbeat timestamps (`updatedAt`, `live.lastEventAt`, `live.lastOutputAt`)
     * do not change any displayed text or timer, so SwiftUI can skip rebuilding the row and its `TimelineView` clock.
     */
    public static func sameVisibleRow(_ left: NativeJSON, _ right: NativeJSON) -> Bool {
        if left == right { return true }
        guard case let .object(a) = left, case let .object(b) = right,
              a["status"]?.string == "running", b["status"]?.string == "running" else { return false }
        for (key, lhs) in a where key != "updatedAt" && key != "live" {
            if b[key] != lhs { return false }
        }
        for key in b.keys where key != "updatedAt" && key != "live" && a[key] == nil { return false }
        let laValue = a["live"] ?? .null, lbValue = b["live"] ?? .null
        if laValue == lbValue { return true }
        guard case let .object(la) = laValue, case let .object(lb) = lbValue else { return false }
        let needsLastEventAt = la["silent"] == .bool(true) || lb["silent"] == .bool(true)
            || (la["unrecognized"] != nil && la["unrecognized"] != .null)
            || (lb["unrecognized"] != nil && lb["unrecognized"] != .null)
        for (key, lhs) in la where key != "lastOutputAt" && (needsLastEventAt || key != "lastEventAt") {
            if lb[key] != lhs { return false }
        }
        for key in lb.keys where key != "lastOutputAt" && (needsLastEventAt || key != "lastEventAt") && la[key] == nil {
            return false
        }
        return true
    }
    /**
     * Anchors a live run by `live.runStartedAt` (mirroring the web's `bySidebarRecency`) so background tool calls,
     * streaming deltas and heartbeat `updatedAt` updates never shuffle running rows. Falls back to `updatedAt` when
     * settled or when no valid `runStartedAt` is present.
     */
    private static func stableSortKey(_ task: NativeJSON) -> (at: Date, hasRunStart: Bool, id: String) {
        let id = task["id"].string ?? ""
        if let started = PhoneTime.parse(live(task)["runStartedAt"]) {
            return (started, true, id)
        }
        return (PhoneTime.parse(task["updatedAt"]) ?? .distantPast, false, id)
    }
    private static func isOrderedBefore(_ lhs: (at: Date, hasRunStart: Bool, id: String), _ rhs: (at: Date, hasRunStart: Bool, id: String)) -> Bool {
        if lhs.at != rhs.at { return lhs.at > rhs.at }
        if lhs.hasRunStart != rhs.hasRunStart { return lhs.hasRunStart }
        // Only live runs need an ID tie-breaker because the Host list can reorder them on updatedAt within the same millisecond.
        return lhs.hasRunStart ? lhs.id < rhs.id : false
    }
    /**
     * 等你处理 while something waits (ordered by `updatedAt`), 置顶 (every pinned session, anchored by `runStartedAt` while
     * running), 运行中 (anchored by `runStartedAt` so live activity never reorders rows), then saved projects in the Host's
     * saved workspace order while browsing (recency when searching), then conversations outside a project. A pinned session
     * also stays at the head of its own shelf. Archived sessions stay out; a search keeps every row in its own place.
     */
    public static func shelves(tasks: [NativeJSON], workspaces: [NativeJSON], teams: [NativeJSON]? = [], query: String = "",
                               approvals: Set<String> = []) -> [PhoneShelf] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let active = tasks.filter { !$0["archived"].bool && !PhoneSpaces.isHiddenAuxiliary($0) }
        let listed: [NativeJSON] = active
            .map { (task: $0, key: stableSortKey($0)) }
            .sorted { isOrderedBefore($0.key, $1.key) }
            .map(\.task)
        let waiting: [NativeJSON]
        if needle.isEmpty {
            let candidates: [(task: NativeJSON, at: Date, id: String)] = active.compactMap { task in
                let id = task["id"].string ?? ""
                guard inAttention(task, listedApproval: approvals.contains(id)) else { return nil }
                return (task, PhoneTime.parse(task["updatedAt"]) ?? .distantPast, id)
            }
            waiting = candidates.sorted { $0.at > $1.at }.map(\.task)
        } else {
            waiting = []
        }
        let waitingIds = Set(waiting.compactMap { $0["id"].string })
        // What is at work comes next, across projects, anchored by each run's start time so live updates never shuffle rows.
        let working = needle.isEmpty ? listed.filter { task in
            guard !waitingIds.contains(task["id"].string ?? "") else { return false }
            if let group = task["board"]["group"].string { return group == "running" }
            return ["running", "waiting-approval"].contains(task["status"].string ?? "")
        } : []
        let pinned = needle.isEmpty ? listed.filter { $0["pinned"].bool } : []
        let shelved = waitingIds.union(working.compactMap { $0["id"].string })
        var recencyOrder: [String] = [], grouped: [String: [NativeJSON]] = [:], labels: [String: String] = [:], other: [NativeJSON] = []
        for task in listed where !shelved.contains(task["id"].string ?? "") {
            let project = project(of: task, workspaces: workspaces)
            let label = project?["name"].string ?? project?["id"].string ?? "对话"
            if !needle.isEmpty, !(task["title"].string ?? "").lowercased().contains(needle), !label.lowercased().contains(needle) { continue }
            guard let id = project?["id"].string else { other.append(task); continue }
            if grouped[id] == nil { recencyOrder.append(id); labels[id] = label }
            grouped[id, default: []].append(task)
        }
        let order: [String]
        if needle.isEmpty {
            var seenProjects = Set<String>()
            var stableOrder: [String] = []
            for ws in workspaces {
                guard let id = ws["id"].string, id != "default", grouped[id] != nil, seenProjects.insert(id).inserted else { continue }
                stableOrder.append(id)
            }
            for id in recencyOrder where seenProjects.insert(id).inserted {
                stableOrder.append(id)
            }
            order = stableOrder
        } else {
            order = recencyOrder
        }
        func pinnedFirst(_ tasks: [NativeJSON]) -> [NativeJSON] { tasks.filter { $0["pinned"].bool } + tasks.filter { !$0["pinned"].bool } }
        let memberOrder = teams.map(PhoneTeamOrder.init)
        var result: [PhoneShelf] = []
        if !waiting.isEmpty { result.append(PhoneShelf(id: "waiting", label: "等你处理", tasks: pinnedFirst(waiting))) }
        if !pinned.isEmpty { result.append(PhoneShelf(id: "pinned", label: "置顶", tasks: pinned)) }
        if !working.isEmpty { result.append(PhoneShelf(id: "running", label: "运行中", tasks: working)) }
        for id in order { result.append(PhoneShelf(id: "project:" + id, label: labels[id] ?? id, tasks: pinnedFirst(grouped[id] ?? []), order: memberOrder)) }
        if !other.isEmpty { result.append(PhoneShelf(id: "other", label: "对话", tasks: pinnedFirst(other), order: memberOrder)) }
        return result
    }

    /** Readable summaries appear immediately. Only a confirmed body window can supply the extra team hierarchy. */
    public static func shelves(in snapshot: NativeJSON, teamsVisible: Bool, archived: Bool, query: String) -> [PhoneShelf] {
        let tasks = PhoneSpaces.tasks(snapshot, in: .code), workspaces = snapshot["catalog"]["workspaces"].array
        let teams = teamsVisible ? snapshot["teams"].array : nil
        return archived ? archivedShelves(tasks, workspaces: workspaces, teams: teams, query: query)
            : shelves(tasks: tasks, workspaces: workspaces, teams: teams, query: query, approvals: listedApprovals(snapshot))
    }

    public static func withoutTeams(_ snapshot: NativeJSON) -> NativeJSON {
        guard case var .object(value) = snapshot else { return snapshot }
        value.removeValue(forKey: "teams")
        if case let .array(tasks) = value["tasks"] {
            value["tasks"] = .array(tasks.map { task in
                guard task.object["teamOf"] != nil else { return task }
                var row = task.object; row.removeValue(forKey: "teamOf")
                return .object(row)
            })
        }
        return .object(value)
    }
}

/**
 * What VoiceOver says when the open session's state moves on its own: it waits for the person, it finished, or it
 * failed. Nothing for the first state seen, a state that stays, a stop the person asked for, or a connection that
 * dropped or came back; each delta of a reply is never spoken.
 */
public enum PhoneStatusSpeech {
    public static func words(from previous: PhoneRowStatus?, to next: PhoneRowStatus) -> String? {
        guard let previous, previous != next, previous != .frozen else { return nil }
        let live: Bool = switch previous { case .running, .silent, .waiting: true; default: false }
        switch next {
        case .waiting: return "等你处理"
        case .failed where live: return "运行失败"
        case .read where live, .unknown where live: return "已完成"
        default: return nil
        }
    }
}

