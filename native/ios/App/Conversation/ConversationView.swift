import LatchNativeCore
import SwiftUI
import UIKit

struct ConversationView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.larkReplyTurns) private var larkReplyTurns
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let id: String
    /** Set where the navigation has no back of its own. */
    var back: (() -> Void)? = nil
    var backLabel = "返回"
    /** A topic of 我的 Agent: the Agent's frame takes the header, and its memory proposals follow their turns. */
    var frame: AgentFrame? = nil
    var work: PhoneWorkDecisionContext? = nil
    var openChanges: (() -> Bool)? = nil
    @State private var finding: ConversationFindMode?
    @State private var subagent: SubagentDestination?
    @State private var focusAfterChild: String?
    @State private var composerFocusRequest = 0
    @StateObject private var dictation = LocalDictation()
    @State private var preview: PreviewItem?
    @State private var previewTask: Task<Void, Never>?
    @State private var previewRequest: UUID?
    /** What the 文件 sheet lists, counted when it is asked for: the counts take a diff of every edit in the session. */
    @State private var filePanel: SessionFilesPresentation?
    @State private var panelPreview: PreviewItem?
    @State private var readingPanel: SessionFilesContext?
    /** 按文字重建 from the stop row of a session its Harness lost. */
    @State private var rebuilding = false
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(PhoneFaceID.key) private var faceID = false
    private var summary: NativeJSON { model.currentSummary }
    /** The account the session runs as names it; capabilities stay the owner's. */
    private var engine: String {
        if let harnessId = model.runningEngine(summary) { return model.engineName(harnessId) }
        if !hasContent, let preview = model.startingSessionPreview, preview.sessionId == nil || preview.sessionId == id,
           let name = preview.engineName { return name }
        return model.engineName(nil)
    }
    private var hasContent: Bool {
        model.sessionId == id && model.detail["summary"]["id"].string == id
            && (work.map { model.workStamp($0.itemId) == $0.stamp && model.workDestinationAllowed(.source($0.source), itemId: $0.itemId) } ?? true)
    }
    private var inputReason: String? {
        if let reason = model.agentDestination(PhoneAgentChat.owner(summary)).localBlocker { return reason }
        if let reason = PhoneConversation.inputGate(summary: summary, permission: model.detail["permission"], canRun: model.canRun, connected: model.connected) { return reason }
        if PhoneAgentChat.owner(summary) != nil, !PhoneAgentChat.isCurrent(model.snapshot, task: summary) {
            if !larkReplyTurns.isEmpty { return "在飞书的原对话中继续聊天" }
            return "聊天记录 · 请在这个 Agent 的当前聊天发送"
        }
        if frame != nil, hasContent, PhoneHelperSpeech.permission(model.detail, harness: model.engineInfo(summary["harnessId"].string))?.blocked == true { return "权限没确认，暂不能发送" }
        return nil
    }
    /** A rejection's note is input to this session's model: offered only where this phone may type into it now. */
    private func noteHarness(rebuilt: NativeJSON?) -> NativeJSON? {
        guard inputReason == nil, rebuilt == nil else { return nil }
        return model.engineInfo(summary["harnessId"].string)
    }
    /** A scan of the whole list: `body` reads it once and hands it down. */
    private var rebuiltInto: NativeJSON? { PhoneHistory.rebuiltFrom(model.snapshot["tasks"].array, taskId: id) }
    private var canFollowUp: Bool {
        work == nil && hasContent && model.hasContentWindow && model.canRun && inputReason == nil
            && !model.lostSessions.contains(id) && rebuiltInto == nil
            && model.detail["questions"].array.isEmpty && model.detail["approvals"].array.isEmpty
    }

    var body: some View {
        let rebuilt = rebuiltInto
        let motion = dockMotion(rebuilt: rebuilt)
        Group {
            if hasContent {
                if let work { workTranscript(work) }
                else { transcript(motion) }
            }
            else if let preview = model.startingSessionPreview,
                    preview.sessionId == nil || preview.sessionId == id,
                    model.verifiedUntil != nil, model.detailFailed != id, !model.offline {
                startingPreviewTranscript(preview)
            }
            else if !model.offline && (model.waitingForTappedSession || model.isLoadingSession(id)
                || (model.verifiedUntil != nil && model.detailFailed != id && model.connected)) {
                let reconnecting = model.restoringTransport || !model.connected
                PhoneLoadingSkeleton(
                    style: .conversation,
                    label: model.restoringTransport ? "连接中断，正在重连…"
                        : model.resumingHold ? "正在重新连接…"
                        : !model.connected ? "正在连接…"
                        : model.waitingForTappedSession ? "正在同步会话列表…"
                        : "正在读取会话…",
                    immediate: model.resumingHold || model.retryInitiated || model.restoringTransport || model.isLoadingSession(id),
                    slowHint: reconnecting ? "正在等待电脑恢复响应" : "网络较慢，仍在等待响应",
                    slowAction: reconnecting
                        ? ("立即重试", { model.retryConnection() })
                        : ("重新读取", { Task { await model.openSession(id) } })
                )
            }
            else if model.verifiedUntil == nil && model.connected { locked }
            else if model.verifiedUntil != nil && model.detailFailed == id { unreadable }
            else { macAway(rebuilt: rebuilt) }
        }
        // A dock row takes its height from the transcript, which the dock's own animation does not reach: this eases that edge.
        // Another session, an opening or closing body, an approval card and the pages without a body all switch at once.
        .transaction(value: id) { $0.animation = nil }
        .transaction(value: [hasContent, motion.approval]) { $0.animation = nil }
        .animation(work != nil || !hasContent || motion.approval ? nil : PhoneMotion.moving(.sheet, reduce: reduceMotion), value: motion)
        .returnUpdatingMark(work == nil && model.returnUpdating && model.hostNotice == nil)
        // Without content there is no field to type in, so the dock stays on the bottom edge even if a keyboard lingers.
        .conversationDock(followsKeyboard: hasContent) {
            if let work { workDock(work) } else { dock(rebuiltInto: rebuilt, motion: motion) }
        }
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(back != nil)
        .toolbar { header }
        // Inside 我的 Agent or a work item the way back is the caller's; without one there is nothing for ⌘[ to do.
        .background {
            PhoneKeyCommand(title: backLabel, key: "[", enabled: back != nil || (frame == nil && work == nil)) {
                if let back { back() } else { model.closeSession() }
            }
            // The magnifier carries ⌘F itself; a menu's item answers a key only while the menu is open.
            PhoneKeyCommand(title: "在会话中查找", key: "f", enabled: findInTopicMenu && frame?.viewMode != .home, run: find)
        }
        // VoiceOver hears the open session move on its own: waiting for the person, finished, failed.
        .onChange(of: PhoneSessions.rowStatus(summary, frozen: !model.connected, listedApproval: model.snapshot["approvals"].array.contains { $0["sessionId"].string == id })) { previous, next in
            if let words = PhoneStatusSpeech.words(from: previous, to: next) { UIAccessibility.post(notification: .announcement, argument: words) }
        }
        // Beside the list on an iPad the tabs stay; a pushed conversation on a phone needs the room.
        // Inside 我的 Agent (frame != nil), AgentChat owns tab bar visibility.
        .modifier(ConversationTabBar(owned: frame == nil, hidden: width == .compact))
        .environment(\.subagentPageSelection, $subagent)
        .sheet(item: $subagent, onDismiss: {
            if focusAfterChild == id && canFollowUp { composerFocusRequest += 1 }
            focusAfterChild = nil
        }) { target in
            if hasContent && model.hasContentWindow {
                let ask: (() -> Void)? = canFollowUp ? { focusAfterChild = id; subagent = nil } : nil
                NavigationStack {
                    SubagentConversationPage(target: target, followUp: ask)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { subagent = nil } } }
                        .navigationDestination(for: SubagentDestination.self) { SubagentConversationPage(target: $0, followUp: ask) }
                }
                .presentationDetents([.large])
                .presentationBackground(PhoneTheme.canvas)
            }
        }
        .sheet(item: $preview, onDismiss: { PreviewFiles.clear() }) { NativePreviewView(item: $0) }
        .sheet(item: $filePanel, onDismiss: {
            if filePanel == nil, readingPanel != nil { cancelFile() }
            if let item = panelPreview { PreviewFiles.discard(item); panelPreview = nil }
        }) { panel in
            let context = panel.context
            if hasContent, model.filesContext(id) == context {
                SessionFilesSheet(context: context, files: panel.files) { path, root in
                    openFile(path, root, session: context.session, panel: context)
                }
                .sheet(item: $panelPreview) { item in
                    NativePreviewView(item: item).onDisappear { PreviewFiles.discard(item) }
                }
            }
        }
        .sheet(item: $model.forkDraft) { draft in NewSessionSheet(fork: draft).presentationCornerRadius(28) }
        .sheet(item: $model.handoffDraft) { draft in HandoffSheet(draft: draft).presentationCornerRadius(28) }
        .sheet(isPresented: $rebuilding, onDismiss: { model.openPendingImport() }) { RebuildLostSheet(summary: hasContent ? model.detail["summary"] : summary).presentationCornerRadius(28) }
        // The handoffs this session is part of, read again when the snapshot says they changed.
        .task(id: [id, PhoneHandoffs.involved(model.snapshot, sessionId: id), model.verifiedUntil == nil ? "closed" : "open"]) { await model.loadHandoffs(id) }
        .sheet(item: $model.fullText) { FullTextSheet(request: $0).presentationBackground(PhoneTheme.canvas) }
        .onChange(of: model.verifiedUntil) { _, value in
            // The field goes with the content; its keyboard must not outlive it and hold the dock halfway up the screen.
            if value == nil { subagent = nil; preview = nil; panelPreview = nil; filePanel = nil; model.fullText = nil; PhoneKeyboard.dismiss() }
        }
        .onChange(of: model.contentGeneration) { _, _ in subagent = nil; preview = nil; finding = nil; model.fullText = nil; cancelFile() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in subagent = nil; preview = nil; finding = nil; model.fullText = nil }
        .onChange(of: canFind) { _, available in if !available { finding = nil } }
        .onChange(of: model.filesContext(id)) { _, current in
            if let filePanel, filePanel.context != current { self.filePanel = nil; panelPreview = nil; cancelFile() }
        }
        .onDisappear { cancelFile(); preview = nil; PreviewFiles.clear() }
        #if LATCH_SCREENS
        .onAppear {
            if model.staged, ScreensStage.scene == "subagent-conversation" || ScreensStage.scene == "subagent-running" {
                Task { @MainActor in subagent = SubagentDestination(session: id, path: ["m2"]) }
            }
            if model.staged, ScreensStage.scene == "subagent-missing" {
                Task { @MainActor in subagent = SubagentDestination(session: id, path: ["missing_child"]) }
            }
            if model.staged, ScreensStage.conversationFindQuery != nil, canFind { finding = .search }
            if model.staged, ScreensStage.scene == "conversation-clipped-full" { model.fullText = PhoneFullText(session: id, message: model.detail["messages"].array.last ?? .null) }
        }
        #endif
    }
    private var canFind: Bool { hasContent && model.hasContentWindow && work == nil }
    private var canOpenFiles: Bool { hasContent && (model.detailDerived().hasFiles || model.filesContext(id).browse) }
    private var warmKey: String {
        let turns = model.transcriptTurns.turns
        let active = ["running", "waiting-approval"].contains((summary["status"].string ?? model.detail["summary"]["status"].string) ?? "")
        let turnStamp = active ? "\(turns.count):\(turns.first?.id ?? "")" : "\(model.transcriptTurns.settledGeneration)"
        return "\(id)|\(hasContent)|\(turnStamp)|\(model.hasContentWindow)|\(colorScheme == .dark)"
    }
    private var topic: NativeJSON {
        PhoneSessions.resolvedTopicSummary(currentSummary: summary, detailSummary: model.detail["summary"], hasContent: hasContent)
    }
    private var showsTopicActions: Bool { frame != nil && !PhoneSessionMenu.sections(topic, canRun: model.canRun).isEmpty }
    /** On a phone an Agent's bar keeps its room for the name: what would arrive with the content goes into the menu. */
    private var foldsIntoTopicMenu: Bool { width == .compact && showsTopicActions }
    private var findInTopicMenu: Bool { foldsIntoTopicMenu && canFind }
    private var filesInTopicMenu: Bool { foldsIntoTopicMenu && canOpenFiles }
    private var topicMenuName: LocalizedStringKey {
        switch (findInTopicMenu, filesInTopicMenu) {
        case (true, true): "查找、文件与会话操作"
        case (true, false): "查找与会话操作"
        case (false, true): "文件与会话操作"
        case (false, false): "会话操作"
        }
    }

    @ToolbarContentBuilder private var header: some ToolbarContent {
        if let back { ToolbarItem(placement: .topBarLeading) { Button(backLabel, systemImage: "chevron.backward", action: back).labelStyle(.iconOnly) } }
        let placement: ToolbarItemPlacement = width == .compact ? .principal : .topBarLeading
        if let frame {
            AgentFrameItems(frame: frame, topic: topic, compact: width == .compact)
        } else if #available(iOS 26, *) {
            ToolbarItem(placement: placement) { titleMenu }.sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: placement) { titleMenu }
        }

        let chatToolbarVisible = frame?.viewMode != .home
        ToolbarItemGroup(placement: .topBarTrailing) {
            if chatToolbarVisible && canFind && !findInTopicMenu {
                Button(action: find) { ConversationHeaderIcon("在会话中查找", systemImage: "magnifyingglass") }
                .keyboardShortcut("f", modifiers: .command)
            }
            if chatToolbarVisible && canOpenFiles && !filesInTopicMenu {
                Button(action: openSessionFiles) { ConversationHeaderIcon("文件", systemImage: "folder") }
            }
            if chatToolbarVisible && showsTopicActions {
                Menu {
                    if findInTopicMenu || filesInTopicMenu {
                        Section {
                            if findInTopicMenu { Button("在会话中查找", systemImage: "magnifyingglass", action: find) }
                            if filesInTopicMenu { Button("文件", systemImage: "folder", action: openSessionFiles) }
                        }
                    }
                    SessionMenuButtons(task: topic, open: true)
                } label: { ConversationHeaderIcon(topicMenuName, systemImage: "ellipsis") }
            }
        }
    }

    private func find() {
        PhoneKeyboard.dismiss()
        finding = .search
    }
    private func openSessionFiles() {
        filePanel = SessionFilesPresentation(context: model.filesContext(id), files: sessionFiles)
    }
    /** The title opens the session menu, as the web's title row does; a phone that may not run sessions has none. */
    @ViewBuilder private var titleMenu: some View {
        let task = summary
        let canBridge = work == nil
            && frame == nil
            && !task["archived"].bool
            && task["personal"] == .null
            && task["agent"] == .null
            && !task["agentPrivate"].bool
            && !task["generalChat"].bool
            && task["reviewOf"] == .null
            && task["roomOf"] == .null
            && model.canRun
            && model.connected
            && model.hasContentWindow
            && model.agentAccess == .ready
        // `canBridge` asks for all that `sections` does, so wherever it holds the menu already has actions.
        if work == nil && !PhoneSessionMenu.sections(task, canRun: model.canRun).isEmpty {
            Menu {
                SessionMenuButtons(task: task, open: true)
                if canBridge { AgentBridgeSection(id: id, task: task) }
            } label: { title }.accessibilityHint("会话操作")
        } else {
            // Without the menu, iPad proposes a single icon's width. Keep the title's own capped size.
            title.fixedSize(horizontal: width == .regular, vertical: false)
        }
    }
    private var title: some View {
        let line: (parts: [String], neverAsks: Bool, amber: String?) =
            hasContent ? PhoneConversation.subtitle(model.detail, engine: engine) : ([engine], false, nil)
        let delegated = PhoneAgents.ownerName(model.snapshot, task: hasContent ? model.detail["summary"] : summary, windowOpen: model.verifiedUntil != nil)
        let current = hasContent ? model.detail["summary"] : summary
        let originApp = PhoneApps.originLabel(current, snapshot: model.snapshot)
        let imported = PhoneHistory.mark(current, sourceLabel: current["imported"]["from"].string.flatMap { from in
            model.engineInfo(from) != .null ? model.engineName(from) : nil
        })
        return HeaderTitle(title: (hasContent ? model.detail["summary"]["title"].string : nil) ?? model.summary(of: id)["title"].string ?? "会话",
            subtitle: (([delegated, originApp, imported?.label].compactMap { $0 }) + line.parts, line.neverAsks, line.amber), detail: imported?.detail)
    }
    /** After a declined Face ID or a closed window: the session's name stays, and one plain way back in. There is no unlock screen before the first try. */
    private var locked: some View {
        PhoneStateView(title: "内容已锁定", symbol: faceID ? "faceid" : "lock",
            action: (PhoneUnlock.reopenWords(faceID: faceID), { Task { await model.openSession(id) } }), prominent: true)
    }
    private var stoppedAfterLoss: Bool {
        model.lostSessions.contains(id) && !["running", "waiting-approval"].contains(summary["status"].string ?? "")
    }
    private func macAway(rebuilt: NativeJSON?) -> some View {
        let dockOffersRetry = work == nil && rebuilt == nil && !stoppedAfterLoss && inputReason == PhoneConversation.offlineGate
        return PhoneStateView(
            title: "\(model.currentComputerName) 不在线",
            detail: "连上后可以查看内容",
            symbol: "wifi.slash",
            action: model.selectedHost != nil && !dockOffersRetry ? ("重试连接", { model.retryConnection() }) : nil
        )
    }
    private var unreadable: some View {
        PhoneStateView(title: "没能读取这个会话", detail: "网络响应较慢或连接短暂中断，可再次尝试读取。", symbol: "exclamationmark.triangle", action: ("重试", { Task { await model.openSession(id) } }), tone: .failure)
    }
    private func transcript(_ motion: DockMotion) -> some View {
        #if LATCH_SCREENS
        RenderProbe.note("transcript")
        let probeStart = RenderProbe.now
        defer { RenderProbe.spent("transcript", since: probeStart) }
        #endif
        let turns = model.transcriptTurns.turns
        let historySources = frame != nil && model.hasContentWindow ? model.cachedHistorySources(session: id) : [:]
        let projectSources = frame != nil && model.connected && model.hasContentWindow && !model.detailCached
            && PhoneAgentChat.isCurrent(model.snapshot, task: model.detail["summary"])
            ? model.projectSources() : [:]
        let switches = model.transcriptTurns.switches
        let status = summary["status"].string ?? model.detail["summary"]["status"].string
        let running = status == "running" || status == "waiting-approval"
        let submission = PhoneSubmittingPrompt(requestId: model.submittingRequestId, pending: model.pending, session: id, detail: model.detail)
            ?? (model.hasContentWindow && model.detail["summary"]["id"].string == id
                ? model.heldDrafts.preparingPrompt(for: id, requestId: model.submittingRequestId) : nil)
        let upload = model.uploadingPrompt(for: id)
        let sendingTurn = submission?.showsDraft == true || (upload != nil && !running)
        let liveTurn = PhoneConversation.liveTurn(last: turns.last, running: running, summary: summary, submitting: submission)
        let endSummary = model.detail["summary"]
        let runEnd = !running && !sendingTurn ? PhoneConversation.runEnd(endSummary, engine: engine) : nil
        let offersComputerCheck = model.canRun && model.hasContentWindow && !model.detailCached
            && PhoneSessions.canCheckOnComputer(endSummary) && PhoneSessions.canCheckOnComputer(summary)
            && endSummary["board"]["settle"] == summary["board"]["settle"]
        let canSend = model.transportReady && inputReason == nil
        let canFork = model.transportReady && model.canFork && summary["personal"] == .null
        let canCite = model.canRun && !model.currentSummary["archived"].bool && model.currentSummary["personal"] == .null && !model.detailCached
        let reseedBlocked = model.busy || !model.pending.isEmpty || !model.connected
        let retryBlocked = model.busy || !model.pending.isEmpty
        let canHandOffBase = model.canRun && model.connected && model.snapshot["catalog"]["features"]["handoffs"].bool && model.currentSummary["personal"] == .null
        let canCopyTranscript = PhoneConversation.messageWindow(model.detail) == nil
        let harnesses = model.snapshot["catalog"]["harnesses"].array
        let nextPage = PhoneEarlierMessages.next(detail: model.detail, held: model.earlier)
        let mark = model.engineMark(model.runningEngine(summary))
        let engineName = engine
        let fileScope = PhoneFileScope(model.detail["summary"])
        return ConversationReader(session: id, contentEpoch: model.privateSnapshot.epoch,
            offersTurnIndex: canFind && turns.lazy.compactMap(\.user).dropFirst().first != nil, finding: $finding,
            startAtLatest: frame != nil,
            submittedPrompt: upload?.requestId ?? (submission?.newTurn == true ? submission?.requestId : nil), prepends: model.earlierPrepends,
            turnIds: { if #available(iOS 18, *) { [] } else { turns.map(\.id) } }(),
            tailTurnId: turns.last?.id,
            turnIndexOf: { [weak model] targetId in model?.transcriptTurns.turns.firstIndex(where: { $0.id == targetId }) },
            messageCount: model.transcriptTurns.messageCount,
            prefetchEarlier: { model.prefetchEarlier() },
            nearStart: { model.loadEarlierIfIdle(for: id) }) {
            LazyVStack(alignment: .leading, spacing: 20) {
                if let next = nextPage {
                    EarlierMessagesRow(count: next.before, session: id)
                } else if let frame, hasContent, PhoneAgentChat.isCurrent(model.snapshot, task: summary) {
                    let segments = PhoneAgentChat.history(model.snapshot, owner: frame.owner)
                    if !segments.isEmpty {
                        AgentChatHistory(owner: frame.owner, segments: segments, open: frame.openTopic)
                    }
                }
                if !model.workItemsShown, model.tab == .code, let itemId = summary["itemId"].string, let item = model.workItem(itemId) {
                    Button {
                        model.showWorkItems(true)
                        model.selectWorkItem(item.id)
                    } label: {
                        Label(PhoneConversation.visible(item.title), systemImage: "checklist").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }.buttonStyle(.plain).accessibilityHint("打开关联待办")
                }
                if let origin = PhoneForkDraft.origin(model.detail["summary"]) {
                    Button { Task { await model.openSession(origin.taskId) } } label: {
                        Label(origin.words, systemImage: "arrow.triangle.branch").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }.buttonStyle(.plain).disabled(!model.snapshot["tasks"].array.contains { $0["id"].string == origin.taskId }).accessibilityHint("返回来源会话")
                }
                if let crumb = PhoneHandoffs.crumb(model.snapshot, sessionId: id) {
                    Button { Task { await model.openSession(crumb.sourceId) } } label: {
                        Label(crumb.words, systemImage: "arrow.turn.down.right").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    }.buttonStyle(.plain).disabled(!crumb.listed).accessibilityHint("返回来源会话")
                }
                let batches = visibleBatches
                let receipts = PhoneHandoffs.results(model.openHandoffs, sessionId: id)
                let grouped = Dictionary(receipts.filter { batches.handoffs.contains($0.id) }.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
                let returned = receipts.isEmpty ? [:] : PhoneHandoffs.place(receipts.filter { !batches.handoffs.contains($0.id) }, turns: turns)
                ForEach(returned[""] ?? []) { ReturnedResultCard(result: $0, sessionId: id) }
                let proposals = placedProposals(turns)
                let results = placedResults(turns)
                if let lead = results[""] { resultStack(lead) }
                ForEach(proposals[""] ?? []) { proposalRow($0) }
                let teams = model.hasContentWindow && model.privateSnapshot.confirmed ? model.snapshot["teams"].array : []
                let graphs = hasContent ? model.cachedTeamGraphs(session: id) : [:]
                let sessionPlan = hasContent && !model.detail["plan"].array.isEmpty && PhoneConversation.needsSessionPlan(turns) ? model.detailDerived().plan : []
                ForEach(graphs[""] ?? []) { teamGraph($0) }
                if turns.isEmpty && !sessionPlan.isEmpty {
                    PlanCardView(plan: sessionPlan, active: running).equatable()
                }
                if turns.isEmpty && sessionPlan.isEmpty && !sendingTurn
                    && (model.isLoadingSession(id) || model.revalidatingDetail || model.waitingForTappedSession) {
                    PhoneLoadingSkeleton(style: .conversation, label: "正在同步会话内容…", immediate: true)
                        .frame(minHeight: 320)
                }
                // Measure the status and any trailing cards with the last turn. A separate lazy child can
                // inherit an entire turn’s estimated height and strand the viewport below the final row.
                let footer = Group {
                    if let side, side.session == id {
                        let rows = side.rows.filter { $0["anchor"]["kind"].string == "session" && $0["anchor"]["messageId"].string == nil }
                        if !rows.isEmpty { CodeSideQuestionTurns(rows: rows, session: id) }
                    }
                    if let frame, PhoneAgentChat.isCurrent(model.snapshot, task: summary) {
                        // The source can precede the loaded transcript window. Keep it reachable, never guess a turn by time.
                        if !batches.rows.isEmpty {
                            let loaded = Set(turns.map(\.id))
                            ForEach(batches.rows.filter { !loaded.contains($0.message) }) {
                                AgentBatchCard(frame: frame, batch: $0, returns: grouped)
                            }
                        }
                        if batches.failed {
                            HStack {
                                Text("暂时无法读取分工").font(.caption).foregroundStyle(PhoneTheme.muted)
                                Button("重试") { frame.mentions.batchRevision += 1 }.buttonStyle(PhoneActionStyle(.quiet))
                            }
                        }
                        AgentConsultations(consultation: frame.mentions, grouped: batches.mentions)
                    }
                    if let upload {
                        SendingAttachmentMessage(key: id, text: upload.text, status: "正在发送…")
                    } else if let submission, submission.awaitingEcho {
                        if submission.attachmentCount > 0, model.attachSending[id] != nil {
                            SendingAttachmentMessage(key: id, text: submission.text, status: submission.status, count: submission.attachmentCount)
                        } else if submission.newTurn, submission.attachmentCount == 0, !submission.text.isEmpty {
                            SendingTextMessage(submission: submission, connected: model.connected)
                                .id(submission.requestId)
                        } else {
                            submittingRow(submission)
                        }
                    }
                    if running && !sendingTurn {
                        RunStatusLine(person: frame != nil, waitingForReply: liveTurn.map(PhoneConversation.waitingForReply) ?? true,
                            showsGenericStatus: !dictation.isActive).id("status")
                    } else if let runEnd, turns.isEmpty {
                        RunEndView(end: runEnd, offersComputerCheck: offersComputerCheck)
                    }
                    if model.detailCached && !model.revalidatingDetail && model.connected && !model.showsReconnectingBanner {
                        Text("这是之前读到的内容，连上 \(model.currentComputerName) 后更新").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    if model.detail["permission"]["drift"] != .null || summary["permissionDrift"].bool {
                        Text("这个会话的权限被改变了，已停止接受输入。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    }
                }
                if turns.isEmpty { footer }
                let awayTurn = model.awayDividerTurn(session: id, turns: turns)
                let turnAnchorDate: (PhoneTurn) -> Date? = { item in
                    if let user = item.user, let date = PhoneTime.parse(user["createdAt"]) { return date }
                    if let first = item.replies.first {
                        return PhoneTime.parse(first["createdAt"]) ?? PhoneTime.parse(first["completedAt"])
                    }
                    return nil
                }
                let dividerNow = Date()
                ForEach(Array(turns.enumerated()), id: \.element.id) { index, turn in
                    // One lazy child per turn, regardless of the number of cards attached to it.
                    VStack(alignment: .leading, spacing: 20) {
                        if turn.id == awayTurn { ConversationAwayDivider() }
                        let isLast = index == turns.count - 1
                        let live = turn.id == liveTurn?.id
                        let latest = isLast && !sendingTurn && (!running || live)
                        let reseedNote = latest ? PhoneSessionAccounts.reseedNote(turn, latest: true, detail: model.detail, harnesses: harnesses) : nil
                        let timeDivider: String? = {
                            guard frame != nil, index > 0, let curDate = turnAnchorDate(turn) else { return nil }
                            let prevDate = turnAnchorDate(turns[index - 1])
                            guard PhoneAgentRooms.shouldShowTimeDivider(previousDate: prevDate, currentDate: curDate) else { return nil }
                            return PhoneAgentRooms.formatTimeDivider(date: curDate, now: dividerNow)
                        }()
                        TurnView(session: id, turn: turn, latest: latest, status: latest ? status : nil, running: live, frozen: !model.connected,
                            delivery: live ? PhoneConversation.delivery(model.detail, turn: turn) : nil, switched: switches[turn.id],
                            timeDivider: timeDivider,
                            mark: mark, engine: engineName, helper: frame?.entry, fileScope: fileScope,
                            teamCard: turn.user.flatMap { PhoneTeamReturn.card($0, teams: teams) },
                            plan: hasContent && !turn.plan.isEmpty ? turn.plan : (isLast ? sessionPlan : []),
                            end: latest ? runEnd : nil, offersComputerCheck: latest && offersComputerCheck,
                            actions: (model.detailCached && !model.revalidatingDetail) ? .none : PhoneTurnActions.of(turn, latest: latest, running: latest && running, canSend: canSend, canFork: canFork,
                                reseeds: canSend && reseedNote != nil,
                                ended: latest && !running ? PhoneNextSteps.Context(detail: model.detail, catalog: model.snapshot["catalog"], end: runEnd, now: model.hostNow()) : nil),
                            actionsDisabled: model.detailCached,
                            retryBlocked: retryBlocked, canHandOffBase: canHandOffBase, canCopyTranscript: canCopyTranscript,
                            index: index, canCite: canCite, reseedNote: live || !model.canRun ? nil : reseedNote, reseedBlocked: reseedBlocked,
                            open: { openFile($0, $1) }).equatable()
                            .onAppear {
                                model.conversationPrefetcher.noteVisible(index: index, session: id, turns: turns, model: model, dark: colorScheme == .dark)
                            }
                        if let sources = historySources[turn.id] { ChatHistorySources(session: id, sources: sources) }
                        if let sources = projectSources[turn.id] { ProjectSessionSources(chat: id, sources: sources) }
                        ForEach(graphs[turn.id] ?? []) { teamGraph($0) }
                        if let frame, let rows = batches.byMessage[turn.id] {
                            ForEach(rows) { AgentBatchCard(frame: frame, batch: $0, returns: grouped) }
                        }
                        ForEach(returned[turn.id] ?? []) { ReturnedResultCard(result: $0, sessionId: id) }
                        if let placed = results[turn.id] { resultStack(placed) }
                        ForEach(proposals[turn.id] ?? []) { proposalRow($0) }
                        if index == turns.count - 1 { footer }
                    }
                    .padding(.bottom, index == turns.count - 1 ? TurnAnchorMarker.tailPadding : 0)
                    .background(TurnAnchorMarker(turnId: turn.id))
                    .id(turn.id)
                }
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, turns.isEmpty ? 24 : 0)
            .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
            // Messages that arrive in the same update as a dock row are placed at once: only the viewport's edge eases.
            .transaction(value: motion) { $0.animation = nil }
        }
        .id(id)
        .onChange(of: warmKey, initial: true) { _, _ in
            if hasContent && model.hasContentWindow {
                model.conversationPrefetcher.warmSession(session: id, turns: model.transcriptTurns.turns, model: model, dark: colorScheme == .dark)
            }
        }
        .refreshable { await model.refresh() }
    }
    private func startingPreviewTranscript(_ preview: PhoneStartingSessionPreview) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 20) {
                if !preview.prompt.isEmpty {
                    UserBubble(message: .object(["text": .string(preview.prompt)]), delivery: nil)
                }
                if preview.attachmentCount > 0 {
                    AttachmentCountPill(count: preview.attachmentCount)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                    Text("正在开始会话…")
                }
                .font(PhoneTheme.caption.weight(.medium))
                .foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(PhoneTheme.raised, in: Capsule())
                .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 24)
            .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
        }
    }
    @ViewBuilder private func submittingRow(_ submission: PhoneSubmittingPrompt) -> some View {
        if submission.newTurn {
            if !submission.text.isEmpty { UserBubble(message: .object(["text": .string(submission.text)]), delivery: nil) }
            if submission.attachmentCount > 0 {
                AttachmentCountPill(count: submission.attachmentCount)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        if model.connected {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                Text(submission.status)
            }
            .font(PhoneTheme.caption.weight(.medium))
            .foregroundStyle(PhoneTheme.muted)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(PhoneTheme.raised, in: Capsule())
            .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        }
    }
    private func workTranscript(_ work: PhoneWorkDecisionContext) -> some View {
        let turns = model.transcriptTurns.turns
        let turn = work.source.locate(in: turns)
        let status = summary["status"].string
        let live = work.source.runId.map { run in
            run.utf8.elementsEqual((summary["runId"].string ?? "").utf8)
                && ["running", "waiting-approval"].contains(status ?? "") && turn?.id == turns.last?.id
        } ?? false
        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !model.connected {
                    WorkConnectionLine()
                }
                if let item = model.workItem(work.itemId) {
                    Label(PhoneConversation.visible(item.title), systemImage: "checklist").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                }
                if let turn {
                    TurnView(session: id, turn: turn, latest: live, status: live ? status : nil, running: live, frozen: !model.connected,
                        delivery: live ? PhoneConversation.delivery(model.detail, turn: turn) : nil, switched: nil,
                        mark: model.engineMark(model.runningEngine(summary)), engine: engine, fileScope: PhoneFileScope(model.detail["summary"]),
                        teamCard: turn.user.flatMap { PhoneTeamReturn.card($0, teams: model.hasContentWindow && model.privateSnapshot.confirmed ? model.snapshot["teams"].array : []) },
                        canCite: model.canRun && !model.currentSummary["archived"].bool && model.currentSummary["personal"] == .null && !model.detailCached,
                        reseedNote: live || !model.canRun ? nil : PhoneSessionAccounts.reseedNote(turn, latest: live, detail: model.detail,
                            harnesses: model.snapshot["catalog"]["harnesses"].array),
                        reseedBlocked: model.busy || !model.pending.isEmpty || !model.connected, open: { openFile($0, $1) }).equatable()
                    if let run = work.source.runId, PhoneWorkItems.canReadFiles(model.snapshot), model.snapshot["catalog"]["features"]["changes"].bool {
                        WorkRouteLink(title: "本轮改动与反馈", icon: "list.bullet.rectangle", destination: .review(session: id, turn: run), subrow: true)
                            .disabled(!model.connected)
                    }
                    WorkRouteLink(title: "打开会话", icon: "bubble.left", destination: .session(id), subrow: true)
                        .disabled(!model.connected)
                } else {
                    WorkReadNotice(title: "这个回合已不可用")
                }
            }.padding(18).frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
        }.refreshable { await model.refresh() }
    }
    @ViewBuilder private func workDock(_ work: PhoneWorkDecisionContext) -> some View {
        VStack(spacing: 8) {
            ControlPendingBar()
            if hasContent && model.showsReconnectingBanner {
                ConversationReconnectingBanner()
                    .transition(PhoneMotion.rise(reduce: reduceMotion))
            }
            PendingWritesBar()
            if hasContent, let decision = work.source.decision {
                if model.revalidatingDetail {
                    PhoneInlineLoadingRow(title: "正在同步状态")
                } else if let record = work.source.currentDecision(detail: model.detail, summary: summary), !model.detailCached {
                    switch decision.kind {
                    case .question:
                        QuestionDrawer(question: record, sessionId: id, total: 1, asker: engine, work: work)
                    case .approval:
                        ApprovalDrawer(approval: record, total: 1, context: work.decision(in: model))
                    }
                } else if model.connected {
                    Text("这项决定已不在本轮等待").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.vertical, 8)
                }
            }
        }.frame(maxWidth: 760).frame(maxWidth: .infinity)
    }

    @ViewBuilder private func dock(rebuiltInto: NativeJSON?, motion: DockMotion) -> some View {
        let showLoss = rebuiltInto == nil && stoppedAfterLoss
        VStack(spacing: 8) {
            VStack(spacing: 8) {
                ControlPendingBar()
                if let notice = model.hostNotice { ConversationHostNotice(notice: notice) }
                if hasContent && model.showsReconnectingBanner {
                    ConversationReconnectingBanner()
                        .transition(PhoneMotion.rise(reduce: reduceMotion))
                }
                if let progress = model.previewProgress {
                    HStack(spacing: 12) {
                        if progress.total > 0 { ProgressView(value: Double(progress.completed), total: Double(progress.total)).frame(width: 72).tint(PhoneTheme.muted) }
                        else { ProgressView().controlSize(.small) }
                        Text(progress.total > 0 ? "读取文件 · " + ByteCountFormatter.string(fromByteCount: Int64(progress.completed), countStyle: .file) + " / " + ByteCountFormatter.string(fromByteCount: Int64(progress.total), countStyle: .file) : "正在打开文件…")
                            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                        Spacer(minLength: 8)
                        Button("取消预览") { cancelFile() }.buttonStyle(PhoneActionStyle(.quiet))
                    }.padding(.horizontal, 16)
                }
                if hasContent {
                    if let side, side.session == id {
                        let anchored = side.rows.filter {
                            $0["anchor"]["kind"].string != "session" || $0["anchor"]["messageId"].string != nil
                        }
                        if !anchored.isEmpty {
                            BoundedScroll(limit: 184) {
                                DisclosureGroup("提问记录") { CodeSideQuestionTurns(rows: anchored, session: id) }.font(PhoneTheme.caption)
                            }.padding(.horizontal, 16)
                        }
                    }
                    if let focus = model.decisionFocus, focus.target.session == id {
                        if model.revalidatingDetail {
                            PhoneInlineLoadingRow(title: "正在同步提醒")
                        } else if !model.connected || model.detailCached || !model.hasContentWindow {
                            Text(model.restoringTransport ? "正在恢复连接，连上后可处理这条提醒。" : "连接并验证电脑后才能处理这条提醒。").font(PhoneTheme.caption)
                        } else if let record = focus.target.record(in: model.detail) {
                            if focus.target.approval {
                                // The answer chosen on the notification is marked, never sent: the request is read here first.
                                ApprovalDrawer(approval: record, total: 1, noteHarness: noteHarness(rebuilt: rebuiltInto), emphasis: ApprovalEmphasis(focus.intent))
                                    .id(focus.target.id).transition(.identity)
                            } else {
                                QuestionDrawer(question: record, sessionId: id, total: 1, asker: engine).id(focus.target.id)
                            }
                        } else {
                            Text("这条审批或提问已经处理。").font(PhoneTheme.caption)
                        }
                        Button("查看会话中的其他事项") { model.decisionFocus = nil }.buttonStyle(PhoneChipStyle())
                    } else if PhoneSessions.presentsApprovalFirst(summary, detail: model.detail), let approval = model.detail["approvals"].array.first {
                        // A security surface appears and leaves where it stands: no slide, no fade (DESIGN.md).
                        ApprovalDrawer(approval: approval, total: model.detail["approvals"].array.count, noteHarness: noteHarness(rebuilt: rebuiltInto)).transition(.identity)
                    } else if let question = model.detail["questions"].array.first {
                        QuestionDrawer(question: question, sessionId: id, total: model.detail["questions"].array.count, asker: engine)
                            .transition(PhoneMotion.rise(reduce: reduceMotion))
                    }
                    if model.hasContentWindow {
                        let work = PhoneBackgroundWork.list(model.detail, stops: model.subagentStops)
                        if !work.isEmpty {
                            BackgroundStrip(work: work)
                                .id(id)
                                .transition(PhoneMotion.rise(reduce: reduceMotion))
                        }
                    }
                    if model.hasContentWindow, let goal = PhoneSessionGoal(model.detail["goal"]) {
                        GoalStrip(goal: goal, sessionId: id, canSend: inputReason == nil && !model.lostSessions.contains(id) && rebuiltInto == nil)
                            .id(id)
                            .transition(PhoneMotion.rise(reduce: reduceMotion))
                    }
                    if model.hasContentWindow, !model.detail["queue"].array.isEmpty {
                        QueueChips(items: model.detail["queue"].array, sessionId: id, canSend: inputReason == nil && !model.lostSessions.contains(id)
                            && rebuiltInto == nil)
                            .id(id)
                            .transition(PhoneMotion.rise(reduce: reduceMotion))
                    }
                    if frame != nil {
                        let delegated = model.delegatedAttention(sourceId: id)
                        if delegated.count == 1, let task = delegated.first {
                            DelegatedTaskRow(task: task, sourceId: id).padding(.horizontal, 16)
                        } else if !delegated.isEmpty {
                            BoundedScroll(limit: 144) {
                                VStack(spacing: 4) {
                                    ForEach(delegated) { DelegatedTaskRow(task: $0, sourceId: id) }
                                }
                            }.padding(.horizontal, 16)
                        }
                    }
                    ClearingDrawer(sessionId: id, engine: engine)
                    if let handoff = PhoneHandoffs.returnable(model.openHandoffs, sessionId: id, status: summary["status"].string) { HandBackDrawer(handoff: handoff) }
                }
                if let rebuiltInto, let target = rebuiltInto["id"].string {
                    HStack(spacing: 8) {
                        Image(systemName: "clock.arrow.circlepath").font(.footnote).foregroundStyle(PhoneTheme.muted)
                        Text("已按文字重建为新会话")
                            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: 4)
                        Button("打开「\(rebuiltInto["title"].string ?? "未命名会话")」") { Task { await model.openSession(target) } }
                            .lineLimit(1).truncationMode(.middle).buttonStyle(PhoneActionStyle(.secondary))
                    }.padding(.horizontal, 16).transition(PhoneMotion.rise(reduce: reduceMotion))
                } else if hasContent, PhoneHistory.seedWaiting(model.detail["summary"], messages: model.detail["messages"].array) {
                    Label(PhoneHistory.seedWords(service: model.seedService(model.detail["summary"])), systemImage: "clock.arrow.circlepath")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
            }
            // Only what the Host put above the composer moves, and only while no approval card is up: the composer itself stays anchored without sliding.
            .animation(motion.approval ? nil : PhoneMotion.fading(.sheet, reduce: reduceMotion), value: motion)

            if showLoss, hasContent, model.canRun,
               PhoneSessionAccounts.canRecoverText(model.detail, harnesses: model.snapshot["catalog"]["harnesses"].array) {
                VStack(alignment: .leading, spacing: 8) {
                    Label(PhoneHistory.lostWords, systemImage: "shield")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                    Text("保留当前对话。下次发送时会把文字记录带给原账号，不会自动重发。")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).fixedSize(horizontal: false, vertical: true)
                    Button("带文字记录重新开始", systemImage: "clock.arrow.circlepath") {
                        Task { await model.reseedSession() }
                    }
                    .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                    .disabled(!model.transportReady || model.busy || !model.pending.isEmpty)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.bottom, 8)
            } else if showLoss {
                // The Harness lost its own session: input stops here, as the web's stop row says.
                HStack(spacing: 8) {
                    Image(systemName: "shield").font(.footnote).foregroundStyle(PhoneTheme.muted)
                    Text(PhoneHistory.lostWords).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                    Spacer(minLength: 4)
                    if PhoneHistory.offersRebuild(hasContent ? model.detail["summary"] : summary, lost: true, snapshot: model.snapshot) {
                        Button("按文字重建", systemImage: "clock.arrow.circlepath") { rebuilding = true }
                            .buttonStyle(PhoneActionStyle(.secondary, capsule: true)).disabled(!model.transportReady)
                    }
                }
                .padding(.leading, 16).padding(.trailing, 8).frame(minHeight: 52)
                .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                .padding(.horizontal, 12).padding(.bottom, 8)
            } else {
                // An empty quota timeline must not add a second stack gap between the queue and the input.
                VStack(spacing: 0) {
                    QuotaLimitLine(harnessId: model.runningEngine(summary) ?? "")
                    // Keep PromptComposer mounted with stable height across loading so the bottom dock never pops 0 -> 68 pt,
                    // while keeping Stop in reach for running sessions and avoiding flashing "查看内容后可以回复".
                    let opening = rebuiltInto == nil && !hasContent && model.connected
                        && (model.isLoadingSession(id) || (model.verifiedUntil != nil && model.detailFailed != id))
                    let composerGate: String? = rebuiltInto != nil ? "已按文字重建为新会话 · 这个会话只能查看"
                        : hasContent || !model.connected ? inputReason
                        : opening ? (inputReason ?? "正在读取会话…")
                        : PromptComposer.closedWindow
                    PromptComposer(drafts: model.heldDrafts, dictation: dictation, draftId: id, placeholder: frame.map { PhoneAgentChat.placeholder($0.entry.name) },
                        gate: composerGate, reservesChips: opening && inputReason == nil && expectsChips,
                        editsOffline: !model.connected && rebuiltInto == nil && frame == nil && model.tab == .code && !model.workItemsShown
                            && PhoneConversation.keepsOfflineEditor(summary: summary, permission: model.detail["permission"], device: model.snapshot["device"], bodyOpen: hasContent && model.hasContentWindow),
                        engine: engine, person: frame != nil, agent: frame,
                        openChanges: openChanges, focusRequest: composerFocusRequest)
                }
            }
        }
        .frame(maxWidth: 760).frame(maxWidth: .infinity)
    }
    /**
     * Whether the input will carry its row of chips once the body is here: the composer's own rule, over what the Harness
     * reported for its sessions. One brought in reports its own only after it has run here, so nothing is promised for it.
     */
    private var expectsChips: Bool {
        guard frame == nil, summary["imported"] == .null else { return false }
        let harness = model.engineInfo(summary["harnessId"].string)
        return !PhoneSessionConfig.controls(.object(["summary": summary, "config": harness["catalogue"]["options"]]), harness: harness).isEmpty
    }
    /** What the bottom area shows: by Host identity a question and the row naming a rebuilt session, else whether each row is there. */
    private func dockMotion(rebuilt: NativeJSON?) -> DockMotion {
        let focus = model.decisionFocus.flatMap { $0.target.session == id ? $0 : nil }
        let approval = hasContent && (focus?.target.approval == true
            || focus == nil && PhoneSessions.presentsApprovalFirst(summary, detail: model.detail) && !model.detail["approvals"].array.isEmpty)
        let question = hasContent && focus == nil && !approval ? model.detail["questions"].array.first?["id"].string : nil
        return DockMotion(approval: approval, question: question,
            queue: hasContent && model.hasContentWindow && !model.detail["queue"].array.isEmpty,
            goal: hasContent && model.hasContentWindow && PhoneSessionGoal(model.detail["goal"]) != nil,
            background: hasContent && model.hasContentWindow && !model.detail["background"].array.isEmpty,
            rebuilt: rebuilt?["id"].string,
            reconnecting: model.showsReconnectingBanner,
            notice: model.hostNotice != nil,
            control: model.controlPending != .null && model.controlsInFlight.isEmpty,
            preview: model.previewProgress != nil)
    }
    /** A team this session started, after the turn its latest round came from. */
    private func teamGraph(_ card: PhoneTeamGraph.Card) -> some View {
        TeamGraphView(card: card, leadName: engine, leadMark: model.engineMark(model.runningEngine(summary)))
    }
    private var visibleBatches: AgentBatchPage {
        guard let frame, hasContent, frame.batches.visible(model, owner: frame.owner, session: id) else { return .init() }
        return frame.batches
    }
    /** This topic's proposals and the 「记住…」 the Host did not keep, each after its turn; none outside 我的 Agent. */
    private func placedProposals(_ turns: [PhoneTurn]) -> [String: [PhoneProposal]] {
        guard let frame, hasContent else { return [:] }
        let pending = PhoneProposals.decisions(model.proposals[frame.owner] ?? [], snapshot: model.snapshot)
        let refusals = PhoneProposals.refusals(model.detail)
        guard !pending.isEmpty || !refusals.isEmpty else { return [:] }
        return PhoneProposals.place(pending + refusals, sessionId: id,
            messages: model.detail["messages"].array, turnIds: turns.map(\.id))
    }
    private var effect: String { PhoneProposals.effectWords(model.engineInfo(summary["harnessId"].string)) }
    /** A memory proposal, or a schedule proposal with its own row and form. */
    @ViewBuilder private func proposalRow(_ proposal: PhoneProposal) -> some View {
        if proposal.schedule != nil { ScheduleProposalRow(owner: frame?.owner ?? "", proposal: proposal) }
        else { ProposalRow(owner: frame?.owner ?? "", proposal: proposal, effect: effect) }
    }
    /** This topic's result cards, each where its run settled; none outside 我的 Agent. */
    private func placedResults(_ turns: [PhoneTurn]) -> [String: [PhoneScheduleResult]] {
        guard frame != nil, hasContent, !model.detail["results"].array.isEmpty else { return [:] }
        return PhoneResults.place(PhoneResults.parse(model.detail["results"]), turns: turns)
    }
    private func resultStack(_ results: [PhoneScheduleResult]) -> some View {
        ResultStack(results: results, openActivity: { frame?.openProfile() }, openRun: { frame?.openTopic($0) },
            openFile: { file, run in openFile(file.path, file.root, session: run) })
    }
    private var sessionFiles: [PhoneChangedFile] {
        guard hasContent else { return [] }
        let turns = model.detail["summary"]["id"].string == id && !model.transcriptTurns.turns.isEmpty
            ? model.transcriptTurns.turns
            : PhoneConversation.turns(model.detail["messages"].array)
        return PhoneConversation.sessionFiles(turns: turns, scope: PhoneFileScope(model.detail["summary"]))
    }
    private func cancelFile() {
        previewTask?.cancel(); previewTask = nil; previewRequest = nil; readingPanel = nil; model.cancelPreview()
    }
    /** A file of this session, or of a run's (`session`) from a result card, under that session's file rules. */
    private func openFile(_ path: String, _ root: String?, session: String? = nil, panel: SessionFilesContext? = nil) {
        let access = panel?.browse == true ? model.currentFileAccess : nil
        if let panel {
            guard filePanel?.context == panel, model.filesContext(id) == panel, !panel.browse || access != nil else { return }
        }
        cancelFile()
        let selected = id, generation = model.contentGeneration, request = UUID()
        previewRequest = request; readingPanel = panel
        previewTask = Task {
            defer { if previewRequest == request { previewTask = nil; previewRequest = nil; readingPanel = nil } }
            do {
                guard !Task.isCancelled, model.sessionId == selected, model.contentGeneration == generation,
                      panel == nil || (filePanel?.context == panel && model.filesContext(id) == panel) else { return }
                let item = try await model.preview(reference: path, root: root, session: session ?? selected, access: access)
                guard !Task.isCancelled, previewRequest == request, model.sessionId == selected, model.contentGeneration == generation, item.lease.valid else { PreviewFiles.discard(item); return }
                if let panel {
                    guard filePanel?.context == panel, model.filesContext(id) == panel else { PreviewFiles.discard(item); return }
                    panelPreview = item
                } else { preview = item }
            }
            catch {
                if !Task.isCancelled, previewRequest == request, model.contentGeneration == generation {
                    model.previewFailed(error, retry: { openFile(path, root, session: session, panel: panel) })
                }
            }
        }
    }
}

