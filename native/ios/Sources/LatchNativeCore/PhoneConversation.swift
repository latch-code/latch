import Foundation

/** Mirror the Host's text and numeric checks before sending a question answer. */
public enum PhoneQuestionField {
    /** Bind an async answer to the destination shown when the person pressed submit, including on retries. */
    public static func submission(_ question: NativeJSON, choices: [String: Set<String>], other: [String: String],
                                  decline: Bool) -> [String: NativeJSON]? {
        var payload: [String: NativeJSON] = [:]
        if let destination = question["asyncReply"].string {
            guard !destination.isEmpty else { return nil }
            payload["asyncReply"] = .string(destination)
        }
        var answers: [NativeJSON] = []
        if decline {
            guard question["canDecline"].bool else { return nil }
            payload["decline"] = .bool(true)
        } else {
            for item in question["questions"].array {
                guard let id = item["id"].string else { return nil }
                let selected = choices[id] ?? []
                let text = (other[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if selected.isEmpty && text.isEmpty {
                    guard item["optional"].bool else { return nil }
                    if payload["asyncReply"] != nil { continue }
                }
                guard problem(item, chosen: selected.count, text: text) == nil else { return nil }
                var fields: [String: NativeJSON] = ["questionId": .string(id), "optionIds": .array(selected.sorted().map(NativeJSON.string))]
                if !text.isEmpty { fields["other"] = .string(text) }
                answers.append(.object(fields))
            }
            guard !answers.isEmpty else { return nil }
        }
        payload["answers"] = .array(answers)
        return payload
    }
    /** Codex can repeat the card verbatim in its Markdown message. Keep any surrounding prose. */
    public static func repeatsQuestions(_ message: NativeJSON) -> Bool {
        let items = message["suggestedQuestions"].array
        guard !items.isEmpty, items.count <= 10, let text = message["text"].string else { return false }
        let titles = items.compactMap { $0["title"].string }
        guard titles.count == items.count else { return false }
        if text == titles.joined(separator: "\n") { return true }
        return text == zip(titles, items).map { title, item in
            title + item["options"].array.compactMap(\.string).map { "\n- " + $0 }.joined()
        }.joined(separator: "\n\n")
    }
    private static func bound(_ value: NativeJSON) -> Double? {
        if case let .number(number) = value { return number }
        return nil
    }
    public static func numberHint(_ item: NativeJSON) -> String? {
        guard let kind = item["input"].string, kind == "integer" || kind == "number" else { return nil }
        func show(_ value: Double) -> String {
            value.rounded() == value && abs(value) <= Double(LinkBytes.maximumInteger) ? String(Int64(value)) : String(value)
        }
        var hints = [kind == "integer" ? "整数" : "数字"]
        if let min = bound(item["minimum"]) { hints.append("最小 \(show(min))") }
        if let max = bound(item["maximum"]) { hints.append("最大 \(show(max))") }
        return hints.joined(separator: " · ")
    }
    /** `chosen`: how many of the options are chosen. An untouched question has no problem; whether it may stay so is `optional`. */
    public static func problem(_ item: NativeJSON, chosen: Int = 0, text: String) -> String? {
        let input = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if input.isEmpty && chosen == 0 { return nil }
        if input.utf16.count > 2000 { return "回答不能超过 2000 个字符" }
        if !input.isEmpty && item["input"].string == "options" { return "请从选项中选择" }
        guard let kind = item["input"].string, kind == "integer" || kind == "number" else {
            return limitProblem(item, chosen: chosen, own: input)
        }
        guard input.allSatisfy({ "0123456789+-.eE".contains($0) }),
              let number = Double(input), number.isFinite,
              kind != "integer" || (number.rounded() == number && abs(number) <= Double(LinkBytes.maximumInteger)),
              number >= (bound(item["minimum"]) ?? -.infinity), number <= (bound(item["maximum"]) ?? .infinity)
        else { return kind == "integer" ? "请填写范围内的整数" : "请填写范围内的数字" }
        return nil
    }
}

/** The transcript viewport excludes the composer and keyboard. Floating controls never enter its measurements. */
public struct PhoneTranscriptFrame: Equatable, Sendable {
    private let contentHeight: CGFloat, viewportHeight: CGFloat, offset: CGFloat

    public init(contentHeight: CGFloat, viewportHeight: CGFloat, offset: CGFloat) {
        self.contentHeight = contentHeight.rounded()
        self.viewportHeight = viewportHeight.rounded()
        self.offset = offset.rounded()
    }

    /** Leave some history above the fold so the first upward swipe has somewhere to go. */
    public var needsHistory: Bool {
        viewportHeight > 0 && contentHeight > 0 && contentHeight < viewportHeight * 1.5
    }

    public func position(after prior: Self?, away: Bool, scrolling: Bool?) -> (away: Bool, followEnd: Bool) {
        let overflow = contentHeight - viewportHeight
        guard viewportHeight > 0, overflow > 1 else { return (false, false) }
        // Rubber-banding above the first line does not create any additional content below.
        let gap = overflow - max(0, offset)
        let resized = prior?.contentHeight != contentHeight || prior?.viewportHeight != viewportHeight
        let movedUp = !resized && offset < (prior?.offset ?? offset)
        // Only iOS 17 needs to infer a gesture from a changed offset. Keyboard and lazy row layout can also move it.
        let userScrolled = scrolling ?? movedUp
        let readingHistory = gap > 48 && (away || (gap > 72 && userScrolled))
        let realign = resized || (scrolling == false && movedUp)
        return (readingHistory, realign && !readingHistory && !userScrolled && abs(gap) > 1)
    }
}

/** Process-wide monotonic turn stamp so settled `PhoneTurn` equality in SwiftUI short-circuits in O(1). */
private enum PhoneTurnVersion {
    private static let lock = NSLock()
    private nonisolated(unsafe) static var counter: UInt64 = 0
    static func next() -> UInt64 {
        lock.lock()
        counter &+= 1
        if counter == 0 { counter = 1 }
        let value = counter
        lock.unlock()
        return value
    }
}

/** A prompt and everything that answered it, up to the next prompt. */
public struct PhoneTurn: Equatable, Sendable, Identifiable {
    public let id: String
    public let user: NativeJSON?
    public var replies: [NativeJSON]
    /** Parse when the turn is built so live deltas do not rebuild every historical checklist. */
    public let plan: [PhonePlanEntry]
    /** Non-zero monotonic stamp owned by `PhoneTranscriptTurns`; zero for ad-hoc turns compared structurally. */
    public var contentVersion: UInt64 = 0

    public init(id: String, user: NativeJSON?, replies: [NativeJSON], contentVersion: UInt64 = 0) {
        self.id = id
        self.user = user
        self.replies = replies
        plan = user.map { PhoneConversation.plan($0["turn"]) } ?? []
        self.contentVersion = contentVersion
    }

    public static func == (lhs: PhoneTurn, rhs: PhoneTurn) -> Bool {
        if lhs.contentVersion != 0 && lhs.contentVersion == rhs.contentVersion { return true }
        return lhs.id == rhs.id && lhs.user == rhs.user && lhs.replies == rhs.replies
    }
}

public struct PhoneChatHistorySource: Equatable, Sendable, Identifiable {
    public let id: String
    public let turnId: String
    public let excerpt: String
}
/** A local send only until the Host echoes this exact request in this session. */
public struct PhoneSubmittingPrompt: Sendable {
    public let requestId: String
    public let text: String
    public let attachmentCount: Int
    public let newTurn: Bool
    public let awaitingEcho: Bool
    public let status: String

    public init?(requestId: String?, pending: [NativePendingWrite], session: String, detail: NativeJSON) {
        guard let requestId, detail["summary"]["id"].string == session,
              let write = pending.first(where: { $0.requestId == requestId && $0.method == "POST" && PhoneHistory.promptSession($0.path) == session }),
              let fields = try? NativeJSON.decode(write.body), let text = fields["prompt"].string else { return nil }
        let queue = fields["queue"].bool, steer = fields["steer"].bool
        self.init(requestId: requestId, text: text, followUp: queue ? .queue : steer ? .steer : .send,
                  attachmentCount: fields["attachmentIds"].array.count, awaitingEcho: !PhonePending.delivered(write, detail: detail))
    }
    init(requestId: String, text: String, followUp: PhoneFollowUp, attachmentCount: Int = 0, awaitingEcho: Bool = true) {
        self.requestId = requestId; self.text = text; self.attachmentCount = attachmentCount; self.awaitingEcho = awaitingEcho
        newTurn = followUp == .send
        status = followUp == .queue ? "正在排队…" : followUp == .steer ? "正在追加…" : "正在发送…"
    }
    public var showsDraft: Bool { newTurn && awaitingEcho }
}
public enum PhoneWorkItem: Equatable, Sendable {
    /** `run`: consecutive finished steps as one counted row (`PhoneWorkRuns`). */
    case tool(NativeJSON), thinking(NativeJSON), run([PhoneWorkItem])
}
public enum PhoneTurnBlock: Equatable, Sendable {
    case work(key: String, items: [PhoneWorkItem])
    case prose(NativeJSON), note(NativeJSON), ui(NativeJSON)
    /** What the block shows, not where: a growing run keeps its key, and a row's own state stays with its message. */
    public var key: String {
        switch self {
        case let .work(key, _): key
        case let .prose(message): "prose:" + (message["id"].string ?? "")
        case let .note(message): "note:" + (message["id"].string ?? "")
        case let .ui(message): "ui:" + (message["id"].string ?? "")
        }
    }
}
extension PhoneWorkItem {
    /** A run is keyed by its first step, so it keeps its row, and whether it is open, as it grows. */
    public var key: String {
        switch self {
        case let .tool(message): "tool:" + (message["id"].string ?? "")
        case let .thinking(message): "thinking:" + (message["id"].string ?? "")
        case let .run(items): "tool:" + (PhoneWorkRuns.tools(items).first?["id"].string ?? "")
        }
    }
}
/** A row with the identity it is drawn by. */
public struct PhoneKeyed<Element>: Identifiable {
    public let id: String
    public let element: Element
}
public struct PhoneToolLabel: Equatable, Sendable {
    public let verb: String?
    public let object: String
    public let mono: Bool
}
public struct PhoneDiffStat: Equatable, Sendable { public let add: Int; public let del: Int }
public struct PhoneDiffLine: Equatable, Sendable {
    public enum Kind: Sendable { case context, add, remove }
    public let kind: Kind
    public let text: String
}
public struct PhoneChangedFile: Equatable, Sendable, Identifiable {
    public let id: String
    public let path: String
    public let root: String?
    public let add: Int?
    public let del: Int?
    public let deleted: Bool
}
public struct PhoneProducedFile: Equatable, Sendable, Identifiable {
    public let id: String
    public let path: String
    public let root: String?
    public let kind: String?
    public let size: UInt64?
    public let gitIgnored: Bool
    public var fileName: String { path.split(separator: "/").last.map(String.init) ?? path }
    public var folderPath: String? {
        guard let slash = path.lastIndex(of: "/"), slash > path.startIndex else { return nil }
        return String(path[..<slash])
    }
}
public struct PhoneTurnSummary: Equatable, Sendable {
    public let files: [PhoneChangedFile]
    public let add: Int?
    public let del: Int?
}
public struct PhoneTurnFiles: Equatable, Sendable {
    public let summary: PhoneTurnSummary
    public let produced: [PhoneProducedFile]
    public let onlyProduced: Bool
    public let partial: Bool
    public var isEmpty: Bool { summary.files.isEmpty && produced.isEmpty && !partial }
    public var ignoredProducedCount: Int { produced.reduce(0) { $0 + ($1.gitIgnored ? 1 : 0) } }
}
public struct PhoneRunStatus: Equatable, Sendable {
    public enum Tone: Sendable { case plain, passive, amber, quiet }
    public let tone: Tone
    public let text: String
    public let clock: String?
}
public struct PhoneRunEnd: Equatable, Sendable {
    /** What a reason the Host gave leaves to do; with one, the run's line stands in for the turn's own note. */
    public enum Way: Sendable { case resend, signIn, newSession }
    public let way: Way?
    public let failed: Bool
    public let text: String
    public let unknown: [String]
}
/** One of the approval's other choices, under 更多. */
public struct PhoneApprovalChoice: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let allows: Bool
}
public struct PhoneApprovalCommand: Equatable, Sendable {
    public enum Grant: String, Sendable { case outsideSandbox, review }
    public let text: String
    public let directory: String?
    public let grant: Grant?
    public let details: String?
}
public struct PhoneApprovalGate: Equatable, Sendable {
    public let heading: String
    /** The Host's reason for a risky request, on its own line. */
    public let riskClause: String?
    public let allowOption: String?
    public let canAllow: Bool
    /** Why this phone may not allow it. */
    public let refusal: String?
    /** The primary button's words: 允许, or the web's words for the allow choice it stands for. */
    public var allowLabel = "允许"
    /** 更多: the choices besides one reject and one allow, never while the request holds text that may read as something else. */
    public var more: [PhoneApprovalChoice] = []
    /** The request holds text that may read as something else: allowing is no longer the prominent choice, as on the web. */
    public var hidden = false
}

/**
 * A detail's turns (`turns(rendered(detail))`) and model switches, rebuilt only when its committed messages change. A
 * streaming delta shares the previous message array, so it only replaces the live reply at the end of the last turn and
 * every settled turn keeps the same storage, which `TurnView`'s equality compares at once.
 */
public struct PhoneTranscriptTurns: Sendable {
    public private(set) var turns: [PhoneTurn] = []
    /** Host history including unloaded pages, plus at most one uncommitted reply. */
    public private(set) var messageCount = 0
    public private(set) var switches: [String: String] = [:]
    /** Counts rebuilds of the settled turns; a streaming delta leaves it alone. */
    public private(set) var settledGeneration = 0
    private var messages: [NativeJSON] = []
    private var earlier: [NativeJSON] = []
    private var settled: [PhoneTurn] = []
    /** The last recorded model and level before the final turn, including across unanswered prompts. */
    private var beforeLast: PhoneConversation.ModelContext = (nil, nil)
    /** Start index in `earlier + messages` of the last turn in `settled`. */
    private var lastTurnMessageStart = 0
    public init() {}
    /** The turns of a body nobody has opened yet, built away from the main actor for `adopt`. */
    public init(preparing messages: [NativeJSON]) {
        update(.object(["messages": .array(messages)]))
    }
    /** These turns were built from this very array, with no earlier page above it. */
    public func holds(_ messages: [NativeJSON]) -> Bool {
        earlier.isEmpty && !messages.isEmpty && Self.shared(messages, self.messages)
    }
    /** Takes over turns prepared elsewhere. An `update` with the detail being shown must follow: it adds the live reply. */
    public mutating func adopt(_ prepared: Self) {
        // Caches key on the generation, so it moves on from this value's and never back to the prepared one's.
        let generation = settledGeneration
        self = prepared
        settledGeneration = generation + 1
    }
    /** `earlier`: messages loaded above a windowed detail (`PhoneEarlierMessages`), which join its first message. */
    public mutating func update(_ detail: NativeJSON, earlier held: [NativeJSON] = []) {
        let next = detail["messages"].array
        let sameNext = Self.equalMessages(next, messages)
        let sameHeld = Self.equalMessages(held, earlier)
        if !sameNext || !sameHeld {
            let previousSettled = settled
            let oldMessages = messages
            messages = next; earlier = held
            if sameHeld, !previousSettled.isEmpty,
               let tailRebuilt = Self.incrementalTailUpdate(
                   oldMessages: oldMessages,
                   newMessages: next,
                   held: held,
                   previousSettled: previousSettled,
                   lastStart: lastTurnMessageStart
               ) {
                settled = tailRebuilt.turns
                lastTurnMessageStart = tailRebuilt.lastStart
                settledGeneration += 1
                let index = previousSettled.count - 1
                let oldID = previousSettled[index].id
                if switches[oldID] != nil { switches[oldID] = nil }
                beforeLast = PhoneConversation.recordSwitches(settled[index...], from: beforeLast, into: &switches)
            } else {
                let combined = held.isEmpty ? next : held + next
                var rebuilt = PhoneConversation.turns(combined)
                let common = min(previousSettled.count, rebuilt.count)
                for index in 0..<rebuilt.count {
                    if index < common, previousSettled[index].id == rebuilt[index].id, previousSettled[index] == rebuilt[index] {
                        // Keep the previous turn's backing `[NativeJSON]` buffer and `contentVersion` so `TurnView.==` is O(1).
                        rebuilt[index] = previousSettled[index]
                    } else {
                        rebuilt[index].contentVersion = PhoneTurnVersion.next()
                    }
                }
                settled = rebuilt
                lastTurnMessageStart = Self.computeLastTurnStart(in: combined)
                settledGeneration += 1
                rebuildSwitches()
            }
        } else if !Self.shared(next, messages) {
            // The same messages decoded again: `holds` goes by the array the body keeps.
            messages = next
        }
        renderLive(detail)
    }

