import Foundation

/** Host-reported lifecycle status of an applied plugin page (`packages/protocol/src/apps.ts`). */
public enum PhoneAppPageStatus: String, Equatable, Sendable {
    case ready
    case migrating
    case needsMigration = "needs-migration"
    case dataNewer = "data-newer"

    public init(raw: String?) {
        switch raw {
        case "migrating": self = .migrating
        case "needs-migration": self = .needsMigration
        case "data-newer": self = .dataNewer
        default: self = .ready
        }
    }

    public var words: String {
        switch self {
        case .ready: "已启用"
        case .migrating: "正在更新数据"
        case .needsMigration: "数据需要更新"
        case .dataNewer: "数据版本较新"
        }
    }

    public var tone: PhoneTone {
        switch self {
        case .ready: .neutral
        case .migrating: .running
        case .needsMigration: .warn
        case .dataNewer: .failed
        }
    }
}

/** One approved capability declared by an App page in its manifest (`AppCapabilities`). */
public struct PhoneAppCapabilityItem: Equatable, Identifiable, Sendable {
    public let id: String
    public let symbol: String
    public let title: String
    public let detail: String
    public let shortBadge: String
}

/** One non-private Code session started by an App page (`task.origin.app == "<pluginId>/<appId>"`). */
public struct PhoneAppOriginSession: Equatable, Identifiable, Sendable {
    public let id: String
    public let appId: String
    public let appTitle: String
    public let appIcon: String?
    public let title: String
    public let engineName: String
    public let engineMark: String?
    public let projectOrBranch: String?
    public let statusWords: String?
    public let tone: PhoneTone
    public let waitsOnYou: Bool
    public let isRunning: Bool
    public let updatedAt: Date?
    public let rawUpdatedAt: String
    public let task: NativeJSON
}

/** One App page row in the `应用` overview, pre-joined with live session activity, capabilities, and sibling plugin contributions. */
public struct PhoneAppOverviewRow: Equatable, Identifiable, Sendable {
    public var id: String { entry.id }
    public let entry: PhoneAppEntry
    public let capabilities: [PhoneAppCapabilityItem]
    public let shortCapabilities: [String]
    public let sessionCount: Int
    public let waitingCount: Int
    public let runningCount: Int
    public let latestFailed: Bool
    public let latestSessionTitle: String?
    public let updatedAt: Date?
    public let prefetchSessionId: String?
    public let siblingPages: [PhoneAppEntry]
    public let pluginSkills: [String]

    /** Status badge shown on the row when the page or one of its sessions demands attention or is working. */
    public var rowBadge: (words: String, tone: PhoneTone)? {
        if entry.status != .ready {
            return (entry.status.words, entry.status.tone)
        }
        if waitingCount > 0 {
            return (waitingCount > 1 ? "\(waitingCount) 项等你" : "等你处理", .warn)
        }
        if runningCount > 0 {
            return (runningCount > 1 ? "\(runningCount) 个运行中" : "运行中", .running)
        }
        if latestFailed {
            return ("最近失败", .failed)
        }
        return nil
    }
}

/** Applied pages grouped under their owning plugin package. */
public struct PhoneAppPluginGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let version: String?
    public let rows: [PhoneAppOverviewRow]
}

/** `GET /link/api/apps/:pluginId/data/status?app=...&revision=...` projection. */
public struct PhoneAppDataStatus: Equatable, Sendable {
    public let generation: Int
    public let dataVersion: Int?
    public let codeVersion: Int
    public let status: PhoneAppPageStatus
    public let documents: Int
    public let bytes: Int

    public var byteWords: String {
        PhoneAppsDashboard.formatBytes(bytes)
    }
}

/** One redacted diagnostic entry from `GET /link/api/apps/:pluginId/diagnostics?app=...&revision=...`. */
public struct PhoneAppDiagnostic: Equatable, Identifiable, Sendable {
    public enum Source: String, Equatable, Sendable {
        case build, runtime, handshake, bridge, migration

        public init(raw: String?) {
            switch raw {
            case "build": self = .build
            case "handshake": self = .handshake
            case "bridge": self = .bridge
            case "migration": self = .migration
            default: self = .runtime
            }
        }

