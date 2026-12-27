import LatchNativeCore
import SwiftUI

struct AgentProjectSelection: Equatable {
    var project: String?
    var filter = PhoneProjectActivity.Filter.all
    var page = 0
    var recipient: String?
    let host: UUID
    let epoch: UUID
}

struct AgentProjectReturn: Equatable {
    let target: PhoneProjectActivity.Reference
    let origin: AgentProjectSelection
    let chat: String?
}

extension PhoneModel {
    var offersProjectActivity: Bool { PhoneProjectActivity.readable(snapshot) }

    func currentProjectActivity(_ selection: AgentProjectSelection) -> Bool {
        generation == selection.host && privateSnapshot.accepts(selection.epoch)
            && hasContentWindow && privateSnapshot.confirmed && transportReady && PhoneProjectActivity.readable(snapshot)
    }

    func showProjectActivity() async {
        let host = generation
        func stillInCode() -> Bool {
            tab == .code && !workItemsShown && generation == host && offersProjectActivity && transportReady
        }
        guard stillInCode() else { return }
        if !hasContentWindow || !privateSnapshot.confirmed {
            do {
                try await ensureVerified(whileCurrent: stillInCode)
                guard stillInCode() else { return }
                _ = await refresh()
            } catch {
                if stillInCode(), !wentAway(error), (error as? NativeFailure) != .declined, !(error is CancellationError) {
                    report(error, retry: { @MainActor [weak self] in await self?.showProjectActivity() })
                }
                return
            }
        }
        let selection = AgentProjectSelection(host: host, epoch: privateSnapshot.epoch)
        guard stillInCode(), currentProjectActivity(selection) else { return }
        agentProjectSelection = selection
    }

    func openProjectSession(_ target: PhoneProjectActivity.Reference, from selection: AgentProjectSelection, chat: String? = nil) async {
        guard currentProjectActivity(selection), PhoneProjectActivity.row(target, snapshot: snapshot) != nil else { return }
        if let chat {
            guard tab == .agents, sessionId == chat, !detailCached, detail["summary"]["id"].string == chat,
                  PhoneAgentChat.isCurrent(snapshot, task: detail["summary"]) else { return }
        } else {
            guard tab == .code, agentProjectSelection == selection, selection.project == target.project else { return }
        }
        PhoneKeyboard.dismiss()
        agentProjectSelection = nil
        showWorkItems(false)
        reviewTarget = nil
        tab = .code
        agentProjectReturn = AgentProjectReturn(target: target, origin: selection, chat: chat)
        await openSession(target.session, fromInbox: true)
    }

    func returnToProjectActivity(_ route: AgentProjectReturn) {
        guard tab == .code, sessionId == route.target.session, agentProjectReturn == route else { return }
        agentProjectReturn = nil
        closeSession()
        if route.chat != nil { tab = .agents }
        else if currentProjectActivity(route.origin) { agentProjectSelection = route.origin }
    }

    func loadProjectMarks(_ selection: AgentProjectSelection) async {
        guard agentProjectMarks == nil, currentProjectActivity(selection), let workspace else { return }
        let marks = try? await workspace.projectMarks()
        guard agentProjectMarks == nil, currentProjectActivity(selection), !Task.isCancelled else { return }
        agentProjectMarks = marks
    }

    func projectMarkTimestamp(_ selection: AgentProjectSelection) -> String? {
        guard agentProjectSelection == selection, currentProjectActivity(selection), projectListConfirmed,
              let project = selection.project else { return nil }
        return PhoneProjectActivity.markTimestamp(snapshot, project: project)
    }

    func markProjectViewed(_ selection: AgentProjectSelection) async -> Bool {
        guard let project = selection.project, let timestamp = projectMarkTimestamp(selection) else { return false }
        #if LATCH_SCREENS
        if staged {
            agentProjectMarks = (agentProjectMarks ?? PhoneProjectMarks()).marking(project, at: timestamp)
            return agentProjectMarks != nil
        }
        #endif
        guard let workspace, let transport = installedTransport,
              let marks = try? await workspace.markProjectViewed(project, at: timestamp, transport: transport),
              currentProjectActivity(selection), installedTransport === transport else { return false }
        agentProjectMarks = marks
        return true
    }

    var projectQuestionRecipients: [PhoneProjectActivity.QuestionRecipient] {
        guard agentAccess == .ready, hasContentWindow, canRun, pending.isEmpty else { return [] }
        return PhoneProjectActivity.questionRecipients(snapshot)
    }

    func chooseProjectQuestionRecipient(_ recipient: String, for selection: AgentProjectSelection) {
        guard agentProjectSelection == selection, currentProjectActivity(selection),
              projectQuestionRecipients.contains(where: { $0.id == recipient }) else { return }
        var updated = selection
        updated.recipient = recipient
        agentProjectSelection = updated
    }

