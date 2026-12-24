import LatchNativeCore
import SwiftUI

extension EnvironmentValues {
    @Entry var larkReplyTurns: [String: PhoneSourceReply.Summary] = [:]
}

private struct LarkTurnRead {
    var reply: PhoneSourceReply?
    var failed = false
    var reload: () -> Void = {}
}

private extension EnvironmentValues {
    @Entry var larkTurnRead = LarkTurnRead()
}

/** At the original topic, read only its own reply records. All entry points select a single bound turn. */
struct SourceReplyTopicEntry: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    let session: String
    private struct Index {
        let session: String
        let host: UUID
        let window: UUID
        let rows: [PhoneSourceReply.Summary]
        let larkTurns: [String: PhoneSourceReply.Summary]
    }
    @State private var index: Index?
    @State private var target: PhoneSourceReply.Target?
    private var visible: Bool {
        model.tab == .agents && model.agentAccess == .ready && model.connected && model.hasContentWindow && model.sessionId == session
            && PhoneSourceReply.visibleSession(model.snapshot, session: session)
    }
    private var signature: String {
        model.snapshot["sourceReplyAttention"].array.filter { $0["sessionId"].string == session }
            .map { "\($0.id):\($0["revision"].integer ?? 0)" }.joined(separator: "|")
    }
    private var resolvedIndex: Index? {
        if visible, let index, index.host == model.generation, index.window == model.privateSnapshot.epoch, index.session == session {
            return index
        }
        guard visible, let path = PhoneSourceReply.listPath(session), let cached = model.cachedAgentPart(path) else { return nil }
        let rows = cached["replies"].array.compactMap { PhoneSourceReply.Summary($0, session: session) }
        let larkTurns = rows.reduce(into: [String: PhoneSourceReply.Summary]()) { turns, row in
            if row.lark { turns[row.target.turn] = row }
        }
        return Index(session: session, host: model.generation, window: model.privateSnapshot.epoch, rows: rows, larkTurns: larkTurns)
    }
    func body(content: Content) -> some View {
        let current = resolvedIndex
        content
            .environment(\.larkReplyTurns, current?.larkTurns ?? [:])
            .safeAreaInset(edge: .top, spacing: 0) {
                if let rows = current?.rows, !rows.isEmpty {
                    Menu {
                        ForEach(rows) { row in
                            Button { target = row.target } label: {
                                Text(verbatim: PhoneConversation.visible(row.destination) + " · " + row.statusText)
                            }
                        }
                    } label: { Label("回复原消息", systemImage: "arrowshape.turn.up.left") }
                        .font(.subheadline)
                        .padding(.horizontal, 16)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .background(PhoneTheme.canvas)
                        .overlay(alignment: .bottom) {
                            Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                        }
                }
            }
            .task(id: [session, String(visible), model.generation.uuidString, model.privateSnapshot.epoch.uuidString, signature, model.snapshot["sourceReplyRevision"].string ?? "", model.currentSummary["status"].string ?? ""]) {
                guard visible, let path = PhoneSourceReply.listPath(session) else { index = nil; return }
                let host = model.generation, window = model.privateSnapshot.epoch
                await model.yieldWhileOpeningPrimaryBody()
                guard !Task.isCancelled, host == model.generation, model.privateSnapshot.accepts(window), visible else { return }
                let next = await model.readAgentPart(path)
                guard !Task.isCancelled, host == model.generation, model.privateSnapshot.accepts(window), visible else { return }
                guard case let .ready(value) = next else { if index == nil { index = nil }; return }
                let rows = value["replies"].array.compactMap { PhoneSourceReply.Summary($0, session: session) }
                let larkTurns = rows.reduce(into: [String: PhoneSourceReply.Summary]()) { turns, row in
                    if row.lark { turns[row.target.turn] = row }
                }
                index = Index(session: session, host: host, window: window, rows: rows, larkTurns: larkTurns)
            }
            .sheet(item: $target) { SourceReplySheet(target: $0) }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in index = nil; target = nil }
            .onChange(of: session) { _, _ in index = nil; target = nil }
            .onChange(of: visible) { _, ready in if !ready { index = nil; target = nil } }
    }
}