private struct SessionFilesPresentation: Identifiable {
    let context: SessionFilesContext
    let files: [PhoneChangedFile]
    var id: SessionFilesContext { context }
}

private struct ConversationTabBar: ViewModifier {
    let owned: Bool
    let hidden: Bool
    @ViewBuilder func body(content: Content) -> some View {
        if owned { content.syncTabBar(hidden: hidden) } else { content }
    }
}

@MainActor enum PhoneKeyboard {
    // Ask the editor that received focus. A responder-chain action can be rejected by its edit menu policy.
    private static let editors = NSHashTable<UIView>.weakObjects()

    static func editing(_ input: UIView, active: Bool) {
        if active { editors.add(input) } else { editors.remove(input) }
    }

    static func activeInput(in window: UIWindow) -> UIView? {
        editors.allObjects.first { $0.window === window && $0.isFirstResponder }
    }

    static func dismiss() {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows { window.endEditing(true) }
        }
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

/** Marks an overlay (such as 回到最新) whose taps should not simultaneously trigger tap-to-dismiss on the transcript. */
struct KeyboardDismissExclusion: UIViewRepresentable {
    func makeUIView(context: Context) -> KeyboardDismissExcludedView {
        let view = KeyboardDismissExcludedView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        return view
    }
    func updateUIView(_ view: KeyboardDismissExcludedView, context: Context) {}
}

@MainActor final class KeyboardDismissExcludedView: UIView {
    fileprivate static let mounted = NSHashTable<KeyboardDismissExcludedView>.weakObjects()

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            Self.mounted.add(self)
        } else {
            Self.mounted.remove(self)
        }
    }
}

