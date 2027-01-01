import Foundation

/** A subagent's row, as the web draws it: its name, role, live ticker, brief, steps, result, and 停止 where it can be stopped alone. */
public struct PhoneSubagentRow: Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let role: String?
    public let model: String?
    public let workspaceMode: String?
    public let observability: String?
    public let prompt: String?
    public let description: String?
    public let result: String?
    public let error: String?
    public let ticker: String?
    public let stepCount: Int
    /** Raw Host status (`running`, `waiting`, `done`, `failed`, `cancelled`, `unknown`). */
    public let rawStatus: String?
    /** Nothing said, nothing shown. */
    public let status: String?
    public let waiting: Bool
    public let stopping: Bool
    public let canStop: Bool
    public let truncated: Bool
    public let durationMs: UInt64?
    public let startedAt: Date?
    public let tokens: UInt64?
    public let steps: [NativeJSON]
}

public enum PhoneSubagentBlockItem: Equatable, Sendable {
    case work(PhoneWorkItem)
    case group([NativeJSON])
    public var key: String {
        switch self {
        case let .work(item): item.key
        case let .group(messages): "group:" + (messages.first?["id"].string ?? "")
        }
    }
}

public enum PhoneSubagents {
    private static let words = ["running": "运行中", "waiting": "等你处理", "done": "已完成", "failed": "失败", "cancelled": "已停止", "unknown": "状态未知"]
    private static let groupOrder = ["running", "waiting", "failed", "cancelled", "unknown", "done"]
    private static let workspaceWords = ["branch": "独立分支", "share": "共享工作树", "worktree": "工作树"]

