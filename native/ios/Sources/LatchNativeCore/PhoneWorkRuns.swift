import Foundation

/**
 * Consecutive finished steps as one counted row, by the web transcript's rule (`joinRuns`, `runWords`, `runGlyph` and
 * `capRows` in apps/web/src/conversation.ts): a read, listing, search, command or other call that finished and that no
 * person decided about runs together with its neighbours once there are three of them. A settled thought never ends a
 * run and is not counted. An edit, a person's decision, a verdict, a failure, a step with an unknown result, a subagent,
 * a command past 「操控这台 Mac」 and anything still running stays a row of its own.
 */
public enum PhoneWorkRuns {
    static let runMin = 3
    /** How many steps an opened run lists before 「显示其余 N 步」. */
    public static let stepCap = 8

    /** The rows of one work block; `liveId` is the thought still streaming, which stays out of a run until it settles. */
    public static func join(_ items: [PhoneWorkItem], liveId: String?) -> [PhoneWorkItem] {
        var out: [PhoneWorkItem] = [], run: [PhoneWorkItem] = []
        func flush() {
            if run.filter({ if case .tool = $0 { true } else { false } }).count >= runMin { out.append(.run(run)) } else { out += run }
            run = []
        }
        for item in items {
            let joins: Bool
            switch item {
            case let .thinking(message): joins = !liveThought(message, liveId: liveId)
            case let .tool(message): joins = canGroupStep(message)
            case .run: joins = false
            }
            if joins { run.append(item) } else { flush(); out.append(item) }
        }
        flush()
        return out
    }

    /** The tool messages of a run, in order. */
    public static func tools(_ items: [PhoneWorkItem]) -> [NativeJSON] {
        items.compactMap { if case let .tool(message) = $0 { message } else { nil } }
    }

    /** What a run did, counted from its steps, the most frequent first: 「运行 6 条命令，读取 5 个文件，另 3 项」. */
    public static func words(_ tools: [NativeJSON]) -> String {
        var counts: [String: Int] = [:]
        for message in tools {
            let tool = message["tool"]
            if isReview(tool) { counts["other", default: 0] += 1 }
            else if !tool["diffs"].array.isEmpty { counts["edit", default: 0] += 1 }
            else if let actions = shownActions(message) {
                for action in actions { let kind = action["kind"].string ?? "other"; counts[countOrder.contains(kind) ? kind : "other", default: 0] += 1 }
            } else {
                let kind = PhoneConversation.toolKind(message)
                let counted = kind == "move" || kind == "delete" ? "edit" : kind == "think" ? "other" : kind
                counts[countOrder.contains(counted) ? counted : "other", default: 0] += 1
            }
        }
        // Ties keep this order, as the web's stable sort does.
        let ordered = countOrder.enumerated().map { (index: $0.offset, kind: $0.element, count: counts[$0.element] ?? 0) }
            .sorted { $0.count != $1.count ? $0.count > $1.count : $0.index < $1.index }
        var parts: [String] = [], more = 0
        for entry in ordered where entry.count > 0 {
            if parts.count < 2 { parts.append(countWord(entry.kind, entry.count)) } else { more += entry.count }
        }
        if more > 0 { parts.append("另 \(more) 项") }
        return parts.joined(separator: "，")
    }

    public enum Glyph: String, Sendable { case read, search, steps }
    /** Reads or searches alone say so; anything mixed is a list of steps. */
    public static func glyph(_ tools: [NativeJSON]) -> Glyph {
        let kinds = tools.map(rowKind)
        if kinds.allSatisfy({ $0 == "read" }) { return .read }
        if kinds.allSatisfy({ $0 == "search" }) { return .search }
        return .steps
    }

