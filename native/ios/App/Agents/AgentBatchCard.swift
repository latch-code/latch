import LatchNativeCore
import SwiftUI

/** Build the indices once when the Host changes a batch, not on each streamed token. */
struct AgentBatchPage {
    let window: UUID?
    let rows: [PhoneAgentBatch]
    let byMessage: [String: [PhoneAgentBatch]]
    let mentions: Set<String>
    let handoffs: Set<String>
    let failed: Bool

    init(window: UUID? = nil, rows: [PhoneAgentBatch] = [], failed: Bool = false) {
        self.window = window; self.rows = rows; self.failed = failed
        byMessage = Dictionary(grouping: rows, by: \.message)
        mentions = Set(rows.flatMap { $0.items.compactMap(\.mentionId) })
        handoffs = Set(rows.flatMap { $0.items.compactMap(\.handoffId) })
    }
    @MainActor func visible(_ model: PhoneModel, owner: String, session: String) -> Bool {
        model.agentAccess == .ready && model.tab == .agents && model.agentPath.first == owner &&
            model.privateSnapshot.epoch == window && model.snapshot["catalog"]["features"]["agentBatches"].bool &&
            model.sessionId == session && PhoneAgentChat.session(model.snapshot, owner: owner) == session &&
            (rows.isEmpty || (rows.first?.owner == owner && rows.first?.session == session))
    }
}

extension AgentMentionSession {
    func observeBatches(_ model: PhoneModel, owner: String, session: String?) async {
        let host = model.generation, window = model.privateSnapshot.epoch
        let empty = AgentBatchPage(window: window)
        guard let session, let path = PhoneAgentBatch.path(owner), empty.visible(model, owner: owner, session: session) else {
            if !Task.isCancelled && batchPage.window != nil { batchPage = .init() }
            return
        }
        guard model.connected else { return }
        if batchPage.rows.isEmpty, let cached = model.cachedAgentPart(path), case let .array(all) = cached["batches"] {
            let seeded = all.compactMap { PhoneAgentBatch($0, owner: owner) }.filter { $0.session == session }
            if seeded.count == all.count && Set(seeded.map(\.id)).count == seeded.count {
                batchPage = AgentBatchPage(window: window, rows: seeded)
            }
        }
        // Yield briefly while the critical session body is loading so auxiliary batch reads never steal Relay cells.
        if model.openingSessionId != nil {
            do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            guard !Task.isCancelled, model.generation == host, empty.visible(model, owner: owner, session: session) else { return }
        }
        repeat {
            let response = await model.readAgentPart(path)
            guard !Task.isCancelled, model.generation == host, empty.visible(model, owner: owner, session: session) else { return }
            guard case let .ready(value) = response, case let .array(all) = value["batches"] else {
                if response != .loading { batchPage = AgentBatchPage(window: window, failed: true) }
                return
            }
            let rows = all.compactMap { PhoneAgentBatch($0, owner: owner) }.filter { $0.session == session }
            let failed = rows.count != all.count || Set(rows.map(\.id)).count != rows.count
            if failed { batchPage = AgentBatchPage(window: window, failed: true); return }
            if rows != batchPage.rows || batchPage.failed || batchPage.window != window {
                batchPage = AgentBatchPage(window: window, rows: rows)
            }
            let active = rows.contains { $0.active || $0.allowAdditions }
            do { try await Task.sleep(for: .seconds(active ? 3 : 30)) } catch { return }
        } while !Task.isCancelled
    }
}

