import LatchNativeCore
import SwiftUI

struct PhoneProjectRoute: Identifiable {
    let id: String
    let host: UUID
    let window: UUID
    let scope: String?

    @MainActor func current(_ model: PhoneModel) -> PhoneProject? {
        guard host == model.generation, model.privateSnapshot.accepts(window), model.hasContentWindow,
              model.privateSnapshot.confirmed, model.snapshot["device"]["dataScope"].string == scope,
              model.tab == .code, model.hasScope("view") else { return nil }
        return model.projectDirectory[id]
    }

    @MainActor func location(_ model: PhoneModel) -> String {
        let device = model.selectedHost.map { model.computerName($0) } ?? model.snapshot["hostName"].string
        return [device, current(model)?.name].compactMap { $0 }.map { PhoneConversation.visible($0) }.joined(separator: " · ")
    }
}

extension PhoneModel {
    var projectPinWindow: UUID? {
        guard projectListConfirmed, hasContentWindow, privateSnapshot.confirmed, hasScope("view"),
              !projectDirectory.ordered.isEmpty else { return nil }
        return privateSnapshot.epoch
    }

    func loadProjectPins() async {
        guard let window = projectPinWindow, projectPins == nil, let workspace else { return }
        let host = generation
        do {
            let pins = try await workspace.projectPins()
            guard generation == host, projectPinWindow == window, projectPins == nil, !Task.isCancelled else { return }
            projectPins = pins
        } catch {
            if generation == host, projectPinWindow == window, !Task.isCancelled { inform("读不到置顶项目，请重新打开项目列表。") }
        }
    }

    func changeProjectPin(_ id: String) async {
        guard let pins = projectPins, projectDirectory[id] != nil, let window = projectPinWindow,
              projectPinWrite == nil, transportReady else { return }
        let enabled = !pins.ids.contains(id)
        #if LATCH_SCREENS
        if staged { projectPins = pins.setting(id, enabled: enabled); return }
        #endif
        guard let workspace, let transport = installedTransport else { return }
        let host = generation, write = UUID()
        projectPinWrite = write
        defer { if projectPinWrite == write { projectPinWrite = nil } }
        do {
            let updated = try await workspace.pinProject(id, enabled: enabled, transport: transport)
            guard host == generation, projectPinWrite == write, projectPinWindow == window else { return }
            projectPins = updated
        } catch {
            if generation == host, projectPinWindow == window { inform("没能保存置顶项目，请重新连接后再试。") }
        }
    }

    func holdProjectDraft(_ text: String, route: PhoneProjectRoute, milestone: UInt64?, direct: Bool = false) {
        guard route.current(self) != nil else { return }
        guard let milestone, !text.isEmpty else { pendingProjectDrafts.removeValue(forKey: route.id); return }
        pendingProjectDrafts[route.id] = (route.window, milestone, text, direct)
    }
}

private struct ProjectEditor: View {
    @Binding var text: String
    let hint: String
    var lines: Int = 4
    var focused: Binding<Bool>? = nil
    var composing: Binding<Bool>? = nil

    var body: some View {
        LocalTextEditor(text: $text, placeholder: hint, maximumLines: lines, focused: focused, composing: composing)
            .overlay(alignment: .topLeading) {
                if text.isEmpty && composing?.wrappedValue != true {
                    PromptHint(text: hint)
                }
            }
    }
}

private struct ProjectReview: Identifiable {
    let proposal: PhoneWorkProposalSummary
    let stamp: PhoneWorkReadStamp
    var id: String { proposal.id }
}

private enum ProjectTab { case discussion, tasks, files }
private struct ProjectRead: Equatable {
    let summary: NativeJSON
    let online: Bool
    let refresh: Int
}