    /** A page can change only the old leading fragment. All prompt-led turns keep their reply buffers. */
    public mutating func prepend(_ range: NativeMessageRange, to held: PhoneEarlierMessages?, detail: NativeJSON) -> PhoneEarlierMessages? {
        guard let next = PhoneEarlierMessages.adding(range, to: held, detail: detail) else { return nil }
        guard Self.equalMessages(held?.messages ?? [], earlier), Self.equalMessages(detail["messages"].array, messages) else {
            update(detail, earlier: next.messages)
            return next
        }
        var joined = PhoneConversation.turns(range.messages)
        var retained = settled[...]
        if let lead = retained.first, lead.user == nil {
            // A page can split a reply, including steered input, before its user prompt is available.
            joined[joined.count - 1].replies.append(contentsOf: lead.replies)
            retained = retained.dropFirst()
        }
        for index in 0..<joined.count { joined[index].contentVersion = PhoneTurnVersion.next() }
        lastTurnMessageStart = retained.isEmpty ? Self.computeLastTurnStart(in: range.messages) : lastTurnMessageStart + range.messages.count
        joined.append(contentsOf: retained)
        earlier = next.messages
        settled = joined
        settledGeneration += 1
        // The previous model and thinking level can carry through turns without an answer.
        rebuildSwitches()
        renderLive(detail)
        return next
    }

    private mutating func renderLive(_ detail: NativeJSON) {
        messageCount = PhoneConversation.messageWindow(detail)?.total ?? messages.count
        guard let live = PhoneConversation.liveMessage(detail, committed: messages) else { turns = settled; return }
        messageCount += 1
        var result = settled
        if result.isEmpty { result.append(PhoneTurn(id: "lead:" + (live["id"].string ?? ""), user: nil, replies: [live], contentVersion: PhoneTurnVersion.next())) }
        else {
            result[result.count - 1].replies.append(live)
            result[result.count - 1].contentVersion = PhoneTurnVersion.next()
        }
        turns = result
    }

    private static func computeLastTurnStart(in combined: [NativeJSON]) -> Int {
        combined.lastIndex(where: PhoneConversation.opensTurn) ?? 0
    }

    /** After checking the old prefix, regroup only the last turn, even when its prompt is on an earlier page. */
    private static func incrementalTailUpdate(
        oldMessages: [NativeJSON],
        newMessages: [NativeJSON],
        held: [NativeJSON],
        previousSettled: [PhoneTurn],
        lastStart: Int
    ) -> (turns: [PhoneTurn], lastStart: Int)? {
        let localStart = max(0, lastStart - held.count)
        guard localStart <= oldMessages.count, localStart <= newMessages.count else { return nil }
        for idx in 0..<localStart where oldMessages[idx] != newMessages[idx] { return nil }
        let tailSlice = lastStart < held.count ? Array(held[lastStart...]) + newMessages : Array(newMessages[localStart...])
        guard let first = tailSlice.first, lastStart == 0 || PhoneConversation.opensTurn(first) else { return nil }
        let tailTurns = PhoneConversation.turns(tailSlice)
        var prefix: [PhoneTurn] = []
        prefix.reserveCapacity(previousSettled.count - 1 + tailTurns.count)
        prefix.append(contentsOf: previousSettled.dropLast())
        for (offset, var turn) in tailTurns.enumerated() {
            if offset == 0, let priorLast = previousSettled.last, priorLast.id == turn.id, priorLast == turn {
                turn = priorLast
            } else {
                turn.contentVersion = PhoneTurnVersion.next()
            }
            prefix.append(turn)
        }
        let nextLastStart = lastStart + computeLastTurnStart(in: tailSlice)
        return (prefix, nextLastStart)
    }

    private mutating func rebuildSwitches() {
        switches = [:]
        beforeLast = PhoneConversation.recordSwitches(settled[...], into: &switches)
    }
    /** The same array storage: a delta that left the messages alone. */
    private static func shared(_ a: [NativeJSON], _ b: [NativeJSON]) -> Bool {
        guard a.count == b.count else { return false }
        if a.isEmpty { return true }
        return a.withUnsafeBufferPointer { first in b.withUnsafeBufferPointer { first.baseAddress == $0.baseAddress } }
    }
    /** Fast-path structural check so revalidation with identical decoded messages keeps turn storage intact. */
    private static func equalMessages(_ a: [NativeJSON], _ b: [NativeJSON]) -> Bool {
        guard a.count == b.count else { return false }
        if a.isEmpty || shared(a, b) { return true }
        // Check tail first: live commits almost always append or mutate the newest message.
        guard a[a.count - 1] == b[b.count - 1], a[0] == b[0] else { return false }
        return a == b
    }
}

public struct PhoneSteerNote: Equatable, Sendable {
    public enum Tone: Sendable { case plain, amber, red }
    public let words: String
    public var tone = Tone.plain
    /** The turn is at a command, which could go on in the background so that the message is read. */
    public var waitsForCommand = false
}

public enum PhoneConversation {
    public static func isLive(_ detail: NativeJSON) -> Bool { !(detail["liveText"].string ?? "").isEmpty || !(detail["liveReasoning"].string ?? "").isEmpty }
    /**
     * True when `after` differs from `before` only in fields a pure text/reasoning streaming delta changes (`liveText`,
     * `liveReasoning`, `cursor`, `sync`, `lastOutputAt`, `summary.updatedAt`, `summary.live.lastEventAt/lastOutputAt`),
     * or in `summary.usage`, which an agent reports beside its prose and nothing in the App reads from a session.
     * Starting or ending live prose or reasoning, or changing messages, status, tools, approvals or plan, returns false.
     */
    public static func isBodyOnlyChange(from before: NativeJSON, to after: NativeJSON) -> Bool {
        isLive(before) && changesOnlyStream(from: before, to: after) { a, b in
            a.count == b.count && (sharesStorage(a, b) || a == b)
        }
    }
    /**
     * True when at least one tool that is still running shows other output (`tool.output`, and the row's `text`, which
     * repeats it) and nothing else differs but what `isBodyOnlyChange` lets differ. A tool starting or ending, any other
     * field of a row, and every field outside `messages` that a decision reads return false.
     */
    public static func isRunningOutputChange(from before: NativeJSON, to after: NativeJSON) -> Bool {
        changesOnlyStream(from: before, to: after) { a, b in
            guard a.count == b.count, !sharesStorage(a, b) else { return false }
            var changed = false
            for (old, new) in zip(a, b) where old != new {
                guard old["role"].string == "tool", old["state"].string == "running",
                      case var .object(oldRow) = old, case var .object(newRow) = new,
                      case var .object(oldTool)? = oldRow["tool"], case var .object(newTool)? = newRow["tool"] else { return false }
                oldTool["output"] = nil; newTool["output"] = nil
                oldRow["text"] = nil; newRow["text"] = nil
                oldRow["tool"] = .object(oldTool); newRow["tool"] = .object(newTool)
                guard oldRow == newRow else { return false }
                changed = true
            }
            return changed
        }
    }
    private static func sharesStorage(_ a: [NativeJSON], _ b: [NativeJSON]) -> Bool {
        a.isEmpty || a.withUnsafeBufferPointer { p1 in b.withUnsafeBufferPointer { p2 in p1.baseAddress == p2.baseAddress } }
    }
    private static func changesOnlyStream(from before: NativeJSON, to after: NativeJSON,
                                          messages: ([NativeJSON], [NativeJSON]) -> Bool) -> Bool {
        guard case let .object(a) = before, case let .object(b) = after else { return false }
        let aId = a["summary"]?["id"].string, bId = b["summary"]?["id"].string
        guard let aId, aId == bId else { return false }
        guard a["sync"]?["instanceId"] == b["sync"]?["instanceId"] else { return false }
        let aHasText = !(a["liveText"]?.string ?? "").isEmpty
        let bHasText = !(b["liveText"]?.string ?? "").isEmpty
        guard aHasText == bHasText else { return false }
        let aHasReasoningKey = a["liveReasoning"] != nil && a["liveReasoning"] != .null
        let bHasReasoningKey = b["liveReasoning"] != nil && b["liveReasoning"] != .null
        let aHasReasoning = !(a["liveReasoning"]?.string ?? "").isEmpty
        let bHasReasoning = !(b["liveReasoning"]?.string ?? "").isEmpty
        guard aHasReasoningKey == bHasReasoningKey, aHasReasoning == bHasReasoning else { return false }
        guard a["liveMessageId"] == b["liveMessageId"] else { return false }

        let bodyKeys: Set<String> = ["liveText", "liveReasoning", "cursor", "sync", "lastOutputAt", "summary"]
        for (key, lhs) in a where !bodyKeys.contains(key) {
            guard let rhs = b[key] else { return false }
            if key == "messages", case let .array(ma) = lhs, case let .array(mb) = rhs {
                if !messages(ma, mb) { return false }
            } else if lhs != rhs {
                return false
            }
        }
        for key in b.keys where !bodyKeys.contains(key) && a[key] == nil { return false }

        guard case let .object(sa) = a["summary"], case let .object(sb) = b["summary"] else { return false }
        let summaryBodyKeys: Set<String> = ["updatedAt", "live", "usage"]
        for (key, lhs) in sa where !summaryBodyKeys.contains(key) {
            if sb[key] != lhs { return false }
        }
        for key in sb.keys where !summaryBodyKeys.contains(key) && sa[key] == nil { return false }

        switch (sa["live"], sb["live"]) {
        case (nil, nil), (.null?, .null?), (nil, .null?), (.null?, nil):
            return true
        case let (.object(la)?, .object(lb)?):
            let liveBodyKeys: Set<String> = ["lastEventAt", "lastOutputAt"]
            for (key, lhs) in la where !liveBodyKeys.contains(key) {
                if lb[key] != lhs { return false }
            }
            for key in lb.keys where !liveBodyKeys.contains(key) && la[key] == nil { return false }
            return true
        default:
            return false
        }
    }
    /** ACP may announce a new run before its prompt is recorded. Earlier and imported turns stay settled. */
    public static func liveTurn(last: PhoneTurn?, running: Bool, summary: NativeJSON, submitting: PhoneSubmittingPrompt?) -> PhoneTurn? {
        guard running, let last, submitting?.showsDraft != true, last.user?["turn"]["endedAt"].string == nil, last.user?["imported"].bool != true else { return nil }
        if let recorded = last.user?["turnId"].string, let run = summary["runId"].string ?? summary["live"]["runId"].string, recorded != run { return nil }
        return last
    }
    /** Committed messages plus the streaming reply under the ID it will keep once committed. */
    public static func rendered(_ detail: NativeJSON) -> [NativeJSON] {
        var messages = detail["messages"].array
        if let live = liveMessage(detail, committed: messages) { messages.append(live) }
        return messages
    }
    /** The streaming reply as a message, unless the committed messages already hold it. */
    static func liveMessage(_ detail: NativeJSON, committed messages: [NativeJSON]) -> NativeJSON? {
        guard isLive(detail) else { return nil }
        let id = detail["liveMessageId"].string ?? "live:" + (detail["summary"]["id"].string ?? "")
        if messages.contains(where: { $0["id"].string == id }) { return nil }
        var live: [String: NativeJSON] = ["id": .string(id), "role": .string("assistant"), "text": detail["liveText"], "state": .string("streaming")]
        if !(detail["liveReasoning"].string ?? "").isEmpty { live["reasoning"] = detail["liveReasoning"] }
        if detail["liveReasoningStartedAt"] != .null { live["reasoningStartedAt"] = detail["liveReasoningStartedAt"] }
        if detail["liveReasoningMs"] != .null { live["reasoningMs"] = detail["liveReasoningMs"] }
        return .object(live)
    }
    /**
     * A detail the phone did not read whole: how many earlier messages it leaves out, of how many in all. `start` is 0
     * when only fields or a message were shortened. Nil for a whole detail, or for a window whose counts do not add up.
     */
    public static func messageWindow(_ detail: NativeJSON) -> (start: Int, total: Int)? {
        let window = detail["messageWindow"]
        guard window != .null, let start = window["start"].integer, let total = window["total"].integer,
              start <= total, Int(total) - Int(start) == detail["messages"].array.count else { return nil }
        return (Int(start), Int(total))
    }
    /**
     * Whether a message opens a turn, as the web's `opensTurn`: a person's message, or the row of a turn the Harness began
     * by itself (`ownTurn`). Text added to a running turn (`steered`) stays in that turn.
     */
    public static func opensTurn(_ message: NativeJSON) -> Bool {
        (message["role"].string == "user" && !message["steered"].bool) || message["ownTurn"] != .null
    }
    public static func turns(_ messages: [NativeJSON]) -> [PhoneTurn] {
        var result: [PhoneTurn] = []
        for message in messages {
            if opensTurn(message) { result.append(PhoneTurn(id: message["id"].string ?? "user:\(result.count)", user: message, replies: [])) }
            else if result.isEmpty { result.append(PhoneTurn(id: "lead:" + (message["id"].string ?? ""), user: nil, replies: [message])) }
            else { result[result.count - 1].replies.append(message) }
        }
        return result
    }
    /** Fast deterministic 64-bit FNV-1a hash over UTF-8 bytes for bounded in-memory cache keys. */
    package static func fnv1a64(_ text: String) -> UInt64 {
        if let fast = text.utf8.withContiguousStorageIfAvailable({ buf -> UInt64 in
            var hash: UInt64 = 14_695_981_039_346_656_037
            for byte in buf {
                hash ^= UInt64(byte)
                hash &*= 1_099_511_628_211
            }
            return hash
        }) {
            return fast
        }
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return hash
    }

