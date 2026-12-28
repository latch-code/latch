import Foundation

/** The root places of the App, in the web's order and words. */
public enum PhoneTab: String, Hashable, Sendable, CaseIterable { case code, agents, apps, settings }

public struct PhoneTabEntry: Equatable, Sendable, Identifiable {
    public let id: PhoneTab
    public let label: String
    public let symbol: String
}

public enum PhoneTabs {
    /** Code, 我的 Agent where the Host has them, 应用 where plugin pages are applied, and 设置. */
    public static func entries(_ snapshot: NativeJSON, selected: PhoneTab? = nil) -> [PhoneTabEntry] {
        var result = [PhoneTabEntry(id: .code, label: "项目", symbol: "folder")]
        if snapshot["catalog"]["features"]["customAgents"].bool || (snapshot == .null && selected == .agents) {
            result.append(PhoneTabEntry(id: .agents, label: "Agent 与群聊", symbol: "person.crop.circle"))
        }
        if !PhoneApps.listed(snapshot).isEmpty { result.append(PhoneTabEntry(id: .apps, label: "应用", symbol: "square.grid.2x2")) }
        result.append(PhoneTabEntry(id: .settings, label: "设置", symbol: "gearshape"))
        return result
    }
    /** The Code dot counts its listed rows; the total can also include an approval whose session is absent. */
    public static func waitingCount(_ snapshot: NativeJSON, space: PhoneSpace? = nil) -> Int {
        let rawTasks = snapshot["tasks"].array
        let reviewIds = Set(rawTasks.compactMap { $0["reviewOf"] != .null ? $0["id"].string : nil })
        let roomIds = Set(rawTasks.compactMap { $0["roomOf"] != .null ? $0["id"].string : nil })
            .union(PhoneSpaces.roomSessionIds(in: snapshot))
        let split = PhoneSpaces.split(snapshot)
        let placed = Dictionary(rawTasks.compactMap { task -> (String, PhoneSpace)? in
            guard let id = task["id"].string, !reviewIds.contains(id) else { return nil }
            return (id, split ? (roomIds.contains(id) ? .agents : PhoneSpaces.of(task)) : .code)
        }, uniquingKeysWith: { first, _ in first })
        let here: (String) -> Bool = { id in
            !reviewIds.contains(id) && (space == nil || placed[id] == space)
        }
        let asking = Set(PhoneSessions.listedApprovals(snapshot).filter(here))
        let shown = Set(rawTasks.compactMap { task -> String? in
            guard let id = task["id"].string, !task["archived"].bool, here(id) else { return nil }
            if roomIds.contains(id) {
                let kind = PhoneSessions.waitKind(task, listedApproval: asking.contains(id))
                return (kind == "approval" || kind == "question") ? id : nil
            }
            // 我的 Agent still signals live decisions, as its roster and chats do.
            let waiting = space == .agents ? PhoneSessions.waitsOnYou(task, listedApproval: asking.contains(id))
                : PhoneSessions.inAttention(task, listedApproval: asking.contains(id))
            return waiting ? id : nil
        })
        var total = shown.count
        if space != .agents {
            let coordinatorIds = Set(snapshot["projectCoordinators"].array.compactMap { record -> String? in
                let lead = record["coordinator"]
                guard lead["status"].string == "waiting-approval" || (lead["pendingQuestions"].integer ?? 0) > 0 else { return nil }
                return lead["sessionId"].string
            })
            total += coordinatorIds.subtracting(shown).subtracting(space == nil ? asking : []).count
        }
        if space == .agents || space == nil {
            for room in snapshot["agentRooms"].array {
                guard !room["archived"].bool else { continue }
                let attention = room["attention"]
                let hasAttention = attention != .null
                let relayPaused = room["pausedReason"].string == "relay-limit"
                guard hasAttention || relayPaused else { continue }
                if let sid = attention["sessionId"].string, shown.contains(sid) { continue }
                total += 1
            }
        }
        if space != nil { return total }
        return total + asking.subtracting(rawTasks.compactMap { $0["id"].string }).count
    }
    /** An amber dot on Code, never a number, while another place is on screen; it counts Code's own sessions. */
    public static func codeDot(_ snapshot: NativeJSON, current: PhoneTab) -> Bool {
        current != .code && waitingCount(snapshot, space: .code) > 0
    }
    /** The same on 我的 Agent, for its own topics. */
    public static func agentsDot(_ snapshot: NativeJSON, current: PhoneTab) -> Bool {
        current != .agents && PhoneSpaces.split(snapshot) && waitingCount(snapshot, space: .agents) > 0
    }
}

/** Code and 我的 Agent, the two places a session belongs to. */
public enum PhoneSpace: String, Equatable, Sendable { case code, agents }

/**
 * Where a session belongs, by the web's rule (`spaceOf`): one of your Agents' sessions, a conversation with 通用, and
 * chat-room backing sessions are 我的 Agent's; every other one is Code's. Review children and chat-room backing sessions
 * never appear in ordinary session lists. A Host without 我的 Agent has Code alone, and every visible session is there.
 */
