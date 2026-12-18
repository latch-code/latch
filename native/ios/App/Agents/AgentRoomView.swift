import LatchNativeCore
import SwiftUI

/**
 * Native iOS/iPadOS Agent Chat Room:
 * - Zero-polling incremental `?after=` delta sync driven strictly by Host `revision`/`liveRevision`.
 * - EquatableView per message row + cached off-main-thread `MarkdownView` so streaming never jitters scroll or redraws old turns.
 * - Hybrid Chat + Code Session cards (Multi-Machine Dispatch Matrix, Diff & Delivery Card, native `DiffTextView` sheet, inline approvals).
 */
struct AgentRoomView: View {
    @EnvironmentObject private var model: PhoneModel
    let roomId: String

    @State private var detail: PhoneRoomDetail?
    @State private var loading = false
    @State private var loadingOlder = false
    @State private var loadError: String?
    @State private var draft = ""
    @State private var replyTo: PhoneRoomMessage?
    @State private var sending = false
    @State private var actionError: String?
    @State private var membersSheet = false
    @State private var drawerTarget: DrawerTarget?
    @State private var confirmDelete = false

    private struct DrawerTarget: Identifiable {
        let id = UUID()
        let sessionId: String
        let initialTab: Int
    }

    private var summary: PhoneRoomSummary? { model.agentRoomSummary(roomId) }
    private var syncKey: String {
        let s = summary?.syncStamp ?? roomId
        return "\(model.generation.uuidString)|\(model.privateSnapshot.epoch.uuidString)|\(model.connected)|\(s)"
    }
    private var allAgents: [PhoneAgentEntry] {
        PhoneAgents.entries(model.snapshot)
    }
    private var agentById: [String: PhoneAgentEntry] {
        Dictionary(uniqueKeysWithValues: allAgents.map { ($0.id, $0) })
    }
    private var canWrite: Bool { model.canRun && model.connected && model.hasContentWindow }

    private var localApprovalTasks: [NativeJSON] {
        guard let detail else { return [] }
        var sessionIds = Set(detail.members.compactMap(\.sessionId))
        for sp in detail.room.activeSpeakers where !sp.sessionId.isEmpty { sessionIds.insert(sp.sessionId) }
        let approvalIds = Set(model.snapshot["approvals"].array.compactMap { $0["sessionId"].string })
        return model.snapshot["tasks"].array.filter { task in
            guard let id = task["id"].string, sessionIds.contains(id) else { return false }
            return approvalIds.contains(id) || task["status"].string == "waiting-approval" || (task["pendingQuestions"].integer ?? 0) > 0
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if let detail {
                roomTimeline(detail)
                if !localApprovalTasks.isEmpty {
                    approvalStrip
                }
                composerBar(detail)
            } else if loading {
                VStack { Spacer(); ProgressView("正在加载聊天室…"); Spacer() }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "bubble.left.and.exclamationmark.bubble.right")
                        .font(.system(size: 32)).foregroundStyle(PhoneTheme.muted)
                    Text(loadError ?? "无法加载聊天室").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink2)
                    Button("重试") { Task { await refreshRoom(incremental: false) } }
                        .buttonStyle(PhoneActionStyle(.secondary))
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(PhoneTheme.canvas)
        .navigationTitle(detail?.room.title ?? summary?.title ?? "聊天室")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let detail {
                    Button {
                        membersSheet = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "person.2")
                            Text("\(detail.members.count)").font(.caption.monospacedDigit())
                        }
                    }
                    .accessibilityLabel("\(detail.members.count) 位成员")

