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
    @State private var pasteID: UUID?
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
    private func slashReason(_ context: PhoneSlashContext, display: String) -> String? {
        if case let .unavailable(reason) = PhoneSlash.action(display, context: context) { return reason }; return nil
    }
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
        let fileRefs: [PhoneFileMatches.Hit]
        let hasRoundMaterials: Bool
        let memberRound: PhoneMemberMentions.Round?
        let followUpChoices: (primary: PhoneFollowUp, alternate: PhoneFollowUp?)
        let heldBack: String?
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
        let tray = attachments
        let fileRefs = mentionInput.references
        let hasRoundMaterials = !tray.isEmpty || !fileRefs.isEmpty || draft.hasConversationRef || draft.hasCodeQuote
        let memberRound: PhoneMemberMentions.Round? = (gate == nil && !drawerOpen && !draft.hasCodeQuote && draft.slashAction == nil && draft.hasAt)
            ? mentionInput.team?.round(in: draft.raw, hasMaterials: hasRoundMaterials, fileRefs: fileRefs)
            : nil
        let choices = PhoneFollowUp.choices(
            detail: model.detail,
            status: model.currentSummary["status"].string,
            queues: model.canQueueCurrent,
            attached: !tray.isEmpty || pasteID != nil,
            queueAttachments: model.canQueueAttachments,
            nextTurnOnly: model.stoppingCurrent || nextModel != nil || draft.hasConversationRef,
            preferred: followUpOverride ?? followUpDefault
        )
        let followUp = choices.primary
        let isRunning = running
        let heldBack: String? = {
            if let round = memberRound { return round.reason }
            if let issue = draft.lengthIssue { return issue }
            if isRunning, !fileRefs.isEmpty { return "本轮结束后才能发送文件引用" }
            if (followUp == .queue && model.canQueueAttachments) || (followUp == .steer && model.detail["steerAttachments"].bool) { return nil }
            return PhoneAttachments.heldBack(followUp, running: isRunning, count: tray.items.count)
        }()
        let canSend: Bool = {
            guard model.transportReady, dictation.phase == .idle, !sending, pasteID == nil,
                  attachKey.map({ !model.attachLocked($0) }) ?? true else { return false }
            if draft.slashAction != nil {
                if case .open = PhoneSlash.action(draft.display, context: context) { return !slash.composing }
                return false
            }
            if let round = memberRound {
                return round.reason == nil && !model.busy && model.pending.isEmpty && !slash.composing
            }
            return (!draft.trimmed.isEmpty || !tray.isEmpty) && model.canRun && !model.busy && !slash.composing && model.pending.isEmpty
                && (!isRunning || followUp != .none) && heldBack == nil
        }()
        let canSendWithAutoTeam = canSend && !draft.trimmed.isEmpty && !drawerOpen && memberRound == nil && !hasRoundMaterials
            && draft.slashAction == nil && PhoneAutoTeam.supportsTurn(model.snapshot, detail: model.detail, session: draftId)
        let alternate: PhoneFollowUp? = (!draft.trimmed.isEmpty || !tray.isEmpty) && !drawerOpen && memberRound == nil
            && draft.slashAction == nil && fileRefs.isEmpty ? choices.alternate : nil
        let showsStop = isRunning && draft.trimmed.isEmpty && (followUp == .none || heldBack != nil || (tray.isEmpty && pasteID == nil))
        return RenderFrame(
            draft: draft,
            controls: controls,
            context: context,
            mentions: mentionInput,
            menu: menu,
            fileRefs: fileRefs,
            hasRoundMaterials: hasRoundMaterials,
            memberRound: memberRound,
            followUpChoices: choices,
            heldBack: heldBack,
            canSend: canSend,
            canSendWithAutoTeam: canSendWithAutoTeam,
            alternate: alternate,
            showsStop: showsStop
        )
    }

    private var harness: NativeJSON { model.engineInfo(model.currentSummary["harnessId"].string) }
    private var attachKey: String? { draftId.flatMap { model.sessionId == $0 ? $0 : nil } }
    private var attachments: PhoneAttachTray { attachKey.map { model.tray($0) } ?? PhoneAttachTray() }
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
        .onDisappear { pasteID = nil; autoTeamAgents = []; draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); mentionState.clearSearch(); dictation.cancel() }
        .onChange(of: focused) { _, now in
            if now, abs(slashSpaceBox.latest - slashSpace) >= 2 { slashSpace = slashSpaceBox.latest }
        }
        .onChange(of: text) { _, value in
            if (value.hasPrefix("/") || value.contains("@")), abs(slashSpaceBox.latest - slashSpace) >= 2 {
                slashSpace = slashSpaceBox.latest
            }
            slash.changed(value)
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in sendID = nil; pasteID = nil; autoTeamAgents = []; followUpOverride = nil; choosingReference = false; draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel() }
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
            sendID = nil; pasteID = nil; choosingReference = false; nextModel = nil; autoTeamAgents = []; followUpOverride = nil
            draftMemo.clear(); controlsMemo.clear(); specialistsMemo.clear(); slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel()
        }
        .onChange(of: model.selectedHost?.id) { _, _ in nextModel = nil; followUpOverride = nil; dictation.cancel() }
        // A turn that starts takes back 清空上下文, as the web's composer does.
        .onChange(of: running) { _, now in
            if now, let id = draftId { model.clearing.remove(id) }
            if !now { followUpOverride = nil }
        }
        .modifier(AttachSupport(key: attachKey, selection: attachKey.flatMap { model.attachSelection($0) }, harness: harness, source: $attachSource))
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
            if let attachKey, gate == nil {
                AttachmentRows(key: attachKey, selection: model.attachSelection(attachKey))
                if pasteID != nil {
                    ProgressView("正在添加附件…").font(PhoneTheme.caption).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
                if let heldBack = frame.heldBack {
                    Text(heldBack).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
            }
            if let slashReason = slashReason(frame.context, display: frame.draft.display) { Text(slashReason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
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
                Label("\(model.currentComputerName) 不在线，连上后可发送", systemImage: "wifi.slash")
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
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
            if running && !dictation.isActive && gate == nil && !drawerOpen && !frame.showsStop
                && frame.memberRound == nil && frame.draft.slashAction == nil && frame.followUp != .none {
                followUpModeBar(frame)
            }
            if let gate, !editsOffline { gateLine(gate) }
            else if let agent = addressing {
                AgentMentionField(consultation: agent.mentions, editor: slash, owner: agent.owner, text: draftText, focused: $focused,
                    hasMaterial: frame.hasRoundMaterials || frame.draft.hasQuotes,
                    mentions: frame.mentions, maximumHeight: slashSpace) { field(frame) }
            } else { field(frame) }
            if !dictation.isActive && showsChips(controls: frame.controls) { chips(controls: frame.controls) }
        }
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
    private func gateLine(_ words: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: gate == "Mac 不在线" ? "wifi.slash" : gate == Self.closedWindow ? PhoneUnlock.closedWindowSymbol(faceID: faceID) : "laptopcomputer").scaledFont(14).foregroundStyle(PhoneTheme.muted)
            // The gate's words name no computer; the one shown here is the selected one.
            Text(words == "Mac 不在线" ? "\(model.currentComputerName) 不在线" : words).font(.subheadline).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if running && gate != "Mac 不在线" && model.detail["approvals"].array.isEmpty { stopButton(quiet: false) }
        }
        .padding(.leading, 16).padding(.trailing, 8).frame(minHeight: 52)
        .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.lineStrong))
        .padding(.horizontal, 12)
    }
    static let closedWindow = "查看内容后可以回复"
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
        DictationInputSurface(dictation: dictation, focused: $focused) {
            inputMenu(frame).disabled(!model.connected || model.offline)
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
            }
        } action: {
            action(frame)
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
            await pasteImages(providers)
        }
    }
    private func editor(_ frame: RenderFrame) -> some View {
        let display = frame.draft.display, context = frame.context
        let input = LocalTextEditor(text: draftText, placeholder: hint, maximumLines: frame.menu == nil && !frame.mentions.isOpen ? 6 : 3, focused: $focused,
            selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
            mentionMarkers: frame.mentions.markers, commandKeys: slashKeys(frame), onCommand: slashKey,
            suffixHint: slash.hint(display, commands: slashCommands ?? [], enabled: context.bodyOpen && context.canRun && !context.pending),
            onPasteImages: imagePasteHandler, referenceDraft: rawDraft)
        return DictationEditor(state: dictation, empty: display.isEmpty, placeholder: hint) {
            // UIKit's undo history belongs to a single session and unlocked window.
            input.id(draftId).id(model.privateSnapshot.epoch)
        }
    }
    private func pasteImages(_ providers: [NSItemProvider]) async {
        guard pasteID == nil, let key = attachKey, let selection = model.attachSelection(key),
              gate == nil, model.canRun, model.hasContentWindow, model.transportReady else { return }
        guard !model.attachLocked(key) else { model.attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachments.lockedWords; return }
        let id = UUID(), host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch, driver = harness
        pasteID = id
        defer { if pasteID == id { pasteID = nil } }
        let current = { pasteID == id && model.privateSnapshot.accepts(window) && model.acceptsAttachmentIntake(key, selection: selection, host: host, reading: reading) }
        guard current() else { return }
        if model.attachState(key).caps == nil { await model.loadAttachCaps(key, selection: selection, harness: driver, asked: true) }
        guard current() else { return }
        guard let caps = model.attachState(key).caps else {
            model.attachTrays[key, default: PhoneAttachTray()].note = "没能读取这个会话能收的附件，请再粘贴一次。"
            return
        }
        let count = model.tray(key).items.count
        guard count < PhoneAttachments.perMessage else {
            model.attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachments.tooMany; return
        }
        guard caps.any else {
            model.attachTrays[key, default: PhoneAttachTray()].note = caps.reason ?? "当前 Harness 不接收附件。"; return
        }
        let remaining = PhoneAttachments.perMessage - count
        var picked: [PhonePicked] = []
        for (index, provider) in providers.prefix(remaining).enumerated() {
            guard current() else { break }
            picked.append(await pickedMedia(provider, index: index, caps: caps, paste: true))
        }
        let before = model.tray(key).items.count
        guard model.finishAttachmentIntake(key, selection: selection, host: host, reading: reading, window: window, pick: .files(picked.count),
            picked: picked, active: pasteID == id) else { return }
        if providers.count > remaining {
            let tray = model.tray(key), added = max(0, tray.items.count - before)
            let reason = tray.note ?? PhoneAttachments.tooMany
            model.attachTrays[key, default: PhoneAttachTray()].note = "已添加 \(added) 个附件，\(providers.count - added) 个未添加。\(reason)"
        }
    }

    private enum ActionFace: Equatable {
        case stop(quiet: Bool, stopping: Bool)
        case send(sending: Bool)
        case pill(label: String, symbol: String, spoken: String, sending: Bool)

        var isStop: Bool {
            if case .stop = self { return true }
            return false
        }
    }

    /**
     * Send, follow-up (`立即发送` / `排队`), team dispatch (`派给成员`) and Stop share one concentric `Capsule` slot
     * inset `8 pt` inside the `26 pt`-radius composer pill (`26 - 8 = 18 = 36 / 2`), so it never protrudes past the outer curve.
     */
    private func action(_ frame: RenderFrame) -> some View {
        let stop = frame.showsStop
        let roundTarget = frame.memberRound
        let expanded = !stop && (roundTarget != nil || (running && frame.followUp != .none && frame.draft.slashAction == nil))
        let face: ActionFace = {
            if stop {
                return .stop(quiet: drawerOpen, stopping: model.stoppingCurrent)
            }
            if expanded {
                let steer = frame.followUp == .steer
                let label = roundTarget != nil ? "派给成员" : steer ? "立即发送" : "排队"
                let symbol = roundTarget != nil ? "paperplane" : steer ? "arrow.up" : "text.badge.plus"
                let spoken = roundTarget != nil || steer ? label : "排队发送"
                return .pill(label: label, symbol: symbol, spoken: spoken, sending: sending)
            }
            return .send(sending: sending)
        }()
        let stopContext = stop ? model.currentStopContext : nil
        // Keep stop visually steady during brief sub-second Relay transport recovery while still gating actual requests on transportReady.
        let enabled = stop
            ? stopContext != nil && !sending && !model.stoppingCurrent && model.connected && !model.offline
            : frame.canSend
        let ink: Color = switch face {
        case let .stop(quiet, _): quiet ? PhoneTheme.ink2 : PhoneTheme.canvas
        case let .send(isSending), let .pill(_, _, _, isSending):
            isSending ? PhoneTheme.ink2 : frame.canSend ? Color.white : PhoneTheme.faint
        }
        let fill: Color = switch face {
        case let .stop(quiet, _): quiet ? PhoneTheme.bubble : PhoneTheme.ink
        case let .send(isSending), let .pill(_, _, _, isSending):
            isSending ? PhoneTheme.bubble : frame.canSend ? PhoneTheme.accent : PhoneTheme.bubble
        }
        let spoken: String = switch face {
        case let .stop(_, stopping): stopping ? "正在停止这一轮" : "停止这一轮"
        case .send: "发送消息"
        case let .pill(_, _, label, _): label
        }
        let capsule = Capsule(style: .continuous)
        let insetCapsule = capsule.inset(by: 4)
        return Button {
            if stop { stopTapped(stopContext) }
            else if let roundTarget { dispatch(roundTarget) }
            else { send() }
        } label: {
            Group {
                switch face {
                case let .pill(label, symbol, _, isSending):
                    HStack(spacing: 5) {
                        if isSending {
                            ProgressView().controlSize(.small).tint(ink)
                        } else {
                            Image(systemName: symbol)
                                .scaledFont(12.5, weight: .bold, relativeTo: .footnote)
                                .accessibilityHidden(true)
                        }
                        Text(label)
                            .scaledFont(14, weight: .semibold, relativeTo: .subheadline)
                            .lineLimit(1)
                    }
                    .foregroundStyle(ink)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                    .padding(.leading, 11)
                    .padding(.trailing, 13)
                    .frame(minWidth: round, minHeight: round)
                    .fixedSize(horizontal: true, vertical: false)
                case let .stop(_, stopping):
                    ZStack {
                        if stopping {
                            ProgressView().controlSize(.small).tint(ink)
                        } else {
                            Image(systemName: "stop.fill")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(ink)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                        }
                    }
                    .frame(width: round, height: round)
                    .transaction { $0.animation = nil }
                case let .send(isSending):
                    ZStack {
                        if isSending {
                            ProgressView().controlSize(.small).tint(ink)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.semibold))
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
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: face.isStop)
        .modifier(FollowUpContextMenu(alternate: expanded ? frame.alternate : nil, enabled: frame.canSend) { choice in
            send(as: choice)
        })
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
        guard override == nil || override == live.alternate else { return }
        guard let target = draftId, model.sessionId == target, gate == nil, live.canSend else { return }
        if let round = live.memberRound { dispatch(round); return }
        sendTaps += 1
        dictation.cancel()
        switch PhoneSlash.action(live.draft.display, context: live.context) {
        case .text: break
        case .unavailable: return
        case let .open(action, _):
            let draft = PhoneInputReferences(live.draft.raw, collapseQuotes: true)
            guard let words = draft.readableText(in: NSRange(location: 0, length: draft.display.utf16.count)),
                  let request = PhoneSlash.actionOf(words) else { return }
            runSlash(action, argument: request.argument)
            return
        }
        let input = live.draft.raw, next = override ?? live.followUp
        let queue = running && next == .queue, steer = running && next == .steer
        // The send's target is fixed now: after waiting for uploads it goes to this session or nowhere.
        let chosen = nextModel, key = attachKey, refs = live.fileRefs
        let specialists = autoTeam ? autoTeamAgents : []
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        let submission = UUID()
        sendID = submission
        Task {
            var lockedTray: String?
            defer {
                if let lockedTray { model.endAttachmentSend(lockedTray, owner: submission) }
                if sendID == submission { sendID = nil }
            }
            guard sendID == submission, model.generation == host, model.contentGeneration == reading, model.sessionId == target else { return }
            let failures = model.writeFailures
            var ids: [String] = []
            if let key, !model.tray(key).isEmpty || model.attachPreparingCount(key) > 0 {
                lockedTray = key
                let ready = await model.attachmentsToSend(key, target: target, owner: submission)
                guard sendID == submission, model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window),
                      model.sessionId == target, case let .success(value) = ready else { return }
                ids = value
            }
            let sent = await model.send(text: input, queue: queue, steer: steer, nextModel: chosen, attachments: ids, fileRefs: refs,
                                        target: .some(target), takingDraft: true, autoTeam: autoTeam, autoTeamAgents: specialists,
                                        autoTeamEdits: autoTeamEdits)
            if !sent, model.writeFailures != failures { model.feel(.error) }
            if sent, sendID == submission {
                mentionState.clear(); if let id = draftId { model.clearHeldMentions(for: id) }; autoTeamAgents = []; followUpOverride = nil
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
        if key == "\r", option.kind == .action { send() }
        else if key == "\r", option.kind == .command, option.inputHint == nil, !running { send() }
    }
    private func runSlash(_ action: PhoneSlashAction, argument: String) {
        guard !slash.composing, let id = draftId, id == model.sessionId, !slashContext.pending else { return }
        switch action {
        case .clear: if !model.openClearing { model.toggleClearing(id) }
        case .new:
            if person { guard let newTopic else { return }; newTopic(argument) }
            else {
                let harnessId = model.currentSummary["harnessId"].string, workspaceId = model.currentSummary["workspaceId"].string
                let service = PhoneStart.newSessionModel(model.snapshot["catalog"], harnessId: harnessId, workspaceId: workspaceId)
                model.openNewSession(choice: PhoneStartChoice(harnessId: harnessId, workspaceId: workspaceId, model: service),
                    prompt: argument.isEmpty ? nil : argument)
            }
        case .fork:
            guard let draft = forkDraft else { return }
            slashStart = SlashStartDraft(choice: draft.choice(model.snapshot["catalog"], source: model.currentSummary),
                prompt: argument.isEmpty ? PhoneForkDraft.prompt : argument, fork: draft)
        case .model, .think, .permissions:
            slashControl = SlashControlRequest(action: action, sessionId: id, query: argument, host: model.generation, content: model.privateSnapshot.epoch)
        case .changes:
            PhoneKeyboard.dismiss()
            guard openChanges?() == true else { return }
        case .btw: return
        }
        text = ""; slash.clear()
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
                Label("本轮暂不支持中途引导 · 发送后排到下一轮", systemImage: "text.badge.plus")
                    .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                Spacer(minLength: 0)
            } else if frame.followUp == .steer {
                Label("将直接引导当前运行中的这一轮", systemImage: "arrow.up")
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
                Text(title).font(.caption.weight(active ? .semibold : .medium))
            }
            .foregroundStyle(active ? PhoneTheme.canvas : PhoneTheme.ink2)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(active ? PhoneTheme.ink : PhoneTheme.raised, in: Capsule())
            .overlay(Capsule().strokeBorder(active ? Color.clear : PhoneTheme.line))
            .fixedSize(horizontal: true, vertical: false)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? [.isSelected] : [])
    }

    private func chip<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content().font(.subheadline).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 12).frame(height: 32)
            .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.line))
            .frame(minHeight: 44).contentShape(Rectangle())
            .transaction { $0.animation = nil }
    }
}

