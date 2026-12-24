import LatchNativeCore
import SwiftUI

/**
 * Equal when everything shown and everything its actions captured are equal, the actions themselves aside: rows read it
 * from the environment, and an unequal value would redraw every turn whenever the conversation changes.
 */
struct CodeSideQuestionContext: Sendable, Equatable {
    let session: String
    let targets: [NativeJSON]
    let rows: [NativeJSON]
    let canWrite: Bool
    let canAsk: Bool
    let askLabel: String
    let editor: CodeSideQuestionEditorContext?
    let availableChats: Set<String>
    let ask: @MainActor @Sendable (NativeJSON, String?) -> Void
    let askAgain: @MainActor @Sendable (NativeJSON) -> Void
    let continueInChat: @MainActor @Sendable (NativeJSON) -> Void
    fileprivate var stamp: SideWindow? = nil
    fileprivate var selected: String? = nil
    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.session == b.session && a.targets == b.targets && a.rows == b.rows && a.canWrite == b.canWrite && a.canAsk == b.canAsk
            && a.askLabel == b.askLabel && a.editor == b.editor && a.availableChats == b.availableChats && a.stamp == b.stamp && a.selected == b.selected
    }
}

private struct CodeSideQuestionKey: EnvironmentKey {
    static let defaultValue: CodeSideQuestionContext? = nil
}
extension EnvironmentValues {
    var codeSideQuestions: CodeSideQuestionContext? {
        get { self[CodeSideQuestionKey.self] }
        set { self[CodeSideQuestionKey.self] = newValue }
    }
}

func assistantQuestionLabel(_ name: String?) -> String {
    name.map { "问" + PhoneConversation.visible($0) } ?? "问助手"
}

fileprivate struct SideWindow: Equatable, Sendable {
    let session: String
    let host: UUID
    let window: UUID
}
struct CodeSideQuestionRecipient {
    fileprivate let window: SideWindow
    fileprivate let id: String
}

struct CodeSideQuestionForm: Identifiable, Sendable, Equatable {
    let id = UUID()
    let anchor: NativeJSON
    let followUp: Bool
    let previousAnswer: String?
    fileprivate let window: SideWindow
    fileprivate let review: Bool
    var target: String?
    var question = ""
    var citation: String?

    var words: String { PhoneSideQuestions.followUpQuestion(question, quoting: citation) }
}

/** Equal by what it shows; its actions capture only the form and the targets, which the comparison includes. */
struct CodeSideQuestionEditorContext: Sendable, Equatable {
    let form: CodeSideQuestionForm
    let targets: [NativeJSON]
    let canContinue: Bool
    let busy: Bool
    let notice: String?
    let current: @MainActor @Sendable () -> CodeSideQuestionForm?
    let update: @MainActor @Sendable (CodeSideQuestionForm) -> Void
    let choose: @MainActor @Sendable (String) -> Void
    let handoff: @MainActor @Sendable () -> Void
    let close: @MainActor @Sendable () -> Void
    let submit: @MainActor @Sendable () -> Void
    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.form == b.form && a.targets == b.targets && a.canContinue == b.canContinue && a.busy == b.busy && a.notice == b.notice
    }
}

