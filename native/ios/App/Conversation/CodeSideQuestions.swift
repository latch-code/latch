import LatchNativeCore
import SwiftUI

struct CodeSideQuestionContext: Sendable {
    let session: String
    let targets: [NativeJSON]
    let rows: [NativeJSON]
    let canWrite: Bool
    let ask: @MainActor @Sendable (NativeJSON, String?) -> Void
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

private struct SideWindow: Equatable {
    let session: String
    let host: UUID
    let window: UUID
    let transport: NativeTransportEpoch?
}
private struct SideForm: Identifiable {
    let id = UUID()
    let anchor: NativeJSON
    let target: String?
    let window: SideWindow
}

struct CodeSideQuestionsModifier: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var scene
    let session: String
    @State private var loaded: SideWindow?
    @State private var listing: NativeJSON = .null
    @State private var form: SideForm?
    @State private var pending: [NativePendingWrite] = []
    @State private var refresh = 0
    @State private var sending: Sending?
    @State private var notice: String?

    private var window: SideWindow? {
        let summary = model.summary(of: session)
        guard scene == .active, model.transportReady, model.hasContentWindow, model.privateSnapshot.confirmed,
              PhoneSideQuestions.available(model.snapshot), summary["id"].string == session, summary["agent"] == .null,
              summary["personal"] == .null, !summary["generalChat"].bool, summary["automationId"] == .null,
              summary["origin"] == .null, summary["pluginCreation"] == .null else { return nil }
        return SideWindow(session: session, host: model.generation, window: model.privateSnapshot.epoch, transport: model.installedTransport)
    }

    private var context: CodeSideQuestionContext? {
        guard let stamp = window, loaded == stamp else { return nil }
        let canWrite = model.canRun && !model.summary(of: session)["archived"].bool
        return .init(session: session, targets: canWrite ? listing["targets"].array : [], rows: listing["questions"].array, canWrite: canWrite) { anchor, target in
            guard window == stamp, canWrite, !listing["targets"].array.isEmpty else { return }
            notice = nil
            form = .init(anchor: anchor, target: target, window: stamp)
        }
    }

    func body(content: Content) -> some View {
        content.environment(\.codeSideQuestions, context)
            .sheet(item: $form) { shown in
                if let scope = context, shown.window == window {
                    SideQuestionEditor(anchor: shown.anchor, initialTarget: shown.target, targets: scope.targets,
                        busy: sending != nil, notice: notice, send: { target, words in
                            guard let path = PhoneSideQuestions.path(session), shown.window == window,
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
            .task(id: ReadKey(window: window, refresh: refresh)) {
                guard let stamp = window else { return }
                #if LATCH_SCREENS
                if model.staged, let path = PhoneSideQuestions.path(session) {
                    if case let .ready(value) = await model.readAgentPart(path), !Task.isCancelled, window == stamp {
                        listing = value; loaded = stamp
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
                    let waiting = !pending.isEmpty || value["questions"].array.contains { $0["status"].string == "running" }
                    do { try await Task.sleep(for: .seconds(waiting ? 2 : 20)) } catch { return }
                } while !Task.isCancelled
            }
    }

    private struct ReadKey: Equatable { let window: SideWindow?; let refresh: Int }
    private struct Sending: Equatable { let window: SideWindow; let requestId: String }

    @MainActor private func submit(_ write: NativePendingWrite, stamp: SideWindow, retry: Bool) async {
        guard sending == nil, window == stamp, loaded == stamp, let workspace = model.workspace, model.canRun else { return }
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
    let initialTarget: String?
    let targets: [NativeJSON]
    let busy: Bool
    let notice: String?
    let send: (String, String) -> Void
    @State private var selection: String?
    @State private var question = ""
    private var selected: String? {
        let id = selection ?? initialTarget ?? (targets.count == 1 ? targets[0]["id"].string : nil)
        return targets.contains { $0["id"].string == id } ? id : nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Picker("询问哪位 Agent", selection: Binding(get: { selected ?? "" }, set: { selection = $0 })) {
                    Text("选择 Agent").tag("")
                    ForEach(targets.compactMap { target in target["id"].string.map { ($0, target["name"].string ?? "") } }, id: \.0) { pair in
                        Text(PhoneConversation.visible(pair.1)).tag(pair.0)
                    }
                }
                if let text = anchor["text"].string {
                    Section("所选内容") { ScrollView { Text(PhoneConversation.visible(text)).font(.system(.footnote, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading) }.frame(maxHeight: 150) }
                }
                Section("问题") { TextField("想问什么？", text: $question, axis: .vertical).lineLimit(2...8) }
                if let notice { Text(notice).foregroundStyle(PhoneTheme.red) }
            }.navigationTitle("询问我的 Agent").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("提问") { if let selected { send(selected, phonePromptTrim(question)) } }
                            .disabled(busy || selected == nil || phonePromptTrim(question).isEmpty || question.utf16.count > 4000)
                    }
                }.disabled(busy)
        }
    }
}

struct CodeSideQuestionCards: View {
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
            ForEach(rows.compactMap { row in row["id"].string.map { ($0, row) } }, id: \.0) { pair in
                let row = pair.1
                VStack(alignment: .leading, spacing: 6) {
                    Label(PhoneConversation.visible(row["target"]["name"].string ?? "我的 Agent"), systemImage: "at")
                        .font(.subheadline.weight(.semibold))
                    if let quote = row["anchor"]["text"].string {
                        Text(PhoneConversation.visible(quote)).font(.system(.caption, design: .monospaced)).lineLimit(4)
                            .foregroundStyle(PhoneTheme.muted)
                    }
                    Text(PhoneConversation.visible(row["question"].string ?? ""))
                    if let answer = row["answer"].string {
                        ConversationText(text: PhoneConversation.visible(answer), size: 15)
                        if scope.canWrite, draftAvailable {
                            let used = inserted.contains(pair.0)
                            Button(used ? "已带入输入框" : "带入输入框") {
                                guard let current = context, current.session == session, current.canWrite, draftAvailable,
                                      !inserted.contains(pair.0), PhoneSideQuestions.available(model.snapshot), current.rows.contains(row) else { return }
                                model.addToDraft(PhoneSideQuestions.quote(answer), session: session)
                                inserted.insert(pair.0)
                            }.buttonStyle(PhoneActionStyle(.quiet)).disabled(used)
                        }
                    } else {
                        Text(PhoneConversation.visible(row["failure"].string ?? (row["status"].string == "running" ? "正在回答…" : "旁问已结束")))
                            .font(.caption).foregroundStyle(PhoneTheme.muted)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }
}