                    Menu {
                        Button {
                            Task { await runControl(detail.room.autoRelay ? "pause" : "resume") }
                        } label: {
                            Label(detail.room.autoRelay ? "暂停自动回应" : "恢复自动回应", systemImage: detail.room.autoRelay ? "pause.circle" : "play.circle")
                        }
                        .disabled(!canWrite)

                        Button(role: .destructive) {
                            confirmDelete = true
                        } label: {
                            Label("删除聊天室", systemImage: "trash")
                        }
                        .disabled(!canWrite)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
        }
        .task(id: syncKey) {
            if detail == nil, let cached = model.cachedAgentRoom(roomId) {
                detail = cached
            }
            await refreshRoom(incremental: detail != nil)
        }
        .onChange(of: model.contentGeneration) { _, _ in
            if !model.hasContentWindow { detail = nil }
        }
        .sheet(isPresented: $membersSheet) {
            if let detail {
                AgentRoomMembersSheet(
                    detail: detail,
                    allAgents: allAgents,
                    canWrite: canWrite,
                    onToggleMember: { agentId, inRoom in
                        Task { await toggleMember(detail: detail, agentId: agentId, inRoom: inRoom) }
                    },
                    onOpenSession: { sid in
                        membersSheet = false
                        drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0)
                    },
                    onOpenRemote: { hostId in
                        membersSheet = false
                        Task { await model.openRemoteRoomComputer(hostId: hostId, sessionId: nil) }
                    }
                )
            }
        }
        .sheet(item: $drawerTarget) { target in
            AgentRoomDrawerSheet(
                roomId: roomId,
                sessionId: target.sessionId,
                initialTab: target.initialTab,
                canWrite: canWrite,
                onOpenFullSession: {
                    drawerTarget = nil
                    model.openAppOriginSession(target.sessionId)
                }
            )
        }
        .confirmationDialog("删除聊天室？", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("删除聊天室", role: .destructive) {
                Task {
                    try? await model.deleteAgentRoom(roomId)
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("聊天记录与房间内的临时执行会话会一并清理。")
        }
    }

    @ViewBuilder
    private func roomTimeline(_ detail: PhoneRoomDetail) -> some View {
        let blocks = PhoneAgentRooms.groupTimeline(detail.messages)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if detail.hasOlder {
                        HStack {
                            Spacer()
                            Button {
                                Task { await loadOlder() }
                            } label: {
                                if loadingOlder { ProgressView().controlSize(.small) }
                                else { Text("加载更早消息").font(.caption).foregroundStyle(PhoneTheme.muted) }
                            }
                            .disabled(loadingOlder)
                            Spacer()
                        }
                        .padding(.top, 4)
                    }

                    if blocks.isEmpty {
                        emptyState(detail)
                    } else {
                        ForEach(blocks) { block in
                            switch block {
                            case let .dispatch(_, groupMessages):
                                AgentRoomDispatchCardView(
                                    messages: groupMessages,
                                    agentById: agentById,
                                    canWrite: canWrite,
                                    onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0) },
                                    onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1) },
                                    onStopAll: { Task { await runControl("stop") } },
                                    onStopMember: { aid in Task { await runControl("stop", agentId: aid) } },
                                    onSynthesize: { names in
                                        draft = "请基于上方 \(names.joined(separator: "、")) 的并行结果汇总结论、冲突点与下一步行动。"
                                    },
                                    onOpenRemote: { hostId, sid in
                                        Task { await model.openRemoteRoomComputer(hostId: hostId, sessionId: sid) }
                                    }
                                )
                            case let .message(msg):
                                EquatableView(
                                    content: AgentRoomMessageRowView(
                                        message: msg,
                                        agent: msg.agentId.flatMap { agentById[$0] },
                                        remoteLabel: msg.remote.map { model.roomRemoteComputerInfo(hostId: $0.hostId).name },
                                        canWrite: canWrite,
                                        onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0) },
                                        onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1) },
                                        onReply: { replyTo = msg },
                                        onRetry: {
                                            if case let .agent(aid, _, _, _) = msg.author {
                                                Task { await runControl("retry", agentId: aid, messageId: msg.id) }
                                            }
                                        },
                                        onStop: {
                                            if case let .agent(aid, _, _, _) = msg.author {
                                                Task { await runControl("stop", agentId: aid) }
                                            }
                                        }
                                    )
                                )
                            }
                        }
                    }

                    if detail.room.pausedReason == "relay-limit" {
                        HStack(spacing: 10) {
                            Image(systemName: "pause.circle.fill").foregroundStyle(PhoneTheme.amberIcon)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Agent 已连续回应 \(detail.room.relayLimit) 轮").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                Text("已暂停自动回应，发消息或点右侧继续。").font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer()
                            Button("继续") { Task { await runControl("continue-limit") } }
                                .buttonStyle(PhoneActionStyle(.primary))
                                .disabled(!canWrite)
                        }
                        .padding(12)
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(PhoneTheme.amber.opacity(0.4)))
                    }

                    Color.clear.frame(height: 1).id("room-bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: detail.messages.last?.id) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                }
            }
        }
    }

    private func emptyState(_ detail: PhoneRoomDetail) -> some View {
        VStack(spacing: 14) {
            HStack(spacing: -8) {
                ForEach(detail.members.prefix(5)) { member in
                    let avatar = agentById[member.agentId]?.avatar ?? PhoneAgentAvatar.unknown
                    AgentFace(avatar: avatar, size: 36)
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(PhoneTheme.canvas, lineWidth: 2))
                }
            }
            Text("直接发消息开始聊，或点击成员名字 @ 它；同时 @ 多人可并行协作。")
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.muted)
                .multilineTextAlignment(.center)
            FlowChipsView(members: detail.members, agentById: agentById) { name in
                let token = "@\(name) "
                if !draft.hasPrefix(token) { draft = token + draft }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }

    private var approvalStrip: some View {
        VStack(spacing: 6) {
            ForEach(localApprovalTasks.indices, id: \.self) { idx in
                let task = localApprovalTasks[idx]
                let sid = task["id"].string ?? ""
                let title = task["title"].string ?? "等待你的确认"
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(PhoneTheme.amberIcon)
                    Text(title).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                    Spacer()
                    Button("去处理") {
                        model.openAppOriginSession(sid)
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PhoneTheme.amber)
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(PhoneTheme.amber.opacity(0.10))
            }
        }
        .overlay(alignment: .top) { Divider() }
    }

    @ViewBuilder
    private func composerBar(_ detail: PhoneRoomDetail) -> some View {
        let mentionHit = PhoneAgentRooms.trailingMentionQuery(in: draft)
        let suggestions: [PhoneAgentEntry] = {
            guard let hit = mentionHit else { return [] }
            let q = hit.query.lowercased()
            let memberSet = Set(detail.members.map(\.agentId))
            return allAgents
                .filter { q.isEmpty || $0.name.lowercased().contains(q) }
                .sorted { lhs, rhs in
                    let lm = memberSet.contains(lhs.id), rm = memberSet.contains(rhs.id)
                    if lm != rm { return lm }
                    return lhs.name < rhs.name
                }
                .prefix(6)
                .map { $0 }
        }()

        VStack(spacing: 0) {
            Divider()
            if let actionError {
                HStack {
                    Text(actionError).font(.caption).foregroundStyle(PhoneTheme.red)
                    Spacer()
                    Button { self.actionError = nil } label: { Image(systemName: "xmark").font(.caption) }
                        .foregroundStyle(PhoneTheme.muted)
                }
                .padding(.horizontal, 14).padding(.top, 8)
            }

            if !suggestions.isEmpty, let hit = mentionHit {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(suggestions, id: \.id) { entry in
                            Button {
                                draft = String(draft[..<hit.atIndex]) + "@\(entry.name) "
                            } label: {
                                HStack(spacing: 6) {
                                    AgentFace(avatar: entry.avatar, size: 18)
                                    Text(entry.name).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                    if case let .remote(hostId, _) = entry.destination {
                                        Text(model.roomRemoteComputerInfo(hostId: hostId).name)
                                            .font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .background(PhoneTheme.sunken, in: Capsule())
                                .overlay(Capsule().stroke(PhoneTheme.line))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14).padding(.vertical, 8)
                }
                Divider()
            }

            if let replyTo {
                HStack(spacing: 8) {
                    Image(systemName: "arrowshape.turn.up.left").font(.caption).foregroundStyle(PhoneTheme.muted)
                    Text("引用：\(replyTo.text.prefix(60))").font(.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                    Spacer()
                    Button { self.replyTo = nil } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(PhoneTheme.muted) }
                        .buttonStyle(.plain)
                }
                .padding(.horizontal, 14).padding(.top, 8)
            }

            HStack(alignment: .bottom, spacing: 8) {
                Button {
                    if draft.isEmpty || draft.last?.isWhitespace == true { draft += "@" } else { draft += " @" }
                } label: {
                    Image(systemName: "at").font(.system(size: 16, weight: .medium))
                        .frame(width: 32, height: 32)
                        .foregroundStyle(PhoneTheme.ink2)
                }
                .buttonStyle(.plain)
                .disabled(!canWrite || sending)

                TextField("发消息，@ 提及成员…", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .font(.body)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 18))
                    .overlay(RoundedRectangle(cornerRadius: 18).stroke(PhoneTheme.line))
                    .disabled(!canWrite || sending)

                if !detail.room.activeSpeakers.isEmpty && canWrite {
                    Button {
                        Task { await runControl("stop") }
                    } label: {
                        Image(systemName: "stop.circle.fill").font(.system(size: 26)).foregroundStyle(PhoneTheme.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("停止")
                }

                Button {
                    Task { await sendMessage() }
                } label: {
                    if sending {
                        ProgressView().frame(width: 32, height: 32)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 30))
                            .foregroundStyle(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !canWrite ? PhoneTheme.faint : PhoneTheme.accent)
                    }
                }
                .buttonStyle(.plain)
                .disabled(sending || !canWrite || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityLabel("发送")
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .background(PhoneTheme.canvas)
        }
    }

    private func refreshRoom(incremental: Bool) async {
        if detail == nil { loading = true }
        let res = await model.loadAgentRoom(roomId, incremental: incremental)
        loading = false
        switch res {
        case let .success(next):
            detail = next
            loadError = nil
        case let .failure(err):
            if !(err is CancellationError) && detail == nil {
                loadError = err.localizedDescription
            }
        }
    }

    private func loadOlder() async {
        guard !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        if case let .success(next) = await model.loadOlderRoomMessages(roomId) {
            detail = next
        }
    }

    private func sendMessage() async {
        let clean = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !sending else { return }
        let replyId = replyTo?.id
        sending = true
        actionError = nil
        draft = ""
        replyTo = nil
        do {
            detail = try await model.postAgentRoomMessage(roomId: roomId, text: clean, replyToId: replyId)
        } catch {
            draft = clean
            actionError = error.localizedDescription
        }
        sending = false
    }

    private func runControl(_ action: String, agentId: String? = nil, messageId: String? = nil) async {
        actionError = nil
        do {
            detail = try await model.controlAgentRoom(roomId: roomId, action: action, agentId: agentId, messageId: messageId)
        } catch {
            actionError = error.localizedDescription
        }
    }

    private func toggleMember(detail: PhoneRoomDetail, agentId: String, inRoom: Bool) async {
        let key = inRoom ? "removeMemberId" : "addMemberId"
        do {
            self.detail = try await model.patchAgentRoom(roomId: roomId, baseRevision: detail.room.revision, fields: [key: .string(agentId)])
        } catch {
            actionError = error.localizedDescription
        }
    }
}

private extension PhoneRoomMessage {
    var agentId: String? {
        if case let .agent(id, _, _, _) = author { return id }
        return nil
    }
}

private struct FlowChipsView: View {
    let members: [PhoneRoomMember]
    let agentById: [String: PhoneAgentEntry]
    let onTap: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(members) { m in
                    if let entry = agentById[m.agentId] {
                        Button { onTap(entry.name) } label: {
                            HStack(spacing: 6) {
                                AgentFace(avatar: entry.avatar, size: 16)
                                Text(entry.name).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                            }
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(PhoneTheme.sunken, in: Capsule())
                            .overlay(Capsule().stroke(PhoneTheme.line))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

/** Equatable message row so SwiftUI skips redrawing untouched earlier bubbles during active streaming. */
private struct AgentRoomMessageRowView: View, Equatable {
    let message: PhoneRoomMessage
    let agent: PhoneAgentEntry?
    let remoteLabel: String?
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onReply: () -> Void
    let onRetry: () -> Void
    let onStop: () -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.message == rhs.message && lhs.agent?.id == rhs.agent?.id && lhs.remoteLabel == rhs.remoteLabel && lhs.canWrite == rhs.canWrite
    }

    var body: some View {
        switch message.author {
        case .system:
            HStack {
                Spacer()
                Text(message.text).font(.caption).foregroundStyle(PhoneTheme.muted).multilineTextAlignment(.center)
                Spacer()
            }
            .padding(.vertical, 4)

        case .person:
            HStack {
                Spacer(minLength: 40)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(message.text)
                        .font(.body)
                        .foregroundStyle(PhoneTheme.ink)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 16))
                    if canWrite {
                        Button("引用", action: onReply).font(.caption2).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
                    }
                }
            }

        case let .agent(_, agentName, _, _):
            let displayName = agent?.name ?? agentName ?? "Agent"
            let running = message.status == "running"
            let failed = message.status == "failed"
            let retryable = failed || message.status == "cancelled" || message.status == "unknown"
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    AgentFace(avatar: agent?.avatar ?? PhoneAgentAvatar.unknown, size: 22, face: running ? .running : failed ? .failed : .idle)
                    Text(displayName).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                    if let remoteLabel {
                        Label(remoteLabel, systemImage: "desktopcomputer")
                            .font(.caption2).foregroundStyle(PhoneTheme.muted)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(PhoneTheme.sunken, in: Capsule())
                    }
                    Spacer()
                    if let dur = PhoneAgentRooms.formatDuration(message.durationMs) {
                        Text(dur).font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    if running && message.text.isEmpty {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text(message.liveActivity ?? "\(displayName) 正在回应…").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                        }
                    } else {
                        MarkdownView(text: message.text, streaming: running, size: 15, equatableScope: message.id)
                        if running {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text(message.liveActivity ?? "正在回应…").font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                    }

                    if let delivery = message.delivery, delivery.files > 0 {
                        AgentRoomDeliveryCardView(
                            delivery: delivery,
                            sideSessionId: message.sideSessionId,
                            onOpenDiff: onOpenDiff
                        )
                    }

                    HStack(spacing: 12) {
                        if let sid = message.sideSessionId, !sid.isEmpty {
                            Button {
                                onInspect(sid)
                            } label: {
                                Label(message.toolCount > 0 ? "已执行 \(message.toolCount) 步" : "查看过程", systemImage: "list.bullet.rectangle")
                                    .font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                            .buttonStyle(.plain)
                        }
                        if running && canWrite {
                            Button("停止", action: onStop).font(.caption).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
                        }
                        if retryable && canWrite {
                            Button("重试", action: onRetry).font(.caption).foregroundStyle(PhoneTheme.accent).buttonStyle(.plain)
                        }
                        if !running && canWrite {
                            Button("引用", action: onReply).font(.caption).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
                        }
                    }
                }
                .padding(.leading, 30)
            }
        }
    }
}

/** Compact code-delivery summary card attached beneath a local reply that modified project files. */
private struct AgentRoomDeliveryCardView: View {
    let delivery: PhoneRoomDeliverySummary
    let sideSessionId: String?
    let onOpenDiff: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "doc.badge.gearshape").font(.caption).foregroundStyle(PhoneTheme.ink2)
                Text("修改了 \(delivery.files) 个文件").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                Text("+\(delivery.add)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.green)
                Text("-\(delivery.del)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.red)
                Spacer()
                if let sid = sideSessionId, !sid.isEmpty {
                    Button("查看改动") { onOpenDiff(sid) }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PhoneTheme.accent)
                        .buttonStyle(.plain)
                }
            }
            if !delivery.paths.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(delivery.paths.prefix(4), id: \.self) { path in
                            Text(path)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PhoneTheme.ink2)
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 6))
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(PhoneTheme.line))
                        }
                    }
                }
            }
        }
        .padding(10)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(PhoneTheme.line))
    }
}