struct CodeSideQuestionsModifier: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var scene
    let session: String
    @Binding var recipient: CodeSideQuestionRecipient?
    var review = false
    @State private var loaded: SideWindow?
    @State private var listing: NativeJSON = .null
    @State private var form: CodeSideQuestionForm?
    @State private var pending: [NativePendingWrite] = []
    @State private var refresh = 0
    @State private var sending: Sending?
    @State private var notice: String?

    private var window: SideWindow? {
        let summary = model.summary(of: session)
        guard scene == .active, model.tab == .code, review ? model.reviewTarget?.sessionId == session : model.sessionId == session,
              model.transportReady, model.hasContentWindow, model.privateSnapshot.confirmed,
              PhoneSideQuestions.available(model.snapshot), summary["id"].string == session, summary["agent"] == .null,
              summary["personal"] == .null, !summary["generalChat"].bool, summary["automationId"] == .null,
              summary["origin"] == .null, summary["pluginCreation"] == .null else { return nil }
        return SideWindow(session: session, host: model.generation, window: model.privateSnapshot.epoch)
    }

    private var canWrite: Bool {
        model.canRun && !model.summary(of: session)["archived"].bool
    }

    private var context: CodeSideQuestionContext? {
        guard let stamp = window, loaded == stamp else { return nil }
        let targets = canWrite ? listing["targets"].array : []
        let selected = selectedTarget(stamp)
        let name = selected.flatMap { chosen in targets.first { $0["id"].string == chosen }?["name"].string }
        let chats = Set(targets.compactMap { $0["id"].string }.filter { chatDestination($0) != nil })
        return .init(session: session, targets: targets, rows: listing["questions"].array,
            canWrite: canWrite, canAsk: canWrite && form == nil && pending.isEmpty, askLabel: assistantQuestionLabel(name),
            editor: form.flatMap { editor($0, targets: targets, stamp: stamp) }, availableChats: chats,
            ask: { anchor, target in open(anchor: anchor, target: target ?? selected, stamp: stamp) },
            askAgain: { row in openFromRow(row, stamp: stamp, continueInChat: false) },
            continueInChat: { row in openFromRow(row, stamp: stamp, continueInChat: true) }, stamp: stamp, selected: selected)
    }

    private func selectedTarget(_ stamp: SideWindow) -> String? {
        guard let recipient, recipient.window == stamp,
              listing["targets"].array.contains(where: { $0["id"].string == recipient.id }) else { return nil }
        return recipient.id
    }

    private func chatDestination(_ owner: String) -> PhoneSideQuestions.ChatDestination? {
        PhoneSideQuestions.chatDestination(model.snapshot, owner: owner)
    }

    private func openFromRow(_ row: NativeJSON, stamp: SideWindow, continueInChat: Bool) {
        guard listing["questions"].array.contains(row), let target = row["target"]["id"].string else { return }
        if continueInChat {
            guard row["status"].string == "completed", form == nil else { return }
            handoff(target, question: row["question"].string ?? "", excerpt: row["anchor"]["text"].string,
                answer: row["answer"].string, stamp: stamp)
        } else {
            open(anchor: row["anchor"], target: target, followUp: true, previousAnswer: row["answer"].string, stamp: stamp)
        }
    }

    private func open(anchor: NativeJSON, target: String?, followUp: Bool = false, previousAnswer: String? = nil,
                      stamp: SideWindow) {
        let targets = listing["targets"].array
        let chosen = target ?? (targets.count == 1 ? targets[0]["id"].string : nil)
        guard window == stamp, loaded == stamp, canWrite, sending == nil, pending.isEmpty, form == nil, !targets.isEmpty,
              chosen == nil || targets.contains(where: { $0["id"].string == chosen }) else { return }
        if !followUp, let chosen { recipient = CodeSideQuestionRecipient(window: stamp, id: chosen) }
        notice = nil
        form = CodeSideQuestionForm(anchor: anchor, followUp: followUp, previousAnswer: previousAnswer, window: stamp, review: review, target: chosen)
    }

    private func handoff(_ target: String, question: String, excerpt: String?, answer: String?, stamp: SideWindow) {
        guard window == stamp, canWrite, sending == nil, pending.isEmpty else { return }
        guard let destination = chatDestination(target), listing["targets"].array.contains(where: { $0["id"].string == target }) else {
            if form == nil { model.notify("这个固定聊天暂不可用。") }
            else { notice = "这个固定聊天暂不可用。" }
            return
        }
        guard model.heldDrafts.addressedDraft(for: target) == nil else {
            let words = "目标聊天已有协作草稿，请先处理。"
            if form == nil { model.notify(words) }
            else { notice = words }
            return
        }
        let key = destination.session ?? PhoneModel.topicTray(target)
        let existing = PhonePending.joined(model.heldDrafts.text(for: key, visible: true), model.draftInserts[key] ?? "")
        let quote = PhoneSideQuestions.chatQuote(excerpt: excerpt, answer: answer)
        guard let draft = PhoneSideQuestions.joinChatDraft(existing, question: question, quote: quote) else {
            let words = "草稿或引用过长，请缩短后重试。"
            if form == nil { model.notify(words) }
            else { notice = words }
            return
        }
        model.heldDrafts.set(draft, for: key, opening: model.heldDrafts.opening, permitted: true)
        model.draftInserts[key] = nil
        model.codeSideQuestionDrafts[session] = form
        PhoneKeyboard.dismiss()
        model.openAgentDraft(owner: target, session: destination.session)
    }

    private func restoreForm(_ stamp: SideWindow) {
        guard let held = model.codeSideQuestionDrafts[session], held.window == stamp, held.review == review,
              form == nil, canWrite, pending.isEmpty else { return }
        model.codeSideQuestionDrafts[session] = nil
        form = held
        if let target = held.target, !held.followUp {
            recipient = CodeSideQuestionRecipient(window: stamp, id: target)
        }
    }

    private func editor(_ shown: CodeSideQuestionForm, targets: [NativeJSON], stamp: SideWindow) -> CodeSideQuestionEditorContext? {
        guard shown.window == stamp else { return nil }
        let selected = shown.target.flatMap { chosen in targets.first { $0["id"].string == chosen }?["id"].string }
        let chat = selected.flatMap(chatDestination)
        return CodeSideQuestionEditorContext(form: shown, targets: targets, canContinue: chat != nil, busy: sending != nil, notice: notice,
            current: { window == stamp && form?.id == shown.id ? form : nil },
            update: { edited in
                guard window == stamp, sending == nil, form?.id == shown.id, edited.id == shown.id else { return }
                form = edited
            }, choose: { target in
                guard window == stamp, canWrite, form?.id == shown.id, !shown.followUp,
                      targets.contains(where: { $0["id"].string == target }) else { return }
                form?.target = target
                recipient = CodeSideQuestionRecipient(window: stamp, id: target)
            }, handoff: {
                guard let actual = form, actual.id == shown.id, let target = actual.target else { return }
                handoff(target, question: actual.question, excerpt: actual.anchor["text"].string, answer: actual.citation, stamp: stamp)
            }, close: {
                guard window == stamp, form?.id == shown.id, sending == nil else { return }
                form = nil; notice = nil
            }, submit: {
                guard let actual = form, actual.id == shown.id, window == stamp, canWrite, sending == nil, pending.isEmpty,
                      let target = actual.target, targets.contains(where: { $0["id"].string == target }) else { return }
                let words = actual.words
                guard let path = PhoneSideQuestions.path(session), !words.isEmpty, words.utf16.count <= PhoneSideQuestions.questionLimit,
                      let write = try? NativePendingWrite(method: .post, path: path, fields: [
                        "targetAgentId": .string(target), "question": .string(words), "anchor": actual.anchor
                      ]) else { return }
                Task { await submit(write, stamp: stamp, retry: false) }
            })
    }

    func body(content: Content) -> some View {
        content.environment(\.codeSideQuestions, context)
            .overlay(alignment: .top) {
                if let stamp = window, loaded == stamp, let write = pending.first {
                    VStack(alignment: .leading, spacing: 0) {
                        Text("旁问发送结果待确认").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                        if let notice { Text(notice).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
                        ViewThatFits(in: .horizontal) {
                            HStack { pendingActions(write, stamp: stamp) }
                            VStack(alignment: .leading, spacing: 0) { pendingActions(write, stamp: stamp) }
                        }
                    }
                    .padding(8).background(.regularMaterial, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                }
            }
            .onChange(of: window) { _, _ in
                form = nil; listing = .null; loaded = nil; pending = []; sending = nil; notice = nil
            }
            .onChange(of: canWrite) { _, allowed in if !allowed { form = nil } }
            .task(id: ReadKey(window: window, transport: model.installedTransport, refresh: refresh)) {
                guard let stamp = window else { return }
                let transport = model.installedTransport
                #if LATCH_SCREENS
                if model.staged, let path = PhoneSideQuestions.path(session) {
                    if case let .ready(value) = await model.readAgentPart(path), !Task.isCancelled, window == stamp {
                        listing = value; loaded = stamp
                        restoreForm(stamp)
                        if let id = ScreensStage.sideQuestionRecipient, value["targets"].array.contains(where: { $0["id"].string == id }) {
                            recipient = CodeSideQuestionRecipient(window: stamp, id: id)
                        }
                        if let scope = context { ScreensStage.openSideQuestion(scope, detail: model.detail) }
                    }
                    return
                }
                #endif
                guard let workspace = model.workspace else { return }
                let held = (try? await workspace.pendingWrites(sideSession: session)) ?? []
                guard !Task.isCancelled, window == stamp else { return }
                pending = held
                repeat {
                    let value: NativeJSON
                    do { value = try await workspace.readSideQuestions(session, on: transport) }
                    catch {
                        guard !Task.isCancelled, window == stamp else { return }
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                        continue
                    }
                    guard !Task.isCancelled, window == stamp else { return }
                    let answered = pending.filter { write in value["questions"].array.contains { PhoneSideQuestions.matches($0, write: write) } }
                    for write in answered { try? await workspace.settlePending(write.requestId) }
                    guard !Task.isCancelled, window == stamp else { return }
                    // Each poll assigns only what changed, so an unchanged listing does not redraw the transcript around it.
                    if !answered.isEmpty { pending.removeAll { write in answered.contains { $0.requestId == write.requestId } } }
                    if listing != value { listing = value }
                    if loaded != stamp { loaded = stamp }
                    restoreForm(stamp)
                    if recipient?.window == stamp, selectedTarget(stamp) == nil { recipient = nil }
                    let waiting = !pending.isEmpty || value["questions"].array.contains { $0["status"].string == "running" }
                    do { try await Task.sleep(for: .seconds(waiting ? 2 : 20)) } catch { return }
                } while !Task.isCancelled
            }
    }

    @ViewBuilder private func pendingActions(_ write: NativePendingWrite, stamp: SideWindow) -> some View {
        Button("重试这次旁问") { Task { await submit(write, stamp: stamp, retry: true) } }
            .buttonStyle(PhoneActionStyle(.quiet)).disabled(sending != nil || !canWrite)
        Button("放弃核对") {
            Task {
                guard window == stamp else { return }
                do { try await model.workspace?.settlePending(write.requestId); refresh += 1 }
                catch { if window == stamp { notice = "暂时无法放弃核对" } }
            }
        }.buttonStyle(PhoneActionStyle(.quiet)).disabled(sending != nil)
    }

    private struct ReadKey: Equatable { let window: SideWindow?; let transport: NativeTransportEpoch?; let refresh: Int }
    private struct Sending: Equatable { let window: SideWindow; let requestId: String }

    @MainActor private func submit(_ write: NativePendingWrite, stamp: SideWindow, retry: Bool) async {
        guard sending == nil, window == stamp, loaded == stamp, canWrite, let workspace = model.workspace else { return }
        let attempt = Sending(window: stamp, requestId: write.requestId)
        sending = attempt
        defer { if sending == attempt { sending = nil } }
        do {
            _ = try await workspace.submit(write, explain: true, mustBePending: retry)
            guard window == stamp, sending == attempt else { return }
            form = nil; notice = nil; refresh += 1
        } catch {
            guard window == stamp, sending == attempt else { return }
            if let refusal = error as? NativeHostRefusal { notice = PhoneConversation.visible(refusal.message) }
            else if (error as? NativeFailure) == .resultUnknown || error is NativeUnsettledRefusal {
                if !pending.contains(where: { $0.requestId == write.requestId }) { pending.append(write) }
                form = nil; refresh += 1
            } else { notice = "暂时无法发送这条旁问" }
        }
    }
}

struct CodeSideQuestionInline: View {
    @Environment(\.codeSideQuestions) private var scope
    let matches: (NativeJSON) -> Bool

    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("side")
        #endif
        if let editor = scope?.editor, matches(editor.form.anchor) {
            SideQuestionEditor(context: editor).id(editor.form.id)
        }
    }
}