public enum PhoneSpaces {
    /** Hidden Host-managed backing sessions (`reviewOf` cross-agent review children and `roomOf` chat-room member sessions). */
    public static func isHiddenAuxiliary(_ task: NativeJSON) -> Bool {
        task["reviewOf"] != .null || task["roomOf"] != .null || task["projectCoordinatorOf"] != .null
    }
    public static func split(_ snapshot: NativeJSON) -> Bool { snapshot["catalog"]["features"]["customAgents"].bool }
    public static func of(_ task: NativeJSON) -> PhoneSpace {
        task["agent"] != .null || task["generalChat"].bool || task["roomOf"] != .null ? .agents : .code
    }
    /** Backing session IDs referenced by live `agentRooms` summaries (defense-in-depth alongside `TaskSummary.roomOf`). */
    static func roomSessionIds(in snapshot: NativeJSON) -> Set<String> {
        var ids = Set<String>()
        for room in snapshot["agentRooms"].array {
            for speaker in room["activeSpeakers"].array {
                if let sid = speaker["sessionId"].string, !sid.isEmpty { ids.insert(sid) }
            }
            if let sid = room["attention"]["sessionId"].string, !sid.isEmpty { ids.insert(sid) }
        }
        return ids
    }
    /** The sessions a place lists. */
    public static func tasks(_ snapshot: NativeJSON, in space: PhoneSpace) -> [NativeJSON] {
        let roomIds = roomSessionIds(in: snapshot)
        let tasks = snapshot["tasks"].array.filter { task in
            guard !isHiddenAuxiliary(task) else { return false }
            if !roomIds.isEmpty, let id = task["id"].string, roomIds.contains(id) { return false }
            return true
        }
        guard split(snapshot) else { return space == .code ? tasks : [] }
        return tasks.filter { of($0) == space }
    }
    /** Whether a session open in Code belongs to the other place, so going back to Code leaves it. */
    public static func belongsElsewhere(_ snapshot: NativeJSON, sessionId: String?, from space: PhoneSpace) -> Bool {
        guard split(snapshot), let sessionId, let task = snapshot["tasks"].array.first(where: { $0["id"].string == sessionId }) else { return false }
        return of(task) != space
    }
}

/** Applied plugin pages (`formatVersion: 2`, `apps[]`). iOS does not execute plugin JS bundles; it inspects metadata, capabilities, originated sessions, data status, and diagnostics. */
public struct PhoneAppEntry: Equatable, Sendable, Identifiable {
    public let pluginId: String
    public let appId: String
    public let title: String
    public let pluginName: String
    public let plugin: String
    public let version: String?
    public let revision: String?
    public let icon: String?
    public let status: PhoneAppPageStatus
    public let dataVersion: Int
    public let bundleHash: String?
    public let hasStorage: Bool
    public let canStartTasks: Bool
    public let rawCapabilities: NativeJSON
    public var id: String { pluginId + "/" + appId }

    public var isBuilt: Bool {
        guard let bundleHash, !bundleHash.isEmpty else { return false }
        return true
    }

    public var pluginLine: String {
        if let version, !version.isEmpty {
            return "\(plugin) · v\(version)"
        }
        return plugin
    }
}

public enum PhoneApps {
    public static func listed(_ snapshot: NativeJSON) -> [PhoneAppEntry] {
        snapshot["apps"].array.compactMap { page in
            // A plugin's settings page (`placement: settings`) belongs to 设置 › 插件, which this app does not show.
            guard page["status"].string != "disabled", page["placement"].string != "settings",
                let pluginId = page["pluginId"].string, let appId = page["appId"].string else { return nil }
            let pluginName = page["pluginName"].string ?? pluginId
            let caps = page["capabilities"]
            let storageScopes = caps["storage"].array.compactMap(\.string)
            return PhoneAppEntry(
                pluginId: pluginId,
                appId: appId,
                title: page["title"].string ?? appId,
                pluginName: pluginName,
                plugin: "插件 · " + pluginName,
                version: page["version"].string.flatMap { $0.isEmpty ? nil : $0 },
                revision: page["revision"].string.flatMap { $0.isEmpty ? nil : $0 },
                icon: page["icon"].string,
                status: PhoneAppPageStatus(raw: page["status"].string),
                dataVersion: Int(page["dataVersion"].integer ?? 1),
                bundleHash: page["bundleHash"].string.flatMap { $0.isEmpty ? nil : $0 },
                hasStorage: !storageScopes.isEmpty,
                canStartTasks: caps["tasks.start"] != .null,
                rawCapabilities: caps
            )
        }
    }

    /** 「来自 <页面名>」 for a session originated by an App page, matching web `originTitle` in `plugin-pages/model.ts`. */
    public static func originLabel(_ task: NativeJSON, snapshot: NativeJSON) -> String? {
        guard let origin = task["origin"]["app"].string, !origin.isEmpty else { return nil }
        let matched = snapshot["apps"].array.first { page in
            guard let pid = page["pluginId"].string, let aid = page["appId"].string else { return false }
            return "\(pid)/\(aid)" == origin
        }
        let title = matched?["title"].string ?? "插件页面"
        return "来自 " + title
    }
}

/** Whether this device sees 我的 Agent, and in what state. */
public enum PhoneAgentAccess: String, Equatable, Sendable {
    /** The Host has no such domain. */
    case hidden
    /** The list is being read; no private entries are available to present yet. */
    case loading
    /** A smaller data scope: what is locked, never an empty list. */
    case locked
    /** A phone gets the list only inside a content window; it opens as a conversation does. */
    case closed
    /** The Host is confirming an earlier write and leaves the list out meanwhile. */
    case confirming
    case ready
}