/** Each route is tied to the original computer and verification window. Switching tabs keeps the draft and the live read. */
struct ProjectWorkspaceView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    let route: PhoneProjectRoute
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var roundScaled: CGFloat = 36
    @State private var showingBoth = false
    @State private var tab = ProjectTab.discussion
    @State private var bookmark = ConversationScrollBookmark()
    @State private var detail: NativeJSON = .null
    @State private var problem: String?
    @State private var readError: String?
    @State private var retry = 0
    @State private var draft = ""
    @State private var direct = ""
    @State private var composing = false
    @State private var focused = false
    @State private var settings = false
    @State private var history: PhoneProject.Page?
    @State private var review: ProjectReview?
    @State private var abandoning = false
    @State private var active = false
    @State private var leaving = false
    @State private var existingDraft = false
    @State private var lastSubmission: String?

    private var project: PhoneProject? { route.current(model) }
    private var verified: NativeJSON {
        guard project?.accepts(detail, full: route.scope == "all") == true else { return .null }
        return detail
    }
    // The verified detail can announce a new period before the list projection catches up.
    private var milestone: UInt64 { verified["milestone"].integer ?? project?.summary["milestone"].integer ?? 0 }
    private var coordinator: NativeJSON {
        verified == .null ? project?.summary["coordinator"] ?? .null : verified["coordinator"]
    }
    private var awaiting: NativePendingWrite? {
        model.pending.first { PhoneProject.projectId($0) == route.id }
    }
    private var canWrite: Bool {
        !model.busy && model.transportReady && model.canRun && model.pending.isEmpty && verified != .null
    }
    private var online: Bool { model.transportReady && phase == .active && project != nil }
    private var key: ProjectRead {
        var summary = project?.summary ?? .null
        if summary["coordinator"]["status"].string == "running" {
            var fields = summary.object
            var lead = summary["coordinator"].object
            lead.removeValue(forKey: "updatedAt")
            fields["coordinator"] = .object(lead)
            summary = .object(fields)
        }
        return ProjectRead(summary: summary, online: online, refresh: retry)
    }

    var body: some View {
        NavigationStack {
            if let project {
                let cards = project.cards(model.boardSnapshot(), tasks: model.snapshot["tasks"].array)
                let waiting = cards.lazy.filter { $0.group == .attention }.count
                let files = model.snapshot["catalog"]["features"]["fileTree"].bool && PhoneWorkItems.canReadFiles(model.snapshot)
                let rooms = route.scope == "all" ? PhoneAgentRooms.summaries(from: model.snapshot).filter { $0.workspaceId == project.id } : []
                VStack(spacing: 0) {
                    if !model.transportReady { Text("正在重连，当前内容可能已过期").font(.footnote).foregroundStyle(PhoneTheme.amber) }
                    if let pending = awaiting { retryBar(pending) }
                    if let problem { Text(problem).font(.footnote).foregroundStyle(PhoneTheme.red).padding(.horizontal) }
                    GeometryReader { frame in
                        let split = frame.size.width >= 800 && !typeSize.isAccessibilitySize
                        HStack(spacing: 0) {
                            if split {
                                VStack(alignment: .leading, spacing: 0) {
                                    discussion(project, cards: cards, paired: true)
                                }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                                Divider()
                            }
                            panel(project, cards: cards, waiting: waiting, files: files, split: split)
                                .frame(width: split ? min(440, frame.size.width * 0.42) : nil)
                        }
                        .onChange(of: split, initial: true) { _, value in showingBoth = value }
                    }
                }
                .frame(maxWidth: 1280, maxHeight: .infinity, alignment: .top)
                .background(PhoneTheme.canvas)
                .navigationTitle(PhoneConversation.visible(project.name))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { leave() } }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { start() } label: { Image(systemName: "plus") }
                            .accessibilityLabel("新建项目会话")
                            .disabled(!model.canRun || !model.transportReady || !project.available)
                    }
                    if !rooms.isEmpty {
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu {
                                ForEach(rooms) { room in
                                    Button(PhoneConversation.visible(room.title)) {
                                        guard self.project != nil, model.agentRoomSummary(room.id)?.workspaceId == project.id else { return }
                                        keepDraft()
                                        dismiss()
                                        model.selectAgentRoom(room.id)
                                    }
                                }
                            } label: { Image(systemName: "bubble.left.and.bubble.right") }
                                .accessibilityLabel("项目讨论室")
                        }
                    }
                    if verified != .null {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button { settings = true } label: { Image(systemName: "slider.horizontal.3") }
                                .accessibilityLabel("项目统筹与记忆")
                        }
                    }
                }
            }
        }
        .interactiveDismissDisabled(!draft.isEmpty || !direct.isEmpty || model.busy)
        .confirmationDialog("离开项目？草稿可保留到本次设备验证结束或项目换期。", isPresented: $leaving, titleVisibility: .visible) {
            Button("保留草稿并离开") { keepDraft(); dismiss() }
            Button("放弃草稿并离开", role: .destructive) { bookmark.capture(); draft = ""; direct = ""; dismiss() }
            Button("继续编辑", role: .cancel) {}
        }
        .confirmationDialog("新会话里还有草稿或附件。先处理原草稿，避免发到另一个项目。", isPresented: $existingDraft, titleVisibility: .visible) {
            Button("保留项目草稿，回到原草稿") {
                guard project != nil, !model.busy else { return }
                keepDraft()
                dismiss()
                if model.newSessionDraft == nil { model.openNewSession() }
            }
            Button("继续编辑项目", role: .cancel) {}
        }
        .sheet(item: $review) { selected in
            WorkProposalReviewSheet(proposal: selected.proposal, stamp: selected.stamp, project: route)
        }
        .sheet(item: $history) { page in
            NavigationStack {
                ProjectHistoryReader(route: route, origin: page)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("回到当前对话") { history = nil } } }
            }
        }
        .sheet(isPresented: $settings) {
            if project != nil {
                ProjectRoleSheet(route: route, detail: verified, canWrite: canWrite, hasDraft: !draft.isEmpty || !direct.isEmpty, apply: apply)
            }
        }
        .onAppear {
            active = true
            if let kept = model.pendingProjectDrafts.removeValue(forKey: route.id), kept.window == route.window,
               kept.milestone == milestone {
                if kept.direct { direct = kept.text } else { draft = kept.text }
            }
        }
        .onDisappear { active = false }
        .onChange(of: milestone) { _, _ in
            draft = ""; direct = ""; problem = nil
            focused = false; composing = false
        }
        .onChange(of: project == nil, initial: true) { _, gone in
            if gone { detail = .null; draft = ""; direct = ""; settings = false; history = nil; review = nil; dismiss() }
        }
        .task(id: key) { await updateDetail(key) }
    }

    private func leave() {
        if draft.isEmpty && direct.isEmpty { bookmark.capture(); dismiss() } else { leaving = true }
    }

    private func start() {
        guard let project, project.available, model.transportReady, model.canRun else { return }
        guard !composing, !model.busy else { return }
        let tray = PhoneModel.newSessionTray
        if model.attachLocked(tray) {
            problem = "请先核对上一次新会话的发送结果。"
            return
        }
        // The normal composer owns one tray per computer. Never borrow its contents or silently replace them.
        if !model.heldDrafts.text(for: tray, visible: model.hasContentWindow).isEmpty || model.hasAttachments(tray)
            || model.returnedText[tray]?.isEmpty == false {
            existingDraft = true
            return
        }
        bookmark.capture()
        if !draft.isEmpty { model.holdProjectDraft(draft, route: route, milestone: milestone) }
        let prompt = direct.trimmingCharacters(in: .whitespacesAndNewlines)
        direct = ""
        dismiss()
        let choice = PhoneStart.Destination(workspaceId: project.id).choice(model.snapshot["catalog"])
        model.openNewSession(choice: choice, prompt: prompt.isEmpty ? nil : prompt)
    }

    private func updateDetail(_ stamp: ProjectRead) async {
        #if LATCH_SCREENS
        if model.staged {
            if ScreensStage.scene == "project-desk-reading" {
                detail = ScreensStage.projectReading(1)
                await ScrollBench.projectReading(model, update: { detail = ScreensStage.projectReading($0) },
                                                  tasks: { selectTab($0 ? .tasks : .discussion) })
                return
            }
            detail = ScreensStage.projectDeskDetail
            if ScreensStage.scene == "project-desk-tasks" { tab = .tasks }
            if ScreensStage.scene == "project-desk-proposal", let proposal = model.boardSnapshot().todoProposals.first?.scoped(to: route.id) {
                tab = .tasks
                try? await Task.sleep(for: .milliseconds(650))
                if !Task.isCancelled { select(.proposal(proposal)) }
            }
            if ScreensStage.scene == "project-desk-roles" || ScreensStage.scene == "project-desk-offline" {
                // Let the project sheet finish presenting before presenting its own role sheet.
                try? await Task.sleep(for: .milliseconds(650))
                if !Task.isCancelled { settings = true }
            }
            return
        }
        #endif
        guard stamp.online, PhoneProject.offered(model.snapshot), let project else { return }
        var previous: NativeJSON?
        while !Task.isCancelled, key == stamp {
            guard let workspace = model.workspace, let access = model.currentFileAccess else { return }
            do {
                let data = try await workspace.projectDetail(project, previous: previous, access: access)
                guard !Task.isCancelled, key == stamp, self.project?.accepts(data, full: route.scope == "all") == true else { return }
                let same = previous?["readTag"].string != nil && previous?["readTag"] == data["readTag"]
                if !same { detail = data }
                previous = data
                readError = nil
                let status = data["coordinator"]["status"].string
                guard status == "running" || status == "waiting-approval" else { return }
                let waiting = status == "waiting-approval" || !data["questions"].array.isEmpty
                try await Task.sleep(for: .milliseconds(waiting ? 1800 : same ? 1100 : 550))
            } catch {
                guard !Task.isCancelled, key == stamp else { return }
                detail = .null
                if (error as? NativeFailure) == .forbidden { readError = "本期统筹仅允许拥有全部数据权限的设备查看。" }
                else { readError = "暂时无法读取项目统筹，请重试。" }
                return
            }
        }
    }

    private func selectTab(_ next: ProjectTab) {
        if tab == .discussion, next != tab, !showingBoth {
            bookmark.capture()
            focused = false
        }
        tab = next
    }

    private func panel(_ project: PhoneProject, cards: [PhoneBoardCard], waiting: Int, files: Bool, split: Bool) -> some View {
        let visible = split && tab == .discussion ? ProjectTab.tasks : tab
        let count = "任务 \(cards.count)"
        return VStack(spacing: 0) {
            if !split || files {
                Picker("项目页面", selection: Binding(get: { visible }, set: selectTab)) {
                    if !split { Text(coordinator == .null ? "开始" : "统筹对话").tag(ProjectTab.discussion) }
                    Text(count).tag(ProjectTab.tasks).accessibilityLabel("共 \(cards.count) 项任务，\(waiting) 项等你处理")
                    if files { Text("文件").tag(ProjectTab.files) }
                }
                .pickerStyle(.segmented)
                .overlay {
                    if waiting > 0 {
                        HStack(spacing: 0) {
                            if !split { Color.clear }
                            Color.clear.overlay {
                                Text(count).font(.system(size: 13, weight: .semibold)).hidden()
                                    .overlay(alignment: .trailing) {
                                        Circle().fill(PhoneTheme.amberIcon).frame(width: 6, height: 6).offset(x: 12)
                                    }
                            }
                            if files { Color.clear }
                        }.accessibilityHidden(true).allowsHitTesting(false)
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
            } else {
                Text(count).font(.headline).frame(minHeight: 44)
            }
            switch visible {
            case .discussion: discussion(project, cards: cards, paired: false)
            case .tasks: taskList(cards)
            case .files:
                if files { ProjectFilesView(route: route) }
                else { Text("这台设备无法查看项目文件。") }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    @ViewBuilder private func discussion(_ project: PhoneProject, cards: [PhoneBoardCard], paired: Bool) -> some View {
        if PhoneProject.offered(model.snapshot) && verified == .null && readError == nil && online {
            PhoneInlineLoadingRow(title: "正在读取项目")
        } else if coordinator == .null || verified == .null || !direct.isEmpty {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Label("新建项目会话", systemImage: "folder").font(.title3.bold())
                    if let readError {
                        Text(readError).font(.callout).foregroundStyle(PhoneTheme.amber)
                        Button("重新读取") { retry += 1 }.buttonStyle(PhoneChipStyle())
                    }
                    if !draft.isEmpty {
                        Text("已保留统筹草稿。重新读取后可继续编辑。").font(.footnote).foregroundStyle(PhoneTheme.muted)
                    } else if model.canRun && project.available {
                        VStack(alignment: .leading, spacing: 12) {
                            ProjectEditor(text: $direct, hint: "在这个项目里要做什么？", lines: 6, composing: $composing)
                                .id(milestone).frame(minHeight: 72, alignment: .top).phoneField()
                            HStack {
                                Text("下一步确认会话设置").font(.footnote).foregroundStyle(PhoneTheme.muted)
                                Spacer()
                                Button("继续") { start() }.buttonStyle(PhoneActionStyle(.primary, capsule: true))
                                    .disabled(!model.transportReady || model.busy || composing)
                            }
                        }
                    } else {
                        Text(project.available ? "这台设备没有发起会话的权限。" : "项目目录暂不可用。").foregroundStyle(PhoneTheme.muted)
                    }
                    if route.scope == "all", verified != .null {
                        Button { settings = true } label: {
                            PhoneNavigationLabel {
                                HStack(spacing: 12) {
                                    Image(systemName: "person.crop.circle.badge.plus").font(PhoneIcon.leading)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text("指定统筹 Agent").font(PhoneTheme.row.weight(.semibold))
                                        Text("可选。持续跟进目标、任务和项目记忆。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                            }
                        }.buttonStyle(.plain).disabled(!canWrite)
                    }
                    if !cards.isEmpty && (!paired || tab == .files) {
                        Divider()
                        Button { selectTab(.tasks) } label: {
                            PhoneNavigationLabel { Label("查看 \(cards.count) 项任务", systemImage: "checklist").font(PhoneTheme.row) }
                        }.buttonStyle(.plain)
                    }
                }.padding(20).padding(.top, 16)
            }.scrollDismissesKeyboard(.interactively)
        } else {
            let attention = cards.filter { $0.group == .attention }.count
            let messages = verified["messages"].array
            let links = project.destinations(cards)
            // The slot is not the currently selected Code session. Its reader must never prefetch that session's history.
            let reader = "project:\(route.id):\(route.window):\(verified["milestone"].integer ?? 0)"
            ConversationReader(session: reader, contentEpoch: route.window, offersTurnIndex: false, finding: .constant(nil),
                               submittedPrompt: lastSubmission, turnIds: messages.map(\.id), tailTurnId: messages.last?.id,
                               turnIndexOf: { id in messages.firstIndex { $0.id == id } }, messageCount: messages.count) {
                LazyVStack(alignment: .leading, spacing: 18) {
                    coordinatorHeader
                    if coordinator["startPending"].bool {
                        Text("首条消息还没确认，请在原设备重试。无法重试时，可在有全部数据和运行权限的设备上核对。")
                            .foregroundStyle(PhoneTheme.amber)
                        if route.scope == "all" && canWrite {
                            ProjectStartCheck(route: route, hasDraft: !draft.isEmpty || !direct.isEmpty, apply: apply)
                                .id(verified["revision"].integer)
                        }
                    } else if messages.isEmpty {
                        Text("从当前目标、任务进度或需要做的决定开始。").foregroundStyle(PhoneTheme.muted)
                    }
                    if let earlier = PhoneProject.Page.older(verified) {
                        Button("查看更早的消息") { history = earlier }.frame(minHeight: 44)
                    }
                    ForEach(messages) { row in
                        let last = row.id == messages.last?.id
                        VStack(alignment: .leading, spacing: 12) {
                            ProjectSpoken(row: row, links: links, online: online) { id in
                                if let card = cards.first(where: { $0.id == id }) { select(card) }
                                else if links[id] != nil, online {
                                    keepDraft()
                                    dismiss()
                                    model.selectInboxSession(id)
                                }
                            }
                            if last { resultAndDecisions }
                        }
                        .padding(.bottom, last ? TurnAnchorMarker.tailPadding : 0)
                        .background(TurnAnchorMarker(turnId: row.id))
                        .id(row.id)
                    }
                    if messages.isEmpty { resultAndDecisions }
                }.padding(.horizontal, 16).padding(.bottom, messages.isEmpty ? 12 : 0)
            }.id(reader).environment(\.scrollBookmark, bookmark).scrollDismissesKeyboard(.interactively)
            composer(available: project.available, attention: !paired || tab == .files ? attention : 0)
                .id(reader + ":input")
        }
    }

    private var coordinatorHeader: some View {
        Button { settings = true } label: {
            PhoneNavigationLabel {
                HStack(spacing: 12) {
                    if route.scope == "all", let id = coordinator["agentId"].string,
                       case let record = PhoneAgents.record(model.snapshot, id: id), record != .null {
                        AgentFace(avatar: PhoneAgentAvatar.parse(record["avatar"]), size: 32, still: true)
                    } else {
                        Image(systemName: "person.crop.circle").foregroundStyle(PhoneTheme.muted)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(PhoneConversation.visible(coordinator["name"].string ?? "统筹 Agent")).font(PhoneTheme.body.weight(.semibold))
                            Text("第 \(verified["milestone"].integer ?? 1) 期").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        }
                        if let goal = verified["goal"].string, !goal.isEmpty {
                            Text(PhoneConversation.visible(goal)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink2)
                        }
                    }
                    .multilineTextAlignment(.leading)
                }
            }
        }.buttonStyle(.plain).padding(.vertical, 8)
            .accessibilityHint("查看项目统筹与记忆")
    }

    private func composer(available: Bool, attention: Int) -> some View {
        let round = min(roundScaled, 52)
        let pending = coordinator["startPending"].bool
        let busy = ["running", "waiting-approval"].contains(coordinator["status"].string ?? "")
        let canSend = canWrite && available && !pending && !coordinator["unavailable"].bool && !busy && !composing
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.utf16.count <= 16_000
        return VStack(alignment: .leading, spacing: 6) {
            if attention > 0 {
                Button { selectTab(.tasks) } label: { Label("\(attention) 项等你处理", systemImage: "exclamationmark.circle") }
                    .buttonStyle(PhoneChipStyle(.amber)).padding(.horizontal, 16)
            }
            ConversationInputBar(focused: $focused) {
                EmptyView()
            } editor: {
                ProjectEditor(text: $draft, hint: model.canRun ? "发给项目统筹" : "这台设备没有发送消息的权限", lines: 5,
                              focused: $focused, composing: $composing)
                    .padding(.leading, 12)
                    .disabled(awaiting != nil || !model.canRun || model.busy || pending)
            } action: {
                if let target = PhoneProject.StopTarget(coordinator) {
                    stopControl(target)
                } else {
                    Button { Task { await apply(.message(draft)) } } label: {
                        Image(systemName: "arrow.up").font(.subheadline.weight(.semibold))
                            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                            .foregroundStyle(canSend ? Color.white : PhoneTheme.faint)
                            .frame(width: round, height: round)
                            .background(canSend ? PhoneTheme.accent : PhoneTheme.bubble, in: Circle())
                            .padding(4)
                            .contentShape(.interaction, Rectangle())
                            .contentShape(.hoverEffect, Circle().inset(by: 4))
                            .hoverEffect(.highlight)
                    }.buttonStyle(PhonePressStyle()).disabled(!canSend).accessibilityLabel("发送给项目统筹")
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                if !available {
                    Text("项目目录暂不可用，请在电脑上检查文件夹。").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                } else if let dispatchNotice {
                    Text(dispatchNotice).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                }
                if draft.utf16.count > 16_000 {
                    Text("消息过长，请缩短后再发送。").font(.caption).foregroundStyle(PhoneTheme.amber)
                }
                Text(visibility)
                    .font(.caption).foregroundStyle(coordinator["sharePersonalMemory"].bool || coordinator["sharedRole"].string == "changed" ? PhoneTheme.amber : PhoneTheme.muted)
            }.padding(.horizontal, 20)
        }.padding(.vertical, 8)
    }

    @ViewBuilder private var resultAndDecisions: some View {
        switch coordinator["status"].string {
        case "running": PhoneInlineLoadingRow(title: "统筹正在处理")
        case "cancelled": Text("这一轮已停止。").foregroundStyle(PhoneTheme.muted)
        case "failed": Text("这一轮执行失败。请检查模型或运行状态后重试。").foregroundStyle(PhoneTheme.red)
        case "interrupted": Text("这一轮意外中断。请核对已有结果，再决定是否继续。").foregroundStyle(PhoneTheme.amber)
        default: EmptyView()
        }
        decisions
    }

    private func stopControl(_ target: PhoneProject.StopTarget) -> some View {
        let stamp = key
        let context = PhoneDecisionContext(sessionId: target.session, runId: target.run) {
            active && !settings && history == nil && review == nil && (tab == .discussion || showingBoth)
                && stamp == key && online && self.project != nil && PhoneProject.StopTarget(coordinator) == target
        }
        let path = PhoneModel.cancelPath(target.session)
        let pending = model.controlPending
        let same = pending["path"].string == path && pending["fields"]["runId"].string == target.run
        let stopping = model.controlsInFlight.contains(path)
        return Button {
            Task { await model.stop(context: context) }
        } label: {
            Text(stopping ? "正在停止" : same ? "核对停止结果" : "停止")
        }.buttonStyle(PhoneActionStyle(.quiet)).padding(.trailing, 6)
            .accessibilityLabel(stopping ? "正在停止统筹" : same ? "核对停止结果" : "停止统筹")
            .disabled(!online || stopping)
    }

    private var dispatchNotice: String? {
        guard coordinator["canDispatch"].bool, !coordinator["unavailable"].bool else { return nil }
        switch coordinator["dispatchMode"].string {
        case "smart": return "熟悉的任务可直接派发"
        case "defaults": return "按默认设置直接派发"
        default: return nil
        }
    }

    private var visibility: String {
        if coordinator["unavailable"].bool { return "统筹暂不可用，请检查角色或新开一期。" }
        if coordinator["sharePersonalMemory"].bool { return "包含个人记忆 · 仅全部数据设备可见" }
        if coordinator["sharedRole"].string == "changed" { return "角色有更新，核对前仅使用项目记忆" }
        if coordinator["sharedRole"].string == "current" { return "项目记忆和角色指令 · 有文件权限的设备可见" }
        return "项目记忆 · 有文件权限的设备可见"
    }

    @ViewBuilder private var decisions: some View {
        if let session = coordinator["sessionId"].string, online {
            let stamp = key
            let run = coordinator["runId"].string
            let approvals = verified["approvals"].array
            let questions = verified["questions"].array.filter { $0["state"].string == "pending" }
            let context = PhoneDecisionContext(sessionId: session, runId: run) {
                active && !settings && history == nil && review == nil && (tab == .discussion || showingBoth) && stamp == key && online && coordinator["sessionId"].string == session
                    && coordinator["runId"].string == run && verified["approvals"].array == approvals
                    && verified["questions"].array.filter { $0["state"].string == "pending" } == questions
            }
            ForEach(approvals) { approval in
                ApprovalDrawer(approval: approval, total: approvals.count, context: context)
            }
            ForEach(questions) { question in
                QuestionDrawer(question: question, sessionId: session, total: questions.count,
                               asker: coordinator["name"].string ?? "项目统筹", room: context)
            }
        }
    }

    private func taskList(_ cards: [PhoneBoardCard]) -> some View {
        List {
            ForEach(PhoneWorkGroup.allCases, id: \.rawValue) { group in
                let matches = cards.filter { $0.group == group }
                if !matches.isEmpty {
                    Section {
                        ForEach(matches) { card in
                            Button { select(card) } label: {
                                PhoneNavigationLabel {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(PhoneConversation.visible(card.title)).font(PhoneTheme.body).lineLimit(2)
                                        if case let .proposal(row) = card {
                                            Text("审阅提议 · \(row.pendingEntries.count) 条").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                        }
                                        if let reason = card.reason { Text(reason.label).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                                    }.multilineTextAlignment(.leading)
                                }
                            }.buttonStyle(.plain).disabled(!online)
                        }
                    } header: {
                        HStack(spacing: 8) {
                            Image(systemName: group.symbol).font(PhoneIcon.leading).accessibilityHidden(true)
                            Text(group.label).font(PhoneTheme.row.weight(.semibold))
                            Text(matches.count, format: .number).font(PhoneTheme.caption.monospacedDigit())
                        }.foregroundStyle(group == .attention ? PhoneTheme.amber : PhoneTheme.muted)
                    }
                }
            }
            if cards.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("这里还没有任务。你可以在项目里开启会话。").foregroundStyle(PhoneTheme.muted)
                    Button("新建项目会话") { start() }.buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                        .disabled(!online || !model.canRun || project?.available != true)
                }.listRowSeparator(.hidden)
            }
            if model.offersWorkItems {
                Button { select(nil) } label: {
                    PhoneNavigationLabel { Label("全局看板", systemImage: "rectangle.split.3x1").font(PhoneTheme.row) }
                }.buttonStyle(.plain).disabled(!online)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
    }

    private func keepDraft() {
        bookmark.capture()
        let ordinary = draft.isEmpty
        model.holdProjectDraft(ordinary ? direct : draft, route: route,
                               milestone: milestone, direct: ordinary)
    }

    private func select(_ card: PhoneBoardCard?) {
        guard online else { return }
        if case let .proposal(proposal) = card {
            if let stamp = model.boardStamp(in: route) {
                review = ProjectReview(proposal: proposal, stamp: stamp)
            }
            return
        }
        keepDraft()
        dismiss()
        switch card {
        case let .session(session, _): model.selectInboxSession(session.id)
        case let .item(item, _, _, _): model.showWorkItems(true); model.selectWorkItem(item.id)
        case nil: model.showWorkItems(true)
        case .proposal: break
        }
    }

    private func retryBar(_ pending: NativePendingWrite) -> some View {
        VStack(spacing: 8) {
            Text("上一次项目操作的结果还未确认").font(.footnote)
            HStack {
                Button("原号重试") { Task { await send(pending) } }.buttonStyle(PhoneChipStyle(.amber))
                    .disabled(!model.canRun || !online || model.busy || verified == .null)
                Button("放弃重试") { abandoning = true }.buttonStyle(PhoneChipStyle()).disabled(model.busy)
            }
        }.padding(10)
            .confirmationDialog("放弃后不再重试，电脑上已接受的操作仍然有效。", isPresented: $abandoning) {
                Button("放弃重试", role: .destructive) { Task { await model.abandonUnknownWrite(pending) } }
                Button("取消", role: .cancel) {}
            }
    }

    private func apply(_ action: PhoneProject.Action) async {
        guard canWrite, let project else { return }
        do {
            try await send(project.write(action, detail: verified, snapshot: model.snapshot))
        } catch { problem = "项目已变化或内容超出限制。请重新核对。" }
    }

    private func send(_ write: NativePendingWrite) async {
        guard online, PhoneProject.projectId(write) == route.id else { return }
        problem = nil
        let state = await model.writeAgent(write)
        guard project != nil else { return }
        switch state {
        case .done:
            if write.path.hasSuffix("/messages") {
                if let sent = try? NativeJSON.decode(write.body), let prompt = sent["prompt"].string,
                   let period = sent["milestone"].integer, period == verified["milestone"].integer {
                    if draft.trimmingCharacters(in: .whitespacesAndNewlines) == prompt { draft = "" }
                    if let saved = model.pendingProjectDrafts[route.id], saved.window == route.window,
                       saved.milestone == period, !saved.direct, saved.text.trimmingCharacters(in: .whitespacesAndNewlines) == prompt {
                        model.holdProjectDraft("", route: route, milestone: nil)
                    }
                    lastSubmission = write.requestId
                }
            } else { settings = false }
            retry += 1
        case .unknown: settings = false
        case .changed: problem = "项目刚刚更新，请核对后再提交。"; retry += 1; settings = false
        case let .refused(words): problem = words; settings = false
        }
    }
}

private struct ProjectSpoken: View {
    let row: NativeJSON
    var links: [String: String] = [:]
    var online = false
    var open: ((String) -> Void)?
    var body: some View {
        let mine = row["role"].string == "user" && !row["outside"].bool
        VStack(alignment: .leading, spacing: 5) {
            if row["outside"].bool { Label("交回的外部资料", systemImage: "tray.and.arrow.down").font(.caption) }
            let (text, ids) = PhoneProject.references(row, visible: links)
            if text.utf16.count > 64_000 {
                Text("消息较长，仅显示末尾部分").font(.footnote).foregroundStyle(PhoneTheme.muted)
            }
            ConversationText(text: String(text.suffix(64_000))).fixedSize(horizontal: false, vertical: true)
            if let open {
                ForEach(ids.indices, id: \.self) { index in
                    let id = ids[index]
                    let number = row["outside"].bool ? "" : "#\(index + 1)  "
                    Button { open(id) } label: {
                        PhoneNavigationLabel {
                            Text(number + PhoneConversation.visible(links[id] ?? "查看任务")).lineLimit(2).multilineTextAlignment(.leading)
                        }
                    }.buttonStyle(.plain).font(PhoneTheme.row.weight(.medium)).disabled(!online)
                        .accessibilityHint("查看任务")
                }
            }
        }
        .padding(.horizontal, mine ? 14 : 0).padding(.vertical, mine ? 9 : 0)
        .background(mine ? PhoneTheme.bubble : Color.clear, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.bubble))
        .padding(.leading, mine ? 42 : 0)
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }
}

private struct ProjectHistoryReader: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var phase
    let route: PhoneProjectRoute
    let origin: PhoneProject.Page
    @State private var trail = [PhoneProject.Page]()
    @State private var loaded: PhoneProject.Page?
    @State private var result: NativeJSON = .null
    @State private var error: String?
    @State private var retry = 0

    private var page: PhoneProject.Page { trail.last ?? origin }
    private var current: PhoneProject? {
        guard let project = route.current(model), project.summary["revision"].integer == page.revision,
              page.project == project.id, route.scope == "all" || !page.personal else { return nil }
        return project
    }

    private struct Read: Equatable {
        let page: PhoneProject.Page
        let ready: Bool
        let attempt: Int
    }
    private var key: Read { Read(page: page, ready: current != nil && model.transportReady && phase == .active, attempt: retry) }

    var body: some View {
        let request = key
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                if current == nil {
                    Text("项目或权限已更新，请返回后重新打开。").foregroundStyle(PhoneTheme.muted)
                } else if !request.ready {
                    Text("正在恢复连接…").foregroundStyle(PhoneTheme.muted)
                } else if let error {
                    Text(error).foregroundStyle(PhoneTheme.red)
                    Button("重试") { retry += 1 }.buttonStyle(PhoneChipStyle())
                } else if loaded == page {
                    if let older = PhoneProject.Page.older(result), older != page {
                        Button("查看更早的消息") { trail.append(older) }.frame(minHeight: 44)
                    }
                    if result["messages"].array.isEmpty { Text("本期没有消息。").foregroundStyle(PhoneTheme.muted) }
                    ForEach(result["messages"].array) { ProjectSpoken(row: $0) }
                } else {
                    PhoneInlineLoadingRow(title: "正在读取对话")
                }
                if !trail.isEmpty {
                    Button("查看较新的消息") { trail.removeLast() }.frame(minHeight: 44)
                }
            }.padding(16)
        }
        .id(page.id)
        .navigationTitle("第 \(page.milestone) 期 · 只读")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: request) {
            result = .null
            loaded = nil
            error = nil
            guard request.ready, let project = current, let access = model.currentFileAccess, let workspace = model.workspace else { return }
            do {
                let value = try await workspace.projectDetail(project, page: request.page, access: access)
                guard !Task.isCancelled, key == request else { return }
                result = value
                loaded = request.page
            } catch {
                guard !Task.isCancelled, key == request else { return }
                self.error = "暂时无法读取这期对话，请重试或返回查看最新状态。"
            }
        }
    }
}