    private static func firstLine(_ text: String?, max: Int = 200) -> String? {
        guard let line = text?.split(separator: "\n").map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }).first(where: { !$0.isEmpty }) else { return nil }
        return line.count > max ? String(line.prefix(max)) + "…" : line
    }

    /** Avoids duplicating "子 Agent 子 Agent" when an unnamed child uses the default title outside a group. */
    public static func displayTitle(_ title: String, inGroup: Bool) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "子 Agent" }
        if inGroup || trimmed == "子 Agent" || trimmed.hasPrefix("子 Agent ") { return trimmed }
        return "子 Agent " + trimmed
    }

    /** Formats subagent duration concisely with tabular digits (`42s`, `1m 18s`). */
    public static func formatDuration(seconds: TimeInterval) -> String? {
        guard seconds.isFinite, seconds >= 1 else { return nil }
        let whole = Int(seconds.rounded(.down))
        if whole < 60 { return "\(whole)s" }
        let mins = whole / 60, secs = whole % 60
        if mins < 60 { return secs == 0 ? "\(mins)m" : "\(mins)m \(secs)s" }
        let hours = mins / 60, remMins = mins % 60
        return remMins == 0 ? "\(hours)h" : "\(hours)h \(remMins)m"
    }

    public static func formatTokens(_ count: UInt64) -> String? {
        guard count > 0 else { return nil }
        if count >= 1_000_000 { return String(format: "%.1fM", Double(count) / 1_000_000) }
        if count >= 1_000 { return String(format: "%.1fk", Double(count) / 1_000) }
        return "\(count)"
    }

    private static func isWaitPlaceholder(_ text: String?) -> Bool {
        guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines),
              trimmed.range(of: #"^Waiting for [^\r\n]+ to (?:finish|report|complete|return)\b[^\r\n]*\.?$"#,
                            options: [.regularExpression, .caseInsensitive]) != nil else { return false }
        return true
    }

    private static func directLeafAction(_ steps: [NativeJSON], hasNested: Bool) -> String? {
        if let activeTool = steps.last(where: { $0["role"].string == "tool" && $0["subagent"] == .null && $0["state"].string == "running" }) {
            let label = PhoneConversation.toolLabel(activeTool)
            return firstLine([label.verb, label.object].compactMap { $0 }.joined(separator: " "))
        }
        if let recent = steps.last(where: {
            ($0["role"].string == "tool" && $0["subagent"] == .null)
                || ($0["role"].string == "assistant" && $0["subagent"] == .null
                    && !($0["text"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && (!hasNested || !isWaitPlaceholder($0["text"].string)))
        }) {
            if recent["role"].string == "tool" {
                let label = PhoneConversation.toolLabel(recent)
                return firstLine([label.verb, label.object].compactMap { $0 }.joined(separator: " "))
            }
            return firstLine(recent["text"].string)
        }
        return nil
    }

    private static func recursiveStepCount(_ agent: NativeJSON, depth: Int = 0) -> Int {
        let steps = Array(agent["steps"].array.prefix(200))
        var directTools = 0
        var nestedTools = 0
        var childCount = 0
        for step in steps {
            if case .object = step["subagent"] {
                childCount += 1
                nestedTools += depth < 4 ? max(1, recursiveStepCount(step["subagent"], depth: depth + 1)) : 1
            } else if step["role"].string == "tool" {
                directTools += 1
            }
        }
        let reported = Int(agent["stats"]["toolCount"].integer ?? 0)
        return childCount == 0 ? max(reported, directTools) : max(reported, directTools + nestedTools)
    }

    public static func ticker(_ agent: NativeJSON, approval: NativeJSON? = nil) -> String? {
        if let approval, case .object = approval {
            let heading = PhoneConversation.toolHeading(approval["tool"], toolName: approval["toolName"].string)
            return firstLine("等你批准：" + heading)
        }
        let steps = agent["steps"].array
        let hasNested = steps.contains { $0["subagent"] != .null }
        if let active = steps.last(where: {
            ($0["subagent"] != .null && ["running", "waiting"].contains($0["subagent"]["status"].string ?? ""))
                || ($0["role"].string == "tool" && $0["subagent"] == .null && $0["state"].string == "running")
        }) {
            if active["subagent"] != .null {
                var currentChild = active["subagent"]
                for depth in 1...4 {
                    if depth < 4, let deeper = currentChild["steps"].array.last(where: {
                        $0["subagent"] != .null && ["running", "waiting"].contains($0["subagent"]["status"].string ?? "")
                    }) {
                        currentChild = deeper["subagent"]
                        continue
                    }
                    let childTitle = currentChild["title"].string ?? "子 Agent"
                    let childSteps = currentChild["steps"].array
                    let childHasNested = childSteps.contains { $0["subagent"] != .null }
                    if let action = directLeafAction(childSteps, hasNested: childHasNested) {
                        return firstLine("\(childTitle) · \(action)")
                    }
                    return firstLine("子 Agent \(childTitle) 运行中")
                }
            }
            let label = PhoneConversation.toolLabel(active)
            return firstLine([label.verb, label.object].compactMap { $0 }.joined(separator: " "))
        }
        let said = agent["result"].string ?? agent["team"]["result"].string ?? agent["error"].string ?? agent["team"]["failure"].string
            ?? steps.last(where: {
                $0["role"].string != "tool" && $0["role"].string != "user" && $0["subagent"] == .null
                    && !($0["text"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && (!hasNested || !isWaitPlaceholder($0["text"].string))
            })?["text"].string
        if let summary = firstLine(said) { return summary }
        // While running between tool calls, show the latest completed tool step instead of going blank.
        if ["running", "waiting"].contains(agent["status"].string ?? "") {
            if let text = directLeafAction(steps, hasNested: hasNested) { return text }
            if agent["observability"].string == "envelope" { return "后台运行中" }
        }
        return nil
    }

    /**
     * `requested`: this phone sent a stop the Host has not shown yet. A row reads 正在停止… until the subagent says it
     * stopped, never 已停止 before. `canStop`: this phone may stop the session (`view`) and hears the Mac now.
     */
    public static func row(_ message: NativeJSON, requested: Bool, canStop: Bool, approval: NativeJSON? = nil) -> PhoneSubagentRow? {
        let agent = message["subagent"]
        guard case .object = agent, let id = message["id"].string, !id.isEmpty, id.utf8.count <= 256 else { return nil }
        let title = agent["title"].string ?? "子 Agent"
        let stoppable = agent["stoppable"].bool
        let stopping = agent["stopping"].bool || (requested && stoppable)
        let hasApproval = approval != nil && approval != .null
        let rawStatus = hasApproval ? "waiting" : agent["status"].string
        let steps = Array(agent["steps"].array.prefix(200))
        let totalSteps = recursiveStepCount(agent)
        let rawRole = agent["role"].string?.trimmingCharacters(in: .whitespacesAndNewlines)
        let role = (rawRole?.isEmpty == false && rawRole != title) ? rawRole : nil
        let startedAt = PhoneTime.parse(agent["stats"]["startedAt"])
            ?? PhoneTime.parse(message["startedAt"])
            ?? PhoneTime.parse(message["createdAt"])
        let completedAt = PhoneTime.parse(agent["stats"]["completedAt"])
            ?? PhoneTime.parse(message["completedAt"])
        let durationMs: UInt64? = agent["stats"]["durationMs"].integer ?? {
            guard let start = startedAt, let end = completedAt, end >= start else { return nil }
            return UInt64((end.timeIntervalSince(start) * 1000).rounded())
        }()
        let usage = agent["stats"]["usage"]
        let tokens: UInt64? = {
            if let direct = agent["stats"]["totalTokens"].integer ?? agent["stats"]["tokens"].integer, direct > 0 { return direct }
            let input = usage["inputTokens"].integer ?? 0
            let output = usage["outputTokens"].integer ?? 0
            let sum = input + output
            return sum > 0 ? sum : nil
        }()
        return PhoneSubagentRow(
            id: id,
            title: title,
            role: role,
            model: agent["model"].string,
            workspaceMode: agent["workspaceMode"].string.flatMap { workspaceWords[$0] },
            observability: agent["observability"].string,
            prompt: agent["prompt"].string?.trimmingCharacters(in: .whitespacesAndNewlines),
            description: agent["description"].string?.trimmingCharacters(in: .whitespacesAndNewlines),
            result: (agent["result"].string ?? agent["team"]["result"].string)?.trimmingCharacters(in: .whitespacesAndNewlines),
            error: (agent["error"].string ?? agent["team"]["failure"].string)?.trimmingCharacters(in: .whitespacesAndNewlines),
            ticker: ticker(agent, approval: hasApproval ? approval : nil),
            stepCount: totalSteps,
            rawStatus: rawStatus,
            status: stopping ? "正在停止…" : rawStatus.flatMap { words[$0] },
            waiting: !stopping && rawStatus == "waiting",
            stopping: stopping,
            canStop: canStop && stoppable && !stopping,
            truncated: agent["truncated"].bool,
            durationMs: durationMs,
            startedAt: startedAt,
            tokens: tokens,
            steps: steps
        )
    }

    /** Gathers two or more consecutive subagent rows into one collapsible group, mirroring the web's `gathered`. */
    public static func gather(_ items: [PhoneWorkItem]) -> [PhoneSubagentBlockItem] {
        var result: [PhoneSubagentBlockItem] = []
        for item in items {
            if case let .tool(message) = item, case .object = message["subagent"] {
                if case var .group(messages) = result.last {
                    messages.append(message)
                    result[result.count - 1] = .group(messages)
                } else {
                    result.append(.group([message]))
                }
            } else {
                result.append(.work(item))
            }
        }
        return result.map { entry in
            if case let .group(messages) = entry, messages.count == 1 { return .work(.tool(messages[0])) }
            return entry
        }
    }

    public struct Delegation: Identifiable, Sendable {
        public let id: String
        public let userMessageId: String?
        public fileprivate(set) var members: [NativeJSON] = []
    }

    /** Reuse the reader's joined pages and turn boundaries, including steered prompts. */
    public static func delegations(_ turns: [PhoneTurn]) -> [Delegation] {
        var groups: [Delegation] = []
        var indices: [String: Int] = [:]
        var seen = Set<String>()
        for turn in turns {
            for message in turn.replies {
                guard case .object = message["subagent"], let row = message["id"].string, seen.insert(row).inserted else { continue }
                let team = message["subagent"]["team"]
                let user = turn.user?["id"].string
                let id = team["id"].string ?? user ?? "lead"
                if indices[id] == nil {
                    indices[id] = groups.count
                    groups.append(Delegation(id: id, userMessageId: team["userMessageId"].string ?? user))
                }
                if let index = indices[id] { groups[index].members.append(message) }
            }
        }
        return groups.reversed()
    }

    public static func groupCounts(_ messages: [NativeJSON], approvals: [NativeJSON] = [], connected: Bool = true) -> [(status: String, words: String, count: Int)] {
        let waiting = Set(approvals.compactMap { $0["subagentId"].string })
        var counts: [String: Int] = [:]
        for message in messages {
            let hasApproval = message["id"].string.map(waiting.contains) == true
            let reported = hasApproval ? "waiting" : message["subagent"]["status"].string ?? "unknown"
            let stale = !connected && (reported == "running" || reported == "waiting")
            counts[stale || words[reported] == nil ? "unknown" : reported, default: 0] += 1
        }
        return groupOrder.compactMap { status in
            guard let count = counts[status], let label = words[status] else { return nil }
            return (status, label, count)
        }
    }
}

/**
 * The stops this phone sent that the Host has not shown yet, as the web's row keeps them: one goes on any failure or
 * unknown answer, and once the Host reports the subagent stopping or no longer stoppable. Rows show what the Host read back.
 * Background work is kept beside them by `PhoneBackgroundWork.stopKey`.
 */
public struct PhoneSubagentStops: Equatable, Sendable {
    public private(set) var requested: Set<String> = []
    public init() {}
    public func contains(_ id: String) -> Bool { requested.contains(id) }
    public mutating func begin(_ id: String) -> Bool { requested.insert(id).inserted }
    /** Answered: kept only while the Host has not yet said otherwise; failed or unknown: gone. */
    public mutating func answered(_ id: String, ok: Bool) { if !ok { requested.remove(id) } }
    public mutating func observe(_ detail: NativeJSON) {
        // Called on every streamed delta: with no stop asked for there is nothing to keep or drop.
        guard !requested.isEmpty else { return }
        func rows(_ messages: [NativeJSON]) -> [NativeJSON] {
            messages.flatMap { message -> [NativeJSON] in message["subagent"] == .null ? [] : [message] + rows(message["subagent"]["steps"].array) }
        }
        let background = detail["background"].array.compactMap { row in row["id"].string.map { (PhoneBackgroundWork.stopKey($0), row) } }
        let found = Dictionary(rows(detail["messages"].array).compactMap { row in row["id"].string.map { ($0, row["subagent"]) } } + background, uniquingKeysWith: { a, _ in a })
        requested = requested.filter { id in found[id].map { $0["stoppable"].bool && !$0["stopping"].bool } ?? false }
    }
}

extension PhoneSubagentStops {
    /**
     * The App's 停止 on a row, start to answer: marked stopping, sent, and the mark dropped on any failure or unknown
     * answer. `current` says the App still shows this connection; when it does not, nothing is touched. Nil: not sent,
     * since a stop of that row is already on its way.
     */
    @MainActor public static func run(_ id: String, get: () -> PhoneSubagentStops, set: (PhoneSubagentStops) -> Void,
        current: () -> Bool, send: () async throws -> Void) async -> Result<Void, Error>? {
        var stops = get()
        guard stops.begin(id) else { return nil }
        set(stops)
        do {
            try await send()
            guard current() else { return .success(()) }
            stops = get(); stops.answered(id, ok: true); set(stops)
            return .success(())
        } catch {
            guard current() else { return .failure(error) }
            stops = get(); stops.answered(id, ok: false); set(stops)
            return .failure(error)
        }
    }
}

/** Resending a turn: the person's own words, and what to say first when the earlier try may have changed something. */
public struct PhoneRetry: Equatable, Sendable {
    public let prompt: String
    public let warning: String?
}

/** What a settled turn offers, as the web's turn footer: 复制, 重试 on the newest one, and 从这里分叉. */
public struct PhoneTurnActions: Equatable, Sendable {
    public let copy: String?
    public let retry: PhoneRetry?
    /** The message a fork keeps up to: the turn's last. */
    public let forkFrom: String?
    /** What a turn that went wrong offers beside its reason; its 重试 is there then, and not among these. */
    public var next: PhoneNextSteps?
    public var isEmpty: Bool { copy == nil && retry == nil && forkFrom == nil }
    public static let none = PhoneTurnActions(copy: nil, retry: nil, forkFrom: nil)

    /**
     * `canSend`: this phone may type into the session now; `canFork`: the Host offers forks (`features.fork`) and this
     * phone may start a session. A running turn offers nothing. `reseeds`: its failure offers 带文字记录重新开始 instead of
     * 重试 (`PhoneSessionAccounts.reseedNote`). `ended`: the session at rest, for what a turn that went wrong offers.
     */
    public static func of(_ turn: PhoneTurn, latest: Bool, running: Bool, canSend: Bool, canFork: Bool, reseeds: Bool = false,
                          ended: PhoneNextSteps.Context? = nil) -> PhoneTurnActions {
        guard !running else { return .none }
        let text = PhoneConversation.turnText(turn)
        var retry: PhoneRetry?
        // Nobody wrote what opened a turn of the Harness's own, so there is nothing to send again.
        if latest, canSend, !reseeds, let user = turn.user, user["ownTurn"] == .null {
            let prompt = resendText(user)
            if !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { retry = PhoneRetry(prompt: prompt, warning: resendWarning(turn)) }
        }
        let end = (turn.replies.last ?? turn.user)?["id"].string, forkFrom = canFork ? end.flatMap { $0.hasPrefix("live:") ? nil : $0 } : nil
        let next = latest && !reseeds ? ended.flatMap { PhoneNextSteps.of(turn, retry: retry, canFork: forkFrom != nil, in: $0) } : nil
        return PhoneTurnActions(copy: text.isEmpty ? nil : text, retry: next == nil ? retry : nil, forkFrom: forkFrom, next: next)
    }
    /**
     * What resending sends again: the person's words, without the Host's note about an undo. A fork's text record of its
     * source stays unless the Harness forked its own record. The Host counts `prefixLength` in UTF-16 units.
     */
    public static func resendText(_ message: NativeJSON) -> String {
        let text = message["text"].string ?? ""
        let own = message["forkContext"] != .null && message["nativeFork"].bool
            ? message["forkContext"]["prefixLength"].integer ?? 0 : message["importContext"]["prefixLength"].integer ?? 0
        let units = Array(text.utf16)
        var rest = String(decoding: units[min(Int(clamping: own), units.count)...], as: UTF16.self)
        if rest.hasPrefix("[Latch] ") { rest = rest.range(of: "\n\n").map { String(rest[$0.upperBound...]) } ?? "" }
        return rest
    }
    private static let harmless: Set<String> = ["read", "search", "think", "fetch"]
    /** The web's confirmation before resending a turn whose tools may have changed something; nil when none did. */
    public static func resendWarning(_ turn: PhoneTurn) -> String? {
        var edits = 0, commands = 0, others = 0, unknown = 0
        for message in turn.replies where message["role"].string == "tool" {
            let kind = message["tool"]["kind"].string
            if let kind, harmless.contains(kind) { continue }
            let state = message["state"].string
            if state == nil || state == "queued" || state == "awaiting-approval" { continue }
            if PhoneConversation.unrun(message) != nil || (message["tool"]["blocked"] != .null && message["startedAt"] == .null) { continue }
            let output = message["tool"]["output"].string ?? message["text"].string ?? ""
            if state == "running" || output.contains("TOOL_OUTCOME_UNKNOWN") { unknown += 1 }
            else if state == "cancelled" && output.contains("TOOL_NOT_STARTED") { continue }
            else if ["edit", "delete", "move"].contains(kind ?? "") { edits += 1 }
            else if kind == "execute" { commands += 1 }
            else { others += 1 }
        }
        let done = edits + commands + others
        guard done > 0 || unknown > 0 else { return nil }
        var parts: [String] = []
        if done > 0 {
            let what = [edits > 0 ? "修改 \(edits) 个文件" : "", commands > 0 ? "运行 \(commands) 条命令" : "", others > 0 ? "调用 \(others) 次其他工具" : ""].filter { !$0.isEmpty }
            parts.append("上一次已经执行了 \(done) 个操作：" + what.joined(separator: "、") + "。")
        }
        if unknown > 0 { parts.append("上一次有 \(unknown) 个操作结果未知，可能已经执行。") }
        parts.append("重新发送后，Harness 可能再次执行它们。")
        return parts.joined()
    }
}

/** Queue writes are bound to the order and running turn shown by the Host. */
public enum PhoneQueueControl {
    case reorder, steer, interrupt, edit, remove, send, resume, clear

    public init?(_ write: NativePendingWrite) {
        guard let method = NativeHTTPMethod(rawValue: write.method), let action = Self.action(method, write.path) else { return nil }
        self = action
    }
    static func action(_ method: NativeHTTPMethod, _ path: String) -> Self? {
        let id = "[A-Za-z0-9_-]{1,160}"
        let queue = "/link/api/tasks/" + id + "/queue"
        if method == .put, LinkBytes.matches(path, queue) { return .reorder }
        if method == .post, LinkBytes.matches(path, queue + "/resume") { return .resume }
        if method == .post, LinkBytes.matches(path, queue + "/clear") { return .clear }
        let item = queue + "/" + id
        if method == .patch, LinkBytes.matches(path, item) { return .edit }
        if method == .delete, LinkBytes.matches(path, item) { return .remove }
        if method == .post, LinkBytes.matches(path, item + "/send") { return .send }
        if method == .post, LinkBytes.matches(path, item + "/steer") { return .steer }
        if method == .post, LinkBytes.matches(path, item + "/interrupt") { return .interrupt }
        return nil
    }

    public static func reorder(session: String, revision: UInt64, base: [String], order: [String]) throws -> NativePendingWrite {
        let path = "/link/api/tasks/\(session)/queue"
        let ids = Set(base)
        guard action(.put, path) == .reorder, revision <= LinkBytes.maximumInteger, !base.isEmpty, base.count == order.count, ids.count == base.count,
              ids == Set(order), base.allSatisfy({ LinkBytes.matches($0, "[A-Za-z0-9_-]{1,160}") }) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .put, path: path, fields: [
            "baseRevision": .number(Double(revision)), "baseOrder": .array(base.map(NativeJSON.string)), "order": .array(order.map(NativeJSON.string)),
        ])
    }

    public static func resume(
        session: String,
        orderRevision: UInt64,
        items: [(id: String, contentRevision: UInt64)],
        mode: String,
        runId: String? = nil
    ) throws -> NativePendingWrite {
        let path = "/link/api/tasks/\(session)/queue/resume"
        let ids = Set(items.map(\.id))
        guard action(.post, path) == .resume, orderRevision <= LinkBytes.maximumInteger, !items.isEmpty, items.count <= 1000,
              ids.count == items.count, mode == "arm" || mode == "send",
              items.allSatisfy({ LinkBytes.matches($0.id, "[A-Za-z0-9_-]{1,160}") && $0.contentRevision <= LinkBytes.maximumInteger }) else {
            throw NativeFailure.invalidRecord
        }
        var fields: [String: NativeJSON] = [
            "orderRevision": .number(Double(orderRevision)),
            "items": .array(items.map { .object(["id": .string($0.id), "contentRevision": .number(Double($0.contentRevision))]) }),
            "mode": .string(mode),
        ]
        if mode == "arm", let runId {
            guard LinkBytes.matches(runId, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}") else { throw NativeFailure.invalidRecord }
            fields["runId"] = .string(runId)
        }
        return try NativePendingWrite(method: .post, path: path, fields: fields)
    }

    public static func clear(session: String, orderRevision: UInt64, scope: String, ids: [String]) throws -> NativePendingWrite {
        let path = "/link/api/tasks/\(session)/queue/clear"
        guard action(.post, path) == .clear, orderRevision <= LinkBytes.maximumInteger, scope == "all" || scope == "dropped",
              !ids.isEmpty, ids.count <= 1000, Set(ids).count == ids.count,
              ids.allSatisfy({ LinkBytes.matches($0, "[A-Za-z0-9_-]{1,160}") }) else {
            throw NativeFailure.invalidRecord
        }
        return try NativePendingWrite(method: .post, path: path, fields: [
            "orderRevision": .number(Double(orderRevision)),
            "scope": .string(scope),
            "ids": .array(ids.map(NativeJSON.string)),
        ])
    }

    public static func steer(session: String, item: String, run: String, contentRevision: UInt64) throws -> NativePendingWrite {
        try named(.steer, "steer", session, item, run, contentRevision)
    }
    /** Stops the named run and sends this item next. The Host answers once the run has settled. */
    public static func interrupt(session: String, item: String, run: String, contentRevision: UInt64) throws -> NativePendingWrite {
        try named(.interrupt, "interrupt", session, item, run, contentRevision)
    }
    private static func named(_ control: Self, _ action: String, _ session: String, _ item: String, _ run: String, _ contentRevision: UInt64) throws -> NativePendingWrite {
        let path = "/link/api/tasks/\(session)/queue/\(item)/\(action)"
        guard Self.action(.post, path) == control, contentRevision <= LinkBytes.maximumInteger,
              LinkBytes.matches(run, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}") else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: path, fields: [
            "runId": .string(run), "contentRevision": .number(Double(contentRevision)),
        ])
    }

    /** 「14:31 发送」, for an item that waits for its time (`PromptQueueItem.sendAt`). */
    public static func due(_ item: NativeJSON, now: Date) -> String? {
        PhoneTime.parse(item["sendAt"]).map { PhoneTime.due($0, now: now) + " 发送" }
    }

    /** Resolves the active run ID from the freshest summary or detail payload, including `live.runId`. */
    public static func activeRunId(detail: NativeJSON, summary: NativeJSON) -> String? {
        for source in [summary, detail["summary"]] {
            if let run = source["runId"].string, !run.isEmpty { return run }
            if let live = source["live"]["runId"].string, !live.isEmpty { return live }
        }
        return nil
    }

    var pendingWords: String {
        switch self {
        case .reorder: "队列顺序待确认"
        case .steer: "追加结果待确认"
        case .edit: "排队消息的修改结果待确认"
        case .remove: "排队消息的移除结果待确认"
        case .send, .interrupt: "排队消息的发送结果待确认"
        case .resume: "排队确认结果待核对"
        case .clear: "清空队列结果待确认"
        }
    }

    func confirmed(by answer: NativeJSON) -> Bool {
        let key = switch self {
        case .reorder: "ordered"
        case .steer: "steered"
        case .edit: "edited"
        case .remove, .clear: "removed"
        case .send, .interrupt: "accepted"
        case .resume: "resumed"
        }
        return answer[key] == .bool(true)
    }
}