    func draftProjectQuestion(_ selection: AgentProjectSelection) {
        let projects = PhoneProjectActivity.projects(snapshot)
        guard tab == .code, agentProjectSelection == selection, currentProjectActivity(selection),
              let owner = selection.recipient, projectQuestionRecipients.contains(where: { $0.id == owner }),
              let project = projects.first(where: { $0.id == selection.project }) else { return }
        let name = "「" + PhoneConversation.visible(project.name) + "」"
        let normalized = project.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let needsID = projects.contains { other in
            other.id != project.id && (other.id == project.name || other.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normalized)
        }
        let label = needsID ? name + "（ID：\(project.id)）" : name
        let prompt: String
        switch selection.filter {
        case .all:
            prompt = "请帮我看看项目\(label)的会话近况。有哪些在运行，哪些需要我处理？请给出来源。"
        case .attention:
            prompt = "请查看项目\(label)有哪些会话需要我处理，并给出来源。"
        case .running:
            prompt = "请查看项目\(label)有哪些会话正在运行，并给出来源。"
        case .day:
            let start = projectTimeWords(hostNow().addingTimeInterval(-86_400))
            prompt = "请回顾项目\(label)过去 24 小时的会话（从 \(start) 起更新），告诉我有哪些进展、有什么需要我处理，并给出来源。"
        case .marked:
            guard let mark = agentProjectMarks?.time(for: project.id) else { return }
            let start = projectTimeWords(mark, exact: true)
            prompt = "请回顾项目\(label)上次标记后更新的会话（从 \(start) 起），告诉我有哪些进展、有什么需要我处理，并给出来源。"
        }
        let target = PhoneAgentChat.session(snapshot, owner: owner) ?? Self.topicTray(owner)
        addToDraft(prompt, session: target)
        agentProjectSelection = nil
        openAgentDraft(owner: owner, session: PhoneAgentChat.session(snapshot, owner: owner))
    }

    @MainActor private static let projectTimeStandardFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss 'UTC'xxx"
        return formatter
    }()

    @MainActor private static let projectTimeExactFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS 'UTC'xxx"
        return formatter
    }()

    private func projectTimeWords(_ date: Date, exact: Bool = false) -> String {
        (exact ? Self.projectTimeExactFormatter : Self.projectTimeStandardFormatter).string(from: date)
    }
}