struct AgentBatchCard: View {
    @EnvironmentObject private var model: PhoneModel
    let frame: AgentFrame
    let batch: PhoneAgentBatch
    let returns: [String: PhoneReturnedResult]
    @State private var confirmingStop = false
    @State private var saving = false
    @State private var state: PhoneAgentWrite?
    @State private var expanded = false
    private var current: Bool {
        frame.batches.visible(model, owner: batch.owner, session: batch.session) &&
            frame.mentions.batchPage.byMessage[batch.message]?.first(where: { $0.id == batch.id })?.revision == batch.revision
    }
    private var locked: Bool {
        !current || !model.canRun || !model.transportReady || model.busy || saving || !model.pending.isEmpty
    }
    private var summary: String {
        if batch.stopping { return "正在停止" }
        if batch.paused { return "已暂停派发" }
        if batch.approvals > 0 { return "\(batch.approvals) 项待审批" }
        if !batch.active { return "分工结果" }
        return "分工进度"
    }
    private var items: [PhoneAgentBatch.Item] {
        if !batch.active { return batch.items }
        // Stable partition keeps every pending human decision visible before the rest of the group.
        return batch.items.filter { $0.status == "waiting-approval" } + batch.items.filter { $0.status != "waiting-approval" }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Label(summary, systemImage: batch.approvals > 0 ? "hand.raised" : "checklist")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(batch.approvals > 0 ? PhoneTheme.amber : PhoneTheme.ink)
                Spacer()
                Text("\(batch.completed) / \(batch.items.count) 已结束").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
            }
            if !model.connected {
                Text("上次确认的状态，重新连接后更新").font(.caption).foregroundStyle(PhoneTheme.muted)
            }
            if batch.active {
                ProgressView(value: Double(batch.completed), total: Double(batch.items.count)).tint(PhoneTheme.accent)
            }
            if batch.allowAdditions {
                HStack {
                    Text("本轮允许同配置追加").font(.caption).foregroundStyle(PhoneTheme.amber)
                    Spacer()
                    Button("撤回追加授权") { submit(.revoke) }.buttonStyle(PhoneActionStyle(.quiet)).disabled(locked)
                }
            }
            let rows = items
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(rows.prefix(expanded ? rows.count : 6)) { item in
                    Divider()
                    AgentBatchRow(frame: frame, batch: batch, item: item, result: item.handoffId.flatMap { returns[$0] })
                }
            }
            if rows.count > 6 {
                Button(expanded ? "收起" : "查看全部 \(rows.count) 项") { expanded.toggle() }.buttonStyle(PhoneActionStyle(.quiet))
            }
            if batch.canPause || batch.canStop {
                HStack {
                    if batch.canPause {
                        Button(batch.paused ? "继续派发" : "暂停派发") { submit(batch.paused ? .resume : .pause) }
                            .buttonStyle(PhoneActionStyle(.secondary)).accessibilityHint("只影响还未启动的任务")
                    }
                    Spacer()
                    if batch.canStop {
                        Button("停止分工", role: .destructive) { confirmingStop = true }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                }.disabled(locked)
                if batch.canPause { Text("暂停只影响未启动的工作。").font(.caption).foregroundStyle(PhoneTheme.muted) }
            }
            if let state, state != .unknown { WriteNotice(state: state, reload: refresh) }
        }
        .padding(14).background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(PhoneTheme.lineStrong))
        .confirmationDialog("停止这次分工？", isPresented: $confirmingStop, titleVisibility: .visible) {
            Button("停止分工", role: .destructive) { submit(.stop) }
            Button("取消", role: .cancel) {}
        } message: {
            Text("取消未启动的工作，撤回追加授权，尝试停止新建代码会话的首轮任务。已发出的咨询会继续，已有改动保留。")
        }
        .onChange(of: batch.revision) { _, _ in confirmingStop = false }
    }
    private func refresh() { frame.mentions.batchRevision += 1 }
    private func submit(_ action: PhoneAgentBatch.Action) {
        guard !locked, let write = try? batch.write(action) else { return }
        saving = true; state = nil
        Task {
            defer { saving = false }
            guard current else { return }
            state = await model.writeAgent(write)
            if current { refresh() }
        }
    }
}