/** A tap follows the item across edits, never across turns or between steering and starting a turn. */
public enum PhoneQueueDelivery: Sendable, Equatable {
    case steer(String), interrupt(String), send, retry

    /** `interrupts`: the Host can stop the run for the first waiting item, offered where the run cannot take that item in. */
    public init?(item: NativeJSON, detail: NativeJSON, summary: NativeJSON, control: Bool, stopping: Bool, resumeSupported: Bool = false, interrupts: Bool = false) {
        guard !stopping, let id = item["id"].string, let state = item["state"].string,
              state == "waiting" || state == "parked" else { return nil }
        if item["sendAt"] != .null {
            // It waits for a time and not for a turn: no run takes it in, and whatever stands before it does not hold it.
            guard !PhoneSessionMenu.active(summary), !PhoneSessionMenu.active(detail["summary"]),
                  item["delivery"] == .null, detail["approvals"].array.isEmpty else { return nil }
            self = .send
        } else if PhoneSessionMenu.active(summary) || PhoneSessionMenu.active(detail["summary"]) {
            if item["delivery"] == .null, control, detail["steer"].bool, item["canSteer"].bool,
               (item["attachmentCount"].integer ?? 0) == 0 || detail["steerAttachments"].bool,
               let run = PhoneFollowUp.attachmentSteerRun(summary: summary, detail: detail) {
                self = .steer(run)
            } else {
                let first = detail["queue"].array.first { $0["state"].string == "waiting" && $0["delivery"] == .null }
                guard interrupts, first?["id"].string == id, let run = detail["summary"]["runId"].string, summary["runId"] == .null || summary["runId"].string == run
                else { return nil }
                self = .interrupt(run)
            }
        } else {
            let queue = detail["queue"].array
            guard queue.first?["id"].string == id,
                  detail["approvals"].array.isEmpty else { return nil }
            switch item["delivery"] {
            case .null:
                let queueHealthy = queue.allSatisfy { $0["state"].string == "waiting" && $0["delivery"] == .null }
                guard (state == "waiting" && queueHealthy) || (state == "parked" && !resumeSupported) else { return nil }
                self = .send
            case .string("uncertain") where state == "parked": self = .retry
            default: return nil
            }
        }
    }

    public func request(session: String, row: PhoneQueueEdit) throws -> NativePendingWrite {
        switch self {
        case .steer(let run):
            try PhoneQueueControl.steer(session: session, item: row.id, run: run, contentRevision: row.contentRevision)
        case .interrupt(let run):
            try PhoneQueueControl.interrupt(session: session, item: row.id, run: run, contentRevision: row.contentRevision)
        case .send, .retry: try row.send()
        }
    }
}

/** A native transcript window may carry only a preview. Never put that preview into an editable field. */
public struct PhoneQueueEdit: Identifiable, Sendable {
    public let id: String
    public let path: String
    public let contentRevision: UInt64
    public let attachmentCount: UInt64
    public let initialText: String?

    public init?(session: String, item: NativeJSON) {
        guard let id = item["id"].string, LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}"),
              LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}"),
              item["contentRevision"] == .null || item["contentRevision"].integer != nil else { return nil }
        self.id = id
        path = "/link/api/tasks/\(session)/queue/\(id)"
        contentRevision = item["contentRevision"].integer ?? 0
        attachmentCount = item["attachmentCount"].integer ?? 0
        initialText = item["textClipped"].bool ? nil : item["text"].string
    }

    public func matches(_ item: NativeJSON) -> Bool {
        item["id"].string == id && (item["contentRevision"] == .null ? 0 : item["contentRevision"].integer) == contentRevision
    }

    public func fullText(_ content: NativeJSON) throws -> String {
        guard content["contentRevision"].integer == contentRevision else { throw NativeFailure.changedElsewhere }
        guard !content["textClipped"].bool, let text = content["text"].string else { throw NativeFailure.invalidRecord }
        return text
    }

    public func send() throws -> NativePendingWrite {
        try NativePendingWrite(method: .post, path: path + "/send", fields: [
            "contentRevision": .number(Double(contentRevision)),
        ])
    }

    public func save(_ text: String) throws -> NativePendingWrite {
        // Leaving out attachmentIds keeps the Host's originals, including uploads owned by another device.
        try NativePendingWrite(method: .patch, path: path, fields: ["text": .string(text), "contentRevision": .number(Double(contentRevision))])
    }
}

public enum PhoneFollowUpDefault: String, Sendable {
    case steer, queue
    public static let key = "latch.followUpDefault"
}

/** The keyboard and primary button use the preference when both actions can carry this draft. */
public enum PhoneFollowUp: Equatable, Sendable {
    case send, steer, queue, none

    /** A new list can arrive before the body that advertises attachment support for that turn. */
    public static func attachmentSteerRun(summary: NativeJSON, detail: NativeJSON) -> String? {
        let body = detail["summary"]
        guard PhoneSessionMenu.active(summary), PhoneSessionMenu.active(body) else { return nil }
        let listed = PhoneQueueControl.activeRunId(detail: .null, summary: summary)
        let shown = PhoneQueueControl.activeRunId(detail: .null, summary: body)
        if let listed, let shown, listed != shown { return nil }
        return listed ?? shown
    }

    /** A queued upload can outlive a turn. A steer belongs only to the turn shown at the tap. */
    public func attachmentIssue(steerRun: String?, summary: NativeJSON, detail: NativeJSON, stopping: Bool, queueAttachments: Bool) -> String? {
        switch self {
        case .queue:
            return queueAttachments ? nil : "附件暂时不能排队。草稿已保留，请等本轮结束后发送。"
        case .steer:
            guard let steerRun, !stopping, Self.attachmentSteerRun(summary: summary, detail: detail) == steerRun else {
                return "原来的轮次已结束或变化。草稿已保留，请核对后重新发送。"
            }
            guard detail["steer"].bool, detail["steerAttachments"].bool else {
                return queueAttachments ? "本轮不再接收附件。请确认后排到下一轮。" : "本轮不再接收附件。请等本轮结束后发送。"
            }
            return nil
        case .send:
            return PhoneSessionMenu.active(summary) ? "已开始新一轮。草稿已保留，请确认发送方式。" : nil
        case .none:
            return "草稿已保留，请等本轮结束后发送。"
        }
    }

