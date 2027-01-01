import LatchNativeCore
import SwiftUI

/**
 * Interactive Kanban sheets for full mobile workflow closure:
 * - Start a WorkItem (`POST /work/items/:id/start`) with prefilled prompt/project/Harness/worktree
 * - Edit WorkItem metadata (`PATCH /work/items/:id`: title, prompt, project, priority, tags, note)
 * - Review/Accept/Dismiss Agent Proposals (`GET /work/proposals/:id`, `/accept`, `/dismiss`)
 * - Join an existing Code session to a WorkItem (`POST /work/items/:id/sessions`)
 * - Join a standalone session card to an open WorkItem
 * - Edit tags & note on a standalone session card (`PATCH /tasks/:id`)
 */

// MARK: - Start WorkItem Sheet

struct WorkItemStartSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let item: PhoneWorkItemSummary
    let stamp: PhoneWorkReadStamp
    var initialPrompt: String? = nil
    var onStarted: ((String) -> Void)? = nil

    @State private var choice = PhoneStartChoice()
    @State private var prompt = ""
    @State private var worktreeNew = false
    @State private var loadingPrompt = false
    @State private var loadedRevision: UInt64?
    @State private var composing = false
    @State private var starting = false
    @State private var failure: String?

    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var engines: [PhoneStartEntry] { PhoneStart.engineMenu(catalog, current: choice.harnessId) }
    private var projects: [PhoneStartEntry] { PhoneStart.projects(catalog).filter { $0.id != "default" } }
    private var harness: NativeJSON { catalog["harnesses"].array.first { $0["id"].string == choice.harnessId } ?? .null }
    private var permission: PhoneStartPermission {
        PhoneStart.permission(catalog, choice: choice, carried: nil, own: true,
            standard: model.canApproveStandard, elevated: model.canApproveElevated)
    }
    private var blocker: String? {
        if !model.connected { return "\(model.currentComputerName) 不在线，连上后可开始。" }
        return PhoneStart.blocker(catalog, choice: choice) ?? PhoneConversation.promptLengthIssue(prompt)
    }
    private var canSubmit: Bool {
        !starting && !loadingPrompt && !composing && blocker == nil
            && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && model.canRun && !model.busy && model.pending.isEmpty && model.boardListStamp == stamp
    }

    var body: some View {
        NavigationStack {
            Form {
                if item.from?.external == true {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(PhoneTheme.amber)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("来自外部内容").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.amber)
                                Text("提议的那一轮读过网页、文件或命令输出，内容可能不是你的意思。开始前请核对要求。")
                                    .font(.caption).foregroundStyle(PhoneTheme.ink2)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
                Section("待办") {
                    Text(PhoneConversation.visible(item.title))
                        .font(.body.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                }
                Section("要求") {
                    if loadingPrompt {
                        WorkLoading(label: "正在读取要求…")
                    } else {
                        LocalTextEditor(text: $prompt, placeholder: "输入要执行的任务要求…", maximumLines: 8, minimumLines: 4, composing: $composing)
                    }
                }
                Section("运行环境") {
                    Picker("项目", selection: $choice.workspaceId) {
                        Text("不用项目").tag(String?.none)
                        ForEach(projects) { project in
                            Text(PhoneConversation.visible(project.name)).tag(Optional(project.id))
                        }
                    }
                    Picker("Harness", selection: $choice.harnessId) {
                        ForEach(engines) { engine in
                            Text(PhoneConversation.visible(engine.name)).tag(Optional(engine.id))
                        }
                    }
                    if let control = permission.control, !control.rows.isEmpty {
                        Picker("权限", selection: Binding(
                            get: { choice.permission ?? control.rows.first(where: \.current)?.value ?? "" },
                            set: { choice.permission = $0.isEmpty ? nil : $0 }
                        )) {
                            OptionSections(rows: control.rows, title: nil) { row in
                                Text(PhoneConversation.visible(row.name)).tag(row.value)
                            }
                        }
                    }
                    if choice.workspaceId != nil {
                        Toggle("新建工作树", isOn: $worktreeNew).tint(PhoneTheme.accent)
                    }
                }
                if let blocker {
                    Section { Text(blocker).font(.footnote).foregroundStyle(PhoneTheme.amber) }
                }
                if let failure {
                    Section { Text(failure).font(.footnote).foregroundStyle(PhoneTheme.red) }
                }
            }
            .disabled(starting)
            .navigationTitle(item.sessionIds.isEmpty ? "开始待办" : "再开一个会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(starting) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(starting ? "正在开始…" : "开始") { Task { await submit() } }
                        .disabled(!canSubmit)
                }
            }
        }
        .interactiveDismissDisabled(starting)
        .onChange(of: model.boardListStamp) { _, current in
            if current != stamp { prompt = ""; failure = nil; dismiss() }
        }
        .task { await initialize() }
    }

    private func initialize() async {
        var next = PhoneStart.defaults(catalog)
        if let projectId = item.projectId, projectId != "default",
           projects.contains(where: { $0.id == projectId }) {
            next.workspaceId = projectId
        }
        if let harnessId = item.harnessId,
           PhoneStart.engines(catalog).contains(where: { $0.id == harnessId }) {
            next.harnessId = harnessId
        }
        choice = next
        worktreeNew = item.worktree == "new"

        if let initialPrompt {
            prompt = initialPrompt
            loadedRevision = item.revision
            return
        }
        if let cached = model.cachedWorkItem(item.id, stamp: stamp), cached.detail.item.revision == item.revision {
            prompt = cached.detail.prompt
            loadedRevision = cached.detail.item.revision
            return
        }
        loadingPrompt = true
        defer { loadingPrompt = false }
        do {
            let raw = try await model.readBoardResource(.item(item.id), stamp: stamp)
            let detail = try PhoneWorkItemDetail(raw, itemId: item.id, privateAllowed: model.mayReadPrivateWork)
            guard !Task.isCancelled else { return }
            prompt = detail.prompt.isEmpty ? item.title : detail.prompt
            loadedRevision = detail.item.revision
        } catch {
            if !Task.isCancelled {
                prompt = item.title
                failure = workReadWords(error, fallback: "未能读取完整要求，可手动编辑后开始")
            }
        }
    }

    private func submit() async {
        guard canSubmit else { return }
        starting = true; failure = nil
        defer { starting = false }
        let result = await model.startWorkItem(
            item: item, baseRevision: loadedRevision ?? item.revision,
            choice: choice, prompt: prompt, worktreeNew: worktreeNew, stamp: stamp
        )
        guard model.boardListStamp == stamp else { dismiss(); return }
        switch result.outcome {
        case .done:
            dismiss()
            if let sid = result.sessionId { onStarted?(sid) }
        case .unknown:
            dismiss()
        case let .refused(no):
            if no.code == "item-changed" {
                failure = "待办已在别处更新，请重新读取要求后再开始。"
                await model.refresh(includeSelectedBody: false)
                await initialize()
            } else {
                failure = no.message.isEmpty ? "电脑未接受这次开始" : no.message
            }
        case let .failed(err):
            failure = err.localizedDescription
        }
    }
}