private struct ProjectRoleReview: View {
    @EnvironmentObject private var model: PhoneModel
    let route: PhoneProjectRoute
    let agent: String
    let shared: String?
    let editable: Bool
    @Binding var publication: PhoneProject.Publication
    @State private var expanded = false
    @State private var preview: PhoneProject.Role?
    @State private var failed = false
    @State private var retry = 0

    private var selected: Bool {
        switch publication {
        case .unchanged: shared == "current"
        case .release: true
        case .withdraw: false
        }
    }
    private var status: String {
        if publication != .unchanged { return selected ? "保存后共享" : "保存后停止" }
        if shared == "changed" { return "内容有更新，请重新核对" }
        return selected ? "本期已共享" : "未共享"
    }
    private var version: UInt64? { PhoneAgents.record(model.snapshot, id: agent)["revision"].integer }
    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            if failed {
                Text("暂时无法核对，请重试或返回更新角色。").font(.footnote).foregroundStyle(PhoneTheme.red)
                Button("重试") { retry += 1 }
            } else if let preview, preview.revision == version, route.current(model) != nil {
                if preview.content.isEmpty {
                    Text("这个角色没有附加指令或技能。").foregroundStyle(PhoneTheme.muted)
                } else {
                    Text(PhoneConversation.visible(preview.content)).font(.callout).fixedSize(horizontal: false, vertical: true)
                    Text("共享后，统筹可在回复和派发任务时引用以上内容。角色更新后需要重新核对。")
                        .font(.footnote).foregroundStyle(PhoneTheme.muted)
                }
                if !preview.content.isEmpty || selected || shared != nil {
                    Toggle("允许本项目使用以上内容", isOn: Binding(get: { selected }, set: { checked in
                        publication = checked ? (shared == "current" ? .unchanged : .release(preview))
                            : (shared == nil ? .unchanged : .withdraw)
                    })).disabled(!editable || (preview.content.isEmpty && !selected))
                }
            } else {
                PhoneInlineLoadingRow(title: "正在核对角色")
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text("角色指令与技能")
                Text(status).font(.caption).foregroundStyle(shared == "changed" ? PhoneTheme.amber : PhoneTheme.muted)
            }
        }
        .task(id: "\(expanded)-\(version ?? 0)-\(retry)") {
            guard expanded, let current = route.current(model), let workspace = model.workspace, let access = model.currentFileAccess else { return }
            failed = false
            preview = nil
            do {
                let role = try await workspace.projectRole(current, agent: agent, access: access)
                guard !Task.isCancelled, route.current(model) != nil, role.revision == version, role.agent == agent else { return }
                preview = role
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .onChange(of: version) { _, _ in publication = .unchanged }
    }
}