    public static func of(detail: NativeJSON, status: String?, queues: Bool, attached: Bool = false, nextTurnOnly: Bool = false) -> PhoneFollowUp {
        choices(detail: detail, status: status, queues: queues, attached: attached, nextTurnOnly: nextTurnOnly).primary
    }
    public static func choices(detail: NativeJSON, status: String?, queues: Bool, attached: Bool = false, queueAttachments: Bool = true,
                               nextTurnOnly: Bool = false, preferred: PhoneFollowUpDefault = .steer) -> (primary: Self, alternate: Self?) {
        guard status == "running" || status == "waiting-approval" else { return (.send, nil) }
        guard !nextTurnOnly, detail["steer"].bool, !attached || detail["steerAttachments"].bool else { return (queues ? .queue : .none, nil) }
        guard queues, !attached || queueAttachments else { return (.steer, nil) }
        return preferred == .queue ? (.queue, .steer) : (.steer, .queue)
    }
}

public struct PhoneConfigRow: Equatable, Sendable, Identifiable {
    public let value: String
    public let name: String
    public let line: String?
    public let current: Bool
    /** Under 更多: the menu's main rows are at most three. */
    public let more: Bool
    public let neverAsks: Bool
    /** The Harness's heading for this value and its neighbours. */
    public var group: String? = nil
    public var id: String { value }
}

/** One of the session's own settings the Harness reported, as a control of the input box. */
public struct PhoneConfigControl: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable { case permission, model, thinking }
    public enum Source: String, Sendable { case launch }
    public let kind: Kind
    public let configId: String
    public let label: String
    public let rows: [PhoneConfigRow]
    /** The current row never asks: shown in amber, with its words. */
    public let amber: Bool
    /** The Host's startup intent is distinct from a value the Harness independently reported. */
    public let source: Source?
    public var note: String? { source == .launch ? "启动设置 · 未独立读回" : nil }
    public var noteDetail: String? { source == .launch ? "这项设置通过进程启动参数应用；Agent 没有独立报告该参数的有效值。" : nil }
    public var id: String { kind.rawValue }
    public var title: String { switch kind { case .permission: "权限"; case .model: "模型"; case .thinking: "思考" } }
}

/**
 * 权限, 模型 and 思考 mid-session, from what the Harness itself reported (`detail.config`): a choice is an intent sent with
 * a requestId, never an optimistic update. Widening the mode is only audited, as everywhere.
 */
public enum PhoneSessionConfig {
    private static let order = ["plan": 0, "ask": 1, "rule": 2, "model": 3, "never": 4]
    private static func values(_ option: NativeJSON) -> [NativeJSON] {
        var seen = Set<String>()
        return option["options"].array.prefix(500).filter { item in item["value"].string.map { seen.insert($0).inserted } ?? false }
    }
    /** Standard's selected level answers these approvals for the person. */
    public static func allowsBuiltinMode(_ mode: String, standard: Bool, elevated: Bool) -> Bool {
        switch mode {
        case "plan", "ask": true
        case "rule": standard
        case "model", "never": standard && elevated
        default: false
        }
    }
    /** `TaskDetail.startChoices` as the Host bounds it, or nothing when any part is out of shape. */
    private static func heldChoices(_ detail: NativeJSON) -> [(configId: String, value: String)]? {
        guard case let .array(items) = detail["startChoices"], (1...32).contains(items.count) else { return nil }
        func optional(_ field: NativeJSON, _ limit: Int) -> Bool { field == .null || field.string.map { $0.utf16.count <= limit } == true }
        var result: [(configId: String, value: String)] = []
        for item in items {
            guard case .object = item, let configId = item["configId"].string, (1...128).contains(configId.utf16.count),
                  let value = item["value"].string, value.utf16.count <= 1024,
                  optional(item["category"], 128), optional(item["label"], 512) else { return nil }
            result.append((configId, value))
        }
        return result
    }
    /**
     * The session's options as the input box shows them: what the Host still holds of the start (`detail.startChoices`) in
     * place of what the agent reported, since the next send sets those first; a mode picked from the profile's ladder
     * (`~mode`) is the reported mode's. Choices that only repeat what the agent reports, as after a new context, change nothing.
     */
    public static func shownConfig(_ detail: NativeJSON) -> [NativeJSON] {
        let config = detail["config"].array
        guard let held = heldChoices(detail),
              held.contains(where: { choice in config.first(where: { $0["id"].string == choice.configId })?["currentValue"].string != choice.value })
        else { return config }
        return config.map { option in
            guard case var .object(fields) = option else { return option }
            let choice = held.first { $0.configId == option["id"].string }
                ?? (option["category"].string == "mode" ? held.first { $0.configId == "~mode" } : nil)
            guard let choice, values(option).contains(where: { $0["value"].string == choice.value }) else { return option }
            fields["currentValue"] = .string(choice.value)
            return .object(fields)
        }
    }
    public static func controls(_ detail: NativeJSON, harness: NativeJSON) -> [PhoneConfigControl] {
        let config = shownConfig(detail), summary = detail["summary"]
        let level = summary["level"].string ?? harness["level"].string
        let personalBuiltin = (summary["harnessId"].string ?? harness["id"].string) == "standard"
            && PhoneAgentChat.owner(summary) != nil
        var result: [PhoneConfigControl] = []
        if summary["mode"].string != "chat", level == "L3" || personalBuiltin,
           let option = config.first(where: { $0["category"].string == "mode" }),
           let control = permission(option, tiers: detail["permission"]["modeTiers"], known: detail["permission"]["knownModes"]) {
            result.append(control)
        }
        for (kind, category) in [(PhoneConfigControl.Kind.model, "model"), (.thinking, "thought_level")] {
            guard let option = config.first(where: { $0["category"].string == category }), let id = option["id"].string else { continue }
            let current = option["currentValue"].string
            let rows = values(option).map { item in
                PhoneConfigRow(value: item["value"].string ?? "", name: item["name"].string ?? item["value"].string ?? "", line: item["description"].string,
                    current: item["value"].string == current, more: false, neverAsks: false, group: PhoneOptionGroups.title(item))
            }
            guard !rows.isEmpty else { continue }
            result.append(PhoneConfigControl(kind: kind, configId: id, label: rows.first(where: \.current)?.name ?? current ?? "默认", rows: rows, amber: false,
                source: option["source"].string.flatMap { PhoneConfigControl.Source(rawValue: $0) }))
        }
        return result
    }
    /**
     * Each row is titled by the Harness's own name for the mode (`PhoneConversation.modeTitle`); where Latch knows its
     * modes the tier decides the order and the amber only. A mode its profile does not know (`known`) keeps its own name
     * and description, marked 未归类, last and amber. At most three main rows: asking first, the model's (else the
     * rules'), never. The Harness's own headings stay only where Latch does not order the modes itself.
     */
    static func permission(_ option: NativeJSON, tiers: NativeJSON, known: NativeJSON) -> PhoneConfigControl? {
        guard let id = option["id"].string else { return nil }
        let ranked = !tiers.object.isEmpty, current = option["currentValue"].string
        let classified = known != .null ? known.array.compactMap { $0.string } : nil
        var rows: [(row: PhoneConfigRow, tier: String?, stray: Bool)] = values(option).compactMap { item in
            guard let value = item["value"].string else { return nil }
            let tier = tiers[value]["tier"].string.flatMap { order[$0] == nil ? nil : $0 }
            let stray = classified.map { !$0.contains(value) } ?? false
            let name = PhoneConversation.modeTitle(value, reported: item["name"].string, tier: tiers[value])
            let own = item["description"].string
            let line = tiers[value]["line"].string
                ?? (stray ? [PhoneConversation.unclassifiedWord, own].compactMap { $0 }.joined(separator: " · ") : own)
            let sets = tiers[value]["sets"].string.map { PhoneConversation.modeSets($0) }
            let parts = [line, sets].compactMap { $0 }
            return (PhoneConfigRow(value: value, name: name, line: parts.isEmpty ? nil : parts.joined(separator: " · "),
                current: value == current, more: false, neverAsks: tier == "never" || stray, group: ranked ? nil : PhoneOptionGroups.title(item)), tier, stray)
        }
        if ranked { rows.sort { (($0.stray ? 6 : order[$0.tier ?? ""] ?? 5)) < (($1.stray ? 6 : order[$1.tier ?? ""] ?? 5)) } }
        guard !rows.isEmpty else { return nil }
        var main = Set(rows.map(\.row.value))
        if rows.count > 3, rows.contains(where: { $0.tier != nil }) {
            func first(_ tier: String) -> String? { rows.first { $0.tier == tier }?.row.value }
            let picked = [first("ask"), first("model") ?? first("rule"), first("never")].compactMap { $0 }
            main = Set(picked.isEmpty ? [rows[0].row.value] : picked)
        }
        let shown = rows.map { entry in
            PhoneConfigRow(value: entry.row.value, name: entry.row.name, line: entry.row.line, current: entry.row.current,
                more: !entry.row.current && !main.contains(entry.row.value), neverAsks: entry.row.neverAsks, group: entry.row.group)
        }
        let now = shown.first(where: \.current)
        return PhoneConfigControl(kind: .permission, configId: id, label: now?.name ?? current ?? "权限", rows: shown, amber: now?.neverAsks == true,
            source: option["source"].string.flatMap { PhoneConfigControl.Source(rawValue: $0) })
    }
    /**
     * Reasserting a mode or startup setting can replace a stale start choice; other identical settings stay local. What is
     * identical is what the input box shows: the agent's reported value while a start choice is held replaces that choice.
     */
    public static func write(sessionId: String, configId: String, value: String, detail: NativeJSON) throws -> NativePendingWrite {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), !configId.isEmpty, configId.utf8.count <= 128, value.utf8.count <= 1024,
              let option = shownConfig(detail).first(where: { $0["id"].string == configId }),
              option["currentValue"].string != value || option["category"].string == "mode" || option["source"].string == "launch",
              values(option).contains(where: { $0["value"].string == value }) else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/tasks/\(sessionId)/config", fields: ["configId": .string(configId), "value": .string(value)])
    }
}