// MARK: - Edit WorkItem Sheet

struct WorkItemEditSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let item: PhoneWorkItemSummary
    let initialPrompt: String?
    let stamp: PhoneWorkReadStamp
    let existingTags: [String]
    var onSaved: ((PhoneWorkItemDetail) -> Void)? = nil

    @State private var title = ""
    @State private var prompt = ""
    @State private var projectId: String?
    @State private var priority: PhoneWorkPriority = .mid
    @State private var tags: [String] = []
    @State private var tagDraft = ""
    @State private var note = ""
    @State private var loadedPrompt: String = ""
    @State private var loadedRevision: UInt64?
    @State private var loadingPrompt = false
    @State private var composingTitle = false
    @State private var composingPrompt = false
    @State private var composingNote = false
    @State private var saving = false
    @State private var failure: String?

    private var canEditPrompt: Bool { item.sessionIds.isEmpty }

    var body: some View {
        let projects = PhoneStart.projects(model.snapshot["catalog"]).filter { $0.id != "default" }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let invalidTitle = cleanTitle.isEmpty || cleanTitle.unicodeScalars.count > 120 || cleanTitle.rangeOfCharacter(from: .newlines) != nil
        let longPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 16_000
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let invalidNote = cleanNote.unicodeScalars.count > 140 || cleanNote.rangeOfCharacter(from: .newlines) != nil

        NavigationStack {
            Form {
                Section("标题") {
                    LocalTextEditor(text: $title, placeholder: "待办标题", maximumLines: 2, minimumLines: 2, composing: $composingTitle)
                    if cleanTitle.unicodeScalars.count > 120 || cleanTitle.rangeOfCharacter(from: .newlines) != nil {
                        Text("标题最多 120 个字，只能写一行").font(.caption).foregroundStyle(PhoneTheme.red)
                    }
                }
                Section {
                    if canEditPrompt {
                        if loadingPrompt {
                            WorkLoading(label: "正在读取要求…")
                        } else {
                            LocalTextEditor(text: $prompt, placeholder: "待办要求（选填）", maximumLines: 6, minimumLines: 4, composing: $composingPrompt)
                            if longPrompt { Text("要求最多 16,000 个字符").font(.caption).foregroundStyle(PhoneTheme.red) }
                        }
                    } else {
                        Text("已有会话开始后，要求保持只读。").font(.footnote).foregroundStyle(PhoneTheme.muted)
                    }
                } header: { Text("要求") }

                Section("属性") {
                    Picker("优先级", selection: $priority) {
                        ForEach(PhoneWorkPriority.allCases, id: \.self) { level in
                            Text(level.label).tag(level)
                        }
                    }
                    Picker("项目", selection: $projectId) {
                        Text("无项目").tag(String?.none)
                        ForEach(projects) { project in
                            Text(PhoneConversation.visible(project.name)).tag(Optional(project.id))
                        }
                    }
                }

                Section {
                    TagEditorSection(tags: $tags, draft: $tagDraft, suggestions: existingTags)
                } header: { Text("标签（最多 8 个）") }

                Section("备注（仅展示，不发给 Agent）") {
                    LocalTextEditor(text: $note, placeholder: "一句简短备注（选填）", maximumLines: 2, minimumLines: 1, composing: $composingNote)
                    if invalidNote {
                        Text("备注最多 140 个字，只能写一行").font(.caption).foregroundStyle(PhoneTheme.red)
                    }
                }

                if let failure {
                    Section { Text(failure).font(.footnote).foregroundStyle(PhoneTheme.red) }
                }
            }
            .disabled(saving)
            .navigationTitle("编辑待办").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(saving || loadingPrompt || invalidTitle || longPrompt || invalidNote
                            || composingTitle || composingPrompt || composingNote || model.busy || !model.pending.isEmpty || model.boardListStamp != stamp)
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .onChange(of: model.boardListStamp) { _, current in
            if current != stamp { title = ""; prompt = ""; note = ""; tags = []; failure = nil; dismiss() }
        }
        .task { await loadInitial() }
    }

    private func loadInitial() async {
        title = item.title
        projectId = item.projectId == "default" ? nil : item.projectId
        priority = item.priorityLevel
        tags = item.tags
        note = item.note ?? ""
        loadedRevision = item.revision
        if let initialPrompt {
            prompt = initialPrompt
            loadedPrompt = initialPrompt
            return
        }
        guard canEditPrompt else { return }
        if let cached = model.cachedWorkItem(item.id, stamp: stamp), cached.detail.item.revision == item.revision {
            prompt = cached.detail.prompt
            loadedPrompt = cached.detail.prompt
            loadedRevision = cached.detail.item.revision
            return
        }
        loadingPrompt = true
        defer { loadingPrompt = false }
        if let raw = try? await model.readBoardResource(.item(item.id), stamp: stamp),
           let detail = try? PhoneWorkItemDetail(raw, itemId: item.id, privateAllowed: model.mayReadPrivateWork) {
            prompt = detail.prompt
            loadedPrompt = detail.prompt
            loadedRevision = detail.item.revision
        }
    }

    private func save() async {
        guard !saving else { return }
        saving = true; failure = nil
        defer { saving = false }
        let baseRevision = loadedRevision ?? item.revision
        var fields: [String: NativeJSON] = [:]
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanTitle != item.title { fields["title"] = .string(cleanTitle) }
        if canEditPrompt {
            let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleanPrompt != loadedPrompt.trimmingCharacters(in: .whitespacesAndNewlines) {
                fields["prompt"] = .string(cleanPrompt)
            }
        }
        let currentProject = item.projectId == "default" ? nil : item.projectId
        if projectId != currentProject {
            fields["projectId"] = projectId.map(NativeJSON.string) ?? .null
        }
        if priority != item.priorityLevel {
            fields["priority"] = .string(priority.rawValue)
        }
        var finalTags = tags
        let pendingTag = tagDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !pendingTag.isEmpty, let merged = PhoneWorkItems.normalizeTags(finalTags + [pendingTag]) {
            finalTags = merged
        }
        if finalTags != item.tags {
            fields["tags"] = finalTags.isEmpty ? .null : .array(finalTags.map(NativeJSON.string))
        }
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let currentNote = item.note ?? ""
        if cleanNote != currentNote {
            fields["note"] = cleanNote.isEmpty ? .null : .string(cleanNote)
        }
        guard !fields.isEmpty else { dismiss(); return }

        let outcome = await model.boardWorkChange(.edit(item: item.id, revision: baseRevision, fields: fields), stamp: stamp)
        guard model.boardListStamp == stamp else { dismiss(); return }
        switch outcome {
        case let .done(answer):
            if let updated = try? PhoneWorkItemDetail(answer, itemId: item.id, privateAllowed: model.mayReadPrivateWork) {
                onSaved?(updated)
            }
            dismiss()
        case .unknown:
            dismiss()
        default:
            failure = workChangeFailure(outcome)
        }
    }
}