struct AgentProjectActivityView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let selection: AgentProjectSelection
    @State private var marking = false
    @State private var markFailed = false
    private var mark: Date? { selection.project.flatMap { model.agentProjectMarks?.time(for: $0) } }
    private var filter: PhoneProjectActivity.Filter { selection.filter == .marked && mark == nil ? .all : selection.filter }
    private let rowInsets = EdgeInsets(top: 3, leading: 16, bottom: 3, trailing: 16)

    var body: some View {
        NavigationStack {
            List {
                if !model.connected {
                    notice("Mac 不在线，连上后可以查看项目会话")
                } else if !model.currentProjectActivity(selection) {
                    if model.agentAccess == .locked { notice("这台设备看不到项目会话") }
                    else { notice("重新打开项目会话后可以查看") }
                } else {
                    let projects = PhoneProjectActivity.projects(model.snapshot)
                    if projects.isEmpty { notice("这台 Mac 没有可用项目") }
                    else {
                        projectPicker(projects)
                        if let id = selection.project, projects.contains(where: { $0.id == id }) {
                            sessionRows(id)
                        } else {
                            notice(selection.project == nil ? "选择项目后查看会话" : "这个项目已不可用，请另选项目")
                        }
                    }
                }
            }
            .id(selection.page)
            .listStyle(.plain)
            .listSectionSeparator(.hidden)
            .listSectionSpacing(14)
            .scrollContentBackground(.hidden)
            .background(PhoneTheme.canvas)
            .navigationTitle("项目会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                if selection.project != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("标记已查看") { markViewed() }
                            .disabled(marking || model.projectMarkTimestamp(selection) == nil)
                            .accessibilityIdentifier("agents.project-mark")
                    }
                }
            }
        }
        .task(id: selection.epoch) { await model.loadProjectMarks(selection) }
        .onChange(of: selection.project) { _, _ in markFailed = false }
        .presentationDetents([.large])
        .presentationCornerRadius(28)
        .accessibilityIdentifier("agents.project-activity")
    }

    private func projectPicker(_ projects: [PhoneStartEntry]) -> some View {
        let id = selection.project
        let chosen = projects.first { $0.id == id }
        return Section {
            Menu {
                ForEach(projects) { project in
                    Button { choose(project.id) } label: {
                        let name = PhoneConversation.visible(project.name)
                        let duplicates = projects.contains { $0.id != project.id && $0.name == project.name }
                        let label = duplicates ? name + " · " + project.id : name
                        if project.id == id { Label(label, systemImage: "checkmark") }
                        else { Text(label) }
                    }
                    .accessibilityIdentifier("agents.project.select." + project.id)
                }
            } label: {
                pickerLabel(chosen.map { PhoneConversation.visible($0.name) } ?? "选择项目", symbol: "folder")
            }
            .accessibilityIdentifier("agents.project-picker")
            if chosen != nil {
                Menu {
                    ForEach(PhoneProjectActivity.Filter.allCases.filter { $0 != .marked || mark != nil }, id: \.self) { option in
                        Button { choose(id, filter: option) } label: {
                            if option == filter { Label(option.title, systemImage: "checkmark") }
                            else { Text(option.title) }
                        }
                        .accessibilityIdentifier("agents.project.filter." + option.rawValue)
                    }
                } label: {
                    pickerLabel(filter.title, symbol: "line.3.horizontal.decrease")
                }
                .accessibilityIdentifier("agents.project-filter")
                if selection.filter == filter {
                    questionAction(model.projectQuestionRecipients)
                }
            }
        }.listRowInsets(rowInsets).listRowSeparatorTint(PhoneTheme.line).listRowBackground(Color.clear)
    }

    @ViewBuilder private func questionAction(_ options: [PhoneProjectActivity.QuestionRecipient]) -> some View {
        if let selected = options.first(where: { $0.id == selection.recipient }) {
            HStack {
                Button {
                    model.draftProjectQuestion(selection)
                } label: {
                    PhoneNavigationLabel {
                        Label(assistantQuestionLabel(selected.name), systemImage: "text.bubble")
                            .font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                    }
                }.buttonStyle(.plain)
                    .accessibilityHint("把项目问题加到草稿")
                    .accessibilityIdentifier("agents.project-ask")
                if options.count > 1 {
                    Menu {
                        questionOptions(options)
                    } label: {
                        Image(systemName: "chevron.up.chevron.down")
                            .foregroundStyle(PhoneTheme.muted).frame(minWidth: 44, minHeight: 44)
                    }.buttonStyle(.plain)
                        .accessibilityLabel("选择 Agent")
                        .accessibilityIdentifier("agents.project-recipient")
                }
            }
        } else if !options.isEmpty {
            Menu {
                questionOptions(options)
            } label: {
                pickerLabel(assistantQuestionLabel(nil), symbol: "text.bubble")
            }.accessibilityIdentifier("agents.project-ask")
        }
    }

    @ViewBuilder private func questionOptions(_ options: [PhoneProjectActivity.QuestionRecipient]) -> some View {
        ForEach(options) { option in
            Button { model.chooseProjectQuestionRecipient(option.id, for: selection) } label: {
                let name = PhoneConversation.visible(option.name)
                if option.id == selection.recipient { Label(name, systemImage: "checkmark") }
                else { Text(name) }
            }.accessibilityIdentifier("agents.project-recipient." + option.id)
        }
    }

    private func pickerLabel(_ title: String, symbol: String) -> some View {
        PhoneNavigationLabel(systemImage: "chevron.up.chevron.down") {
            Label(title, systemImage: symbol).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
        }
    }

    private func choose(_ project: String?, filter: PhoneProjectActivity.Filter? = nil) {
        guard model.agentProjectSelection == selection, model.currentProjectActivity(selection) else { return }
        var changed = selection
        changed.project = project
        if let filter { changed.filter = filter }
        if changed.filter == .marked && project.flatMap({ model.agentProjectMarks?.time(for: $0) }) == nil { changed.filter = .all }
        if changed.project != selection.project || changed.filter != selection.filter { changed.page = 0 }
        model.agentProjectSelection = changed
    }

    private func markViewed() {
        marking = true
        Task {
            let saved = await model.markProjectViewed(selection)
            marking = false
            if model.agentProjectSelection?.project == selection.project { markFailed = !saved }
        }
    }

    @ViewBuilder private func sessionRows(_ project: String) -> some View {
        if markFailed { notice("暂时没能标记，请重试。") }
        else if let mark { notice("已标记查看 · " + PhoneTime.message(mark)) }
        if !model.snapshot["tasksComplete"].bool { notice("会话列表可能不完整。") }
        let result = PhoneProjectActivity.view(model.snapshot, project: project, filter: filter,
            hostNow: model.hostNow(), page: selection.page, mark: mark)
        if result.rows.isEmpty {
            notice(filter == .all ? "这个项目暂时没有可见的代码会话" : "这个项目没有符合筛选条件的会话")
        }
        let groups: [PhoneProjectActivity.Group?] = filter.chronological ? [nil] : PhoneProjectActivity.Group.allCases.map { $0 }
        ForEach(groups, id: \.self) { group in
            let rows = group.map { group in result.rows.filter { $0.group == group } } ?? result.rows
            if !rows.isEmpty {
                Section {
                    ForEach(rows) { row in
                        Button {
                            Task { await model.openProjectSession(row.reference, from: selection) }
                        } label: { PhoneNavigationLabel(systemImage: nil) { ProjectSessionLabel(row: row, showsGroup: group == nil, now: model.hostNow()) } }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("agents.project.session." + row.id)
                    }
                } header: {
                    if let group {
                        Text(group.title).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).textCase(nil)
                    }
                }
                .listRowInsets(rowInsets).listRowSeparatorTint(PhoneTheme.line).listRowBackground(Color.clear)
            }
        }
        if result.pageCount > 1 {
            HStack(spacing: 10) {
                Button("上一页") { changePage(result.page - 1) }.buttonStyle(PhoneActionStyle(.quiet)).disabled(result.page == 0)
                Spacer(minLength: 0)
                Text("第 \(result.page + 1) / \(result.pageCount) 页").font(PhoneTheme.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
                Spacer(minLength: 0)
                Button("下一页") { changePage(result.page + 1) }.buttonStyle(PhoneActionStyle(.quiet)).disabled(!result.hasMore)
            }
            .listRowInsets(rowInsets).listRowBackground(Color.clear).listRowSeparator(.hidden)
        }
    }

    private func changePage(_ page: Int) {
        guard model.agentProjectSelection == selection, model.currentProjectActivity(selection) else { return }
        var changed = selection
        changed.page = page
        model.agentProjectSelection = changed
    }

    private func notice(_ message: String) -> some View {
        Text(message).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
    }
}

