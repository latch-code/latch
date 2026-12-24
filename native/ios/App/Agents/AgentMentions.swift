import LatchNativeCore
import SwiftUI
import UIKit

struct AgentMentionVisit: Hashable {
    let id = UUID()
    let source: String
    let destination: PhoneAgentMentionDestination
}

@MainActor final class AgentMentionSession: ObservableObject {
    @Published var rows: [PhoneAgentConsultation] = []
    @Published var readError: String?
    @Published var revision = 0
    @Published var visit: AgentMentionVisit?
    @Published var batchPage = AgentBatchPage()
    @Published var batchRevision = 0

    func observe(_ model: PhoneModel, owner: String) async {
        guard let path = PhoneAgentMentions.path(owner), model.agentAccess == .ready,
              PhoneAgentMentions.supports(model.snapshot, owner: owner), model.connected, model.tab == .agents else { return }
        let window = model.privateSnapshot.epoch, host = model.generation
        if rows.isEmpty, let cached = model.cachedAgentPart(path), case let .array(items) = cached["mentions"] {
            let seeded = items.compactMap { PhoneAgentConsultation($0, owner: owner) }
            if !seeded.isEmpty { rows = seeded }
        }
        // Yield while the primary conversation body is in flight so Relay bandwidth stays dedicated to first paint.
        await model.yieldWhileOpeningPrimaryBody()
        guard !Task.isCancelled, model.privateSnapshot.accepts(window), model.generation == host, model.agentAccess == .ready,
              model.tab == .agents, model.agentPath.first == owner else { return }
        repeat {
            let read = await model.readAgentPart(path)
            guard !Task.isCancelled, model.privateSnapshot.accepts(window), model.generation == host, model.agentAccess == .ready,
                  model.tab == .agents, model.agentPath.first == owner else { return }
            if case let .ready(value) = read, case let .array(items) = value["mentions"] {
                let next = items.compactMap { PhoneAgentConsultation($0, owner: owner) }
                if next != rows { rows = next }
                if readError != nil { readError = nil }
            } else if read != .loading {
                readError = "协作记录暂时无法读取"
                if read == .locked || read == .closed { rows = [] }
                return
            }
            let active = rows.contains { ["sending", "running", "waiting-approval"].contains($0.status) }
            do { try await Task.sleep(for: .seconds(active ? 2 : 25)) } catch { return }
        } while !Task.isCancelled
    }
}