/** Resigns the focused editor when tapping anywhere in the transcript area without delaying buttons, links or scrolling. */
private struct KeyboardDismissOnTap: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.onWindowChange = { [weak coordinator = context.coordinator] anchor, window in
            coordinator?.attach(anchor: anchor, window: window)
        }
        return view
    }
    func updateUIView(_ view: AnchorView, context: Context) {
        context.coordinator.attach(anchor: view, window: view.window)
    }
    static func dismantleUIView(_ view: AnchorView, coordinator: Coordinator) {
        coordinator.detach()
    }

    final class AnchorView: UIView {
        var onWindowChange: ((AnchorView, UIWindow?) -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            onWindowChange?(self, window)
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        private weak var anchor: AnchorView?
        private weak var attachedWindow: UIWindow?
        private lazy var tap: UITapGestureRecognizer = {
            let gesture = UITapGestureRecognizer(target: self, action: #selector(handleTap))
            gesture.cancelsTouchesInView = false
            gesture.delaysTouchesBegan = false
            gesture.delaysTouchesEnded = false
            gesture.delegate = self
            return gesture
        }()

        func attach(anchor: AnchorView, window: UIWindow?) {
            self.anchor = anchor
            guard attachedWindow !== window else { return }
            attachedWindow?.removeGestureRecognizer(tap)
            attachedWindow = window
            window?.addGestureRecognizer(tap)
        }

        func detach() {
            attachedWindow?.removeGestureRecognizer(tap)
            attachedWindow = nil
            anchor = nil
        }

        @objc private func handleTap() {
            guard let window = attachedWindow else { return }
            _ = PhoneKeyboard.activeInput(in: window)?.resignFirstResponder()
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let anchor, let window = attachedWindow, anchor.window === window, !anchor.isHidden else { return false }
            guard PhoneKeyboard.activeInput(in: window) != nil, !Self.isCoveredByPresentedModal(anchor) else { return false }
            let point = touch.location(in: anchor)
            guard anchor.bounds.contains(point) else { return false }
            if Self.hitsExcludedRegion(at: touch.location(in: window), in: window) { return false }
            var current = touch.view
            while let view = current {
                if view is UIControl { return false }
                if let textView = view as? UITextView, textView.isEditable { return false }
                if view is UITextField { return false }
                current = view.superview
            }
            return true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }

        private static func isCoveredByPresentedModal(_ view: UIView) -> Bool {
            var responder: UIResponder? = view
            while let current = responder {
                if var vc = current as? UIViewController {
                    while true {
                        if vc.presentedViewController != nil { return true }
                        guard let parent = vc.parent else { return false }
                        vc = parent
                    }
                }
                responder = current.next
            }
            return false
        }

        private static func hitsExcludedRegion(at windowPoint: CGPoint, in window: UIWindow) -> Bool {
            for marker in KeyboardDismissExcludedView.mounted.allObjects where marker.window === window {
                guard isEffectivelyVisible(marker, in: window) else { continue }
                let local = marker.convert(windowPoint, from: nil)
                if marker.bounds.contains(local) { return true }
            }
            return false
        }

        private static func isEffectivelyVisible(_ view: UIView, in window: UIWindow) -> Bool {
            var current: UIView? = view
            while let node = current, node !== window {
                if node.isHidden || node.alpha <= 0.01 { return false }
                current = node.superview
            }
            return true
        }
    }
}

extension View {
    /** The keyboard resizes this stack. The transcript ends above the controls even midway through a long reply. */
    func conversationDock<Dock: View>(followsKeyboard: Bool = true, @ViewBuilder _ dock: () -> Dock) -> some View {
        VStack(spacing: 0) {
            self.frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
                .scrollBounceBehavior(.always, axes: .vertical)
                .scrollDismissesKeyboard(.interactively)
                .background(KeyboardDismissOnTap())
            dock()
        }
        .ignoresSafeArea(followsKeyboard ? [] : .keyboard, edges: .bottom)
        // Extend the canvas behind the keyboard without expanding the layout stack into keyboard safe area.
        .background { PhoneTheme.canvas.ignoresSafeArea(.all) }
    }
}

private struct HeaderTitle: View {
    let title: String
    let subtitle: (parts: [String], neverAsks: Bool, amber: String?)
    /** What a part of the line stands for in full (from where and how a session was brought in), for VoiceOver. */
    var detail: String? = nil
    @Environment(\.horizontalSizeClass) private var width
    private var line: Text {
        subtitle.parts.enumerated().reduce(Text("")) { text, entry in
            let part = Text((entry.offset > 0 ? " · " : "") + entry.element)
            return text + (subtitle.neverAsks && entry.element == subtitle.amber ? part.foregroundColor(PhoneTheme.amber) : part)
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
            line.font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                .accessibilityHint(detail ?? "")
        }.cappedWidth(width == .compact ? 184 : 420)
    }
}

/** Keep the timestamp line ready without flashing a progress indicator for a fast receipt. */
private struct SendingTextMessage: View {
    let submission: PhoneSubmittingPrompt
    let connected: Bool
    @State private var slow = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            UserBubble(message: .object(["text": .string(submission.text)]), delivery: nil)
            Text(submission.status)
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
                .opacity(slow && connected ? 1 : 0)
                .accessibilityHidden(!slow || !connected)
        }
        .task {
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            slow = true
        }
    }
}