// MARK: - Proposal Review Sheet

struct WorkProposalReviewSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let proposal: PhoneWorkProposalSummary
    let stamp: PhoneWorkReadStamp
    var project: PhoneProjectRoute? = nil
    private var currentStamp: PhoneWorkReadStamp? { model.boardStamp(in: project) }
    var onAccepted: (([String]) -> Void)? = nil

    private struct EditableEntry: Identifiable {
        let index: Int
        let position: Int
        var id: Int { index }
        var selected: Bool
        var title: String
        var prompt: String
        let projectId: String?
        let harnessId: String?
        let tags: [String]
    }

    @State private var detail: PhoneWorkProposalSummary?
    @State private var entries: [EditableEntry] = []
    @State private var loading = true
    @State private var readFailure: String?
    @State private var submitting = false
    @State private var writeFailure: String?

    private var selectedEntries: [EditableEntry] { entries.filter(\.selected) }
    private var canDismiss: Bool {
        !submitting && !loading && !model.busy && model.pending.isEmpty && detail != nil && currentStamp == stamp
            && (project == nil || !selectedEntries.isEmpty)
    }
    private var canAccept: Bool {
        !submitting && !loading && !selectedEntries.isEmpty
            && selectedEntries.allSatisfy {
                let t = $0.title.trimmingCharacters(in: .whitespacesAndNewlines)
                return !t.isEmpty && t.unicodeScalars.count <= 120 && t.rangeOfCharacter(from: .newlines) == nil
                    && $0.prompt.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count <= 16_000
            }
            && model.canRun && !model.busy && model.pending.isEmpty && currentStamp == stamp
    }

    var body: some View {
        NavigationStack {
            Form {
                if let name = project?.current(model)?.name {
                    Section {
                        Label(PhoneConversation.visible(name), systemImage: "folder")
                            .font(.subheadline.weight(.medium))
                        Text("只处理这个项目中选中的提议。其他项目的提议会保留。")
                            .font(.footnote).foregroundStyle(PhoneTheme.ink2)
                    }
                }
                if proposal.external {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(PhoneTheme.amber)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("来自外部内容").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.amber)
                                Text("提议的那一轮读过网页、文件或命令输出。请先审阅每条要求再决定是否收下。")
                                    .font(.caption).foregroundStyle(PhoneTheme.ink2)
                            }
                        }
                    }
                }
                Section {
                    LabeledContent("提议者") {
                        Text(PhoneConversation.visible(PhoneBoardSnapshot.proposerLabel(
                            sessionId: proposal.fromSessionId, agentId: proposal.fromAgentId, snapshot: model.snapshot
                        )))
                    }
                    if let goal = proposal.goal, !goal.isEmpty {
                        LabeledContent("目标") { Text(PhoneConversation.visible(goal)) }
                    }
                }
                if loading {
                    Section { WorkLoading(label: "正在读取完整提议…") }
                } else if let readFailure {
                    Section { WorkReadNotice(title: readFailure) { await loadDetail() } }
                } else {
                    ForEach($entries) { $entry in
                        Section {
                            if entries.count > 1 {
                                Toggle(isOn: $entry.selected) {
                                    Text(project == nil ? "收下这一条" : "处理这一条").font(.subheadline.weight(.medium))
                                }
                                .tint(PhoneTheme.accent)
                            }
                            LocalTextEditor(text: $entry.title, placeholder: "标题", maximumLines: 2, minimumLines: 1)
                            LocalTextEditor(text: $entry.prompt, placeholder: "要求", maximumLines: 8, minimumLines: project == nil ? 4 : 2)
                            if !entry.tags.isEmpty {
                                HStack(spacing: 6) {
                                    ForEach(entry.tags, id: \.self) { tag in
                                        Text(PhoneConversation.visible(tag))
                                            .font(.caption).foregroundStyle(PhoneTheme.ink2)
                                            .padding(.horizontal, 7).padding(.vertical, 3)
                                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.tag))
                                    }
                                }
                            }
                        } header: {
                            Text(entries.count > 1 ? "待办 \(entry.position)" : "提议内容")
                        }
                    }
                }
                if let writeFailure {
                    Section { Text(writeFailure).font(.footnote).foregroundStyle(PhoneTheme.red) }
                }
            }
            .disabled(submitting)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if project != nil && model.canRun {
                    HStack(spacing: 12) {
                        Button("拒绝 \(selectedEntries.count) 条", role: .destructive) { Task { await dismissProposal() } }
                            .buttonStyle(PhoneActionStyle(.secondary))
                            .disabled(!canDismiss)
                        Spacer(minLength: 0)
                        Button(entries.count > 1 ? "接受 \(selectedEntries.count) 条" : "接受为待办") { Task { await acceptProposal() } }
                            .buttonStyle(PhoneActionStyle(.primary))
                            .disabled(!canAccept)
                    }
                    .padding(.horizontal, 18).padding(.vertical, 10)
                    .background(PhoneTheme.canvas).overlay(alignment: .top) { Divider() }
                }
            }
            .navigationTitle("审阅提议").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.disabled(submitting) }
                ToolbarItemGroup(placement: .bottomBar) {
                    if project == nil && model.canRun {
                        Button("不要", role: .destructive) { Task { await dismissProposal() } }
                            .disabled(!canDismiss)
                        Spacer()
                        Button(entries.count > 1 ? "接受 \(selectedEntries.count) 条" : "接受为待办") {
                            Task { await acceptProposal() }
                        }
                        .fontWeight(.semibold)
                        .disabled(!canAccept)
                    }
                }
            }
        }
        .interactiveDismissDisabled(submitting)
        .onChange(of: currentStamp, initial: true) { _, current in
            if current != stamp { detail = nil; entries = []; readFailure = nil; writeFailure = nil; dismiss() }
        }
        .task { await loadDetail() }
    }

    private func loadDetail() async {
        loading = true; readFailure = nil; detail = nil; entries = []
        defer { loading = false }
        do {
            let raw = try await model.readBoardResource(.proposal(proposal.id), stamp: stamp, project: project)
            let parsed = try PhoneWorkProposalDetail(raw, proposalId: proposal.id, privateAllowed: model.mayReadPrivateWork)
            guard !Task.isCancelled, stamp == currentStamp else { return }
            let visible: PhoneWorkProposalSummary
            if let project {
                guard let scoped = parsed.proposal.scoped(to: project.id),
                      scoped.revision == proposal.revision, scoped.external == proposal.external,
                      scoped.isPrivate == proposal.isPrivate, scoped.pendingEntries.map(\.index) == proposal.pendingEntries.map(\.index),
                      scoped.pendingEntries.allSatisfy({ $0.prompt != nil }) else { throw NativeFailure.changedElsewhere }
                visible = scoped
            } else {
                visible = parsed.proposal
            }
            detail = visible
            entries = visible.pendingEntries.enumerated().map { offset, row in
                EditableEntry(
                    index: row.index, position: (project == nil ? row.index : offset) + 1, selected: true, title: row.title,
                    prompt: row.prompt ?? "", projectId: row.projectId, harnessId: row.harnessId, tags: row.tags
                )
            }
        } catch {
            if !Task.isCancelled { readFailure = workReadWords(error, fallback: "读不到这条提议") }
        }
    }

    private func acceptProposal() async {
        guard canAccept, let current = detail else { return }
        submitting = true; writeFailure = nil
        defer { submitting = false }
        let edited: [NativeJSON] = selectedEntries.map { entry in
            var obj: [String: NativeJSON] = [
                "index": .number(Double(entry.index)),
                "title": .string(entry.title.trimmingCharacters(in: .whitespacesAndNewlines)),
                "prompt": .string(entry.prompt.trimmingCharacters(in: .whitespacesAndNewlines)),
            ]
            if let projectId = entry.projectId { obj["projectId"] = .string(projectId) }
            if let harnessId = entry.harnessId { obj["harnessId"] = .string(harnessId) }
            if !entry.tags.isEmpty { obj["tags"] = .array(entry.tags.map(NativeJSON.string)) }
            return .object(obj)
        }
        let change = PhoneWorkChange.acceptProposal(proposal: current.id, revision: current.revision, entries: edited, project: project?.id)
        let outcome = await model.boardWorkChange(change, stamp: stamp, project: project)
        guard currentStamp == stamp else { dismiss(); return }
        switch outcome {
        case let .done(answer):
            let ids = answer["itemIds"].array.compactMap(\.string)
            dismiss()
            if !ids.isEmpty { onAccepted?(ids) }
        case .unknown:
            dismiss()
        default:
            writeFailure = workChangeFailure(outcome)
        }
    }

    private func dismissProposal() async {
        guard canDismiss, let current = detail else { return }
        submitting = true; writeFailure = nil
        defer { submitting = false }
        let indexes = project == nil ? nil : selectedEntries.map(\.index)
        let change = PhoneWorkChange.dismissProposal(proposal: current.id, revision: current.revision, entries: indexes, project: project?.id)
        let outcome = await model.boardWorkChange(change, stamp: stamp, project: project)
        guard currentStamp == stamp else { dismiss(); return }
        switch outcome {
        case .done, .unknown: dismiss()
        default: writeFailure = workChangeFailure(outcome)
        }
    }
}