/** The same verified body appears in the conversation and its receipt. Rendering never opens a project file. */
private struct SourceReplyBody: View {
    let reply: PhoneSourceReply
    var body: some View {
        let text = PhoneConversation.visible(reply.text)
        if reply.deliveredMarkdown {
            MarkdownView(text: text, inert: true, cacheParsedText: false)
        } else {
            Text(verbatim: text).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/** Only mounted Lark turns read details. The incoming bubble and the delivered answer share that read. */
struct LarkTurnReceipt: ViewModifier {
    let row: PhoneSourceReply.Summary?

    func body(content: Content) -> some View {
        if let row { content.modifier(LarkTurnReceiptReader(row: row)) }
        else { content }
    }
}

private struct LarkTurnReceiptReader: ViewModifier {
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.phoneModel) private var phone
    let row: PhoneSourceReply.Summary
    @State private var reply: PhoneSourceReply?
    @State private var loadedWindow: UUID?
    @State private var failed = false
    @State private var attempt = 0

    func body(content: Content) -> some View {
        let target = row.target
        let resolvedReply: PhoneSourceReply? = {
            if window.open, window.epoch == loadedWindow, reply?.target == target, (reply?.revision ?? 0) >= row.revision {
                return reply
            }
            guard window.open, window.session == target.session, let model = phone.model,
                  let cached = model.cachedAgentPart(target.path),
                  let received = PhoneSourceReply(cached["reply"], session: target.session),
                  received.lark, received.target == target, received.revision >= row.revision else { return nil }
            return received
        }()
        content
            .environment(\.larkTurnRead, LarkTurnRead(reply: resolvedReply, failed: window.open && failed && resolvedReply == nil, reload: { attempt += 1 }))
            .task(id: [target.id, row.status.rawValue, String(row.revision), window.epoch?.uuidString ?? "", String(window.open), String(attempt)]) {
                failed = false
                guard window.open, window.session == target.session, let model = phone.model, let epoch = window.epoch,
                      model.tab == .agents, model.generation == window.host, model.privateSnapshot.accepts(epoch),
                      PhoneSourceReply.visibleSession(model.snapshot, session: target.session) else { reply = nil; return }
                if attempt == 0, let cached = model.cachedAgentPart(target.path),
                   let received = PhoneSourceReply(cached["reply"], session: target.session),
                   received.lark, received.target == target, received.revision >= row.revision {
                    loadedWindow = epoch
                    reply = received
                    return
                }
                let next = await model.readAgentPart(target.path)
                guard !Task.isCancelled, model.privateSnapshot.accepts(epoch), model.sessionId == target.session else { return }
                if case let .ready(value) = next, let received = PhoneSourceReply(value["reply"], session: target.session),
                   received.lark, received.target == target, received.revision >= row.revision {
                    loadedWindow = epoch; reply = received
                } else { reply = nil; failed = true }
            }
            .onChange(of: window.epoch) { _, _ in reply = nil; loadedWindow = nil; failed = false }
    }
}

struct LarkIncomingBubble: View {
    @Environment(\.larkTurnRead) private var read
    let message: NativeJSON

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let reply = read.reply {
                Text(verbatim: PhoneConversation.visible(reply.chatByline)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                ConversationText(text: PhoneConversation.visible(reply.chatBody ?? reply.message))
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.bubble))
                if reply.chatTruncated || reply.chatBody == nil {
                    DisclosureGroup("查看原始输入") { Text(verbatim: PhoneConversation.visible(message["text"].string ?? "")) }.font(PhoneTheme.caption)
                }
            } else if read.failed {
                Button("重新读取飞书来信", action: read.reload).font(PhoneTheme.caption)
                DisclosureGroup("查看原始输入") { Text(verbatim: PhoneConversation.visible(message["text"].string ?? "")) }.font(PhoneTheme.caption)
            } else {
                Text("正在读取飞书来信…").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
        .containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width * 0.86 }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct DeliveredLarkReply: View {
    @Environment(\.larkTurnRead) private var read
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.phoneModel) private var phone
    let target: PhoneSourceReply.Target
    let original: String?
    @State private var details = false
    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let reply = read.reply, reply.status == .sent {
                SourceReplyBody(reply: reply)
                HStack(spacing: 12) {
                    Button { details = true } label: {
                        Label("已发送到飞书", systemImage: "checkmark")
                            .frame(minHeight: 32)
                            .minimumTapArea()
                    }
                    .buttonStyle(.plain)
                    Button {
                        guard let epoch = window.epoch, let model = phone.model, model.connected, model.sessionId == target.session,
                              model.privateSnapshot.accepts(epoch) else { return }
                        LocalClipboard.copy(reply.text); copied = true
                        copyTask?.cancel()
                        copyTask = Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            if !Task.isCancelled { copied = false }
                        }
                    } label: {
                        Label(copied ? "已复制" : "复制已发送的回复", systemImage: copied ? "checkmark" : "doc.on.doc")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 32, minHeight: 32)
                            .minimumTapArea()
                    }
                    .buttonStyle(.plain)
                }.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            } else if read.failed {
                Button("重新读取已发送回复", action: read.reload).font(PhoneTheme.caption)
            } else if window.open {
                Text("正在读取已发送回复…").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
        .onDisappear { copyTask?.cancel() }
        .sheet(isPresented: $details) { SourceReplySheet(target: target, agentOriginal: original) }
    }
}

