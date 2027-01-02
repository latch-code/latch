import LatchNativeCore
import SwiftUI
import UIKit

/** A pill that grows into a card on focus. Where this phone cannot send, a plain line takes its place, with stop still in reach. */
struct PromptComposer: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /** Send and stop's round face grows with the text, up to what the input bar can hold. */
    @ScaledMetric(relativeTo: .subheadline) private var roundScaled: CGFloat = 36
    private var round: CGFloat { min(roundScaled, 52) }
    @ScaledMetric(relativeTo: .subheadline) private var chipMark: CGFloat = 14
    @ObservedObject var drafts: PhoneConversationDrafts
    @ObservedObject var dictation: LocalDictation
    /** Where unsent text waits while the window is closed; nil where nothing is kept. */
    let draftId: String?
    /** 「给 <名字> 发消息…」 in a topic of 我的 Agent; the engine's own words elsewhere. */
    var placeholder: String? = nil
    /** Why this phone cannot type here; nil when it can. */
    let gate: String?
    /** Holds the chips' place under the gate while a session that will have them opens, so the body changes no height. */
    var reservesChips = false
    let editsOffline: Bool
    let engine: String
    var person: Bool = false
    var agent: AgentFrame? = nil
    var newTopic: ((String) -> Void)? = nil
    var openChanges: (() -> Bool)? = nil
    var focusRequest = 0
    private var rawDraft: Binding<String> {
        let opening = drafts.opening, window = model.privateSnapshot.epoch, id = draftId
        func visible() -> Bool {
            drafts.opening == opening && model.sessionId == id && model.hasContentWindow && model.privateSnapshot.accepts(window)
        }
        return Binding(get: { drafts.text(for: id, visible: visible()) },
            set: { drafts.set($0, for: id, opening: opening, permitted: visible()) })
    }
    /** What the editor itself writes, apart from text put into the draft for the person. */
    private var typedDraft: Binding<String> {
        let raw = rawDraft
        return Binding(get: { raw.wrappedValue }, set: { next in
            if gate == nil, raw.wrappedValue.isEmpty, !next.isEmpty { model.warmSession() }
            raw.wrappedValue = next
        })
    }
    private var draftSnapshot: DraftDisplayMemo.Snapshot {
        draftMemo.resolve(rawDraft.wrappedValue)
    }
    private var draftText: Binding<String> {
        let raw = rawDraft, memo = draftMemo
        return Binding(get: { memo.resolve(raw.wrappedValue).display },
            set: { raw.wrappedValue = PhoneInputReferences(raw.wrappedValue, collapseQuotes: true).restore($0) })
    }
    private var text: String {
        get { draftSnapshot.display }
        nonmutating set { draftText.wrappedValue = newValue }
    }
    @State private var focused = false
    @State private var consultationCaret: NSRange?
    @State private var nextModel: PhoneModelChoice?
    @State private var autoTeamAgents: [String] = []
    /** 「已送达」 for a moment, after 放弃这次提交 found the message already in its session. */
    @State private var settled: String?
    @State private var abandoningUnknown: NativePendingWrite?
    @AppStorage(PhoneFaceID.key) private var faceID = false
    @AppStorage(PhoneFollowUpDefault.key) private var followUpDefault = PhoneFollowUpDefault.steer
    /** Per-draft override while running so the user can switch between 引导本轮 and 排到下一轮 in one tap without changing global settings. */
    @State private var followUpOverride: PhoneFollowUpDefault?
    /** The picker opened from the input menu. */
    @State private var choosingReference = false
    @State private var attachSource: AttachSource?
    /** Held from the tap through upload and the Host's receipt; a second tap cannot create another request. */
    @State private var sendID: UUID?
    private var sending: Bool { sendID != nil }
    @StateObject private var slash = SlashComposerState()
    @StateObject private var mentionState = MentionState()
    @State private var slashSpace: CGFloat = 198
    @State private var slashControl: SlashControlRequest?
    @State private var slashStart: SlashStartDraft?
    @State private var draftMemo = DraftDisplayMemo()
    @State private var forkMemo = ForkDraftMemo()
    @State private var controlsMemo = SessionControlsMemo()
    @State private var specialistsMemo = AutoTeamSpecialistsMemo()
    @State private var slashSpaceBox = SlashSpaceBox()
    /** Felt as a light tap; a decision or failure is felt only once the Host has answered (`PhoneModel.actionFeedback`). */
    @State private var sendTaps = 0
    @State private var stopTaps = 0
    /** The run whose stop has taken long enough to offer 立即结束. */
    @State private var waitedRun: String?
    private var slashCommands: [NativeJSON]? {
        guard model.detail["summary"]["id"].string == draftId, case let .array(commands) = model.detail["commands"] else { return nil }
        return commands
    }
    private var slashBodyOpen: Bool {
        draftId != nil && gate == nil && !drawerOpen
            && model.verifiedUntil.map { $0 > Date() } == true && model.detail["summary"]["id"].string == draftId
    }
    private func buildSlashContext(controls: [PhoneConfigControl]) -> PhoneSlashContext {
        let driver = harness
        var value = PhoneSlashContext(bodyOpen: slashBodyOpen, canRun: model.canRun, harness: driver)
        if value.bodyOpen { value.skills = model.detail["skills"].array }
        value.pending = !model.pending.isEmpty || model.busy || sending; value.running = running; value.session = draftId != nil
        value.firstTurn = person && !model.detail["messages"].array.contains { $0["role"].string == "user" }
        value.harnessId = model.currentSummary["harnessId"].string; value.projectId = model.currentSummary["workspaceId"].string
        if !person || newTopic != nil { value.actions.insert(.new) }
        if model.detail["clearContext"].bool || model.openClearing { value.actions.insert(.clear) }
        if forkDraft != nil { value.actions.insert(.fork) } else { value.actionReasons[.fork] = "还没有可分叉的回复" }
        if controls.contains(where: { $0.kind == .model }) || PhoneStart.usesServices(driver) && !PhoneStart.models(model.snapshot["catalog"]).isEmpty { value.actions.insert(.model) }
        if controls.contains(where: { $0.kind == .thinking }) { value.actions.insert(.think) } else { value.actionReasons[.think] = "这个模型没有思考档位" }
        if controls.contains(where: { $0.kind == .permission }) { value.actions.insert(.permissions) }
        if openChanges != nil, value.projectId != nil, PhoneReview.readsTurns(model.snapshot) { value.actions.insert(.changes) }
        return value
    }
    private var slashContext: PhoneSlashContext { buildSlashContext(controls: controls) }
    private var addressing: AgentFrame? {
        guard let agent, !drawerOpen, gate == nil, PhoneAgentMentions.supports(model.snapshot, owner: agent.owner) else { return nil }
        return agent
    }
    private var mentionContext: MentionContext {
        MentionContext(model, scope: draftId.map(PhoneMentionScope.session), owner: draftId)
    }
    /** The render path works out `slashContext` once and hands it down; actions read it afresh when they run. */
    private func mentions(_ context: PhoneSlashContext, rawText: String) -> MentionComposer {
        return MentionComposer(model: model, state: mentionState, editor: slash, text: draftText,
            context: mentionContext,
            enabled: focused && slashSpace >= 44 && context.bodyOpen && !context.pending, sourceText: rawText,
            consultation: side.flatMap { side in
                guard !person, side.canAsk, draftId == side.session, !side.targets.isEmpty else { return nil }
                return MentionComposer.Consultation(targets: side.targets) { target in
                    var anchor: [String: NativeJSON] = ["kind": .string("session")]
                    if let message = model.detail["messages"].array.last(where: { $0["role"].string == "user" && !$0["steered"].bool }),
                       let id = message["id"].string { anchor["messageId"] = .string(id) }
                    consultationCaret = slash.selection
                    focused = false
                    side.ask(.object(anchor), target)
                }
            })
    }
    private func slashMenu(_ context: PhoneSlashContext, display: String) -> PhoneSlashMenu? {
        slashSpace < 44 ? nil : slash.menu(display, commands: slashCommands, context: context, focused: focused)
    }
    private var slashRead: SlashReadKey { SlashReadKey(model: model, enabled: focused && slashBodyOpen, retry: slash.retry) }
    /** Every keystroke redraws the composer; the turns are read again only once the transcript has moved. */
    private var forkDraft: PhoneForkDraft? {
        guard model.canFork, !running, model.currentSummary["personal"] == .null, let id = draftId else { return nil }
        let messages = model.detail["messages"].array
        let key = ForkDraftMemo.Key(session: id, instance: model.detail["sync"]["instanceId"].string, revision: model.detail["sync"]["revision"].integer,
            count: messages.count, last: messages.last?["id"].string, canRun: model.canRun, title: model.currentSummary["title"].string)
        if forkMemo.key == key { return forkMemo.value }
        let turns = PhoneConversation.turns(messages)
        var value: PhoneForkDraft?
        if let last = turns.last, let end = PhoneTurnActions.of(last, latest: true, running: false, canSend: model.canRun, canFork: true).forkFrom {
            value = PhoneForkDraft(taskId: id, upToMessageId: end, title: model.currentSummary["title"].string ?? "", turn: turns.count)
        }
        forkMemo.key = key; forkMemo.value = value
        return value
    }
    private struct RenderFrame {
        let draft: DraftDisplayMemo.Snapshot
        let controls: [PhoneConfigControl]
        let context: PhoneSlashContext
        let mentions: MentionComposer
        let menu: PhoneSlashMenu?
        let slashAction: PhoneSlashActionResult
        let fileRefs: [PhoneFileMatches.Hit]
        let hasRoundMaterials: Bool
        let memberRound: PhoneMemberMentions.Round?
        let followUpChoices: (primary: PhoneFollowUp, alternate: PhoneFollowUp?)
        let heldBack: String?
        let sendHighlighted: Bool
        let canSend: Bool
        let canSendWithAutoTeam: Bool
        let alternate: PhoneFollowUp?
        let showsStop: Bool
        var followUp: PhoneFollowUp { followUpChoices.primary }
    }

    private func renderFrame() -> RenderFrame {
        let draft = draftSnapshot
        let controls = self.controls
        let context = buildSlashContext(controls: controls)
        let mentionInput = mentions(context, rawText: draft.raw)
        let menu = slashMenu(context, display: draft.display)
        let slashAction = PhoneSlash.action(draft.display, context: context), prose = slashAction.isText
        let attachmentCount = attachKey.map { model.attachSending[$0] == nil ? model.attachmentCount($0) : 0 } ?? 0
        let attached = attachmentCount > 0
        let hasDraft = !draft.trimmed.isEmpty || attached
        let fileRefs = mentionInput.references
        let hasRoundMaterials = attached || !fileRefs.isEmpty || draft.hasConversationRef || draft.hasCodeQuote
        let memberRound: PhoneMemberMentions.Round? = (gate == nil && !drawerOpen && !draft.hasCodeQuote && prose && draft.hasAt)
            ? mentionInput.team?.round(in: draft.raw, hasMaterials: hasRoundMaterials, fileRefs: fileRefs)
            : nil
        let summary = model.currentSummary
        let needsTurn = attached && (model.detailCached || PhoneFollowUp.attachmentSteerRun(summary: summary, detail: model.detail) == nil)
        let choices = PhoneFollowUp.choices(
            detail: model.detail,
            status: summary["status"].string,
            queues: model.canQueueCurrent,
            attached: attached,
            queueAttachments: model.canQueueAttachments,
            nextTurnOnly: model.stoppingCurrent || nextModel != nil || draft.hasConversationRef || needsTurn,
            preferred: followUpOverride ?? followUpDefault
        )
        let followUp = choices.primary
        let isRunning = running
        let heldBack: String? = {
            if let round = memberRound { return round.reason }
            if prose, let issue = draft.lengthIssue { return issue }
            if isRunning, !fileRefs.isEmpty { return "本轮结束后才能发送文件引用" }
            if isRunning, hasDraft, prose, followUp == .none { return "本轮结束后才能发送这条消息" }
            if (followUp == .queue && model.canQueueAttachments) || (followUp == .steer && model.detail["steerAttachments"].bool) { return nil }
            return PhoneAttachments.heldBack(followUp, running: isRunning, count: attachmentCount)
        }()
        let sendHighlighted: Bool = {
            guard model.transportReady, dictation.phase == .idle, !sending,
                  attachKey.map({ model.canBeginAttachmentSend($0) }) ?? true else { return false }
            if !prose {
                if case .open = slashAction { return true }
                return false
            }
            if let round = memberRound {
                return round.reason == nil && !model.busy && model.pending.isEmpty
            }
            return hasDraft && model.canRun && !model.busy && model.pending.isEmpty && heldBack == nil
        }()
        // Marked text may toggle on every syllable. Keep the face steady but block every submission path until committed.
        let canSend = sendHighlighted && !slash.composing
        let canSendWithAutoTeam = canSend && !draft.trimmed.isEmpty && !drawerOpen && memberRound == nil && !hasRoundMaterials
            && prose && PhoneAutoTeam.supportsTurn(model.snapshot, detail: model.detail, session: draftId)
        let alternate: PhoneFollowUp? = hasDraft && !drawerOpen && memberRound == nil
            && prose && heldBack == nil ? choices.alternate : nil
        let showsStop = isRunning && !hasDraft
        return RenderFrame(
            draft: draft,
            controls: controls,
            context: context,
            mentions: mentionInput,
            menu: menu,
            slashAction: slashAction,
            fileRefs: fileRefs,
            hasRoundMaterials: hasRoundMaterials,
            memberRound: memberRound,
            followUpChoices: choices,
            heldBack: heldBack,
            sendHighlighted: sendHighlighted,
            canSend: canSend,
            canSendWithAutoTeam: canSendWithAutoTeam,
            alternate: alternate,
            showsStop: showsStop
        )
    }

    private var harness: NativeJSON { model.engineInfo(model.currentSummary["harnessId"].string) }
    private var attachKey: String? { draftId.flatMap { model.sessionId == $0 ? $0 : nil } }
    private var running: Bool { ["running", "waiting-approval"].contains(model.currentSummary["status"].string ?? "") }
    /** The drawer above already holds the answers, stop among them where it cannot be allowed. */
    private var drawerOpen: Bool { !model.detail["approvals"].array.isEmpty || !model.detail["questions"].array.isEmpty }
    // The draft is never a rejection's note: that is written on the approval itself (拒绝并说明…), in its own field.
    private var hint: String { placeholder ?? "回复 " + engine + "…" }
    private var controls: [PhoneConfigControl] {
        guard let session = model.sessionId, model.detail["summary"]["id"].string == session else { return [] }
        let detail = model.detail, summary = detail["summary"], driver = model.engineInfo(model.currentSummary["harnessId"].string)
        let key = SessionControlsMemo.Key(
            session: session,
            config: detail["config"],
            startChoices: detail["startChoices"],
            permission: detail["permission"],
            mode: summary["mode"].string,
            level: summary["level"].string,
            harnessId: summary["harnessId"].string,
            owner: PhoneAgentChat.owner(summary),
            harnessLevel: driver["level"].string,
            engineId: driver["id"].string
        )
        if controlsMemo.key == key { return controlsMemo.value }
        let computed = PhoneSessionConfig.controls(detail, harness: driver)
        controlsMemo.key = key
        controlsMemo.value = computed
        return computed
    }
    private var canDictate: Bool {
        (gate == nil && model.canRun || editsOffline) && !drawerOpen && model.hasContentWindow
            && !sending && !choosingReference && slashControl == nil && slashStart == nil && attachSource == nil
    }
    private var resolvedSpecialists: (items: [PhoneAutoTeam.Specialist], ids: [String]) {
        let summary = model.detail["summary"]
        let owner = PhoneAgentChat.owner(summary)
        let privateLead = owner != nil || summary["agentPrivate"].bool
        guard privateLead else { return ([], []) }
        let key = AutoTeamSpecialistsMemo.Key(
            owner: owner,
            dataScope: model.snapshot["device"]["dataScope"].string,
            customAgents: model.snapshot["customAgents"]
        )
        if specialistsMemo.key == key { return (specialistsMemo.items, specialistsMemo.ids) }
        let items = PhoneAutoTeam.specialists(model.snapshot, privateLead: true, owner: owner)
        let ids = items.map(\.id)
        specialistsMemo.key = key
        specialistsMemo.items = items
        specialistsMemo.ids = ids
        return (items, ids)
    }
    private var autoTeamSpecialists: [PhoneAutoTeam.Specialist] { resolvedSpecialists.items }
    private var autoTeamSpecialistIDs: [String] { resolvedSpecialists.ids }
    private var consultationID: UUID? {
        guard let side, side.session == draftId, let form = side.editor?.form,
              form.anchor["kind"].string == "session" else { return nil }
        return form.id
    }

    private var canReturnToDraft: Bool {
        model.sessionId == draftId && model.hasContentWindow && model.canRun && gate == nil && !drawerOpen && consultationID == nil
    }

    var body: some View {
        Group {
            if consultationID != nil {
                CodeSideQuestionInline { $0["kind"].string == "session" }.padding(.horizontal, 12)
            } else { primaryComposer }
        }
        .onChange(of: focusRequest) { _, _ in
            if canReturnToDraft { focused = true }
        }
        .task(id: model.forceableRun) {
            waitedRun = nil
            guard let run = model.forceableRun, (try? await Task.sleep(for: PhoneForcedStop.patience)) != nil else { return }
            waitedRun = run
        }
        .onChange(of: model.choosingModel) { _, id in
            guard let id else { return }
            model.choosingModel = nil
            guard id == draftId, id == model.sessionId else { return }
            slashControl = SlashControlRequest(action: .model, sessionId: id, query: "", host: model.generation, content: model.privateSnapshot.epoch)
        }
        .onChange(of: consultationID) { previous, current in
            guard previous != nil, current == nil, let caret = consultationCaret else { return }
            consultationCaret = nil
            if model.tab == .code, model.sessionId == draftId, model.hasContentWindow, gate == nil, !drawerOpen {
                slash.selectionRequest = EditorSelectionRequest(text: text, range: caret)
                focused = true
            }
        }
        .padding(.bottom, 8).padding(.top, 4)
        .background { stopShortcut }
        .sensoryFeedback(.impact(weight: .light), trigger: sendTaps)
        .sensoryFeedback(.impact(weight: .light), trigger: stopTaps)
        .onAppear { insert() }
        // 加入对话 and 带入输入框 put text after what is written, never send it.
        .onChange(of: draftId.flatMap { model.draftInserts[$0] }) { _, value in if value != nil { insert() } }
        .onChange(of: drawerOpen) { _, open in if !open { insert() } }
        .onDisappear { autoTeamAgents = []; draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); mentionState.clearSearch(); dictation.cancel() }
        .onChange(of: focused) { _, now in
            if now, abs(slashSpaceBox.latest - slashSpace) >= 2 { slashSpace = slashSpaceBox.latest }
        }
        .onChange(of: text) { _, value in
            if (value.hasPrefix("/") || value.contains("@")), abs(slashSpaceBox.latest - slashSpace) >= 2 {
                slashSpace = slashSpaceBox.latest
            }
            slash.changed(value)
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in sendID = nil; autoTeamAgents = []; followUpOverride = nil; choosingReference = false; draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel() }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: mentionContext) { _, _ in mentionState.clearSearch() }
        .onChange(of: autoTeamSpecialistIDs) { _, ids in
            if !autoTeamAgents.isEmpty { autoTeamAgents.removeAll { !ids.contains($0) } }
        }
        .task(id: slashRead) { await slash.load(model, key: slashRead) }
        .modifier(ConversationReferenceSheet(isPresented: $choosingReference, target: draftId) { id, request in
            await model.submit(request, whileCurrent: { model.sessionId == id && model.hasContentWindow && model.detail["canReferenceConversation"].bool })
        })
        .sheet(item: $slashControl) { SlashControlSheet(request: $0, nextModel: $nextModel) }
        .sheet(item: $slashStart) { NewSessionSheet(fork: $0.fork, initialChoice: $0.choice, initialPrompt: $0.prompt).presentationCornerRadius(28) }
        // An iPad keeps this composer while the session beside the list changes.
        .onChange(of: draftId) { _, _ in
            sendID = nil; choosingReference = false; nextModel = nil; autoTeamAgents = []; followUpOverride = nil
            draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel()
        }
        .onChange(of: model.selectedHost?.id) { _, _ in nextModel = nil; followUpOverride = nil; dictation.cancel() }
        // A turn that starts takes back 清空上下文, as the web's composer does.
        .onChange(of: running) { _, now in
            if now, let id = draftId { model.clearing.remove(id) }
            if !now { followUpOverride = nil }
        }
        .modifier(AttachSupport(key: attachKey, selection: attachKey.flatMap { model.attachSelection($0) }, harness: harness, source: $attachSource))
        .confirmationDialog(
            "放弃等待这次提交？",
            isPresented: Binding(get: { abandoningUnknown != nil }, set: { if !$0 { abandoningUnknown = nil } }),
            presenting: abandoningUnknown
        ) { request in
            Button("放弃等待", role: .destructive) { Task { await model.abandonUnknownWrite(request) } }
            Button("取消", role: .cancel) {}
        } message: { _ in Text("只在这台设备上放下待确认状态，电脑可能已经收到并处理。放弃后请查看会话确认最新状态。") }
    }
    private var primaryComposer: some View {
        let frame = renderFrame()
        return VStack(spacing: 8) {
            ForEach(model.writesAwaitingConfirmation.filter { agent == nil || PhoneAgentMentions.owner(of: $0) != agent?.owner }, id: \.requestId) { pending in
                pendingWriteRow(pending)
            }
            if let settled {
                Label(settled, systemImage: settled == "已送达" ? "checkmark" : "info.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                    .task { try? await Task.sleep(for: .seconds(4)); self.settled = nil }
            }
            if let attachKey, gate == nil, model.attachSending[attachKey] == nil {
                if model.hasAttachments(attachKey) || model.tray(attachKey).note != nil {
                    AttachmentRows(key: attachKey, selection: model.attachSelection(attachKey))
                }
                if let heldBack = frame.heldBack {
                    Text(heldBack).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
            }
            if case let .unavailable(reason) = frame.slashAction { Text(reason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
            if !dictation.isActive && addressing == nil { MentionSuggestions(input: frame.mentions, maximumHeight: slashSpace).padding(.horizontal, 12) }
            if !dictation.isActive, let menu = frame.menu {
                SlashSuggestions(menu: menu, active: slash.active(menu, text: frame.draft.display), engine: engine,
                    mark: model.engineMark(model.currentSummary["harnessId"].string), loading: slash.loading, failure: slash.failure,
                    maximumHeight: slashSpace, retry: { slash.retry += 1 }, choose: {
                        let live = slashContext
                        slash.complete(menu, option: $0, text: draftText, enabled: live.bodyOpen && live.canRun && !live.pending)
                    })
                    .padding(.horizontal, 12)
            }
            if let draftId {
                CodexTeamView(sessionId: draftId, focusComposer: canReturnToDraft ? { focused = true } : nil)
            }
            if editsOffline && model.offline {
                HStack(spacing: 8) {
                    Label("\(model.currentComputerName) 不在线，连上后可发送", systemImage: "wifi.slash")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    Spacer(minLength: 4)
                    if model.selectedHost != nil { connectionRetry }
                }
                .padding(.horizontal, 16)
            }
            if dictation.isActive && running {
                HStack(spacing: 8) {
                    Circle().fill(PhoneTheme.muted).frame(width: 5, height: 5).accessibilityHidden(true)
                    Text("运行中").font(.footnote).foregroundStyle(PhoneTheme.muted)
                        .accessibilityLabel("Agent 运行中").accessibilityIdentifier("dictation.agent-status")
                    Spacer(minLength: 8)
                    stopButton(quiet: drawerOpen, named: true)
                }.padding(.horizontal, 16)
            }
            if let run = waitedRun, run == model.forceableRun {
                HStack(spacing: 8) {
                    Text("正在停止").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    Spacer(minLength: 4)
                    Button("立即结束") { Task { await model.forceStop(run) } }
                        .buttonStyle(PhoneChipStyle())
                        .disabled(model.forcedStop.busy || !model.transportReady)
                        .accessibilityIdentifier("conversation.stop.force")
                }.padding(.horizontal, 16)
            }
            if running && !dictation.isActive && gate == nil && !frame.showsStop
                && frame.memberRound == nil && frame.slashAction.isText && frame.heldBack == nil && frame.followUp != .none {
                followUpModeBar(frame)
            }
            if let gate, !editsOffline {
                gateLine(gate)
                if reservesChips { Color.clear.frame(height: Self.chipRow).accessibilityHidden(true) }
            }
            else if let agent = addressing {
                AgentMentionField(consultation: agent.mentions, editor: slash, owner: agent.owner, text: draftText, focused: $focused,
                    hasMaterial: frame.hasRoundMaterials || frame.draft.hasQuotes,
                    mentions: frame.mentions, maximumHeight: slashSpace) { field(frame) }
            } else { field(frame) }
            if !dictation.isActive && showsChips(controls: frame.controls) { chips(controls: frame.controls) }
        }
        .onChange(of: frame.showsStop) { _, empty in if empty { followUpOverride = nil } }
    }
    private func insert() {
        guard let draftId, model.sessionId == draftId, model.hasContentWindow else { return }
        if drawerOpen, model.draftInserts[draftId]?.contains(PhoneSideQuestions.answerHeading) == true { return }
        guard let added = model.takeInsert(for: draftId) else { return }
        let draft = rawDraft.wrappedValue
        if draft.isEmpty {
            rawDraft.wrappedValue = added
        } else {
            let separator = draft.hasSuffix("\n\n") ? "" : draft.hasSuffix("\n") ? "\n" : "\n\n"
            rawDraft.wrappedValue = draft + separator + added
        }
    }
    private var connectionRetry: some View {
        Button("重试") { model.retryConnection() }
            .buttonStyle(PhoneChipStyle())
            .disabled(model.busy)
    }
    private func gateLine(_ words: String) -> some View {
        let offline = words == PhoneConversation.offlineGate
        return HStack(spacing: 10) {
            Image(systemName: offline ? "wifi.slash" : words == Self.closedWindow ? PhoneUnlock.closedWindowSymbol(faceID: faceID) : "laptopcomputer").scaledFont(14).foregroundStyle(PhoneTheme.muted)
            // The gate's words name no computer; the one shown here is the selected one.
            Text(offline ? "\(model.currentComputerName) 不在线" : words).font(.subheadline).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if offline, model.selectedHost != nil {
                connectionRetry.accessibilityLabel(model.verifiedUntil == nil ? "重试连接" : "重试")
            } else if running && !offline && model.detail["approvals"].array.isEmpty {
                stopButton(quiet: false)
            }
        }
        .padding(.leading, 16).padding(.trailing, 8).frame(minHeight: 52)
        .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
        .padding(.horizontal, 12)
    }
    static let closedWindow = "查看内容后可以回复"
    private static let chipRow: CGFloat = 44
    private func inputMenu(_ frame: RenderFrame) -> some View {
        ComposerMenu(key: attachKey, harness: harness, selection: attachKey.flatMap { model.attachSelection($0) }, source: $attachSource) {
            if model.detail["canReferenceConversation"].bool && model.canRun && model.hasContentWindow {
                Button("引用会话", systemImage: "text.bubble") { choosingReference = true }
            }
            if addressing != nil, model.canRun {
                AgentMentionMenuItem(editor: slash, text: draftText, focused: $focused)
            }
            if let alternate = frame.alternate {
                Button(alternate == .queue ? "排到下一轮" : "立即发送", systemImage: alternate == .queue ? "text.badge.plus" : "arrow.up") {
                    send(as: alternate)
                }.disabled(!frame.canSend)
            }
            if PhoneAutoTeam.supportsTurn(model.snapshot, detail: model.detail, session: draftId) {
                AutoTeamComposerAction(available: autoTeamSpecialists, canSend: frame.canSendWithAutoTeam,
                    canAllowEdits: PhoneAutoTeam.allowsEdits(model.snapshot), chosen: $autoTeamAgents) { edits in
                    send(autoTeam: true, autoTeamEdits: edits)
                }
            }
            SlashMenuItem(slash: slash, text: draftText, focused: $focused, context: frame.context)
            DictationLanguageMenu()
        }
    }
    private func field(_ frame: RenderFrame) -> some View {
        let expanded = person && (focused || !frame.draft.display.isEmpty)
        return DictationInputSurface(dictation: dictation, focused: $focused, expandedLayout: expanded) {
            inputMenu(frame).disabled(!model.transportReady || model.offline)
        } editor: {
            editor(frame)
        } microphone: {
            if !drawerOpen, (model.canRun || editsOffline) && model.hasContentWindow {
                let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch, target = draftId
                DictationControl(state: dictation, draft: draftText, selection: { focused ? slash.selection : nil },
                    selectionRequest: $slash.selectionRequest, enabled: canDictate) {
                    canDictate && !slash.composing && model.generation == host && model.contentGeneration == reading
                        && model.privateSnapshot.accepts(opening) && model.sessionId == target
                }
                #if LATCH_SCREENS
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { ScreensStage.microphoneFrame = $0 }
                #endif
            }
        } action: {
            action(frame)
                #if LATCH_SCREENS
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { ScreensStage.actionFrame = $0 }
                .task(id: frame.alternate != nil) {
                    if frame.alternate != nil { await ScreensStage.measureFollowUp($followUpOverride) }
                }
                #endif
        }
        .background(GeometryReader { proxy in
            Color.clear.onChange(of: proxy.frame(in: .global).minY, initial: true) { _, value in
                let next = max(0, (value - proxy.safeAreaInsets.top - 12).rounded())
                slashSpaceBox.latest = next
                let popupRelevant = (next < 44) != (slashSpace < 44)
                    || (focused && (frame.draft.display.hasPrefix("/") || frame.draft.hasAt || addressing != nil))
                if popupRelevant, abs(next - slashSpace) >= 12 { slashSpace = next }
            }
        })
    }
    private var imagePasteHandler: (@MainActor ([NSItemProvider]) async -> Void)? {
        guard let key = attachKey, gate == nil else { return nil }
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window), model.sessionId == key else { return }
            model.pasteAttachments(providers, key: key, selection: model.attachSelection(key), harness: harness)
        }
    }
    private func editor(_ frame: RenderFrame) -> some View {
        let display = frame.draft.display, context = frame.context
        let input = LocalTextEditor(text: draftText, placeholder: hint, maximumLines: frame.menu == nil && !frame.mentions.isOpen ? 6 : 3, focused: $focused,
            selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
            mentionMarkers: frame.mentions.markers, commandKeys: slashKeys(frame), onCommand: slashKey,
            suffixHint: slash.hint(display, commands: slashCommands ?? [], harness: harness, enabled: context.bodyOpen && context.canRun && !context.pending),
            onPasteImages: imagePasteHandler, referenceDraft: typedDraft)
        return DictationEditor(state: dictation, empty: display.isEmpty, placeholder: hint) {
            // UIKit's undo history belongs to a single session and unlocked window.
            input.id(draftId).id(model.privateSnapshot.epoch)
        }
    }
    /** The mode label belongs above the editor so switching the running turn's action never moves the microphone. */
    private func action(_ frame: RenderFrame) -> some View {
        let stop = frame.showsStop
        let showSpinner = sending && attachKey.flatMap { model.attachSending[$0] } == nil
        let roundTarget = frame.memberRound
        let followUp = frame.slashAction.isText ? frame.followUp : .send
        let stopContext = stop ? model.currentStopContext : nil
        let stopping = stop && model.stoppingCurrent
        let enabled = stop
            ? stopContext != nil && !sending && !stopping && model.transportReady
            : frame.canSend
        let ink = stop ? (drawerOpen ? PhoneTheme.ink2 : PhoneTheme.canvas)
            : showSpinner ? PhoneTheme.ink2 : frame.sendHighlighted ? Color.white : PhoneTheme.faint
        let fill = stop ? (drawerOpen ? PhoneTheme.bubble : PhoneTheme.ink)
            : frame.sendHighlighted ? PhoneTheme.accent : PhoneTheme.bubble
        let spoken: String = {
            if stop { return stopping ? "正在停止这一轮" : "停止这一轮" }
            if roundTarget != nil { return "派给成员" }
            if followUp == .steer { return "立即发送，引导本轮" }
            if followUp == .queue { return "排到下一轮" }
            return "发送消息"
        }()
        let capsule = Capsule(style: .continuous)
        let insetCapsule = capsule.inset(by: 4)
        return Button {
            if stop { stopTapped(stopContext) }
            else if let roundTarget { dispatch(roundTarget) }
            else { send() }
        } label: {
            Group {
                if roundTarget != nil {
                    HStack(spacing: 5) {
                        if showSpinner { ProgressView().controlSize(.small).tint(ink) }
                        else { Image(systemName: "paperplane").scaledFont(12.5, weight: .bold, relativeTo: .footnote) }
                        Text("派给成员").scaledFont(14, weight: .semibold, relativeTo: .subheadline).lineLimit(1)
                    }
                    .foregroundStyle(ink)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                    .padding(.leading, 11).padding(.trailing, 13)
                    .frame(minWidth: round, minHeight: round)
                    .fixedSize(horizontal: true, vertical: false)
                } else {
                    ZStack {
                        if stop ? stopping : showSpinner {
                            ProgressView().controlSize(.small).tint(ink)
                        } else {
                            Image(systemName: stop ? "stop.fill" : followUp == .queue ? "text.badge.plus" : "arrow.up")
                                .font(.subheadline.weight(stop ? .medium : .semibold))
                                .foregroundStyle(ink)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                        }
                    }
                    .frame(width: round, height: round)
                    .transaction { $0.animation = nil }
                }
            }
            .background(fill, in: capsule)
            .padding(4)
            .contentShape(.interaction, Rectangle())
            .contentShape(.hoverEffect, insetCapsule)
            .hoverEffect(.highlight)
            .contentShape(.contextMenuPreview, insetCapsule)
        }
        .buttonStyle(PhonePressStyle())
        .disabled(!enabled)
        .opacity(stop && !enabled ? 0.45 : 1)
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: stop)
        .modifier(FollowUpContextMenu(available: frame.alternate != nil && frame.canSend) { choice in send(as: choice) })
        .accessibilityLabel(spoken)
        .accessibilityIdentifier(stop ? "conversation.stop" : "conversation.send")
    }
    private func stopTapped(_ context: PhoneDecisionContext?) {
        guard let draftId, let context, context.sessionId == draftId else { return }
        stopTaps += 1
        Task { await model.stop(context: context) }
    }
    /** ⌘. stops the run from a hardware keyboard, under the stop button's own guards, whichever stop is on screen. */
    private var stopShortcut: some View {
        let context = model.currentStopContext
        return Button("停止这一轮") { stopTapped(context) }
            .keyboardShortcut(".", modifiers: .command)
            .disabled(context == nil || sending || model.stoppingCurrent || !model.transportReady)
            .opacity(0).frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true)
    }
    /** While a drawer waits on you, stop steps back without going away. */
    private func stopButton(quiet: Bool, named: Bool = false) -> some View {
        let context = model.currentStopContext
        return Button { stopTapped(context) } label: {
            if named {
                Text(model.stoppingCurrent ? "正在停止…" : "停止运行")
                    .font(.footnote).foregroundStyle(PhoneTheme.ink2)
                    .padding(.horizontal, 4).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            } else {
                Group {
                    if model.stoppingCurrent { ProgressView().controlSize(.small).tint(quiet ? PhoneTheme.ink2 : PhoneTheme.canvas) }
                    else {
                        Image(systemName: "stop.fill").font(.subheadline.weight(.medium)).foregroundStyle(quiet ? PhoneTheme.ink2 : PhoneTheme.canvas)
                            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                    }
                }
                .frame(width: round, height: round)
                .background(quiet ? PhoneTheme.bubble : PhoneTheme.ink, in: Circle())
                .padding(4)
                .contentShape(.interaction, Rectangle())
                .contentShape(.hoverEffect, Circle().inset(by: 4))
                .hoverEffect(.highlight)
            }
        }
        .buttonStyle(PhonePressStyle())
        .disabled(context == nil || sending || model.stoppingCurrent || !model.transportReady)
        .opacity((context == nil || sending || model.stoppingCurrent || !model.transportReady) ? 0.45 : 1)
        .accessibilityLabel(named
            ? (model.stoppingCurrent ? "正在停止运行" : "停止运行")
            : (model.stoppingCurrent ? "正在停止这一轮" : "停止这一轮"))
    }
    private func dispatch(_ round: PhoneMemberMentions.Round) {
        let live = renderFrame()
        guard let target = draftId, round == live.memberRound, round.reason == nil, live.canSend else { return }
        sendTaps += 1
        dictation.cancel()
        let input = live.draft.raw, submission = UUID(), context = live.mentions.context, materials = live.hasRoundMaterials
        sendID = submission
        Task {
            defer { if sendID == submission { sendID = nil } }
            guard sendID == submission, mentionContext == context, model.sessionId == target else { return }
            _ = await model.sendTeamRound(round, draft: input, session: target, hasMaterials: materials)
        }
    }
    private func send(as override: PhoneFollowUp? = nil, autoTeam: Bool = false, autoTeamEdits: Bool = false) {
        let live = renderFrame()
        guard !autoTeam || live.canSendWithAutoTeam else { return }
        if let override, live.alternate == nil || (override != live.followUp && override != live.alternate) { return }
        guard let target = draftId, model.sessionId == target, gate == nil, live.canSend else { return }
        if let round = live.memberRound { dispatch(round); return }
        sendTaps += 1
        dictation.cancel()
        switch PhoneSlash.action(live.draft.display, context: live.context) {
        case .text: break
        case .unavailable: return
        case let .open(action, rest):
            let draft = PhoneInputReferences(live.draft.raw, collapseQuotes: true)
            guard let words = draft.readableText(in: NSRange(location: 0, length: draft.display.utf16.count)),
                  let request = PhoneSlash.actionOf(words, harness: harness) else { return }
            runSlash(action, argument: request.argument, rest: rest)
            return
        }
        let input = live.draft.raw, next = override ?? live.followUp
        // The send's target is fixed now: after waiting for uploads it goes to this session or nowhere.
        let chosen = nextModel, refs = live.fileRefs
        let specialists = autoTeam ? autoTeamAgents : []
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        let submission = UUID()
        let count = model.attachmentCount(target)
        let attached = count > 0
        let steerRun = attached && next == .steer ? PhoneFollowUp.attachmentSteerRun(summary: model.currentSummary, detail: model.detail) : nil
        if attached {
            guard model.beginAttachmentSend(target, owner: submission, prompt: input) else { return }
        } else {
            guard drafts.reserve(for: target, owner: submission, matching: input, followUp: next) else { return }
            model.submittingRequestId = submission.uuidString
        }
        let previousMode = followUpOverride
        let previousRun = PhoneQueueControl.activeRunId(detail: model.detail, summary: model.currentSummary)
        followUpOverride = nil
        sendID = submission
        Task {
            var sent = false
            defer {
                if attached { model.endAttachmentSend(target, owner: submission) }
                else {
                    drafts.restoreReservation(for: target, owner: submission)
                    if model.submittingRequestId == submission.uuidString { model.submittingRequestId = nil }
                }
                if sendID == submission {
                    sendID = nil
                    // A delayed receipt cannot change how the person chose to send the next draft.
                    if !sent, let previousMode, followUpOverride == nil, model.generation == host,
                       model.contentGeneration == reading, model.sessionId == target,
                       model.privateSnapshot.accepts(window), running, model.pending.isEmpty,
                       previousRun == PhoneQueueControl.activeRunId(detail: model.detail, summary: model.currentSummary),
                       !rawDraft.wrappedValue.isEmpty || model.hasAttachments(target) {
                        followUpOverride = previousMode
                    }
                }
            }
            guard sendID == submission, model.generation == host, model.contentGeneration == reading, model.sessionId == target else { return }
            let failures = model.writeFailures
            var ids: [String] = []
            if attached {
                guard model.attachSending[target] == submission, model.privateSnapshot.accepts(window) else { return }
                let ready = await model.attachmentsToSend(target, target: target, owner: submission, expected: count)
                guard sendID == submission, model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window),
                      model.sessionId == target, case let .success(value) = ready, !value.isEmpty else { return }
                ids = value
            }
            sent = await model.send(text: input, followUp: next, steerRun: steerRun, nextModel: chosen, attachments: ids, fileRefs: refs,
                                    target: .some(target), draftOwner: submission, autoTeam: autoTeam, autoTeamAgents: specialists,
                                    autoTeamEdits: autoTeamEdits)
            if !sent, model.writeFailures != failures { model.feel(.error) }
            if sent, sendID == submission {
                if rawDraft.wrappedValue.isEmpty {
                    mentionState.clear()
                    model.clearHeldMentions(for: target)
                }
                autoTeamAgents = []
            }
        }
    }
    /** The open session's last message from this person, as its text was sent; a team's returned results are not theirs. */
    private var lastSent: String? {
        guard model.sessionId == draftId, model.detail["summary"]["id"].string == draftId else { return nil }
        let teams = model.snapshot["teams"].array
        let text = model.detail["messages"].array.last {
            $0["role"].string == "user" && !$0["steered"].bool && PhoneTeamReturn.card($0, teams: teams) == nil
        }?["text"].string
        return text.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }
    private func slashKeys(_ frame: RenderFrame) -> [String] {
        var keys = frame.mentions.keys
        if frame.canSend && !frame.mentions.isOpen && frame.menu == nil {
            keys.append("submit")
            if frame.alternate != nil { keys.append("alternateSubmit") }
        }
        guard let menu = frame.menu else {
            // ↑ in an empty input brings back the last message sent, to send again or change.
            if frame.draft.display.isEmpty, !frame.mentions.isOpen, lastSent != nil { keys.append(UIKeyCommand.inputUpArrow) }
            return keys
        }
        keys.append(UIKeyCommand.inputEscape)
        if menu.options.contains(where: { $0.unavailable == nil }) { keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow] }
        if slash.active(menu, text: frame.draft.display) != nil { keys += ["\t", "\r"] }
        return keys
    }
    private func slashKey(_ key: String) {
        guard !slash.composing else { return }
        let live = renderFrame()
        if live.mentions.handle(key) { return }
        if key == "submit" || key == "alternateSubmit" {
            guard live.canSend, !live.mentions.isOpen, live.menu == nil else { return }
            if key == "submit" { send() } else if let alternate = live.alternate { send(as: alternate) }
            return
        }
        guard let menu = live.menu else {
            if key == UIKeyCommand.inputUpArrow, live.draft.display.isEmpty, let lastSent {
                text = lastSent
                slash.selectionRequest = EditorSelectionRequest(text: lastSent, range: NSRange(location: (lastSent as NSString).length, length: 0))
            }
            return
        }
        if key == UIKeyCommand.inputEscape { slash.dismiss(live.draft.display); return }
        if key == UIKeyCommand.inputUpArrow || key == UIKeyCommand.inputDownArrow { slash.move(menu, text: live.draft.display, down: key == UIKeyCommand.inputDownArrow); return }
        guard let selected = slash.active(menu, text: live.draft.display), menu.options.indices.contains(selected) else { return }
        let option = menu.options[selected]
        guard slash.complete(menu, option: option, text: draftText, enabled: live.context.bodyOpen && live.context.canRun && !live.context.pending) else { return }
        if key == "\r", menu.opensOnReturn(option) { send() }
        // After other words the command moved or stands among them: the person sends the message.
        else if key == "\r", menu.token.initial, option.kind == .command, option.inputHint == nil, !running { send() }
    }
    /** `rest`: the same words as they stand in the input. After an action that takes none they are the next message and stay. */
    private func runSlash(_ action: PhoneSlashAction, argument: String, rest: String) {
        guard !slash.composing, let id = draftId, id == model.sessionId, !slashContext.pending else { return }
        func consume() { text = action.inputHint == nil ? rest : ""; slash.clear() }
        switch action {
        case .clear: if !model.openClearing { model.toggleClearing(id) }
        case .new:
            // Opening another page closes this session, and its draft can no longer be written then.
            if person { guard let newTopic else { return }; consume(); newTopic(argument) }
            else {
                let harnessId = model.currentSummary["harnessId"].string, workspaceId = model.currentSummary["workspaceId"].string
                let service = PhoneStart.newSessionModel(model.snapshot["catalog"], harnessId: harnessId, workspaceId: workspaceId)
                consume()
                model.openNewSession(choice: PhoneStartChoice(harnessId: harnessId, workspaceId: workspaceId, model: service),
                    prompt: argument.isEmpty ? nil : argument)
            }
            return
        case .fork:
            guard let draft = forkDraft else { return }
            slashStart = SlashStartDraft(choice: draft.choice(model.snapshot["catalog"], source: model.currentSummary),
                prompt: argument.isEmpty ? PhoneForkDraft.prompt : argument, fork: draft)
        case .model, .think, .permissions:
            slashControl = SlashControlRequest(action: action, sessionId: id, query: action.inputHint == nil ? "" : argument, host: model.generation, content: model.privateSnapshot.epoch)
        case .changes:
            PhoneKeyboard.dismiss()
            guard openChanges?() == true else { return }
        case .btw: return
        }
        consume()
    }
    private func showsChips(controls: [PhoneConfigControl]) -> Bool {
        guard !person && gate == nil && model.sessionId != nil else { return false }
        if !controls.isEmpty { return true }
        guard focused, PhoneStart.usesServices(harness) else { return false }
        return !PhoneStart.models(model.snapshot["catalog"]).isEmpty
    }
    /** One scrolling row above the keyboard. The built-in engine takes a model for each message; the Host offers no other choice before a send. */
    private func chips(controls: [PhoneConfigControl]) -> some View {
        let summary = model.currentSummary
        let usesServices = PhoneStart.usesServices(model.engineInfo(summary["harnessId"].string))
        let models = usesServices ? PhoneStart.models(model.snapshot["catalog"]) : []
        let current = nextModel?.model ?? PhoneAgentChat.model(model.snapshot, task: summary)?.model ?? summary["model"].string
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ConfigChips(controls: controls) { label in AnyView(chip { label }) }
                if !models.isEmpty, usesServices {
                    Menu {
                        ForEach(models) { item in
                            Button { nextModel = item } label: {
                                if item.model == current { Label(item.model, systemImage: "checkmark") } else { Text(item.model) }
                            }
                        }
                    } label: {
                        chip { HStack(spacing: 6) { EngineTile(mark: model.engineMark(model.runningEngine(summary)), size: chipMark); Text(current ?? "模型").lineLimit(1).truncationMode(.tail).frame(maxWidth: 168, alignment: .leading); Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2) } }
                    }
                    .buttonStyle(.plain)
                }
            }.padding(.horizontal, 12)
        }
    }
    @ViewBuilder private func followUpModeBar(_ frame: RenderFrame) -> some View {
        HStack(spacing: 6) {
            if frame.alternate != nil {
                let steerActive = frame.followUp == .steer
                followUpModePill(title: "引导本轮", symbol: "arrow.up", active: steerActive) {
                    followUpOverride = .steer
                }
                .accessibilityIdentifier("composer.followup.steer")
                followUpModePill(title: "排到下一轮", symbol: "text.badge.plus", active: !steerActive) {
                    followUpOverride = .queue
                }
                .accessibilityIdentifier("composer.followup.queue")
                Spacer(minLength: 4)
            } else if frame.followUp == .queue {
                Label("发送后排到下一轮", systemImage: "text.badge.plus")
                    .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                Spacer(minLength: 0)
            } else if frame.followUp == .steer {
                Label("发送后引导本轮", systemImage: "arrow.up")
                    .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 16)
        .transaction { $0.animation = nil }
    }

    private func followUpModePill(title: String, symbol: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: symbol).scaledFont(10.5, weight: .semibold, relativeTo: .caption2)
                Text(title).font(.caption.weight(.semibold)).multilineTextAlignment(.center)
            }
            // The chosen way to send reads as selected, like a segment; the other stays a quiet label.
            .foregroundStyle(active ? PhoneTheme.ink : PhoneTheme.muted)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .frame(minHeight: 30)
            .fixedSize(horizontal: false, vertical: true)
            .background(active ? PhoneTheme.selectedRow : Color.clear, in: Capsule())
            .overlay(Capsule().strokeBorder(active ? PhoneTheme.lineStrong : Color.clear, lineWidth: PhoneSurface.border))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? [.isSelected] : [])
    }

    private func chip<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content().font(.subheadline).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 12).frame(height: 32)
            .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            .frame(minHeight: Self.chipRow).contentShape(Rectangle())
            .transaction { $0.animation = nil }
    }
}