private struct FollowUpContextMenu: ViewModifier {
    let alternate: PhoneFollowUp?
    let enabled: Bool
    let send: (PhoneFollowUp?) -> Void

    func body(content: Content) -> some View {
        if let alternate, enabled {
            content.contextMenu {
                Button("立即发送", systemImage: "arrow.up") { send(alternate == .steer ? alternate : nil) }
                Button("排到下一轮", systemImage: "text.badge.plus") { send(alternate == .queue ? alternate : nil) }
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
            RoundedRectangle(cornerRadius: 26, style: .continuous)
                .fill(PhoneTheme.raised)
                .shadow(color: colorScheme == .dark ? .clear : .black.opacity(0.06), radius: 8, y: 2)
        }
        .overlay { RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(PhoneTheme.lineStrong).allowsHitTesting(false) }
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
        return PendingWriteCard(
            title: PhonePending.words(pending),
            detail: canRetry ? "未收到电脑回执，重试沿用同一请求" : nil
        ) {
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
        // A new topic's start is retried on its own page or the list, never into this conversation.
        if canRetry {
            Button("重试这次提交") { Task { if PhoneHistory.isImport(pending) { await model.retryPending(pending) } else { await model.submit(pending) } } }
                .buttonStyle(PendingWritePillButtonStyle(emphasis: .primary)).disabled(model.busy || !model.transportReady)
        }
        if showsAbandonWrite {
            AbandonSessionWrite(pending: pending)
        }
        if showsAbandonPrompt {
            Button("放弃这次提交") { Task { await abandon(pending) } }
                .buttonStyle(PendingWritePillButtonStyle(emphasis: .secondary)).disabled(model.busy)
            InfoHint(text: PromptComposer.abandonHint)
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
        let slashAction: (action: PhoneSlashAction, argument: String)?
        let lengthIssue: String?
    }
    private var cached: Snapshot?

    func resolve(_ raw: String) -> Snapshot {
        if let cached, cached.raw.utf8.elementsEqual(raw.utf8) { return cached }
        let references = PhoneInputReferences(raw, collapseQuotes: true)
        let display = references.display
        let slashAction = PhoneSlash.actionOf(display)
        let snapshot = Snapshot(
            raw: raw,
            display: display,
            trimmed: phonePromptTrim(display),
            hasQuotes: !references.quotes.isEmpty,
            hasCodeQuote: PhoneSideQuestions.firstChatQuoteLine(raw) != nil,
            hasConversationRef: raw.contains("[conversation-ref:"),
            hasAt: display.utf8.contains(0x40),
            slashAction: slashAction,
            lengthIssue: slashAction == nil ? PhoneConversation.promptLengthIssue(raw) : nil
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