/** Above a long session's newest messages: loads the ones before them as the reader nears it, or when tapped. */
private struct EarlierMessagesRow: View {
    let count: Int
    let session: String
    @EnvironmentObject private var model: PhoneModel
    @State private var offerLoad = false

    var body: some View {
        let state = model.history.state
        let syncing = model.revalidatingDetail
        let loading = syncing || state == .loading
        let failed = !syncing && state == .failed
        let available = model.earlierPage != nil
        HStack(spacing: PhoneSpace.s) {
            if failed {
                Text("更早的消息加载失败").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                Button("重试", systemImage: "arrow.clockwise", action: load)
                    .buttonStyle(PhoneActionStyle(.quiet))
                    .accessibilityLabel("重试加载更早的消息")
                    .disabled(!available)
            } else if loading || !offerLoad {
                PhoneInlineLoadingRow(title: syncing ? "正在更新会话…" : "正在加载更早的消息…")
                    .accessibilityHidden(!loading)
            } else {
                Button("更早的消息", systemImage: "arrow.up", action: load)
                    .buttonStyle(PhoneActionStyle(.quiet))
                    .accessibilityValue("\(count) 条")
                    .disabled(!available)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44)
        // Keep the same progress row mounted across the brief idle gaps between automatic reads.
        .task(id: loading) {
            guard !loading else { offerLoad = false; return }
            do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            offerLoad = true
        }
        .modifier(LoadsWhileVisible(state: state) { model.loadEarlierIfIdle(for: session) })
    }

    private func load() {
        Task { if model.sessionId == session { await model.loadEarlier() } }
    }
}

/** iOS 17 has no scroll position to go by: the row loads the next part when it comes into view. */
private struct LoadsWhileVisible: ViewModifier {
    let state: PhoneEarlierState
    let load: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18, *) { content } else { content.onAppear { if state == .idle { load() } } }
    }
}

