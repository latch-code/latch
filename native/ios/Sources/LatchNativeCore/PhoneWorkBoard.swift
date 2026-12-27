import Foundation

/**
 * Full Kanban board model matching `apps/web/src/board/model.ts` and `proposals.ts`:
 * every card the Host reports (Agent proposals in 未开始, WorkItems with their member sessions,
 * and standalone Code/scheduled sessions where `board.card == true` and not held by any WorkItem),
 * bucketed into the 5 Host groups and ordered by priority, attention reason, and latest update time.
 */

public struct PhoneWorkProposalEntry: Equatable, Hashable, Sendable, Identifiable {
    public var id: Int { index }
    public let index: Int
    public let state: String
    public let title: String
    public let prompt: String?
    public let hasPrompt: Bool
    public let projectId: String?
    public let harnessId: String?
    public let tags: [String]
    public let name: String?

    init?(_ value: NativeJSON, includePrompt: Bool) {
        guard let idx = value["index"].integer, idx < 8,
              let state = value["state"].string, ["pending", "accepted", "dismissed"].contains(state) else { return nil }
        let title = PhoneWorkItems.text(value["title"], max: 120) ?? ""
        if state == "pending" && title.isEmpty { return nil }
        let prompt = includePrompt ? PhoneWorkItems.text(value["prompt"], max: 16_000) : nil
        index = Int(idx)
        self.state = state
        self.title = title
        self.prompt = prompt
        hasPrompt = value["hasPrompt"] == .bool(true) || (prompt?.isEmpty == false)
        projectId = PhoneWorkItems.text(value["projectId"], max: 256)
        harnessId = PhoneWorkItems.text(value["harnessId"], max: 128)
        var seen = Set<String>()
        tags = value["tags"].array.prefix(8).compactMap {
            guard let tag = PhoneWorkItemSummary.line($0, limit: 24), seen.insert(tag).inserted else { return nil }
            return tag
        }
        name = PhoneWorkItemSummary.line(value["name"], limit: 64)
    }
}

public enum PhoneWorkCardTarget: Equatable, Hashable, Sendable {
    case session(String)
    case item(String)

    public var key: String {
        switch self {
        case let .session(id): "session:" + id
        case let .item(id): "item:" + id
        }
    }

    init?(_ value: NativeJSON) {
        guard value.object.count == 1 else { return nil }
        if let id = value["sessionId"].string.flatMap(PhoneWorkItems.session) { self = .session(id) }
        else if let id = value["itemId"].string, PhoneWorkItems.validItem(id) { self = .item(id) }
        else { return nil }
    }
}

public struct PhoneWorkCardChangeProposal: Equatable, Sendable {
    public let target: PhoneWorkCardTarget
    public let state: String
    public let title: String?
    public let tags: [String]?
    public let note: String?

    init?(_ value: NativeJSON) {
        guard let target = PhoneWorkCardTarget(value["target"]),
              let state = value["state"].string, ["pending", "accepted", "dismissed"].contains(state) else { return nil }
        self.target = target
        self.state = state
        title = PhoneWorkItemSummary.line(value["title"], limit: 120)
        if case let .array(rawTags) = value["tags"] {
            var seen = Set<String>()
            tags = rawTags.prefix(8).compactMap {
                guard let tag = PhoneWorkItemSummary.line($0, limit: 24), seen.insert(tag).inserted else { return nil }
                return tag
            }
        } else {
            tags = nil
        }
        note = PhoneWorkItemSummary.line(value["note"], limit: 140)
    }
}