/**
 * The face or dot-matrix icon the Host gave an Agent: brackets around two eyes or a 7x7 dot matrix in one muted hue,
 * grey where it is unknown. An Agent with a picture (`kind: "image"`) keeps its face or dot-matrix icon beside it, and
 * this App draws that fallback until it shows pictures.
 */
public struct PhoneAgentAvatar: Hashable, Sendable {
    public static let brackets = ["round", "curly", "square", "angle"]
    public static let eyeKinds = ["dot", "arc", "oval", "sleepy"]
    public static let hues = [
        "ink", "slate", "pine", "plum", "wisteria", "cocoa", "sand", "moss", "mist",
        "cobalt", "teal", "rose", "coral",
    ]
    public static let unknown = PhoneAgentAvatar(bracket: "round", eyes: "dot", hue: "neutral", kind: "matrix", icon: "ghost", tone: "spark")
    public let kind: String
    public let bracket: String
    public let eyes: String
    public let hue: String
    public let icon: String?
    public let tone: String

    public init(bracket: String, eyes: String, hue: String, kind: String = "matrix", icon: String? = nil, tone: String = "spark") {
        self.kind = kind
        self.bracket = bracket
        self.eyes = eyes
        self.hue = hue
        self.icon = icon
        self.tone = tone
    }

    /** Wire JSON accepted by Host create and patch endpoints (always saves dot-matrix). */
    public func json() -> NativeJSON {
        let resolvedIcon = icon.flatMap { PhoneAgentMatrix.spec(for: $0) != nil ? $0 : nil }
            ?? PhoneAgentMatrix.fallbackIcon(bracket: bracket, eyes: eyes)
        return .object([
            "kind": .string("matrix"),
            "bracket": .string(bracket),
            "eyes": .string(eyes),
            "hue": .string(hue),
            "icon": .string(resolvedIcon),
            "tone": .string(PhoneAgentMatrix.tones.contains(tone) ? tone : "spark"),
        ])
    }

    /**
     * A dot-matrix icon of known parts (mapping legacy `face` records deterministically to dot-matrix).
     * Anything else (a kind or value from a later Host) draws as the neutral grey fallback.
     */
    public static func parse(_ value: NativeJSON) -> PhoneAgentAvatar {
        guard let kind = value["kind"].string, kind == "face" || kind == "matrix" || kind == "image",
              let bracket = value["bracket"].string, brackets.contains(bracket),
              let eyes = value["eyes"].string, eyeKinds.contains(eyes),
              let hue = value["hue"].string, hues.contains(hue) else { return unknown }
        if kind == "matrix" {
            guard let icon = value["icon"].string, PhoneAgentMatrix.spec(for: icon) != nil else { return unknown }
            let rawTone = value["tone"].string
            if let rawTone, !PhoneAgentMatrix.tones.contains(rawTone) { return unknown }
            return PhoneAgentAvatar(bracket: bracket, eyes: eyes, hue: hue, kind: "matrix", icon: icon, tone: rawTone ?? "spark")
        }
        if kind == "image", let icon = value["icon"].string, PhoneAgentMatrix.spec(for: icon) != nil {
            let rawTone = value["tone"].string
            let resolvedTone = (rawTone.flatMap { PhoneAgentMatrix.tones.contains($0) ? $0 : nil }) ?? "spark"
            return PhoneAgentAvatar(bracket: bracket, eyes: eyes, hue: hue, kind: "matrix", icon: icon, tone: resolvedTone)
        }
        let fallback = PhoneAgentMatrix.fallbackIcon(bracket: bracket, eyes: eyes)
        return PhoneAgentAvatar(bracket: bracket, eyes: eyes, hue: hue, kind: "matrix", icon: fallback, tone: "spark")
    }
}

/** What an Agent's face shows beside its state word. 刚完成 is a moment the view plays, not a state. */
public enum PhoneAgentFace: String, Equatable, Sendable {
    case idle, running, waiting, failed, resting
    /** The word beside the face, where the state has one; 休息 says 不可用 through the availability line. */
    public var words: String? {
        switch self {
        case .running: "运行中"
        case .waiting: "等你处理"
        case .failed: "失败"
        case .idle, .resting: nil
        }
    }
}

/** A binding is navigation to a separately paired computer. Unknown formats must never enable a local send. */
public enum PhoneAgentDestination: Equatable, Sendable {
    case local, remote(hostId: String, agentId: String), invalid

    public init(_ agent: NativeJSON) {
        guard let value = agent.object["workComputer"] else { self = .local; return }
        guard let host = value["hostId"].string, LinkBytes.matches(host, "[a-z2-7]{52}"),
              let id = value["agentId"].string, PhoneAgents.validId(id), id != PhoneAgents.generalId else { self = .invalid; return }
        self = .remote(hostId: host, agentId: id)
    }

    public var localBlocker: String? {
        switch self {
        case .local: nil
        case .remote: "请到工作电脑上的助手发送消息。"
        case .invalid: "工作电脑信息无效，请在原电脑上重新选择。"
        }
    }