/** Multi-Agent / Multi-Machine Orchestration Card aligned with Web's `RoomDispatchCard`. */
private struct AgentRoomDispatchCardView: View {
    @EnvironmentObject private var model: PhoneModel
    let messages: [PhoneRoomMessage]
    let agentById: [String: PhoneAgentEntry]
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onStopAll: () -> Void
    let onStopMember: (String) -> Void
    let onSynthesize: ([String]) -> Void
    let onOpenRemote: (String, String?) -> Void

    var body: some View {
        let hosts = Set(messages.map { $0.remote?.hostId ?? "local" })
        let running = messages.filter { $0.remote?.status == .running || ($0.remote == nil && ($0.status == "running" || $0.status == "sending")) }.count
        let waiting = messages.filter { $0.remote?.status == .waitingApproval || $0.status == "waiting-approval" }.count
        let completedNames: [String] = messages.compactMap { msg in
            let done = msg.remote?.status == .completed || (msg.remote == nil && msg.status == "completed")
            guard done, case let .agent(aid, name, _, _) = msg.author else { return nil }
            return agentById[aid]?.name ?? name ?? "Agent"
        }

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("并行协作 · \(messages.count) 项任务").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                if hosts.count > 1 {
                    Text("跨 \(hosts.count) 台电脑")
                        .font(.caption2).foregroundStyle(PhoneTheme.ink2)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(PhoneTheme.sunken, in: Capsule())
                }
                Spacer()
                if waiting > 0 {
                    Text("\(waiting) 项待审批").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                } else if running > 0 {
                    Text("\(running) 进行中").font(.caption).foregroundStyle(PhoneTheme.accent)
                } else if completedNames.count == messages.count {
                    Text("全部完成").font(.caption).foregroundStyle(PhoneTheme.green)
                }
            }