struct ProjectSessionLabel: View {
    let row: PhoneProjectActivity.Row
    var showsGroup = false
    var now = Date()

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(PhoneConversation.visible(row.title)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(2)
            let details = [status, row.updatedAt.map { PhoneTime.relative($0, now: now) }].compactMap { $0 }
            if !details.isEmpty {
                Text(details.joined(separator: " · ")).font(PhoneTheme.caption)
                    .foregroundStyle(row.group == .attention ? PhoneTheme.amber : PhoneTheme.muted)
            }
        }
        .padding(.vertical, 5)
    }

    private var status: String? {
        if row.group == .attention {
            switch row.reason {
            case "approval": return "等你批准"
            case "question": return "等你回答"
            case "unknown": return "结果待核对"
            case "failed": return "运行失败"
            case "unrecognized": return "有一项请求待查看"
            default: break
            }
        }
        return showsGroup && row.group != .recent ? row.group.title : nil
    }
}

struct ProjectSessionSources: View {
    @EnvironmentObject private var model: PhoneModel
    let chat: String
    let sources: PhoneProjectActivity.Sources
    @State private var expanded = false

    var body: some View {
        let context = AgentProjectSelection(host: model.generation, epoch: model.privateSnapshot.epoch)
        if sources.rows.isEmpty {
            Text(emptySources).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
        } else {
            DisclosureGroup("查看 \(sources.rows.count) 条项目会话来源", isExpanded: $expanded) {
                ForEach(sources.rows) { row in
                    Button {
                        Task { await model.openProjectSession(row.reference, from: context, chat: chat) }
                    } label: {
                        PhoneNavigationLabel {
                            VStack(alignment: .leading, spacing: PhoneSpace.xs) {
                                if let inspected = sources.inspected[row.id] {
                                    Text("已查阅 · " + inspected.label + (inspected.changed ? " · 已有更新" : ""))
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(inspected.changed ? PhoneTheme.amber : PhoneTheme.ink2)
                                } else {
                                    Text("仅列表").font(.caption).foregroundStyle(PhoneTheme.muted)
                                }
                                ProjectSessionLabel(row: row, showsGroup: true, now: model.hostNow())
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("agents.project.source." + row.id)
                }
                if sources.partial || sources.hasMissing {
                    Text("只显示部分会话来源").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
            .font(PhoneTheme.caption)
            .foregroundStyle(PhoneTheme.ink2)
            #if LATCH_SCREENS
            .onAppear { if model.staged, ScreensStage.scene == "agent-project-sources" { expanded = true } }
            #endif
        }
    }

    private var emptySources: String {
        if sources.hasMissing { return "项目会话来源已不可用" }
        if sources.partial { return "只读取到部分记录，未找到会话来源" }
        return sources.needsProject && !sources.hasResult ? "请在聊天里指定项目" : "这次查询没有会话来源"
    }
}