    /**
     * An opened list cut after its first `stepCap` steps: what shows, what waits behind 「显示其余 N 步」 and how many steps
     * that is. A step that went wrong or waits, and what still runs or streams at the end, is never behind it. A rest of
     * one step is shown rather than replaced by a button.
     */
    public static func cap(_ rows: [PhoneWorkItem], liveId: String? = nil) -> (shown: [PhoneWorkItem], rest: [PhoneWorkItem], tail: [PhoneWorkItem], count: Int) {
        func steps(_ item: PhoneWorkItem) -> Int {
            switch item {
            case .tool: 1
            case .thinking: 0
            case let .run(items): tools(items).count
            }
        }
        // A closed run is one row of the list, whatever it holds.
        func weight(_ item: PhoneWorkItem) -> Int { if case .run = item { 1 } else { steps(item) } }
        var cut = 0, seen = 0
        while cut < rows.count, seen + weight(rows[cut]) <= stepCap { seen += weight(rows[cut]); cut += 1 }
        var end = rows.count
        while end > cut {
            switch rows[end - 1] {
            case let .thinking(message) where liveThought(message, liveId: liveId): end -= 1; continue
            case let .tool(message) where ["running", "queued"].contains(message["state"].string ?? ""): end -= 1; continue
            default: break
            }
            break
        }
        var index = cut
        while index < end {
            if case let .tool(message) = rows[index], alwaysShown(message) { cut = index + 1 }
            index += 1
        }
        let rest = Array(rows[cut..<end])
        let count = rest.reduce(0) { $0 + steps($1) }
        if count < 2 { return (rows, [], [], 0) }
        return (Array(rows[..<cut]), rest, Array(rows[end...]), count)
    }

    /**
     * A row that shows whatever is hidden around it: a call that waits for the person, one that failed, was refused,
     * cancelled or interrupted, one whose result is unknown or contradicts its approval, and a subagent that can still be
     * stopped or that holds such a step.
     */
    public static func alwaysShown(_ message: NativeJSON) -> Bool {
        if message["state"].string == "awaiting-approval" { return true }
        if !["completed", "running", "queued"].contains(shownState(message)) { return true }
        if ranDespite(message) { return true }
        let subagent = message["subagent"]
        guard case .object = subagent else { return false }
        return subagent["stoppable"].bool || ["failed", "unknown"].contains(subagent["status"].string ?? "")
            || subagent["steps"].array.contains(where: alwaysShown)
    }

    // MARK: The web's row rules

    private static let countOrder = ["edit", "read", "list", "search", "execute", "fetch", "other"]
    private static func countWord(_ kind: String, _ count: Int) -> String {
        switch kind {
        case "edit": "\(count) 次文件改动"
        case "read": "读取 \(count) 个文件"
        case "list": "列出 \(count) 个文件夹"
        case "search": "搜索 \(count) 次"
        case "execute": "运行 \(count) 条命令"
        case "fetch": "获取 \(count) 次"
        default: "\(count) 次工具调用"
        }
    }

    private static func liveThought(_ message: NativeJSON, liveId: String?) -> Bool {
        liveId != nil && message["id"].string == liveId && (message["text"].string ?? "").isEmpty
    }

    public static func canGroupStep(_ message: NativeJSON) -> Bool {
        guard message["state"].string == "completed", shownState(message) == "completed" else { return false }
        let tool = message["tool"]
        if tool["decision"] != .null || tool["blocked"] != .null || !tool["diffs"].array.isEmpty || isReview(tool) || separate(message) { return false }
        if case .object = tool["judged"], !quietJudgement(tool["judged"]) { return false }
        return !["edit", "delete", "move"].contains(rowKind(message))
    }

    /** A judgement that decided nothing a person needs to see: the call ran unasked, or Latch 内置's own model approved it. */
    private static func quietJudgement(_ judged: NativeJSON) -> Bool {
        judged["own"].bool ? judged["outcome"].string == "approved" : judged["outcome"].string == "unasked"
    }