    /** Bounded, thread-safe NSCache backing decoded tool JSON inputs and derived tool/approval structs. */
    package enum ToolPayloadCache {
        private final class JSONEntry: NSObject {
            let raw: String
            let value: NativeJSON?
            init(raw: String, value: NativeJSON?) { self.raw = raw; self.value = value }
        }
        private final class CommandEntry: NSObject {
            let messageId: String
            let toolKind: String
            let rawInput: String
            let toolTitle: String
            let toolName: String
            let exitCode: Double?
            let startedAt: String
            let completedAt: String
            let info: PhoneCommandInfo?
            init(messageId: String, toolKind: String, rawInput: String, toolTitle: String, toolName: String,
                 exitCode: Double?, startedAt: String, completedAt: String, info: PhoneCommandInfo?) {
                self.messageId = messageId; self.toolKind = toolKind; self.rawInput = rawInput
                self.toolTitle = toolTitle; self.toolName = toolName; self.exitCode = exitCode
                self.startedAt = startedAt; self.completedAt = completedAt; self.info = info
            }
        }
        private final class ApprovalEntry: NSObject {
            let approvalId: String
            let toolKind: String
            let toolName: String
            let raw: String
            let second: String?
            let command: PhoneApprovalCommand?
            init(approvalId: String, toolKind: String, toolName: String, raw: String, second: String?, command: PhoneApprovalCommand?) {
                self.approvalId = approvalId; self.toolKind = toolKind; self.toolName = toolName
                self.raw = raw; self.second = second; self.command = command
            }
        }
        private final class Store: @unchecked Sendable {
            let json: NSCache<NSString, JSONEntry> = {
                let c = NSCache<NSString, JSONEntry>(); c.countLimit = 512; c.totalCostLimit = 4_000_000; return c
            }()
            let command: NSCache<NSString, CommandEntry> = {
                let c = NSCache<NSString, CommandEntry>(); c.countLimit = 512; return c
            }()
            let approval: NSCache<NSString, ApprovalEntry> = {
                let c = NSCache<NSString, ApprovalEntry>(); c.countLimit = 128; return c
            }()
            let statsLock = NSLock()
            var jsonHits = 0
            var jsonMisses = 0
            var commandHits = 0
            var commandMisses = 0
            var approvalHits = 0
            var approvalMisses = 0
        }
        private static let store = Store()

        package static var stats: (jsonHits: Int, jsonMisses: Int, commandHits: Int, commandMisses: Int, approvalHits: Int, approvalMisses: Int) {
            store.statsLock.withLock {
                (store.jsonHits, store.jsonMisses, store.commandHits, store.commandMisses, store.approvalHits, store.approvalMisses)
            }
        }
        package static func resetStats() {
            store.statsLock.withLock {
                store.jsonHits = 0; store.jsonMisses = 0
                store.commandHits = 0; store.commandMisses = 0
                store.approvalHits = 0; store.approvalMisses = 0
            }
        }
        static func clear() {
            store.json.removeAllObjects()
            store.command.removeAllObjects()
            store.approval.removeAllObjects()
        }

        /** Decodes a bounded JSON string with exact UTF-8 verification in a thread-safe `NSCache`. */
        package static func decodeJSON(_ text: String, maxBytes: Int = 65_536) -> NativeJSON? {
            let count = text.utf8.count
            guard count > 0, count <= maxBytes else { return nil }
            let key = "\(count):\(PhoneConversation.fnv1a64(text))" as NSString
            if let hit = store.json.object(forKey: key), hit.raw.utf8.elementsEqual(text.utf8) {
                store.statsLock.withLock { store.jsonHits += 1 }
                return hit.value
            }
            let decoded = try? NativeJSON.decode(Data(text.utf8))
            store.json.setObject(JSONEntry(raw: text, value: decoded), forKey: key, cost: count)
            store.statsLock.withLock { store.jsonMisses += 1 }
            return decoded
        }

        /** Decodes a JSON object string (fast-rejecting non-object strings before hashing). */
        package static func decodeObject(_ text: String, maxBytes: Int = 65_536) -> [String: NativeJSON]? {
            guard let first = text.utf8.first(where: { $0 != 0x20 && $0 != 0x09 && $0 != 0x0A && $0 != 0x0D }),
                  first == 0x7B else { return nil }
            guard case let .object(fields)? = decodeJSON(text, maxBytes: maxBytes) else { return nil }
            return fields
        }

        static func commandInfo(for message: NativeJSON, compute: () -> PhoneCommandInfo?) -> PhoneCommandInfo? {
            let tool = message["tool"]
            let messageId = message["id"].string ?? ""
            let toolKind = PhoneConversation.toolKind(message)
            let rawInput = tool["input"].string ?? ""
            let toolTitle = tool["title"].string ?? ""
            let toolName = message["toolName"].string ?? ""
            let exitCode: Double? = {
                if case let .number(value) = tool["exitCode"], value.isFinite, value.rounded() == value { return value }
                return nil
            }()
            let startedAt = message["startedAt"].string ?? ""
            let completedAt = message["completedAt"].string ?? ""
            var h: UInt64 = 14_695_981_039_346_656_037
            func mix(_ s: String) {
                h ^= PhoneConversation.fnv1a64(s)
                h &*= 1_099_511_628_211
            }
            mix(messageId); mix(toolKind); mix(rawInput); mix(toolTitle); mix(toolName); mix(startedAt); mix(completedAt)
            if let exitCode { h ^= exitCode.bitPattern; h &*= 1_099_511_628_211 }
            let key = "cmd:\(messageId):\(rawInput.utf8.count):\(h)" as NSString
            if let hit = store.command.object(forKey: key),
               hit.messageId == messageId,
               hit.toolKind == toolKind,
               hit.exitCode == exitCode,
               hit.toolName == toolName,
               hit.toolTitle.utf8.elementsEqual(toolTitle.utf8),
               hit.startedAt == startedAt,
               hit.completedAt == completedAt,
               hit.rawInput.utf8.elementsEqual(rawInput.utf8) {
                store.statsLock.withLock { store.commandHits += 1 }
                return hit.info
            }
            let info = compute()
            store.command.setObject(
                CommandEntry(messageId: messageId, toolKind: toolKind, rawInput: rawInput, toolTitle: toolTitle,
                             toolName: toolName, exitCode: exitCode, startedAt: startedAt, completedAt: completedAt, info: info),
                forKey: key
            )
            store.statsLock.withLock { store.commandMisses += 1 }
            return info
        }

        static func approvalCommand(for approval: NativeJSON, raw: String, second: String?, compute: () -> PhoneApprovalCommand?) -> PhoneApprovalCommand? {
            let approvalId = approval["id"].string ?? ""
            let toolKind = approval["tool"]["kind"].string ?? ""
            let toolName = approval["toolName"].string ?? ""
            var h: UInt64 = 14_695_981_039_346_656_037
            func mix(_ s: String) {
                h ^= PhoneConversation.fnv1a64(s)
                h &*= 1_099_511_628_211
            }
            mix(approvalId); mix(toolKind); mix(toolName); mix(raw)
            if let second { mix(second) }
            let key = "apr:\(approvalId):\(raw.utf8.count):\(h)" as NSString
            if let hit = store.approval.object(forKey: key),
               hit.approvalId == approvalId,
               hit.toolKind == toolKind,
               hit.toolName == toolName,
               hit.raw.utf8.elementsEqual(raw.utf8),
               ((hit.second == nil && second == nil) || (hit.second != nil && second != nil && hit.second!.utf8.elementsEqual(second!.utf8))) {
                store.statsLock.withLock { store.approvalHits += 1 }
                return hit.command
            }
            let command = compute()
            store.approval.setObject(
                ApprovalEntry(approvalId: approvalId, toolKind: toolKind, toolName: toolName, raw: raw, second: second, command: command),
                forKey: key
            )
            store.statsLock.withLock { store.approvalMisses += 1 }
            return command
        }
    }

    /** Clears all in-memory diff and tool-payload caches (called on content window close, lock, or reset). */
    public static func clearCaches() {
        diffCache.cache.removeAllObjects()
        ToolPayloadCache.clear()
    }

    /** Pre-warms cached tool JSON payloads, command metadata, and grouping flags off the main thread for a turn. */
    public static func warmToolPayloads(for turn: PhoneTurn) {
        for message in turn.replies where message["role"].string == "tool" {
            _ = toolLabel(message)
            _ = PhoneWorkRuns.canGroupStep(message)
            if message["state"].string == "completed",
               let tool = message["toolName"].string, chatHistoryTools.contains(tool),
               let output = message["tool"]["output"].string ?? message["text"].string, output.utf8.count <= 32_768 {
                _ = ToolPayloadCache.decodeJSON(output, maxBytes: 32_768)
            }
        }
    }