struct AgentConsultations: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject var consultation: AgentMentionSession
    var grouped: Set<String> = []

    var body: some View {
        let workbenches = consultation.rows.isEmpty ? [:] : model.agentsDashboard().workbenches
        ForEach(consultation.rows.filter { !grouped.contains($0.id) }) { row in
            let recipient = workbenches[row.target]?.entry
            let recipientName = recipient?.name ?? "已移除的 Agent"
            let senderName = workbenches[row.source]?.entry.name ?? "原 Agent"
            VStack(alignment: .leading, spacing: 10) {
                ConsultationQuestion(title: row.autonomous ? "\(senderName) 问 \(recipientName)" : "你问 \(recipientName)",
                    text: row.text, isPerson: !row.autonomous)
                if let mode = row.mode {
                    Text(mode.words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                let label = row.chatAction(in: model.snapshot, entry: recipient)
                if let reply = row.reply, !reply.isEmpty {
                    ConsultationReply(name: recipientName, avatar: recipient?.avatar ?? .unknown, text: reply)
                }
                if row.status != "completed" {
                    ConsultationStatus(label: row.words, detail: row.failure, failed: row.status == "failed")
                }
                if let label {
                    let title = row.more || row.status != "completed" ? label : "查看原对话"
                    Button {
                        guard model.agentAccess == .ready, model.agentPath.first == row.source,
                              row.chatAction(in: model.snapshot, entry: recipient) == label,
                              let destination = row.destination(in: model.snapshot, entry: recipient) else { return }
                        consultation.visit = AgentMentionVisit(source: row.source, destination: destination)
                    } label: {
                        HStack(spacing: 5) {
                            Text(title)
                            Image(systemName: "chevron.forward").font(.caption.weight(.semibold)).accessibilityHidden(true)
                        }
                    }.buttonStyle(PhoneActionStyle(.quiet)).accessibilityHint(label)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
        if let error = consultation.readError {
            HStack {
                Text(error)
                Button("重试") { consultation.revision += 1 }.buttonStyle(PhoneActionStyle(.quiet))
            }.font(.caption).foregroundStyle(PhoneTheme.muted)
        }
    }
}

/** Keep the source conversation and its scroll position mounted while reading the addressed turn on this Host. */
struct AgentMentionVisitPage: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @ObservedObject var consultation: AgentMentionSession
    let visit: AgentMentionVisit
    @State private var detail: PhoneAgentRead = .loading
    @State private var observedWindow: UUID?
    @State private var revision = 0
    private var destination: PhoneAgentMentionDestination { visit.destination }
    /** Keeps the pushed view rendered through normal pop transitions while immediately withdrawing content on lock, disconnect, or revocation. */
    private var readable: Bool {
        (consultation.visit == nil || consultation.visit == visit)
            && model.agentPath.first == visit.source && model.tab == .agents && model.connected
            && model.hasContentWindow && model.agentAccess == .ready && model.agentsDashboard().workbenches[visit.source] != nil
            && destination.available(in: model.snapshot)
    }
    private var accessible: Bool {
        consultation.visit == visit && readable
    }
    private var title: String {
        let entry = model.agentsDashboard().workbenches[destination.target]?.entry ?? PhoneAgents.entry(model.snapshot, id: destination.target)
        return entry.map { PhoneConversation.visible($0.name) } ?? "原回合"
    }
    private var detailPath: String { "/link/api/tasks/" + destination.session }
    private var shownDetail: PhoneAgentRead {
        if observedWindow == model.privateSnapshot.epoch { return detail }
        if let cached = model.cachedAgentPart(detailPath) { return .ready(cached) }
        return .loading
    }
    var body: some View {
        Group {
            if !readable {
                PhoneStateView(title: "原会话暂不可查看", symbol: "bubble.left")
                    .background(PhoneTheme.canvas)
                    .navigationTitle(title)
                    .navigationBarTitleDisplayMode(.inline)
                    .syncTabBar(hidden: width == .compact)
            } else if destination.focus == .chat {
                // Hosts with no message anchor can still open the original, currently readable conversation.
                AgentConversationPage(sessionId: destination.session, owner: visit.source)
                    .task {
                        guard accessible else { return }
                        if model.needsOpenSession(destination.session) { await model.openSession(destination.session) }
                    }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        switch shownDetail {
                        case let .ready(value):
                            if let record = destination.record(in: value, snapshot: model.snapshot) {
                                switch destination.focus {
                                case let .approval(id, run, _):
                                    let window = model.privateSnapshot.epoch, host = model.generation
                                    let context = PhoneDecisionContext(sessionId: destination.session, runId: run) {
                                        accessible && model.generation == host && model.privateSnapshot.accepts(window)
                                            && destination.record(in: value, snapshot: model.snapshot) != nil
                                    }
                                    pendingApproval(id, context: context)
                                    ApprovalDrawer(approval: record, total: 1, context: context)
                                case let .message(_, _, assistant):
                                    if assistant { MarkdownView(text: PhoneConversation.visible(record["text"].string ?? "")) }
                                    else { UserBubble(message: record, delivery: nil) }
                                case .chat: EmptyView()
                                }
                            } else { Text("这条消息或审批已不可用").foregroundStyle(PhoneTheme.muted) }
                        case .loading: PhoneStateView.loading("正在读取原回合", fill: false)
                        default:
                            Text("暂时无法读取原回合").foregroundStyle(PhoneTheme.muted)
                            Button("重试") { revision += 1 }.buttonStyle(PhoneActionStyle(.secondary))
                        }
                    }.frame(maxWidth: 760, alignment: .leading).padding(16).frame(maxWidth: .infinity)
                }
                .background(PhoneTheme.canvas)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .syncTabBar(hidden: width == .compact)
            }
        }
        .task(id: [model.privateSnapshot.epoch.uuidString, model.generation.uuidString, String(readable), String(accessible), String(revision)]) {
            guard readable else {
                detail = .loading
                observedWindow = nil
                return
            }
            guard accessible, destination.focus != .chat else { return }
            let window = model.privateSnapshot.epoch
            observedWindow = window
            if let cached = model.cachedAgentPart(detailPath) {
                detail = .ready(cached)
            } else {
                detail = .loading
            }
            let result = await model.readAgentPart(detailPath)
            guard accessible, model.privateSnapshot.accepts(window), !Task.isCancelled else { return }
            detail = result
        }
    }

    @ViewBuilder private func pendingApproval(_ id: String, context: PhoneDecisionContext) -> some View {
        let path = PhoneModel.approvalPath(id), cancel = PhoneModel.cancelPath(context.sessionId)
        let pending = model.controlPending
        if let pendingPath = pending["path"].string, model.controlsInFlight.isEmpty,
           pendingPath == path || (pendingPath == cancel && pending["fields"]["runId"].string == context.runId) {
            HStack {
                Text("上次操作结果待确认").foregroundStyle(PhoneTheme.amber)
                Button("重试这次操作") { Task { await model.retryControl(path: pendingPath, run: pendingPath == cancel ? context.runId : nil, whileCurrent: context.isCurrent) } }
                    .buttonStyle(PhoneActionStyle(.quiet))
            }.font(PhoneTheme.caption).disabled(model.busy || !model.transportReady)
        }
        if let request = model.writesAwaitingConfirmation.first(where: { $0.path == path }) {
            HStack {
                Text("上次提交结果待确认").foregroundStyle(PhoneTheme.amber)
                Button("重试这次提交") { Task { await model.submit(request, whileCurrent: context.isCurrent) } }
                    .buttonStyle(PhoneActionStyle(.quiet))
            }.font(PhoneTheme.caption).disabled(model.busy || !model.transportReady)
        }
    }
}

struct AgentPickerKeys {
    var keys: [String] = []
    var select: (String) -> Void = { _ in }
}

extension EnvironmentValues {
    @Entry var agentPickerKeys = AgentPickerKeys()
}

/** Both the first message and an existing chat use this field. A recipient is bound only on selection. */
struct AgentMentionField<Content: View>: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject var consultation: AgentMentionSession
    @ObservedObject var editor: SlashComposerState
    let owner: String
    @Binding var text: String
    @Binding var focused: Bool
    let hasMaterial: Bool
    let mentions: MentionComposer
    let maximumHeight: CGFloat
    @ViewBuilder let field: () -> Content
    @State private var target: PhoneAgentEntry?
    @State private var message = ""
    @State private var previous = ""
    @State private var opened: UUID?
    @State private var sending = false
    @State private var addressedFocus = false
    @State private var failure: String?
    @State private var highlighted: String?
    @State private var dismissed: NSRange?
    private var held: NativePendingWrite? { model.pending.first { PhoneAgentMentions.owner(of: $0) == owner } }
    private var available: Bool { model.agentAccess == .ready && model.canRun && PhoneAgentMentions.supports(model.snapshot, owner: owner) }
    private var token: (range: NSRange, query: String)? {
        guard available, focused, !editor.composing, target == nil, let token = PhoneAgentMentions.token(text, selection: editor.selection),
              token.range != dismissed else { return nil }
        return token
    }
    private var blockingMaterial: Bool {
        guard let token, let range = Range(token.range, in: text) else { return hasMaterial }
        let remainder = text.replacingCharacters(in: range, with: "")
        return hasMaterial || mentions.team?.round(in: remainder) != nil
    }
    private var materialNotice: String { "协作只发送文字，请先移除附件、引用或成员。" }
    private func resolvedSuggestions(token: (range: NSRange, query: String)?, options: [PhoneAgentEntry]) -> MentionComposer {
        var input = mentions
        if let token {
            input.personal = .init(entries: options,
                blocked: blockingMaterial ? materialNotice : held == nil ? nil : "有待确认的协作请求",
                select: { choose($0, using: token.range) })
        }
        return input
    }
    var body: some View {
        let activeToken = token
        let tokenOptions: [PhoneAgentEntry] = activeToken.map {
            PhoneAgentMentions.options(model.snapshot, owner: owner, query: $0.query)
        } ?? []
        let activeSuggestions = resolvedSuggestions(token: activeToken, options: tokenOptions)
        VStack(alignment: .leading, spacing: 6) {
            if let held {
                HStack {
                    Label("协作发送结果未知", systemImage: "questionmark.circle")
                    Spacer()
                    Button("重试同一请求") { submit(held) }.buttonStyle(PhoneActionStyle(.quiet))
                        .disabled(!available || model.busy || sending || !model.transportReady)
                }.font(.caption).foregroundStyle(PhoneTheme.amber).padding(.horizontal, 16)
            }
            if let target, available {
                let hue = PhoneTheme.agentHue(target.avatar.hue)
                let plate = PhoneTheme.agentPlate(target.avatar.hue)
                HStack(spacing: 8) {
                    HStack(spacing: 6) {
                        AgentFace(avatar: target.avatar, size: 18, still: true)
                        Text("发给 " + PhoneConversation.visible(target.name))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(hue)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(plate, in: Capsule())
                    .overlay(Capsule().stroke(hue.opacity(0.28), lineWidth: PhoneSurface.border))

                    Text("协作提问")
                        .font(.caption2)
                        .foregroundStyle(PhoneTheme.muted)

                    Spacer(minLength: 4)

                    Button {
                        text = message; self.target = nil; failure = nil; focused = true
                    } label: {
                        HStack(spacing: 3) {
                            Text("取消")
                            Image(systemName: "xmark.circle.fill")
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(minHeight: 32)
                        .minimumTapArea()
                    }
                    .buttonStyle(PhonePressStyle())
                    .disabled(sending || held != nil)
                    .accessibilityLabel("移除接收者")
                }
                .padding(.horizontal, 14)
                if let failure { Text(failure).font(.caption).foregroundStyle(PhoneTheme.red).padding(.horizontal, 16) }
                let body = message.trimmingCharacters(in: .whitespacesAndNewlines)
                if body.utf16.count > PhoneAgentMentions.textLimit {
                    Text("协作消息过长，请缩短后发送。").font(.caption).foregroundStyle(PhoneTheme.amber).padding(.horizontal, 16)
                }
                let canSend = body.utf16.count <= PhoneAgentMentions.textLimit && !hasMaterial && model.transportReady && !model.busy && model.pending.isEmpty && !sending && !editor.composing
                    && !body.isEmpty
                ConversationInputBar(focused: $addressedFocus) {
                    Image(systemName: "at").foregroundStyle(hue).frame(width: 36, height: 44).accessibilityHidden(true)
                } editor: {
                    let hint = "请 " + PhoneConversation.visible(target.name) + " 协作…"
                    LocalTextEditor(text: $message, placeholder: hint, maximumLines: 6, focused: $addressedFocus, composing: $editor.composing,
                        commandKeys: canSend ? ["submit"] : [], onCommand: { if $0 == "submit" && canSend { send(to: target) } })
                        .overlay(alignment: .topLeading) { if message.isEmpty { PromptHint(text: hint) } }
                        .disabled(sending || held != nil)
                        .task(id: target.id) { await Task.yield(); addressedFocus = true }
                } action: {
                    Button { send(to: target) } label: {
                        Group {
                            if sending { ProgressView().controlSize(.small).tint(PhoneTheme.ink2) }
                            else { Image(systemName: "arrow.up").font(.system(size: 15, weight: .semibold)).foregroundStyle(canSend ? .white : PhoneTheme.faint) }
                        }
                        .frame(width: 36, height: 36)
                        .background(sending ? PhoneTheme.bubble : canSend ? PhoneTheme.accent : PhoneTheme.bubble, in: Circle())
                        .padding(4)
                        .contentShape(.interaction, Rectangle())
                        .contentShape(.hoverEffect, Circle().inset(by: 4))
                        .hoverEffect(.highlight)
                    }.buttonStyle(PhonePressStyle()).disabled(!canSend).accessibilityLabel("发送给" + PhoneConversation.visible(target.name))
                }
            } else {
                MentionSuggestions(input: activeSuggestions, maximumHeight: maximumHeight).padding(.horizontal, 12)
                if !mentions.handlesToken, let activeToken { picker(activeToken, options: tokenOptions) }
                field().environment(\.agentPickerKeys, pickerKeys(token: activeToken, options: tokenOptions, suggestions: activeSuggestions))
            }
        }
        .onAppear {
            opened = model.heldDrafts.opening
            if available, let draft = model.heldDrafts.addressedDraft(for: owner) {
                target = draft.target; message = draft.message; previous = draft.original
            }
        }
        .onChange(of: target?.id) { _, _ in remember() }
        .onChange(of: message) { _, _ in remember() }
        .onChange(of: text) { _, _ in dismissed = nil; highlighted = nil }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in target = nil; previous = ""; message = ""; failure = nil; sending = false }
    }
    private func remember() {
        guard let opened, available else { return }
        model.heldDrafts.address(target, owner: owner, message: message, original: previous, opening: opened)
    }
    private func picker(_ token: (range: NSRange, query: String), options: [PhoneAgentEntry]) -> some View {
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("选择协作 Agent").font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                Spacer()
                Button { dismissed = token.range } label: { PhoneActionLabel("关闭", systemImage: "xmark", iconOnly: true) }
                    .font(PhoneIcon.action).buttonStyle(.plain).foregroundStyle(PhoneTheme.ink)
            }.padding(.horizontal, 12)
            if blockingMaterial {
                Text(materialNotice).font(.caption).foregroundStyle(PhoneTheme.amber).padding([.horizontal, .bottom], 12)
            } else if options.isEmpty {
                Text(token.query.isEmpty ? "这台电脑上没有其他 Agent" : "没有匹配的 Agent").font(.subheadline)
                    .foregroundStyle(PhoneTheme.muted).padding([.horizontal, .bottom], 12)
            } else {
                ScrollViewReader { reader in
                    ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(options) { entry in
                            Button {
                                choose(entry, using: token.range)
                            } label: {
                                HStack(spacing: 10) {
                                    AgentFace(avatar: entry.avatar, size: 32, face: entry.face, still: true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(PhoneConversation.visible(entry.name)).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                        if !entry.duty.isEmpty { Text(PhoneConversation.visible(entry.duty)).font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
                                    }
                                    Spacer()
                                    if !entry.available { Text("不可用").font(.caption).foregroundStyle(PhoneTheme.muted) }
                                }.padding(.horizontal, 12).frame(height: 48).contentShape(Rectangle())
                                    .background((highlighted ?? options.first(where: \.available)?.id) == entry.id ? PhoneTheme.bubble : .clear)
                            }.buttonStyle(.plain).disabled(!entry.available || held != nil).id(entry.id)
                        }
                    }
                    }.onChange(of: highlighted) { _, id in if let id { reader.scrollTo(id) } }
                }.frame(height: min(144, CGFloat(options.count) * 48))
            }
        }.padding(.bottom, 3)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border).allowsHitTesting(false)).padding(.horizontal, 12)
    }
    private func choose(_ entry: PhoneAgentEntry, using token: NSRange) {
        guard !editor.composing, !blockingMaterial, held == nil, let range = Range(token, in: text) else { return }
        previous = text; message = text.replacingCharacters(in: range, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        target = entry; failure = nil; focused = true
    }
    private func pickerKeys(token: (range: NSRange, query: String)?, options: [PhoneAgentEntry], suggestions: MentionComposer) -> AgentPickerKeys {
        guard let token else { return AgentPickerKeys() }
        if mentions.handlesToken {
            return AgentPickerKeys(keys: suggestions.keys, select: { _ = suggestions.handle($0) })
        }
        let entries = options.filter(\.available)
        var keys = [UIKeyCommand.inputEscape]
        if !blockingMaterial && !entries.isEmpty { keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, "\r", "\t"] }
        return AgentPickerKeys(keys: keys, select: { key in
            if key == UIKeyCommand.inputEscape { dismissed = token.range; return }
            guard !entries.isEmpty else { return }
            let at = entries.firstIndex { $0.id == highlighted } ?? 0
            if key == UIKeyCommand.inputUpArrow { highlighted = entries[max(0, at - 1)].id }
            else if key == UIKeyCommand.inputDownArrow { highlighted = entries[min(entries.count - 1, highlighted == nil ? 0 : at + 1)].id }
            else { choose(entries[at], using: token.range) }
        })
    }
    private func send(to entry: PhoneAgentEntry) {
        guard !editor.composing, !hasMaterial, !sending, model.pending.isEmpty else { return }
        guard PhoneAgentMentions.options(model.snapshot, owner: owner, query: "").contains(where: { $0.id == entry.id && $0.available }) else {
            failure = "这位 Agent 已不在这台电脑上或暂时不可用。"; return
        }
        guard let write = try? PhoneAgentMentions.request(owner: owner, target: entry.id, text: message) else { return }
        submit(write)
    }
    private func submit(_ write: NativePendingWrite) {
        guard available, !sending, let transport = model.installedTransport, transport.valid else { return }
        let window = model.privateSnapshot.epoch, host = model.generation, retry = held?.requestId == write.requestId
        sending = true
        Task {
            let result = await model.write(write, refresh: false, on: transport, mustBePending: retry, permitted: {
                model.tab == .agents && model.agentPath.first == owner && available
            })
            guard model.generation == host, model.privateSnapshot.accepts(window) else { return }
            sending = false; consultation.revision += 1
            switch result {
            case .done:
                if text == previous { text = "" }
                target = nil; message = ""; previous = ""; failure = nil; remember()
            case let .refused(reason):
                if target == nil, let input = try? NativeJSON.decode(write.body), let id = input["target"]["customAgentId"].string {
                    target = PhoneAgents.entry(model.snapshot, id: id); previous = text; message = input["text"].string ?? ""
                }
                failure = PhoneConversation.visible(reason.message)
                if target == nil, let failure { model.notify(failure) }
            case .unknown: break
            case .failed: failure = "暂时无法发送，请再试一次。"
            }
        }
    }
}

struct AgentMentionMenuItem: View {
    @ObservedObject var editor: SlashComposerState
    @Binding var text: String
    @Binding var focused: Bool
    var body: some View {
        Button("联系其他 Agent", systemImage: "at") {
            let range = Range(editor.selection, in: text) ?? text.endIndex..<text.endIndex
            let left = text[..<range.lowerBound]
            let insert = left.last.map { $0.isWhitespace ? "@" : " @" } ?? "@"
            let start = left.utf16.count + insert.utf16.count
            text.replaceSubrange(range, with: insert)
            editor.selection = NSRange(location: start, length: 0)
            editor.selectionRequest = EditorSelectionRequest(text: text, range: editor.selection); focused = true
        }.disabled(editor.composing)
    }
}