public struct PhoneWorkProposalSummary: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable { case todo, change }

    public let id: String
    public let kind: Kind
    public let fromSessionId: String?
    public let fromAgentId: String?
    public let fromMessageId: String?
    public let external: Bool
    public let isPrivate: Bool
    public let goal: String?
    public private(set) var entries: [PhoneWorkProposalEntry]
    public let change: PhoneWorkCardChangeProposal?
    public let revision: UInt64
    public let updatedAt: Date

    public var pendingEntries: [PhoneWorkProposalEntry] {
        entries.filter { $0.state == "pending" }
    }

    /** Keep Host indexes unchanged. They identify the original slots even when other projects are hidden. */
    public func scoped(to project: String) -> Self? {
        guard kind == .todo, PhoneProject.valid(project),
              Set(entries.map(\.index)).count == entries.count else { return nil }
        var scoped = self
        scoped.entries = pendingEntries.filter { $0.projectId == project }
        return scoped.entries.isEmpty ? nil : scoped
    }

    public var displayTitle: String {
        if let goal, !goal.isEmpty { return goal }
        if let first = pendingEntries.first { return first.title }
        return change?.title ?? "提议"
    }

    public var tags: [String] {
        var seen = Set<String>()
        var out: [String] = []
        for tag in pendingEntries.flatMap(\.tags) + (change?.tags ?? []) {
            if seen.insert(tag).inserted { out.append(tag) }
        }
        return out
    }

    public init?(_ value: NativeJSON, includePrompts: Bool = false) {
        guard let id = value["id"].string, PhoneWorkItems.validProposal(id),
              let kind = value["kind"].string.flatMap(Kind.init),
              let revision = value["revision"].integer,
              let updatedAt = PhoneTime.parse(value["updatedAt"]),
              value.object["private"] == nil || value["private"] == .bool(true) else { return nil }
        let fromSession = value["from"]["sessionId"].string.flatMap(PhoneWorkItems.session)
        let fromAgent = value["from"]["customAgentId"].string.flatMap { PhoneAgents.validId($0) ? $0 : nil }
        let fromMessage = PhoneWorkItems.message(value["from"]["messageId"])
        self.id = id
        self.kind = kind
        fromSessionId = fromSession
        fromAgentId = fromAgent
        fromMessageId = fromMessage
        external = value["external"] == .bool(true)
        isPrivate = value["private"] == .bool(true)
        goal = PhoneWorkItemSummary.line(value["goal"], limit: 120)
        self.revision = revision
        self.updatedAt = updatedAt
        switch kind {
        case .todo:
            guard case let .array(raw) = value["entries"], raw.count <= 8 else { return nil }
            let parsed = raw.compactMap { PhoneWorkProposalEntry($0, includePrompt: includePrompts) }
            guard parsed.count == raw.count else { return nil }
            entries = parsed
            change = nil
        case .change:
            guard let parsed = PhoneWorkCardChangeProposal(value["change"]) else { return nil }
            entries = []
            change = parsed
        }
    }
}

public struct PhoneWorkProposalDetail: Equatable, Sendable {
    public let proposal: PhoneWorkProposalSummary

    public init(_ answer: NativeJSON, proposalId: String, privateAllowed: Bool) throws {
        guard let parsed = PhoneWorkProposalSummary(answer["proposal"], includePrompts: true),
              parsed.id == proposalId, !parsed.isPrivate || privateAllowed else {
            throw NativeFailure.invalidRecord
        }
        proposal = parsed
    }
}