// MARK: - Join Session to WorkItem Sheet

struct WorkJoinSessionSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let item: PhoneWorkItemSummary
    let stamp: PhoneWorkReadStamp
    var onJoined: ((PhoneWorkItemDetail) -> Void)? = nil

    @State private var query = ""
    @State private var joiningId: String?
    @State private var failure: String?

    var body: some View {
        let board = model.boardSnapshot()
        let candidates = PhoneBoardSnapshot.joinableSessions(snapshot: model.snapshot, items: board.items)
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = needle.isEmpty ? candidates : candidates.filter {
            ($0["title"].string ?? "").localizedCaseInsensitiveContains(needle)
        }
        NavigationStack {
            List {
                if let failure {
                    Text(failure).font(.footnote).foregroundStyle(PhoneTheme.red)
                }
                if matches.isEmpty {
                    PhoneStateView(title: candidates.isEmpty ? "没有可加入的代码会话" : "没有匹配的会话", symbol: "bubble.left", fill: false)
                        .listRowSeparator(.hidden)
                } else {
                    ForEach(matches, id: \.id) { task in
                        let id = task["id"].string ?? ""
                        let title = PhoneConversation.visible(task["title"].string ?? "未命名会话")
                        let project = PhoneSessions.project(of: task, workspaces: model.snapshot["catalog"]["workspaces"].array)?["name"].string
                        Button {
                            Task { await join(id) }
                        } label: {
                            HStack(spacing: 10) {
                                EngineTile(mark: model.engineMark(task["harnessId"].string), size: 20)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(title).font(.body.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    if let project {
                                        Text(PhoneConversation.visible(project)).font(.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                Spacer()
                                if joiningId == id { ProgressView().controlSize(.small) }
                            }
                            .frame(minHeight: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(joiningId != nil || model.busy || !model.pending.isEmpty)
                    }
                }
            }
            .searchable(text: $query, prompt: "搜索会话")
            .navigationTitle("加入已有会话").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(joiningId != nil) }
            }
        }
        .onChange(of: model.boardListStamp) { _, current in
            if current != stamp { query = ""; failure = nil; dismiss() }
        }
    }

    private func join(_ sessionId: String) async {
        guard joiningId == nil else { return }
        joiningId = sessionId; failure = nil
        defer { joiningId = nil }
        let outcome = await model.boardWorkChange(.joinSession(item: item.id, sessionId: sessionId), stamp: stamp)
        guard model.boardListStamp == stamp else { dismiss(); return }
        switch outcome {
        case let .done(answer):
            if let updated = try? PhoneWorkItemDetail(answer, itemId: item.id, privateAllowed: model.mayReadPrivateWork) {
                onJoined?(updated)
            }
            dismiss()
        case .unknown: dismiss()
        default: failure = workChangeFailure(outcome)
        }
    }
}

// MARK: - Add Standalone Session to a WorkItem Sheet

struct SessionJoinWorkItemSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let session: PhoneBoardSessionCard
    let stamp: PhoneWorkReadStamp

    @State private var joiningItemId: String?
    @State private var failure: String?

    var body: some View {
        let openItems = PhoneBoardSnapshot.openItemsForSession(items: model.boardSnapshot().items)
        NavigationStack {
            List {
                if let failure {
                    Text(failure).font(.footnote).foregroundStyle(PhoneTheme.red)
                }
                if openItems.isEmpty {
                    PhoneStateView(title: "没有可加入的未完成待办", symbol: "checklist", fill: false)
                        .listRowSeparator(.hidden)
                } else {
                    ForEach(openItems) { item in
                        Button { Task { await join(item.id) } } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "checklist").foregroundStyle(PhoneTheme.muted)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(PhoneConversation.visible(item.title)).font(.body.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    Text("\(item.sessionIds.count) / 16 个会话 · \(item.group?.label ?? "未开始")")
                                        .font(.caption).foregroundStyle(PhoneTheme.muted)
                                }
                                Spacer()
                                if joiningItemId == item.id { ProgressView().controlSize(.small) }
                            }
                            .frame(minHeight: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(joiningItemId != nil || model.busy || !model.pending.isEmpty)
                    }
                }
            }
            .navigationTitle("加入待办").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(joiningItemId != nil) }
            }
        }
        .onChange(of: model.boardListStamp) { _, current in
            if current != stamp { failure = nil; dismiss() }
        }
    }

    private func join(_ itemId: String) async {
        guard joiningItemId == nil else { return }
        joiningItemId = itemId; failure = nil
        defer { joiningItemId = nil }
        let outcome = await model.boardWorkChange(.joinSession(item: itemId, sessionId: session.id), stamp: stamp)
        guard model.boardListStamp == stamp else { dismiss(); return }
        switch outcome {
        case .done, .unknown: dismiss()
        default: failure = workChangeFailure(outcome)
        }
    }
}