        public var label: String {
            switch self {
            case .build: "构建"
            case .runtime: "运行"
            case .handshake: "打开"
            case .bridge: "能力"
            case .migration: "数据"
            }
        }

        public var tone: PhoneTone {
            switch self {
            case .build, .runtime, .handshake: .failed
            case .bridge: .warn
            case .migration: .neutral
            }
        }
    }

    public let id: String
    public let at: Date?
    public let rawAt: String
    public let appId: String
    public let source: Source
    public let code: String?
    public let message: String
}

/**
 * Single-pass O(P + T + W + H + S) projection for the `应用` tab and per-App detail inspector.
 * Eliminates repeated array scans of `apps`, `tasks`, `approvals`, `workspaces`, and `skills` across SwiftUI body evaluations.
 */
public struct PhoneAppsDashboard: Equatable, Sendable {
    public static let empty = PhoneAppsDashboard(
        rows: [],
        pluginGroups: [],
        attentionSessions: [],
        runningSessions: [],
        sessionsByApp: [:]
    )

    public let rows: [PhoneAppOverviewRow]
    public let pluginGroups: [PhoneAppPluginGroup]
    public let attentionSessions: [PhoneAppOriginSession]
    public let runningSessions: [PhoneAppOriginSession]
    public let sessionsByApp: [String: [PhoneAppOriginSession]]

    public static func validSlug(_ value: String) -> Bool {
        LinkBytes.matches(value, "[A-Za-z0-9_-]{1,64}")
    }

    public static func validRevision(_ value: String?) -> Bool {
        guard let value else { return false }
        return LinkBytes.matches(value, "[a-f0-9]{64}")
    }

    public static func diagnosticsPath(for entry: PhoneAppEntry) -> String? {
        guard validSlug(entry.pluginId), validSlug(entry.appId),
              let rev = entry.revision, validRevision(rev) else { return nil }
        return "/link/api/apps/\(entry.pluginId)/diagnostics?app=\(entry.pluginId)%2F\(entry.appId)&revision=\(rev)"
    }

    public static func dataStatusPath(for entry: PhoneAppEntry) -> String? {
        guard entry.hasStorage, validSlug(entry.pluginId), validSlug(entry.appId),
              let rev = entry.revision, validRevision(rev) else { return nil }
        return "/link/api/apps/\(entry.pluginId)/data/status?app=\(entry.pluginId)%2F\(entry.appId)&revision=\(rev)"
    }

    public static func parseDataStatus(_ json: NativeJSON) -> PhoneAppDataStatus? {
        guard let generation = json["generation"].integer,
              let codeVersion = json["codeVersion"].integer,
              let documents = json["documents"].integer,
              let bytes = json["bytes"].integer else { return nil }
        return PhoneAppDataStatus(
            generation: Int(generation),
            dataVersion: json["dataVersion"].integer.map(Int.init),
            codeVersion: Int(codeVersion),
            status: PhoneAppPageStatus(raw: json["status"].string),
            documents: Int(documents),
            bytes: Int(bytes)
        )
    }

    public static func parseDiagnostics(_ json: NativeJSON) -> [PhoneAppDiagnostic] {
        // Host appends chronologically; reverse so newest diagnostics stand first (matching web `DiagnosticsDialog`).
        json["diagnostics"].array.reversed().compactMap { item in
            guard let id = item["id"].string, !id.isEmpty,
                  let message = item["message"].string, !message.isEmpty else { return nil }
            let rawAt = item["at"].string ?? ""
            return PhoneAppDiagnostic(
                id: id,
                at: PhoneTime.parse(item["at"]),
                rawAt: rawAt,
                appId: item["appId"].string ?? "",
                source: PhoneAppDiagnostic.Source(raw: item["source"].string),
                code: item["code"].string.flatMap { $0.isEmpty ? nil : PhoneConversation.visible($0) },
                message: PhoneConversation.visible(message)
            )
        }
    }

    public static func formatBytes(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 { return "\(clamped) B" }
        if clamped < 1024 * 1024 {
            let kb = Double(clamped) / 1024.0
            return kb >= 10 ? String(format: "%.0f KB", kb) : String(format: "%.1f KB", kb)
        }
        let mb = Double(clamped) / (1024.0 * 1024.0)
        return String(format: "%.1f MB", mb)
    }