/** A standalone Code or scheduled-Agent session shown directly on the Kanban board (`board.card == true`). */
public struct PhoneBoardSessionCard: Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let group: PhoneWorkGroup
    public let reason: PhoneWorkReason?
    public let settle: String?
    public let updatedAt: Date
    public let priority: PhoneWorkPriority
    public let tags: [String]
    public let note: String?
    public let harnessId: String?
    public let project: PhoneWorkList.Project
    public let projectName: String?
    public let branch: String?
    public let isWorktree: Bool
    public let status: String
    public let pendingQuestions: Int
    public let unknownResultCount: Int
    public let isAgent: Bool
    public let agentId: String?
    public let agentName: String?
    public let isPinned: Bool
    public let isArchived: Bool
    public let isRunning: Bool
    public let isCancelling: Bool
    public let isFailed: Bool
    public let task: NativeJSON

    init?(
        _ task: NativeJSON,
        workspaces: [NativeJSON],
        workspaceNames: [String: String],
        agentNames: [String: String],
        windowOpen: Bool
    ) {
        guard let id = task["id"].string, PhoneWorkItems.session(id) != nil,
              task["board"]["card"] == .bool(true),
              let group = task["board"]["group"].string.flatMap(PhoneWorkGroup.init),
              let updatedAt = PhoneTime.parse(task["updatedAt"]) else { return nil }
        self.id = id
        let rawTitle = task["title"].string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        title = rawTitle.isEmpty ? "未命名会话" : rawTitle
        self.group = group
        reason = task["board"]["reason"].string.flatMap(PhoneWorkReason.init)
        let rawSettle = task["board"]["settle"].string ?? ""
        settle = rawSettle.isEmpty ? nil : rawSettle
        self.updatedAt = updatedAt
        priority = PhoneWorkPriority(raw: task["priority"].string)
        var seen = Set<String>()
        tags = task["tags"].array.prefix(8).compactMap {
            guard let tag = PhoneWorkItemSummary.line($0, limit: 24), seen.insert(tag).inserted else { return nil }
            return tag
        }
        note = windowOpen ? PhoneWorkItemSummary.line(task["note"], limit: 140) : nil
        harnessId = task["harnessId"].string
        let resolvedWorkspace = PhoneSessions.project(of: task, workspaces: workspaces)
        let wsId = resolvedWorkspace?["id"].string
        project = PhoneWorkList.Project(wsId)
        projectName = wsId.flatMap { workspaceNames[$0] ?? resolvedWorkspace?["name"].string }
        let wtBranch = task["worktree"]["branch"].string
        let rawBranch = task["branch"].string ?? wtBranch
        branch = rawBranch.flatMap { $0.isEmpty ? nil : $0 }
        isWorktree = task["worktree"] != .null
        status = task["status"].string ?? "idle"
        pendingQuestions = Int(task["pendingQuestions"].integer ?? 0)
        unknownResultCount = Int(task["runEnd"]["unknownResultCount"].integer ?? 0)
        let customAgent = task["agent"]["customAgentId"].string
        let general = task["generalChat"] == .bool(true)
        isAgent = customAgent != nil || general
        agentId = customAgent ?? (general ? PhoneAgents.generalId : nil)
        agentName = agentId.flatMap { agentNames[$0] }
        isPinned = task["pinned"] == .bool(true)
        isArchived = task["archived"] == .bool(true)
        isCancelling = task["live"]["activity"].string == "cancelling"
        isRunning = group == .running || status == "running" || status == "waiting-approval"
        isFailed = status == "failed" || task["runOutcome"].string == "failed"
        self.task = task
    }

    /** Matches `apps/web/src/board/model.ts:reasonWords` for attention cards. */
    public var attentionWords: String? {
        guard group == .attention else { return nil }
        switch reason {
        case .approval: return "需要你允许"
        case .question: return "\(max(1, pendingQuestions)) 个问题待回答"
        case .unknown: return unknownResultCount > 0 ? "\(unknownResultCount) 条结果未知" : "结果未知"
        case .failed: return unknownResultCount > 0 ? "失败 · \(unknownResultCount) 条结果未知" : "上次运行失败"
        case .unrecognized: return "需要在 Mac 上查看"
        case .silent: return "暂时没有动静"
        case .settled, nil: return "等你处理"
        }
    }

    /** True when the user can mark this session's failed/unknown settlement as attended from mobile. */
    public var canAttendChecked: Bool {
        group == .attention && reason == .unknown && settle != nil
    }
    public var canAttendOpened: Bool {
        group == .attention && reason == .failed && settle != nil
    }
}

public enum PhoneBoardCard: Equatable, Sendable, Identifiable {
    case proposal(PhoneWorkProposalSummary)
    case item(PhoneWorkItemSummary, sessions: [NativeJSON], presentation: PhoneWorkList.Presentation, suggestion: PhoneWorkProposalSummary?)
    case session(PhoneBoardSessionCard, suggestion: PhoneWorkProposalSummary?)