private struct SideQuestionEditor: View {
    @EnvironmentObject private var model: PhoneModel
    let context: CodeSideQuestionEditorContext
    @State private var focused = false
    @State private var composingQuestion = false
    @State private var composingCitation = false

    private var form: CodeSideQuestionForm { context.form }
    private var tooLong: Bool { form.words.utf16.count > PhoneSideQuestions.questionLimit }
    private var selectedName: String? { context.targets.first { $0["id"].string == form.target }?["name"].string }
    private var title: String { assistantQuestionLabel(selectedName) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if !form.followUp && !context.targets.isEmpty && (context.targets.count > 1 || selectedName == nil) { recipients }
                else { Label(title, systemImage: "bubble.left") }
                Spacer(minLength: 0)
                Button(action: context.close) { PhoneActionLabel("关闭旁问", systemImage: "xmark", iconOnly: true) }
                    .buttonStyle(PhoneActionStyle(.quiet))
            }.font(PhoneTheme.caption.weight(.semibold))
            if let text = form.anchor["text"].string {
                DisclosureGroup {
                    ScrollView {
                        Text(PhoneConversation.visible(text)).font(.system(.footnote, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }.frame(maxHeight: 100)
                } label: {
                    Text(PhoneConversation.visible(text)).lineLimit(1).font(PhoneTheme.caption)
                }.tint(PhoneTheme.muted)
                .accessibilityLabel("所选内容")
            }
            field(form.followUp ? "继续问…" : "想问什么？",
                text: Binding(get: { context.current()?.question ?? "" }, set: { value in
                    guard var edited = context.current() else { return }
                    edited.question = value
                    context.update(edited)
                }), focused: $focused, composing: $composingQuestion)
            if form.citation != nil {
                field("编辑引用的上条回答", text: citationText, composing: $composingCitation, maximumLines: 3)
                Button("移除引用") { setCitation(nil); composingCitation = false }
                    .buttonStyle(PhoneActionStyle(.quiet))
            } else if let previous = form.previousAnswer, !phonePromptTrim(previous).isEmpty {
                Button("引用上条回答", systemImage: "quote.bubble") { setCitation(previous) }
                    .buttonStyle(PhoneActionStyle(.quiet))
            }
            if tooLong {
                Text("问题和引用合计最多 4000 字符。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
            }
            if let notice = context.notice { Text(notice).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { actions }
                VStack(alignment: .leading, spacing: 0) { actions }
            }
        }
        .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .disabled(context.busy)
        .accessibilityIdentifier("code.side-question.inline")
        .task {
            #if LATCH_SCREENS
            if model.staged { return }
            #endif
            focused = selectedName != nil
        }
    }

    private var recipients: some View {
        Menu {
            ForEach(context.targets.compactMap { target in target["id"].string.map { ($0, target["name"].string ?? "") } }, id: \.0) { pair in
                Button { context.choose(pair.0); focused = true } label: {
                    let name = PhoneConversation.visible(pair.1)
                    if pair.0 == form.target { Label(name, systemImage: "checkmark") }
                    else { Text(name) }
                }
            }
        } label: {
            PhoneActionLabel(selectedName == nil ? "选择 Agent" : title, systemImage: "chevron.up.chevron.down")
        }.buttonStyle(PhoneActionStyle(.quiet))
    }

    @ViewBuilder private var actions: some View {
        if context.canContinue, let name = selectedName {
            Button("去" + PhoneConversation.visible(name) + "的聊天", action: context.handoff)
                .buttonStyle(PhoneActionStyle(.quiet))
                .accessibilityHint("把问题和所选内容带入聊天草稿")
                .disabled(composingQuestion || composingCitation)
        }
        Button("提问", action: context.submit).buttonStyle(PhoneActionStyle(.primary))
            .disabled(selectedName == nil || phonePromptTrim(form.question).isEmpty || tooLong || composingQuestion || composingCitation)
    }

    private func setCitation(_ value: String?) {
        guard var edited = context.current() else { return }
        edited.citation = value
        context.update(edited)
    }

    private var citationText: Binding<String> {
        Binding(get: { context.current()?.citation ?? "" }, set: { setCitation($0) })
    }

    private func field(_ label: String, text: Binding<String>, focused: Binding<Bool>? = nil,
                       composing: Binding<Bool>, maximumLines: Int = 4) -> some View {
        ZStack(alignment: .topLeading) {
            if text.wrappedValue.isEmpty { PromptHint(text: label) }
            LocalTextEditor(text: text, placeholder: label, maximumLines: maximumLines, minimumLines: 1,
                focused: focused, composing: composing)
        }.padding(.horizontal, 8).padding(.vertical, 4)
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
    }
}

struct CodeSideQuestionTurns: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.codeSideQuestions) private var context
    let rows: [NativeJSON]
    let session: String
    @State private var inserted: Set<String> = []
    private var draftAvailable: Bool {
        model.sessionId == session && model.detail["summary"]["id"].string == session && model.hasContentWindow
            && model.detail["approvals"].array.isEmpty && model.detail["questions"].array.isEmpty
            && PhoneConversation.inputGate(summary: model.currentSummary, permission: model.detail["permission"],
                canRun: model.canRun, connected: model.connected) == nil
    }
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("side")
        #endif
        if let scope = context, scope.session == session {
            let entries = PhoneAgents.entries(model.snapshot, windowOpen: model.hasContentWindow)
            let ordered = rows.sorted { ($0["createdAt"].string ?? "") < ($1["createdAt"].string ?? "") }
            ForEach(ordered.compactMap { row in row["id"].string.map { ($0, row) } }, id: \.0) { pair in
                let row = pair.1
                let target = row["target"]
                let name = target["name"].string ?? "我的 Agent"
                let avatar = entries.first { $0.id == target["id"].string }?.avatar ?? .unknown
                let status = row["status"].string
                VStack(alignment: .leading, spacing: 10) {
                    ConsultationQuestion(title: "你问 \(name)", text: row["question"].string ?? "", isPerson: true,
                        excerpt: row["anchor"]["text"].string)
                    let answer = row["answer"].string
                    if let answer, !answer.isEmpty {
                        ConsultationReply(name: name, avatar: avatar, text: answer)
                    }
                    if status != "completed" {
                        let label = status == "running" ? "正在回复" : status == "failed" ? "提问失败" : "回复中断"
                        ConsultationStatus(label: label, detail: row["failure"].string, failed: status == "failed")
                    }
                    actions(row, answer: answer, id: pair.0, scope: scope)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func actions(_ row: NativeJSON, answer: String?, id: String, scope: CodeSideQuestionContext) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { actionButtons(row, answer: answer, id: id, scope: scope) }
            VStack(alignment: .leading, spacing: 0) { actionButtons(row, answer: answer, id: id, scope: scope) }
        }.buttonStyle(PhoneActionStyle(.quiet))
    }

    @ViewBuilder private func actionButtons(_ row: NativeJSON, answer: String?, id: String, scope: CodeSideQuestionContext) -> some View {
        if scope.canAsk, let target = row["target"]["id"].string,
           let name = scope.targets.first(where: { $0["id"].string == target })?["name"].string {
            Button(assistantQuestionLabel(name), systemImage: "bubble.left") { scope.askAgain(row) }
        }
        if scope.canWrite, draftAvailable, let answer, !answer.isEmpty {
            let used = inserted.contains(id)
            Button(used ? "已带入 Code 草稿" : "带入 Code 草稿", systemImage: used ? "checkmark" : "text.insert") {
                guard let current = context, current.session == session, current.canWrite, draftAvailable,
                      !inserted.contains(id), PhoneSideQuestions.available(model.snapshot), current.rows.contains(row) else { return }
                model.addToDraft(PhoneSideQuestions.quote(answer), session: session)
                inserted.insert(id)
            }.disabled(used)
        }
        if scope.canAsk, row["status"].string == "completed", let target = row["target"]["id"].string,
           scope.availableChats.contains(target), let name = row["target"]["name"].string {
            Button("去" + PhoneConversation.visible(name) + "的聊天", systemImage: "arrow.bend.up.right") { scope.continueInChat(row) }
                .accessibilityHint("把问题和回答带入聊天草稿")
        }
    }
}