    public func agentId(on registeredHost: String, from sourceHost: String) -> String? {
        guard case let .remote(host, target) = self, host == registeredHost, registeredHost != sourceHost else { return nil }
        return target
    }
}

/** Bounded single-line preview of the latest reply in a 1:1 Agent's personal chat (only inside content window). */
public struct PhoneAgentLastMessage: Equatable, Sendable {
    public let at: String
    public let role: String
    public let preview: String

    public init(at: String, role: String, preview: String) {
        self.at = at
        self.role = role
        self.preview = preview
    }

    public static func parse(_ value: NativeJSON) -> PhoneAgentLastMessage? {
        guard let at = value["at"].string, !at.isEmpty,
              let role = value["role"].string, !role.isEmpty,
              let preview = value["preview"].string, !preview.isEmpty else { return nil }
        return PhoneAgentLastMessage(at: at, role: role, preview: preview)
    }
}

public struct PhoneAgentEntry: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let general: Bool
    public let avatar: PhoneAgentAvatar
    /** From the Agent's own sessions; 通用 stays idle. */
    public let face: PhoneAgentFace
    public let duty: String
    /** 「Harness · 模型」, or for 通用 that each session picks its own. */
    public let runs: String
    public let harnessId: String?
    /** Where its sessions work; nil for 通用. */
    public let place: String?
    public let available: Bool
    public let unavailableReason: String?
    public var destination: PhoneAgentDestination = .local
    public var pinnedAt: String? = nil
    public var lastMessage: PhoneAgentLastMessage? = nil
    public var revision: Int = 0
}

/** A read of private Agent data. A failed read never settles a pending write. */
public enum PhoneAgentRead: Equatable, Sendable {
    case loading, ready(NativeJSON), locked, confirming, offline, closed, missing, failed
}