    public var id: String {
        switch self {
        case let .proposal(p): p.id
        case let .item(i, _, _, _): i.id
        case let .session(s, _): s.id
        }
    }

    public var group: PhoneWorkGroup? {
        switch self {
        case .proposal: .todo
        case let .item(item, _, _, _): item.group
        case let .session(session, _): session.group
        }
    }

    public var priority: PhoneWorkPriority {
        switch self {
        case .proposal: .mid
        case let .item(item, _, _, _): item.priorityLevel
        case let .session(session, _): session.priority
        }
    }

    public var reason: PhoneWorkReason? {
        switch self {
        case .proposal: nil
        case let .item(item, _, _, _): item.reason == .settled ? nil : item.reason
        case let .session(session, _): session.reason == .settled ? nil : session.reason
        }
    }

    public var updatedAt: Date {
        switch self {
        case let .proposal(p): p.updatedAt
        case let .item(_, _, presentation, _): presentation.updatedAt
        case let .session(s, _): s.updatedAt
        }
    }

    public var title: String {
        switch self {
        case let .proposal(p): p.displayTitle
        case let .item(item, _, _, _): item.title
        case let .session(s, _): s.title
        }
    }

    public var tags: [String] {
        switch self {
        case let .proposal(p): p.tags
        case let .item(item, _, _, _): item.tags
        case let .session(s, _): s.tags
        }
    }

    public var note: String? {
        switch self {
        case .proposal: nil
        case let .item(_, _, presentation, _): presentation.note
        case let .session(s, _): s.note
        }
    }

    public var isProposal: Bool {
        if case .proposal = self { return true }
        return false
    }

    public var hasPendingSuggestion: Bool {
        switch self {
        case .proposal: true
        case let .item(_, _, _, suggestion), let .session(_, suggestion): suggestion != nil
        }
    }

    public var isFromAgent: Bool {
        if case let .item(item, _, _, _) = self { return item.from != nil }
        return false
    }

    public var suggestion: PhoneWorkProposalSummary? {
        switch self {
        case .proposal: nil
        case let .item(_, _, _, suggestion), let .session(_, suggestion): suggestion
        }
    }
}

public struct PhoneBoardFilter: Equatable, Sendable {
    public enum Origin: String, CaseIterable, Hashable, Sendable {
        case all, proposed, fromAgent
        public var label: String {
            switch self {
            case .all: "全部来源"
            case .proposed: "待审提议"
            case .fromAgent: "Agent 提的"
            }
        }
    }

    public var query = ""
    public var projects: Set<PhoneWorkList.Project> = []
    public var priorities: Set<PhoneWorkPriority> = []
    public var tags: Set<String> = []
    public var origin: Origin = .all
    public var showAllDone = false

    public init() {}

    public var hasSearchOrFacet: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !projects.isEmpty || !priorities.isEmpty || !tags.isEmpty || origin != .all
    }

    public var activeFacetCount: Int {
        (projects.isEmpty ? 0 : 1) + (priorities.isEmpty ? 0 : 1) + (tags.isEmpty ? 0 : 1) + (origin == .all ? 0 : 1)
    }

    public mutating func clearAll() {
        query = ""
        projects = []
        priorities = []
        tags = []
        origin = .all
    }
}

public struct PhoneBoardColumn: Equatable, Sendable, Identifiable {
    public var id: String { group.rawValue }
    public let group: PhoneWorkGroup
    public let cards: [PhoneBoardCard]
    public let total: Int
    /** Additional `done` cards older than the 7-day board window (only non-zero for `.done`). */
    public let hiddenOlderDone: Int

    public init(group: PhoneWorkGroup, cards: [PhoneBoardCard], total: Int, hiddenOlderDone: Int) {
        self.group = group
        self.cards = cards
        self.total = total
        self.hiddenOlderDone = hiddenOlderDone
    }
}

