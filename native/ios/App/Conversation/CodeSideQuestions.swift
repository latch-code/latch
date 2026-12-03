import LatchNativeCore
import SwiftUI

struct CodeSideQuestionContext: Sendable {
    let session: String
    let targets: [NativeJSON]
    let rows: [NativeJSON]
    let canWrite: Bool
    let askLabel: String
    let selectedTarget: String?
    let ask: @MainActor @Sendable (NativeJSON, String?) -> Void
    let askAgain: @MainActor @Sendable (NativeJSON) -> Void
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

fileprivate struct SideWindow: Equatable {
    let session: String
    let host: UUID
    let window: UUID
    let transport: NativeTransportEpoch?
}
struct CodeSideQuestionRecipient {
    fileprivate let window: SideWindow
    fileprivate let id: String
}

private struct SideForm: Identifiable {
    let id = UUID()
    let anchor: NativeJSON
    let target: String?
    let followUp: Bool
    let previousAnswer: String?
    let window: SideWindow
}

struct CodeSideQuestionsModifier: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var scene
    let session: String
    @Binding var recipient: CodeSideQuestionRecipient?
    @State private var loaded: SideWindow?
    @State private var listing: NativeJSON = .null
    @State private var form: SideForm?
    @State private var pending: [NativePendingWrite] = []
    @State private var refresh = 0
    @State private var sending: Sending?
    @State private var notice: String?

    private var window: SideWindow? {
        let summary = model.summary(of: session)
        guard scene == .active, model.tab == .code, model.sessionId == session || model.reviewTarget?.sessionId == session,
              model.transportReady, model.hasContentWindow, model.privateSnapshot.confirmed,
              PhoneSideQuestions.available(model.snapshot), summary["id"].string == session, summary["agent"] == .null,
              summary["personal"] == .null, !summary["generalChat"].bool, summary["automationId"] == .null,
              summary["origin"] == .null, summary["pluginCreation"] == .null else { return nil }
        return SideWindow(session: session, host: model.generation, window: model.privateSnapshot.epoch, transport: model.installedTransport)
    }

    private var canWrite: Bool {
        model.canRun && !model.summary(of: session)["archived"].bool
    }

    private var context: CodeSideQuestionContext? {
        guard let stamp = window, loaded == stamp else { return nil }
        let targets = canWrite ? listing["targets"].array : []
        let selected = selectedTarget(stamp)
        let name = selected.flatMap { chosen in targets.first { $0["id"].string == chosen }?["name"].string }
        return .init(session: session, targets: targets, rows: listing["questions"].array,
            canWrite: canWrite, askLabel: assistantQuestionLabel(name), selectedTarget: selected, ask: { anchor, target in
                open(anchor: anchor, target: target ?? selected, followUp: false, stamp: stamp)
            }, askAgain: { row in
                guard listing["questions"].array.contains(row), let target = row["target"]["id"].string else { return }
                open(anchor: row["anchor"], target: target, followUp: true, previousAnswer: row["answer"].string, stamp: stamp)
            })
    }

    private func selectedTarget(_ stamp: SideWindow) -> String? {
        guard let recipient, recipient.window == stamp,
              listing["targets"].array.contains(where: { $0["id"].string == recipient.id }) else { return nil }
        return recipient.id
    }

    private func open(anchor: NativeJSON, target: String?, followUp: Bool, previousAnswer: String? = nil, stamp: SideWindow) {
        let targets = listing["targets"].array
        guard window == stamp, loaded == stamp, canWrite, sending == nil, !targets.isEmpty,
              target == nil || targets.contains(where: { $0["id"].string == target }) else { return }
        if !followUp, let target { recipient = CodeSideQuestionRecipient(window: stamp, id: target) }
        notice = nil
        form = .init(anchor: anchor, target: target, followUp: followUp, previousAnswer: previousAnswer, window: stamp)
    }