struct SourceReplySheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let target: PhoneSourceReply.Target
    var agentOriginal: String? = nil
    @State private var reply: PhoneSourceReply?
    @State private var read = PhoneAgentRead.loading
    @State private var refreshId = 0
    @State private var edit: String?
    @State private var editRevision: Int?
    @State private var working = false
    @State private var presented = true

    private var visible: Bool {
        presented && model.agentAccess == .ready && model.hasContentWindow && model.connected
            && PhoneSourceReply.visibleSession(model.snapshot, session: target.session)
    }
    private var pending: NativePendingWrite? {
        model.writesAwaitingConfirmation.first { write in
            let route = PhoneSourceReply.Write(write)
            return route?.id == target.id && route?.session == target.session
        }
    }
    private var latestRevision: String {
        String(model.snapshot["sourceReplyAttention"].array.first { $0["id"].string == target.id }?["revision"].integer ?? 0)
    }
    private var blocked: Bool { working || model.busy || !model.transportReady || !model.pending.isEmpty }
    var body: some View {
        NavigationStack {
            ScrollView {
                if visible {
                    if let reply {
                        VStack(alignment: .leading, spacing: 16) {
                            if reply.lark {
                                if reply.status.editable {
                                    field("发送账号", reply.account)
                                    field("回复到", reply.destination)
                                }
                                field(reply.chatName ?? "飞书来信", reply.chatBody ?? reply.message)
                                if reply.chatTruncated || reply.chatBody == nil { Text("原消息摘要").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                            } else {
                                field("发送账号", reply.account)
                                field("回复到", reply.destination)
                                field("原消息", reply.message)
                            }
                            Divider()
                            Text(reply.statusText).font(.headline).foregroundStyle(reply.status == .unknown || reply.status == .draft ? PhoneTheme.amber : PhoneTheme.ink)
                            if let editing = edit, reply.status.editable {
                                Text("将发送的完整正文").font(.subheadline.weight(.semibold))
                                LocalTextEditor(text: Binding(get: { edit ?? "" }, set: { edit = $0 }), placeholder: "回复正文", maximumLines: 10, minimumLines: 3)
                                    .padding(8).background(PhoneTheme.selectedRow, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                                if editRevision != reply.revision {
                                    Text("草稿已在其他设备修改，请核对新版本。").foregroundStyle(PhoneTheme.amber)
                                    HStack(spacing: 10) {
                                        Button("载入最新草稿") { edit = reply.text; editRevision = reply.revision }
                                            .buttonStyle(PhoneActionStyle(.secondary))
                                        Button("取消编辑") { edit = nil; editRevision = nil }
                                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(working)
                                        Spacer(minLength: 0)
                                    }
                                } else {
                                    HStack(spacing: 10) {
                                        Button {
                                            submit(try? reply.write(.save(editing)))
                                        } label: {
                                            HStack(spacing: 6) {
                                                if working { ProgressView().controlSize(.mini) }
                                                Text("保存草稿")
                                            }
                                        }
                                            .buttonStyle(PhoneActionStyle(.primary))
                                            .disabled(blocked || !model.canRun || editing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || editing.utf16.count > 4000)
                                        Button("取消编辑") { edit = nil; editRevision = nil }
                                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(working)
                                        Spacer(minLength: 0)
                                    }
                                }
                            } else {
                                if reply.deliveredMarkdown {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text("回复正文").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                                        SourceReplyBody(reply: reply)
                                    }
                                } else if !reply.text.isEmpty { field("完整回复正文", reply.text) }
                                if reply.status.editable {
                                    if reply.status == .draft {
                                        ViewThatFits(in: .horizontal) {
                                            HStack(spacing: 10) {
                                                Button("批准并发送") { submit(try? reply.write(.approve)) }
                                                    .buttonStyle(PhoneActionStyle(.primary)).disabled(blocked || !model.canApproveElevated)
                                                if model.canRun {
                                                    Button("编辑草稿") { edit = reply.text; editRevision = reply.revision }
                                                        .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                }
                                                Button("拒绝") { submit(try? reply.write(.reject)) }
                                                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                Spacer(minLength: 0)
                                            }
                                            VStack(alignment: .leading, spacing: 8) {
                                                Button("批准并发送") { submit(try? reply.write(.approve)) }
                                                    .buttonStyle(PhoneActionStyle(.primary)).disabled(blocked || !model.canApproveElevated)
                                                HStack(spacing: 10) {
                                                    if model.canRun {
                                                        Button("编辑草稿") { edit = reply.text; editRevision = reply.revision }
                                                            .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                    }
                                                    Button("拒绝") { submit(try? reply.write(.reject)) }
                                                        .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                }
                                            }
                                        }
                                        if !model.canApproveElevated {
                                            Text("这台设备没有高风险审批权限").font(.footnote).foregroundStyle(PhoneTheme.muted)
                                        }
                                    } else if model.canRun {
                                        ViewThatFits(in: .horizontal) {
                                            HStack(spacing: 10) {
                                                Button("起草回复") { edit = reply.text; editRevision = reply.revision }
                                                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                if reply.status == .available, let words = selectedAnswer {
                                                    Button("用这轮助手答复起草") { edit = words; editRevision = reply.revision }
                                                        .buttonStyle(PhoneActionStyle(.quiet)).disabled(blocked)
                                                }
                                                Spacer(minLength: 0)
                                            }
                                            VStack(alignment: .leading, spacing: 8) {
                                                Button("起草回复") { edit = reply.text; editRevision = reply.revision }
                                                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                                if reply.status == .available, let words = selectedAnswer {
                                                    Button("用这轮助手答复起草") { edit = words; editRevision = reply.revision }
                                                        .buttonStyle(PhoneActionStyle(.quiet)).disabled(blocked)
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if let policy = reply.policy {
                                DisclosureGroup("后续消息 · " + (policy.direct ? "直接回复" : "先审后发")) {
                                    VStack(alignment: .leading, spacing: 8) {
                                        Text(policy.groupMentions ? "直接回复会发给群里 @ 机器人的消息，群成员都能看到答复。" : "设置仅适用于这个机器人和此私聊。")
                                            .font(.footnote).foregroundStyle(PhoneTheme.muted)
                                        if model.hasScope("admin") {
                                            if policy.direct {
                                                Button("恢复先审后发") { submit(try? reply.requireReview()) }
                                                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                            } else {
                                                Text("可在执行电脑上开启直接回复。").font(.footnote).foregroundStyle(PhoneTheme.muted)
                                            }
                                        }
                                    }.frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                            if reply.lark && !reply.status.editable {
                                DisclosureGroup("发送详情") {
                                    VStack(alignment: .leading, spacing: 8) {
                                        field("发送账号", reply.account)
                                        field("回复到", reply.destination)
                                        if let receipt = reply.receipt { field("送达回执", receipt) }
                                        if let draft = reply.differingDraft(agentOriginal) { field("助手原文", draft) }
                                    }.frame(maxWidth: .infinity, alignment: .leading)
                                }
                            } else if let receipt = reply.receipt { field("送达回执", receipt) }
                            if reply.status == .unknown { Text("消息可能已经送达，请核对原请求或原会话。").foregroundStyle(PhoneTheme.amber) }
                            if reply.status == .unknown || reply.status == .sending {
                                Button("核对发送状态") { refreshId += 1 }.buttonStyle(PhoneActionStyle(.secondary)).disabled(working)
                            }
                            if let pending {
                                Button(reply.status.editable ? "重试同一请求" : "核对原提交回执") { submit(pending) }.buttonStyle(PhoneActionStyle(.secondary)).disabled(working || model.busy)
                            }
                        }.frame(maxWidth: 640, alignment: .leading).padding(20).frame(maxWidth: .infinity)
                    } else if case .ready = read {
                        Text("这条原消息的回复已不可用").foregroundStyle(PhoneTheme.muted).padding()
                    } else { AgentReadState(read: read, retry: { refreshId += 1 }) }
                }
            }
            .navigationTitle(reply?.lark == true ? "飞书对话" : "回复原消息").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() } } }
        }
        .task(id: [String(refreshId), latestRevision, model.snapshot["sourceReplyRevision"].string ?? "", String(visible), model.privateSnapshot.epoch.uuidString, model.generation.uuidString]) {
            guard visible else { reply = nil; read = .closed; return }
            let host = model.generation, window = model.privateSnapshot.epoch
            if reply == nil, let cached = model.cachedAgentPart(target.path),
               let seeded = PhoneSourceReply(cached["reply"], session: target.session),
               seeded.target == target {
                read = .ready(.null)
                reply = seeded
            }
            let next = await model.readAgentPart(target.path)
            guard !Task.isCancelled, host == model.generation, model.privateSnapshot.accepts(window), visible else { return }
            if case let .ready(value) = next {
                read = .ready(.null)
                let selected = PhoneSourceReply(value["reply"], session: target.session)
                reply = selected?.target == target ? selected : nil
            } else { reply = nil; read = next }
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in edit = nil; reply = nil; dismiss() }
        .onChange(of: model.generation) { _, _ in edit = nil; reply = nil; dismiss() }
        .onChange(of: visible) { _, allowed in if !allowed { edit = nil; reply = nil; dismiss() } }
        .onDisappear { presented = false; edit = nil; reply = nil }
        .interactiveDismissDisabled(edit != nil || working)
        .presentationDetents([.large])
    }

    private var selectedAnswer: String? {
        guard model.detail["summary"]["id"].string == target.session,
              let turn = PhoneConversation.turns(model.detail["messages"].array).first(where: { $0.user?["requestId"].string == target.turn }) else { return nil }
        return turn.replies.last(where: { $0["role"].string == "assistant" && !$0["interrupted"].bool && ($0["state"].string == nil || $0["state"].string == "completed") })?["text"].string
    }
    private func field(_ label: String, _ words: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
            Text(verbatim: PhoneConversation.visible(words)).fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    private func submit(_ write: NativePendingWrite?) {
        guard visible, !working, let write, let route = PhoneSourceReply.Write(write),
              route.permitted(write, in: model.snapshot),
              model.pending.allSatisfy({ $0.requestId == write.requestId }) else { return }
        let host = model.generation, window = model.privateSnapshot.epoch
        working = true
        Task {
            let done = await model.submit(write) { visible && model.generation == host && model.privateSnapshot.accepts(window) && route.permitted(write, in: model.snapshot) }
            guard visible, model.generation == host, model.privateSnapshot.accepts(window) else { return }
            if done { edit = nil; editRevision = nil }
            working = false; refreshId += 1
        }
    }
}