/** Another account of the session's preset in the model menu: its own models, from its own catalogue. */
public struct PhoneAccountModels: Equatable, Sendable, Identifiable {
    public let account: String
    public let name: String
    /** Keeps sessions in the same store as the account the session runs as, so its own session goes along. */
    public let shared: Bool
    public let rows: [PhoneConfigRow]
    public var id: String { account }
    /** Said only as detail: both kinds look alike in the menu. */
    public var storeWords: String { shared ? "共用会话记录" : "独立 · 带文字记录" }
}

/**
 * Moving an open session to another account of its preset, as the web does: the Host restarts the idle agent as that
 * account and resumes or reseeds the session. Only a Harness that declares `accountSwitch` offers it.
 */
public enum PhoneSessionAccounts {
    public static let rejectedCode = "native-session-rejected"
    private static let ownPrefix = "~own\u{0}"
    /** The account the session runs as: `summary.account` while the catalog still lists it, else the owner. */
    public static func running(_ summary: NativeJSON, harnesses: [NativeJSON]) -> String? {
        if let account = summary["account"].string, harnesses.contains(where: { $0["id"].string == account }) { return account }
        return summary["harnessId"].string
    }
    private static func owner(_ summary: NativeJSON, harnesses: [NativeJSON]) -> NativeJSON? {
        guard let owner = harnesses.first(where: { $0["id"].string == summary["harnessId"].string }),
              owner["capabilities"]["models"]["accountSwitch"].bool, owner["presetId"].string != nil else { return nil }
        return owner
    }
    /** The other ready accounts of the session's preset, each with its own models; empty where it cannot switch. */
    public static func others(_ detail: NativeJSON, harnesses: [NativeJSON]) -> [PhoneAccountModels] {
        let summary = detail["summary"]
        guard let owner = owner(summary, harnesses: harnesses), let runningId = running(summary, harnesses: harnesses),
              detail["config"].array.contains(where: { $0["category"].string == "model" }) else { return [] }
        let current = harnesses.first { $0["id"].string == runningId }
        let routed = summary["modelRoute"] != .null
        return harnesses.prefix(64).compactMap { account in
            guard let id = account["id"].string, id != runningId, account["status"].string == "ready",
                  account["presetId"].string == owner["presetId"].string else { return nil }
            let listed = account["catalogue"]["options"].array.first { $0["category"].string == "model" }
            var seen = Set<String>()
            let values = (listed?["options"].array ?? []).prefix(500).compactMap { item -> (String, String, String?)? in
                guard let value = item["value"].string, seen.insert(value).inserted else { return nil }
                return (value, item["name"].string ?? value, PhoneOptionGroups.title(item))
            }
            let models = values.isEmpty ? [("", "默认模型", nil)] : values
            let store = account["sessionStore"].string
            return PhoneAccountModels(account: id, name: PhoneStart.engineName(account),
                shared: store != nil && store == current?["sessionStore"].string,
                rows: models.map { PhoneConfigRow(value: routed ? ownPrefix + $0.0 : $0.0, name: $0.1, line: nil, current: false, more: false, neverAsks: false, group: $0.2) })
        }
    }
    /** Why the session cannot change accounts now: a turn runs or an approval waits. */
    public static func blocked(_ summary: NativeJSON) -> String? {
        ["running", "waiting-approval"].contains(summary["status"].string ?? "") ? "会话空闲后才能换账号" : nil
    }
    /** The config write that moves the session to `account` on that account's model `value`. */
    public static func write(sessionId: String, account: String, value: String, detail: NativeJSON, harnesses: [NativeJSON]) throws -> NativePendingWrite {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), LinkBytes.matches(account, "[a-zA-Z0-9_-]{1,64}"), blocked(detail["summary"]) == nil,
              let option = detail["config"].array.first(where: { $0["category"].string == "model" }), let configId = option["id"].string,
              others(detail, harnesses: harnesses).first(where: { $0.account == account })?.rows.contains(where: { $0.value == value }) == true
        else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/tasks/\(sessionId)/config",
            fields: ["configId": .string(configId), "value": .string(value), "account": .string(account)])
    }
    /** Rebuilding in place on the same account does not grant an account switch. */
    public static func canRecoverText(_ detail: NativeJSON, harnesses: [NativeJSON]) -> Bool {
        let summary = detail["summary"]
        guard let id = summary["harnessId"].string, !summary["archived"].bool,
              summary["account"] == .null, summary["modelRoute"] == .null, blocked(summary) == nil,
              !detail["messages"].array.isEmpty,
              let owner = harnesses.first(where: { $0["id"].string == id }), owner["status"].string == "ready",
              owner["capabilities"]["models"]["textRecovery"].bool else { return false }
        return detail["config"].array.contains { $0["category"].string == "model" && $0["id"].string != nil && $0["currentValue"].string != nil }
    }
    /**
     * 带文字记录重新开始: a new native session on the account it runs as, on the model it is on, with the text record. Not
     * on a Latch model service, where the Host takes only an own model's choice.
     */
    public static func reseed(sessionId: String, detail: NativeJSON, harnesses: [NativeJSON]) throws -> NativePendingWrite {
        let summary = detail["summary"]
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), summary["id"].string == sessionId, blocked(summary) == nil,
              owner(summary, harnesses: harnesses) != nil || canRecoverText(detail, harnesses: harnesses),
              summary["modelRoute"] == .null,
              let account = summary["account"].string ?? summary["harnessId"].string,
              let option = detail["config"].array.first(where: { $0["category"].string == "model" }),
              let configId = option["id"].string, let value = option["currentValue"].string else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .post, path: "/link/api/tasks/\(sessionId)/config",
            fields: ["configId": .string(configId), "value": .string(value), "account": .string(account), "reseed": .bool(true)])
    }
    /**
     * The turn's failed note when the agent's service refused its native session, which offers 带文字记录重新开始: on the
     * latest turn only, while nothing followed the note (a reseed adds its 「账号改为 …」 line) and not on a model service.
     */
    public static func reseedNote(_ turn: PhoneTurn, latest: Bool, detail: NativeJSON, harnesses: [NativeJSON]) -> String? {
        guard latest, let message = turn.replies.last, message["role"].string == "system", message["state"].string == "failed",
              message["errorCode"].string == rejectedCode, let id = message["id"].string else { return nil }
        let summary = detail["summary"]
        guard blocked(summary) == nil, summary["modelRoute"] == .null, owner(summary, harnesses: harnesses) != nil,
              detail["config"].array.contains(where: { $0["category"].string == "model" }) else { return nil }
        return id
    }
}

public struct PhoneMenuItem: Equatable, Sendable, Identifiable {
    public enum Action: String, Sendable { case rename, pin, copy, clear, archive, delete }
    public let action: Action
    public let label: String
    public let symbol: String
    /** Greyed in place, with the reason beside it. */
    public let disabledReason: String?
    public var id: String { action.rawValue }
}

/**
 * The one session menu, as the web draws it: the conversation's title and a list row held down or swiped show the same
 * items. Only the open session can clear its context. While a turn runs or waits, 清空上下文 and 删除 stay in place,
 * greyed, each with its reason. A phone that may not run sessions has no menu.
 */