private struct ProjectStartCheck: View {
    @EnvironmentObject private var model: PhoneModel
    let route: PhoneProjectRoute
    let hasDraft: Bool
    let apply: (PhoneProject.Action) async -> Void
    @State private var reviewing = false

    var body: some View {
        Button("核对首条消息") { reviewing = true }
            .frame(minHeight: 44)
            #if LATCH_SCREENS
            .task {
                if model.staged && ScreensStage.scene == "project-desk-pending-review" {
                    try? await Task.sleep(for: .milliseconds(650))
                    if !Task.isCancelled { reviewing = true }
                }
            }
            #endif
            .alert("若尚未启动，放弃原消息并开启新一期？", isPresented: $reviewing) {
                Button("取消", role: .cancel) {}
                Button("核对并处理") { Task { await apply(.abandonStart) } }
            } message: {
                let warning = hasDraft ? " 换期后会清除未发送的项目草稿。" : ""
                Text(route.location(model) + "\n\n已接收就恢复原对话，查不清时保持原状。只有确认未启动时才会放弃原消息，保留项目目标和记忆。" + warning)
            }
    }
}

private struct ProjectRoleSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let route: PhoneProjectRoute
    let detail: NativeJSON
    let canWrite: Bool
    let hasDraft: Bool
    let apply: (PhoneProject.Action) async -> Void
    @State private var agent = ""
    @State private var personal = false
    @State private var mode = "always"
    @State private var publication = PhoneProject.Publication.unchanged
    @State private var goal = ""
    @State private var text = ""
    @State private var revision: UInt64?
    @State private var confirmation: PhoneProject.Action?
    @State private var consequence = ""

    private func dispatchRule(_ value: String) -> String {
        switch value {
        case "smart": return "确认过一次后，同项目、同配置的其他任务也可能直接派发。提交、推送和合并仍由你操作。"
        case "defaults": return "使用默认设置时可直接派发。团队分工和放宽编辑权限仍会先问你。提交、推送和合并仍由你操作。"
        default: return "每次派发和追问前，都要等你确认任务卡。"
        }
    }

    private var startPending: Bool { detail["coordinator"]["startPending"].bool }
    private var current: Bool { canWrite && revision != nil && detail["revision"].integer == revision && route.current(model) != nil }
    private var editable: Bool { current && !startPending }
    private var location: String { route.location(model) }
    private func confirm(_ action: PhoneProject.Action, _ words: String) {
        let replacing: Bool
        switch action {
        case .retire, .abandonStart, .unbind: replacing = true
        case .bind: replacing = agent != detail["coordinator"]["agentId"].string ||
            personal != detail["coordinator"]["sharePersonalMemory"].bool || publication != .unchanged
        default: replacing = false
        }
        let warning = hasDraft && replacing ? " 未发送的项目草稿会被清除。" : ""
        consequence = location + "\n" + words + warning
        confirmation = action
    }
    var body: some View {
        NavigationStack {
            Form {
                if !location.isEmpty {
                    Label(location, systemImage: "desktopcomputer")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                        .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                if revision != nil && revision != detail["revision"].integer {
                    Text("项目刚刚更新。关闭后重新打开以查看最新内容。").foregroundStyle(PhoneTheme.amber)
                }
                if startPending {
                    Section("首条消息待确认") {
                        Text("请先在原设备重试。无法重试时，可在有全部数据和运行权限的设备上核对。").foregroundStyle(PhoneTheme.amber)
                        if route.scope == "all" && current {
                            ProjectStartCheck(route: route, hasDraft: hasDraft, apply: apply)
                        }
                    }
                } else if route.scope == "all" {
                    role
                } else if detail["coordinator"]["canDispatch"].bool {
                    Section("派发前确认") {
                        let policy = detail["coordinator"]["dispatchMode"].string ?? "always"
                        Text(dispatchRule(policy)).foregroundStyle(policy == "always" ? PhoneTheme.ink2 : PhoneTheme.amber)
                        Text("请在有全部数据和运行权限的设备上修改。").font(.footnote).foregroundStyle(PhoneTheme.muted)
                    }
                }
                Section("当前目标") {
                    ProjectEditor(text: $goal, hint: "描述项目要交付的结果")
                        .disabled(!editable)
                    Button("保存目标") { Task { await apply(.goal(goal)) } }
                        .disabled(!editable || goal == (detail["goal"].string ?? "") || goal.utf16.count > 240)
                }
                Section("项目记忆") {
                    ForEach(detail["memories"].array) { note in
                        HStack {
                            ConversationText(text: note["text"].string ?? "").fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            Button { confirm(.remove(note.id), "删除后，新消息不再使用这条记忆。已有对话保留原文。") } label: {
                                Image(systemName: "trash").frame(width: 44, height: 44)
                            }.accessibilityLabel("移除这条记忆").buttonStyle(.plain).disabled(!editable)
                        }
                    }
                    if editable {
                        ProjectEditor(text: $text, hint: "添加一条项目约定")
                        Button("加入记忆") { Task { await apply(.remember(text)) } }
                            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || text.utf16.count > 4096)
                    }
                }
                let previous = PhoneProject.Page.history(detail, full: route.scope == "all")
                if !previous.isEmpty {
                    Section("往期对话 · 只读") {
                        ForEach(previous) { page in
                            NavigationLink {
                                ProjectHistoryReader(route: route, origin: page)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("第 \(page.milestone) 期")
                                    Text(String(page.retiredAt?.prefix(10) ?? "") + (page.personal ? " · 个人记忆" : " · 项目记忆"))
                                        .font(.caption).foregroundStyle(PhoneTheme.muted)
                                }.frame(minHeight: 44)
                            }
                        }
                    }
                }
                if detail["coordinator"] != .null && editable {
                    Section {
                        Button("新开一期") { confirm(.retire, "原对话保留为历史，已派任务继续执行，迟到的结果不会转入新对话。") }
                        if route.scope == "all" {
                            Button("解除统筹", role: .destructive) { confirm(.unbind, "保留已有任务和历史对话，项目恢复为直接开启会话。") }
                        }
                    }
                }
            }
            .navigationTitle("项目统筹与记忆").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
            .onAppear {
                guard revision == nil else { return }
                agent = detail["coordinator"]["agentId"].string ?? ""
                personal = detail["coordinator"]["sharePersonalMemory"].bool
                mode = detail["coordinator"]["dispatchMode"].string ?? "always"
                goal = detail["goal"].string ?? ""
                revision = detail["revision"].integer
            }
            .confirmationDialog(consequence, isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
                                titleVisibility: .visible, presenting: confirmation) { action in
                Button("确认") { Task { if editable { await apply(action) } } }.disabled(!editable)
                Button("取消", role: .cancel) {}
            }
        }
    }

    private var role: some View {
        Section {
            let choices = PhoneAgents.entries(model.snapshot).filter { $0.destination == .local && $0.available }
            let currentLead = detail["coordinator"]
            let currentId = currentLead["agentId"].string ?? ""
            let available = route.current(model)?.available == true
            let canEditDispatch = available && choices.contains { $0.id == currentId }
                && PhoneAgents.record(model.snapshot, id: currentId)["canDispatchCode"].bool
            if !canEditDispatch && ["smart", "defaults"].contains(currentLead["dispatchMode"].string ?? "") {
                Text("当前统筹恢复可用后，仍可能直接派发任务。").font(.footnote).foregroundStyle(PhoneTheme.amber)
                Button("恢复每次确认") {
                    confirm(.requireConfirmation, "当前统筹每次派发和追问前，都要等你确认任务卡。其他设置保持不变。")
                }.disabled(!editable)
            }
            if choices.isEmpty {
                Text(currentId.isEmpty ? "请先在 Agent 与聊天室中创建可用的本机 Agent。" : "统筹暂不可用。请在电脑上检查该 Agent 的运行配置和模型设置。")
            }
            ForEach(choices) { entry in
                Button {
                    guard agent != entry.id else { return }
                    agent = entry.id
                    let same = agent == detail["coordinator"]["agentId"].string
                    personal = same && detail["coordinator"]["sharePersonalMemory"].bool
                    mode = same ? (detail["coordinator"]["dispatchMode"].string ?? "always") : "always"
                    publication = .unchanged
                } label: {
                    HStack(spacing: 12) {
                        AgentFace(avatar: entry.avatar, size: 32, still: true)
                        Text(PhoneConversation.visible(entry.name))
                        Spacer()
                        if agent == entry.id { Image(systemName: "checkmark") }
                    }.frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(agent == entry.id ? .isSelected : [])
            }
            if available && choices.contains(where: { $0.id == agent }) {
                Toggle("读取个人跨项目记忆", isOn: $personal).tint(PhoneTheme.accent)
                    .disabled(!editable)
                    .onChange(of: personal) { _, _ in publication = .unchanged }
                Text(personal ? "本期对话和新增记忆仅全部数据设备可见。" : "项目协作设备可见。不会带入私聊或个人记忆。")
                    .font(.footnote).foregroundStyle(PhoneTheme.muted)
                if !personal && !agent.isEmpty {
                    ProjectRoleReview(route: route, agent: agent,
                                      shared: agent == detail["coordinator"]["agentId"].string ? detail["coordinator"]["sharedRole"].string : nil,
                                      editable: editable, publication: $publication).id(agent)
                }
                if PhoneAgents.record(model.snapshot, id: agent)["canDispatchCode"].bool {
                    Picker("派发前确认", selection: $mode) {
                        Text("每次确认").tag("always")
                        Text("按需确认").tag("smart")
                        Text("按默认设置派发").tag("defaults")
                    }.disabled(!editable)
                    Text(dispatchRule(mode)).font(.footnote).foregroundStyle(mode == "always" ? PhoneTheme.muted : PhoneTheme.amber)
                }
                Button("保存统筹设置") {
                    let visibility = personal ? "读取个人记忆，本期内容限全部数据设备查看。" : "使用独立的项目记忆，有文件权限的设备可见。"
                    let permission = publication == .unchanged ? "" : publication == .withdraw ? " 停止共享角色指令和技能。" : " 将已核对的角色指令和技能用于项目。"
                    confirm(.bind(agent, personal: personal, mode: mode, publication: publication),
                            visibility + permission + " 更换角色、共享版本或记忆范围会新开一期。" + (mode == "always" ? "" : " 部分任务可直接执行。"))
                }.disabled(!editable
                    || (agent == detail["coordinator"]["agentId"].string && personal == detail["coordinator"]["sharePersonalMemory"].bool
                        && mode == detail["coordinator"]["dispatchMode"].string && publication == .unchanged))
            } else if !currentId.isEmpty {
                Text(currentLead["sharePersonalMemory"].bool ? "本期对话和新增记忆仅全部数据设备可见。" : "项目协作设备可见。不会带入私聊或个人记忆。")
                    .font(.footnote).foregroundStyle(PhoneTheme.muted)
            }
        } header: { Text("指定统筹 Agent") }
    }
}