    public static func describeCapabilities(_ caps: NativeJSON, workspacesById: [String: String]) -> [PhoneAppCapabilityItem] {
        guard case .object = caps else { return [] }
        var items: [PhoneAppCapabilityItem] = []

        if caps["tasks.read"].bool {
            items.append(PhoneAppCapabilityItem(
                id: "tasks.read",
                symbol: "list.bullet.rectangle",
                title: "读取会话摘要",
                detail: "仅读取非私有会话的标题、状态与项目，不含消息正文、路径或附件",
                shortBadge: "读取会话"
            ))
        }

        let start = caps["tasks.start"]
        if start != .null {
            let detail: String
            if start["projects"].string == "any" {
                detail = "可在任意项目用默认权限发起新会话（不带私有上下文）"
            } else {
                let ids = start["projects"].array.compactMap(\.string)
                let names = ids.prefix(3).map { PhoneConversation.visible(workspacesById[$0] ?? $0) }
                let suffix = ids.count > 3 ? " 等 \(ids.count) 个项目" : ""
                detail = names.isEmpty
                    ? "可在指定项目发起新会话"
                    : "限项目：" + names.joined(separator: "、") + suffix
            }
            items.append(PhoneAppCapabilityItem(
                id: "tasks.start",
                symbol: "play.circle",
                title: "发起检查或任务会话",
                detail: detail,
                shortBadge: "发起会话"
            ))
        }

        if caps["tasks.continue"].bool {
            items.append(PhoneAppCapabilityItem(
                id: "tasks.continue",
                symbol: "arrow.turn.down.right",
                title: "继续本页发起的会话",
                detail: "仅限此应用自己发起、且未被人放宽过权限的会话",
                shortBadge: "跟进会话"
            ))
        }

        if caps["tasks.readOwn"].bool {
            items.append(PhoneAppCapabilityItem(
                id: "tasks.readOwn",
                symbol: "text.bubble",
                title: "读取本页会话的最后回复",
                detail: "读取该页面自己发起会话的结束状态与最终结果",
                shortBadge: "读回结果"
            ))
        }

        let scopes = caps["storage"].array.compactMap(\.string)
        if !scopes.isEmpty {
            let names = scopes.map { scope -> String in
                switch scope {
                case "plugin": "插件全局"
                case "project": "按项目"
                case "session": "按会话"
                default: scope
                }
            }
            items.append(PhoneAppCapabilityItem(
                id: "storage",
                symbol: "externaldrive",
                title: "结构化数据存储",
                detail: "作用域：" + names.joined(separator: "、"),
                shortBadge: "数据存储"
            ))
        }

        let methods = caps["plugin.methods"].array.compactMap(\.string)
        if !methods.isEmpty {
            let preview = methods.prefix(3).map(PhoneConversation.visible).joined(separator: "、")
            let rest = methods.count > 3 ? " 等 \(methods.count) 个方法" : ""
            items.append(PhoneAppCapabilityItem(
                id: "plugin.methods",
                symbol: "terminal",
                title: "调用所属插件方法（\(methods.count)）",
                detail: preview + rest,
                shortBadge: "插件方法"
            ))
        }

        if let settings = caps["plugin.settings"].string {
            let writable = settings == "write"
            items.append(PhoneAppCapabilityItem(
                id: "plugin.settings",
                symbol: "slider.horizontal.3",
                title: writable ? "读写所属插件普通选项" : "读取所属插件选项与状态",
                detail: writable ? "仅限本插件普通设置；密钥与本机路径仍只能在电脑端填写" : "仅读取本插件选项状态，密钥值不进入页面",
                shortBadge: writable ? "管理选项" : "读取选项"
            ))
        }

        let links = caps["links"].array.compactMap(\.string)
        if !links.isEmpty {
            let shown = links.prefix(3).map(PhoneConversation.visible).joined(separator: "、")
            let rest = links.count > 3 ? " 等 \(links.count) 个来源" : ""
            items.append(PhoneAppCapabilityItem(
                id: "links",
                symbol: "safari",
                title: "打开受控外部链接",
                detail: shown + rest,
                shortBadge: "受控外链"
            ))
        }

        return items
    }