private struct FollowUpContextMenu: ViewModifier {
    let available: Bool
    let send: (PhoneFollowUp) -> Void

    func body(content: Content) -> some View {
        if available {
            content.contextMenu {
                Button("立即发送", systemImage: "arrow.up") { send(.steer) }
                Button("排到下一轮", systemImage: "text.badge.plus") { send(.queue) }
            }
        } else {
            content
        }
    }
}

struct ConversationInputBar<Menu: View, Editor: View, Action: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    @Binding var focused: Bool
    @ViewBuilder let menu: () -> Menu
    @ViewBuilder let editor: () -> Editor
    @ViewBuilder let action: () -> Action

    var body: some View {
        HStack(alignment: .bottom, spacing: 4) {
            menu()
            editor()
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background {
                    Color.clear.contentShape(Rectangle())
                        .onTapGesture { focused = true }.accessibilityHidden(true)
                }
            action()
        }
        .padding(4)
        .fixedSize(horizontal: false, vertical: true)
        .background {
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.dock, style: .continuous)
                .fill(PhoneTheme.raised)
                .shadow(color: colorScheme == .dark ? .clear : .black.opacity(0.06), radius: 8, y: 2)
        }
        .overlay { RoundedRectangle(cornerRadius: PhoneSurface.Radius.dock, style: .continuous).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border).allowsHitTesting(false) }
        .padding(.horizontal, 12)
    }
}