private struct ConversationHeaderIcon: View {
    let title: LocalizedStringKey
    let systemImage: String

    init(_ title: LocalizedStringKey, systemImage: String) { self.title = title; self.systemImage = systemImage }

    var body: some View {
        Label(title, systemImage: systemImage).labelStyle(.iconOnly)
    }
}

/** What the run is really doing. While the phone cannot hear the Mac nothing here ticks: it says when it was last true. */
private struct RunStatusLine: View {
    @EnvironmentObject private var model: PhoneModel
    let person: Bool
    let waitingForReply: Bool
    let showsGenericStatus: Bool

    private var status: PhoneRunStatus {
        let engine = model.engineName(model.runningEngine(model.currentSummary))
        let project = person ? PhoneHelperSpeech.status : PhoneConversation.runStatus
        return project(model.detail, model.stoppingCurrent, engine, model.hostNow(), waitingForReply)
    }

    var body: some View {
        if !model.connected {
            Label(model.lastConfirmed.map { "上次确认 " + PhoneTime.message($0) } ?? "状态未更新", systemImage: "wifi.slash")
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
        } else {
            let initial = status
            // Current Hosts publish silence transitions. Older Hosts need a local time check.
            let legacy = model.detail["summary"]["live"] == .null && model.detail["lastOutputAt"] != .null
            if initial.clock != nil || model.detail["activity"]["phase"].string == "starting" {
                TimelineView(.periodic(from: .now, by: 1)) { _ in line(status) }
            } else if initial.tone == .passive || legacy {
                TimelineView(.periodic(from: .now, by: 30)) { _ in line(status) }
            } else {
                line(initial)
            }
        }
    }