    private static let chatHistoryTools: Set<String> = [
        "search_own_chat", "mcp__latch-browser__search_own_chat", "latch-browser.search_own_chat", "latch-browser: search_own_chat"
    ]
    /** Only excerpts verified against an earlier visible user or assistant message in this session. */
    public static func historySources(_ turns: [PhoneTurn], session: String) -> [String: [PhoneChatHistorySource]] {
        var visible = [String: (turnId: String, role: String, text: String)]()
        var sources = [String: [PhoneChatHistorySource]]()
        for turn in turns {
            var used = Set<String>()
            for row in turn.replies {
                guard row["role"].string == "tool", row["state"].string == "completed",
                      let tool = row["toolName"].string, chatHistoryTools.contains(tool),
                      let output = row["tool"]["output"].string ?? row["text"].string, output.utf8.count <= 32_768,
                      let decoded = ToolPayloadCache.decodeJSON(output, maxBytes: 32_768),
                      decoded["source"].string == "Current personal chat: historical material",
                      decoded["sessionId"].string == session else { continue }
                for match in decoded["matches"].array.prefix(8) {
                    guard let id = match["messageId"].string, !id.isEmpty, id.utf16.count <= 256,
                          let source = visible[id], match["role"].string == source.role,
                          let excerpt = match["excerpt"].string, excerpt.utf16.count <= 480,
                          !excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                          source.text.range(of: excerpt, options: .literal) != nil,
                          used.insert(id).inserted else { continue }
                    sources[turn.id, default: []].append(PhoneChatHistorySource(id: id, turnId: source.turnId, excerpt: excerpt))
                }
            }
            for message in [turn.user].compactMap({ $0 }) + turn.replies {
                guard let id = message["id"].string, let role = message["role"].string,
                      role == "user" || role == "assistant", let text = message["text"].string else { continue }
                visible[id] = (turn.id, role, text)
            }
        }
        return sources
    }
    public static func toolKind(_ message: NativeJSON) -> String {
        if let kind = message["tool"]["kind"].string { return kind }
        let name = (message["toolName"].string ?? "").lowercased()
        guard !name.isEmpty else { return "other" }
        if name.contains("write") || name.contains("edit") || name.contains("patch") || name.contains("update") || name.contains("create") { return "edit" }
        if name.contains("read") || name.contains("cat") || name.contains("open") || name.contains("view") { return "read" }
        if name.contains("list") || name.contains("search") || name.contains("find") || name.contains("grep") || name.contains("glob") { return "search" }
        if name.contains("shell") || name.contains("exec") || name.contains("run") || name.contains("command") || name.contains("bash") || name.contains("task") { return "execute" }
        if name.contains("fetch") || name.contains("http") || name.contains("web") || name.contains("url") { return "fetch" }
        if name.contains("delete") || name.contains("remove") { return "delete" }
        return "other"
    }
    private static func isQuestion(_ message: NativeJSON) -> Bool { message["toolName"].string == "ask_user" }
    /** A question that is still open stands in its card above the input; its row has nothing to say before it is answered. */
    static func openQuestion(_ message: NativeJSON) -> Bool {
        isQuestion(message) && ["queued", "running"].contains(message["state"].string ?? "")
    }
    private static func hasProse(_ message: NativeJSON) -> Bool {
        !(message["text"].string ?? "").isEmpty || !message["attachments"].array.isEmpty || !message["suggestedQuestions"].array.isEmpty
    }
    /**
     * A status line only needs to know if the first block exists, without grouping the command history. A line that is
     * neither a step nor an answer (what the person added to the turn, a question they answered) owns no progress: the
     * wait starts anew below it, unless a step above still runs.
     */
    public static func waitingForReply(_ turn: PhoneTurn) -> Bool {
        let note = turn.replies.lastIndex { $0["role"].string != "assistant" && ($0["role"].string != "tool" || isQuestion($0)) }
        if let note, turn.replies[...note].contains(where: { $0["role"].string == "tool" && $0["state"].string == "running" }) { return false }
        return turn.replies[(note.map { $0 + 1 } ?? 0)...].allSatisfy {
            $0["role"].string == "assistant" && ($0["reasoning"].string ?? "").isEmpty && !hasProse($0)
        }
    }
    /**
     * Each block's finished steps joined into runs, live as settled (`PhoneWorkRuns`). In a running turn the last reply,
     * a thought whose answer has not begun, is still streaming and stays out of a run until it settles. Without
     * `includeWork` a step that made a picture or a file still shows it, in the block and under the key it had before.
     */
    public static func blocks(_ turn: PhoneTurn, settled: Bool, includeWork: Bool = true) -> [PhoneTurnBlock] {
        var blocks: [PhoneTurnBlock] = [], work: [PhoneWorkItem] = []
        let last = turn.replies.last
        let liveId = !settled && last?["role"].string == "assistant" ? last?["id"].string : nil
        func flush() {
            guard let first = work.first else { return }
            let id: String
            switch first {
            case let .tool(message), let .thinking(message): id = message["id"].string ?? ""
            case .run: id = ""
            }
            let items = includeWork ? PhoneWorkRuns.join(work, liveId: liveId) : work.filter { item in
                if case let .tool(message) = item { !message["attachments"].array.isEmpty } else { false }
            }
            if !items.isEmpty { blocks.append(.work(key: "work:" + id, items: items)) }
            work = []
        }
        for message in turn.replies {
            let role = message["role"].string
            if role == "tool" && (message["tool"]["ui"] != .null || message["tool"]["mcpApp"] != .null) {
                flush(); blocks.append(.ui(message)); continue
            }
            if role == "tool" && !isQuestion(message) {
                work.append(.tool(message))
                continue
            }
            if role == "assistant" {
                if !(message["reasoning"].string ?? "").isEmpty { work.append(.thinking(message)) }
                if !hasProse(message) { continue }
                flush(); blocks.append(.prose(message)); continue
            }
            flush()
            if !openQuestion(message) { blocks.append(.note(message)) }
        }
        flush()
        return blocks
    }
    /**
     * Rows identified by what they show. A missing or repeated key falls back to its place, so every id stays unique:
     * SwiftUI would otherwise drop rows or move one row's state onto another.
     */
    public static func keyed<Element>(_ elements: [Element], key: (Element) -> String) -> [PhoneKeyed<Element>] {
        var seen = Set<String>()
        return elements.enumerated().map { offset, element in
            var id = key(element)
            if id.isEmpty || id.hasSuffix(":") || !seen.insert(id).inserted {
                id += "#\(offset)"
                seen.insert(id)
            }
            return PhoneKeyed(id: id, element: element)
        }
    }
    static func hasAnswerText(_ message: NativeJSON) -> Bool {
        message["role"].string == "assistant" && message["text"].string?.rangeOfCharacter(from: .whitespacesAndNewlines.inverted) != nil
    }
    public static func turnText(_ turn: PhoneTurn) -> String {
        turn.replies.filter(hasAnswerText).compactMap { $0["text"].string }.joined(separator: "\n\n")
    }
    /** How a settled turn ended; the latest turn's status says it, an earlier one is read from its own messages. */
    public static func outcome(_ turn: PhoneTurn, latestStatus: String?) -> String {
        if let latestStatus {
            switch latestStatus { case "failed": return "failed"; case "cancelled": return "stopped"; case "interrupted": return "interrupted"; default: return "completed" }
        }
        if turn.replies.contains(where: { $0["role"].string == "assistant" && $0["state"].string == "cancelled" }) { return "stopped" }
        if turn.replies.contains(where: { ["assistant", "system"].contains($0["role"].string ?? "") && $0["state"].string == "failed" }) { return "failed" }
        return "completed"
    }
    /** A failed or stopped turn stays open, and so does one that ended without a word, because its last row is all it said. */
    public static func workFolds(_ turn: PhoneTurn, outcome: String) -> Bool {
        guard outcome == "completed" else { return false }
        return turn.replies.contains { $0["role"].string == "tool" && !isQuestion($0) } && turn.replies.contains(where: hasAnswerText)
    }
    public static func unrun(_ message: NativeJSON) -> String? {
        let state = message["state"].string
        guard state == "failed" || state == "cancelled", message["startedAt"] == .null else { return nil }
        if let outcome = message["tool"]["decision"]["outcome"].string { return outcome == "allowed" ? nil : outcome }
        return state == "failed" && (message["tool"]["output"].string ?? message["text"].string ?? "").hasPrefix("APPROVAL_REJECTED:") ? "rejected" : nil
    }
    private static let judgedWords = ["approved": "放行", "denied": "拦下", "none": "没有判断", "unasked": "没有问你"]
    /**
     * A call no person was asked about while the Harness's own model decides, as the web names it: a review of a request with
     * its verdict (`review`), or a call that ran unasked. Never a person's approval.
     */
    public static func judgement(_ message: NativeJSON) -> (review: Bool, by: String, words: String)? {
        let judged = message["tool"]["judged"]
        guard let by = judged["by"].string, let outcome = judged["outcome"].string, let words = judgedWords[outcome] else { return nil }
        // A call the Harness refused itself is that call, not a review of its own.
        return (outcome != "unasked" && message["tool"]["blocked"] == .null, by, words)
    }
    /**
     * A call the Harness refused itself before it ran, as the web says it: its model (`model`) or its own rules or mode stopped it,
     * with the Harness's own words for why on one line. It reports failed, but nothing ran and nothing broke.
     */
    public static func blocked(_ message: NativeJSON) -> (model: Bool, line: String)? {
        let block = message["tool"]["blocked"]
        guard message["state"].string == "failed", let by = block["by"].string, let source = block["source"].string, source == "model" || source == "rule" else { return nil }
        var reason = (block["reason"].string ?? "").split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
        if reason.count > 120 { reason = String(reason.prefix(120)) + "…" }
        if source == "model" { return (true, by + " 的模型审阅" + (reason.isEmpty ? "拦下了这次调用" : "：" + reason)) }
        return (false, "被 " + by + " 自己的规则或当前模式拦下" + (reason.isEmpty ? "" : "：" + reason))
    }
    /** 已工作 2 分 13 秒, with what the fold must not hide. */
    public static func foldWords(_ turn: PhoneTurn) -> String {
        let spent = PhoneTime.duration(seconds: Double(turn.user?["turn"]["activeMs"].integer ?? 0) / 1000)
        let tools = turn.replies.filter { $0["role"].string == "tool" }
        let rejected = tools.filter { unrun($0) == "rejected" }.count
        // A review that came to 拦下 reports itself failed, as does a call the Harness refused itself; neither is a failed step.
        let failed = tools.filter { $0["state"].string == "failed" && unrun($0) == nil && judgement($0)?.review != true && blocked($0) == nil }.count
        // What the Harness's own model or rules stopped happened without the person, its subagents' too.
        func count(_ messages: [NativeJSON], _ matches: (NativeJSON) -> Bool) -> Int {
            messages.filter { $0["role"].string == "tool" }.reduce(0) { sum, message in
                sum + (matches(message["tool"]) ? 1 : 0) + count(message["subagent"]["steps"].array, matches)
            }
        }
        let denied = count(turn.replies) { $0["judged"]["outcome"].string == "denied" || $0["blocked"]["source"].string == "model" }
        let ruled = count(turn.replies) { $0["blocked"]["source"].string == "rule" }
        return (["已工作" + (spent.map { " " + $0 } ?? "")] + (failed > 0 ? ["\(failed) 步失败"] : []) + (rejected > 0 ? ["\(rejected) 步被拒绝"] : [])
            + (denied > 0 ? ["模型拦下 \(denied) 次"] : []) + (ruled > 0 ? ["规则拦下 \(ruled) 次"] : [])).joined(separator: " · ")
    }
    private static let toolCodePrefix = try! NSRegularExpression(pattern: "^(?:TOOL_[A-Z_]+|QUESTION_CLOSED):\\s*")
    private static let shellWrapperPrefix = try! NSRegularExpression(pattern: #"^(?:/usr/bin/env\s+)?(?:/bin/|/usr/bin/)?(?:zsh|bash|sh)\s+-(?:l?c|cl)\s+"#)

    /** A row's words without the runtime's code in front, which is not for a person. */
    public static func withoutCode(_ text: String) -> String {
        guard text.hasPrefix("TOOL_") || text.hasPrefix("QUESTION_"),
              let match = toolCodePrefix.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)),
              let range = Range(match.range, in: text) else { return text }
        return String(text[range.upperBound...])
    }
    /** One line for a failed row: the first line it reported, without the runtime's code, and cut. */
    public static func failureReason(_ message: NativeJSON) -> String {
        var output = message["tool"]["output"].string ?? message["text"].string ?? ""
        if output.hasPrefix("APPROVAL_REJECTED:") { output = String(output.dropFirst(18)) }
        let line = withoutCode(output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? "")
        if line.isEmpty { return "没有成功" }
        return line.count > 120 ? String(line.prefix(120)) + "…" : line
    }
    private static func basename(_ path: String) -> String {
        var value = path
        while value.count > 1, value.hasSuffix("/") { value.removeLast() }
        return value.split(separator: "/").last.map(String.init) ?? path
    }
    private static func argument(_ input: NativeJSON, _ names: [String]) -> String? {
        guard let text = input.string, let fields = ToolPayloadCache.decodeObject(text, maxBytes: 65_536) else { return nil }
        return argument(in: fields, names)
    }
    private static func argument(in fields: [String: NativeJSON], _ names: [String]) -> String? {
        for name in names {
            if let found = fields[name]?.string, !found.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !found.contains("\n") { return found }
        }
        return nil
    }
    /** A shell request can show its command whole. Other grants keep their own heading and argument block. */
    public static func approvalCommand(_ approval: NativeJSON) -> PhoneApprovalCommand? {
        let tool = approval["tool"]
        let kind = tool["kind"].string, name = approval["toolName"].string ?? ""
        guard approval["plan"].string == nil, tool["plan"].string == nil,
              kind == "execute" || (kind == nil && ["shell", "Bash", "PowerShell"].contains(name)),
              let raw = tool["input"].string ?? approval["arguments"].string, raw.utf8.count <= 65_536 else { return nil }
        let second = approval["arguments"].string.flatMap { $0 == raw ? nil : $0 }
        return ToolPayloadCache.approvalCommand(for: approval, raw: raw, second: second) {
            guard var input = ToolPayloadCache.decodeObject(raw, maxBytes: 65_536), !input.isEmpty else { return nil }
            if let second {
                guard second.utf8.count <= 65_536, ToolPayloadCache.decodeJSON(second, maxBytes: 65_536) == .object(input) else { return nil }
            }
            guard input["network"] == nil, input["grantRoot"] == nil, input["args"] == nil,
                  input["grants"]?.array.contains(.string("允许后，Codex 向这个正在运行的命令写入内容")) != true else { return nil }
            let command = input.removeValue(forKey: "command"), cmd = input.removeValue(forKey: "cmd")
            guard command == nil || cmd == nil || command == cmd,
                  let text = (command ?? cmd)?.string, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let cwd = input["cwd"], workdir = input["workdir"]
            var directory: String?
            if cwd == nil || workdir == nil || cwd == workdir,
               let path = (cwd ?? workdir)?.string, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                directory = path
                input.removeValue(forKey: "cwd")
                input.removeValue(forKey: "workdir")
            }
            let grant: PhoneApprovalCommand.Grant?
            switch input["grants"] {
            case .array([.string("允许后，这条命令在沙箱之外运行")]):
                grant = .outsideSandbox
                input.removeValue(forKey: "grants")
            case nil, .array([]), .array([.string("允许后运行这条命令")]):
                grant = nil
            default:
                grant = .review
            }
            let details = input.isEmpty ? nil : (try? NativeJSON.object(input).encoded()).map { String(decoding: $0, as: UTF8.self) }
            return PhoneApprovalCommand(text: text, directory: directory, grant: grant, details: details)
        }
    }
    public static func isApprovalFileEdit(_ approval: NativeJSON) -> Bool {
        let tool = approval["tool"], kind = tool["kind"].string
        guard approval["plan"].string == nil, tool["plan"].string == nil,
              kind == "edit" || !tool["diffs"].array.isEmpty || (kind == nil && ["write_file", "apply_patch"].contains(approval["toolName"].string ?? "")) else { return false }
        if let raw = tool["input"].string ?? approval["arguments"].string,
           let fields = ToolPayloadCache.decodeObject(raw, maxBytes: 65_536), fields["grantRoot"] != nil { return false }
        return true
    }
    private static func titledObject(_ tool: NativeJSON) -> (object: String, path: Bool)? {
        if let located = tool["locations"].array.first?.string { return (located, true) }
        guard let text = tool["input"].string, let fields = ToolPayloadCache.decodeObject(text, maxBytes: 65_536) else { return nil }
        let groups: [([String], Bool)] = [(["path", "file", "file_path", "filePath"], true), (["command", "cmd"], false), (["query", "pattern", "q"], false), (["url"], false)]
        for (keys, path) in groups {
            if let value = argument(in: fields, keys) {
                let trimmed = value.trimmingCharacters(in: .whitespaces)
                return trimmed == "." || trimmed == "./" ? nil : (value, path)
            }
        }
        return nil
    }
    private static let verbs = ["read": "读取", "edit": "编辑", "delete": "删除", "move": "移动", "search": "搜索", "execute": "运行", "fetch": "获取"]
    /** A verb by the tool's kind and its object; a tool Latch can read nothing from shows its raw name in mono, never a guess. */
    public static func toolLabel(_ message: NativeJSON) -> PhoneToolLabel {
        if let title = message["subagent"]["title"].string { return PhoneToolLabel(verb: "子 Agent", object: title, mono: false) }
        if let judged = judgement(message), judged.review { return PhoneToolLabel(verb: nil, object: judged.by + " 的模型审阅", mono: false) }
        let tool = message["tool"], diffs = tool["diffs"].array
        if diffs.count > 1 { return PhoneToolLabel(verb: "编辑", object: "\(diffs.count) 个文件", mono: false) }
        if let diff = diffs.first {
            let name = basename(diff["path"].string ?? "")
            if diff["previous"].string != "none" || !(diff["oldText"].string ?? "").isEmpty { return PhoneToolLabel(verb: "编辑", object: name, mono: false) }
            return PhoneToolLabel(verb: "新建", object: "\(name) · \(lines(diff["newText"].string ?? "").count) 行", mono: false)
        }
        if let title = tool["toolTitle"].string {
            guard let found = titledObject(tool) else { return PhoneToolLabel(verb: nil, object: title, mono: false) }
            return PhoneToolLabel(verb: title, object: found.path ? basename(found.object) : found.object, mono: !found.path)
        }
        let kind = toolKind(message), verb = verbs[kind]
        var object: String?, mono = true
        switch kind {
        case "execute":
            // Only a command the call reported is run: a title alone is shown by itself below, as the web does.
            if reportedCommand(tool).command != nil { object = commandInfo(message)?.firstLine }
        case "read", "edit", "delete", "move":
            object = (tool["locations"].array.first?.string ?? argument(tool["input"], ["path", "file", "file_path", "filePath"])).map(basename); mono = false
        case "search": object = argument(tool["input"], ["query", "pattern", "q"])
        case "fetch": object = argument(tool["input"], ["url"])
        default: break
        }
        if let object, let verb { return PhoneToolLabel(verb: verb, object: object, mono: mono) }
        // Codex execute tools may report structured `actions` (`[{ type, path, query, command }]`) without a flat command.
        if let firstAction = tool["actions"].array.first {
            let actionType = firstAction["type"].string ?? ""
            if actionType == "read", let path = firstAction["path"].string { return PhoneToolLabel(verb: "读取", object: basename(path), mono: false) }
            if actionType == "search", let q = firstAction["query"].string { return PhoneToolLabel(verb: "搜索", object: q, mono: true) }
            if actionType == "list_files", let path = firstAction["path"].string { return PhoneToolLabel(verb: "列出", object: basename(path), mono: false) }
        }
        if let title = tool["title"].string, title != message["toolName"].string { return PhoneToolLabel(verb: nil, object: title, mono: false) }
        if let name = message["toolName"].string { return PhoneToolLabel(verb: nil, object: name, mono: true) }
        return PhoneToolLabel(verb: nil, object: "工具调用", mono: false)
    }
    private static let approvalToolNames = ["apply_patch": "修改文件", "write_file": "写入文件", "shell": "运行命令"]
    /** A request that touches several places says how many: the first alone would read as all of it. */
    public static func toolHeading(_ tool: NativeJSON, toolName: String?) -> String {
        let targets = tool["locations"].array.compactMap(\.string) + tool["diffs"].array.compactMap { $0["path"].string }
        let count = Set(targets.filter { !$0.isEmpty }).count
        let target = targets.first { !$0.isEmpty }.map { visible($0, preservingLayout: false) }
        let more = count > 1 ? " 等 \(count) 处" : ""
        let titles = [tool["toolTitle"].string, tool["title"].string]
        if let title = titles.compactMap({ $0 }).first(where: { !$0.isEmpty && $0 != toolName }) {
            let heading = visible(title, preservingLayout: false)
            if let target, heading != target, !heading.hasSuffix(" " + target) { return heading + " " + target + more }
            return heading + more
        }
        let name = toolName ?? "工具调用"
        let action = approvalToolNames[name] ?? tool["kind"].string.flatMap { verbs[$0] }
        let label = action.map { toolName == nil ? $0 : "\($0) · \(name)" } ?? name
        // Only targets the Host supplied explicitly belong in the fallback heading.
        return label + (target.map { " · " + $0 } ?? "") + more
    }
    private static func lines(_ text: String) -> [String] {
        if text.isEmpty { return [] }
        var result = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        if result.last == "" { result.removeLast() }
        return result
    }
    private final class DiffCacheEntry: NSObject {
        let old: String
        let new: String
        let requireComplete: Bool
        let lines: [PhoneDiffLine]
        init(old: String, new: String, requireComplete: Bool, lines: [PhoneDiffLine]) {
            self.old = old; self.new = new; self.requireComplete = requireComplete; self.lines = lines
        }
    }
    private final class DiffCacheStore: @unchecked Sendable {
        let cache: NSCache<NSString, DiffCacheEntry> = {
            let value = NSCache<NSString, DiffCacheEntry>()
            value.countLimit = 256
            return value
        }()
    }
    private static let diffCache = DiffCacheStore()
    /** The shortest line diff. Beyond the limit of `PhoneLineDiff` the changed middle reads as replaced, as on the web. */
    public static func diffLines(old: String?, new: String) -> [PhoneDiffLine] {
        lineDiff(old: old, new: new, requireComplete: false) ?? []
    }
    /** Pre-warms `diffCache` off the main thread for every edit diff in a turn so `TurnView` renders without waiting for one. */
    public static func warmDiffs(for turn: PhoneTurn) {
        for message in turn.replies where message["role"].string == "tool" {
            for diff in applied(message) where diff["path"].string != nil {
                _ = lineDiff(old: diff["oldText"].string, new: diff["newText"].string ?? "", requireComplete: false)
            }
        }
    }
    private static func lineDiff(old: String?, new: String, requireComplete: Bool) -> [PhoneDiffLine]? {
        let oldText = old ?? ""
        var hasher = Hasher()
        hasher.combine(requireComplete)
        hasher.combine(oldText.utf8.count)
        hasher.combine(new.utf8.count)
        hasher.combine(oldText)
        hasher.combine(new)
        let cacheKey = "\(requireComplete ? 1 : 0):\(oldText.utf8.count):\(new.utf8.count):\(hasher.finalize())" as NSString
        if let hit = diffCache.cache.object(forKey: cacheKey),
           hit.requireComplete == requireComplete,
           hit.old.utf8.elementsEqual(oldText.utf8),
           hit.new.utf8.elementsEqual(new.utf8) {
            return hit.lines
        }
        let a = lines(oldText), b = lines(new), (runs, complete) = PhoneLineDiff.commonRuns(a, b)
        if requireComplete && !complete { return nil }
        var result: [PhoneDiffLine] = [], i = 0, j = 0
        // Each changed stretch lists what it removes first.
        for run in runs {
            result += a[i..<run.old].map { PhoneDiffLine(kind: .remove, text: $0) }
            result += b[j..<run.new].map { PhoneDiffLine(kind: .add, text: $0) }
            i = run.old + run.length; j = run.new + run.length
            result += a[run.old..<i].map { PhoneDiffLine(kind: .context, text: $0) }
        }
        if oldText.utf8.count + new.utf8.count <= 262_144 {
            diffCache.cache.setObject(DiffCacheEntry(old: oldText, new: new, requireComplete: requireComplete, lines: result), forKey: cacheKey)
        }
        return result
    }
    /** An explicit empty old side is a new file. Missing or clipped sides cannot support a comparative preview. */
    public static func hasApprovalDiff(_ diff: NativeJSON) -> Bool {
        let old = diff["oldText"].string
        guard let new = diff["newText"].string, !new.hasSuffix("\n…（内容过长，已截断）"),
              old?.hasSuffix("\n…（内容过长，已截断）") != true else { return false }
        if diff["previous"].string == "none" { return old == nil || old == "" }
        return diff["previous"].string != "unavailable" && old != nil
    }
    public static func diffStat(_ tool: NativeJSON, requireComplete: Bool = false) -> PhoneDiffStat? {
        let diffs = tool["diffs"].array
        guard !diffs.isEmpty else { return nil }
        var add = 0, del = 0
        for diff in diffs {
            if requireComplete && !hasApprovalDiff(diff) { return nil }
            let old = diff["oldText"].string ?? "", new = diff["newText"].string ?? ""
            // The rendered line diff normalizes CRLF and final line endings. A count could hide such a change.
            if requireComplete && (old.utf8.contains(13) || new.utf8.contains(13) || (!old.isEmpty && !new.isEmpty && old.hasSuffix("\n") != new.hasSuffix("\n"))) { return nil }
            guard let diffLines = lineDiff(old: old, new: new, requireComplete: requireComplete) else { return nil }
            for line in diffLines {
                if line.kind == .add { add += 1 } else if line.kind == .remove { del += 1 }
            }
        }
        return PhoneDiffStat(add: add, del: del)
    }
    private static func applied(_ message: NativeJSON) -> [NativeJSON] {
        let state = message["state"].string
        if state == "awaiting-approval" || state == "queued" || unrun(message) != nil || blocked(message) != nil { return [] }
        return message["tool"]["diffs"].array
    }
    /** Whether a session has any file to list, without counting a single line of its diffs. */
    public static func hasFiles(_ detail: NativeJSON) -> Bool {
        detail["messages"].array.contains { message in
            guard message["role"].string != "user" else { return false }
            return applied(message).contains { $0["path"].string != nil } || message["outputs"].array.contains { $0["change"].string != "deleted" && $0["path"].string != nil }
        }
    }
    /**
     * What a turn's tools edited and what the folders watched during its run saw. A call its approval kept from running changed
     * nothing, so it does not count; a watched file carries no line counts because other writers share the folder.
     */
    public static func summary(_ turn: PhoneTurn, outputs: [NativeJSON], scope: PhoneFileScope = PhoneFileScope()) -> PhoneTurnSummary {
        var order: [String] = [], added: [String: Int] = [:], removed: [String: Int] = [:]
        var references: [String: (path: String, root: String?)] = [:]
        for message in turn.replies where message["role"].string == "tool" {
            for diff in applied(message) {
                guard let path = diff["path"].string else { continue }
                let reference = scope.reference(path: path, root: nil), key = reference.id
                if added[key] == nil {
                    order.append(key); added[key] = 0; removed[key] = 0
                    references[key] = (reference.path, reference.root)
                }
                for line in diffLines(old: diff["oldText"].string, new: diff["newText"].string ?? "") {
                    if line.kind == .add { added[key, default: 0] += 1 } else if line.kind == .remove { removed[key, default: 0] += 1 }
                }
            }
        }
        var files = order.compactMap { key -> PhoneChangedFile? in
            guard let reference = references[key] else { return nil }
            return PhoneChangedFile(id: key, path: reference.path, root: reference.root, add: added[key], del: removed[key], deleted: false)
        }
        var seen = Set(order)
        for file in outputs {
            guard !file["gitIgnored"].bool, let path = file["path"].string, !path.isEmpty else { continue }
            let reference = scope.reference(path: path, root: file["root"].string)
            guard seen.insert(reference.id).inserted else { continue }
            files.append(PhoneChangedFile(id: reference.id, path: reference.path, root: reference.root, add: nil, del: nil, deleted: file["change"].string == "deleted"))
        }
        let counted = !files.isEmpty && files.allSatisfy { $0.add != nil }
        return PhoneTurnSummary(files: files, add: counted ? files.reduce(0) { $0 + ($1.add ?? 0) } : nil, del: counted ? files.reduce(0) { $0 + ($1.del ?? 0) } : nil)
    }
    private static let producedDocumentKinds: Set<String> = ["pptx", "pdf", "docx", "xlsx", "csv", "html", "image", "svg", "audio", "video"]
    /**
     * Deliverables, media and `.gitignore`-ignored temporary outputs created in a turn, deduplicated by scoped file identity,
     * mirroring the web's `producedFiles`.
     */
    public static func producedFiles(_ outputs: [NativeJSON], scope: PhoneFileScope = PhoneFileScope()) -> [PhoneProducedFile] {
        var order: [String] = []
        var byId: [String: PhoneProducedFile] = [:]
        for file in outputs {
            guard let path = file["path"].string, !path.isEmpty else { continue }
            let created = file["change"].string == "created" || file["fresh"].bool
            guard created else { continue }
            let ignored = file["gitIgnored"].bool
            let kind = file["kind"].string
            guard ignored || (kind.map { producedDocumentKinds.contains($0) } ?? false) else { continue }
            let reference = scope.reference(path: path, root: file["root"].string)
            let entry = PhoneProducedFile(
                id: reference.id,
                path: reference.path,
                root: reference.root,
                kind: kind,
                size: file["size"].integer,
                gitIgnored: ignored
            )
            if byId[reference.id] == nil { order.append(reference.id) }
            byId[reference.id] = entry
        }
        return order.compactMap { byId[$0] }
    }
    /** Single-pass footer file projection for a settled turn: edited/changed files, created deliverables, and partial warning. */
    public static func turnFiles(_ turn: PhoneTurn, scope: PhoneFileScope = PhoneFileScope()) -> PhoneTurnFiles {
        var outputs: [NativeJSON] = []
        var partial = false
        for reply in turn.replies {
            if reply["outputsTruncated"].bool || reply["outputsUnavailable"].bool { partial = true }
            let items = reply["outputs"].array
            if !items.isEmpty { outputs.append(contentsOf: items) }
        }
        let summary = summary(turn, outputs: outputs, scope: scope)
        let produced = producedFiles(outputs, scope: scope)
        let producedIds = Set(produced.map(\.id))
        let onlyProduced = !produced.isEmpty && summary.files.allSatisfy { producedIds.contains($0.id) }
        return PhoneTurnFiles(summary: summary, produced: produced, onlyProduced: onlyProduced, partial: partial)
    }
    /** All non-deleted changed and produced files across turns, newest turn first, deduplicated by scoped identity. */
    public static func sessionFiles(turns: [PhoneTurn], scope: PhoneFileScope = PhoneFileScope()) -> [PhoneChangedFile] {
        var seen = Set<String>(), result: [PhoneChangedFile] = []
        for turn in turns.reversed() {
            let files = turnFiles(turn, scope: scope)
            for file in files.summary.files where !file.deleted && seen.insert(file.id).inserted {
                result.append(file)
            }
            for file in files.produced where seen.insert(file.id).inserted {
                result.append(PhoneChangedFile(id: file.id, path: file.path, root: file.root, add: nil, del: nil, deleted: false))
            }
        }
        return result
    }
    /** Compact file size string matching web's `outputSize`. */
    public static func formatByteSize(_ bytes: UInt64) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1_048_576 { return "\((bytes + 1023) / 1024) KB" }
        if bytes < 1_073_741_824 { return String(format: "%.1f MB", Double(bytes) / 1_048_576.0) }
        return String(format: "%.1f GB", Double(bytes) / 1_073_741_824.0)
    }
    /** Over a message of the person: what became of one added to a running turn, and of a turn's own that was never taken. */
    public static func steerNote(_ message: NativeJSON) -> PhoneSteerNote? {
        let delivery = message["steerDelivery"].string
        guard message["steered"].bool else {
            return delivery == "not-delivered" ? PhoneSteerNote(words: "未送达", tone: .red) : nil
        }
        return switch delivery {
        case "pending": PhoneSteerNote(words: "已追加，等待 Agent 读取", waitsForCommand: message["steerWaitsFor"].string == "command")
        case "consumed": PhoneSteerNote(words: "Agent 已读取追加内容")
        case "not-delivered": PhoneSteerNote(words: "追加未送达，需要时请重新发送", tone: .red)
        case "unknown": PhoneSteerNote(words: "追加结果未确认，请先核对会话", tone: .amber)
        default: PhoneSteerNote(words: "已追加到本轮")
        }
    }
    /** Under the person's latest bubble, until the agent starts answering. */
    public static func delivery(_ detail: NativeJSON, turn: PhoneTurn) -> String? {
        let activity = detail["summary"]["live"]["activity"].string
        guard let activity, (detail["liveText"].string ?? "").isEmpty, turnText(turn).isEmpty else { return nil }
        return activity == "starting" ? "Mac 已收到" : "Agent 已开始"
    }
    private static func minutes(_ seconds: TimeInterval) -> String { "\(max(1, Int(seconds / 60))) 分钟" }
    /** The line under a running turn: what is really happening, never only that time passes. */
    public static func runStatus(_ detail: NativeJSON, stopping: Bool, engine: String, hostNow: Date, waitingForReply: Bool) -> PhoneRunStatus {
        let live = detail["summary"]["live"], activity = detail["activity"]["phase"].string
        if stopping || activity == "cancelling" || live["activity"].string == "cancelling" {
            return PhoneRunStatus(tone: .plain, text: "正在停止…", clock: nil)
        }
        if detail["questions"].array.contains(where: { !$0["nonBlocking"].bool }) { return PhoneRunStatus(tone: .quiet, text: "等你回答", clock: nil) }
        if !detail["approvals"].array.isEmpty || detail["summary"]["status"].string == "waiting-approval" || activity == "approval" {
            return PhoneRunStatus(tone: .quiet, text: "需要你允许", clock: nil)
        }
        if PhoneSessions.stuckOnRequest(live) { return PhoneRunStatus(tone: .amber, text: engine + " 发来不支持的请求", clock: nil) }
        if live["silent"].bool {
            let quiet = hostNow.timeIntervalSince(PhoneTime.parse(live["lastEventAt"]) ?? hostNow)
            let commandLike = ["command", "tool"].contains(live["activity"].string ?? "")
            let text = commandLike ? "\(minutes(quiet))没有新输出" : "等模型回应 · \(minutes(quiet))没有新内容"
            return PhoneRunStatus(tone: .passive, text: text, clock: nil)
        }
        if activity == "starting" {
            let slow = PhoneTime.parse(detail["activity"]["since"]).map { hostNow.timeIntervalSince($0) >= 10 } ?? false
            return PhoneRunStatus(tone: .plain, text: slow ? engine + " 启动较慢，仍在等待进程就绪…" : "正在启动 " + engine + "…", clock: nil)
        }
        if live == .null, let last = PhoneTime.parse(detail["lastOutputAt"]), hostNow.timeIntervalSince(last) > 120 {
            return PhoneRunStatus(tone: .passive, text: minutes(hostNow.timeIntervalSince(last)) + "没有新输出", clock: nil)
        }
        // A visible reply or tool already owns its progress indicator.
        let awaiting = live["awaitingSubagents"].integer ?? 0
        guard waitingForReply || awaiting > 0 else { return PhoneRunStatus(tone: .quiet, text: "", clock: nil) }
        let elapsed = PhoneSessions.runElapsed(started: detail["runStartedAt"], waited: detail["runWaitMs"], waiting: detail["runWaitingSince"], hostNow: hostNow)
        let phase = activity ?? live["activity"].string
        let text = awaiting > 0 ? "等待 \(awaiting) 个子 Agent 返回结果…" : (phase == "model" ? "思考中" : "运行中")
        return PhoneRunStatus(tone: .plain, text: text, clock: elapsed.map { PhoneTime.runClock(seconds: $0) })
    }
    public static func runEnd(_ summary: NativeJSON, engine: String) -> PhoneRunEnd? {
        let end = summary["runEnd"]
        let unknown = end["unknownResults"].array.compactMap { $0["name"].string }
        let count = end["unknownResultCount"].integer ?? UInt64(end["unknownResults"].array.count)
        let checked = PhoneSessions.unknownResultsChecked(summary)
        let result = count > 0 ? "这 \(count) 条命令结果未知" : PhoneSessions.unknownWords(summary)
        let resultLine = result.map { $0 + (checked ? " · 已核对" : "，请核对") }
        let uncertain = resultLine.map { " · " + $0 } ?? ""
        switch end["reason"].string {
        case "process-exited": return PhoneRunEnd(way: .resend, failed: true, text: engine + " 已退出 · 这一轮没有完成" + uncertain, unknown: unknown)
        case "login-required": return PhoneRunEnd(way: .signIn, failed: true, text: engine + " 还没登录 · 在 Mac 的终端里登录后重试" + uncertain, unknown: unknown)
        // What was still running when it was forced has to be checked before anything is sent again.
        case "forced-stop": return PhoneRunEnd(way: count > 0 && checked ? .resend : .newSession, failed: false, text: "已强制停止" + uncertain, unknown: unknown)
        case "host-stopped": return PhoneRunEnd(way: .resend, failed: false, text: "Latch 重启时中断" + uncertain, unknown: unknown)
        case "turn-ended": return resultLine.map { _ in PhoneRunEnd(way: .newSession, failed: false, text: engine + " 结束了这一轮" + uncertain, unknown: unknown) }
        default:
            let failed = summary["status"].string == "failed" || (summary["status"].string == "idle" && summary["runOutcome"].string == "failed")
            return resultLine.map { PhoneRunEnd(way: nil, failed: failed, text: failed ? "上次运行失败 · " + $0 : $0, unknown: unknown) }
        }
    }
    private static let riskWords = ["code-root": "Latch 自己的代码", "protected-path": "受保护的文件", "outside-workspace": "在项目文件夹之外",
        "unresolved-path": "不是项目里的相对路径", "unlisted-tool": "Latch 不认识的工具", "unparsable-arguments": "参数无法解析",
        "sensitive-field": "密码等敏感输入框", "mcp-tool": "远程 MCP 服务器的工具"]
    private static let optionWords = ["reject_once": "拒绝", "allow_once": "允许一次", "reject_always": "始终拒绝", "allow_always": "本会话始终允许"]
    /** The web's words on an option: an agent's ask shows the product's words for its kind; every other request comes in the Host's. */
    private static func optionLabel(_ option: NativeJSON, advisory: Bool) -> String {
        let kind = option["kind"].string ?? ""
        if kind == "allow_once" { return "允许" }
        if kind == "allow_always" { return "这个会话都允许这类操作" }
        if advisory, let words = optionWords[kind] { return words }
        return option["label"].string ?? optionWords[kind] ?? "拒绝"
    }
    /**
     * Whether any text of the request holds a character that draws as nothing or as something else. Stricter than the
     * web's escape: any control, format, private-use or unassigned scalar counts, emoji joiners too.
     */
    public static func hidesText(_ approval: NativeJSON) -> Bool {
        let tool = approval["tool"]
        let command = approvalCommand(approval)
        let fileOutput = isApprovalFileEdit(approval) ? tool["output"].string : nil
        // Everything the drawer can show: the heading, each place, the arguments and every diff.
        let texts = [toolHeading(tool, toolName: approval["toolName"].string), approval["toolName"].string, approval["reason"].string, approval["subagent"].string,
            tool["input"].string ?? approval["arguments"].string, tool["title"].string, tool["toolTitle"].string, command?.text, command?.directory, command?.details, fileOutput] + tool["locations"].array.map(\.string)
            + tool["diffs"].array.flatMap { [$0["path"].string, $0["newText"].string, $0["oldText"].string] }
        return texts.contains { text in (text ?? "").unicodeScalars.contains(where: hidden) }
    }
    private static func hidden(_ scalar: Unicode.Scalar) -> Bool {
        if scalar == "\n" || scalar == "\t" || scalar == "\r" { return false }
        switch scalar.properties.generalCategory {
        case .control, .format, .privateUse, .surrogate, .unassigned, .lineSeparator, .paragraphSeparator: return true
        default: return false
        }
    }
    /** The text with each hidden character drawn as `\u{XXXX}`, as the web marks them. */
    public static func visible(_ text: String) -> String { visible(text, preservingLayout: true) }
    public static func visible(_ text: String, preservingLayout: Bool) -> String {
        // Fast UTF-8 ASCII path: printable ASCII (+ optional \n/\t/\r) needs zero Unicode scalar decoding.
        var allSafeASCII = true
        for byte in text.utf8 {
            if byte >= 0x20 && byte < 0x7F { continue }
            if preservingLayout && (byte == 0x0A || byte == 0x09 || byte == 0x0D) { continue }
            allSafeASCII = false
            break
        }
        if allSafeASCII { return text }
        let needsEscape = text.unicodeScalars.contains { scalar in
            hidden(scalar) || (!preservingLayout && (scalar == "\n" || scalar == "\t" || scalar == "\r"))
        }
        guard needsEscape else { return text }
        var result = ""
        result.reserveCapacity(text.utf8.count)
        for scalar in text.unicodeScalars {
            let layoutControl = !preservingLayout && (scalar == "\n" || scalar == "\t" || scalar == "\r")
            if hidden(scalar) || layoutControl { result += "\\u{" + String(scalar.value, radix: 16, uppercase: true) + "}" } else { result.unicodeScalars.append(scalar) }
        }
        return result
    }
    /** A diff with its path and text marked the same way. */
    public static func visibleDiff(_ diff: NativeJSON) -> NativeJSON {
        var object = diff.object
        for key in ["path", "newText", "oldText"] { if let text = object[key]?.string { object[key] = .string(visible(text)) } }
        return .object(object)
    }
    public static let hiddenNote = "含有不可见字符，已标出"
    /**
     * What this phone may do with an approval, by its own scopes, as the web decides it: an agent's question needs `run`,
     * an ordinary step of the built-in engine `approve:standard`, a high-risk one `approve:elevated`. An ordinary step
     * offers every choice the Host gave; an agent's ask and a high-risk step only reject or allow once. The primary allow
     * is the once-choice, else the first allow; the rest go under 更多. A request it cannot allow says so plainly.
     */
    public static func approvalGate(_ approval: NativeJSON, canApproveStandard: Bool, canApproveElevated: Bool, canRun: Bool) -> PhoneApprovalGate {
        // A subagent's request says whose it is: its call is no row of the session's own.
        let asker = approval["subagent"].string.map { "子 Agent \($0) · " } ?? ""
        let heading = asker + toolHeading(approval["tool"], toolName: approval["toolName"].string)
        let options = approval["options"].array.filter { $0["id"].string != nil && $0["kind"].string != nil }
        let advisory = approval["advisory"].bool
        let ordinary = approval["risk"].string == "R1" && !advisory
        let clause: String? = !ordinary && !advisory ? riskWords[approval["riskReason"].string ?? ""] ?? "高风险" : nil
        let allowed = advisory ? canRun : ordinary ? canApproveStandard : canApproveElevated
        let allows: (NativeJSON) -> Bool = { $0["kind"].string?.hasPrefix("allow") == true }
        let rejects = options.filter { !allows($0) }
        let offered = !allowed ? rejects : ordinary ? options : rejects + options.filter { $0["kind"].string == "allow_once" }
        let reject = rejects.first { $0["kind"].string == "reject_once" } ?? rejects.first
        let allow = offered.first { $0["kind"].string == "allow_once" } ?? offered.first(where: allows)
        let hidden = hidesText(approval)
        let more = hidden ? [] : offered.compactMap { option -> PhoneApprovalChoice? in
            guard option != reject, option != allow, let id = option["id"].string else { return nil }
            return PhoneApprovalChoice(id: id, label: optionLabel(option, advisory: advisory), allows: allows(option))
        }
        guard allowed else {
            return PhoneApprovalGate(heading: heading, riskClause: clause, allowOption: nil, canAllow: false, refusal: "这台手机没有允许的权限", more: more, hidden: hidden)
        }
        guard options.isEmpty || allow != nil else {
            return PhoneApprovalGate(heading: heading, riskClause: clause, allowOption: nil, canAllow: false, refusal: "这一步不能只允许一次", more: more, hidden: hidden)
        }
        return PhoneApprovalGate(heading: heading, riskClause: clause, allowOption: allow?["id"].string, canAllow: true, refusal: nil,
            allowLabel: allow.map { optionLabel($0, advisory: advisory) } ?? "允许", more: more, hidden: hidden)
    }
    /** The Host applies JavaScript trim(), then counts the UTF-16 units of the submitted prompt. */
    public static func promptLengthIssue(_ wire: String) -> String? {
        guard wire.utf16.count > 16_000, phonePromptTrim(wire).utf16.count > 16_000 else { return nil }
        return "消息过长（最多 16,000 个字符），请缩短正文或引用。"
    }

    /** What the Host would refuse in a rejection's note, said before sending. The Host also refuses invisible characters, and its word stands. */
    public static let rejectionNoteLimit = 500
    public static func rejectionNoteTooLong(_ text: String) -> Bool {
        text.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count > rejectionNoteLimit
    }
    public static let offlineGate = "Mac 不在线"
    /** Whether this phone may type into the session, and the plain line in place of the field when it may not. */
    public static func inputGate(summary: NativeJSON, permission: NativeJSON, canRun: Bool, connected: Bool) -> String? {
        // Latch no longer runs an assistant's private context, so nothing can continue its session.
        if summary["personal"] != .null { return "这个会话来自已移除的 Agent，只能查看" }
        if !connected { return offlineGate }
        return permissionGate(summary: summary, permission: permission, canRun: canRun)
    }
    /** An already-open, ordinary Code conversation can still edit local text until its content window closes. */
    public static func keepsOfflineEditor(summary: NativeJSON, permission: NativeJSON, device: NativeJSON, bodyOpen: Bool) -> Bool {
        guard bodyOpen, summary["id"].string != nil, summary["personal"] == .null, summary["agent"] == .null,
              !summary["agentPrivate"].bool, !summary["generalChat"].bool, summary["automationId"] == .null, summary["imported"] == .null,
              device["status"].string == "active", device["scopes"].array.contains(.string("view")) else { return false }
        return permissionGate(summary: summary, permission: permission, canRun: device["scopes"].array.contains(.string("run"))) == nil
    }
    private static func permissionGate(summary: NativeJSON, permission: NativeJSON, canRun: Bool) -> String? {
        if summary["permissionDrift"].bool || permission["drift"] != .null { return "这个会话的权限变了，已停止接受输入" }
        if !canRun { return "这台手机不能发送消息" }
        return nil
    }
    /** Latch's word for each tier of a Harness's modes, which titles a row only where the Harness has no name of its own. */
    public static let tierTitles = ["plan": "只看不改", "ask": "先问你", "rule": "按规则放行", "model": "由模型判断", "never": "不再询问"]
    /** A mode the Harness reports that Latch's profile of it does not know: counted as the widest. */
    public static let unclassifiedWord = "未归类"
    /** What Latch hands the program for a mode it implements itself (`ModeTier.sets`), as the web says it. */
    public static func modeSets(_ sets: String) -> String { "Latch 设置 " + sets }
    /**
     * A mode's title, as the web's `modeTitle`: the Harness's own name for it, the one it reported (a name that only
     * repeats the ID says nothing) or else the one its profile writes. A mode Latch implements itself (`sets`) has no
     * native name, so it keeps the tier's title.
     */
    public static func modeTitle(_ value: String, reported: String?, tier: NativeJSON) -> String {
        let title = tier["name"].string, word = tier["tier"].string.flatMap { tierTitles[$0] }
        if tier["sets"].string != nil { return title ?? word ?? value }
        if let reported, reported != value { return reported }
        return title ?? word ?? reported ?? value
    }
    /**
     * Harness, a 权限 away from the default, branch, and usage from half the context up. `neverAsks`: that 权限 part is
     * one that may not ask, so the header draws it in amber; it is always the last part appended before the branch.
     */
    public static func subtitle(_ detail: NativeJSON, engine: String) -> (parts: [String], neverAsks: Bool, amber: String?) {
        let summary = detail["summary"], permission = detail["permission"]
        var parts = [engine], neverAsks = false, amber: String?
        let level = permission["level"].string ?? summary["level"].string
        if level == "L3" {
            let mode = detail["config"].array.first { $0["category"].string == "mode" }
            if let mode, let current = mode["currentValue"].string {
                let tier = permission["modeTiers"][current]["tier"].string
                let standing = permission["defaultMode"].string ?? permission["expectedMode"].string
                let known = permission["knownModes"].array.compactMap { $0.string }
                let stray = permission["knownModes"] != .null && !known.contains(current)
                let title = modeTitle(current, reported: mode["options"].array.first { $0["value"].string == current }?["name"].string,
                    tier: permission["modeTiers"][current])
                if tier == "never" || stray {
                    neverAsks = true
                    amber = stray ? title + " · " + unclassifiedWord : title
                    parts.append(amber!)
                }
                else if current != standing { parts.append(title) }
            } else if permission["approvals"].string == "none" { parts.append("由 " + engine + " 决定") }
            else if permission != .null, permission["readback"].string != "mode" { parts.append("权限无法确认") }
        }
        if let multiBranch = PhoneWorktreeSlots.multiRepoBranchBadge(summary) { parts.append(multiBranch) }
        else if let branch = summary["branch"].string { parts.append(branch) }
        if let used = detail["usageReport"]["contextUsed"].integer, let size = detail["usageReport"]["contextSize"].integer, size > 0 {
            let percent = Int((Double(used) / Double(size) * 100).rounded())
            if percent >= 50 { parts.append("\(percent)%") }
        }
        return (parts, neverAsks, amber)
    }
    /** The line drawn above a turn whose prompt began a new context. */
    public static func divider(_ turn: PhoneTurn) -> String? { turn.user?["freshContext"].bool == true ? "清空了上下文" : nil }
    /** The line that stands for the message of a turn the Harness began by itself; nil when a person's message opened it. */
    public static func ownTurn(_ turn: PhoneTurn) -> (words: String, timer: Bool)? {
        guard let own = turn.user?["ownTurn"], own != .null else { return nil }
        switch own["cause"].string {
        case "timer": return ("定时继续", true)
        case "background": return ("后台任务结束后继续", false)
        case "goal": return ("继续目标", false)
        default: return ("自行继续", false)
        }
    }
    /** How outside content reached this turn, as its stored message says. */
    public static func origin(_ turn: PhoneTurn) -> String? {
        switch turn.user?["origin"].string {
        case "mcp-prompt": "来自 MCP 提示"
        case "conversation-reference": "读取了引用的会话"
        default: nil
        }
    }
    /** Why the next message starts a new context whether or not it asks: the Host already let go of the old one. */
    public static func clearedNote(_ detail: NativeJSON, engine: String) -> (title: String, line: String)? {
        detail["contextCleared"].bool ? ("下一条消息开始新的上下文", "上下文已经清空，" + engine + " 看不到之前的消息，记录仍留在这里。") : nil
    }
    /** The model a turn's first step used, as the author line names it. */
    public static func turnModel(_ turn: PhoneTurn) -> String? { modelStep(turn)?["model"].string }
    private static func modelStep(_ turn: PhoneTurn) -> NativeJSON? {
        turn.replies.first { $0["role"].string == "assistant" && !($0["model"].string ?? "").isEmpty }
    }
    public static let thinkingWords = ["none": "不思考", "minimal": "最少", "low": "低", "medium": "中", "high": "高", "xhigh": "超高", "max": "最高"]
    /**
     * Where the model or thinking level changed from the turn before, by turn ID: what changed, as `from → to`. Only a
     * value the Host recorded on both sides counts; a turn with no answer carries the last one recorded across it.
     */
    public static func switches(_ turns: [PhoneTurn]) -> [String: String] {
        var result: [String: String] = [:]
        _ = recordSwitches(turns[...], into: &result)
        return result
    }

    fileprivate typealias ModelContext = (model: String?, thinking: String?)

    /** The next tail update starts just before this final turn, which may still change or disappear. */
    fileprivate static func recordSwitches(_ turns: ArraySlice<PhoneTurn>, from prior: ModelContext = (nil, nil),
                                           into result: inout [String: String]) -> ModelContext {
        var (model, thinking) = prior
        var beforeLast = prior
        for index in turns.indices {
            if index == turns.endIndex - 1 { beforeLast = (model, thinking) }
            let turn = turns[index]
            guard let step = modelStep(turn), let next = step["model"].string else { continue }
            let nextThinking = step["thinking"].string.map { thinkingWords[$0] ?? $0 }
            let fromThinking = thinking.flatMap { level in nextThinking.flatMap { $0 == level ? nil : level } }
            let fromModel = model.flatMap { $0 == next ? nil : $0 }
            if let fromModel, let fromThinking, let nextThinking { result[turn.id] = "\(fromModel) · \(fromThinking) → \(next) · \(nextThinking)" }
            else if let fromModel { result[turn.id] = "模型 \(fromModel) → \(next)" }
            else if let fromThinking, let nextThinking { result[turn.id] = "思考 \(fromThinking) → \(nextThinking)" }
            let modelChanged = fromModel != nil
            model = next
            // A model without levels says nothing about the next one's.
            thinking = nextThinking ?? (modelChanged ? nil : thinking)
        }
        return beforeLast
    }

    // MARK: - Plan Mode, Thinking Sections, Shell Command & ANSI

    /** One checklist step from `TaskDetail.plan`. */
    public static func plan(_ detail: NativeJSON) -> [PhonePlanEntry] {
        detail["plan"].array.enumerated().compactMap { index, entry in
            guard let content = entry["content"].string, !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let status = PhonePlanEntry.Status(rawValue: entry["status"].string ?? "") ?? .pending
            return PhonePlanEntry(id: "\(index):\(content.prefix(64))", content: content, status: status,
                priority: entry["priority"].string, note: entry["note"].string)
        }
    }

    /** Fallback to `TaskDetail.plan` applies only when no loaded turn carries its own `turn.plan` (e.g. a windowed tail without its prompt or a legacy record). */
    public static func needsSessionPlan(_ turns: [PhoneTurn]) -> Bool {
        !turns.contains { !$0.plan.isEmpty }
    }

    /** O(1) fast path for identical CoW checklist buffers so live streaming skips element-by-element scans. */
    public static func samePlan(_ a: [PhonePlanEntry], _ b: [PhonePlanEntry]) -> Bool {
        guard a.count == b.count else { return false }
        if a.isEmpty { return true }
        let sharedBuffer = a.withUnsafeBufferPointer { first in
            b.withUnsafeBufferPointer { first.baseAddress == $0.baseAddress }
        }
        return sharedBuffer || a == b
    }

    public static func planProgress(_ plan: [PhonePlanEntry]) -> (done: Int, total: Int, current: PhonePlanEntry?) {
        let done = plan.count { $0.status == .completed }
        let current = plan.first { $0.status == .inProgress }
        return (done, plan.count, current)
    }

    /** Plan markdown carried on an `ExitPlanMode` / plan approval request. */
    public static func approvalPlan(_ approval: NativeJSON) -> String? {
        let text = approval["plan"].string ?? approval["tool"]["plan"].string
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    /**
     * Splits model reasoning into titled sections (e.g. Codex's `**Checking relay latency**` headers), matching web's
     * `reasoningSections`.
     */
    public static func reasoningSections(_ text: String, streaming: Bool = false) -> [PhoneReasoningSection] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let lines = trimmed.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var sections: [PhoneReasoningSection] = []
        var currentTitle: String? = nil
        var bodyLines: [String] = []
        func flush() {
            let body = bodyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if currentTitle != nil || !body.isEmpty {
                sections.append(PhoneReasoningSection(id: "\(sections.count)", title: currentTitle, body: body))
            }
            bodyLines = []
        }
        for line in lines {
            let clean = line.trimmingCharacters(in: .whitespaces)
            if clean.hasPrefix("**"), clean.hasSuffix("**"), clean.count > 4 {
                let inner = String(clean.dropFirst(2).dropLast(2)).trimmingCharacters(in: .whitespaces)
                if !inner.isEmpty && !inner.contains("**") && inner.count <= 140 {
                    flush()
                    currentTitle = inner
                    continue
                }
            }
            if streaming, currentTitle == nil, clean.hasPrefix("**"), !clean.dropFirst(2).contains("**"), clean.count > 4, clean.count <= 140 {
                let inner = String(clean.dropFirst(2)).trimmingCharacters(in: .whitespaces)
                if !inner.isEmpty {
                    flush()
                    currentTitle = inner
                    continue
                }
            }
            bodyLines.append(line)
        }
        flush()
        return sections
    }

    /** Unwraps a single outer shell wrapper (`/bin/zsh -lc "..."`, `bash -c '...'`, `sh -c '...'`) for clean display. */
    public static func unwrapShell(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = shellWrapperPrefix.firstMatch(in: trimmed, range: NSRange(location: 0, length: (trimmed as NSString).length)),
              let range = Range(match.range, in: trimmed) else {
            return trimmed
        }
        let rest = String(trimmed[range.upperBound...])
        guard rest.count >= 2, let first = rest.first, (first == "'" || first == "\""), rest.last == first else {
            return trimmed
        }
        let inner = String(rest.dropFirst().dropLast())
        if first == "'" {
            return inner.replacingOccurrences(of: "'\\''", with: "'")
        }
        var out = ""
        var i = inner.startIndex
        while i < inner.endIndex {
            let ch = inner[i]
            if ch == "\\" {
                let next = inner.index(after: i)
                if next < inner.endIndex, ["\"", "\\", "$", "`", "\n"].contains(inner[next]) {
                    out.append(inner[next]); i = inner.index(after: next); continue
                }
            }
            out.append(ch); i = inner.index(after: i)
        }
        return out
    }

    /** Full command metadata for an `execute` tool step, preserving multiline commands, cwd, exit code and duration. */
    public static func commandInfo(_ message: NativeJSON, scope: PhoneFileScope = PhoneFileScope()) -> PhoneCommandInfo? {
        guard toolKind(message) == "execute" else { return nil }
        return ToolPayloadCache.commandInfo(for: message) {
            let tool = message["tool"], reported = reportedCommand(tool)
            let title = tool["title"].string.flatMap { !$0.isEmpty && $0 != message["toolName"].string ? $0 : nil }
            guard let raw = reported.command ?? title else { return nil }
            let unwrapped = unwrapShell(raw)
            let firstLine = unwrapped
                .replacingOccurrences(of: "\r\n", with: "\n")
                .components(separatedBy: "\n")
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first(where: { !$0.isEmpty && !$0.hasPrefix("#") }) ?? unwrapped
            let compactFirst = firstLine.count > 160 ? String(firstLine.prefix(160)) + "…" : firstLine
            let folder = reported.cwd.map { shortenFolder($0, scope: scope) }
            let exitCode: Int? = {
                if case let .number(value) = tool["exitCode"], value.isFinite, value.rounded() == value { return Int(value) }
                return nil
            }()
            let durationMs: UInt64? = {
                if let started = PhoneTime.parse(message["startedAt"]), let done = PhoneTime.parse(message["completedAt"]) {
                    let delta = done.timeIntervalSince(started)
                    if delta >= 0 { return UInt64((delta * 1000).rounded()) }
                }
                return nil
            }()
            return PhoneCommandInfo(rawCommand: raw, command: unwrapped, firstLine: compactFirst, cwd: folder, exitCode: exitCode, durationMs: durationMs)
        }
    }

    /** The command and folder a call's input reports, on any number of lines. */
    private static func reportedCommand(_ tool: NativeJSON) -> (command: String?, cwd: String?) {
        guard let text = tool["input"].string,
              let fields = ToolPayloadCache.decodeObject(text, maxBytes: 65_536) else { return (nil, nil) }
        let command = ["command", "cmd"].lazy.compactMap { fields[$0]?.string }
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let cwd = ["cwd", "workdir", "directory"].lazy.compactMap { fields[$0]?.string }
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !$0.contains("\n") }
        return (command, cwd)
    }

    private static func shortenFolder(_ cwd: String, scope: PhoneFileScope) -> String {
        var cleaned = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.count > 1 && cleaned.hasSuffix("/") { cleaned.removeLast() }
        let parts = cleaned.split(separator: "/")
        if parts.count > 4 { return "…/" + parts.suffix(3).joined(separator: "/") }
        return cleaned
    }
}