    public static func build(
        _ snapshot: NativeJSON,
        connected: Bool = true,
        stoppingSessionIds: Set<String> = []
    ) -> PhoneAppsDashboard {
        let entries = PhoneApps.listed(snapshot)
        guard !entries.isEmpty else { return .empty }
        let frozen = !connected
        let catalog = snapshot["catalog"]

        // 1. Index workspaces, harnesses, approvals, and plugin skills once.
        var workspacesById: [String: String] = [:]
        for ws in catalog["workspaces"].array {
            if let id = ws["id"].string, let name = ws["name"].string {
                workspacesById[id] = name
            }
        }

        var harnessesById: [String: NativeJSON] = [:]
        let catalogHarnesses = catalog["harnesses"].array
        for harness in catalogHarnesses {
            if let id = harness["id"].string { harnessesById[id] = harness }
        }

        let askingSessions = PhoneSessions.listedApprovals(snapshot)

        var skillsByPlugin: [String: [String]] = [:]
        for skill in catalog["skills"].array {
            guard let pid = skill["pluginId"].string else { continue }
            let name = skill["name"].string ?? skill["id"].string ?? ""
            if !name.isEmpty {
                skillsByPlugin[pid, default: []].append(name)
            }
        }

        let entriesById = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var entriesByPlugin: [String: [PhoneAppEntry]] = [:]
        var pluginOrder: [String] = []
        for entry in entries {
            if entriesByPlugin[entry.pluginId] == nil {
                pluginOrder.append(entry.pluginId)
            }
            entriesByPlugin[entry.pluginId, default: []].append(entry)
        }

        // 2. Index sessions originated by applied App pages in a single scan over `tasks`.
        var sessionsByApp: [String: [PhoneAppOriginSession]] = [:]
        for task in snapshot["tasks"].array {
            guard !task["archived"].bool,
                  // App pages never own private Agent sessions (`plugin-pages/model.ts`).
                  task["agent"] == .null, !task["agentPrivate"].bool, task["personal"] == .null,
                  let originApp = task["origin"]["app"].string,
                  let page = entriesById[originApp],
                  let id = task["id"].string else { continue }

            let hid = PhoneSessionAccounts.running(task, harnesses: catalogHarnesses)
            let hInfo = hid.flatMap { harnessesById[$0] } ?? .null
            let engineMark = hInfo != .null ? PhoneStart.mark(hInfo) : hid.map(PhoneStart.removedMark)
            let engineName = hInfo != .null ? PhoneStart.engineName(hInfo) : (hid ?? "Harness")

            let projectOrBranch: String? = {
                if let wid = task["workspaceId"].string, let wName = workspacesById[wid] {
                    if let branch = task["branch"].string, !branch.isEmpty {
                        return "\(wName) · \(branch)"
                    }
                    return wName
                }
                return task["branch"].string
            }()

            let listedApproval = askingSessions.contains(id)
            let waits = PhoneSessions.waitsOnYou(task, listedApproval: listedApproval)
            let inBoardAttention = task["board"]["group"].string == "attention"
            let rawStatus = task["status"].string ?? ""
            let isStopping = stoppingSessionIds.contains(id) && ["running", "waiting-approval"].contains(rawStatus)
            let rowStatus = PhoneSessions.rowStatus(task, frozen: frozen, listedApproval: listedApproval)

            let tone: PhoneTone
            let words: String?
            let isWaiting: Bool
            let isRunning: Bool

            if isStopping {
                tone = .neutral; words = "正在停止"; isWaiting = false; isRunning = true
            } else if waits || inBoardAttention {
                let reason = task["board"]["reason"].string
                if listedApproval || rawStatus == "waiting-approval" || reason == "approval" {
                    tone = .warn; words = "等你批准"; isWaiting = true; isRunning = false
                } else if (task["pendingQuestions"].integer ?? 0) > 0 || reason == "question" {
                    tone = .warn; words = "等你回答"; isWaiting = true; isRunning = false
                } else if reason == "failed" || rowStatus == .failed {
                    tone = .failed; words = "运行失败"; isWaiting = true; isRunning = false
                } else if reason == "unknown" || rowStatus == .unknown {
                    tone = .warn; words = PhoneSessions.unknownWords(task); isWaiting = true; isRunning = false
                } else {
                    tone = .warn; words = "等你处理"; isWaiting = true; isRunning = false
                }
            } else if ["running", "waiting-approval"].contains(rawStatus) {
                tone = frozen ? .neutral : .running
                words = frozen ? "上次运行中" : "运行中"
                isWaiting = false
                isRunning = !frozen
            } else if rowStatus == .failed {
                tone = .failed; words = "失败"; isWaiting = false; isRunning = false
            } else {
                tone = .neutral; words = nil; isWaiting = false; isRunning = false
            }

            let rawUpdated = task["updatedAt"].string ?? ""
            let item = PhoneAppOriginSession(
                id: id,
                appId: page.id,
                appTitle: page.title,
                appIcon: page.icon,
                title: (task["title"].string?.isEmpty == false ? task["title"].string : nil) ?? "会话",
                engineName: engineName,
                engineMark: engineMark,
                projectOrBranch: projectOrBranch,
                statusWords: words,
                tone: tone,
                waitsOnYou: isWaiting,
                isRunning: isRunning,
                updatedAt: PhoneTime.parse(task["updatedAt"]),
                rawUpdatedAt: rawUpdated,
                task: task
            )
            sessionsByApp[page.id, default: []].append(item)
        }

        // Sort each App's sessions: waiting first, then running, then newest `updatedAt`.
        func sessionOrder(_ lhs: PhoneAppOriginSession, _ rhs: PhoneAppOriginSession) -> Bool {
            if lhs.waitsOnYou != rhs.waitsOnYou { return lhs.waitsOnYou }
            if lhs.isRunning != rhs.isRunning { return lhs.isRunning }
            if lhs.rawUpdatedAt != rhs.rawUpdatedAt { return lhs.rawUpdatedAt > rhs.rawUpdatedAt }
            return lhs.id < rhs.id
        }
        for key in Array(sessionsByApp.keys) {
            sessionsByApp[key]?.sort(by: sessionOrder)
        }

        // 3. Build overview rows, plugin groups, and top-level attention/running lanes.
        var rows: [PhoneAppOverviewRow] = []
        rows.reserveCapacity(entries.count)
        var attentionSessions: [PhoneAppOriginSession] = []
        var runningSessions: [PhoneAppOriginSession] = []

        for entry in entries {
            let caps = describeCapabilities(entry.rawCapabilities, workspacesById: workspacesById)
            let ownSessions = sessionsByApp[entry.id] ?? []
            var waitingCount = 0
            var runningCount = 0
            for session in ownSessions {
                if session.waitsOnYou {
                    waitingCount += 1
                    attentionSessions.append(session)
                } else if session.isRunning {
                    runningCount += 1
                    runningSessions.append(session)
                }
            }
            let newestByTime = ownSessions.max { $0.rawUpdatedAt < $1.rawUpdatedAt }
            let latestFailed = waitingCount == 0 && runningCount == 0 && newestByTime?.tone == .failed
            let siblings = (entriesByPlugin[entry.pluginId] ?? []).filter { $0.id != entry.id }
            let skills = skillsByPlugin[entry.pluginId] ?? []

            rows.append(PhoneAppOverviewRow(
                entry: entry,
                capabilities: caps,
                shortCapabilities: Array(caps.map(\.shortBadge).prefix(3)),
                sessionCount: ownSessions.count,
                waitingCount: waitingCount,
                runningCount: runningCount,
                latestFailed: latestFailed,
                latestSessionTitle: newestByTime?.title,
                updatedAt: newestByTime?.updatedAt,
                prefetchSessionId: ownSessions.first?.id,
                siblingPages: siblings,
                pluginSkills: skills
            ))
        }

        attentionSessions.sort(by: sessionOrder)
        runningSessions.sort(by: sessionOrder)

        let rowsByPlugin = Dictionary(grouping: rows, by: { $0.entry.pluginId })
        let pluginGroups: [PhoneAppPluginGroup] = pluginOrder.compactMap { pid in
            guard let groupRows = rowsByPlugin[pid], let first = groupRows.first else { return nil }
            return PhoneAppPluginGroup(
                id: pid,
                name: first.entry.pluginName,
                version: first.entry.version,
                rows: groupRows
            )
        }

        return PhoneAppsDashboard(
            rows: rows,
            pluginGroups: pluginGroups,
            attentionSessions: attentionSessions,
            runningSessions: runningSessions,
            sessionsByApp: sessionsByApp
        )
    }
}