public enum PhoneSessionMenu {
    public static func active(_ task: NativeJSON) -> Bool { ["running", "waiting-approval"].contains(task["status"].string ?? "") }
    /** `copy`: the open session's transcript is on screen, so 复制为 Markdown can copy it. */
    public static func sections(_ task: NativeJSON, canRun: Bool, clear: (offered: Bool, clearing: Bool)? = nil, copy: Bool = false, retained: Bool = false) -> [[PhoneMenuItem]] {
        guard canRun, task["personal"] == .null else { return [] }
        let busy = active(task)
        var result: [[PhoneMenuItem]] = [[
            PhoneMenuItem(action: .rename, label: "重命名", symbol: "pencil", disabledReason: nil),
            PhoneMenuItem(action: .pin, label: task["pinned"].bool ? "取消置顶" : "置顶", symbol: task["pinned"].bool ? "pin.slash" : "pin", disabledReason: nil),
        ]]
        if copy { result.append([PhoneMenuItem(action: .copy, label: "复制为 Markdown", symbol: "doc.on.doc", disabledReason: nil)]) }
        if let clear, clear.offered || clear.clearing {
            result.append([PhoneMenuItem(action: .clear, label: clear.clearing ? "保留上下文" : "清空上下文", symbol: "eraser",
                disabledReason: !clear.clearing && busy ? "这一轮结束后才能清空上下文" : nil)])
        }
        if !retained {
            result.append([PhoneMenuItem(action: .archive, label: task["archived"].bool ? "取消归档" : "归档", symbol: task["archived"].bool ? "archivebox.fill" : "archivebox", disabledReason: nil)])
            result.append([PhoneMenuItem(action: .delete, label: "删除", symbol: "trash", disabledReason: busy ? "运行中的会话需要先停止" : nil)])
        }
        return result
    }
    /** The question before a delete, in the web's words. */
    public static func deleteQuestion(_ task: NativeJSON) -> String {
        let title = (task["title"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return "删除「" + (title.isEmpty ? "未命名会话" : String(title.prefix(80))) + "」及其全部记录？此操作无法撤销。"
    }
}

/**
 * Rename, pin, archive and delete, as the web sends them: plain requests with no requestId and nothing kept to replay.
 * Whatever happens, the list the Host gives next is the truth.
 */
public struct PhoneSessionRequest: Equatable, Sendable {
    public let method: NativeHTTPMethod
    public let path: String
    public let fields: [String: NativeJSON]
}
public enum PhoneSessionWrite {
    private static func path(_ id: String) throws -> String {
        guard LinkBytes.matches(id, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.invalidRecord }
        return "/link/api/tasks/" + id
    }
    /** The Host trims and counts in UTF-16 units; so does this. */
    public static let titleLimit = 120
    public static func rename(_ id: String, title: String) throws -> PhoneSessionRequest {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= titleLimit else { throw NativeFailure.invalidRecord }
        return PhoneSessionRequest(method: .patch, path: try path(id), fields: ["title": .string(trimmed)])
    }
    public static func pin(_ id: String, pinned: Bool) throws -> PhoneSessionRequest {
        PhoneSessionRequest(method: .patch, path: try path(id), fields: ["pinned": .bool(pinned)])
    }
    public static func archive(_ id: String, archived: Bool) throws -> PhoneSessionRequest {
        PhoneSessionRequest(method: .patch, path: try path(id), fields: ["archived": .bool(archived)])
    }
    public static func priority(_ id: String, _ priority: PhoneWorkPriority) throws -> PhoneSessionRequest {
        PhoneSessionRequest(method: .patch, path: try path(id), fields: ["priority": .string(priority.rawValue)])
    }
    public static func tags(_ id: String, _ rawTags: [String]?) throws -> PhoneSessionRequest {
        if let rawTags {
            guard let normalized = PhoneWorkItems.normalizeTags(rawTags) else { throw NativeFailure.invalidRecord }
            return PhoneSessionRequest(method: .patch, path: try path(id),
                fields: ["tags": normalized.isEmpty ? .null : .array(normalized.map(NativeJSON.string))])
        }
        return PhoneSessionRequest(method: .patch, path: try path(id), fields: ["tags": .null])
    }
    public static func note(_ id: String, _ rawNote: String?) throws -> PhoneSessionRequest {
        guard let rawNote else { return PhoneSessionRequest(method: .patch, path: try path(id), fields: ["note": .null]) }
        let trimmed = rawNote.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return PhoneSessionRequest(method: .patch, path: try path(id), fields: ["note": .null]) }
        guard trimmed.unicodeScalars.count <= 140,
              !trimmed.unicodeScalars.contains(where: { CharacterSet.newlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) else {
            throw NativeFailure.invalidRecord
        }
        return PhoneSessionRequest(method: .patch, path: try path(id), fields: ["note": .string(trimmed)])
    }
    public static func remove(_ id: String) throws -> PhoneSessionRequest {
        PhoneSessionRequest(method: .delete, path: try path(id), fields: [:])
    }
    public static func remove(_ id: String, worktree: NativeJSON) throws -> PhoneSessionRequest {
        PhoneSessionRequest(method: .delete, path: try path(id), fields: ["worktree": worktree])
    }
}

/** One repository slot inside a multi-repo worktree bundle returned by `GET /link/api/tasks/:id/worktrees`. */
public struct PhoneWorktreeBundleSlot: Equatable, Sendable, Identifiable {
    public let folderId: String
    public let folderName: String
    public let branch: String
    public let removed: Bool
    public let tier: String
    public let files: Int
    public let ignored: Int
    public let includeIgnored: Int
    public let unpushed: Int
    public let digest: String
    public let ownBranch: Bool
    public let merged: String?
    public let busy: String?
    public let blocked: Bool
    public var id: String { folderId }

    public var isClean: Bool { !removed && !blocked && busy == nil && (tier == "pristine" || tier == "merged-clean") }
    public var effectiveIgnored: Int { max(0, ignored - includeIgnored) }
    public var needsDirtyDiscard: Bool { tier == "dirty" && (files > 0 || effectiveIgnored > 0) }
}

/** Session worktree bundle inventory parsed from `GET /link/api/tasks/:id/worktrees`. */
public struct PhoneWorktreeBundle: Equatable, Sendable {
    public let sessionId: String
    public let bundleId: String?
    public let slots: [PhoneWorktreeBundleSlot]
    public var activeSlots: [PhoneWorktreeBundleSlot] { slots.filter { !$0.removed } }
}

/** One `(member, repo)` worktree slot returned by `GET /link/api/agent-rooms/:id/worktrees`. */
public struct PhoneRoomWorktreeSlot: Equatable, Sendable, Identifiable {
    public let sessionId: String
    public let agentId: String
    public let agentName: String
    public let folderId: String
    public let folderName: String
    public let branch: String
    public let tier: String
    public let files: Int
    public let ignored: Int
    public let unpushed: Int
    public let digest: String
    public let ownBranch: Bool
    public let merged: String?
    public let busy: String?
    public var id: String { "\(sessionId)\u{0}\(folderId)" }

    public var isClean: Bool { busy == nil && (tier == "pristine" || tier == "merged-clean") }
    public var isBlocked: Bool { busy != nil || tier == "blocked" }
}

/** Room worktree deletion preview parsed from `GET /link/api/agent-rooms/:id/worktrees`. */
public struct PhoneRoomWorktreesSummary: Equatable, Sendable {
    public let roomId: String
    public let slots: [PhoneRoomWorktreeSlot]
    public let total: Int
    public let pristine: Int
    public let mergedClean: Int
    public let unmerged: Int
    public let dirty: Int
    public let blocked: Int
    public var cleanTotal: Int { pristine + mergedClean }
}

/** Pure value helpers for multi-folder Git repository counts, multi-repo badges, and safety tiers. */
public enum PhoneWorktreeSlots {
    /** Counts Git repositories inside a workspace catalog entry (`folders[].branch` or legacy `workspace.branch`). */
    public static func gitRepoCount(_ workspace: NativeJSON) -> (git: Int, nonGit: Int) {
        let folders = workspace["folders"].array
        if !folders.isEmpty {
            let git = folders.filter {
                guard let b = $0["branch"].string else { return false }
                return !b.isEmpty
            }.count
            if git > 0 { return (git, max(0, folders.count - git)) }
            if folders.count == 1, let b = workspace["branch"].string, !b.isEmpty { return (1, 0) }
            return (0, folders.count)
        }
        if let b = workspace["branch"].string, !b.isEmpty { return (1, 0) }
        return (0, 0)
    }

    /** Returns `(active, total)` worktree slot counts for a `TaskSummary` JSON. */
    public static func counts(_ task: NativeJSON) -> (active: Int, total: Int) {
        let slots = task["worktrees"].array
        if !slots.isEmpty {
            let active = slots.filter { !$0["removed"].bool }.count
            return (active, slots.count)
        }
        if task["worktree"] != .null {
            return (task["worktree"]["removed"].bool ? 0 : 1, 1)
        }
        return (0, 0)
    }

    /** Multi-repo worktree branch badge (`branch · N 仓` or `branch · M/N 仓`) when the session owns >1 worktree slot. */
    public static func multiRepoBranchBadge(_ task: NativeJSON) -> String? {
        let slots = task["worktrees"].array
        guard slots.count > 1 else { return nil }
        let branch = task["branch"].string ?? task["worktree"]["branch"].string ?? slots.first?["branch"].string
        guard let branch, !branch.isEmpty else { return nil }
        let active = slots.filter { !$0["removed"].bool }.count
        if active == 0 { return "\(branch) · 已释放" }
        if active == slots.count { return "\(branch) · \(slots.count) 仓" }
        return "\(branch) · \(active)/\(slots.count) 仓"
    }

    /** Human label & semantic tone (`neutral` | `ok` | `warn` | `err`) for a Host worktree safety tier. */
    public static func tierBadge(_ tier: String?) -> (label: String, tone: String) {
        switch tier {
        case "pristine": ("空白可安全释放", "neutral")
        case "merged-clean": ("已合并且干净", "ok")
        case "committed-unmerged": ("有未合并提交", "warn")
        case "blocked": ("受安全限制阻断", "err")
        default: ("有未提交改动", "warn")
        }
    }

    public static func parseBundle(_ json: NativeJSON) -> PhoneWorktreeBundle? {
        guard let sessionId = json["sessionId"].string, !sessionId.isEmpty else { return nil }
        let slots: [PhoneWorktreeBundleSlot] = json["slots"].array.compactMap { row in
            guard let folderId = row["folderId"].string, !folderId.isEmpty else { return nil }
            let inv = row["inventory"]
            let busy = inv["busy"].string
            let blocked =
                inv == .null
                || busy != nil
                || inv["nested"].string != nil
                || inv["tooLarge"].string != nil
                || (inv["submodules"].integer ?? 0) > 0
                || inv["submoduleData"] != .null
            return PhoneWorktreeBundleSlot(
                folderId: folderId,
                folderName: row["folderName"].string ?? folderId,
                branch: row["branch"].string ?? inv["branch"].string ?? "",
                removed: row["removed"].bool,
                tier: inv["tier"].string ?? (blocked ? "blocked" : "dirty"),
                files: Int(inv["files"].integer ?? 0),
                ignored: Int(inv["ignored"].integer ?? 0),
                includeIgnored: Int(inv["includeIgnored"].integer ?? 0),
                unpushed: Int(inv["unpushed"].integer ?? 0),
                digest: inv["digest"].string ?? "",
                ownBranch: inv["ownBranch"].bool,
                merged: inv["merged"].string,
                busy: busy,
                blocked: blocked
            )
        }
        return PhoneWorktreeBundle(sessionId: sessionId, bundleId: json["bundleId"].string, slots: slots)
    }

    public static func parseRoomWorktrees(_ json: NativeJSON) -> PhoneRoomWorktreesSummary? {
        guard let roomId = json["roomId"].string, !roomId.isEmpty else { return nil }
        let slots: [PhoneRoomWorktreeSlot] = json["slots"].array.compactMap { row in
            guard let sid = row["sessionId"].string, !sid.isEmpty,
                  let fid = row["folderId"].string, !fid.isEmpty else { return nil }
            return PhoneRoomWorktreeSlot(
                sessionId: sid,
                agentId: row["agentId"].string ?? "",
                agentName: row["agentName"].string ?? "Agent",
                folderId: fid,
                folderName: row["folderName"].string ?? fid,
                branch: row["branch"].string ?? "",
                tier: row["tier"].string ?? "dirty",
                files: Int(row["files"].integer ?? 0),
                ignored: Int(row["ignored"].integer ?? 0),
                unpushed: Int(row["unpushed"].integer ?? 0),
                digest: row["digest"].string ?? "",
                ownBranch: row["ownBranch"].bool,
                merged: row["merged"].string,
                busy: row["busy"].string
            )
        }
        let s = json["summary"]
        let total = s["total"].integer.map(Int.init) ?? slots.count
        let pristine = Int(s["pristine"].integer ?? 0)
        let mergedClean = Int(s["mergedClean"].integer ?? 0)
        let unmerged = Int(s["unmerged"].integer ?? 0)
        let dirty = Int(s["dirty"].integer ?? 0)
        let blocked = Int(s["blocked"].integer ?? 0)
        return PhoneRoomWorktreesSummary(
            roomId: roomId,
            slots: slots,
            total: total,
            pristine: pristine,
            mergedClean: mergedClean,
            unmerged: unmerged,
            dirty: dirty,
            blocked: blocked
        )
    }
}

/** A fork's start: what a new session runs on, with the source and the message it keeps up to. */
public struct PhoneForkDraft: Equatable, Sendable, Identifiable {
    public let taskId: String
    public let upToMessageId: String
    public let title: String
    /** The turn it forks from, counted from one, as the Host numbers it; 0 when the phone holds only the newest window and cannot count. */
    public let turn: Int
    public var id: String { taskId + "\u{0}" + upToMessageId }
    public init(taskId: String, upToMessageId: String, title: String, turn: Int) {
        self.taskId = taskId; self.upToMessageId = upToMessageId; self.title = title; self.turn = turn
    }
    /** The web's words where the draft begins. */
    public static let prompt = "请接着这个会话继续。"
    public var origin: String { "从「" + String(title.prefix(80)) + "」" + (turn > 0 ? "第 \(turn) 轮" : "") + "分叉" }
    /** The source's Harness and project where they can still start; the rest as a new session would. */
    public func choice(_ catalog: NativeJSON, source: NativeJSON) -> PhoneStartChoice {
        var choice = PhoneStart.defaults(catalog)
        let engines = PhoneStart.engines(catalog)
        if let harness = source["harnessId"].string,
           engines.contains(where: { $0.id == harness }) || PhoneStart.isBoundAccount(catalog, harness) {
            choice.harnessId = harness
        }
        if source["mode"].string == "chat" && PhoneStart.acceptsChat(catalog, harnessId: choice.harnessId) { choice.workspaceId = nil }
        else if let project = source["workspaceId"].string, PhoneStart.projects(catalog).contains(where: { $0.id == project }) { choice.workspaceId = project }
        choice.model = PhoneStart.defaultModel(catalog, harnessId: choice.harnessId)
        return choice
    }
    /**
     * The web's fork draft (`forkChoice.ts`) onto `choice`: the source's model, thinking level and permission row where
     * the chosen Harness offers them, the row being the widest one no wider than the source's, else its strictest. What it
     * could not keep is said in the web's words. `picked`: a model the person chose in the sheet, which wins.
     */
    public func plan(_ catalog: NativeJSON, source detail: NativeJSON, choice base: PhoneStartChoice, picked: PhoneModelChoice? = nil) -> PhoneForkPlan {
        let summary = detail["summary"], config = detail["config"].array
        let harness = PhoneStart.harness(catalog, base.harnessId)
        var plan = PhoneForkPlan(choice: base)
        guard harness != .null else { return plan }
        let name = PhoneStart.engineName(harness), same = harness["id"].string == summary["harnessId"].string
        func reported(_ category: String) -> (id: String, value: String, name: String)? {
            guard let option = config.first(where: { $0["category"].string == category }), let id = option["id"].string,
                  let value = option["currentValue"].string else { return nil }
            return (id, value, option["options"].array.first { $0["value"].string == value }?["name"].string ?? value)
        }
        // What the source ran with: a built-in session's model and level, or the service Latch forwarded another Harness to.
        let builtinSource = summary["providerId"].string != nil && summary["model"].string != nil
        let service: (provider: String, model: String, effort: String?)? = builtinSource
            ? (summary["providerId"].string!, summary["model"].string!, summary["effort"].string)
            : summary["modelRoute"]["providerId"].string.flatMap { provider in summary["modelRoute"]["model"].string.map { (provider, $0, nil) } }
        let sourceModel = builtinSource ? nil : reported("model"), sourceThinking = builtinSource ? nil : reported("thought_level")
        let modeOption = summary["mode"].string == "chat" ? nil : config.first { $0["category"].string == "mode" }
        let drifted = summary["permissionDrift"].bool || detail["permission"]["drift"] != .null
        let modeValue = detail["permission"]["expectedMode"].string ?? (drifted ? nil : modeOption?["currentValue"].string)
        let from: (id: String, value: String, name: String, tier: String?)? = modeOption.flatMap { option in
            guard let id = option["id"].string, let value = modeValue else { return nil }
            let tiers = detail["permission"]["modeTiers"] != .null ? detail["permission"]["modeTiers"] : PhoneStart.harness(catalog, summary["harnessId"].string)["permission"]["modeTiers"]
            return (id, value, option["options"].array.first { $0["value"].string == value }?["name"].string ?? value, tiers[value]["tier"].string)
        }
        let chat = summary["mode"].string == "chat"
        let modelWords = service?.model ?? sourceModel?.name
        let thinkingValue = sourceThinking?.value ?? service?.effort
        let thinkingName = sourceThinking?.name ?? service?.effort.map { PhoneConversation.thinkingWords[$0] ?? $0 }
        var lost: [String] = [], pending: [String] = []
        func listed(_ items: [String]) -> String { items.count > 2 ? items.dropLast().joined(separator: "、") + "与" + items.last! : items.joined(separator: "与") }
        let models = PhoneStart.models(catalog)
        // A mode picked in the sheet replaces whatever the source would carry.
        let explicit: PhoneConfigPick? = {
            let view = PhoneStart.permission(catalog, choice: base, own: false)
            guard let value = view.chosen, let id = view.configId else { return nil }
            return PhoneConfigPick(kind: .permission, configId: id, value: value, name: view.label)
        }()
        if PhoneStart.usesServices(harness) {
            var model = picked
            if model == nil, let service { model = models.first { $0.providerId == service.provider && $0.model == service.model } }
            if picked == nil, model == nil, let modelWords { lost.append("模型「\(modelWords)」") }
            model = model ?? base.model
            plan.choice.model = model
            if let thinkingValue {
                if let model, PhoneForkPlan.levels(catalog, model).contains(thinkingValue) { plan.effort = thinkingValue }
                else { lost.append("思考「\(thinkingName ?? thinkingValue)」") }
            }
        } else {
            plan.choice.model = nil
            let catalogue = harness["catalogue"], listedOptions = catalogue["options"].array, unread = listedOptions.isEmpty
            func offers(_ option: NativeJSON?, _ value: String?) -> Bool { value != nil && option?["options"].array.contains { $0["value"].string == value } == true }
            var shown = listedOptions
            func find(_ category: String, _ id: String?) -> NativeJSON? {
                (same ? shown.first { id != nil && $0["id"].string == id } : nil) ?? shown.first { $0["category"].string == category }
            }
            let modelOption = find("model", sourceModel?.id)
            // A service is kept only on the same Harness it was forwarded for, while that service still lists the model.
            let forwarded = base.ownModel == nil && same && !builtinSource ? service.flatMap { route in models.first { $0.providerId == route.provider && $0.model == route.model } } : nil
            let carriedModel = sourceModel.flatMap { source -> PhoneConfigPick? in
                guard let id = modelOption?["id"].string, offers(modelOption, source.value) else { return nil }
                return PhoneConfigPick(kind: .model, configId: id, value: source.value, name: source.name)
            }
            if let forwarded { plan.forwarded = forwarded }
            else if let chosen = base.ownModel ?? carriedModel {
                plan.picks.append(chosen)
                shown = PhoneStart.options(catalogue, forModel: chosen.value)
            }
            else if unread && sourceModel != nil { pending.append("模型「\(modelWords ?? "")」") }
            else if let modelWords { lost.append("模型「\(modelWords)」") }
            if plan.forwarded == nil, let explicit = base.ownThinking,
               let selected = PhoneStart.ownThinking(harness, model: plan.pick(.model)).first(where: {
                   $0.configId == explicit.configId && $0.value == explicit.value
               }) {
                plan.picks.append(selected)
            } else if let thinkingValue {
                let option = plan.forwarded != nil ? nil : find("thought_level", sourceThinking?.id)
                if offers(option, thinkingValue), let id = option?["id"].string {
                    plan.picks.append(PhoneConfigPick(kind: .thinking, configId: id, value: thinkingValue,
                        name: option?["options"].array.first { $0["value"].string == thinkingValue }?["name"].string ?? thinkingValue))
                }
                else if unread && plan.forwarded == nil { pending.append("思考「\(thinkingName ?? thinkingValue)」") }
                else { lost.append("思考「\(thinkingName ?? thinkingValue)」") }
            }
            // What a fork keeps compares two Harnesses, so it is said in Latch's five words, not in either one's own names.
            let was = from.map { $0.tier.flatMap { PhoneConversation.tierTitles[$0] } ?? $0.name }
            let rows = base.workspaceId != nil && harness["level"].string == "L3" && explicit == nil
            let hasRows = harness["permission"] == .null || harness["permission"]["modeTiers"] != .null
            if rows && unread && hasRows, let was { pending.append("权限「\(was)」") }
            let tiers = harness["permission"]["modeTiers"]
            if rows, let option = find("mode", from?.id), let id = option["id"].string {
                let exact = same && offers(option, from?.value) ? from?.value : nil
                var row: (value: String, tier: String)?
                if exact == nil, let tier = from?.tier, tiers != .null {
                    let known = option["options"].array.compactMap { item -> (value: String, tier: String)? in
                        guard let value = item["value"].string, let tier = tiers[value]["tier"].string, PhoneForkPlan.order[tier] != nil else { return nil }
                        return (value, tier)
                    }
                    let limit = PhoneForkPlan.order[tier] ?? 0
                    let stricter = known.filter { PhoneForkPlan.order[$0.tier]! <= limit }
                    row = stricter.max { PhoneForkPlan.order[$0.tier]! < PhoneForkPlan.order[$1.tier]! } ?? known.min { PhoneForkPlan.order[$0.tier]! < PhoneForkPlan.order[$1.tier]! }
                }
                func rowName(_ value: String) -> String {
                    PhoneConversation.modeTitle(value, reported: option["options"].array.first { $0["value"].string == value }?["name"].string, tier: tiers[value])
                }
                if let exact {
                    plan.picks.append(PhoneConfigPick(kind: .permission, configId: id, value: exact, name: rowName(exact)))
                } else if let row, let was, let fromTier = from?.tier {
                    plan.picks.append(PhoneConfigPick(kind: .permission, configId: id, value: row.value, name: rowName(row.value)))
                    if row.tier != fromTier {
                        let now = PhoneConversation.tierTitles[row.tier] ?? row.value
                        plan.missed.append(PhoneForkPlan.order[row.tier]! < PhoneForkPlan.order[fromTier]! ? "权限「\(was)」→ 更严的「\(now)」" : "权限「\(was)」→ \(name) 最严的「\(now)」")
                    }
                } else if let was { plan.missed.append("权限「\(was)」→ \(name) 的默认项") }
                else if drifted { plan.missed.append("来源权限被改过，用 \(name) 的默认项") }
                else if chat { plan.missed.append("来源不读写文件，用 \(name) 的默认项") }
            } else if rows && chat { plan.missed.append("来源不读写文件，用 \(name) 的默认项") }
        }
        if let explicit { plan.picks.append(explicit) }
        var lines: [String] = []
        if !lost.isEmpty { lines.append("没有沿用来源会话的" + listed(lost) + "：" + name + " 在这里不能选。") }
        if !pending.isEmpty { lines.append("来源会话的" + listed(pending) + "要等读到 " + name + " 的选项后才能沿用。") }
        plan.missed = lines + plan.missed
        return plan
    }
    public func fields(_ catalog: NativeJSON, plan: PhoneForkPlan, prompt: String) -> [String: NativeJSON] {
        var result = PhoneStart.fields(catalog, choice: plan.choice, prompt: prompt, forwarded: plan.forwarded)
        if plan.choice.ownModel != nil { result["ownModel"] = .bool(true) }
        if let effort = plan.effort, case var .object(model) = result["model"] ?? .null { model["effort"] = .string(effort); result["model"] = .object(model) }
        if !plan.picks.isEmpty { result["config"] = PhoneStart.config(plan.picks) }
        result["forkOf"] = .object(["taskId": .string(taskId), "upToMessageId": .string(upToMessageId)])
        return result
    }
    /** Where a forked session's transcript says it came from. */
    public static func origin(_ summary: NativeJSON) -> (taskId: String, words: String)? {
        let fork = summary["forkOf"]
        guard let id = fork["taskId"].string, let turn = fork["turn"].integer else { return nil }
        return (id, "从「" + String((fork["title"].string ?? "未命名会话").prefix(80)) + "」第 \(turn) 轮分叉")
    }
}

public struct PhoneConfigPick: Equatable, Sendable, Identifiable {
    public let kind: PhoneConfigControl.Kind
    public let configId: String
    public let value: String
    public let name: String
    /** The Harness's heading for this value and its neighbours. */
    public var group: String? = nil
    public var id: String { value }
}
/** What a fork starts on, and what it could not keep from its source. */
public struct PhoneForkPlan: Equatable, Sendable {
    public var choice: PhoneStartChoice
    /** The built-in Harness's thinking level. */
    public var effort: String?
    /** A service Latch forwards another Harness's requests to, shown in the sheet's model row. */
    public var forwarded: PhoneModelChoice?
    public var picks: [PhoneConfigPick] = []
    public var missed: [String] = []
    public init(choice: PhoneStartChoice) { self.choice = choice }
    static let order = ["plan": 0, "ask": 1, "rule": 2, "model": 3, "never": 4]
    /** The thinking levels the owner declared for a service's model. */
    static func levels(_ catalog: NativeJSON, _ model: PhoneModelChoice) -> [String] {
        catalog["providers"].array.first { $0["id"].string == model.providerId }?["modelCapabilities"][model.model]["thinking"].array.compactMap(\.string) ?? []
    }
    public func pick(_ kind: PhoneConfigControl.Kind) -> PhoneConfigPick? { picks.first { $0.kind == kind } }
    /** The sheet's 思考 row: the carried level, else the model's own default. */
    public var thinkingWords: String? { effort.map { PhoneConversation.thinkingWords[$0] ?? $0 } ?? pick(.thinking)?.name }
}

/** 内容中包含, for the query it was asked for. Content: it lives only while the window it was read in is open. */
public struct PhoneContentSearch: Equatable, Sendable {
    public var query = ""
    public var hits: [PhoneSearchHit] = []
    public var truncated = false
    public var loading = false
    public var error: String?
    public init(query: String = "", hits: [PhoneSearchHit] = [], truncated: Bool = false, loading: Bool = false, error: String? = nil) {
        self.query = query; self.hits = hits; self.truncated = truncated; self.loading = loading; self.error = error
    }
}

public enum PhoneSearchRun {
    /** The Host's words when its one search at a time is taken. */
    public static let busyWords = "正在完成一次正文搜索，请稍后再试。"
    /**
     * One query: what an earlier search found stays on screen only for this same query. The Host answers one search at
     * a time, so a 429 waits `pause` and asks again, up to five times, then says so with an empty list. `show` puts a state
     * on screen and answers false once the App has moved on, which ends the run. A closed window is thrown for the App.
     */
    @MainActor public static func run(_ query: String, previous: PhoneContentSearch, attempts: Int = 5,
        search: () async throws -> NativeJSON, pause: () async -> Void, show: (PhoneContentSearch) -> Bool) async throws {
        let kept = previous.query == query ? previous : PhoneContentSearch(query: query)
        guard show(PhoneContentSearch(query: query, hits: kept.hits, truncated: kept.truncated, loading: true)) else { return }
        for attempt in 0..<max(1, attempts) {
            do {
                let results = PhoneSearch.results(try await search())
                _ = show(PhoneContentSearch(query: query, hits: results.hits, truncated: results.truncated))
                return
            } catch {
                if error is CancellationError { return }
                if (error as? NativeFailure) == .expired { throw error }
                if (error as? NativeFailure) == .busy {
                    if attempt < attempts - 1 { await pause(); if Task.isCancelled { return }; continue }
                    // Never another query's hits under this one.
                    _ = show(PhoneContentSearch(query: query, hits: kept.hits, truncated: kept.truncated, error: kept.hits.isEmpty ? busyWords : nil))
                    return
                }
                _ = show(PhoneContentSearch(query: query, error: (error as? NativeFailure)?.errorDescription ?? "暂时无法完成，请稍后重试。"))
                return
            }
        }
    }
}

public struct PhoneSearchHit: Equatable, Sendable, Identifiable {
    public let sessionId: String
    public let messageId: String
    public let title: String
    public let before: String
    public let match: String
    public let after: String
    public let archived: Bool
    public var id: String { sessionId + "\u{0}" + messageId }
}

/** 内容中包含: the Host's full-text hits. They are content, so they live only beside an open window and never in a cache. */
public enum PhoneSearch {
    public static let limit = 30
    public static func query(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed.utf16.count > 200 ? nil : trimmed
    }
    public static func results(_ value: NativeJSON) -> (hits: [PhoneSearchHit], truncated: Bool) {
        let hits: [PhoneSearchHit] = value["hits"].array.prefix(limit).compactMap { hit in
            guard let session = hit["sessionId"].string, LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}"),
                  let message = hit["messageId"].string, !message.isEmpty, message.utf8.count <= 256 else { return nil }
            // The Host counts the match in UTF-16 units; a range that does not fit draws the snippet unmarked.
            let units = Array((hit["snippet"].string ?? "").utf16.prefix(400))
            let start = Int(clamping: hit["match"]["start"].integer ?? 0), end = Int(clamping: hit["match"]["end"].integer ?? 0)
            func text(_ range: Range<Int>) -> String { String(decoding: units[range], as: UTF16.self) }
            let valid = start <= end && end <= units.count
            return PhoneSearchHit(sessionId: session, messageId: message, title: String((hit["title"].string ?? "").prefix(120)),
                before: valid ? text(0..<start) : text(0..<units.count), match: valid ? text(start..<end) : "", after: valid ? text(end..<units.count) : "",
                archived: hit["archived"].bool)
        }
        return (hits, value["truncated"].bool)
    }
}

extension PhoneSessions {
    /** 已归档, newest first. */
    public static func archived(_ tasks: [NativeJSON], query: String = "") -> [NativeJSON] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return tasks.filter { $0["archived"].bool && !PhoneSpaces.isHiddenAuxiliary($0) && (needle.isEmpty || ($0["title"].string ?? "").lowercased().contains(needle)) }
            .sorted { (PhoneTime.parse($0["updatedAt"]) ?? .distantPast) > (PhoneTime.parse($1["updatedAt"]) ?? .distantPast) }
    }
    /** The list in 已归档's place: one shelf without a heading. */
    public static func archivedShelves(_ tasks: [NativeJSON], workspaces: [NativeJSON] = [], teams: [NativeJSON]? = nil, query: String = "") -> [PhoneShelf] {
        let found = archived(tasks, query: query)
        guard !found.isEmpty else { return [] }
        var projects: [String: String] = [:]
        if teams != nil {
            for task in found {
                if let id = task["id"].string { projects[id] = project(of: task, workspaces: workspaces)?["id"].string }
            }
        }
        return [PhoneShelf(id: "archived", label: "", tasks: found, order: teams.map(PhoneTeamOrder.init), projects: projects)]
    }
}