extension PromptComposer {
    static let abandonHint = "重试沿用同一请求，电脑已经收到的不会再算一次。放弃这次提交只在这台设备上放下它，文字回到输入框；电脑如果其实已经收到，它会出现在会话里，再发送就是第二条消息。"
    static let abandonStartHint = "重试沿用同一请求，电脑已经收到的不会再开一个会话。放弃这次提交只在这台设备上放下它，文字回到输入框；电脑如果其实已经收到，那个会话会出现在列表里，再发送会开始另一个会话，可能另建一个工作树。"
    /** The text goes back after whatever was written meanwhile. */
    fileprivate func abandon(_ pending: NativePendingWrite) async {
        guard case let .session(id) = PhonePending.kind(pending), id == draftId else { return }
        let opening = drafts.opening
        switch await model.abandonPrompt(pending) {
        case .delivered: if model.sessionId == id, drafts.opening == opening { settled = "已送达" }
        case let .text(back, twin):
            drafts.restore(back, for: id, opening: opening)
            if twin, model.sessionId == id, drafts.opening == opening { settled = PhoneAbandoned.queuedTwinWords }
        case nil: break
        }
    }

    fileprivate func pendingWriteRow(_ pending: NativePendingWrite) -> some View {
        let canRetry = PhonePending.retried(pending, at: draftId.map { .session($0) } ?? .list)
        let showsAbandonWrite = PhoneTeamControl(pending) != nil
            || ((pending.teamRound != nil || PhoneQueueControl(pending) != nil) && draftId != nil && PhonePending.kind(pending) == .session(id: draftId!))
        let showsAbandonPrompt = PhonePending.prompt(pending) != nil && draftId != nil && PhonePending.kind(pending) == .session(id: draftId!)
        let detail: String? = {
            if !model.transportReady {
                return model.restoringTransport
                    ? "正在恢复连接，连上后可沿用原请求重试"
                    : "\(model.currentComputerName) 不在线，连上后可沿用原请求重试"
            }
            return canRetry ? "未收到电脑回执，重试沿用同一请求" : nil
        }()
        return PendingWriteCard(title: PhonePending.words(pending), detail: detail, elevated: false) {
            pendingWriteActions(pending, canRetry: canRetry, showsAbandonWrite: showsAbandonWrite, showsAbandonPrompt: showsAbandonPrompt)
        }
        .padding(.horizontal, 12)
    }