public struct PhoneBoardFiltered: Sendable {
    public let columns: [PhoneBoardColumn]
    public let unknownGroupCards: [PhoneBoardCard]
    public let totalShown: Int
    public let totalAll: Int

    public func column(_ group: PhoneWorkGroup) -> PhoneBoardColumn {
        columns.first { $0.group == group } ?? PhoneBoardColumn(group: group, cards: [], total: 0, hiddenOlderDone: 0)
    }
}

/**
 * Single-pass, snapshot-memoized Kanban board projection.
 * Built once per Host snapshot revision so scrolling, filtering, and streaming ticks stay O(1) for lookups.
 */
public struct PhoneBoardSnapshot: Sendable {
    /** Matches desktop board's 7-day window for 已结束 (`DONE_DAYS = 7`). */
    public static let doneWindowSeconds: TimeInterval = 7 * 86_400

    public let items: [PhoneWorkItemSummary]
    public let itemsById: [String: PhoneWorkItemSummary]
    public let workList: PhoneWorkList
    public let todoProposals: [PhoneWorkProposalSummary]
    public let allCards: [PhoneBoardCard]
    public let unknownGroupCards: [PhoneBoardCard]
    public let projects: [PhoneWorkList.Project]
    public let projectNames: [String: String]
    public let tags: [String]
    public let hasProposals: Bool
    public let hasAgentItems: Bool
    private let cardProjects: [String: Set<PhoneWorkList.Project>]
    private let cardSearchIndex: [String: String]
    private let groupBuckets: [PhoneWorkGroup: [PhoneBoardCard]]