// MARK: - Session Board Metadata Sheet (Tags & Note)

struct SessionBoardMetaSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let session: PhoneBoardSessionCard
    let existingTags: [String]

    @State private var priority: PhoneWorkPriority = .mid
    @State private var tags: [String] = []
    @State private var tagDraft = ""
    @State private var note = ""
    @State private var saving = false

    var body: some View {
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let invalidNote = cleanNote.unicodeScalars.count > 140 || cleanNote.rangeOfCharacter(from: .newlines) != nil
        NavigationStack {
            Form {
                Section("优先级") {
                    Picker("优先级", selection: $priority) {
                        ForEach(PhoneWorkPriority.allCases, id: \.self) { level in
                            Text(level.label).tag(level)
                        }
                    }.pickerStyle(.segmented)
                }
                Section("标签（最多 8 个）") {
                    TagEditorSection(tags: $tags, draft: $tagDraft, suggestions: existingTags)
                }
                Section("备注（仅展示）") {
                    LocalTextEditor(text: $note, placeholder: "一句简短备注（选填）", maximumLines: 2, minimumLines: 1)
                    if invalidNote {
                        Text("备注最多 140 个字，只能写一行").font(.caption).foregroundStyle(PhoneTheme.red)
                    }
                }
            }
            .disabled(saving)
            .navigationTitle("卡片属性").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(saving || invalidNote || model.busy)
                }
            }
        }
        .onAppear {
            priority = session.priority
            tags = session.tags
            note = session.note ?? ""
        }
        .onChange(of: model.hasContentWindow) { _, open in
            if !open { note = ""; tags = []; tagDraft = ""; dismiss() }
        }
        .onChange(of: model.generation) { _, _ in
            note = ""; tags = []; tagDraft = ""; dismiss()
        }
    }

    private func save() async {
        saving = true; defer { saving = false }
        var finalTags = tags
        let pendingTag = tagDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !pendingTag.isEmpty, let merged = PhoneWorkItems.normalizeTags(finalTags + [pendingTag]) {
            finalTags = merged
        }
        if priority != session.priority {
            _ = await model.setSessionBoardPriority(session.task, priority)
        }
        if finalTags != session.tags {
            _ = await model.setSessionBoardTags(session.task, finalTags.isEmpty ? nil : finalTags)
        }
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanNote != (session.note ?? "") {
            _ = await model.setSessionBoardNote(session.task, cleanNote.isEmpty ? nil : cleanNote)
        }
        dismiss()
    }
}