    @ViewBuilder fileprivate func pendingWriteActions(
        _ pending: NativePendingWrite,
        canRetry: Bool,
        showsAbandonWrite: Bool,
        showsAbandonPrompt: Bool
    ) -> some View {
        let hasOtherAbandon = PhoneWorkChange(pending) != nil
            || PhoneHistory.isImport(pending)
            || (PhoneAgentWrites.handles(pending) && !PhoneHelperCreate.isCreation(pending))
            || PhoneDelivery.isStage(pending)
            || PhoneFileEdit.pendingSave(pending) != nil
        // A new topic's start is retried on its own page or the list, never into this conversation.
        if canRetry {
            Button("重试这次提交") { Task { if PhoneHistory.isImport(pending) { await model.retryPending(pending) } else { await model.submit(pending) } } }
                .buttonStyle(PhoneChipStyle(.amber)).disabled(model.busy || !model.transportReady)
        }
        if showsAbandonWrite {
            AbandonSessionWrite(pending: pending)
        }
        if showsAbandonPrompt {
            Button("放弃这次提交") { Task { await abandon(pending) } }
                .buttonStyle(PhoneChipStyle()).disabled(model.busy)
            InfoHint(text: PromptComposer.abandonHint)
        } else if !showsAbandonWrite && !hasOtherAbandon {
            Button("放弃等待") { abandoningUnknown = pending }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy)
        }
    }
}

