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
    private var rawDraft: Binding<String> {
        let opening = drafts.opening, window = model.privateSnapshot.epoch, id = draftId
        func visible() -> Bool {
            drafts.opening == opening && model.sessionId == id && model.hasContentWindow && model.privateSnapshot.accepts(window)
        }
        return Binding(get: { drafts.text(for: id, visible: visible()) },
            set: { drafts.set($0, for: id, opening: opening, permitted: visible()) })
    }
    private var draftText: Binding<String> {
        let raw = rawDraft
        return Binding(get: { PhoneInputReferences(raw.wrappedValue, collapseQuotes: true).display },
            set: { raw.wrappedValue = PhoneInputReferences(raw.wrappedValue, collapseQuotes: true).restore($0) })
    }
    private var text: String {
        get { draftText.wrappedValue }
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
    @State private var forkMemo = ForkDraftMemo()
    /** Felt as a light tap; a decision or failure is felt only once the Host has answered (`PhoneModel.actionFeedback`). */
    @State private var sendTaps = 0
    @State private var stopTaps = 0
    private var slashCommands: [NativeJSON]? {
        guard model.detail["summary"]["id"].string == draftId, case let .array(commands) = model.detail["commands"] else { return nil }
        return commands
    }
    private var slashContext: PhoneSlashContext {
        var value = PhoneSlashContext(bodyOpen: draftId != nil && gate == nil && rejecting == nil && !drawerOpen
            && model.verifiedUntil.map { $0 > Date() } == true && model.detail["summary"]["id"].string == draftId, canRun: model.canRun, harness: harness)
        value.pending = !model.pending.isEmpty || model.busy || sending; value.running = running; value.session = draftId != nil
        value.firstTurn = person && !model.detail["messages"].array.contains { $0["role"].string == "user" }
        value.harnessId = model.currentSummary["harnessId"].string; value.projectId = model.currentSummary["workspaceId"].string
        if !person || newTopic != nil { value.actions.insert(.new) }
        if model.detail["clearContext"].bool || model.openClearing { value.actions.insert(.clear) }
        if forkDraft != nil { value.actions.insert(.fork) } else { value.actionReasons[.fork] = "还没有可分叉的回复" }
        if controls.contains(where: { $0.kind == .model }) || PhoneStart.usesServices(harness) && !PhoneStart.models(model.snapshot["catalog"]).isEmpty { value.actions.insert(.model) }
        if controls.contains(where: { $0.kind == .thinking }) { value.actions.insert(.think) } else { value.actionReasons[.think] = "这个模型没有思考档位" }
        if controls.contains(where: { $0.kind == .permission }) { value.actions.insert(.permissions) }
        if openChanges != nil, value.projectId != nil, PhoneReview.readsTurns(model.snapshot) { value.actions.insert(.changes) }
        return value
    }
    private var addressing: AgentFrame? {
        guard let agent, rejecting == nil, !drawerOpen, gate == nil, PhoneAgentMentions.supports(model.snapshot, owner: agent.owner) else { return nil }
        return agent
    }
    private var mentions: MentionComposer { mentions(slashContext) }
    /** The render path works out `slashContext` once and hands it down; actions read it afresh when they run. */
    private func mentions(_ context: PhoneSlashContext) -> MentionComposer {
        let scope = draftId.map(PhoneMentionScope.session)
        return MentionComposer(model: model, state: mentionState, editor: slash, text: draftText,
            context: MentionContext(model, scope: scope, owner: draftId),
            enabled: focused && slashSpace >= 44 && context.bodyOpen && !context.pending, sourceText: rawDraft.wrappedValue,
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
    private var slashMenu: PhoneSlashMenu? { slashMenu(slashContext) }
    private func slashMenu(_ context: PhoneSlashContext) -> PhoneSlashMenu? {
        slashSpace < 44 ? nil : slash.menu(text, commands: slashCommands, context: context, focused: focused)
    }
    private var slashRead: SlashReadKey { SlashReadKey(model: model, enabled: focused && slashContext.bodyOpen, retry: slash.retry) }
    private func slashReason(_ context: PhoneSlashContext) -> String? {
        guard rejecting == nil else { return nil }
        if case let .unavailable(reason) = PhoneSlash.action(text, context: context) { return reason }; return nil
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
    private var harness: NativeJSON { model.engineInfo(model.currentSummary["harnessId"].string) }
    private var attachKey: String? { draftId.flatMap { model.sessionId == $0 ? $0 : nil } }
    private var attachments: PhoneAttachTray { attachKey.map { model.tray($0) } ?? PhoneAttachTray() }
    private var hasCodeQuote: Bool { PhoneSideQuestions.firstChatQuoteLine(rawDraft.wrappedValue) != nil }
    private var hasRoundMaterials: Bool {
        !attachments.isEmpty || !mentions.references.isEmpty || rawDraft.wrappedValue.contains("[conversation-ref:") || hasCodeQuote
    }
    private var memberRound: PhoneMemberMentions.Round? {
        guard gate == nil, !drawerOpen, !hasCodeQuote, PhoneSlash.actionOf(text) == nil, text.contains("@") else { return nil }
        return mentions.team?.round(in: rawDraft.wrappedValue, hasMaterials: hasRoundMaterials, fileRefs: mentions.references)
    }
    private var heldBack: String? {
        if let round = memberRound { return round.reason }
        if rejecting == nil, PhoneSlash.actionOf(text) == nil, let issue = PhoneConversation.promptLengthIssue(rawDraft.wrappedValue) { return issue }
        if rejecting == nil, running, !mentions.references.isEmpty { return "本轮结束后才能发送文件引用" }
        if followUp == .queue && model.canQueueAttachments || followUp == .steer && model.detail["steerAttachments"].bool { return nil }
        return PhoneAttachments.heldBack(followUp, running: running && rejecting == nil, count: attachments.items.count)
    }
    private var running: Bool { ["running", "waiting-approval"].contains(model.currentSummary["status"].string ?? "") }
    /** The drawer above already holds the answers, stop among them where it cannot be allowed. */
    private var drawerOpen: Bool { !model.detail["approvals"].array.isEmpty || !model.detail["questions"].array.isEmpty }
    private var trimmed: String { phonePromptTrim(text) }
    private var rejecting: String? {
        // A question's drawer covers any approval, and typing answers what is on screen.
        guard model.engineInfo(model.currentSummary["harnessId"].string)["capabilities"]["permission"]["rejectionNote"].bool,
              model.detail["questions"].array.isEmpty, let approval = model.detail["approvals"].array.first,
              !hasCodeQuote else { return nil }
        return approval["id"].string
    }
    private var hint: String { rejecting != nil ? "输入内容会拒绝并告诉 Agent 改做什么" : placeholder ?? "回复 " + engine + "…" }
    private var rejectionDraft: String { PhoneInputReferences.withoutGrants(PhoneSideQuestions.withoutAnswers(rawDraft.wrappedValue)) }
    private var noteTooLong: Bool { rejecting != nil && PhoneConversation.rejectionNoteTooLong(rejectionDraft) }
    private var followUpChoices: (primary: PhoneFollowUp, alternate: PhoneFollowUp?) {
        PhoneFollowUp.choices(detail: model.detail, status: model.currentSummary["status"].string, queues: model.canQueueCurrent,
            attached: !attachments.isEmpty || pasteID != nil, queueAttachments: model.canQueueAttachments,
            nextTurnOnly: model.stoppingCurrent || nextModel != nil || rawDraft.wrappedValue.contains("[conversation-ref:"), preferred: followUpDefault)
    }
    private var followUp: PhoneFollowUp { followUpChoices.primary }
    private var controls: [PhoneConfigControl] {
        guard model.sessionId != nil, model.detail["summary"]["id"].string == model.sessionId else { return [] }
        return PhoneSessionConfig.controls(model.detail, harness: model.engineInfo(model.currentSummary["harnessId"].string))
    }
    private var canSend: Bool {
        guard model.transportReady, dictation.phase == .idle, !sending, pasteID == nil, attachKey.map({ !model.attachLocked($0) }) ?? true else { return false }
        if rejecting == nil, PhoneSlash.actionOf(text) != nil {
            if case .open = PhoneSlash.action(text, context: slashContext) { return !slash.composing }; return false
        }
        if let round = memberRound { return round.reason == nil && !model.busy && model.pending.isEmpty && !slash.composing }
        let attached = !attachments.isEmpty && rejecting == nil
        let words = rejecting == nil ? trimmed : phonePromptTrim(rejectionDraft)
        return (!words.isEmpty || attached) && model.canRun && !model.busy && !slash.composing && model.pending.isEmpty && !noteTooLong
            && (!running || rejecting != nil || followUp != .none) && heldBack == nil
    }
    private var canDictate: Bool {
        (gate == nil && model.canRun || editsOffline) && rejecting == nil && !drawerOpen && model.hasContentWindow
            && !sending && !slash.composing && !choosingReference && slashControl == nil && slashStart == nil && attachSource == nil
    }
    private var canSendWithAutoTeam: Bool {
        canSend && !trimmed.isEmpty && rejecting == nil && !drawerOpen && memberRound == nil && !hasRoundMaterials
            && PhoneSlash.actionOf(text) == nil && PhoneAutoTeam.supportsTurn(model.snapshot, detail: model.detail, session: draftId)
    }
    private var autoTeamSpecialists: [PhoneAutoTeam.Specialist] {
        let summary = model.detail["summary"]
        let owner = PhoneAgentChat.owner(summary)
        return PhoneAutoTeam.specialists(model.snapshot, privateLead: owner != nil || summary["agentPrivate"].bool, owner: owner)
    }
    private var consultationID: UUID? {
        guard let side, side.session == draftId, let form = side.editor?.form,
              form.anchor["kind"].string == "session" else { return nil }
        return form.id
    }

    var body: some View {
        Group {
            if consultationID != nil {
                CodeSideQuestionInline { $0["kind"].string == "session" }.padding(.horizontal, 12)
            } else { primaryComposer }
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
        .onDisappear { pasteID = nil; autoTeamAgents = []; slash.clear(); mentionState.clearSearch(); dictation.cancel() }
        .onChange(of: text) { _, value in slash.changed(value) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in sendID = nil; pasteID = nil; autoTeamAgents = []; choosingReference = false; slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel() }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: mentions.context) { _, _ in mentionState.clearSearch() }
        .onChange(of: autoTeamSpecialists.map(\.id)) { _, ids in autoTeamAgents.removeAll { !ids.contains($0) } }
        .task(id: slashRead) { await slash.load(model, key: slashRead) }
        .modifier(ConversationReferenceSheet(isPresented: $choosingReference, target: draftId) { id, request in
            await model.submit(request, whileCurrent: { model.sessionId == id && model.hasContentWindow && model.detail["canReferenceConversation"].bool })
        })
        .sheet(item: $slashControl) { SlashControlSheet(request: $0, nextModel: $nextModel) }
        .sheet(item: $slashStart) { NewSessionSheet(fork: $0.fork, initialChoice: $0.choice, initialPrompt: $0.prompt).presentationCornerRadius(28) }
        // An iPad keeps this composer while the session beside the list changes.
        .onChange(of: draftId) { _, _ in
            sendID = nil; pasteID = nil; choosingReference = false; nextModel = nil; autoTeamAgents = []
            slash.clear(); slashControl = nil; slashStart = nil; dictation.cancel()
        }
        .onChange(of: model.selectedHost?.id) { _, _ in nextModel = nil; dictation.cancel() }
        // A turn that starts takes back 清空上下文, as the web's composer does.
        .onChange(of: running) { _, now in if now, let id = draftId { model.clearing.remove(id) } }
        .modifier(AttachSupport(key: attachKey, selection: attachKey.flatMap { model.attachSelection($0) }, harness: harness, source: $attachSource))
    }
    private var primaryComposer: some View {
        let context = slashContext, mentionInput = mentions(context), menu = slashMenu(context)
        return VStack(spacing: 8) {
            ForEach(model.writesAwaitingConfirmation.filter { agent == nil || PhoneAgentMentions.owner(of: $0) != agent?.owner }, id: \.requestId) { pending in
                HStack {
                    Label(PhonePending.words(pending), systemImage: "clock").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    Spacer()
                    // A new topic's start is retried on its own page or the list, never into this conversation.
                    if PhonePending.retried(pending, at: draftId.map { .session($0) } ?? .list) {
                        Button("重试这次提交") { Task { if PhoneHistory.isImport(pending) { await model.retryPending(pending) } else { await model.submit(pending) } } }
                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.transportReady)
                    }
                    if PhoneTeamControl(pending) != nil
                        || ((pending.teamRound != nil || PhoneQueueControl(pending) != nil) && draftId != nil && PhonePending.kind(pending) == .session(id: draftId!)) {
                        AbandonSessionWrite(pending: pending)
                    }
                    if PhonePending.prompt(pending) != nil, let draftId, PhonePending.kind(pending) == .session(id: draftId) {
                        Button("放弃这次提交") { Task { await abandon(pending) } }
                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy)
                        InfoHint(text: PromptComposer.abandonHint)
                    }
                }.padding(.horizontal, 16)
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
                if let heldBack {
                    Text(heldBack).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                }
            }
            if noteTooLong {
                Text("告诉 Agent 的话最多 \(PhoneConversation.rejectionNoteLimit) 个字").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
            }
            if let slashReason = slashReason(context) { Text(slashReason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
            if !dictation.isActive && addressing == nil { MentionSuggestions(input: mentionInput, maximumHeight: slashSpace).padding(.horizontal, 12) }
            if !dictation.isActive, let menu {
                SlashSuggestions(menu: menu, active: slash.active(menu, text: text), engine: engine,
                    mark: model.engineMark(model.currentSummary["harnessId"].string), loading: slash.loading, failure: slash.failure,
                    maximumHeight: slashSpace, retry: { slash.retry += 1 }, choose: { slash.complete(menu, option: $0, text: draftText, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) })
                    .padding(.horizontal, 12)
            }
            if let draftId {
                CodexTeamView(sessionId: draftId)
            }
            if editsOffline && model.offline {
                Label("Mac 不在线，连上后可发送", systemImage: "wifi.slash")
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
            if let gate, !editsOffline { gateLine(gate) }
            else if let agent = addressing {
                AgentMentionField(consultation: agent.mentions, editor: slash, owner: agent.owner, text: draftText, focused: $focused,
                    hasMaterial: hasRoundMaterials || !PhoneInputReferences(rawDraft.wrappedValue, collapseQuotes: true).quotes.isEmpty,
                    mentions: mentionInput, maximumHeight: slashSpace) { field(context, mentions: mentionInput, menu: menu) }
            } else { field(context, mentions: mentionInput, menu: menu) }
            if !dictation.isActive && showsChips { chips }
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
            Text(words).font(.subheadline).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if running && gate != "Mac 不在线" && model.detail["approvals"].array.isEmpty { stopButton(quiet: false) }
        }
        .padding(.leading, 16).padding(.trailing, 8).frame(minHeight: 52)
        .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.lineStrong))
        .padding(.horizontal, 12)
    }
    static let closedWindow = "查看内容后可以回复"
    private func inputMenu(_ context: PhoneSlashContext) -> some View {
        ComposerMenu(key: attachKey, harness: harness, selection: attachKey.flatMap { model.attachSelection($0) }, source: $attachSource) {
            if model.detail["canReferenceConversation"].bool && model.canRun && model.hasContentWindow {
                Button("引用会话", systemImage: "text.bubble") { choosingReference = true }
            }
            if addressing != nil, model.canRun {
                AgentMentionMenuItem(editor: slash, text: draftText, focused: $focused)
            }
            if let alternate {
                Button(alternate == .queue ? "排到下一轮" : "立即发送", systemImage: alternate == .queue ? "text.badge.plus" : "arrow.up") {
                    send(as: alternate)
                }.disabled(!canSend)
            }
            if PhoneAutoTeam.supportsTurn(model.snapshot, detail: model.detail, session: draftId) {
                AutoTeamComposerAction(available: autoTeamSpecialists, canSend: canSendWithAutoTeam,
                    canAllowEdits: PhoneAutoTeam.allowsEdits(model.snapshot), chosen: $autoTeamAgents) { edits in
                    send(autoTeam: true, autoTeamEdits: edits)
                }
            }
            SlashMenuItem(slash: slash, text: draftText, focused: $focused, context: context)
            DictationLanguageMenu()
        }
    }
    private func field(_ context: PhoneSlashContext, mentions: MentionComposer, menu: PhoneSlashMenu?) -> some View {
        DictationInputSurface(dictation: dictation, focused: $focused) {
            if rejecting == nil { inputMenu(context).disabled(!model.transportReady) }
        } editor: {
            editor(context, mentions: mentions, menu: menu).padding(.leading, rejecting == nil ? 0 : 12)
        } microphone: {
            if rejecting == nil, !drawerOpen, (model.canRun || editsOffline) && model.hasContentWindow {
                let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch, target = draftId
                DictationControl(state: dictation, draft: draftText, selection: { focused ? slash.selection : nil },
                    selectionRequest: $slash.selectionRequest, enabled: canDictate) {
                    canDictate && model.generation == host && model.contentGeneration == reading
                        && model.privateSnapshot.accepts(opening) && model.sessionId == target
                }
            }
        } action: {
            action
        }
        .background(GeometryReader { proxy in
            Color.clear.onChange(of: proxy.frame(in: .global).minY, initial: true) { _, value in
                let next = max(0, (value - proxy.safeAreaInsets.top - 12).rounded())
                if abs(next - slashSpace) >= 2 { slashSpace = next }
            }
        })
    }
    private var imagePasteHandler: (@MainActor ([NSItemProvider]) async -> Void)? {
        guard let key = attachKey, rejecting == nil, gate == nil else { return nil }
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window), model.sessionId == key else { return }
            await pasteImages(providers)
        }
    }
    private func editor(_ context: PhoneSlashContext, mentions: MentionComposer, menu: PhoneSlashMenu?) -> some View {
        let input = LocalTextEditor(text: draftText, placeholder: hint, maximumLines: menu == nil && !mentions.isOpen ? 6 : 3, focused: $focused,
            selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
            mentionMarkers: mentions.markers, commandKeys: slashKeys(mentions: mentions, menu: menu), onCommand: slashKey,
            suffixHint: slash.hint(text, commands: slashCommands ?? [], enabled: context.bodyOpen && context.canRun && !context.pending),
            onPasteImages: imagePasteHandler, referenceDraft: rawDraft)
        return DictationEditor(state: dictation, empty: text.isEmpty, placeholder: hint) {
            // UIKit's undo history belongs to a single session and unlocked window.
            input.id(draftId).id(model.privateSnapshot.epoch)
        }
    }
    private func pasteImages(_ providers: [NSItemProvider]) async {
        guard pasteID == nil, let key = attachKey, let selection = model.attachSelection(key),
              gate == nil, rejecting == nil, model.canRun, model.hasContentWindow, model.transportReady else { return }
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
    private var showsStop: Bool {
        running && trimmed.isEmpty && (rejecting != nil || followUp == .none || heldBack != nil || (attachments.isEmpty && pasteID == nil))
    }

    /** Stop remains the primary action only while there is nothing this phone can send to the next turn. */
    @ViewBuilder private var action: some View {
        let stop = showsStop
        if !stop && (memberRound != nil || (running && rejecting == nil && followUp != .none && PhoneSlash.actionOf(text) == nil)) {
            let round = memberRound, steer = followUp == .steer
            let label = round != nil ? "派给成员" : steer ? "立即发送" : "排队"
            let symbol = round != nil ? "paperplane" : steer ? "arrow.up" : "text.badge.plus"
            Button { if let round { dispatch(round) } else { send() } } label: {
                Label(label, systemImage: symbol)
            }.buttonStyle(PhoneActionStyle(.primary)).disabled(!canSend).accessibilityLabel(round != nil || steer ? label : "排队发送")
                .contextMenu {
                    if let alternate {
                        Button("立即发送", systemImage: "arrow.up") { send(as: alternate == .steer ? alternate : nil) }
                        Button("排到下一轮", systemImage: "text.badge.plus") { send(as: alternate == .queue ? alternate : nil) }
                    }
                }
        } else if !stop && rejecting != nil {
            Button("拒绝并发送说明") { send() }
                .buttonStyle(PhoneActionStyle(.secondary)).disabled(!canSend)
        } else {
            sendOrStop(stop: stop)
        }
    }
    /** Send and stop are one round button whose symbol is replaced, so the swap reads as the same control turning. */
    private func sendOrStop(stop: Bool) -> some View {
        let quiet = drawerOpen, context = stop ? model.currentStopContext : nil
        let enabled = stop ? context != nil && !sending && !model.stoppingCurrent && model.transportReady : canSend
        let ink = stop ? (quiet ? PhoneTheme.ink2 : PhoneTheme.canvas) : canSend ? Color.white : PhoneTheme.faint
        let fill = stop ? (quiet ? PhoneTheme.bubble : PhoneTheme.ink) : canSend ? PhoneTheme.accent : PhoneTheme.bubble
        return Button { if stop { stopTapped(context) } else { send() } } label: {
            ZStack {
                if stop && model.stoppingCurrent { ProgressView().controlSize(.small).tint(ink) }
                else {
                    Image(systemName: stop ? "stop.fill" : "arrow.up")
                        .font(stop ? .subheadline.weight(.medium) : .subheadline.weight(.semibold)).foregroundStyle(ink)
                        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                }
            }.frame(width: round, height: round).background(fill, in: Circle())
                .frame(width: round + 8, height: round + 8).contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(!enabled)
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: stop)
            .accessibilityLabel(stop ? (model.stoppingCurrent ? "正在停止这一轮" : "停止这一轮") : "发送消息")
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
                }.frame(width: round, height: round).background(quiet ? PhoneTheme.bubble : PhoneTheme.ink, in: Circle())
                    .frame(width: round + 8, height: round + 8).contentShape(Rectangle())
            }
        }.buttonStyle(.plain).disabled(context == nil || sending || model.stoppingCurrent || !model.transportReady)
            .accessibilityLabel(named
                ? (model.stoppingCurrent ? "正在停止运行" : "停止运行")
                : (model.stoppingCurrent ? "正在停止这一轮" : "停止这一轮"))
    }
    private func dispatch(_ round: PhoneMemberMentions.Round) {
        guard let target = draftId, round == memberRound, round.reason == nil, canSend else { return }
        sendTaps += 1
        dictation.cancel()
        let input = rawDraft.wrappedValue, submission = UUID(), context = mentions.context, materials = hasRoundMaterials
        sendID = submission
        Task {
            defer { if sendID == submission { sendID = nil } }
            guard sendID == submission, mentions.context == context, model.sessionId == target else { return }
            _ = await model.sendTeamRound(round, draft: input, session: target, hasMaterials: materials)
        }
    }
    private var alternate: PhoneFollowUp? {
        guard !trimmed.isEmpty || !attachments.isEmpty, !drawerOpen, memberRound == nil, PhoneSlash.actionOf(text) == nil,
              mentions.references.isEmpty else { return nil }
        return followUpChoices.alternate
    }
    private func send(as override: PhoneFollowUp? = nil, autoTeam: Bool = false, autoTeamEdits: Bool = false) {
        guard !autoTeam || canSendWithAutoTeam else { return }
        guard override == nil || override == alternate else { return }
        guard let target = draftId, model.sessionId == target, gate == nil, canSend else { return }
        if let round = memberRound { dispatch(round); return }
        sendTaps += 1
        dictation.cancel()
        if rejecting == nil {
            switch PhoneSlash.action(text, context: slashContext) {
            case .text: break
            case .unavailable: return
            case let .open(action, _):
                let draft = PhoneInputReferences(rawDraft.wrappedValue, collapseQuotes: true)
                guard let words = draft.readableText(in: NSRange(location: 0, length: draft.display.utf16.count)),
                      let request = PhoneSlash.actionOf(words) else { return }
                runSlash(action, argument: request.argument)
                return
            }
        }
        let input = rawDraft.wrappedValue, reject = rejecting, next = override ?? followUp
        let reason = reject == nil ? "" : rejectionDraft
        let queue = running && reject == nil && next == .queue, steer = running && reject == nil && next == .steer
        // The send's target is fixed now: after waiting for uploads it goes to this session or nowhere.
        let chosen = nextModel, key = attachKey, refs = mentions.references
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
            let sent: Bool, failures = model.writeFailures, receipts = model.writeReceipts
            if let reject {
                sent = await model.mutate(.post, path: PhoneModel.approvalPath(reject), fields: ["decision": .string("reject"), "note": .string(reason)])
                if sent, model.writeReceipts != receipts { model.feel(.warning) }
            }
            else {
                var ids: [String] = []
                if let key, !model.tray(key).isEmpty {
                    lockedTray = key
                    let ready = await model.attachmentsToSend(key, target: target, owner: submission)
                    guard sendID == submission, model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window),
                          model.sessionId == target, case let .success(value) = ready else { return }
                    ids = value
                }
                sent = await model.send(text: input, queue: queue, steer: steer, nextModel: chosen, attachments: ids, fileRefs: refs,
                                        target: .some(target), takingDraft: true, autoTeam: autoTeam, autoTeamAgents: specialists,
                                        autoTeamEdits: autoTeamEdits)
            }
            if !sent, model.writeFailures != failures { model.feel(.error) }
            if reject == nil, sent, sendID == submission {
                mentionState.clear(); if let id = draftId { model.clearHeldMentions(for: id) }; autoTeamAgents = []
            }
            if reject != nil, sent, sendID == submission, model.generation == host, model.contentGeneration == reading, model.sessionId == target, rawDraft.wrappedValue == input {
                rawDraft.wrappedValue = ""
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
    private func slashKeys(mentions: MentionComposer, menu: PhoneSlashMenu?) -> [String] {
        var keys = mentions.keys
        if canSend && !mentions.isOpen && menu == nil {
            keys.append("submit")
            if alternate != nil { keys.append("alternateSubmit") }
        }
        guard let menu else {
            // ↑ in an empty input brings back the last message sent, to send again or change.
            if text.isEmpty, !mentions.isOpen, lastSent != nil { keys.append(UIKeyCommand.inputUpArrow) }
            return keys
        }
        keys.append(UIKeyCommand.inputEscape)
        if menu.options.contains(where: { $0.unavailable == nil }) { keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow] }
        if slash.active(menu, text: text) != nil { keys += ["\t", "\r"] }
        return keys
    }
    private func slashKey(_ key: String) {
        guard !slash.composing else { return }
        if mentions.handle(key) { return }
        if key == "submit" || key == "alternateSubmit" {
            guard canSend, !mentions.isOpen, slashMenu == nil else { return }
            if key == "submit" { send() } else if let alternate { send(as: alternate) }
            return
        }
        guard let menu = slashMenu else {
            if key == UIKeyCommand.inputUpArrow, text.isEmpty, let lastSent {
                text = lastSent
                slash.selectionRequest = EditorSelectionRequest(text: text, range: NSRange(location: (text as NSString).length, length: 0))
            }
            return
        }
        if key == UIKeyCommand.inputEscape { slash.dismiss(text); return }
        if key == UIKeyCommand.inputUpArrow || key == UIKeyCommand.inputDownArrow { slash.move(menu, text: text, down: key == UIKeyCommand.inputDownArrow); return }
        guard let selected = slash.active(menu, text: text), menu.options.indices.contains(selected) else { return }
        let option = menu.options[selected]
        guard slash.complete(menu, option: option, text: draftText, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) else { return }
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
    private var showsChips: Bool {
        guard !person && gate == nil && model.sessionId != nil else { return false }
        let hasModelChip = !PhoneStart.models(model.snapshot["catalog"]).isEmpty && PhoneStart.usesServices(harness)
        return !controls.isEmpty || (focused && hasModelChip)
    }
    /** One scrolling row above the keyboard. The built-in engine takes a model for each message; the Host offers no other choice before a send. */
    private var chips: some View {
        let summary = model.currentSummary, models = PhoneStart.models(model.snapshot["catalog"])
        let current = nextModel?.model ?? PhoneAgentChat.model(model.snapshot, task: summary)?.model ?? summary["model"].string
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ConfigChips(controls: controls) { label in AnyView(chip { label }) }
                if !models.isEmpty, PhoneStart.usesServices(model.engineInfo(summary["harnessId"].string)) {
                    Menu {
                        ForEach(models) { item in
                            Button { nextModel = item } label: {
                                if item.model == current { Label(item.model, systemImage: "checkmark") } else { Text(item.model) }
                            }
                        }
                    } label: {
                        chip { HStack(spacing: 6) { EngineTile(mark: model.engineMark(model.runningEngine(summary)), size: chipMark); Text(current ?? "模型"); Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2) } }
                    }
                }
            }.padding(.horizontal, 12)
        }
    }
    private func chip<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content().font(.subheadline).foregroundStyle(PhoneTheme.ink2).lineLimit(1).padding(.horizontal, 12).frame(minHeight: 32)
            .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().strokeBorder(PhoneTheme.line))
            .frame(minHeight: 44).contentShape(Rectangle())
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