public enum PhoneAgents {
    public static func readFailure(_ error: Error) -> PhoneAgentRead {
        if let read = error as? NativeReadFailure { return read == .agentWriteUnknown ? .confirming : .failed }
        return switch error as? NativeFailure {
        case .forbidden: .locked
        case .resultUnknown: .offline
        case .expired, .declined, .notVerified: .closed
        case .unsupported: .missing
        case .unavailable: .offline
        default: .failed
        }
    }
    public static let generalId = "general"
    public static func access(_ snapshot: NativeJSON, windowOpen: Bool = true, privateConfirmed: Bool = true, reading: Bool = false) -> PhoneAgentAccess {
        if snapshot == .null && reading { return .loading }
        guard snapshot["catalog"]["features"]["customAgents"].bool else { return .hidden }
        guard snapshot["device"]["dataScope"].string == "all" else { return .locked }
        // Names, duties and schedules are content: outside a window they are not shown, whatever is still in memory.
        guard windowOpen && privateConfirmed else { return reading ? .loading : .closed }
        return snapshot["customAgents"] == .null ? .confirming : .ready
    }
    /** The snapshot with what only a content window may show taken out, for when a window closes. */
    public static func withoutPrivate(_ snapshot: NativeJSON) -> NativeJSON {
        guard case var .object(value) = snapshot else { return snapshot }
        let roomIds = PhoneSpaces.roomSessionIds(in: snapshot)
        for key in ["customAgents", "generalAgent", "agentChats", "agentRooms", "sessionFollows", "projectCoordinators", "automations", "agentProposals", "agentResults", "pluginTopics", "sourceReplyAttention", "sourceReplyRevision", "computer"] { value.removeValue(forKey: key) }
        if case let .array(tasks) = value["tasks"] {
            value["tasks"] = .array(tasks.filter { task in
                guard !PhoneSpaces.isHiddenAuxiliary(task) else { return false }
                if !roomIds.isEmpty, let id = task["id"].string, roomIds.contains(id) { return false }
                return true
            })
        }
        return PhoneWorkItems.withoutBody(PhoneSessions.withoutTeams(.object(value)))
    }
    public static func validId(_ id: String) -> Bool { id == generalId || LinkBytes.matches(id, "agt_[a-f0-9-]{36}") }
    /**
     * An Agent's summary as the Host sent it: one of `customAgents`, or a kept 通用 (`generalAgent`), which the Host sends
     * only beside that list. Null when this Host has no such Agent or leaves the list out.
     */
    public static func record(_ snapshot: NativeJSON, id: String) -> NativeJSON {
        guard snapshot["customAgents"] != .null else { return .null }
        if id == generalId { return snapshot["generalAgent"] }
        return snapshot["customAgents"].array.first { $0["id"].string == id } ?? .null
    }
    /** The Host's order, then a kept 通用, as the web lists them. */
    public static func entries(_ snapshot: NativeJSON, windowOpen: Bool = true) -> [PhoneAgentEntry] {
        guard access(snapshot, windowOpen: windowOpen) == .ready else { return [] }
        let catalog = snapshot["catalog"]
        // 通用 is not built in: it is shown only where this Host still has that Agent, as the Host describes it.
        let record = snapshot["generalAgent"]
        let generalAvailable = record["available"].bool
        let agentChats = snapshot["agentChats"]
        let general = record == .null
            ? []
            : [PhoneAgentEntry(id: generalId, name: record["name"].string ?? "Agent", general: true, avatar: PhoneAgentAvatar.parse(record["avatar"]),
                face: .idle, duty: duty(record), runs: runsWith(catalog, agent: record),
                harnessId: record["harnessId"].string, place: nil, available: generalAvailable,
                unavailableReason: generalAvailable ? nil : record["unavailableReason"].string,
                pinnedAt: record["pinnedAt"].string,
                lastMessage: PhoneAgentLastMessage.parse(agentChats[generalId]["lastMessage"]),
                revision: Int(record["revision"].integer ?? 0))]
        return snapshot["customAgents"].array.compactMap { agent in
            guard let id = agent["id"].string, validId(id), id != generalId else { return nil }
            let available = agent["available"].bool
            return PhoneAgentEntry(id: id, name: agent["name"].string ?? "Agent", general: false, avatar: PhoneAgentAvatar.parse(agent["avatar"]),
                face: face(snapshot, id: id, available: available),
                duty: duty(agent), runs: runsWith(catalog, agent: agent), harnessId: agent["harnessId"].string,
                place: worksIn(catalog, projectId: agent["defaultProjectId"].string), available: available,
                unavailableReason: available ? nil : agent["unavailableReason"].string, destination: PhoneAgentDestination(agent),
                pinnedAt: agent["pinnedAt"].string,
                lastMessage: PhoneAgentLastMessage.parse(agentChats[id]["lastMessage"]),
                revision: Int(agent["revision"].integer ?? 0))
        } + general
    }
    /**
     * The face's state from the Host's own data, as the web derives it: this Agent's sessions, 等你处理 before 运行中, then
     * 休息 while it cannot start, then a failure of its latest unarchived session.
     */
    public static func face(_ snapshot: NativeJSON, id: String, available: Bool) -> PhoneAgentFace {
        let own = snapshot["tasks"].array.filter {
            !$0["archived"].bool && PhoneAgentChat.owner($0) == id
        }
        let asking = Set(snapshot["approvals"].array.compactMap { $0["sessionId"].string })
        if own.contains(where: { PhoneSessions.waitsOnYou($0) || ($0["status"].string == "running" && asking.contains($0["id"].string ?? "")) }) {
            return .waiting
        }
        if own.contains(where: { ["running", "waiting-approval"].contains($0["status"].string ?? "") }) { return .running }
        if !available { return .resting }
        let latest = own.max { ($0["updatedAt"].string ?? "") < ($1["updatedAt"].string ?? "") }
        if let latest, PhoneSessions.rowStatus(latest) == .failed { return .failed }
        return .idle
    }
    public static func entry(_ snapshot: NativeJSON, id: String, windowOpen: Bool = true) -> PhoneAgentEntry? {
        entries(snapshot, windowOpen: windowOpen).first { $0.id == id }
    }
    /** The duty in one line: the description, else the first line of the instructions. */
    public static func duty(_ agent: NativeJSON) -> String {
        if let described = agent["description"].string?.trimmingCharacters(in: .whitespacesAndNewlines), !described.isEmpty {
            return described.split(separator: "\n", omittingEmptySubsequences: false).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? described
        }
        return (agent["instructions"].string ?? "").split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
    }
    /** 「Harness · 模型」; a Harness no longer listed keeps its ID, and one with its own models shows only its name. */
    public static func runsWith(_ catalog: NativeJSON, agent: NativeJSON) -> String {
        let id = agent["harnessId"].string ?? "Harness"
        guard let harness = catalog["harnesses"].array.first(where: { $0["id"].string == id }) else { return id }
        let name = PhoneStart.engineName(harness)
        guard PhoneStart.usesServices(harness) else { return name }
        return name + " · " + modelName(catalog, model: agent["model"])
    }
    public static func modelName(_ catalog: NativeJSON, model: NativeJSON) -> String {
        guard let name = model["model"].string else { return "默认模型" }
        // The list kept for offline has no services, which says nothing about whether one was removed.
        if catalog["providers"] == .null { return name }
        return catalog["providers"].array.contains { $0["id"].string == model["providerId"].string } ? name : name + "（服务已移除）"
    }
    public static func worksIn(_ catalog: NativeJSON, projectId: String?) -> String {
        guard let projectId, projectId != "default" else { return "家" }
        return catalog["workspaces"].array.first { $0["id"].string == projectId }?["name"].string ?? "项目已移除"
    }
    /** Ready Harnesses that can receive an Agent's instructions. */
    public static func harnesses(_ catalog: NativeJSON) -> [PhoneStartEntry] {
        let ids = Set(catalog["harnesses"].array.filter { $0["agentContext"].string != nil && $0["offer"] == .null }.compactMap { $0["id"].string })
        return PhoneStart.engines(catalog).filter { ids.contains($0.id) }
    }
    /** A new topic's picks start from the Agent's own. */
    public static func choice(_ catalog: NativeJSON, agent: NativeJSON) -> PhoneStartChoice {
        let harnessId = harnesses(catalog).first { $0.id == agent["harnessId"].string }?.id
        let projects = PhoneStart.projects(catalog)
        let project = projects.first { $0.id == agent["defaultProjectId"].string } ?? projects.first { $0.id == "default" }
        let models = PhoneStart.models(catalog)
        let model = models.first { $0.providerId == agent["model"]["providerId"].string && $0.model == agent["model"]["model"].string }
        return PhoneStartChoice(harnessId: harnessId, workspaceId: project?.id, model: model)
    }
    /** Why a new topic cannot start now, in the web's words; nil when it can. */
    public static func blocker(_ catalog: NativeJSON, agent: NativeJSON, choice: PhoneStartChoice, connected: Bool, canRun: Bool, computerName: String = "Mac") -> String? {
        if let reason = PhoneAgentDestination(agent).localBlocker { return reason }
        if !connected { return "\(computerName) 不在线，恢复后再发" }
        if !canRun { return "这台设备不能开始会话" }
        if !agent["available"].bool { return agent["unavailableReason"].string ?? "现在不能开始" }
        guard let id = choice.harnessId, harnesses(catalog).contains(where: { $0.id == id }) else { return "先选 Harness" }
        if let workspace = choice.workspaceId, !PhoneStart.projects(catalog).contains(where: { $0.id == workspace }) { return "这个项目已不可用。" }
        return nil
    }
    /** The mode a new topic asks for: the Agent's own, where the chosen Harness has it. */
    public static func mode(_ catalog: NativeJSON, harnessId: String, agentMode: String?) -> String {
        let modes = catalog["harnesses"].array.first { $0["id"].string == harnessId }?["modes"].array.compactMap(\.string) ?? []
        let wanted = agentMode ?? "agent"
        return modes.isEmpty || modes.contains(wanted) ? wanted : modes[0]
    }
    /**
     * Starts use the Agent's saved Harness. A cross-store change must be confirmed in settings before the next start.
     */
    public static func fields(_ catalog: NativeJSON, agent: NativeJSON, choice: PhoneStartChoice, prompt: String) throws -> [String: NativeJSON] {
        guard PhoneAgentDestination(agent) == .local else { throw NativeFailure.forbidden }
        guard let id = agent["id"].string, validId(id), let harnessId = agent["harnessId"].string, choice.harnessId != nil else {
            throw NativeFailure.invalidRecord
        }
        var result: [String: NativeJSON] = ["prompt": .string(prompt), "customAgentId": .string(id), "harnessId": .string(harnessId),
            "mode": .string(mode(catalog, harnessId: harnessId, agentMode: agent["mode"].string))]
        // The folder as picked, as the web sends it: the Agent's project, another one, or the start folder ('default'), which
        // the Host takes for one session over the Agent's own project. A kept 通用 works in no project.
        if id == generalId { result["workspaceId"] = .string("default") }
        else if let workspaceId = choice.workspaceId { result["workspaceId"] = .string(workspaceId) }
        let harness = catalog["harnesses"].array.first { $0["id"].string == harnessId } ?? .null
        if PhoneStart.usesServices(harness), let model = choice.model {
            result["model"] = .object(["providerId": .string(model.providerId), "model": .string(model.model)])
        }
        return result
    }
    /**
     * The name of the Agent a topic belongs to as the Host names it (已删除的 Agent once it is gone), plain 「我的 Agent」
     * outside a window; nil on a session of Code.
     */
    public static func ownerName(_ snapshot: NativeJSON, task: NativeJSON, windowOpen: Bool = true) -> String? {
        guard let id = PhoneAgentChat.owner(task) else { return nil }
        guard windowOpen else { return "我的 Agent" }
        guard snapshot["customAgents"] != .null else { return "Agent" }
        return record(snapshot, id: id)["name"].string ?? "已删除的 Agent"
    }
    /** This Agent's schedules, each naming its Agent; nil while the Host leaves them out. */
    public static func automations(_ snapshot: NativeJSON, id: String, windowOpen: Bool = true) -> [NativeJSON]? {
        guard windowOpen, snapshot["automations"] != .null else { return nil }
        return snapshot["automations"].array.filter { $0["customAgentId"].string == id }
    }
    private static let days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
    /** 每天 09:00, 工作日 09:00, 每周一 09:00, 每 4 小时（09:00 起）. */
    public static func scheduleWords(_ schedule: NativeJSON) -> String {
        let time = schedule["time"].string ?? ""
        switch schedule["kind"].string {
        case "interval":
            let hours = schedule["hours"].integer ?? 1
            return "每 \(hours) 小时（" + time + " 起）"
        case "daily": return "每天 " + time
        case "weekdays": return "工作日 " + time
        default:
            let day = Int(schedule["day"].integer ?? 7)
            return "每" + (day < days.count ? days[day] : "") + " " + time
        }
    }
    private static let runs: [String: String] = [
        "running": "运行中", "waiting": "等你处理", "completed": "完成", "failed": "失败", "cancelled": "已取消",
        "interrupted": "已中断", "unknown": "结果未知", "missed": "错过", "skipped": "跳过",
    ]
    public static func runWords(_ state: String?) -> String { state.flatMap { runs[$0] } ?? "没有运行" }
    /** 运行中, 已暂停, 已开启 or 已关闭. */
    public static func automationState(_ automation: NativeJSON) -> String {
        switch automation["state"].string {
        case "running": return "运行中"
        case "paused": return "已暂停"
        default: return automation["enabled"].bool ? "已开启" : "已关闭"
        }
    }
    public static func validAutomation(_ id: String) -> Bool { LinkBytes.matches(id, "auto_[a-f0-9-]{36}") }
    /** 技能 in words: all of them, none, or their names from the catalog. */
    public static func skillWords(_ catalog: NativeJSON, skills: NativeJSON) -> String {
        guard case let .array(chosen) = skills else { return "全部已启用的技能" }
        if chosen.isEmpty { return "不用技能" }
        let names = chosen.compactMap(\.string).map { key in
            catalog["skills"].array.first { ($0["pluginId"].string ?? "") + ":" + ($0["id"].string ?? "") == key }?["name"].string ?? key
        }
        return names.joined(separator: "、")
    }
    public static func toolWords(_ tools: NativeJSON) -> String {
        guard case let .array(chosen) = tools else { return "全部插件" }
        return chosen.isEmpty ? "不用插件的工具" : "\(chosen.count) 个插件"
    }
}

