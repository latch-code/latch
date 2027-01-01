import Foundation

/** A context-derived starter chip for an Agent's empty chat or workbench: tapping fills the composer draft and never auto-sends. */
public struct PhoneOpeningStarter: Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let text: String
    public init(id: String, label: String, text: String) {
        self.id = id
        self.label = label
        self.text = text
    }
}

public enum PhoneAgentOpening {
    private static func clip(_ text: String, limit: Int) -> String {
        let collapsed = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard collapsed.count > limit else { return collapsed }
        return String(collapsed.prefix(max(1, limit - 1))) + "…"
    }

    /** Up to three starter drafts derived from what this Agent can actually do on the current Host, matching `opening.ts`. */
    public static func starters(snapshot: NativeJSON, owner: String) -> [PhoneOpeningStarter] {
        guard PhoneAgents.access(snapshot) == .ready else { return [] }
        let agent = PhoneAgents.record(snapshot, id: owner)
        guard agent != .null else { return [] }
        let catalog = snapshot["catalog"]
        let harnessId = agent["harnessId"].string ?? "standard"
        let harness = catalog["harnesses"].array.first { $0["id"].string == harnessId } ?? .null
        let schedules = snapshot["automations"].array.filter { $0["customAgentId"].string == owner }
        let projectId = agent["defaultProjectId"].string
        let projectName: String? = {
            guard let projectId, projectId != "default" else { return nil }
            return catalog["workspaces"].array.first { $0["id"].string == projectId }?["name"].string
        }()
        let mode = agent["mode"].string ?? "agent"
        let candidateAbilities = Set(
            catalog["helperCandidates"].array.first { $0["id"].string == harnessId }?["abilities"].array.compactMap(\.string) ?? []
        )
        let canFiles = candidateAbilities.contains("files") || harnessId == "standard" || harness["level"].string == "L3"
        let canSchedule = candidateAbilities.contains("schedule") || harnessId == "standard"
        let canAutomate = catalog["features"]["automations"].bool && agent["canAutomate"].bool

        var actions: [PhoneOpeningStarter] = []
        if let latest = schedules.max(by: { ($0["lastRun"]["at"].string ?? "") < ($1["lastRun"]["at"].string ?? "") }),
           let rawName = latest["name"].string, !rawName.isEmpty {
            let short = clip(PhoneConversation.visible(rawName), limit: 16)
            let visibleFull = PhoneConversation.visible(rawName)
            if latest["lastRun"] != .null {
                actions.append(PhoneOpeningStarter(
                    id: "schedule-last",
                    label: "「\(short)」上次怎么样",
                    text: "「\(visibleFull)」上次运行得怎么样？结果在哪？"
                ))
            } else {
                actions.append(PhoneOpeningStarter(
                    id: "schedule-next",
                    label: "「\(short)」要做什么",
                    text: "「\(visibleFull)」每次会做什么？"
                ))
            }
        }
        if agent["canDispatchCode"].bool {
            if let projectName {
                let short = clip(PhoneConversation.visible(projectName), limit: 12)
                let visibleFull = PhoneConversation.visible(projectName)
                actions.append(PhoneOpeningStarter(
                    id: "dispatch-code",
                    label: "在「\(short)」派一个代码会话",
                    text: "帮我在「\(visibleFull)」里拆出第一步，并派出一个独立工作树代码会话来实现："
                ))
            } else {
                actions.append(PhoneOpeningStarter(
                    id: "dispatch-code",
                    label: "派一个代码会话",
                    text: "帮我选一个项目并派出一个独立工作树代码会话，先跟我确认目标和范围："
                ))
            }
        }
        if agent["canUseGitHub"].bool {
            actions.append(PhoneOpeningStarter(
                id: "github-read",
                label: "查看一个 PR 或 Issue",
                text: "帮我读取这个 GitHub PR 或 Issue，先给结论，再列出最需要处理的项："
            ))
        }
        if agent["canSearchWeb"].bool {
            actions.append(PhoneOpeningStarter(
                id: "web-research",
                label: "联网调研一个问题",
                text: "帮我联网调研下面这个主题，先给结论，再附关键依据和来源链接："
            ))
        }
        let rawDuty = PhoneAgents.duty(agent)
            .trimmingCharacters(in: CharacterSet(charactersIn: "。.！!？? \t\n"))
        if !rawDuty.isEmpty {
            let visibleDuty = PhoneConversation.visible(rawDuty)
            actions.append(PhoneOpeningStarter(
                id: "duty",
                label: clip(visibleDuty, limit: 18),
                text: "\(visibleDuty)。这次的材料或问题是："
            ))
        } else {
            actions.append(PhoneOpeningStarter(
                id: "summarize",
                label: "把材料整理成摘要",
                text: "帮我把下面的材料整理成一页摘要，先写结论，再列三条要点："
            ))
        }
        if mode != "chat", canFiles, let projectName {
            let short = clip(PhoneConversation.visible(projectName), limit: 12)
            let visibleFull = PhoneConversation.visible(projectName)
            actions.append(PhoneOpeningStarter(
                id: "folder",
                label: "梳理「\(short)」的材料",
                text: "帮我梳理「\(visibleFull)」里的材料，列出最重要的三点，并注明来自哪个文件。"
            ))
        }
        if schedules.isEmpty, canSchedule, canAutomate {
            actions.append(PhoneOpeningStarter(
                id: "schedule-new",
                label: "安排工作日晨报",
                text: "每个工作日早上 9 点，为我整理一份晨报。我希望关注："
            ))
        }
        let autoMemory = catalog["features"]["agentAutoMemory"].bool
        if !autoMemory { actions.append(PhoneOpeningStarter(id: "remember", label: "记住一件事", text: "记住：")) }
        actions.append(PhoneOpeningStarter(id: "steps", label: "拆解下一步", text: "帮我把这件事拆成三个可以开始的步骤："))
        if autoMemory { actions.append(PhoneOpeningStarter(id: "compare", label: "对比几份材料", text: "请对比我贴出的材料，列出一致和冲突的结论，分别标明出处。材料如下：")) }
        return Array(actions.prefix(3))
    }

    /** Appends `text` into `draft` without overwriting existing user text or duplicating identical starter lines. */
    public static func fillDraft(_ draft: String, with text: String) -> String {
        if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
        if draft.contains(text) { return draft }
        var trimmed = draft
        while let last = trimmed.last, last.isWhitespace || last.isNewline { trimmed.removeLast() }
        return trimmed + "\n" + text
    }
}

/** One direct topic of an Agent (personal chat, scheduled run, or external thread) in an overview or topic list. */
public struct PhoneAgentTopicItem: Equatable, Identifiable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case personal, scheduled, external, history
        public var words: String {
            switch self {
            case .personal: "固定聊天"
            case .scheduled: "定时运行"
            case .external: "外部消息"
            case .history: "历史话题"
            }
        }
    }
    public let id: String
    public let owner: String
    public let ownerName: String
    public let ownerAvatar: PhoneAgentAvatar
    public let title: String
    public let kind: Kind
    public let face: PhoneAgentFace
    public let statusWords: String?
    public let tone: PhoneTone
    public let updatedAt: Date?
    public let rawUpdatedAt: String
    public let task: NativeJSON
}