public struct PhonePlanEntry: Identifiable, Equatable, Sendable {
    public enum Status: String, Equatable, Sendable {
        case pending, inProgress = "in_progress", completed, skipped, failed
    }
    public let id: String
    public let content: String
    public let status: Status
    public let priority: String?
    public let note: String?
}

public struct PhoneReasoningSection: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String?
    public let body: String
}

public struct PhoneCommandInfo: Equatable, Sendable {
    public let rawCommand: String
    public let command: String
    public let firstLine: String
    public let cwd: String?
    public let exitCode: Int?
    public let durationMs: UInt64?
}

public enum PhoneAnsiColor: Equatable, Sendable { case red, green, yellow, blue, magenta, cyan, grey }

public struct PhoneAnsiSegment: Equatable, Sendable {
    public var text: String
    public var color: PhoneAnsiColor?
    public var bold: Bool
    public var dim: Bool
    public init(text: String, color: PhoneAnsiColor? = nil, bold: Bool = false, dim: Bool = false) {
        self.text = text; self.color = color; self.bold = bold; self.dim = dim
    }
}

/** Terminal escape cleaner and SGR parser matching web's `ansi.ts`. */
public enum PhoneAnsi {
    private static let basic: [PhoneAnsiColor?] = [.grey, .red, .green, .yellow, .blue, .magenta, .cyan, nil]