    /** Subagents, attachments, queued calls, calls a model refused and commands past 「操控这台 Mac」 are rows of their own. */
    private static func separate(_ message: NativeJSON) -> Bool {
        if case .object = message["subagent"] { return true }
        if !message["attachments"].array.isEmpty || message["state"].string == "queued" { return true }
        if message["tool"]["judged"]["outcome"].string == "denied" { return true }
        guard PhoneConversation.toolKind(message) == "execute" else { return false }
        return bypassesComputer(command(message["tool"]["input"], singleLine: false) ?? PhoneConversation.toolLabel(message).object)
    }

    private static func isReview(_ tool: NativeJSON) -> Bool {
        guard case .object = tool["judged"] else { return false }
        return tool["judged"]["outcome"].string != "unasked" && !tool["judged"]["own"].bool && tool["blocked"] == .null
    }

    public static func shownState(_ message: NativeJSON) -> String {
        let state = message["state"].string ?? "completed", tool = message["tool"]
        if isReview(tool) && state == "failed" { return "completed" }
        if state == "failed" && tool["blocked"] != .null { return "blocked" }
        if message["interrupted"].bool && (state == "failed" || state == "cancelled") { return "interrupted" }
        if let unrun = PhoneConversation.unrun(message) { return unrun }
        if state == "failed" && (tool["output"].string ?? message["text"].string ?? "").contains("TOOL_OUTCOME_UNKNOWN") { return "unknown" }
        return state
    }

    private static func ranDespite(_ message: NativeJSON) -> Bool {
        guard let outcome = message["tool"]["decision"]["outcome"].string, outcome != "allowed" else { return false }
        if ["awaiting-approval", "queued"].contains(message["state"].string ?? "") { return false }
        return PhoneConversation.unrun(message) == nil
    }