/** A memory write, with the request identity the Host answers by. Only the person writes these, never a tool. */
public enum PhoneMemoryWrite {
    public static let maximum = 4000
    private static func base(_ owner: String) throws -> String {
        guard PhoneAgents.validId(owner) else { throw NativeFailure.invalidRecord }
        return "/link/api/custom-agents/" + owner + "/memories"
    }
    private static func content(_ text: String) throws -> String {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.count <= maximum else { throw NativeFailure.invalidRecord }
        return value
    }
    private static func memory(_ id: String) throws -> String {
        guard LinkBytes.matches(id, "mem_[a-f0-9-]{36}") else { throw NativeFailure.invalidRecord }
        return id
    }
    public static func create(owner: String, text: String) throws -> NativePendingWrite {
        try NativePendingWrite(method: .post, path: base(owner), fields: ["content": .string(content(text))])
    }
    public static func change(owner: String, memory value: NativeJSON, text: String) throws -> NativePendingWrite {
        guard let id = value["id"].string, let revision = value["revision"].integer else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(method: .patch, path: base(owner) + "/" + memory(id),
            fields: ["content": .string(content(text)), "baseRevision": .number(Double(revision))])
    }
    public static func remove(owner: String, memoryId: String) throws -> NativePendingWrite {
        try NativePendingWrite(method: .delete, path: base(owner) + "/" + memory(memoryId), fields: [:])
    }
}