    public init(snapshot: NativeJSON, privateAllowed: Bool, windowOpen: Bool) {
        let workspaces = snapshot["catalog"]["workspaces"].array
        var wsNames: [String: String] = [:]
        for ws in workspaces {
            if let id = ws["id"].string { wsNames[id] = ws["name"].string ?? id }
        }
        projectNames = wsNames

        var agentNames: [String: String] = [:]
        if windowOpen {
            if let name = snapshot["generalAgent"]["name"].string, !name.isEmpty {
                agentNames[PhoneAgents.generalId] = name
            }
            for agent in snapshot["customAgents"].array {
                if let id = agent["id"].string, let name = agent["name"].string, !name.isEmpty {
                    agentNames[id] = name
                }
            }
        }

        let visibleItems = PhoneWorkItems.visible(snapshot, privateAllowed: privateAllowed)
        items = visibleItems
        var itemIndex: [String: PhoneWorkItemSummary] = [:]
        itemIndex.reserveCapacity(visibleItems.count)
        var heldSessions = Set<String>()
        for item in visibleItems {
            itemIndex[item.id] = item
            for sid in item.sessionIds { heldSessions.insert(sid) }
        }
        itemsById = itemIndex

        let list = PhoneWorkList(items: visibleItems, snapshot: snapshot)
        workList = list

        var tasksById: [String: NativeJSON] = [:]
        let allTasks = snapshot["tasks"].array
        tasksById.reserveCapacity(allTasks.count)
        for task in allTasks {
            if let id = task["id"].string { tasksById[id] = task }
        }

        // Parse Agent proposals only when a verified content window is open.
        var pendingTodoProposals: [PhoneWorkProposalSummary] = []
        var changeByTarget: [String: PhoneWorkProposalSummary] = [:]
        if windowOpen {
            var seenProposals = Set<String>()
            for raw in snapshot["workProposals"].array.prefix(512) {
                guard let proposal = PhoneWorkProposalSummary(raw, includePrompts: false),
                      !proposal.isPrivate || privateAllowed,
                      seenProposals.insert(proposal.id).inserted else { continue }
                switch proposal.kind {
                case .todo:
                    if !proposal.pendingEntries.isEmpty { pendingTodoProposals.append(proposal) }
                case .change:
                    if let change = proposal.change, change.state == "pending", changeByTarget[change.target.key] == nil {
                        changeByTarget[change.target.key] = proposal
                    }
                }
            }
        }
        todoProposals = pendingTodoProposals

        var cards: [PhoneBoardCard] = []
        cards.reserveCapacity(pendingTodoProposals.count + visibleItems.count + allTasks.count / 2)
        var cardProj: [String: Set<PhoneWorkList.Project>] = [:]
        var searchIdx: [String: String] = [:]
        var projectSet = Set<PhoneWorkList.Project>()
        var tagSet = Set<String>()
        var anyAgentItem = false

        // 1. Todo proposals (always placed in 未开始).
        for proposal in pendingTodoProposals {
            let card = PhoneBoardCard.proposal(proposal)
            cards.append(card)
            let pSet = Set(proposal.pendingEntries.map { PhoneWorkList.Project($0.projectId) })
            cardProj[card.id] = pSet.isEmpty ? [.unassigned] : pSet
            projectSet.formUnion(cardProj[card.id] ?? [])
            for tag in proposal.tags { tagSet.insert(tag) }
            let entryTitles = proposal.pendingEntries.map(\.title).joined(separator: " ")
            let pNames = (cardProj[card.id] ?? []).map { wsNames[Self.savedId($0) ?? ""] ?? "" }.joined(separator: " ")
            searchIdx[card.id] = [proposal.displayTitle, entryTitles, proposal.tags.joined(separator: " "), pNames]
                .joined(separator: " ").lowercased()
        }

        // 2. WorkItems (with resolved member sessions & any pending change suggestion).
        for item in visibleItems {
            let memberTasks = item.sessionIds.compactMap { tasksById[$0] }
            let pres = list.presentation(for: item)
            let suggestion = changeByTarget["item:" + item.id]
            let card = PhoneBoardCard.item(item, sessions: memberTasks, presentation: pres, suggestion: suggestion)
            cards.append(card)
            if item.from != nil { anyAgentItem = true }
            var pSet = Set(memberTasks.map { PhoneWorkList.Project(PhoneSessions.project(of: $0, workspaces: workspaces)?["id"].string) })
            if item.projectId != nil || item.sessionIds.isEmpty { pSet.insert(PhoneWorkList.Project(item.projectId)) }
            cardProj[card.id] = pSet
            projectSet.formUnion(pSet)
            for tag in item.tags { tagSet.insert(tag) }
            let memberTitles = memberTasks.compactMap { $0["title"].string }.joined(separator: " ")
            let memberBranches = memberTasks.compactMap { $0["branch"].string ?? $0["worktree"]["branch"].string }.joined(separator: " ")
            let pNames = pSet.map { wsNames[Self.savedId($0) ?? ""] ?? "" }.joined(separator: " ")
            searchIdx[card.id] = [item.title, pres.note ?? "", item.tags.joined(separator: " "), pNames, memberTitles, memberBranches]
                .joined(separator: " ").lowercased()
        }

        // 3. Standalone sessions (`board.card == true` and NOT held by any WorkItem; agent cards require an open private window).
        for task in allTasks {
            guard let id = task["id"].string, !heldSessions.contains(id),
                  task["itemId"].string == nil,
                  let session = PhoneBoardSessionCard(
                    task,
                    workspaces: workspaces,
                    workspaceNames: wsNames,
                    agentNames: agentNames,
                    windowOpen: windowOpen
                  ),
                  !session.isAgent || (windowOpen && privateAllowed) else { continue }
            let suggestion = changeByTarget["session:" + session.id]
            let card = PhoneBoardCard.session(session, suggestion: suggestion)
            cards.append(card)
            cardProj[card.id] = [session.project]
            projectSet.insert(session.project)
            for tag in session.tags { tagSet.insert(tag) }
            searchIdx[card.id] = [session.title, session.projectName ?? "", session.branch ?? "", session.note ?? "", session.tags.joined(separator: " "), session.agentName ?? ""]
                .joined(separator: " ").lowercased()
        }

        cards.sort(by: Self.compareCards)
        allCards = cards
        cardProjects = cardProj
        cardSearchIndex = searchIdx

        var buckets: [PhoneWorkGroup: [PhoneBoardCard]] = [:]
        var unknown: [PhoneBoardCard] = []
        for card in cards {
            if let group = card.group {
                buckets[group, default: []].append(card)
            } else {
                unknown.append(card)
            }
        }
        groupBuckets = buckets
        unknownGroupCards = unknown

        projects = projectSet.sorted { left, right in
            guard case let .saved(a) = left else { return false }
            guard case let .saved(b) = right else { return true }
            let order = (wsNames[a] ?? a).localizedStandardCompare(wsNames[b] ?? b)
            return order == .orderedSame ? a < b : order == .orderedAscending
        }
        tags = tagSet.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        hasProposals = !pendingTodoProposals.isEmpty || !changeByTarget.isEmpty
        hasAgentItems = anyAgentItem
    }