    public static func hasEscapes(_ text: String) -> Bool {
        text.utf8.contains(0x1B) || text.utf8.contains(0x9B) || text.utf8.contains(0x0D)
    }

    /** Resolves bare `\r` progress-bar overwrites on each line while normalizing `\r\n` to `\n`. */
    private static func lastWrite(_ text: String) -> String {
        guard text.utf8.contains(0x0D) else { return text }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        guard normalized.utf8.contains(0x0D) else { return normalized }
        return normalized.components(separatedBy: "\n").map { line in
            guard line.utf8.contains(0x0D) else { return line }
            let parts = line.components(separatedBy: "\r")
            return parts.last(where: { !$0.isEmpty }) ?? ""
        }.joined(separator: "\n")
    }

    public static func strip(_ text: String) -> String {
        guard hasEscapes(text) else { return text }
        return parse(text).map(\.text).joined()
    }

    public static func parse(_ text: String) -> [PhoneAnsiSegment] {
        let source = lastWrite(text)
        guard source.utf8.contains(0x1B) || source.utf8.contains(0x9B) else {
            return source.isEmpty ? [] : [PhoneAnsiSegment(text: source)]
        }
        var segments: [PhoneAnsiSegment] = []
        var color: PhoneAnsiColor? = nil
        var bold = false
        var dim = false
        func push(_ part: Substring) {
            guard !part.isEmpty else { return }
            let str = String(part)
            if var last = segments.last, last.color == color, last.bold == bold, last.dim == dim {
                last.text += str
                segments[segments.count - 1] = last
            } else {
                segments.append(PhoneAnsiSegment(text: str, color: color, bold: bold, dim: dim))
            }
        }
        var index = source.startIndex
        var runStart = index
        while index < source.endIndex {
            let ch = source[index]
            if ch == "\u{1B}" || ch == "\u{9B}" {
                push(source[runStart..<index])
                let next = source.index(after: index)
                if ch == "\u{1B}", next < source.endIndex {
                    let intro = source[next]
                    if intro == "[" {
                        // CSI sequence: parameters (0x30-0x3F), intermediates (0x20-0x2F), final (0x40-0x7E)
                        var cursor = source.index(after: next)
                        let paramStart = cursor
                        while cursor < source.endIndex, let ascii = source[cursor].asciiValue, ascii >= 0x30 && ascii <= 0x3F {
                            cursor = source.index(after: cursor)
                        }
                        let paramEnd = cursor
                        while cursor < source.endIndex, let ascii = source[cursor].asciiValue, ascii >= 0x20 && ascii <= 0x2F {
                            cursor = source.index(after: cursor)
                        }
                        if cursor < source.endIndex {
                            let finalChar = source[cursor]
                            let hasIntermediates = paramEnd != cursor
                            if finalChar == "m", !hasIntermediates {
                                applySGR(source[paramStart..<paramEnd], color: &color, bold: &bold, dim: &dim)
                            }
                            index = source.index(after: cursor)
                            runStart = index
                            continue
                        }
                    } else if intro == "]" {
                        // OSC sequence terminated by BEL (\u{07}) or ST (ESC \)
                        var cursor = source.index(after: next)
                        while cursor < source.endIndex {
                            if source[cursor] == "\u{07}" { cursor = source.index(after: cursor); break }
                            if source[cursor] == "\u{1B}" {
                                let afterEsc = source.index(after: cursor)
                                if afterEsc < source.endIndex && source[afterEsc] == "\\" {
                                    cursor = source.index(after: afterEsc); break
                                }
                            }
                            cursor = source.index(after: cursor)
                        }
                        index = cursor
                        runStart = index
                        continue
                    } else {
                        // Single-byte ESC sequence (e.g. ESC ( B)
                        index = source.index(after: next)
                        runStart = index
                        continue
                    }
                } else if ch == "\u{9B}" {
                    var cursor = next
                    let paramStart = cursor
                    while cursor < source.endIndex, let ascii = source[cursor].asciiValue, ascii >= 0x30 && ascii <= 0x3F {
                        cursor = source.index(after: cursor)
                    }
                    let paramEnd = cursor
                    if cursor < source.endIndex {
                        if source[cursor] == "m" { applySGR(source[paramStart..<paramEnd], color: &color, bold: &bold, dim: &dim) }
                        index = source.index(after: cursor)
                        runStart = index
                        continue
                    }
                }
                index = next
                runStart = index
                continue
            }
            index = source.index(after: index)
        }
        push(source[runStart..<source.endIndex])
        return segments
    }