/** Avoids re-running `PhoneInputReferences` regex passes and prompt length checks across a single draft revision. */
private final class DraftDisplayMemo {
    struct Snapshot {
        let raw: String
        let display: String
        let trimmed: String
        let hasQuotes: Bool
        let hasCodeQuote: Bool
        let hasConversationRef: Bool
        let hasAt: Bool
        let lengthIssue: String?
    }
    private var cached: Snapshot?

    func resolve(_ raw: String) -> Snapshot {
        if let cached, cached.raw.utf8.elementsEqual(raw.utf8) { return cached }
        let references = PhoneInputReferences(raw, collapseQuotes: true)
        let display = references.display
        let snapshot = Snapshot(
            raw: raw,
            display: display,
            trimmed: phonePromptTrim(display),
            hasQuotes: !references.quotes.isEmpty,
            hasCodeQuote: PhoneSideQuestions.firstChatQuoteLine(raw) != nil,
            hasConversationRef: raw.contains("[conversation-ref:"),
            hasAt: display.utf8.contains(0x40),
            lengthIssue: PhoneConversation.promptLengthIssue(raw)
        )
        cached = snapshot
        return snapshot
    }

    func clear() {
        cached = nil
    }
}

/** Avoids decoding `detail.config` into `[PhoneConfigControl]` on every keystroke or streaming delta. */
private final class SessionControlsMemo {
    struct Key: Equatable {
        let session: String
        let config: NativeJSON
        let startChoices: NativeJSON
        let permission: NativeJSON
        let mode: String?
        let level: String?
        let harnessId: String?
        let owner: String?
        let harnessLevel: String?
        let engineId: String?
    }
    var key: Key?
    var value: [PhoneConfigControl] = []

    func clear() {
        key = nil
        value = []
    }
}

private final class AutoTeamSpecialistsMemo {
    struct Key: Equatable {
        let owner: String?
        let dataScope: String?
        let customAgents: NativeJSON
    }
    var key: Key?
    var items: [PhoneAutoTeam.Specialist] = []
    var ids: [String] = []

    func clear() {
        key = nil
        items = []
        ids = []
    }
}

private final class SlashSpaceBox {
    var latest: CGFloat = 198
}

/** The fork offer last worked out, and what it was worked out from. A box: filling it does not redraw the composer. */
private final class ForkDraftMemo {
    struct Key: Equatable {
        let session: String
        let instance: String?
        let revision: UInt64?
        let count: Int
        let last: String?
        let canRun: Bool
        let title: String?
    }
    var key: Key?
    var value: PhoneForkDraft?
}