    @ViewBuilder private func line(_ status: PhoneRunStatus) -> some View {
        if status.tone != .quiet && (showsGenericStatus || status.text != "运行中") {
            HStack(spacing: 6) {
                if status.tone == .amber {
                    Image(systemName: "clock").accessibilityHidden(true)
                } else if status.tone == .plain {
                    ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                }
                (Text(status.text) + Text(status.clock.map { " · " + $0 } ?? "").monospacedDigit())
            }
            .font(PhoneTheme.caption)
            .foregroundStyle(status.tone == .amber ? PhoneTheme.amber : PhoneTheme.muted)
        }
    }
}

struct RunEndView: View {
    let end: PhoneRunEnd
    let offersComputerCheck: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(end.text).font(PhoneTheme.caption).foregroundStyle(end.failed ? PhoneTheme.red : PhoneTheme.amber)
            ForEach(end.unknown, id: \.self) { name in Text(name).font(.system(.caption, design: .monospaced)).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
            if offersComputerCheck {
                Text("核对后，可在电脑的会话中标记「已核对」。")
                    .font(.caption).foregroundStyle(PhoneTheme.ink2)
            }
        }
    }
}

struct FileRowLabel: View {
    let file: PhoneChangedFile
    var body: some View {
        let parts = file.path.split(separator: "/").map(String.init)
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(PhoneConversation.visible(parts.last ?? file.path))
                    .foregroundStyle(file.deleted ? PhoneTheme.muted : PhoneTheme.ink)
                    .strikethrough(file.deleted)
                    .scaledFont(14)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if parts.count > 1 {
                    Text(PhoneConversation.visible(parts.dropLast().joined(separator: "/")))
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 6)
            DiffStatText(add: file.add, del: file.del)
        }
    }
}