    private static func applySGR(_ params: Substring, color: inout PhoneAnsiColor?, bold: inout Bool, dim: inout Bool) {
        let raw = params.isEmpty ? ["0"] : params.split(separator: ";", omittingEmptySubsequences: false).map { $0.isEmpty ? "0" : String($0) }
        let codes = raw.compactMap(Int.init)
        var i = 0
        while i < codes.count {
            let code = codes[i]
            switch code {
            case 0: color = nil; bold = false; dim = false
            case 1: bold = true
            case 2: dim = true
            case 22: bold = false; dim = false
            case 30...37, 90...97: color = basic[code % 10]
            case 39: color = nil
            case 38, 48:
                let mode = i + 1 < codes.count ? codes[i + 1] : 0
                if code == 38, mode == 5, i + 2 < codes.count {
                    let n = codes[i + 2]
                    color = (0..<16).contains(n) ? basic[n % 8] : nil
                } else if code == 38 {
                    color = nil
                }
                i += mode == 5 ? 2 : mode == 2 ? 4 : 0
            default: break
            }
            i += 1
        }
    }
}

public enum PhoneShellRole: Equatable, Sendable { case command, flag, string, path, variable, `operator`, comment, plain }

public struct PhoneShellToken: Equatable, Sendable {
    public var text: String
    public let role: PhoneShellRole
    public init(text: String, role: PhoneShellRole) { self.text = text; self.role = role }
}