/** Workspace files use the project's explicit Harness, never the parked session's working directory. */
private struct ProjectFilesView: View {
    @EnvironmentObject private var model: PhoneModel
    let route: PhoneProjectRoute
    @State private var stack = [PhoneFileFolder()]
    @State private var page: PhoneFileDirectory?
    @State private var selected: String?
    @State private var preview: String?
    @State private var error: String?
    @State private var attempt = 0

    private struct Read: Equatable {
        let folder: PhoneFileFolder
        let harness: String
        let file: Data?
        let attempt: Int
        let connection: NativeTransportEpoch?
        let available: Bool
    }
    private var key: Read {
        let harness = route.current(model)?.summary["coordinator"]["harnessId"].string
            ?? model.snapshot["catalog"]["defaults"]["harnessId"].string ?? ""
        return Read(folder: stack.last ?? PhoneFileFolder(), harness: harness, file: selected.map { Data($0.utf8) }, attempt: attempt,
                    connection: model.currentFileAccess?.transport, available: route.current(model)?.available == true)
    }
    private func read(_ request: Read) async {
        page = nil; error = nil; preview = nil
        guard request.available, let access = model.currentFileAccess, let workspace = model.workspace else {
            error = "当前项目不可用，重新连接后再试。"
            return
        }
        let folder = request.folder
        do {
            if let selected {
                let result = try await workspace.projectFile(route.id, harness: request.harness, folder: folder, name: selected, access: access)
                guard !Task.isCancelled, request == key else { return }
                guard let entry = result["files"].array.first, entry["status"].string == "ok", let size = entry["file"]["size"].integer,
                      size <= 1_048_576, let handle = entry["file"]["handle"].string,
                      let etag = entry["file"]["etag"].string else {
                    error = "此文件无法预览。项目面板可查看不超过 1 MiB 的文本文件。"
                    return
                }
                let bytes = size == 0 ? Data() : try await workspace.fileBytes(handle: handle, etag: etag, offset: 0, count: Int(size), access: access)
                guard !Task.isCancelled, request == key, access.lease.valid else { return }
                if bytes.contains(0) || String(data: bytes, encoding: .utf8) == nil { error = "此文件不是可预览的 UTF-8 文本。" }
                else { preview = String(decoding: bytes, as: UTF8.self) }
            } else {
                let list = try await workspace.fileDirectory(project: route.id, harness: request.harness, folder: folder, access: access)
                guard !Task.isCancelled, request == key, access.lease.valid else { return }
                if folder.root == nil, list.roots.count == 1, let root = list.roots.first {
                    stack = [PhoneFileFolder(root: root.id)]
                } else { page = list }
            }
        } catch {
            if !Task.isCancelled, request == key { self.error = "无法读取，请核对文件位置和权限后重试。" }
        }
    }
    var body: some View {
        let request = key
        VStack(spacing: 0) {
            HStack {
                if stack.count > 1 || selected != nil {
                    Button { if selected != nil { selected = nil } else { stack.removeLast() } }
                        label: { Image(systemName: "chevron.backward").font(PhoneIcon.action).frame(width: 44, height: 44) }.accessibilityLabel("上一级")
                }
                Text(PhoneConversation.visible(selected ?? (request.folder.dir.isEmpty ? "项目文件" : request.folder.dir)))
                    .font(.subheadline.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Spacer()
                Button { attempt += 1 } label: { Image(systemName: "arrow.clockwise").font(PhoneIcon.action).frame(width: 44, height: 44) }.accessibilityLabel("重新读取")
            }.padding(.horizontal, 12)
            if let error { Text(error).foregroundStyle(PhoneTheme.muted).padding() }
            else if let preview {
                ScrollView { ConversationText(text: preview.isEmpty ? "空文件" : preview, monospaced: true, size: 14, cachesSize: false)
                    .fixedSize(horizontal: false, vertical: true).padding(16) }
            } else if let page {
                List {
                    if request.folder.root == nil {
                        ForEach(page.roots) { root in
                            Button { stack.append(PhoneFileFolder(root: root.id)) } label: {
                                Label(PhoneConversation.visible(root.name), systemImage: "folder")
                            }
                        }
                    } else {
                        ForEach(page.entries) { entry in
                            Button {
                                if entry.kind == .directory { stack.append(PhoneFileFolder(root: request.folder.root, dir: request.folder.appending(entry.name))) }
                                else if entry.kind == .file { selected = entry.name }
                            } label: {
                                Label(PhoneConversation.visible(entry.name), systemImage: entry.kind == .directory ? "folder" : "doc")
                            }.disabled(entry.kind != .directory && entry.kind != .file)
                        }
                        if page.entries.isEmpty { Text("空文件夹").foregroundStyle(PhoneTheme.muted) }
                        if page.truncated { Text("内容较多，仅显示部分文件。").foregroundStyle(PhoneTheme.muted) }
                    }
                }.listStyle(.plain)
            } else { PhoneInlineLoadingRow(title: "正在读取文件") }
        }.task(id: request) { await read(request) }
    }
}