struct DiffStatText: View {
    let add: Int?
    let del: Int?
    var body: some View {
        if let add, let del {
            HStack(spacing: 4) {
                Text("+\(add)").foregroundStyle(PhoneTheme.green)
                Text("−\(del)").foregroundStyle(PhoneTheme.red)
            }.font(.footnote.monospacedDigit())
        }
    }
}

/**
 * Above the input once the session's Harness has used a limit up, as the leading agent apps say it in the conversation:
 * which limit and when it starts over. Pressing it opens 额度与用量. Nothing is shown while the Harness has room.
 */
private struct QuotaLimitLine: View {
    @EnvironmentObject private var model: PhoneModel
    let harnessId: String
    @State private var showing = false
    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            if let words = PhoneUsage.limitNotice(model.snapshot["catalog"], harnessId: harnessId, now: model.hostNow()) {
                Button { showing = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "gauge.with.dots.needle.100percent").font(.caption)
                        Text(words).lineLimit(2).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.forward").scaledFont(10, weight: .semibold, relativeTo: .footnote).foregroundStyle(PhoneTheme.faint)
                    }
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    .padding(.horizontal, 14).frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain).padding(.horizontal, 12).padding(.bottom, 8)
                .accessibilityHint("打开额度与用量")
            }
        }
        .sheet(isPresented: $showing) { UsageSheet().environmentObject(model) }
    }
}