/** One delegated Code handoff classified for an Agent's workbench or overview. */
public struct PhoneAgentHandoffItem: Equatable, Identifiable, Sendable {
    public enum Bucket: String, Equatable, Sendable {
        case attention, delivery, running, waitingReturn, returned
    }
    public let id: String
    public let owner: String
    public let ownerName: String
    public let ownerAvatar: PhoneAgentAvatar
    public let sourceSessionId: String
    public let targetSessionId: String?
    public let title: String
    public let branch: String?
    public let bucket: Bucket
    public let statusWords: String
    public let deliveryReason: String?
    public let tone: PhoneTone
    public let canHandNow: Bool
    public let hasDeliveryDraft: Bool
    public let updatedAt: Date?
    public let approval: PhonePushTarget?
}

public struct PhoneAgentProposalSummary: Equatable, Identifiable, Sendable {
    public var id: String { owner }
    public let owner: String
    public let ownerName: String
    public let ownerAvatar: PhoneAgentAvatar
    public let count: Int
}

public struct PhoneAgentOverviewRow: Equatable, Identifiable, Sendable {
    public var id: String { entry.id }
    public let entry: PhoneAgentEntry
    public let gone: Bool
    public let liveWords: String?
    public let helperLine: String
    public let latestTopicTitle: String?
    public let updatedAt: Date?
    public let nextRunAt: Date?
    public let nextRunName: String?
    public let activeDelegatedCount: Int
    public let delegatedNeedsAttention: Bool
    public let pendingProposals: Int
    public let pendingReplies: Int
    public let needsYouCount: Int
    public let waitingSessionId: String?
    public let personalSessionId: String?
    public let personalChatEmpty: Bool
    public let personalChatUpdatedAt: Date?
    public let prefetchSessionId: String?
    public let openTopicCount: Int
    public let capabilities: [String]
}

public struct PhoneAgentTopicGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let avatar: PhoneAgentAvatar
    public let gone: Bool
    public let topics: [PhoneAgentTopicItem]
    public init(id: String, name: String, avatar: PhoneAgentAvatar, gone: Bool, topics: [PhoneAgentTopicItem]) {
        self.id = id
        self.name = name
        self.avatar = avatar
        self.gone = gone
        self.topics = topics
    }
}

public struct PhoneAgentScheduleGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let avatar: PhoneAgentAvatar
    public let gone: Bool
    public let available: Bool
    public let canAutomate: Bool
    public let agentRecord: NativeJSON
    public let automations: [NativeJSON]
}

public struct PhoneAgentScheduleRunSummary: Equatable, Identifiable, Sendable {
    public var id: String { automationId }
    public let automationId: String
    public let name: String
    public let owner: String
    public let ownerName: String
    public let ownerAvatar: PhoneAgentAvatar
    public let sessionId: String?
    public let stateWords: String
    public let tone: PhoneTone
    public let at: Date?
}

public struct PhoneAgentWorkbenchSlice: Equatable, Sendable {
    public let owner: String
    public let entry: PhoneAgentEntry
    public let harnessLabel: String?
    public let canAutomate: Bool
    public let capabilities: [String]
    public let personalSessionId: String?
    public let personalChatEmpty: Bool
    public let attentionTopics: [PhoneAgentTopicItem]
    public let delegatedAttention: [PhoneDelegatedTask]
    public let handoffAttention: [PhoneAgentHandoffItem]
    public let readyDeliveries: [PhoneAgentHandoffItem]
    public let replyAttention: [PhoneSourceReply.Attention]
    public let pendingProposals: Int
    public let needsYouCount: Int
    public let runningTopics: [PhoneAgentTopicItem]
    public let runningHandoffs: [PhoneAgentHandoffItem]
    public let waitingReturn: [PhoneAgentHandoffItem]
    public let returnedHandoffs: [PhoneAgentHandoffItem]
    public let otherTopics: [PhoneAgentTopicItem]
    public let openTopics: [PhoneAgentTopicItem]
    public let schedules: [NativeJSON]
    public let recentRuns: [PhoneAgentScheduleRunSummary]
}

/**
 * Single-pass O(A + T + H + S) projection of `我的 Agent` from the Host snapshot.
 * Eliminates repeated per-row O(T) linear scans while keeping strict content-window isolation.
 */
public struct PhoneAgentsDashboard: Equatable, Sendable {
    public static let empty = PhoneAgentsDashboard()

    public let rows: [PhoneAgentOverviewRow]
    public let attentionTopics: [PhoneAgentTopicItem]
    public let delegatedAttention: [PhoneDelegatedTask]
    public let replyAttention: [PhoneSourceReply.Attention]
    public let proposalAttention: [PhoneAgentProposalSummary]
    public let actionableHandoffs: [PhoneAgentHandoffItem]
    public let runningTopics: [PhoneAgentTopicItem]
    public let runningHandoffs: [PhoneAgentHandoffItem]
    public let openTopicGroups: [PhoneAgentTopicGroup]
    public let archivedTopicGroups: [PhoneAgentTopicGroup]
    public let scheduleGroups: [PhoneAgentScheduleGroup]
    public let workbenches: [String: PhoneAgentWorkbenchSlice]
    public let openTopicCount: Int
    public let archivedTopicCount: Int
    public let totalScheduleCount: Int
    public let enabledScheduleCount: Int

    public var hasAnyTopics: Bool { openTopicCount > 0 || archivedTopicCount > 0 }

    public var totalAttentionCount: Int {
        attentionTopics.count + delegatedAttention.count + replyAttention.count + proposalAttention.count + actionableHandoffs.count
    }

    public var totalRunningCount: Int {
        runningTopics.count + runningHandoffs.count
    }

    public init() {
        rows = []
        attentionTopics = []
        delegatedAttention = []
        replyAttention = []
        proposalAttention = []
        actionableHandoffs = []
        runningTopics = []
        runningHandoffs = []
        openTopicGroups = []
        archivedTopicGroups = []
        scheduleGroups = []
        workbenches = [:]
        openTopicCount = 0
        archivedTopicCount = 0
        totalScheduleCount = 0
        enabledScheduleCount = 0
    }