/** Shell command tokenizer matching web's `shellTokens.ts`. Joining every token's `text` equals the input exactly. */
public enum PhoneShellTokens {
    public static func tokenize(_ line: String) -> [PhoneShellToken] {
        var tokens: [PhoneShellToken] = []
        func push(_ text: String, _ role: PhoneShellRole) {
            if role == .plain, let last = tokens.last, last.role == .plain {
                tokens[tokens.count - 1].text += text
            } else {
                tokens.append(PhoneShellToken(text: text, role: role))
            }
        }
        let chars = Array(line)
        let count = chars.count
        var index = 0
        var expectsCommand = true
        var afterRedirect = false
        while index < count {
            let ch = chars[index]
            if ch.isWhitespace {
                let start = index
                var sawNewline = false
                while index < count, chars[index].isWhitespace {
                    if chars[index] == "\n" { sawNewline = true }
                    index += 1
                }
                push(String(chars[start..<index]), .plain)
                if sawNewline { expectsCommand = true }
                continue
            }
            if ch == "#", index == 0 || chars[index - 1].isWhitespace {
                let start = index
                while index < count, chars[index] != "\n" { index += 1 }
                push(String(chars[start..<index]), .comment)
                continue
            }
            if let (opLen, isRedirect) = matchOperator(chars, at: index), !(opLen == 1 && chars[index] == "(" && !expectsCommand) {
                push(String(chars[index..<(index + opLen)]), .operator)
                index += opLen
                afterRedirect = isRedirect
                expectsCommand = !isRedirect
                continue
            }
            let start = index
            while index < count {
                let c = chars[index]
                if c.isWhitespace { break }
                if index > start, let (opLen, _) = matchOperator(chars, at: index), opLen > 0, !c.isNumber { break }
                if c == "\\" { index = min(count, index + 2); continue }
                if c == "'" || c == "\"" {
                    let quote = c; index += 1
                    while index < count {
                        if quote == "\"", chars[index] == "\\" { index = min(count, index + 2); continue }
                        if chars[index] == quote { index += 1; break }
                        index += 1
                    }
                    continue
                }
                index += 1
            }
            let end = max(index, start + 1)
            index = end
            let word = String(chars[start..<end])
            if expectsCommand, isAssignment(word) {
                push(word, .variable)
            } else {
                let role: PhoneShellRole
                if afterRedirect, !(word.hasPrefix("'") || word.hasPrefix("\"") || word.hasPrefix("$")) {
                    role = .path
                } else if word.hasPrefix("'") || word.hasPrefix("\"") {
                    role = .string
                } else if word.hasPrefix("$") {
                    role = .variable
                } else if expectsCommand {
                    role = .command
                } else if word.hasPrefix("-"), word.count >= 2, (word.dropFirst().first?.isLetter == true || word.dropFirst().first?.isNumber == true || word.hasPrefix("--")) {
                    role = .flag
                } else if isPathLike(word) {
                    role = .path
                } else {
                    role = .plain
                }
                push(word, role)
                expectsCommand = false
            }
            afterRedirect = false
        }
        return tokens
    }

    private static func matchOperator(_ chars: [Character], at i: Int) -> (Int, Bool)? {
        let c = chars[i]
        let next: Character? = i + 1 < chars.count ? chars[i + 1] : nil
        switch (c, next) {
        case ("|", "|"), ("&", "&"), (";", ";"), ("|", "&"), ("$", "("): return (2, false)
        case (">", ">"), ("<", "<"), ("&", ">"): return (2, true)
        case (let d, ">") where d.isNumber:
            if i + 2 < chars.count, chars[i + 2] == ">" { return (3, true) }
            return (2, true)
        case (">", _), ("<", _): return (1, true)
        case ("|", _), (";", _), ("&", _), ("(", _), (")", _), ("`", _): return (1, false)
        default: return nil
        }
    }

    private static func isAssignment(_ word: String) -> Bool {
        guard let eq = word.firstIndex(of: "="), eq > word.startIndex else { return false }
        let name = word[..<eq]
        guard let first = name.first, first.isLetter || first == "_" else { return false }
        return name.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
    }

    private static func isPathLike(_ word: String) -> Bool {
        if word == "." || word == ".." || word == "~" || word.contains("/") { return true }
        if let dot = word.lastIndex(of: "."), dot > word.startIndex, dot < word.index(before: word.endIndex) {
            let ext = word[word.index(after: dot)...].split(separator: ":").first ?? ""
            return (1...8).contains(ext.count) && ext.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }
        }
        return false
    }
}

public extension PhoneConversation {
    /**
     * Splits long plain text into bounded UTF-16 chunks at newline/word boundaries so no single non-scrolling
     * TextKit 2 UITextView ever approaches GPU backing-store limits or misses the measurement cache.
     */
    static func plainTextChunks(_ text: String, maxUnits: Int = 1_200) -> [String] {
        let maxLines = 64
        guard maxUnits > 0, text.utf16.count > maxUnits || text.count(where: \.isNewline) >= maxLines else { return [text] }
        var chunks: [String] = []
        var start = text.startIndex
        while start < text.endIndex {
            var end = start
            var units = 0, lines = 1
            var lineBreak: (cut: String.Index, resume: String.Index)?
            var wordBreak: String.Index?
            while end < text.endIndex {
                let next = text.index(after: end)
                let ch = text[end]
                let step = text[end..<next].utf16.count
                if ch.isNewline {
                    lines += 1
                    // Stacked text views supply one line break between chunks. Preserve every other blank line.
                    if end > start { lineBreak = (end, next) }
                }
                if end > start && (units + step > maxUnits || lines > maxLines) { break }
                if ch.isWhitespace { wordBreak = next }
                units += step
                end = next
            }
            if end == text.endIndex {
                chunks.append(String(text[start...]))
                break
            }
            let cut = lineBreak?.cut ?? wordBreak ?? end
            chunks.append(String(text[start..<cut]))
            start = lineBreak?.resume ?? cut
            if start == text.endIndex { chunks.append("") }
        }
        return chunks
    }

    /**
     * Returns a bounded preview when a user message is exceptionally long (e.g. pasted transcripts or logs) so the
     * bubble stays compact in `LazyVStack` until expanded on demand.
     */
    static func longUserPreview(
        _ text: String,
        thresholdUnits: Int = 2_400,
        thresholdLines: Int = 40,
        previewUnits: Int = 260,
        previewLines: Int = 6
    ) -> (preview: String, totalChars: Int)? {
        guard text.utf16.count > thresholdUnits || text.count(where: \.isNewline) >= thresholdLines else { return nil }
        // Collapse references before cutting, so the preview cannot expose part of a wire marker.
        let display = PhoneInputReferences(text).display.drop(while: \.isWhitespace)
        var end = display.startIndex
        var units = 0
        var seenLines = 0
        var lastWordBreak: String.Index?
        while end < display.endIndex {
            let next = display.index(after: end)
            let ch = display[end]
            let step = display[end..<next].utf16.count
            if units + step > previewUnits && end > display.startIndex { break }
            if ch.isNewline {
                seenLines += 1
                lastWordBreak = nil
                if seenLines >= previewLines { break }
            } else if ch.isWhitespace {
                lastWordBreak = end
            }
            units += step
            end = next
        }
        let cut = lastWordBreak.flatMap { display[..<$0].utf16.count >= units / 2 ? $0 : nil } ?? end
        let prefix = display[..<cut].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prefix.isEmpty else { return nil }
        return (visible(prefix) + "…", text.count)
    }
}