    /** Exact PC `compareCards` ordering: proposals first in 未开始, priority high -> mid -> low, attention reason rank, newest update first. */
    public static func compareCards(_ a: PhoneBoardCard, _ b: PhoneBoardCard) -> Bool {
        if a.isProposal != b.isProposal { return a.isProposal }
        if a.priority.rank != b.priority.rank { return a.priority.rank < b.priority.rank }
        if a.group == .attention && b.group == .attention {
            let ra = (a.reason ?? .silent).rank
            let rb = (b.reason ?? .silent).rank
            if ra != rb { return ra < rb }
        }
        if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
        return a.id < b.id
    }

    public func name(of project: PhoneWorkList.Project) -> String {
        switch project {
        case .unassigned: "无项目"
        case let .saved(id): projectNames[id] ?? id
        }
    }

    /** Computes unfiltered counts per group (respecting the 7-day board cap on 已结束). */
    public func counts(now: Date, includeAllDone: Bool = false) -> [PhoneWorkGroup: Int] {
        let cutoff = now.addingTimeInterval(-Self.doneWindowSeconds)
        var result: [PhoneWorkGroup: Int] = [:]
        for group in PhoneWorkGroup.boardOrder {
            let bucket = groupBuckets[group] ?? []
            if group == .done && !includeAllDone {
                result[group] = bucket.filter { $0.updatedAt >= cutoff }.count
            } else {
                result[group] = bucket.count
            }
        }
        return result
    }

    /** Smart initial focus column when opening single-column view: 等你处理 -> 进行中 -> 未开始 -> 可交付 -> nil (全部). */
    public static func defaultFocusGroup(counts: [PhoneWorkGroup: Int]) -> PhoneWorkGroup? {
        if (counts[.attention] ?? 0) > 0 { return .attention }
        if (counts[.running] ?? 0) > 0 { return .running }
        if (counts[.todo] ?? 0) > 0 { return .todo }
        if (counts[.deliver] ?? 0) > 0 { return .deliver }
        return nil
    }