    public static func build(
        _ snapshot: NativeJSON,
        windowOpen: Bool,
        connected: Bool,
        stoppingSessionIds: Set<String> = []
    ) -> PhoneAgentsDashboard {
        guard PhoneAgents.access(snapshot, windowOpen: windowOpen) == .ready else { return .empty }

        let catalog = snapshot["catalog"]
        let frozen = !connected
        let splitSpace = PhoneSpaces.split(snapshot)

        // 1. Index approvals once: sessionId -> first approval target & asking set.
        var approvalTargets: [String: PhonePushTarget] = [:]
        var askingSessions = Set<String>()
        for approval in snapshot["approvals"].array {
            guard let session = approval["sessionId"].string else { continue }
            askingSessions.insert(session)
            if approvalTargets[session] == nil, let id = approval["id"].string {
                approvalTargets[session] = PhonePushTarget(session: session, id: id, kind: .approval)
            }
        }

        // 2. Index pluginTopics once to distinguish external threads.
        let externalSessions = Set(snapshot["pluginTopics"].array.compactMap { $0["sessionId"].string })

        // 3. Index tasks once by ID and partition Agent tasks into open / archived per owner.
        var tasksById: [String: NativeJSON] = [:]
        var rawOpenByOwner: [String: [NativeJSON]] = [:]
        var rawArchivedByOwner: [String: [NativeJSON]] = [:]
        var discoveredOwnerOrder: [String] = []
        var discoveredOwners = Set<String>()

        for task in snapshot["tasks"].array {
            guard let id = task["id"].string else { continue }
            tasksById[id] = task
            guard let owner = PhoneAgentChat.owner(task) else { continue }
            if discoveredOwners.insert(owner).inserted { discoveredOwnerOrder.append(owner) }
            if task["archived"].bool {
                rawArchivedByOwner[owner, default: []].append(task)
            } else {
                rawOpenByOwner[owner, default: []].append(task)
            }
        }

        func sortTasksNewestFirst(_ list: [NativeJSON]) -> [NativeJSON] {
            list.sorted { a, b in
                let aStamp = a["updatedAt"].string ?? ""
                let bStamp = b["updatedAt"].string ?? ""
                if aStamp != bStamp { return aStamp > bStamp }
                return (a["id"].string ?? "") < (b["id"].string ?? "")
            }
        }
        for (owner, list) in rawOpenByOwner { rawOpenByOwner[owner] = sortTasksNewestFirst(list) }
        for (owner, list) in rawArchivedByOwner { rawArchivedByOwner[owner] = sortTasksNewestFirst(list) }

        // 4. Index listed Agents (customAgents + kept generalAgent) in Host order.
        var rawAgentsById: [String: NativeJSON] = [:]
        var baseEntries: [(entry: PhoneAgentEntry, raw: NativeJSON, gone: Bool)] = []
        var knownAgentIds = Set<String>()

        let workspacesById = Dictionary(
            catalog["workspaces"].array.compactMap { item in item["id"].string.map { ($0, item["name"].string ?? "项目") } },
            uniquingKeysWith: { first, _ in first }
        )
        let harnessesById = Dictionary(
            catalog["harnesses"].array.compactMap { item in item["id"].string.map { ($0, item) } },
            uniquingKeysWith: { first, _ in first }
        )

        func worksIn(_ projectId: String?) -> String {
            guard let projectId, projectId != "default" else { return "家" }
            return workspacesById[projectId] ?? "项目已移除"
        }

        func computeFace(ownOpen: [NativeJSON], available: Bool) -> PhoneAgentFace {
            if ownOpen.contains(where: { task in
                let id = task["id"].string ?? ""
                return PhoneSessions.waitsOnYou(task) || (task["status"].string == "running" && askingSessions.contains(id))
            }) {
                return .waiting
            }
            if ownOpen.contains(where: { ["running", "waiting-approval"].contains($0["status"].string ?? "") }) {
                return .running
            }
            if !available { return .resting }
            if let newest = ownOpen.first, PhoneSessions.rowStatus(newest) == .failed {
                return .failed
            }
            return .idle
        }

        let agentChats = snapshot["agentChats"]
        for agent in snapshot["customAgents"].array {
            guard let id = agent["id"].string, PhoneAgents.validId(id), id != PhoneAgents.generalId,
                  knownAgentIds.insert(id).inserted else { continue }
            rawAgentsById[id] = agent
            let available = agent["available"].bool
            let ownOpen = rawOpenByOwner[id] ?? []
            let entry = PhoneAgentEntry(
                id: id,
                name: agent["name"].string ?? "Agent",
                general: false,
                avatar: PhoneAgentAvatar.parse(agent["avatar"]),
                face: id == PhoneAgents.generalId ? .idle : computeFace(ownOpen: ownOpen, available: available),
                duty: PhoneAgents.duty(agent),
                runs: PhoneAgents.runsWith(catalog, agent: agent),
                harnessId: agent["harnessId"].string,
                place: worksIn(agent["defaultProjectId"].string),
                available: available,
                unavailableReason: available ? nil : agent["unavailableReason"].string,
                destination: PhoneAgentDestination(agent),
                pinnedAt: agent["pinnedAt"].string,
                lastMessage: PhoneAgentLastMessage.parse(agentChats[id]["lastMessage"]),
                revision: Int(agent["revision"].integer ?? 0)
            )
            baseEntries.append((entry, agent, false))
        }

        let generalRecord = snapshot["generalAgent"]
        if generalRecord != .null {
            knownAgentIds.insert(PhoneAgents.generalId)
            rawAgentsById[PhoneAgents.generalId] = generalRecord
            let available = generalRecord["available"].bool
            let ownOpen = rawOpenByOwner[PhoneAgents.generalId] ?? []
            let entry = PhoneAgentEntry(
                id: PhoneAgents.generalId,
                name: generalRecord["name"].string ?? "Agent",
                general: true,
                avatar: PhoneAgentAvatar.parse(generalRecord["avatar"]),
                face: computeFace(ownOpen: ownOpen, available: available),
                duty: PhoneAgents.duty(generalRecord),
                runs: PhoneAgents.runsWith(catalog, agent: generalRecord),
                harnessId: generalRecord["harnessId"].string,
                place: nil,
                available: available,
                unavailableReason: available ? nil : generalRecord["unavailableReason"].string,
                destination: .local,
                pinnedAt: generalRecord["pinnedAt"].string,
                lastMessage: PhoneAgentLastMessage.parse(agentChats[PhoneAgents.generalId]["lastMessage"]),
                revision: Int(generalRecord["revision"].integer ?? 0)
            )
            baseEntries.append((entry, generalRecord, false))
        }

        let entriesById = Dictionary(baseEntries.map { ($0.entry.id, $0.entry) }, uniquingKeysWith: { first, _ in first })
        func ownerMeta(_ owner: String) -> (name: String, avatar: PhoneAgentAvatar) {
            if let entry = entriesById[owner] { return (entry.name, entry.avatar) }
            return ("已删除的 Agent", .unknown)
        }

        // 5. Index automations by owner.
        var automationsByOwner: [String: [NativeJSON]] = [:]
        var allAutomationsCount = 0
        var allEnabledCount = 0
        for item in snapshot["automations"].array {
            allAutomationsCount += 1
            if item["enabled"].bool { allEnabledCount += 1 }
            let owner = item["customAgentId"].string ?? ""
            automationsByOwner[owner, default: []].append(item)
        }

        // 6. Index source reply attention by owner.
        let allReplies = PhoneSourceReply.attention(snapshot)
        var repliesByOwner: [String: [PhoneSourceReply.Attention]] = [:]
        for item in allReplies {
            repliesByOwner[item.owner, default: []].append(item)
        }

        // 7. Build topic items & topic groups.
        func makeTopicItem(_ task: NativeJSON, owner: String) -> PhoneAgentTopicItem {
            let id = task["id"].string ?? ""
            let meta = ownerMeta(owner)
            let personalSession = PhoneAgentChat.session(snapshot, owner: owner)
            let kind: PhoneAgentTopicItem.Kind = {
                if personalSession == id { return .personal }
                if task["automationId"].string != nil { return .scheduled }
                if externalSessions.contains(id) { return .external }
                return .history
            }()
            let listedApproval = askingSessions.contains(id)
            let waits = PhoneSessions.waitsOnYou(task, listedApproval: listedApproval)
            let inBoardAttention = task["board"]["group"].string == "attention"
            let rawStatus = task["status"].string ?? ""
            let isStopping = stoppingSessionIds.contains(id) && ["running", "waiting-approval"].contains(rawStatus)
            let rowState = PhoneSessions.rowStatus(task, frozen: frozen, listedApproval: listedApproval)

            let face: PhoneAgentFace
            let tone: PhoneTone
            let words: String?

            if isStopping {
                face = .running
                tone = .neutral
                words = "正在停止"
            } else if waits || inBoardAttention {
                let reason = task["board"]["reason"].string
                if listedApproval || rawStatus == "waiting-approval" || reason == "approval" {
                    face = .waiting; tone = .warn; words = "等你批准"
                } else if (task["pendingQuestions"].integer ?? 0) > 0 || reason == "question" {
                    face = .waiting; tone = .warn; words = "等你回答"
                } else if reason == "failed" || rowState == .failed {
                    face = .failed; tone = .failed; words = "运行失败"
                } else if reason == "unknown" || rowState == .unknown {
                    face = .waiting; tone = .warn; words = PhoneSessions.unknownWords(task)
                } else {
                    face = .waiting; tone = .warn; words = "等你处理"
                }
            } else if ["running", "waiting-approval"].contains(rawStatus) {
                face = .running
                tone = frozen ? .neutral : .running
                words = frozen ? "上次运行中" : (PhoneHelperSpeech.activity(task) ?? "运行中")
            } else if rowState == .failed {
                face = .failed
                tone = .failed
                words = "失败"
            } else {
                face = .idle
                tone = .neutral
                words = PhoneAgentChat.topicWords(task, frozen: frozen)
            }

            let rawTitle = (task["title"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackTitle = kind == .personal ? meta.name : "未命名聊天"
            let rawUpdated = task["updatedAt"].string ?? ""
            return PhoneAgentTopicItem(
                id: id,
                owner: owner,
                ownerName: meta.name,
                ownerAvatar: meta.avatar,
                title: rawTitle.isEmpty ? fallbackTitle : rawTitle,
                kind: kind,
                face: face,
                statusWords: words,
                tone: tone,
                updatedAt: PhoneTime.parse(task["updatedAt"]),
                rawUpdatedAt: rawUpdated,
                task: task
            )
        }

        var openTopicsByOwner: [String: [PhoneAgentTopicItem]] = [:]
        var archivedTopicsByOwner: [String: [PhoneAgentTopicItem]] = [:]
        var totalOpenCount = 0
        var totalArchivedCount = 0

        for (owner, list) in rawOpenByOwner {
            let mapped = list.map { makeTopicItem($0, owner: owner) }
            openTopicsByOwner[owner] = mapped
            totalOpenCount += mapped.count
        }
        for (owner, list) in rawArchivedByOwner {
            let mapped = list.map { makeTopicItem($0, owner: owner) }
            archivedTopicsByOwner[owner] = mapped
            totalArchivedCount += mapped.count
        }

        let sortedHandoffs = snapshot["handoffs"].array.sorted { a, b in
            let ka = (a["updatedAt"].string ?? "", a["id"].string ?? "")
            let kb = (b["updatedAt"].string ?? "", b["id"].string ?? "")
            return ka > kb
        }

        // 8. Delegate & Handoff classification per owner (matching web `workbench.ts` + `PhoneHandoffs.delegatedAttention`).
        let allDelegatedAttention = PhoneHandoffs.delegatedAttention(snapshot) { stoppingSessionIds.contains($0) }
        var delegatedAttentionByOwner: [String: [PhoneDelegatedTask]] = [:]
        for item in allDelegatedAttention {
            if let sourceHandoff = sortedHandoffs.first(where: {
                $0["status"].string == "started" && $0["targetSessionId"].string == item.id
            }),
               let sourceId = sourceHandoff["sourceSessionId"].string,
               let sourceTask = tasksById[sourceId],
               let owner = PhoneAgentChat.owner(sourceTask) {
                delegatedAttentionByOwner[owner, default: []].append(item)
            }
        }

        // Latest handoff per (owner, targetSessionId) supersedes earlier settled receipts on the same target.
        var seenTargetPerOwner: [String: Set<String>] = [:]
        var handoffsByOwner: [String: [PhoneAgentHandoffItem]] = [:]

        for handoff in sortedHandoffs {
            guard let id = handoff["id"].string,
                  let sourceId = handoff["sourceSessionId"].string,
                  let sourceTask = tasksById[sourceId],
                  let owner = PhoneAgentChat.owner(sourceTask) else { continue }
            let targetId = handoff["targetSessionId"].string
            let target = targetId.flatMap { tasksById[$0] }
            let isAgentDispatched = handoff["agentDispatched"].bool || handoff["autoReturn"].bool
            let isCodeTarget = target.map { !splitSpace || PhoneSpaces.of($0) == .code } ?? isAgentDispatched
            guard isCodeTarget else { continue }

            let status = handoff["status"].string ?? ""
            guard status != "withdrawn" && status != "closed" else { continue }

            let superseded: Bool = {
                guard let targetId else { return false }
                return !seenTargetPerOwner[owner, default: []].insert(targetId).inserted
            }()

            let meta = ownerMeta(owner)
            let deliveryState = handoff["agentDelivery"]["state"].string
            let deliveryReasonCode = handoff["agentDelivery"]["reason"].string
            let deliveryReason: String? = switch deliveryReasonCode {
            case "busy": "聊天正忙"
            case "rate-limit": "本小时自动接收已达上限"
            case "unattended": "需你发消息带入"
            default: nil
            }
            let hasDraft = handoff["hasDeliveryDraft"].bool

            let bucket: PhoneAgentHandoffItem.Bucket
            let words: String
            let tone: PhoneTone
            var canHandNow = false

            if superseded {
                bucket = .returned
                words = "已交回"
                tone = .done
            } else if status == "start-failed" {
                bucket = .attention
                words = "代码会话启动失败"
                tone = .failed
            } else if status == "start-unknown" {
                bucket = .attention
                words = "启动结果未知"
                tone = .warn
            } else if status == "starting" {
                bucket = .running
                words = "正在启动代码会话"
                tone = frozen ? .neutral : .running
            } else if status == "returned" {
                if deliveryState == "carry" {
                    bucket = .attention
                    words = "等下次发消息带给 Agent"
                    tone = .warn
                    canHandNow = true
                } else if deliveryState == "waiting" {
                    bucket = .waitingReturn
                    words = "正在交给 Agent"
                    tone = .neutral
                } else if deliveryState == "dropped" {
                    bucket = .returned
                    words = "没有交给 Agent"
                    tone = .failed
                } else if hasDraft {
                    bucket = .delivery
                    words = "交付草稿就绪"
                    tone = .warn
                } else {
                    bucket = .returned
                    words = deliveryState == "delivered" ? "Agent 已收到" : "已交回"
                    tone = .done
                }
            } else if let target, !target["archived"].bool {
                let tid = target["id"].string ?? ""
                let live = ["running", "waiting-approval"].contains(target["status"].string ?? "")
                if stoppingSessionIds.contains(tid) && live {
                    bucket = .running
                    words = "正在停止"
                    tone = .neutral
                } else if target["board"]["group"].string == "attention" || PhoneSessions.waitsOnYou(target, listedApproval: askingSessions.contains(tid)) {
                    bucket = .attention
                    words = "等你处理"
                    tone = .warn
                } else if target["board"]["group"].string == "running" || live {
                    bucket = .running
                    words = frozen ? "上次运行中" : "运行中"
                    tone = frozen ? .neutral : .running
                } else if handoff["returnScope"].string == "none" {
                    bucket = .returned
                    words = "无需交回"
                    tone = .neutral
                } else {
                    bucket = .waitingReturn
                    words = "待交回"
                    tone = .neutral
                }
            } else {
                bucket = handoff["returnScope"].string == "none" ? .returned : .waitingReturn
                words = handoff["returnScope"].string == "none" ? "已结束" : "待交回"
                tone = .neutral
            }

            let rawTitle = (target?["title"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = !rawTitle.isEmpty ? rawTitle : (status == "starting" ? "正在启动代码会话" : "代码会话")
            let branch = target?["worktree"]["branch"].string ?? target?["branch"].string
            let stamp = handoff["agentDelivery"]["since"].string ?? handoff["updatedAt"].string
            let item = PhoneAgentHandoffItem(
                id: id,
                owner: owner,
                ownerName: meta.name,
                ownerAvatar: meta.avatar,
                sourceSessionId: sourceId,
                targetSessionId: targetId,
                title: title,
                branch: branch,
                bucket: bucket,
                statusWords: words,
                deliveryReason: deliveryReason,
                tone: tone,
                canHandNow: canHandNow,
                hasDeliveryDraft: hasDraft,
                updatedAt: stamp.flatMap { PhoneTime.parse(.string($0)) },
                approval: targetId.flatMap { approvalTargets[$0] }
            )
            handoffsByOwner[owner, default: []].append(item)
        }

        // 9. Assemble per-Agent rows, workbench slices, and global overview lanes.
        var overviewRows: [PhoneAgentOverviewRow] = []
        var workbenches: [String: PhoneAgentWorkbenchSlice] = [:]
        var globalAttentionTopics: [PhoneAgentTopicItem] = []
        var globalProposals: [PhoneAgentProposalSummary] = []
        var globalActionableHandoffs: [PhoneAgentHandoffItem] = []
        var globalRunningTopics: [PhoneAgentTopicItem] = []
        var globalRunningHandoffs: [PhoneAgentHandoffItem] = []

        let delegatedIds = Set(allDelegatedAttention.map(\.id))

        for (entry, raw, gone) in baseEntries {
            let owner = entry.id
            let ownTopics = openTopicsByOwner[owner] ?? []
            let personalSession = PhoneAgentChat.session(snapshot, owner: owner)
            let chatSlotState = PhoneAgentChat.slot(snapshot, owner: owner)["state"].string
            let personalChatEmpty = chatSlotState == "empty"

            let attentionRank: (PhoneAgentTopicItem) -> Int = { item in
                if item.statusWords == "等你批准" { return 0 }
                if item.statusWords == "等你回答" { return 1 }
                return 2
            }
            let ownAttention = ownTopics
                .filter { $0.face == .waiting || ($0.face == .failed && $0.task["board"]["group"].string == "attention") }
                .sorted { a, b in
                    let ra = attentionRank(a), rb = attentionRank(b)
                    if ra != rb { return ra < rb }
                    return a.rawUpdatedAt > b.rawUpdatedAt
                }
            let ownRunning = ownTopics.filter { $0.face == .running }
            let otherTopics = ownTopics.filter { $0.id != personalSession }

            let ownHandoffs = handoffsByOwner[owner] ?? []
            let ownDelegated = delegatedAttentionByOwner[owner] ?? []
            // Handoffs needing attention that are NOT already represented in `DelegatedTaskRow` (`started` target in attention).
            let extraHandoffAttention = ownHandoffs.filter { item in
                guard item.bucket == .attention else { return false }
                if let targetId = item.targetSessionId, delegatedIds.contains(targetId) { return false }
                return true
            }
            let readyDeliveries = ownHandoffs.filter { $0.bucket == .delivery }
            let runningHandoffs = ownHandoffs.filter { $0.bucket == .running }
            let waitingReturn = ownHandoffs.filter { $0.bucket == .waitingReturn }
            let returnedHandoffs = ownHandoffs.filter { $0.bucket == .returned }

            let activeDelegatedCount = ownDelegated.count + extraHandoffAttention.count + readyDeliveries.count + runningHandoffs.count
            let delegatedNeeds = !ownDelegated.isEmpty || !extraHandoffAttention.isEmpty || !readyDeliveries.isEmpty

            let pendingProposals = gone ? 0 : Int(snapshot["agentProposals"][owner]["pending"].integer ?? 0)
            let ownReplies = gone ? [] : (repliesByOwner[owner] ?? [])
            let needsYouCount = ownAttention.count + ownDelegated.count + extraHandoffAttention.count + readyDeliveries.count + ownReplies.count + pendingProposals

            let ownSchedules = automationsByOwner[owner] ?? []
            let nextSchedule = ownSchedules
                .filter { $0["enabled"].bool && $0["nextRunAt"].string != nil }
                .compactMap { item -> (at: Date, raw: String, name: String)? in
                    guard let rawAt = item["nextRunAt"].string, let parsed = PhoneTime.parse(.string(rawAt)) else { return nil }
                    return (parsed, rawAt, item["name"].string ?? "定时任务")
                }
                .min { $0.raw < $1.raw }

            let attentionSessionIds = Set(ownAttention.map(\.id))
            let recentRuns: [PhoneAgentScheduleRunSummary] = ownSchedules.compactMap { item in
                guard let autoId = item["id"].string else { return nil }
                let run = item["lastRun"]
                guard run != .null, let state = run["state"].string, state != "running", state != "waiting" else { return nil }
                let runSession = run["sessionId"].string
                if let runSession, attentionSessionIds.contains(runSession) { return nil }
                let validSession = runSession.flatMap { tasksById[$0] != nil ? $0 : nil }
                let tone: PhoneTone = state == "failed" ? .failed : state == "unknown" ? .warn : state == "completed" ? .done : .neutral
                return PhoneAgentScheduleRunSummary(
                    automationId: autoId,
                    name: item["name"].string ?? "定时任务",
                    owner: owner,
                    ownerName: entry.name,
                    ownerAvatar: entry.avatar,
                    sessionId: validSession,
                    stateWords: PhoneAgents.runWords(state),
                    tone: tone,
                    at: PhoneTime.parse(run["at"])
                )
            }.sorted { ($0.at ?? .distantPast) > ($1.at ?? .distantPast) }

            let liveWords: String? = {
                guard connected else { return nil }
                if let firstWait = ownAttention.first { return firstWait.statusWords ?? "等你处理" }
                if let firstRun = ownRunning.first { return firstRun.statusWords ?? "运行中" }
                return entry.face.words
            }()

            let latestTopic = ownTopics.first
            let helperLine: String = {
                if entry.face != .idle, entry.face != .resting {
                    let words = liveWords ?? entry.face.words ?? "运行中"
                    return frozen ? "上次状态：\(words)" : words
                }
                if !entry.available && entry.destination == .local {
                    return !entry.duty.isEmpty ? entry.duty : "现在不能开始"
                }
                if !entry.duty.isEmpty { return entry.duty }
                if let latestTopic { return latestTopic.title }
                return "还没聊过"
            }()

            var capabilities: [String] = []
            if raw != .null {
                if raw["canDispatchCode"].bool { capabilities.append("代码派发") }
                if raw["canConsultAgents"].bool { capabilities.append("联系其他 Agent") }
                if raw["canUseGitHub"].bool {
                    let repoCount = raw["githubRepos"].array.count
                    capabilities.append(repoCount > 0 ? "GitHub（\(repoCount)）" : "GitHub")
                }
                if raw["canSearchWeb"].bool { capabilities.append("联网搜索") }
            }

            let harnessLabel = entry.harnessId.flatMap { hid in
                harnessesById[hid].map(PhoneStart.engineName) ?? hid
            }

            let waitingSessionId = ownAttention.first?.id
            let prefetchSessionId = waitingSessionId ?? personalSession ?? latestTopic?.id
            let personalChatUpdatedAt = personalSession.flatMap { sid in ownTopics.first(where: { $0.id == sid })?.updatedAt }

            let overviewRow = PhoneAgentOverviewRow(
                entry: entry,
                gone: gone,
                liveWords: liveWords,
                helperLine: helperLine,
                latestTopicTitle: latestTopic?.title,
                updatedAt: latestTopic?.updatedAt,
                nextRunAt: nextSchedule?.at,
                nextRunName: nextSchedule?.name,
                activeDelegatedCount: activeDelegatedCount,
                delegatedNeedsAttention: delegatedNeeds,
                pendingProposals: pendingProposals,
                pendingReplies: ownReplies.count,
                needsYouCount: needsYouCount,
                waitingSessionId: waitingSessionId,
                personalSessionId: personalSession,
                personalChatEmpty: personalChatEmpty,
                personalChatUpdatedAt: personalChatUpdatedAt,
                prefetchSessionId: prefetchSessionId,
                openTopicCount: ownTopics.count,
                capabilities: capabilities
            )
            overviewRows.append(overviewRow)

            workbenches[owner] = PhoneAgentWorkbenchSlice(
                owner: owner,
                entry: entry,
                harnessLabel: harnessLabel,
                canAutomate: raw["canAutomate"].bool,
                capabilities: capabilities,
                personalSessionId: personalSession,
                personalChatEmpty: personalChatEmpty,
                attentionTopics: ownAttention,
                delegatedAttention: ownDelegated,
                handoffAttention: extraHandoffAttention,
                readyDeliveries: readyDeliveries,
                replyAttention: ownReplies,
                pendingProposals: pendingProposals,
                needsYouCount: needsYouCount,
                runningTopics: ownRunning,
                runningHandoffs: runningHandoffs,
                waitingReturn: waitingReturn,
                returnedHandoffs: returnedHandoffs,
                otherTopics: otherTopics,
                openTopics: ownTopics,
                schedules: ownSchedules,
                recentRuns: recentRuns
            )

            globalAttentionTopics.append(contentsOf: ownAttention)
            if pendingProposals > 0, !gone {
                globalProposals.append(PhoneAgentProposalSummary(
                    owner: owner,
                    ownerName: entry.name,
                    ownerAvatar: entry.avatar,
                    count: pendingProposals
                ))
            }
            globalActionableHandoffs.append(contentsOf: readyDeliveries)
            globalActionableHandoffs.append(contentsOf: extraHandoffAttention)
            globalRunningTopics.append(contentsOf: ownRunning)
            globalRunningHandoffs.append(contentsOf: runningHandoffs)
        }

        globalAttentionTopics.sort { a, b in
            let ra = a.statusWords == "等你批准" ? 0 : a.statusWords == "等你回答" ? 1 : 2
            let rb = b.statusWords == "等你批准" ? 0 : b.statusWords == "等你回答" ? 1 : 2
            if ra != rb { return ra < rb }
            return a.rawUpdatedAt > b.rawUpdatedAt
        }
        globalRunningTopics.sort { $0.rawUpdatedAt > $1.rawUpdatedAt }

        // 10. Topic groups (`全部聊天` and `已归档`), including orphan open & archived topics of deleted Agents.
        var openGroups: [PhoneAgentTopicGroup] = []
        var archivedGroups: [PhoneAgentTopicGroup] = []
        var listedOpenOwners = Set<String>()
        var listedArchivedOwners = Set<String>()

        for row in overviewRows {
            let openList = openTopicsByOwner[row.id] ?? []
            if !openList.isEmpty {
                listedOpenOwners.insert(row.id)
                openGroups.append(PhoneAgentTopicGroup(
                    id: row.id,
                    name: row.entry.name,
                    avatar: row.entry.avatar,
                    gone: row.gone,
                    topics: openList
                ))
            }
            let archList = archivedTopicsByOwner[row.id] ?? []
            if !archList.isEmpty {
                listedArchivedOwners.insert(row.id)
                archivedGroups.append(PhoneAgentTopicGroup(
                    id: row.id,
                    name: row.entry.name,
                    avatar: row.entry.avatar,
                    gone: row.gone,
                    topics: archList
                ))
            }
        }
        let orphanOpen = discoveredOwnerOrder
            .filter { !listedOpenOwners.contains($0) }
            .flatMap { openTopicsByOwner[$0] ?? [] }
            .sorted { $0.rawUpdatedAt > $1.rawUpdatedAt }
        if !orphanOpen.isEmpty {
            openGroups.append(PhoneAgentTopicGroup(
                id: "deleted-open-orphans",
                name: "已删除的 Agent",
                avatar: .unknown,
                gone: true,
                topics: orphanOpen
            ))
        }
        let orphanArchived = discoveredOwnerOrder
            .filter { !listedArchivedOwners.contains($0) }
            .flatMap { archivedTopicsByOwner[$0] ?? [] }
            .sorted { $0.rawUpdatedAt > $1.rawUpdatedAt }
        if !orphanArchived.isEmpty {
            archivedGroups.append(PhoneAgentTopicGroup(
                id: "deleted-orphans",
                name: "已删除的 Agent",
                avatar: .unknown,
                gone: true,
                topics: orphanArchived
            ))
        }

        // 11. Schedule groups (`定时任务`), grouped by Agent in roster order + deleted-Agent schedules read-only.
        var schedGroups: [PhoneAgentScheduleGroup] = []
        var listedSchedOwners = Set<String>()
        for (entry, raw, gone) in baseEntries where !gone {
            listedSchedOwners.insert(entry.id)
            let list = automationsByOwner[entry.id] ?? []
            schedGroups.append(PhoneAgentScheduleGroup(
                id: entry.id,
                name: entry.name,
                avatar: entry.avatar,
                gone: false,
                available: entry.available,
                canAutomate: raw["canAutomate"].bool,
                agentRecord: entry.general ? .null : raw,
                automations: list
            ))
        }
        let orphanSchedules = snapshot["automations"].array.filter { item in
            guard let owner = item["customAgentId"].string else { return true }
            return !listedSchedOwners.contains(owner)
        }
        if !orphanSchedules.isEmpty {
            schedGroups.append(PhoneAgentScheduleGroup(
                id: "deleted-schedules",
                name: "已删除的 Agent",
                avatar: .unknown,
                gone: true,
                available: false,
                canAutomate: false,
                agentRecord: .null,
                automations: orphanSchedules
            ))
        }

        return PhoneAgentsDashboard(
            rows: overviewRows,
            attentionTopics: globalAttentionTopics,
            delegatedAttention: allDelegatedAttention,
            replyAttention: allReplies,
            proposalAttention: globalProposals,
            actionableHandoffs: globalActionableHandoffs,
            runningTopics: globalRunningTopics,
            runningHandoffs: globalRunningHandoffs,
            openTopicGroups: openGroups,
            archivedTopicGroups: archivedGroups,
            scheduleGroups: schedGroups,
            workbenches: workbenches,
            openTopicCount: totalOpenCount,
            archivedTopicCount: totalArchivedCount,
            totalScheduleCount: allAutomationsCount,
            enabledScheduleCount: allEnabledCount
        )
    }

    private init(
        rows: [PhoneAgentOverviewRow],
        attentionTopics: [PhoneAgentTopicItem],
        delegatedAttention: [PhoneDelegatedTask],
        replyAttention: [PhoneSourceReply.Attention],
        proposalAttention: [PhoneAgentProposalSummary],
        actionableHandoffs: [PhoneAgentHandoffItem],
        runningTopics: [PhoneAgentTopicItem],
        runningHandoffs: [PhoneAgentHandoffItem],
        openTopicGroups: [PhoneAgentTopicGroup],
        archivedTopicGroups: [PhoneAgentTopicGroup],
        scheduleGroups: [PhoneAgentScheduleGroup],
        workbenches: [String: PhoneAgentWorkbenchSlice],
        openTopicCount: Int,
        archivedTopicCount: Int,
        totalScheduleCount: Int,
        enabledScheduleCount: Int
    ) {
        self.rows = rows
        self.attentionTopics = attentionTopics
        self.delegatedAttention = delegatedAttention
        self.replyAttention = replyAttention
        self.proposalAttention = proposalAttention
        self.actionableHandoffs = actionableHandoffs
        self.runningTopics = runningTopics
        self.runningHandoffs = runningHandoffs
        self.openTopicGroups = openTopicGroups
        self.archivedTopicGroups = archivedTopicGroups
        self.scheduleGroups = scheduleGroups
        self.workbenches = workbenches
        self.openTopicCount = openTopicCount
        self.archivedTopicCount = archivedTopicCount
        self.totalScheduleCount = totalScheduleCount
        self.enabledScheduleCount = enabledScheduleCount
    }

    private static let gregorianCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .autoupdatingCurrent
        return calendar
    }()
    private static let imWeekdays = ["", "周日", "周一", "周二", "周三", "周四", "周五", "周六"]

    /** Formats future or past timestamps cleanly for schedule next-run and handoff rows (`今天 09:00`, `明天 09:00`, `12/18 09:00`). */
    public static func whenWords(_ date: Date, now: Date = Date()) -> String {
        if date <= now { return PhoneTime.relative(date, now: now) }
        let calendar = gregorianCalendar
        let dayDiff = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        let clock = PhoneTime.clock(date)
        if dayDiff == 0 { return clock }
        if dayDiff == 1 { return "明天 \(clock)" }
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let nowYear = calendar.component(.year, from: now)
        let day = "\(parts.month ?? 0)月\(parts.day ?? 0)日 \(clock)"
        return parts.year == nowYear ? day : "\(parts.year ?? 0)年\(day)"
    }

    /** Formats a chat timestamp in compact Feishu/IM style (`21:02`, `昨天`, `周一`, `12/15`, `25/12/15`). */
    public static func formatImTime(_ date: Date?, now: Date = Date()) -> String? {
        guard let date else { return nil }
        let calendar = gregorianCalendar
        let nowDay = calendar.startOfDay(for: now)
        let targetDay = calendar.startOfDay(for: date)
        let dayDiff = calendar.dateComponents([.day], from: targetDay, to: nowDay).day ?? 0
        if dayDiff == 0 { return PhoneTime.clock(date) }
        if dayDiff == 1 { return "昨天" }
        if dayDiff > 1 && dayDiff < 7 {
            let idx = calendar.component(.weekday, from: date)
            if idx >= 1 && idx < imWeekdays.count { return imWeekdays[idx] }
        }
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let nowYear = calendar.component(.year, from: now)
        let month = parts.month ?? 0
        let day = parts.day ?? 0
        if parts.year == nowYear { return "\(month)/\(day)" }
        return "\((parts.year ?? 0) % 100)/\(month)/\(day)"
    }

    /**
     * Single-pass O(A + R) projection merging 1:1 Agents and Chat Rooms into:
     * - `pinned`: mixed pinned tiles ordered stably by `pinnedAt` ascending (oldest pin stays left-to-right).
     * - `feed`: unified real-IM recent-reply stream ordered strictly by latest actual reply/message descending.
     */
    public static func unifiedChats(
        rows: [PhoneAgentOverviewRow],
        rooms: [PhoneRoomSummary],
        connected: Bool,
        optimisticPins: [String: String?] = [:]
    ) -> (pinned: [PhoneUnifiedChatItem], feed: [PhoneUnifiedChatItem]) {
        var avatarById: [String: PhoneAgentAvatar] = [:]
        var nameById: [String: String] = [:]
        avatarById.reserveCapacity(rows.count)
        nameById.reserveCapacity(rows.count)
        for row in rows {
            avatarById[row.id] = row.entry.avatar
            nameById[row.id] = row.entry.name
        }

        var items: [PhoneUnifiedChatItem] = []
        items.reserveCapacity(rows.count + rooms.count)

        for row in rows {
            let key = "agent:\(row.id)"
            let pinnedAt: String? = {
                if let override = optimisticPins[key] { return override }
                return row.entry.pinnedAt
            }()
            let last = row.entry.lastMessage
            let activityAt = row.personalChatEmpty ? nil : last?.at
            let activityDate: Date? = {
                if row.personalChatEmpty { return nil }
                if let last, let parsed = PhoneTime.parse(.string(last.at)) { return parsed }
                if row.personalSessionId != nil { return row.personalChatUpdatedAt }
                return row.updatedAt
            }()

            let prefix: String?
            let preview: String
            let tone: PhoneTone
            if connected && row.entry.face == .running {
                prefix = nil
                preview = row.liveWords ?? "正在处理…"
                tone = .running
            } else if connected && row.entry.face == .waiting {
                prefix = nil
                preview = row.liveWords ?? "等你处理"
                tone = .warn
            } else if connected && row.entry.face == .failed {
                prefix = nil
                preview = row.liveWords ?? "运行失败"
                tone = .failed
            } else if let last {
                prefix = last.role == "user" ? "你" : nil
                preview = last.preview
                tone = .neutral
            } else if !row.entry.available && row.entry.destination == .local {
                prefix = nil
                preview = row.entry.duty.isEmpty ? "现在不能开始" : row.entry.duty
                tone = .neutral
            } else {
                prefix = nil
                preview = row.entry.duty.isEmpty ? "还没聊过" : row.entry.duty
                tone = .neutral
            }

            items.append(PhoneUnifiedChatItem(
                id: key,
                rawId: row.id,
                kind: .agent,
                title: row.entry.name,
                pinnedAt: pinnedAt,
                activityAt: activityAt,
                activityDate: activityDate,
                face: connected ? row.entry.face : (row.entry.face == .running || row.entry.face == .waiting ? .idle : row.entry.face),
                previewPrefix: prefix,
                previewText: preview,
                previewTone: tone,
                memberAvatars: [row.entry.avatar],
                row: row,
                room: nil
            ))
        }

        for room in rooms {
            let key = "room:\(room.id)"
            let pinnedAt: String? = {
                if let override = optimisticPins[key] { return override }
                return room.pinnedAt
            }()
            let baseRoomAt = room.lastMessage?.at ?? (room.messageCount > 0 ? room.updatedAt : room.createdAt)
            let latestSpeakerAt = room.activeSpeakers.map(\.startedAt).max()
            let activityAt = (latestSpeakerAt != nil && latestSpeakerAt! > baseRoomAt) ? latestSpeakerAt! : baseRoomAt
            let activityDate = PhoneTime.parse(.string(activityAt))

            let face: PhoneAgentFace = {
                if let attn = room.attention { return attn.kind == .failed ? .failed : .waiting }
                if room.stoppedByRelayLimit { return .waiting }
                if !room.activeSpeakers.isEmpty { return .running }
                return .idle
            }()

            let prefix: String?
            let preview: String
            let tone: PhoneTone
            if connected, let attn = room.attention {
                prefix = nil
                preview = attn.kind == .limit ? "停住了，等你继续" : attn.label
                tone = attn.kind == .failed ? .failed : .warn
            } else if connected, let speaker = room.activeSpeakers.first {
                let speakerName = nameById[speaker.agentId]
                prefix = speakerName
                preview = speaker.activity ?? "正在回应…"
                tone = .running
            } else if let last = room.lastMessage {
                if last.authorKind == "person" {
                    prefix = "你"
                } else if last.authorKind == "agent" {
                    prefix = last.authorName ?? last.authorAgentId.flatMap { nameById[$0] }
                } else {
                    prefix = nil
                }
                preview = last.preview
                tone = .neutral
            } else {
                prefix = nil
                preview = "\(room.memberIds.count) 位成员"
                tone = .neutral
            }

            let avatars = room.memberIds.prefix(4).map { avatarById[$0] ?? .unknown }
            items.append(PhoneUnifiedChatItem(
                id: key,
                rawId: room.id,
                kind: .room,
                title: room.title,
                pinnedAt: pinnedAt,
                activityAt: activityAt,
                activityDate: activityDate,
                face: connected ? face : (face == .running || face == .waiting ? .idle : face),
                previewPrefix: prefix,
                previewText: preview,
                previewTone: tone,
                memberAvatars: avatars,
                row: nil,
                room: room
            ))
        }

        let pinned = items
            .filter { $0.pinnedAt != nil }
            .sorted { lhs, rhs in
                let a = lhs.pinnedAt ?? ""
                let b = rhs.pinnedAt ?? ""
                if a != b { return a < b }
                return lhs.id < rhs.id
            }

        let feed = items.sorted { lhs, rhs in
            let a = lhs.activityDate?.timeIntervalSince1970 ?? -1
            let b = rhs.activityDate?.timeIntervalSince1970 ?? -1
            if a != b { return a > b }
            let sa = lhs.activityAt ?? ""
            let sb = rhs.activityAt ?? ""
            if sa != sb { return sa > sb }
            return lhs.id < rhs.id
        }

        return (pinned, feed)
    }

    /** Highest-priority status badge and VoiceOver summary for pinned items hidden inside a collapsed 我的 Agent 置顶 dock. */
    public static func pinnedFoldSummary(items: [PhoneUnifiedChatItem], connected: Bool) -> PhoneFoldSummary? {
        guard connected, !items.isEmpty else { return nil }
        var waiting = 0, failed = 0, running = 0
        for item in items {
            switch item.face {
            case .waiting: waiting += 1
            case .failed: failed += 1
            case .running: running += 1
            case .idle, .resting: break
            }
        }
        let dominant: PhoneFoldSummary.Mark? =
            waiting > 0 ? .waiting :
            failed > 0 ? .failed :
            running > 0 ? .running : nil
        guard let dominant else { return nil }
        var parts: [String] = []
        if waiting > 0 { parts.append("\(waiting) 个等你处理") }
        if failed > 0 { parts.append("\(failed) 个失败") }
        if running > 0 { parts.append("\(running) 个运行中") }
        return PhoneFoldSummary(mark: dominant, words: parts.joined(separator: " · "))
    }
}

/** One item (either a 1:1 Personal Agent or an Agent Chat Room) in the unified IM pinned bar & recent-reply feed. */
public struct PhoneUnifiedChatItem: Equatable, Sendable, Identifiable {
    public enum Kind: String, Equatable, Sendable { case agent, room }
    public let id: String
    public let rawId: String
    public let kind: Kind
    public let title: String
    public let pinnedAt: String?
    public let activityAt: String?
    public let activityDate: Date?
    public let face: PhoneAgentFace
    public let previewPrefix: String?
    public let previewText: String
    public let previewTone: PhoneTone
    public let memberAvatars: [PhoneAgentAvatar]
    public let row: PhoneAgentOverviewRow?
    public let room: PhoneRoomSummary?
}