            VStack(spacing: 6) {
                ForEach(messages) { msg in
                    if case .agent(let aid, let name, _, _) = msg.author {
                        let entry = agentById[aid]
                        let displayName = entry?.name ?? name ?? "Agent"
                        let remoteInfo = msg.remote.map { model.roomRemoteComputerInfo(hostId: $0.hostId) }
                        let isWaiting = msg.remote?.status == .waitingApproval || msg.status == "waiting-approval"
                        HStack(spacing: 8) {
                            AgentFace(
                                avatar: entry?.avatar ?? PhoneAgentAvatar.unknown,
                                size: 20,
                                face: (msg.remote?.status == .running || msg.status == "running") ? .running : .idle
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(displayName).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                    if let remoteInfo {
                                        HStack(spacing: 3) {
                                            Circle().fill(remoteInfo.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6)
                                            Text(remoteInfo.name).font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                                        }
                                    } else {
                                        Text("这台电脑").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                HStack(spacing: 6) {
                                    if let remote = msg.remote {
                                        Text(remote.status.label(hasSession: remote.sessionId != nil))
                                            .font(.caption2)
                                            .foregroundStyle(isWaiting ? PhoneTheme.amber : remote.status == .completed ? PhoneTheme.green : PhoneTheme.muted)
                                    } else if msg.status == "running" {
                                        Text(msg.toolCount > 0 ? "已执行 \(msg.toolCount) 步" : (msg.liveActivity ?? "执行中"))
                                            .font(.caption2).foregroundStyle(PhoneTheme.accent)
                                    } else if msg.status == "completed" {
                                        Text("已完成").font(.caption2).foregroundStyle(PhoneTheme.green)
                                    } else {
                                        Text(msg.status ?? "").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                    if let d = msg.delivery, d.files > 0 {
                                        Button {
                                            if let sid = msg.sideSessionId { onOpenDiff(sid) }
                                        } label: {
                                            Text("\(d.files)f +\(d.add) -\(d.del)")
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(PhoneTheme.ink2)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                            Spacer()
                            if let remote = msg.remote {
                                if let info = remoteInfo, info.host != nil {
                                    Button(isWaiting ? "去审批" : "查看") {
                                        onOpenRemote(remote.hostId, remote.sessionId)
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(isWaiting ? PhoneTheme.amber : PhoneTheme.accent)
                                    .buttonStyle(.plain)
                                } else if remote.status == .prepared {
                                    Text("需在桌面端发送").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                }
                            } else if let sid = msg.sideSessionId, !sid.isEmpty {
                                Button("过程") { onInspect(sid) }
                                    .font(.caption).foregroundStyle(PhoneTheme.accent).buttonStyle(.plain)
                            } else if msg.status == "running" && canWrite {
                                Button("停止") { onStopMember(aid) }
                                    .font(.caption).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
                            }
                        }
                        .padding(8)
                        .background(isWaiting ? PhoneTheme.amber.opacity(0.08) : PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 8))
                    }
                }
            }

            if (running > 0 || completedNames.count >= 2) && canWrite {
                HStack(spacing: 10) {
                    if running > 0 {
                        Button("停止全部", action: onStopAll).font(.caption).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
                    }
                    Spacer()
                    if completedNames.count >= 2 && running == 0 {
                        Button {
                            onSynthesize(completedNames)
                        } label: {
                            Label("汇总交接", systemImage: "sparkles").font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PhoneTheme.accent)
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(12)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(PhoneTheme.line))
    }
}

/** Sheet for managing room members (local & paired SSH/work computers). */
private struct AgentRoomMembersSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let detail: PhoneRoomDetail
    let allAgents: [PhoneAgentEntry]
    let canWrite: Bool
    let onToggleMember: (String, Bool) -> Void
    let onOpenSession: (String) -> Void
    let onOpenRemote: (String) -> Void

    var body: some View {
        let memberById = Dictionary(uniqueKeysWithValues: detail.members.map { ($0.agentId, $0) })
        NavigationStack {
            List {
                ForEach(allAgents, id: \.id) { entry in
                    let member = memberById[entry.id]
                    let inRoom = member != nil
                    let onlyOne = inRoom && detail.members.count <= 1
                    HStack(spacing: 10) {
                        AgentFace(avatar: entry.avatar, size: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.name).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                            if case let .remote(hostId, _) = entry.destination {
                                let info = model.roomRemoteComputerInfo(hostId: hostId)
                                HStack(spacing: 4) {
                                    Circle().fill(info.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6)
                                    Text(info.name).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                            } else if !entry.duty.isEmpty {
                                Text(entry.duty).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                        }
                        Spacer()
                        if inRoom, let sid = member?.sessionId, !sid.isEmpty {
                            Button("过程") { onOpenSession(sid) }.font(.caption).foregroundStyle(PhoneTheme.accent).buttonStyle(.plain)
                        } else if inRoom, case let .remote(hostId, _) = entry.destination,
                                  model.roomRemoteComputerInfo(hostId: hostId).host != nil {
                            Button("打开电脑") { onOpenRemote(hostId) }.font(.caption).foregroundStyle(PhoneTheme.accent).buttonStyle(.plain)
                        }
                        Button(inRoom ? "移除" : "加入") {
                            onToggleMember(entry.id, inRoom)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(inRoom ? PhoneTheme.muted : PhoneTheme.accent)
                        .disabled(!canWrite || onlyOne)
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("聊天室成员")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

/** Native sheet for inspecting a local member's backing session steps, native `DiffTextView` changes, and live steering. */
private struct AgentRoomDrawerSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let sessionId: String
    let initialTab: Int
    let canWrite: Bool
    let onOpenFullSession: () -> Void

    @State private var tab = 0
    @State private var changes: NativeJSON?
    @State private var loadingChanges = false
    @State private var expandedFile: String?
    @State private var diffLines: [String: [PhoneReviewLine]] = [:]
    @State private var steerText = ""
    @State private var steering = false
    @State private var steerFeedback: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("视图", selection: $tab) {
                    Text("概览与纠偏").tag(0)
                    Text("代码改动").tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16).padding(.vertical, 10)

                if tab == 0 {
                    overviewPane
                } else {
                    changesPane
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("执行过程")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完整会话", action: onOpenFullSession)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear { tab = initialTab }
            .task(id: tab) {
                if tab == 1 && changes == nil {
                    loadingChanges = true
                    changes = await model.readRoomSessionChanges(sessionId)
                    loadingChanges = false
                }
            }
        }
    }

    private var overviewPane: some View {
        let task = model.snapshot["tasks"].array.first { $0["id"].string == sessionId }
        return List {
            if let task {
                Section("会话状态") {
                    LabeledContent("标题", value: task["title"].string ?? "未命名")
                    LabeledContent("状态", value: task["status"].string ?? "idle")
                    if let branch = task["branch"].string {
                        LabeledContent("分支", value: branch)
                    }
                }
            }
            if canWrite {
                Section("只对当前成员补充说明") {
                    TextField("输入补充或纠偏要求…", text: $steerText, axis: .vertical).lineLimit(1...4)
                    Button {
                        Task { await sendSteer() }
                    } label: {
                        HStack {
                            Spacer()
                            if steering { ProgressView() } else { Text("发送补充") }
                            Spacer()
                        }
                    }
                    .disabled(steering || steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if let steerFeedback {
                        Text(steerFeedback).font(.caption).foregroundStyle(PhoneTheme.green)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var changesPane: some View {
        if loadingChanges {
            VStack { Spacer(); ProgressView("读取改动…"); Spacer() }
        } else if let changes, !changes["files"].array.isEmpty {
            let scope = changes["scope"].string ?? "uncommitted"
            let files = changes["files"].array
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(files.indices, id: \.self) { idx in
                        let file = files[idx]
                        let root = file["root"].string ?? ""
                        let path = file["path"].string ?? ""
                        let key = "\(root):\(path)"
                        let isOpen = expandedFile == key
                        VStack(alignment: .leading, spacing: 6) {
                            Button {
                                if isOpen {
                                    expandedFile = nil
                                } else {
                                    expandedFile = key
                                    if diffLines[key] == nil {
                                        Task {
                                            diffLines[key] = await model.readRoomSessionFileDiff(
                                                sessionId: sessionId, scope: scope, root: root, path: path
                                            )
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    Text(path).font(.footnote.monospaced()).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    Spacer()
                                    if let add = file["add"].integer, add > 0 {
                                        Text("+\(add)").font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.green)
                                    }
                                    if let del = file["del"].integer, del > 0 {
                                        Text("-\(del)").font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.red)
                                    }
                                }
                                .padding(10)
                                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 10))
                                .overlay(RoundedRectangle(cornerRadius: 10).stroke(PhoneTheme.line))
                            }
                            .buttonStyle(.plain)

                            if isOpen {
                                if let lines = diffLines[key], !lines.isEmpty {
                                    ScrollView(.horizontal) {
                                        DiffTextView(lines: lines, selection: nil, noted: [], onTap: nil)
                                    }
                                    .padding(8)
                                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 8))
                                } else {
                                    ProgressView().padding(8)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        } else {
            VStack { Spacer(); Text("该成员暂未修改项目文件。").font(PhoneTheme.row).foregroundStyle(PhoneTheme.muted); Spacer() }
        }
    }

    private func sendSteer() async {
        let clean = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !steering else { return }
        steering = true
        steerFeedback = nil
        do {
            try await model.steerAgentRoom(roomId: roomId, sessionId: sessionId, text: clean)
            steerText = ""
            steerFeedback = "已发给当前成员继续执行"
        } catch {
            steerFeedback = error.localizedDescription
        }
        steering = false
    }
}

/** Sheet for creating a new multi-Agent / multi-computer chat room on iOS. */
struct AgentRoomCreateSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let onCreated: (String) -> Void

    @State private var selected = Set<String>()
    @State private var title = ""
    @State private var workspaceId = ""
    @State private var worktree = true
    @State private var saving = false
    @State private var error: String?

    private var allAgents: [PhoneAgentEntry] { PhoneAgents.entries(model.snapshot) }
    private var workspaces: [(id: String, name: String)] {
        model.snapshot["catalog"]["workspaces"].array.compactMap { ws in
            guard let id = ws["id"].string, id != "default", let name = ws["name"].string else { return nil }
            return (id, name)
        }
    }
    private var autoTitle: String {
        let names = allAgents.filter { selected.contains($0.id) }.prefix(3).map(\.name)
        return names.isEmpty ? "新聊天室" : names.joined(separator: "、")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("成员（支持这台电脑与工作电脑 Agent）") {
                    ForEach(allAgents, id: \.id) { entry in
                        let picked = selected.contains(entry.id)
                        Button {
                            if picked {
                                if selected.count > 1 { selected.remove(entry.id) }
                            } else if selected.count < 8 {
                                selected.insert(entry.id)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                AgentFace(avatar: entry.avatar, size: 24)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(entry.name).foregroundStyle(PhoneTheme.ink)
                                    if case let .remote(hostId, _) = entry.destination {
                                        Text(model.roomRemoteComputerInfo(hostId: hostId).name)
                                            .font(.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                Spacer()
                                Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(picked ? PhoneTheme.accent : PhoneTheme.faint)
                            }
                        }
                    }
                }

                Section("名称（选填）") {
                    TextField(autoTitle, text: $title)
                }

                if !workspaces.isEmpty {
                    Section("关联项目") {
                        Picker("项目", selection: $workspaceId) {
                            Text("不关联项目").tag("")
                            ForEach(workspaces, id: \.id) { ws in
                                Text(ws.name).tag(ws.id)
                            }
                        }
                        if !workspaceId.isEmpty {
                            Toggle("每位成员使用独立 Git 工作树", isOn: $worktree)
                        }
                    }
                }

                if let error {
                    Section { Text(error).foregroundStyle(PhoneTheme.red) }
                }
            }
            .navigationTitle("新建聊天室")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "创建中…" : "开始聊天") {
                        Task { await create() }
                    }
                    .disabled(saving || selected.isEmpty)
                }
            }
            .onAppear {
                if selected.isEmpty {
                    for entry in allAgents.prefix(2) { selected.insert(entry.id) }
                }
            }
        }
    }

    private func create() async {
        guard !selected.isEmpty, !saving else { return }
        saving = true
        error = nil
        do {
            let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let created = try await model.createAgentRoom(
                title: cleanTitle.isEmpty ? autoTitle : cleanTitle,
                workspaceId: workspaceId.isEmpty ? nil : workspaceId,
                worktree: worktree,
                memberIds: allAgents.filter { selected.contains($0.id) }.map(\.id)
            )
            onCreated(created.room.id)
        } catch {
            self.error = error.localizedDescription
            saving = false
        }
    }
}