private struct AgentBatchRow: View {
    @EnvironmentObject private var model: PhoneModel
    let frame: AgentFrame
    let batch: PhoneAgentBatch
    let item: PhoneAgentBatch.Item
    let result: PhoneReturnedResult?
    @State private var expanded = false
    private var tint: Color {
        switch item.status {
        case "failed", "blocked": PhoneTheme.red
        case "waiting-approval", "unknown": PhoneTheme.amber
        default: PhoneTheme.muted
        }
    }
    private var route: PhoneAgentMentionDestination? {
        guard item.consult, let id = item.mentionId, let row = frame.mentions.rows.first(where: { $0.id == id }),
              row.source == batch.owner, row.targetSession == item.target || item.target == nil else { return nil }
        let target = PhoneAgents.entry(model.snapshot, id: row.target, windowOpen: model.hasContentWindow)
        return row.destination(in: model.snapshot, entry: target)
    }
    private var target: String? {
        guard !item.consult, let session = item.target, PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: session) else { return nil }
        return session
    }
    private var current: Bool { frame.batches.visible(model, owner: batch.owner, session: batch.session) }
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button { expanded.toggle() } label: {
                    HStack(spacing: 8) {
                        Image(systemName: item.consult ? "bubble.left" : "terminal").font(.caption).foregroundStyle(PhoneTheme.muted)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(PhoneConversation.visible(item.name)).font(.subheadline.weight(.medium))
                            if !item.consult && !item.goal.isEmpty && item.summary == nil && !expanded {
                                Text(PhoneConversation.visible(item.goal)).font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                        }.multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        if item.status != "waiting-approval" || (target == nil && route == nil) {
                            Text(item.words).font(.caption).foregroundStyle(tint)
                        }
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2).foregroundStyle(PhoneTheme.muted)
                    }.contentShape(Rectangle()).frame(minHeight: 44)
                }.buttonStyle(.plain).accessibilityValue(expanded ? "已展开" : "已收起")
                if item.status == "waiting-approval", target != nil || route != nil {
                    Button("查看请求") { open() }.buttonStyle(PhoneActionStyle(.secondary))
                }
            }
            if item.status == "waiting" && !item.after.isEmpty {
                let names = item.after.compactMap { batch.names[$0] }.joined(separator: "、")
                Text("等待 " + PhoneConversation.visible(names)).font(.caption).foregroundStyle(PhoneTheme.muted)
            }
            if let summary = item.summary, !summary.isEmpty, !expanded || result == nil {
                Text(PhoneConversation.visible(summary)).lineLimit(expanded ? nil : 2).font(.caption).foregroundStyle(PhoneTheme.ink2)
            }
            if item.delivery == "carry" {
                Text("等下次对话读取").font(.caption).foregroundStyle(PhoneTheme.muted)
            } else if item.delivery == "pending" {
                Text("等待发送给主 Agent").font(.caption).foregroundStyle(PhoneTheme.muted)
            }
            if expanded {
                if !item.goal.isEmpty { Text(PhoneConversation.visible(item.goal)).font(.subheadline) }
                if let mode = item.mode { Text(mode.words).font(.caption).foregroundStyle(PhoneTheme.muted) }
                if item.worktree { Text("独立工作树").font(.caption).foregroundStyle(PhoneTheme.muted) }
                if let result { ReturnedResultCard(result: result, sessionId: batch.session) }
                HStack {
                    if target != nil || route != nil, item.status != "waiting-approval", result == nil {
                        Button(item.consult ? "原对话" : "代码会话") { open() }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                    if model.canRun && item.settled {
                        Button("起草追问") {
                            guard current, model.canRun else { return }
                            guard model.heldDrafts.addressedDraft(for: batch.owner) == nil else {
                                model.notify("先结束输入框里的 @ 咨询，再起草追问。"); return
                            }
                            let name = PhoneConversation.visible(item.name, preservingLayout: false)
                            let task = batch.items.firstIndex(where: { $0.id == item.id }).map { "第 \($0 + 1) 项" } ?? "这项"
                            model.addToDraft("请跟进分工中的\(task)「\(name)」，核实结果并说明还需处理的事项。", session: batch.session)
                        }.buttonStyle(PhoneActionStyle(.quiet)).accessibilityHint("添加到当前对话草稿，编辑后再发送")
                    }
                }
            }
        }.padding(.bottom, expanded || item.summary != nil || item.status == "waiting" ? 8 : 0)
    }
    private func open() {
        guard current else { return }
        if let route { frame.mentions.visit = AgentMentionVisit(source: batch.owner, destination: route) }
        else if let target { frame.openTopic(target) }
    }
}