    /** Applies search & multi-dimensional facets over pre-sorted buckets in O(N) without re-parsing JSON. */
    public func filtered(by filter: PhoneBoardFilter, now: Date) -> PhoneBoardFiltered {
        let needle = filter.query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let activeProjects = filter.projects.intersection(projects)
        let activeTags = filter.tags.intersection(tags)
        let cutoff = now.addingTimeInterval(-Self.doneWindowSeconds)
        // Searching or explicitly asking for all done reveals older ended items automatically.
        let showOlderDone = filter.showAllDone || !needle.isEmpty

        func matches(_ card: PhoneBoardCard) -> Bool {
            if !activeProjects.isEmpty {
                let pSet = cardProjects[card.id] ?? []
                if pSet.isDisjoint(with: activeProjects) { return false }
            }
            if !filter.priorities.isEmpty && !filter.priorities.contains(card.priority) { return false }
            if !activeTags.isEmpty && activeTags.isDisjoint(with: card.tags) { return false }
            switch filter.origin {
            case .all: break
            case .proposed: if !card.hasPendingSuggestion { return false }
            case .fromAgent: if !card.isFromAgent { return false }
            }
            if !needle.isEmpty {
                guard let hay = cardSearchIndex[card.id], hay.contains(needle) else { return false }
            }
            return true
        }

        var columns: [PhoneBoardColumn] = []
        var totalShown = 0
        var totalAll = 0
        for group in PhoneWorkGroup.boardOrder {
            let rawBucket = groupBuckets[group] ?? []
            let visibleBucket: [PhoneBoardCard]
            let hiddenOlder: Int
            if group == .done && !showOlderDone {
                let recent = rawBucket.filter { $0.updatedAt >= cutoff }
                visibleBucket = recent
                hiddenOlder = rawBucket.count - recent.count
            } else {
                visibleBucket = rawBucket
                hiddenOlder = 0
            }
            let matched = visibleBucket.filter(matches)
            totalShown += matched.count
            totalAll += visibleBucket.count
            columns.append(PhoneBoardColumn(group: group, cards: matched, total: visibleBucket.count, hiddenOlderDone: hiddenOlder))
        }
        let matchedUnknown = unknownGroupCards.filter(matches)
        totalShown += matchedUnknown.count
        totalAll += unknownGroupCards.count
        return PhoneBoardFiltered(columns: columns, unknownGroupCards: matchedUnknown, totalShown: totalShown, totalAll: totalAll)
    }

    /** Sessions this device may add to a WorkItem: Code sessions, not archived, not in any listed WorkItem. Newest first. */
    public static func joinableSessions(snapshot: NativeJSON, items: [PhoneWorkItemSummary]) -> [NativeJSON] {
        let taken = Set(items.flatMap(\.sessionIds))
        return snapshot["tasks"].array.filter { task in
            guard let id = task["id"].string, !taken.contains(id) else { return false }
            return !task["archived"].bool && !PhoneSpaces.isHiddenAuxiliary(task) && task["agent"] == .null && !task["generalChat"].bool
                && task["personal"] == .null && task["automationId"] == .null
        }.sorted { a, b in
            let da = PhoneTime.parse(a["updatedAt"]) ?? .distantPast
            let db = PhoneTime.parse(b["updatedAt"]) ?? .distantPast
            return da == db ? (a["id"].string ?? "") < (b["id"].string ?? "") : da > db
        }
    }

    /** WorkItems a standalone Code session may join: not closed and fewer than 16 sessions, newest first. */
    public static func openItemsForSession(items: [PhoneWorkItemSummary]) -> [PhoneWorkItemSummary] {
        items.filter { $0.closedAt == nil && $0.sessionIds.count < 16 }
            .sorted { $0.updatedAt == $1.updatedAt ? $0.id < $1.id : $0.updatedAt > $1.updatedAt }
    }

    /** Human-readable proposer label matching `apps/web/src/board/proposals.ts:proposerName`. */
    public static func proposerLabel(
        sessionId: String?,
        agentId: String?,
        snapshot: NativeJSON
    ) -> String {
        if let agentId {
            if agentId == PhoneAgents.generalId, let name = snapshot["generalAgent"]["name"].string, !name.isEmpty {
                return name
            }
            if let name = snapshot["customAgents"].array.first(where: { $0["id"].string == agentId })?["name"].string, !name.isEmpty {
                return name
            }
            return "Agent"
        }
        guard let sessionId, let task = snapshot["tasks"].array.first(where: { $0["id"].string == sessionId }) else {
            return "代码会话"
        }
        let harness = task["harnessId"].string.flatMap { hid in
            snapshot["catalog"]["harnesses"].array.first(where: { $0["id"].string == hid }).map(PhoneStart.engineName)
        }
        let project = PhoneSessions.project(of: task, workspaces: snapshot["catalog"]["workspaces"].array)?["name"].string
        let joined = [harness, project].compactMap { $0 }.joined(separator: " · ")
        return joined.isEmpty ? "代码会话" : joined
    }

    private static func savedId(_ project: PhoneWorkList.Project) -> String? {
        if case let .saved(id) = project { return id }
        return nil
    }
}