/**
 * Specific, honest reasons a file or image reference could not be previewed on iOS, replacing the old catch-all
 * "unsupported format" banner that fired even for missing, oversized, or outside-workspace images.
 */
public enum PhonePreviewFailure: Error, Equatable, Sendable {
    public static let imageByteLimit: UInt64 = 20 * 1_048_576
    public static func supportsRaster(_ mime: String) -> Bool {
        ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime.lowercased())
    }
    case missing
    case outside
    case protectedPath
    case folder
    case notFile
    case unreadable
    case notReferenced
    case invalidPath
    case secret
    case tooLarge(isImage: Bool)
    case imageDimensions
    case imageDecode
    case changed
    case unsupported

    public static func fromResolveStatus(_ status: String?) -> Self {
        switch status {
        case "missing": .missing
        case "outside": .outside
        case "protected": .protectedPath
        case "folder": .folder
        case "not-file": .notFile
        case "unreadable": .unreadable
        case "not-referenced": .notReferenced
        case "invalid": .invalidPath
        default: .unsupported
        }
    }

    /** Returns `nil` when `meta` is eligible for mobile preview, or the specific refusal reason. */
    public static func checkMetadata(
        _ meta: NativeJSON,
        maxTextBytes: UInt64 = 524_288,
        maxFileBytes: UInt64 = 8_388_608,
        maxImageBytes: UInt64 = imageByteLimit
    ) -> Self? {
        if meta["secret"].bool { return .secret }
        let kind = meta["kind"].string ?? ""
        let mime = (meta["mime"].string ?? "").lowercased()
        let name = (meta["name"].string ?? "").lowercased()
        let refused = meta["refused"]["preview"].string
        if refused == "file-too-large" { return .tooLarge(isImage: kind == "image") }
        if refused == "file-image-dimensions" { return .imageDimensions }
        if refused == "file-secret" { return .secret }
        guard meta["handle"].string != nil, meta["etag"].string != nil, !kind.isEmpty, !name.isEmpty,
              let size = meta["size"].integer else { return .unsupported }
        let isText = ["text", "code", "markdown", "csv", "html"].contains(kind) || mime == "text/html"
        let isPdf = kind == "pdf" || mime == "application/pdf" || name.hasSuffix(".pdf")
        let isRaster = kind == "image" && supportsRaster(mime)
        if !meta["actions"]["preview"].bool {
            if let limit = meta["limit"].integer, size > limit { return .tooLarge(isImage: kind == "image") }
            return .unsupported
        }
        if isRaster {
            if size == 0 { return .imageDecode }
            if size > maxImageBytes { return .tooLarge(isImage: true) }
            return nil
        }
        if isText {
            if size > maxTextBytes { return .tooLarge(isImage: false) }
            return nil
        }
        if isPdf {
            if size > maxFileBytes { return .tooLarge(isImage: false) }
            return nil
        }
        return .unsupported
    }

    public var retryable: Bool { self == .changed }

    public var userMessage: String {
        switch self {
        case .missing: "Mac 上找不到这个文件，可能已被移动或删除。"
        case .outside: "文件不在当前会话的文件夹内，无法直接预览。"
        case .protectedPath: "这是受保护的路径，不能在手机预览。"
        case .folder: "这是一个文件夹，请从右上角文件列表打开。"
        case .notFile: "这不是可预览的普通文件。"
        case .unreadable: "Mac 暂时没有读取这个文件的权限。"
        case .notReferenced: "当前设备权限只能查看对话里提及的文件。"
        case .invalidPath: "文件路径无效，无法预览。"
        case .secret: "文件可能包含敏感内容，请在 Mac 上查看。"
        case .tooLarge(true): "图片体积或像素超过手机预览上限，请在 Mac 上查看。"
        case .tooLarge(false): "文件超过手机预览上限，请在 Mac 上查看。"
        case .imageDimensions: "无法识别这张图片的尺寸，请在 Mac 上查看。"
        case .imageDecode: "图片无法解码，请在 Mac 上查看。"
        case .changed: "文件内容已变化，请重新打开。"
        case .unsupported: "暂不支持在手机预览此格式。"
        }
    }
}