// MARK: - Reusable Tag Chip Editor

struct TagEditorSection: View {
    @Binding var tags: [String]
    @Binding var draft: String
    let suggestions: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !tags.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(tags, id: \.self) { tag in
                            HStack(spacing: 4) {
                                Text(PhoneConversation.visible(tag)).font(.caption).foregroundStyle(PhoneTheme.ink)
                                Button {
                                    tags.removeAll { $0 == tag }
                                } label: {
                                    Image(systemName: "xmark").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.muted)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("移除标签 \(tag)")
                            }
                            .padding(.horizontal, 8).padding(.vertical, 5)
                            .background(PhoneTheme.bubble, in: Capsule())
                        }
                    }
                }
            }
            if tags.count < 8 {
                HStack(spacing: 8) {
                    TextField("输入新标签后点添加", text: $draft)
                        .onSubmit { addDraft() }
                    Button("添加") { addDraft() }
                        .buttonStyle(.borderless)
                        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            let remaining = suggestions.filter { !tags.contains($0) }.prefix(8)
            if !remaining.isEmpty && tags.count < 8 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(remaining), id: \.self) { suggestion in
                            Button {
                                if let next = PhoneWorkItems.normalizeTags(tags + [suggestion]) { tags = next }
                            } label: {
                                Label(PhoneConversation.visible(suggestion), systemImage: "plus")
                                    .labelStyle(TightLabel())
                            }
                            .buttonStyle(PhoneChipStyle())
                        }
                    }
                }
            }
        }
    }

    private func addDraft() {
        let pieces = draft.split(whereSeparator: { $0 == "," || $0 == "，" }).map(String.init)
        if let next = PhoneWorkItems.normalizeTags(tags + pieces) {
            tags = next
            draft = ""
        }
    }
}