/** What an unconfirmed write is, so each place offers only its own retry and says what it waits on. */
public enum PhonePendingKind: Equatable, Sendable {
    case start
    /** A new topic with an Agent or 通用. */
    case topic(owner: String)
    case memory(owner: String)
    case proposal(owner: String)
    case schedule(id: String)
    /** 立即运行 of a schedule. */
    case run(id: String)
    /** A schedule saved from a proposal. */
    case scheduleCreate
    /** An Agent's own switches: 通知 or 到点前后保持唤醒. */
    case agent(id: String)
    case session(id: String)
    case other
}

public enum PhonePending {
    public static func reseedTarget(_ write: NativePendingWrite) -> String? {
        guard write.method == "POST", write.path.hasSuffix("/config"),
              case let .session(id) = kind(write), write.path == "/link/api/tasks/\(id)/config",
              (try? NativeJSON.decode(write.body))?["reseed"].bool == true else { return nil }
        return id
    }
    public static func kind(_ write: NativePendingWrite) -> PhonePendingKind {
        if let round = write.teamRound { return .session(id: round.session) }
        if let owner = PhoneAgentBatch.owner(of: write) { return .agent(id: owner) }
        if write.path == "/link/api/tasks" && write.method == "POST" {
            if let id = (try? NativeJSON.decode(write.body))?["customAgentId"].string { return .topic(owner: id) }
            return .start
        }
        let parts = write.path.split(separator: "/").map(String.init)
        if parts.count == 4, parts[2] == "custom-agents", write.method == "PATCH" { return .agent(id: parts[3]) }
        if parts.count >= 5, parts[2] == "custom-agents", parts[4] == "memories" { return .memory(owner: parts[3]) }
        if parts.count >= 5, parts[2] == "custom-agents", parts[4] == "proposals" { return .proposal(owner: parts[3]) }
        if parts.count == 5, parts[2] == "automations", parts[4] == "enabled" { return .schedule(id: parts[3]) }
        if parts.count == 5, parts[2] == "automations", parts[4] == "run" { return .run(id: parts[3]) }
        if parts.count == 3, parts[2] == "automations", write.method == "POST" { return .scheduleCreate }
        if parts.count >= 4, parts[2] == "tasks" { return .session(id: parts[3]) }
        return .other
    }
    public static func words(_ write: NativePendingWrite) -> String {
        if let reply = PhoneSourceReply.Write(write) { return reply.step == "draft" ? "原消息草稿保存结果待确认" : "原消息回复决定待确认" }
        if write.teamRound != nil { return "派给团队成员的结果待确认" }
        if PhoneAgentBatch.owner(of: write) != nil { return "分工操作结果待确认" }
        if PhoneDispatchReview.isAnswer(write) { return "分工决定结果待确认" }
        if let teamControl = PhoneTeamControl(write) { return teamControl.pendingWords }
        if PhoneAgentMentions.owner(of: write) != nil { return "协作发送结果未知" }
        if let fields = try? NativeJSON.decode(write.body) {
            if fields["switchHarness"].bool { return "切换运行方式的结果待确认" }
            if fields["clearCarryContext"].bool { return "清空上下文的结果待确认" }
            if fields.object["canConsultAgents"] != nil || fields.object["useOwnPermissionsForConsultations"] != nil { return "协作设置待确认" }
        }
        if let action = PhoneQueueControl(write) { return action.pendingWords }
        if let words = PhoneHistory.pendingWords(write) { return words }
        switch kind(write) {
        case .topic: return "第一条消息结果待确认"
        case .memory: return "记忆的修改结果待确认"
        case .proposal: return "提议的结果待确认"
        case .schedule: return "定时任务的开关结果待确认"
        case .run: return "立即运行结果待确认"
        case .scheduleCreate: return "定时任务的保存结果待确认"
        case .agent:
            let fields = (try? NativeJSON.decode(write.body))?.object ?? [:]
            if fields["keepAwakeForSchedules"] != nil { return "保持唤醒的开关结果待确认" }
            if fields["pinned"] != nil { return "置顶状态待确认" }
            if fields["avatar"] != nil { return "头像修改结果待确认" }
            if fields["canDispatchCode"] != nil || fields["canReadProjectSessionsExternally"] != nil { return "代码权限设置待确认" }
            if fields["model"] != nil || fields["engineOptions"] != nil || fields["defaultProjectId"] != nil { return "默认设置修改结果待确认" }
            return "通知开关的结果待确认"
        case .start: return (try? NativeJSON.decode(write.body))?["forkOf"] != .null ? "分叉结果待确认" : "提交结果待确认"
        case .session:
            if reseedTarget(write) != nil { return "带文字记录重新开始的结果待确认" }
            if write.path.hasSuffix("/config") { return "切换结果待确认" }
            if questionAnswerTarget(write) != nil { return "回答结果待确认" }
            return "提交结果待确认"
        case .other:
            if write.path.hasPrefix("/link/api/approvals/") { return "审批决定待确认" }
            return "提交结果待确认"
        }
    }
    /** Session and question IDs for a question-answer write (`/link/api/tasks/:sid/questions/:qid/answer`). */
    public static func questionAnswerTarget(_ write: NativePendingWrite) -> (sessionId: String, questionId: String)? {
        guard write.method == "POST" else { return nil }
        let parts = write.path.split(separator: "/").map(String.init)
        guard parts.count == 7,
              parts[0] == "link", parts[1] == "api", parts[2] == "tasks",
              parts[4] == "questions", parts[6] == "answer" else { return nil }
        return (sessionId: parts[3], questionId: parts[5])
    }
    /** True when live session detail proves this question is no longer pending on the Host. */
    public static func questionAnswered(_ write: NativePendingWrite, detail: NativeJSON) -> Bool {
        guard let target = questionAnswerTarget(write),
              detail["summary"]["id"].string == target.sessionId,
              case let .array(list) = detail["questions"] else { return false }
        // A newer run can retire async questions even if this write never arrived. Wait for the matching receipt.
        if (try? NativeJSON.decode(write.body))?["asyncReply"].string != nil { return false }
        return !list.contains { $0["id"].string == target.questionId && $0["state"].string == "pending" }
    }
    /**
     * The text of a message whose answer never came, a new session's first or a session's next; nil for every other
     * write. 放弃这次提交 gives it back to the input, to send again as a new message with a new requestId.
     */
    public static func prompt(_ write: NativePendingWrite) -> String? {
        guard write.method == "POST" else { return nil }
        switch kind(write) {
        case .start, .topic: return (try? NativeJSON.decode(write.body))?["prompt"].string
        case let .session(id): return write.path == "/link/api/tasks/" + id + "/prompt" ? (try? NativeJSON.decode(write.body))?["prompt"].string : nil
        default: return nil
        }
    }
    /** The Host lists this message in its session by its requestId: it was delivered, whatever the last retry heard. */
    public static func delivered(_ write: NativePendingWrite, detail: NativeJSON) -> Bool {
        guard case let .session(id) = kind(write), prompt(write) != nil, detail["summary"]["id"].string == id else { return false }
        return detail["messages"].array.contains { $0["role"].string == "user" && $0["requestId"].string == write.requestId }
    }
    /**
     * A queue item of the session with the same text as this queued (or steered) message: `waiting` goes out by itself
     * when the turn ends, `parked` only when someone sends it. The queue lists neither request IDs nor devices, so the
     * item may be another device's: this only names it, and never keeps 放弃 away.
     */
    public static func queuedTwin(_ write: NativePendingWrite, detail: NativeJSON) -> String? {
        guard case let .session(id) = kind(write), let text = prompt(write), detail["summary"]["id"].string == id,
              let body = try? NativeJSON.decode(write.body), body["queue"].bool || body["steer"].bool else { return nil }
        let states = detail["queue"].array.filter { !$0["textClipped"].bool && $0["text"].string == text }.compactMap { $0["state"].string }
        return states.contains("waiting") ? "waiting" : states.contains("parked") ? "parked" : nil
    }
    /** Text 放弃这次提交 gives back, after what is already in the input and never in its place. */
    public static func joined(_ typed: String, _ back: String) -> String {
        typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? back : typed + "\n\n" + back
    }
}