    func body(content: Content) -> some View {
        content.environment(\.codeSideQuestions, context)
            .sheet(item: $form) { shown in
                if let scope = context, shown.window == window {
                    SideQuestionEditor(anchor: shown.anchor, target: shown.followUp ? shown.target : scope.selectedTarget, followUp: shown.followUp,
                        previousAnswer: shown.previousAnswer, targets: scope.targets, busy: sending != nil, notice: notice,
                        choose: { target in
                            guard shown.window == window, canWrite,
                                  listing["targets"].array.contains(where: { $0["id"].string == target }) else { return }
                            recipient = CodeSideQuestionRecipient(window: shown.window, id: target)
                        }, send: { target, words in
                            guard let path = PhoneSideQuestions.path(session), shown.window == window, canWrite,
                                  !shown.followUp || target == shown.target,
                                  listing["targets"].array.contains(where: { $0["id"].string == target }),
                                  let write = try? NativePendingWrite(method: .post, path: path, fields: [
                                    "targetAgentId": .string(target), "question": .string(words), "anchor": shown.anchor
                                  ]) else { return }
                            Task { await submit(write, stamp: shown.window, retry: false) }
                        })
                }
            }
            .overlay(alignment: .top) {
                if let stamp = window, loaded == stamp, let write = pending.first {
                    HStack {
                        Text("旁问发送结果待确认").font(.caption)
                        Button("重试这次旁问") { Task { await submit(write, stamp: stamp, retry: true) } }
                            .disabled(sending != nil || !model.canRun)
                        Button("放弃核对") {
                            Task {
                                guard window == stamp else { return }
                                do { try await model.workspace?.settlePending(write.requestId); refresh += 1 }
                                catch { if window == stamp { notice = "暂时无法放弃核对" } }
                            }
                        }.disabled(sending != nil)
                    }.padding(8).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
                }
            }
            .onChange(of: window) { _, _ in
                form = nil; listing = .null; loaded = nil; pending = []; sending = nil; notice = nil
            }
            .onChange(of: canWrite) { _, allowed in if !allowed { form = nil } }
            .task(id: ReadKey(window: window, refresh: refresh)) {
                guard let stamp = window else { return }
                #if LATCH_SCREENS
                if model.staged, let path = PhoneSideQuestions.path(session) {
                    if case let .ready(value) = await model.readAgentPart(path), !Task.isCancelled, window == stamp {
                        listing = value; loaded = stamp
                        if let id = ScreensStage.sideQuestionRecipient, value["targets"].array.contains(where: { $0["id"].string == id }) {
                            recipient = CodeSideQuestionRecipient(window: stamp, id: id)
                        }
                        if let scope = context, let anchor = ScreensStage.sideQuestionLogAnchor(scope, detail: model.detail) {
                            scope.ask(anchor, nil)
                        }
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
                    do { value = try await workspace.readSideQuestions(session, on: stamp.transport) }
                    catch {
                        guard !Task.isCancelled, window == stamp else { return }
                        listing = .null; loaded = nil; form = nil
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                        continue
                    }
                    guard !Task.isCancelled, window == stamp else { return }
                    let answered = pending.filter { write in value["questions"].array.contains { PhoneSideQuestions.matches($0, write: write) } }
                    for write in answered { try? await workspace.settlePending(write.requestId) }
                    guard !Task.isCancelled, window == stamp else { return }
                    pending.removeAll { write in answered.contains { $0.requestId == write.requestId } }
                    listing = value; loaded = stamp
                    if recipient?.window == stamp, selectedTarget(stamp) == nil { recipient = nil }
                    let waiting = !pending.isEmpty || value["questions"].array.contains { $0["status"].string == "running" }
                    do { try await Task.sleep(for: .seconds(waiting ? 2 : 20)) } catch { return }
                } while !Task.isCancelled
            }
    }

    private struct ReadKey: Equatable { let window: SideWindow?; let refresh: Int }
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

private struct SideQuestionEditor: View {
    @Environment(\.dismiss) private var dismiss
    let anchor: NativeJSON
    let target: String?
    let followUp: Bool
    let previousAnswer: String?
    let targets: [NativeJSON]
    let busy: Bool
    let notice: String?
    let choose: (String) -> Void
    let send: (String, String) -> Void
    @State private var question = ""
    @State private var citation: String?
    @State private var composingQuestion = false
    @State private var composingCitation = false

    private var words: String { PhoneSideQuestions.followUpQuestion(question, quoting: citation) }
    private var tooLong: Bool { words.utf16.count > PhoneSideQuestions.questionLimit }
    private var sendingContext: String {
        let hasExcerpt = anchor["text"].string != nil
        let hasCitation = citation.map { !phonePromptTrim($0).isEmpty } ?? false
        return switch (hasExcerpt, hasCitation) {
        case (true, true): "发送新问题、原摘录和你保留的上条回答。"
        case (true, false): "只发送这次写的问题和上面的摘录。"
        case (false, true): "发送新问题和你保留的上条回答。"
        case (false, false): "只发送这次写的问题。"
        }
    }
    private var selected: String? {
        guard let target, targets.contains(where: { $0["id"].string == target }) else { return nil }
        return target
    }
    private var selectedName: String? {
        selected.flatMap { id in targets.first { $0["id"].string == id }?["name"].string }
    }

    var body: some View {
        NavigationStack {
            Form {
                if followUp {
                    LabeledContent("收件人", value: selectedName.map(PhoneConversation.visible) ?? "原助手暂不可用")
                } else {
                    Menu {
                        ForEach(targets.compactMap { target in target["id"].string.map { ($0, target["name"].string ?? "") } }, id: \.0) { pair in
                            Button { choose(pair.0) } label: {
                                let name = PhoneConversation.visible(pair.1)
                                if pair.0 == selected { Label(name, systemImage: "checkmark") }
                                else { Text(name) }
                            }
                        }
                    } label: {
                        LabeledContent("收件人", value: selectedName.map(PhoneConversation.visible) ?? "选择助手")
                    }.disabled(targets.isEmpty)
                }
                if let text = anchor["text"].string {
                    Section(followUp ? "沿用的摘录" : "所选内容") {
                        ScrollView {
                            Text(PhoneConversation.visible(text)).font(.system(.footnote, design: .monospaced))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }.frame(maxHeight: 150)
                    }
                }
                Section {
                    ZStack(alignment: .topLeading) {
                        if question.isEmpty { PromptHint(text: "想问什么？") }
                        LocalTextEditor(text: $question, placeholder: "想问什么？", maximumLines: 8, minimumLines: 2,
                            composing: $composingQuestion)
                    }
                } header: {
                    Text(followUp ? "新问题" : "问题")
                } footer: {
                    Text(sendingContext)
                }
                if let previousAnswer, !phonePromptTrim(previousAnswer).isEmpty {
                    if citation != nil {
                        Section("上条回答") {
                            LocalTextEditor(text: Binding(get: { citation ?? "" }, set: { citation = $0 }),
                                placeholder: "编辑引用的上条回答", maximumLines: 8, minimumLines: 2, composing: $composingCitation)
                            Button("移除引用") {
                                citation = nil
                                composingCitation = false
                            }
                        }
                    } else {
                        Button("引用上条回答", systemImage: "quote.bubble") { citation = previousAnswer }
                    }
                }
                if tooLong {
                    Text("问题和引用合计最多 4000 字符。请缩短后再发送。").foregroundStyle(PhoneTheme.amber)
                }
                if let notice { Text(notice).foregroundStyle(PhoneTheme.red) }
            }.navigationTitle(assistantQuestionLabel(selectedName)).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("提问") { if let selected { send(selected, words) } }
                            .disabled(busy || selected == nil || words.isEmpty || tooLong || composingQuestion || composingCitation)
                    }
                }.disabled(busy)
        }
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
        if let scope = context, scope.session == session {
            let entries = PhoneAgents.entries(model.snapshot, windowOpen: model.hasContentWindow)
            let ordered = rows.sorted { ($0["createdAt"].string ?? "") < ($1["createdAt"].string ?? "") }
            ForEach(ordered.compactMap { row in row["id"].string.map { ($0, row) } }, id: \.0) { pair in
                let row = pair.1
                let target = row["target"]
                let name = target["name"].string ?? "我的 Agent"
                let avatar = entries.first { $0.id == target["id"].string }?.avatar ?? .general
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
        if scope.canWrite, let target = row["target"]["id"].string,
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
    }
}