/** Calm single-line recovery status above the composer during sustained transport recovery. */
struct ConversationReconnectingBanner: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.mini).tint(PhoneTheme.amber).accessibilityHidden(true)
            Text(model.returningFromPark ? "正在恢复与 \(model.currentComputerName) 的连接…" : "连接中断，正在重连…")
                .font(PhoneTheme.caption.weight(.medium))
                .foregroundStyle(PhoneTheme.amber)
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            Button("重试") { model.retryConnection() }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy)
                .accessibilityLabel("重试连接")
        }
        .padding(.leading, 12)
        .padding(.trailing, 6)
        .background {
            let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
            ZStack {
                shape.fill(PhoneTheme.pop)
                shape.fill(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.10 : 0.06))
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                .strokeBorder(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.28 : 0.20), lineWidth: PhoneSurface.border)
        )
        .padding(.horizontal, 12)
    }
}

private struct DockMotion: Equatable {
    let approval: Bool
    let question: String?
    let queue: Bool
    /** Only whether the strip is there: its state changes in place. */
    let goal: Bool
    let background: Bool
    let rebuilt: String?
    let reconnecting: Bool
    let notice: Bool
    /** The card of `ControlPendingBar`, by its own condition. */
    let control: Bool
    /** Whether a file is being read, never how far: progress alone moves nothing. */
    let preview: Bool
}

/** 带入我的 Agent in the title's menu. A view of its own, so redrawing the header does not look up rooms and Agents. */
private struct AgentBridgeSection: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    let task: NativeJSON

    var body: some View {
        let index = model.roomSnapshotIndex()
        let rooms = Array(model.agentRooms().prefix(4))
        let agents = Array(index.allAgents.filter { $0.destination == .local && $0.available }.prefix(4))
        if !rooms.isEmpty || !agents.isEmpty {
            let sessionTitle = task["title"].string ?? "未命名会话"
            let projectName = task["workspaceId"].string.flatMap { index.workspaceNameById[$0] }
            let branch = task["worktree"]["branch"].string
            Section("带入我的 Agent") {
                ForEach(rooms) { room in
                    Button {
                        model.bringCodeSessionToRoom(roomId: room.id, sessionId: id, title: sessionTitle)
                    } label: {
                        Label("带入聊天室 · \(PhoneConversation.visible(room.title))", systemImage: "bubble.left.and.bubble.right")
                    }
                }
                ForEach(agents, id: \.id) { agent in
                    Button {
                        model.askAgentAboutCodeSession(
                            owner: agent.id,
                            sessionId: id,
                            title: sessionTitle,
                            projectName: projectName,
                            branch: branch
                        )
                    } label: {
                        Label("问 \(PhoneConversation.visible(agent.name))", systemImage: "sparkles")
                    }
                }
            }
        }
    }
}
