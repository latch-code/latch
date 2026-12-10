import LatchNativeCore
import SwiftUI

/** At the original topic, read only its own reply records. All entry points select a single bound turn. */
struct SourceReplyTopicEntry: View {
    @EnvironmentObject private var model: PhoneModel
    let session: String
    @State private var rows: [PhoneSourceReply.Summary] = []
    @State private var target: PhoneSourceReply.Target?
    private var visible: Bool {
        model.agentAccess == .ready && model.connected && model.hasContentWindow && model.sessionId == session
            && PhoneSourceReply.visibleSession(model.snapshot, session: session)
    }
    private var signature: String {
        model.snapshot["sourceReplyAttention"].array.filter { $0["sessionId"].string == session }
            .map { "\($0.id):\($0["revision"].integer ?? 0)" }.joined(separator: "|")
    }
    var body: some View {
        Group {
            if visible, !rows.isEmpty {
                Menu {
                    ForEach(rows) { row in
                        Button { target = row.target } label: {
                            Text(verbatim: PhoneConversation.visible(row.destination) + " · " + row.statusText)
                        }
                    }
                } label: { Label("回复原消息", systemImage: "arrowshape.turn.up.left") }
                    .font(.subheadline).padding(.horizontal, 16).frame(minHeight: 44)
            }
        }
        .task(id: [session, String(visible), model.generation.uuidString, model.privateSnapshot.epoch.uuidString, signature, model.snapshot["sourceReplyRevision"].string ?? "", model.currentSummary["status"].string ?? ""]) {
            guard visible, let path = PhoneSourceReply.listPath(session) else { rows = []; return }
            let host = model.generation, window = model.privateSnapshot.epoch
            let next = await model.readAgentPart(path)
            guard !Task.isCancelled, host == model.generation, model.privateSnapshot.accepts(window), visible else { return }
            if case let .ready(value) = next { rows = value["replies"].array.compactMap { PhoneSourceReply.Summary($0, session: session) } }
            else { rows = [] }
        }
        .sheet(item: $target) { SourceReplySheet(target: $0) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in rows = []; target = nil }
        .onChange(of: session) { _, _ in rows = []; target = nil }
        .onChange(of: visible) { _, ready in if !ready { rows = []; target = nil } }
    }
}

struct SourceReplySheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let target: PhoneSourceReply.Target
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
                                    .padding(8).background(PhoneTheme.selectedRow, in: RoundedRectangle(cornerRadius: 10))
                                if editRevision != reply.revision {
                                    Text("草稿已在其他设备修改，请核对新版本。").foregroundStyle(PhoneTheme.amber)
                                    Button("载入最新草稿") { edit = reply.text; editRevision = reply.revision }.buttonStyle(PhoneActionStyle(.secondary))
                                } else {
                                    Button("保存草稿") { submit(try? reply.write(.save(editing))) }
                                        .buttonStyle(PhoneActionStyle(.primary))
                                        .disabled(blocked || !model.canRun || editing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || editing.utf16.count > 4000)
                                }
                                Button("取消编辑") { edit = nil; editRevision = nil }.buttonStyle(PhoneActionStyle(.quiet)).disabled(working)
                            } else {
                                if !reply.text.isEmpty { field("完整回复正文", reply.text) }
                                if reply.status.editable {
                                    if model.canRun {
                                        Button(reply.status == .available ? "起草回复" : "编辑草稿") { edit = reply.text; editRevision = reply.revision }
                                            .buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
                                        if reply.status == .available, let words = selectedAnswer {
                                            Button("用这轮助手答复起草") { edit = words; editRevision = reply.revision }
                                                .buttonStyle(PhoneActionStyle(.quiet)).disabled(blocked)
                                        }
                                    }
                                    if reply.status == .draft {
                                        Button("批准并发送") { submit(try? reply.write(.approve)) }
                                            .buttonStyle(PhoneActionStyle(.primary)).disabled(blocked || !model.canApproveElevated)
                                        if !model.canApproveElevated { Text("这台设备没有高风险审批权限").font(.footnote).foregroundStyle(PhoneTheme.muted) }
                                        Button("拒绝") { submit(try? reply.write(.reject)) }.buttonStyle(PhoneActionStyle(.secondary)).disabled(blocked)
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