    private static let compoundCommandRegex = try! NSRegularExpression(pattern: #"[|;&<>`\n]|\$\("#)
    private static let cuaDriverRegex = try! NSRegularExpression(pattern: #"(^|[\s;&|()`'"/])cua-driver(\s|$|['";&|)])"#)
    private static let cuaDoMcpRegex = try! NSRegularExpression(pattern: #"(^|[\s;&|()`'"/])cua\s+(?:do|mcp)(\s|$)"#)

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    /** What the Harness says a plain command does (Codex); a compound line stays the command it is. */
    private static func shownActions(_ message: NativeJSON) -> [NativeJSON]? {
        let tool = message["tool"], actions = tool["actions"].array
        guard !actions.isEmpty, tool["kind"].string == nil || tool["kind"].string == "execute",
              !["awaiting-approval", "queued"].contains(message["state"].string ?? ""),
              let line = command(tool["input"], singleLine: true),
              !matches(compoundCommandRegex, in: line) else { return nil }
        return actions
    }

    private static func rowKind(_ message: NativeJSON) -> String {
        guard let actions = shownActions(message) else { return PhoneConversation.toolKind(message) }
        return actions.allSatisfy { $0["kind"].string == "read" } ? "read" : "search"
    }

    private static func command(_ input: NativeJSON, singleLine: Bool) -> String? {
        guard let text = input.string, text.utf8.count <= 65_536, let value = try? NativeJSON.decode(Data(text.utf8)), case .object = value else { return nil }
        for name in ["command", "cmd"] {
            if let found = value[name].string, !found.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !singleLine || !found.contains("\n") { return found }
        }
        return nil
    }

    private static func bypassesComputer(_ command: String) -> Bool {
        matches(cuaDriverRegex, in: command) || matches(cuaDoMcpRegex, in: command)
    }
}

/**
 * Turn-level disclosure memory for work runs, individual tool steps, settled thoughts and capped run tails.
 * Keying open state by member message IDs instead of transient SwiftUI row identity preserves what the reader
 * opened when standalone steps merge into a counted `.run` (`1 -> 2 -> 3`), when parallel commands finish out
 * of order and change a run's leading ID, or when an open run grows or splits during streaming.
 */
public struct PhoneWorkDisclosure: Equatable, Sendable {
    public private(set) var openRuns: Set<String> = []
    public private(set) var openSteps: Set<String> = []
    public private(set) var openRests: Set<String> = []
    public private(set) var thoughtChoices: [String: Bool] = [:]

    public init() {}

    public static func memberIds(_ items: [PhoneWorkItem]) -> [String] {
        var ids: [String] = []
        func collect(_ list: [PhoneWorkItem]) {
            for item in list {
                switch item {
                case let .tool(message), let .thinking(message):
                    if let id = message["id"].string, !id.isEmpty { ids.append(id) }
                case let .run(nested):
                    collect(nested)
                }
            }
        }
        collect(items)
        return ids
    }

    public func isRunOpen(_ items: [PhoneWorkItem]) -> Bool {
        Self.memberIds(items).contains { openRuns.contains($0) }
    }

    public mutating func setRunOpen(_ items: [PhoneWorkItem], open: Bool) {
        let ids = Self.memberIds(items)
        if open {
            openRuns.formUnion(ids)
        } else {
            openRuns.subtract(ids)
        }
    }

    public mutating func toggleRun(_ items: [PhoneWorkItem], currentlyOpen: Bool? = nil) {
        let wasOpen = currentlyOpen ?? isRunOpen(items)
        setRunOpen(items, open: !wasOpen)
    }

    /** Absorbs newly joined sibling IDs into an already-open run without mutating closed runs. */
    public mutating func syncOpenRun(_ items: [PhoneWorkItem]) {
        let ids = Self.memberIds(items)
        guard ids.contains(where: { openRuns.contains($0) }), !ids.allSatisfy({ openRuns.contains($0) }) else { return }
        openRuns.formUnion(ids)
    }

    public func isStepOpen(_ id: String?) -> Bool {
        guard let id, !id.isEmpty else { return false }
        return openSteps.contains(id)
    }

    /**
     * Updates a single tool step's disclosure state. Opening a standalone step (`inRun == false`) also marks its ID
     * in `openRuns` so if later completions merge it into a `.run`, both the new `.run` and the step stay open.
     * Inside an already-open `.run` (`inRun == true`), toggling a child step leaves the parent `.run` open.
     */
    public mutating func setStepOpen(_ id: String?, open: Bool, inRun: Bool) {
        guard let id, !id.isEmpty else { return }
        if open {
            openSteps.insert(id)
            if !inRun { openRuns.insert(id) }
        } else {
            openSteps.remove(id)
            if !inRun { openRuns.remove(id) }
        }
    }

    public mutating func toggleStep(_ id: String?, inRun: Bool, currentlyOpen: Bool? = nil) {
        let wasOpen = currentlyOpen ?? isStepOpen(id)
        setStepOpen(id, open: !wasOpen, inRun: inRun)
    }

    public func isRestOpen(_ items: [PhoneWorkItem]) -> Bool {
        Self.memberIds(items).contains { openRests.contains($0) }
    }

    public mutating func setRestOpen(_ items: [PhoneWorkItem], open: Bool) {
        let ids = Self.memberIds(items)
        if open {
            openRests.formUnion(ids)
        } else {
            openRests.subtract(ids)
        }
    }

    public mutating func syncOpenRest(_ items: [PhoneWorkItem]) {
        let ids = Self.memberIds(items)
        guard ids.contains(where: { openRests.contains($0) }), !ids.allSatisfy({ openRests.contains($0) }) else { return }
        openRests.formUnion(ids)
    }

    public func thoughtChoice(_ id: String?) -> Bool? {
        guard let id, !id.isEmpty else { return nil }
        return thoughtChoices[id]
    }

    public mutating func setThoughtChoice(_ id: String?, open: Bool, keepRunOpen: Bool = false, inRun: Bool = false) {
        guard let id, !id.isEmpty else { return }
        thoughtChoices[id] = open
        if open && keepRunOpen && !inRun {
            openRuns.insert(id)
        } else if !open && !inRun {
            openRuns.remove(id)
        }
    }
}
