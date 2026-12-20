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
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let roomId: String

    @State private var detail: PhoneRoomDetail?
    @State private var cachedBlocks: (signature: String, blocks: [PhoneRoomTimelineBlock], byId: [String: PhoneRoomMessage])?
    @State private var loading = false
    @State private var loadingOlder = false
    @State private var loadError: String?
    @State private var roomMissing = false
    @State private var refreshInFlight = false
    @State private var refreshDirty = false
    @State private var refreshForceFull = false
    @State private var refreshTask: Task<Void, Never>?
    @State private var nearBottom = true
    @State private var scrollToBottomTick = 0
    @State private var optimisticBubble: OptimisticRoomBubble?
    @State private var replyTo: PhoneRoomMessage?
    @State private var composerInsertion: ComposerInsertion?
    @State private var actionError: String?
    @State private var membersSheet = false
    @State private var drawerTarget: DrawerTarget?
    @State private var confirmDelete = false
    @State private var renamingRoom = false
    @State private var renameDraft = ""
    @StateObject private var files = SessionFilePreview()

    fileprivate struct OptimisticRoomBubble: Equatable {
        let id = UUID()
        let text: String
        let attachmentCount: Int
        let replyPreview: PhoneRoomReplyPreview?
    }

    private struct DrawerTarget: Identifiable {
        let id = UUID()
        let sessionId: String
        let initialTab: Int
        let isCodeSession: Bool
    }

    fileprivate struct ComposerInsertion: Equatable {
        let nonce = UUID()
        enum Kind: Equatable {
            case prefixText(String)
            case replaceDraft(String)
            case attachSession(id: String, title: String)
        }
        let kind: Kind
    }

    private var summary: PhoneRoomSummary? { model.agentRoomSummary(roomId) }
    private var syncKey: String {
        let s = summary?.syncStamp ?? roomId
        return "\(model.generation.uuidString)|\(model.privateSnapshot.epoch.uuidString)|\(model.connected)|\(s)"
    }
    private var canWrite: Bool { model.canRun && model.connected && model.hasContentWindow }

    private func localApprovalTasks(detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> [NativeJSON] {
        var sessionIds = Set(detail.members.compactMap(\.sessionId))
        for sp in detail.room.activeSpeakers where !sp.sessionId.isEmpty { sessionIds.insert(sp.sessionId) }
        var out: [NativeJSON] = []
        for sid in sessionIds {
            guard let task = index.taskById[sid] else { continue }
            if index.approvalSessionIds.contains(sid)
                || task["status"].string == "waiting-approval"
                || (task["pendingQuestions"].integer ?? 0) > 0 {
                out.append(task)
            }
        }
        return out
    }

    private func timelineDerived(for detail: PhoneRoomDetail) -> (blocks: [PhoneRoomTimelineBlock], byId: [String: PhoneRoomMessage]) {
        let sig = "\(detail.room.id)|\(detail.room.revision)|\(detail.room.liveRevision)|\(detail.messages.count)|\(detail.messages.last?.id ?? "")|\(detail.messages.last?.text.count ?? 0)|\(detail.messages.last?.attachments.count ?? 0)"
        if let cachedBlocks, cachedBlocks.signature == sig {
            return (cachedBlocks.blocks, cachedBlocks.byId)
        }
        let blocks = PhoneAgentRooms.groupTimeline(detail.messages)
        let byId = Dictionary(detail.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        return (blocks, byId)
    }

    private func refreshTimelineCache(_ detail: PhoneRoomDetail?) {
        guard let detail else { cachedBlocks = nil; return }
        let sig = "\(detail.room.id)|\(detail.room.revision)|\(detail.room.liveRevision)|\(detail.messages.count)|\(detail.messages.last?.id ?? "")|\(detail.messages.last?.text.count ?? 0)|\(detail.messages.last?.attachments.count ?? 0)"
        if cachedBlocks?.signature == sig { return }
        cachedBlocks = (
            signature: sig,
            blocks: PhoneAgentRooms.groupTimeline(detail.messages),
            byId: Dictionary(detail.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        )
    }

    private func consumePendingRoomSessionRef() {
        if let incoming = model.takePendingRoomSessionRef(roomId: roomId) {
            composerInsertion = ComposerInsertion(kind: .attachSession(id: incoming.id, title: incoming.title))
        }
    }

    private func requestRefresh(incremental: Bool) {
        guard model.agentAccess == .ready, model.hasContentWindow else {
            refreshTask?.cancel()
            refreshTask = nil
            refreshInFlight = false
            refreshDirty = false
            refreshForceFull = false
            detail = nil
            cachedBlocks = nil
            return
        }
        if detail == nil, let cached = model.cachedAgentRoom(roomId) {
            detail = cached
            refreshTimelineCache(cached)
        }
        if refreshInFlight {
            refreshDirty = true
            if !incremental { refreshForceFull = true }
            return
        }
        refreshInFlight = true
        refreshDirty = false
        refreshForceFull = false
        let initialIncremental = incremental && detail != nil
        refreshTask = Task {
            await drainRefreshLoop(initialIncremental: initialIncremental)
        }
    }

    private func drainRefreshLoop(initialIncremental: Bool) async {
        var nextIncremental = initialIncremental
        defer {
            refreshInFlight = false
            refreshTask = nil
        }
        while !Task.isCancelled {
            await refreshRoom(incremental: nextIncremental)
            guard !Task.isCancelled else { return }
            if refreshDirty {
                let forceFull = refreshForceFull
                refreshDirty = false
                refreshForceFull = false
                nextIncremental = !forceFull && detail != nil
            } else {
                return
            }
        }
    }

    private func resolveMemberAvatars(_ detail: PhoneRoomDetail?, index: PhoneRoomSnapshotIndex) -> [PhoneAgentAvatar] {
        let memberIds = detail?.members.map(\.agentId) ?? summary?.memberIds ?? []
        return memberIds.prefix(4).map { index.agentById[$0]?.avatar ?? .unknown }
    }

    private func resolveProjectName(_ detail: PhoneRoomDetail?, index: PhoneRoomSnapshotIndex) -> String? {
        guard let wsId = detail?.room.workspaceId ?? summary?.workspaceId else { return nil }
        return index.workspaceNameById[wsId]
    }

    var body: some View {
        let index = model.roomSnapshotIndex()
        let activeRoom = detail?.room ?? summary
        let localActiveSpeakers = (activeRoom?.activeSpeakers ?? []).filter { $0.remoteHostId == nil }
        let memberAvatars = resolveMemberAvatars(detail, index: index)
        let projectName = resolveProjectName(detail, index: index)

        Group {
            switch model.agentAccess {
            case .loading:
                LoadingAgents()
            case .locked:
                LockedAgents()
            case .confirming:
                ConfirmingAgents()
            case .closed:
                ClosedAgents()
            case .hidden where !model.connected:
                AgentsAway()
            default:
                if let detail {
                    roomTimeline(detail, index: index)
                        .conversationDock(followsKeyboard: true) {
                            VStack(spacing: 0) {
                                let approvals = localApprovalTasks(detail: detail, index: index)
                                if !approvals.isEmpty {
                                    approvalStrip(approvals)
                                        .frame(maxWidth: 760)
                                        .frame(maxWidth: .infinity)
                                }
                                AgentRoomComposerView(
                                    roomId: roomId,
                                    detail: detail,
                                    index: index,
                                    canWrite: canWrite,
                                    replyTo: $replyTo,
                                    insertion: $composerInsertion,
                                    externalError: $actionError,
                                    onOptimisticSend: { bubble in
                                        optimisticBubble = bubble
                                        if bubble != nil { scrollToBottomTick &+= 1 }
                                    },
                                    onDetailUpdated: { next in
                                        optimisticBubble = nil
                                        self.detail = next
                                        refreshTimelineCache(next)
                                    },
                                    onStopAll: { Task { await runControl("stop") } }
                                )
                                .frame(maxWidth: 760)
                                .frame(maxWidth: .infinity)
                            }
                            .background(PhoneTheme.canvas)
                        }
                } else if loading {
                    PhoneLoadingSkeleton(
                        style: .conversation,
                        label: "正在加载聊天室…",
                        slowHint: "读取耗时较长",
                        slowAction: model.connected ? ("重试", { requestRefresh(incremental: false) }) : nil
                    )
                } else if roomMissing {
                    PhoneStateView(
                        title: "聊天室已不存在",
                        detail: "它可能已在其他设备上删除。",
                        symbol: "bubble.left.and.exclamationmark.bubble.right",
                        action: ("回到列表", { model.selectAgentRoom(nil) })
                    )
                } else {
                    PhoneStateView(
                        title: "无法加载聊天室",
                        detail: loadError,
                        symbol: "bubble.left.and.exclamationmark.bubble.right",
                        action: model.connected ? ("重试", { requestRefresh(incremental: false) }) : nil,
                        tone: .failure
                    )
                }
            }
        }
        .background(PhoneTheme.canvas)
        .background {
            PhoneKeyCommand(
                title: "停止回应",
                key: ".",
                modifiers: .command,
                enabled: canWrite && !localActiveSpeakers.isEmpty
            ) {
                Task { await runControl("stop") }
            }
        }
        .environment(\.phoneModel, PhoneModelReference(model: model))
        .sessionFilePreview(files)
        .syncTabBar(hidden: width == .compact && model.agentAccess == .ready)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let activeRoom, model.agentAccess == .ready {
                if #available(iOS 26, *) {
                    ToolbarItem(placement: .principal) {
                        RoomFrameTitle(
                            room: activeRoom,
                            memberAvatars: memberAvatars,
                            memberCount: detail?.members.count ?? activeRoom.memberIds.count,
                            projectName: projectName,
                            agentById: index.agentById,
                            connected: model.connected,
                            compact: width == .compact,
                            openMembers: { if detail != nil { membersSheet = true } }
                        )
                    }.sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem(placement: .principal) {
                        RoomFrameTitle(
                            room: activeRoom,
                            memberAvatars: memberAvatars,
                            memberCount: detail?.members.count ?? activeRoom.memberIds.count,
                            projectName: projectName,
                            agentById: index.agentById,
                            connected: model.connected,
                            compact: width == .compact,
                            openMembers: { if detail != nil { membersSheet = true } }
                        )
                    }
                }
            }
            if !model.connected && model.offline {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("重试") { model.retryConnection() }
                        .font(.subheadline.weight(.medium))
                }
            }
            if let detail, model.agentAccess == .ready {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button {
                            membersSheet = true
                        } label: {
                            Label("管理成员（\(detail.members.count)）", systemImage: "person.2")
                        }

                        Button {
                            let nextPinned = detail.room.pinnedAt == nil
                            Task {
                                do {
                                    try await model.setRoomPinned(roomId: roomId, baseRevision: detail.room.revision, pinned: nextPinned)
                                    if let cached = model.cachedAgentRoom(roomId) {
                                        self.detail = cached
                                        refreshTimelineCache(cached)
                                    }
                                } catch {
                                    actionError = error.localizedDescription
                                }
                            }
                        } label: {
                            Label(detail.room.pinnedAt != nil ? "取消置顶" : "置顶", systemImage: detail.room.pinnedAt != nil ? "pin.slash" : "pin")
                        }
                        .disabled(!canWrite)

                        Button {
                            renameDraft = detail.room.title
                            renamingRoom = true
                        } label: {
                            Label("重命名", systemImage: "pencil")
                        }
                        .disabled(!canWrite)

                        Button {
                            Task { await runControl(detail.room.autoRelay ? "pause" : "resume") }
                        } label: {
                            Label(detail.room.autoRelay ? "暂停自动回应" : "恢复自动回应", systemImage: detail.room.autoRelay ? "pause.circle" : "play.circle")
                        }
                        .disabled(!canWrite)

                        Divider()

                        Button(role: .destructive) {
                            confirmDelete = true
                        } label: {
                            Label("删除聊天室", systemImage: "trash")
                        }
                        .disabled(!canWrite)
                    } label: {
                        Label("更多", systemImage: "ellipsis").labelStyle(.iconOnly)
                    }
                }
            }
        }
        .onChange(of: syncKey, initial: true) { _, _ in
            consumePendingRoomSessionRef()
            requestRefresh(incremental: detail != nil)
        }
        .onChange(of: model.agentAccess) { _, access in
            if access == .ready {
                requestRefresh(incremental: detail != nil)
            } else {
                refreshTask?.cancel()
                refreshTask = nil
                refreshInFlight = false
                refreshDirty = false
                detail = nil
                cachedBlocks = nil
                membersSheet = false
                drawerTarget = nil
            }
        }
        .onAppear {
            consumePendingRoomSessionRef()
        }
        .onDisappear {
            refreshTask?.cancel()
            refreshTask = nil
            refreshInFlight = false
            refreshDirty = false
        }
        .onChange(of: model.roomHandoffTick) { _, _ in
            consumePendingRoomSessionRef()
        }
        .onChange(of: model.contentGeneration) { _, _ in
            if !model.hasContentWindow {
                refreshTask?.cancel()
                refreshTask = nil
                refreshInFlight = false
                refreshDirty = false
                detail = nil
                cachedBlocks = nil
                optimisticBubble = nil
                membersSheet = false
                drawerTarget = nil
            }
        }
        .sheet(isPresented: $membersSheet) {
            if let detail {
                AgentRoomMembersSheet(
                    detail: detail,
                    allAgents: index.allAgents,
                    canWrite: canWrite,
                    onToggleMember: { agentId, inRoom in
                        await toggleMember(detail: detail, agentId: agentId, inRoom: inRoom)
                    },
                    onOpenSession: { sid in
                        membersSheet = false
                        drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false)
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
                isCodeSession: target.isCodeSession,
                canWrite: canWrite,
                onOpenFullSession: {
                    drawerTarget = nil
                    model.openAppOriginSession(target.sessionId)
                }
            )
        }
        .alert("重命名聊天室", isPresented: $renamingRoom) {
            TextField("聊天室名称", text: $renameDraft)
            Button("取消", role: .cancel) {}
            Button("保存") {
                guard let current = detail else { return }
                let next = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty, next != current.room.title else { return }
                Task {
                    do {
                        let updated = try await model.renameAgentRoom(roomId: roomId, baseRevision: current.room.revision, title: next)
                        self.detail = updated
                        refreshTimelineCache(updated)
                    } catch {
                        actionError = error.localizedDescription
                    }
                }
            }
            .disabled(renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .confirmationDialog("删除聊天室？", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("删除聊天室", role: .destructive) {
                model.dropAttachments(PhoneModel.roomTray(roomId))
                Task {
                    do {
                        try await model.deleteAgentRoom(roomId)
                    } catch {
                        actionError = error.localizedDescription
                    }
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("聊天记录与房间内的临时执行会话会一并清理。")
        }
    }

    @ViewBuilder
    private func roomTimeline(_ detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> some View {
        let derived = timelineDerived(for: detail)
        let blocks = derived.blocks
        let messageById = derived.byId
        let streamingPulse = "\(detail.messages.last?.id ?? "")|\(detail.messages.last?.text.count ?? 0)"
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if detail.hasOlder {
                        HStack {
                            Spacer()
                            Button {
                                Task { await loadOlder() }
                            } label: {
                                if loadingOlder { ProgressView().controlSize(.small) }
                                else {
                                    Text("加载更早消息")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(PhoneTheme.muted)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .frame(minHeight: 36)
                                        .contentShape(Rectangle())
                                }
                            }
                            .buttonStyle(.plain)
                            .disabled(loadingOlder)
                            Spacer()
                        }
                        .padding(.top, 4)
                    }

                    if blocks.isEmpty && optimisticBubble == nil {
                        emptyState(detail, index: index)
                    } else {
                        ForEach(blocks) { block in
                            switch block {
                            case let .dispatch(_, groupMessages):
                                let remoteInfoByHost: [String: RoomRemoteDisplayInfo] = {
                                    var map: [String: RoomRemoteDisplayInfo] = [:]
                                    for msg in groupMessages {
                                        if let hostId = msg.remote?.hostId, map[hostId] == nil {
                                            let info = model.roomRemoteComputerInfo(hostId: hostId)
                                            map[hostId] = RoomRemoteDisplayInfo(name: info.name, online: info.online, paired: info.host != nil)
                                        }
                                    }
                                    return map
                                }()
                                EquatableView(
                                    content: AgentRoomDispatchCardView(
                                        messages: groupMessages,
                                        agentById: index.agentById,
                                        remoteInfoByHostId: remoteInfoByHost,
                                        validTaskIds: index.validTaskIds,
                                        canWrite: canWrite,
                                        onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false) },
                                        onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: false) },
                                        onStopAll: { Task { await runControl("stop") } },
                                        onStopMember: { aid in Task { await runControl("stop", agentId: aid) } },
                                        onSynthesize: { names in
                                            composerInsertion = ComposerInsertion(
                                                kind: .replaceDraft("请基于上方 \(names.joined(separator: "、")) 的并行结果汇总结论、冲突点与下一步行动。")
                                            )
                                        },
                                        onOpenRemote: { hostId, sid in
                                            Task { await model.openRemoteRoomComputer(hostId: hostId, sessionId: sid) }
                                        }
                                    )
                                )
                            case let .message(msg):
                                let replySnippet: PhoneRoomReplyPreview? = msg.replyToId.flatMap { rid in
                                    guard let ref = messageById[rid] else { return nil }
                                    let refAuthor: String
                                    switch ref.author {
                                    case .person: refAuthor = "我"
                                    case let .agent(aid, name, _, _): refAuthor = index.agentById[aid]?.name ?? name ?? "Agent"
                                    case .system: refAuthor = "系统"
                                    }
                                    let refText = !ref.text.isEmpty
                                        ? ref.text
                                        : ref.attachments.count == 1
                                            ? "[附件] \(ref.attachments[0].name)"
                                            : ref.attachments.isEmpty ? "" : "[\(ref.attachments.count) 个附件]"
                                    return PhoneRoomReplyPreview(id: ref.id, author: refAuthor, text: refText)
                                }
                                let refIds = PhoneAgentRooms.extractReferencedSessionIds(
                                    in: msg.text,
                                    explicit: msg.sessionRefs,
                                    validIds: index.validTaskIds
                                )
                                let referencedSessions: [PhoneRoomSessionCardData] = refIds.compactMap { sid in
                                    guard let task = index.taskById[sid] else { return nil }
                                    let wsId = task["workspaceId"].string
                                    let proj = wsId.flatMap { index.workspaceNameById[$0] }
                                    return PhoneRoomSessionCardData(
                                        id: sid,
                                        title: task["title"].string ?? sid,
                                        status: task["status"].string ?? "idle",
                                        pendingQuestions: Int(task["pendingQuestions"].integer ?? 0),
                                        projectName: proj,
                                        branch: task["worktree"]["branch"].string
                                    )
                                }
                                let canInspectSideSession = msg.sideSessionId.map { !$0.isEmpty && index.taskById[$0] != nil } ?? false
                                let rowFileScope = canInspectSideSession
                                    ? msg.sideSessionId.flatMap { ReplyFileScope.forSession(model, session: $0) }
                                    : nil
                                EquatableView(
                                    content: AgentRoomMessageRowView(
                                        message: msg,
                                        agent: msg.agentId.flatMap { index.agentById[$0] },
                                        remoteLabel: msg.remote.map { model.roomRemoteComputerInfo(hostId: $0.hostId).name },
                                        replyPreview: replySnippet,
                                        referencedSessions: referencedSessions,
                                        mentionAgents: index.mentionAgents,
                                        agentHueById: index.agentHueById,
                                        fileScope: rowFileScope,
                                        canInspectSideSession: canInspectSideSession,
                                        canWrite: canWrite,
                                        onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false) },
                                        onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: false) },
                                        onOpenCodeDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: true) },
                                        onOpenSession: { sid in model.openAppOriginSession(sid) },
                                        onOpenFile: { ref, root, sid in files.open(model, reference: ref, root: root, session: sid) },
                                        onOpenAttachment: { chip in files.open(model, reference: chip.id, root: PreviewFiles.attachmentRoot, session: roomId) },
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

                    if let pending = optimisticBubble {
                        VStack(alignment: .trailing, spacing: 4) {
                            VStack(alignment: .leading, spacing: 8) {
                                if let reply = pending.replyPreview {
                                    RoomReplyQuoteStrip(preview: reply)
                                }
                                if !pending.text.isEmpty {
                                    RoomPersonBodyView(
                                        text: pending.text,
                                        mentionAgents: index.mentionAgents,
                                        agentHueById: index.agentHueById,
                                        sessionTitles: [:]
                                    )
                                } else if pending.attachmentCount > 0 {
                                    Text("正在发送 \(pending.attachmentCount) 个附件…")
                                        .font(PhoneTheme.body)
                                        .foregroundStyle(PhoneTheme.muted)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            .opacity(0.75)
                            .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                            HStack(spacing: 5) {
                                ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                                Text("发送中…").font(.caption2).foregroundStyle(PhoneTheme.faint)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .trailing)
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
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(PhoneTheme.amber.opacity(0.4)))
                    }

                    Color.clear.frame(height: 1).id("room-bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .modifier(RoomBottomProximityObserver(nearBottom: $nearBottom))
            .overlay(alignment: .bottomTrailing) {
                if !nearBottom && !blocks.isEmpty {
                    Button {
                        nearBottom = true
                        if reduceMotion {
                            proxy.scrollTo("room-bottom", anchor: .bottom)
                        } else {
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo("room-bottom", anchor: .bottom)
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.down").font(.caption2.weight(.semibold))
                            Text("回到最新").font(.caption.weight(.medium))
                        }
                        .foregroundStyle(PhoneTheme.ink)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(PhoneTheme.raised, in: Capsule())
                        .overlay(Capsule().stroke(PhoneTheme.lineStrong, lineWidth: 0.75))
                        .shadow(color: .black.opacity(colorScheme == .dark ? 0.35 : 0.10), radius: 6, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 16)
                    .padding(.bottom, 10)
                    .transition(.opacity)
                }
            }
            .onChange(of: detail.messages.last?.id, initial: true) { old, _ in
                guard old == nil || nearBottom else { return }
                if old == nil || reduceMotion {
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                } else {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("room-bottom", anchor: .bottom)
                    }
                }
            }
            .onChange(of: streamingPulse) { _, _ in
                guard nearBottom else { return }
                proxy.scrollTo("room-bottom", anchor: .bottom)
            }
            .onChange(of: scrollToBottomTick) { _, _ in
                nearBottom = true
                if reduceMotion {
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                } else {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("room-bottom", anchor: .bottom)
                    }
                }
            }
        }
    }

    private func emptyState(_ detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> some View {
        VStack(spacing: 16) {
            HStack(spacing: -10) {
                ForEach(Array(detail.members.prefix(5).enumerated()), id: \.element.id) { idx, member in
                    let avatar = index.agentById[member.agentId]?.avatar ?? PhoneAgentAvatar.unknown
                    AgentFace(avatar: avatar, size: 42, still: true)
                        .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(PhoneTheme.canvas, lineWidth: 2.5))
                        .zIndex(Double(5 - idx))
                }
            }
            VStack(spacing: 6) {
                Text(PhoneConversation.visible(detail.room.title))
                    .font(.headline)
                    .foregroundStyle(PhoneTheme.ink)
                Text("直接发消息开始聊，或轻点下方成员 @ 它；输入 # 可随时引用代码会话。")
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.muted)
                    .multilineTextAlignment(.center)
            }
            FlowChipsView(members: detail.members, agentById: index.agentById) { name in
                composerInsertion = ComposerInsertion(kind: .prefixText("@\(name) "))
                if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 52)
        .padding(.horizontal, 12)
    }

    private func approvalStrip(_ tasks: [NativeJSON]) -> some View {
        VStack(spacing: 6) {
            ForEach(tasks.indices, id: \.self) { idx in
                let task = tasks[idx]
                let sid = task["id"].string ?? ""
                let title = PhoneConversation.visible(task["title"].string ?? "等待你的确认")
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(PhoneTheme.amberIcon)
                    Text(title).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                    Spacer()
                    Button("去处理") {
                        model.openAppOriginSession(sid)
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PhoneTheme.amber)
                    .frame(minHeight: 32)
                    .contentShape(Rectangle())
                }
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(PhoneTheme.amber.opacity(0.10))
            }
        }
        .overlay(alignment: .top) { Divider() }
    }

    private func refreshRoom(incremental: Bool) async {
        if detail == nil { loading = true }
        let res = await model.loadAgentRoom(roomId, incremental: incremental)
        loading = false
        switch res {
        case let .success(next):
            detail = next
            refreshTimelineCache(next)
            loadError = nil
            roomMissing = false
        case let .failure(err):
            if let refusal = err as? NativeHostRefusal, refusal.status == 404 {
                detail = nil
                cachedBlocks = nil
                roomMissing = true
                loadError = nil
            } else if !(err is CancellationError) && detail == nil {
                loadError = err.localizedDescription
            }
        }
    }

    private func loadOlder() async {
        guard !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        switch await model.loadOlderRoomMessages(roomId) {
        case let .success(next):
            detail = next
            refreshTimelineCache(next)
        case let .failure(err):
            if !(err is CancellationError) {
                actionError = err.localizedDescription
            }
        }
    }

    private func runControl(_ action: String, agentId: String? = nil, messageId: String? = nil) async {
        actionError = nil
        do {
            let next = try await model.controlAgentRoom(roomId: roomId, action: action, agentId: agentId, messageId: messageId)
            detail = next
            refreshTimelineCache(next)
        } catch {
            actionError = error.localizedDescription
        }
    }

    private func toggleMember(detail: PhoneRoomDetail, agentId: String, inRoom: Bool) async -> String? {
        let key = inRoom ? "removeMemberId" : "addMemberId"
        do {
            let next = try await model.patchAgentRoom(roomId: roomId, baseRevision: detail.room.revision, fields: [key: .string(agentId)])
            self.detail = next
            refreshTimelineCache(next)
            return nil
        } catch let refusal as NativeHostRefusal where refusal.status == 409 && refusal.code == "room-conflict" {
            do {
                let latest = try await model.loadAgentRoom(roomId, incremental: false).get()
                let next = try await model.patchAgentRoom(roomId: roomId, baseRevision: latest.room.revision, fields: [key: .string(agentId)])
                self.detail = next
                refreshTimelineCache(next)
                return nil
            } catch {
                return error.localizedDescription
            }
        } catch {
            return error.localizedDescription
        }
    }
}

/** Tracks whether the room timeline ScrollView is within 96 pt of the bottom without stealing scroll inertia. */
private struct RoomBottomProximityObserver: ViewModifier {
    @Binding var nearBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.onScrollGeometryChange(for: Bool.self) { geo in
                let maxOffset = max(0, geo.contentSize.height - geo.containerSize.height + geo.contentInsets.bottom)
                return geo.contentOffset.y >= maxOffset - 96
            } action: { _, isNear in
                if nearBottom != isNear { nearBottom = isNear }
            }
        } else {
            content
        }
    }
}

/** Tappable room header matching `AgentFrameTitle`: 2x2 collage avatar, room name, live status, project/member subtitle, chevron. */
private struct RoomFrameTitle: View {
    let room: PhoneRoomSummary
    let memberAvatars: [PhoneAgentAvatar]
    let memberCount: Int
    let projectName: String?
    let agentById: [String: PhoneAgentEntry]
    let connected: Bool
    let compact: Bool
    let openMembers: () -> Void

    private var subtitle: String {
        if connected && !room.activeSpeakers.isEmpty {
            let names = room.activeSpeakers.prefix(2).map { speaker in
                PhoneConversation.visible(agentById[speaker.agentId]?.name ?? "Agent")
            }.joined(separator: "、")
            let suffix = room.activeSpeakers.count > 2 ? " 等 \(room.activeSpeakers.count) 位正在回应…" : " 正在回应…"
            return names + suffix
        }
        var parts: [String] = []
        if let projectName, !projectName.isEmpty { parts.append(PhoneConversation.visible(projectName)) }
        parts.append("\(memberCount) 位成员")
        if !room.autoRelay { parts.append("自动回应已暂停") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        Button(action: openMembers) {
            HStack(spacing: compact ? 6 : 8) {
                RoomAvatarCollageView(avatars: memberAvatars, size: compact ? 24 : 28)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(PhoneConversation.visible(room.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                            .layoutPriority(1)
                        if connected {
                            if room.pausedReason == "relay-limit" {
                                Text("已暂停")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.amber)
                                    .lineLimit(1)
                            } else if !room.activeSpeakers.isEmpty {
                                Text("回应中")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.accent)
                                    .lineLimit(1)
                            }
                        }
                    }
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PhoneTheme.muted)
                    .fixedSize()
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, compact ? 4 : 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .cappedWidth(compact ? 210 : 380)
        .accessibilityLabel("\(PhoneConversation.visible(room.title))，\(memberCount) 位成员")
    }
}

/**
 * Isolated composer subview owning `draft`, `sessionRefs`, `sending`, dictation, and attachments so typing never
 * re-evaluates `AgentRoomView`'s timeline `LazyVStack` or `groupTimeline`.
 */
private struct AgentRoomComposerView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let roomId: String
    let detail: PhoneRoomDetail
    let index: PhoneRoomSnapshotIndex
    let canWrite: Bool
    @Binding var replyTo: PhoneRoomMessage?
    @Binding var insertion: AgentRoomView.ComposerInsertion?
    @Binding var externalError: String?
    let onOptimisticSend: (AgentRoomView.OptimisticRoomBubble?) -> Void
    let onDetailUpdated: (PhoneRoomDetail) -> Void
    let onStopAll: () -> Void

    @State private var draft = ""
    @State private var sessionRefs: [(id: String, title: String)] = []
    @State private var sending = false
    @State private var showSpinner = false
    @State private var spinnerTask: Task<Void, Never>?
    @State private var pendingSendRequestId: String?
    @State private var openedHost: UUID?
    @State private var openedWindow: UUID?
    @State private var focused = false
    @State private var editorSelection = NSRange(location: 0, length: 0)
    @State private var editorComposing = false
    @State private var editorSelectionRequest: EditorSelectionRequest?
    @State private var attachSource: AttachSource?
    @StateObject private var dictation = LocalDictation()

    private var attachKey: String { PhoneModel.roomTray(roomId) }

    private func resolveLocalAttachmentTarget() -> (harnessId: String, model: PhoneModelChoice?, hasLocal: Bool) {
        let memberById = Dictionary(detail.members.map { ($0.agentId, $0) }, uniquingKeysWith: { _, latest in latest })
        func makeTarget(agentId: String, member: PhoneRoomMember) -> (String, PhoneModelChoice?, Bool) {
            let record = PhoneAgents.record(model.snapshot, id: agentId)
            let hid = member.harnessOverride ?? record["harnessId"].string ?? "standard"
            let modelChoice: PhoneModelChoice? = {
                guard let pid = record["model"]["providerId"].string,
                      let mid = record["model"]["model"].string else { return nil }
                return PhoneModelChoice(providerId: pid, providerName: pid, model: mid, effort: record["model"]["effort"].string)
            }()
            return (hid, modelChoice, true)
        }
        // Prefer the latest local Agent who spoke in this room, falling back to the first local member.
        for msg in detail.messages.reversed() {
            if case let .agent(aid, _, _, _) = msg.author,
               let member = memberById[aid],
               let entry = index.agentById[aid],
               entry.destination == .local {
                return makeTarget(agentId: aid, member: member)
            }
        }
        for member in detail.members {
            if let entry = index.agentById[member.agentId], entry.destination == .local {
                return makeTarget(agentId: member.agentId, member: member)
            }
        }
        return ("standard", nil, false)
    }

    private func makeImagePasteHandler(hasLocal: Bool, selection: NativeJSON?, harness: NativeJSON) -> (@MainActor ([NSItemProvider]) async -> Void)? {
        guard canWrite, hasLocal else { return nil }
        let key = attachKey
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window) else { return }
            model.pasteAttachments(providers, key: key, selection: selection, harness: harness)
        }
    }

    private func triggerMention(hit: (atIndex: String.Index, query: String)?) {
        if let hit, hit.query.isEmpty {
            draft = String(draft[..<hit.atIndex]).trimmingCharacters(in: .whitespaces)
        } else if draft.isEmpty || draft.last?.isWhitespace == true {
            draft += "@"
        } else {
            draft += " @"
        }
        focused = true
    }

    private func triggerSession(hit: (startIndex: String.Index, query: String)?) {
        if let hit, hit.query.isEmpty {
            draft = String(draft[..<hit.startIndex]).trimmingCharacters(in: .whitespaces)
        } else if draft.isEmpty || draft.last?.isWhitespace == true {
            draft += "#"
        } else {
            draft += " #"
        }
        focused = true
    }

    var body: some View {
        let attachTarget = resolveLocalAttachmentTarget()
        let resolvedHarness = PhoneStart.harness(model.snapshot["catalog"], attachTarget.harnessId)
        let resolvedSelection: NativeJSON? = attachTarget.hasLocal
            ? PhoneAttachments.selection(harnessId: attachTarget.harnessId, workspaceId: detail.room.workspaceId, model: attachTarget.model)
            : nil
        let sessionHit = PhoneAgentRooms.trailingSessionQuery(in: draft)
        let mentionHit = sessionHit == nil ? PhoneAgentRooms.trailingMentionQuery(in: draft) : nil
        let memberSet = Set(detail.members.map(\.agentId))
        let suggestions: [PhoneAgentEntry] = {
            guard let hit = mentionHit else { return [] }
            let q = hit.query.lowercased()
            return index.allAgents
                .filter { q.isEmpty || $0.name.lowercased().contains(q) }
                .sorted { lhs, rhs in
                    let lm = memberSet.contains(lhs.id), rm = memberSet.contains(rhs.id)
                    if lm != rm { return lm }
                    return lhs.name < rhs.name
                }
                .prefix(8)
                .map { $0 }
        }()
        let sessionSuggestions: [NativeJSON] = {
            guard let hit = sessionHit else { return [] }
            return PhoneAgentRooms.eligibleCodeSessions(
                from: index.eligibleCodeTasks,
                query: hit.query,
                preferWorkspaceId: detail.room.workspaceId
            )
        }()
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDraft = !trimmed.isEmpty
        let hasAttachments = model.hasAttachments(attachKey)
        let hasContent = hasDraft || hasAttachments
        let canDictate = canWrite && !sending && attachSource == nil
        let canSend = dictation.phase == .idle
            && !editorComposing
            && canWrite
            && !sending
            && hasContent
            && (!hasAttachments || model.canBeginAttachmentSend(attachKey))
        let localActiveSpeakers = detail.room.activeSpeakers.filter { $0.remoteHostId == nil }
        let showsStop = !hasContent && !localActiveSpeakers.isEmpty && canWrite && dictation.phase == .idle
        let placeholder = "发消息，@ 成员，# 代码会话…"

        VStack(spacing: 8) {
            if let actionError = externalError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle").font(.caption).foregroundStyle(PhoneTheme.red)
                    Text(actionError).font(.caption).foregroundStyle(PhoneTheme.red)
                    Spacer()
                    Button { externalError = nil } label: { Image(systemName: "xmark").font(.caption) }
                        .foregroundStyle(PhoneTheme.muted)
                        .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
            }

            if !dictation.isActive, let hit = sessionHit {
                if sessionSuggestions.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "number").font(.caption2).foregroundStyle(PhoneTheme.muted)
                        Text(hit.query.isEmpty ? "暂无可引用的代码会话" : "没有匹配「\(hit.query)」的代码会话")
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.muted)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(sessionSuggestions.indices, id: \.self) { idx in
                                let task = sessionSuggestions[idx]
                                let sid = task["id"].string ?? ""
                                let rawTitle = task["title"].string ?? sid
                                let wsId = task["workspaceId"].string
                                let projectName = wsId.flatMap { index.workspaceNameById[$0] }
                                let branch = task["worktree"]["branch"].string
                                let status = task["status"].string ?? "idle"
                                let dotColor: Color = (status == "waiting-approval" || (task["pendingQuestions"].integer ?? 0) > 0)
                                    ? PhoneTheme.amber
                                    : status == "running" ? PhoneTheme.accent
                                    : status == "failed" ? PhoneTheme.red : PhoneTheme.muted
                                Button {
                                    let label = String(rawTitle.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression).prefix(24))
                                    draft = String(draft[..<hit.startIndex]) + "@#\(label) "
                                    if !sessionRefs.contains(where: { $0.id == sid }) {
                                        sessionRefs.append((id: sid, title: label))
                                    }
                                    if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                                } label: {
                                    HStack(spacing: 6) {
                                        Circle().fill(dotColor).frame(width: 7, height: 7)
                                        Text(PhoneConversation.visible(rawTitle))
                                            .font(.footnote.weight(.medium))
                                            .foregroundStyle(PhoneTheme.ink)
                                            .lineLimit(1)
                                        if let projectName, !projectName.isEmpty {
                                            Text(PhoneConversation.visible(projectName))
                                                .font(.caption2)
                                                .foregroundStyle(PhoneTheme.muted)
                                                .lineLimit(1)
                                        }
                                        if let branch, !branch.isEmpty {
                                            Text(PhoneConversation.visible(branch))
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(PhoneTheme.ink2)
                                                .lineLimit(1)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(PhoneTheme.raised, in: Capsule())
                                    .overlay(Capsule().stroke(PhoneTheme.line))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                    }
                }
            }

            if !sessionRefs.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(sessionRefs, id: \.id) { ref in
                            HStack(spacing: 5) {
                                Image(systemName: "number").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.accent)
                                Text(PhoneConversation.visible(ref.title))
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(1)
                                Button {
                                    sessionRefs.removeAll { $0.id == ref.id }
                                    draft = draft
                                        .replacingOccurrences(of: "@#\(ref.title) ", with: "")
                                        .replacingOccurrences(of: "@#\(ref.title)", with: "")
                                    if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption)
                                        .foregroundStyle(PhoneTheme.muted)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("移除引用")
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(PhoneTheme.accent.opacity(0.10), in: Capsule())
                            .overlay(Capsule().stroke(PhoneTheme.accent.opacity(0.28)))
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            if !dictation.isActive, !suggestions.isEmpty, let hit = mentionHit {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(suggestions, id: \.id) { entry in
                            let inRoom = memberSet.contains(entry.id)
                            let hue = PhoneTheme.agentHue(entry.avatar.hue)
                            let plate = PhoneTheme.agentPlate(entry.avatar.hue)
                            Button {
                                draft = String(draft[..<hit.atIndex]) + "@\(entry.name) "
                                if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                            } label: {
                                HStack(spacing: 6) {
                                    AgentFace(avatar: entry.avatar, size: 18, still: true)
                                    Text(PhoneConversation.visible(entry.name))
                                        .font(.footnote.weight(.medium))
                                        .foregroundStyle(inRoom ? hue : PhoneTheme.ink)
                                    if case let .remote(hostId, _) = entry.destination {
                                        Text(model.roomRemoteComputerInfo(hostId: hostId).name)
                                            .font(.caption2)
                                            .foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(inRoom ? plate : PhoneTheme.raised, in: Capsule())
                                .overlay(Capsule().stroke(inRoom ? hue.opacity(0.28) : PhoneTheme.line))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                }
            }

            if let replyTo {
                let refName: String = {
                    switch replyTo.author {
                    case .person: return "我"
                    case let .agent(aid, name, _, _): return index.agentById[aid]?.name ?? name ?? "Agent"
                    case .system: return "系统"
                    }
                }()
                let refExcerpt = !replyTo.text.isEmpty
                    ? replyTo.text
                    : replyTo.attachments.count == 1
                        ? "[附件] \(replyTo.attachments[0].name)"
                        : replyTo.attachments.isEmpty ? "" : "[\(replyTo.attachments.count) 个附件]"
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(PhoneTheme.accent)
                        .frame(width: 3, height: 24)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("回复 \(PhoneConversation.visible(refName))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink2)
                        Text(PhoneConversation.visible(refExcerpt))
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    Button { self.replyTo = nil } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.subheadline)
                            .foregroundStyle(PhoneTheme.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("取消引用")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(PhoneTheme.line))
                .padding(.horizontal, 12)
            }

            AttachmentRows(key: attachKey, selection: resolvedSelection)

            DictationInputSurface(dictation: dictation, focused: $focused) {
                ComposerMenu(
                    key: attachTarget.hasLocal ? attachKey : nil,
                    harness: resolvedHarness,
                    selection: resolvedSelection,
                    source: $attachSource
                ) {
                    Section {
                        Button("提及成员 (@)", systemImage: "at") { triggerMention(hit: mentionHit) }
                        Button("引用代码会话 (#)", systemImage: "number") { triggerSession(hit: sessionHit) }
                    }
                    DictationLanguageMenu()
                }
                .disabled(!canWrite || sending)
            } editor: {
                DictationEditor(state: dictation, empty: draft.isEmpty, placeholder: placeholder) {
                    LocalTextEditor(
                        text: $draft,
                        placeholder: placeholder,
                        maximumLines: 6,
                        focused: $focused,
                        selection: $editorSelection,
                        composing: $editorComposing,
                        selectionRequest: $editorSelectionRequest,
                        commandKeys: canSend ? ["submit"] : [],
                        onCommand: { key in
                            if key == "submit" && canSend {
                                if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                                Task { await sendMessage() }
                            }
                        },
                        onPasteImages: makeImagePasteHandler(hasLocal: attachTarget.hasLocal, selection: resolvedSelection, harness: resolvedHarness)
                    )
                    .disabled(!canWrite || sending)
                }
            } microphone: {
                if canWrite {
                    let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch
                    DictationControl(
                        state: dictation,
                        draft: $draft,
                        selection: { focused ? editorSelection : nil },
                        selectionRequest: $editorSelectionRequest,
                        enabled: canDictate
                    ) {
                        canDictate && !editorComposing && model.generation == host && model.contentGeneration == reading
                            && model.privateSnapshot.accepts(opening)
                    }
                }
            } action: {
                Button {
                    if showsStop {
                        onStopAll()
                    } else {
                        if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                        Task { await sendMessage() }
                    }
                } label: {
                    Group {
                        if showSpinner {
                            ProgressView().controlSize(.small).tint(PhoneTheme.ink2)
                        } else if showsStop {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(PhoneTheme.canvas)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(canSend ? Color.white : PhoneTheme.faint)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(
                        showsStop ? PhoneTheme.ink : (canSend ? PhoneTheme.accent : PhoneTheme.bubble),
                        in: Circle()
                    )
                    .padding(4)
                    .contentShape(.interaction, Rectangle())
                    .contentShape(.hoverEffect, Circle().inset(by: 4))
                }
                .buttonStyle(.plain)
                .disabled(showsStop ? sending : !canSend)
                .accessibilityLabel(showsStop ? "停止回应" : "发送消息")
            }
        }
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(PhoneTheme.canvas)
        .modifier(AttachSupport(key: attachKey, selection: resolvedSelection, harness: resolvedHarness, source: $attachSource))
        .onAppear {
            openedHost = model.generation
            openedWindow = model.privateSnapshot.epoch
            if draft.isEmpty, let held = model.takeDraft(for: attachKey) {
                draft = held
            }
        }
        .onChange(of: draft) { _, _ in
            if !sending { pendingSendRequestId = nil }
        }
        .onChange(of: replyTo?.id) { _, next in
            if next != nil { focused = true }
            if !sending { pendingSendRequestId = nil }
        }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            dictation.cancel()
            pendingSendRequestId = nil
        }
        .onDisappear {
            dictation.cancel()
            spinnerTask?.cancel()
            spinnerTask = nil
            let sameWindow = model.generation == openedHost && model.privateSnapshot.epoch == openedWindow && model.hasContentWindow
            if !sending && sameWindow && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                model.holdDraft(draft, for: attachKey)
            }
        }
        .onChange(of: insertion, initial: true) { _, next in
            guard let next else { return }
            switch next.kind {
            case let .prefixText(token):
                if !draft.hasPrefix(token) { draft = token + draft }
            case let .replaceDraft(text):
                draft = text
            case let .attachSession(id, title):
                let labelStr = String(title.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression).prefix(24))
                if !sessionRefs.contains(where: { $0.id == id }) {
                    sessionRefs.append((id: id, title: labelStr))
                }
                let token = "@#\(labelStr) "
                if !draft.contains(token) { draft = token + draft }
            }
            focused = true
            insertion = nil
        }
    }

    private func sendMessage() async {
        let clean = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentCount = model.attachmentCount(attachKey)
        let hasAttachments = attachmentCount > 0
        guard (!clean.isEmpty || hasAttachments), !sending, canWrite, dictation.phase == .idle else { return }
        dictation.cancel()
        let savedReply = replyTo
        let replyId = savedReply?.id
        // Prune any sessionRefs whose `@#<title>` marker the user already deleted from the draft.
        let activeRefs = sessionRefs.filter { draft.contains("@#\($0.title)") }
        let refs = activeRefs.map(\.id)
        let savedRefs = sessionRefs
        let requestId = pendingSendRequestId ?? UUID().uuidString.lowercased()
        pendingSendRequestId = requestId
        let replyPreview: PhoneRoomReplyPreview? = savedReply.map { ref in
            let authorName: String
            switch ref.author {
            case .person: authorName = "我"
            case let .agent(aid, name, _, _): authorName = index.agentById[aid]?.name ?? name ?? "Agent"
            case .system: authorName = "系统"
            }
            let excerpt = !ref.text.isEmpty ? ref.text : ref.attachments.first.map { "[附件] \($0.name)" } ?? ""
            return PhoneRoomReplyPreview(id: ref.id, author: authorName, text: excerpt)
        }

        sending = true
        spinnerTask?.cancel()
        spinnerTask = Task {
            try? await Task.sleep(for: .milliseconds(450))
            if !Task.isCancelled && sending { showSpinner = true }
        }
        externalError = nil

        var attachmentIds: [String] = []
        var sendOwner: UUID?
        if hasAttachments {
            let owner = UUID()
            guard model.beginFirstAttachments(attachKey, owner: owner, prompt: clean) else {
                spinnerTask?.cancel()
                spinnerTask = nil
                showSpinner = false
                sending = false
                externalError = "请等待附件准备完成后再试。"
                return
            }
            sendOwner = owner
            let result = await model.attachmentsToSend(attachKey, target: nil, owner: owner, expected: attachmentCount)
            switch result {
            case let .success(ids):
                attachmentIds = ids
            case let .failure(block):
                model.endAttachmentSend(attachKey, owner: owner)
                switch block {
                case let .reason(words): externalError = words
                case .waiting: externalError = "请等待附件准备完成后再试。"
                }
                spinnerTask?.cancel()
                spinnerTask = nil
                showSpinner = false
                sending = false
                return
            }
        }

        draft = ""
        replyTo = nil
        sessionRefs = []
        onOptimisticSend(AgentRoomView.OptimisticRoomBubble(text: clean, attachmentCount: attachmentCount, replyPreview: replyPreview))
        do {
            let next = try await model.postAgentRoomMessage(
                roomId: roomId,
                text: clean,
                replyToId: replyId,
                sessionRefs: refs,
                attachmentIds: attachmentIds,
                requestId: requestId
            )
            pendingSendRequestId = nil
            if let owner = sendOwner {
                model.endAttachmentSend(attachKey, owner: owner)
                model.attachmentsSent(attachKey)
            }
            onDetailUpdated(next)
        } catch {
            if let owner = sendOwner {
                model.endAttachmentSend(attachKey, owner: owner)
            }
            onOptimisticSend(nil)
            draft = clean
            replyTo = savedReply
            sessionRefs = savedRefs
            externalError = error.localizedDescription
        }
        spinnerTask?.cancel()
        spinnerTask = nil
        showSpinner = false
        sending = false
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
                        let hue = PhoneTheme.agentHue(entry.avatar.hue)
                        let plate = PhoneTheme.agentPlate(entry.avatar.hue)
                        Button { onTap(entry.name) } label: {
                            HStack(spacing: 6) {
                                AgentFace(avatar: entry.avatar, size: 18, still: true)
                                Text("@\(PhoneConversation.visible(entry.name))")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(hue)
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(plate, in: Capsule())
                            .overlay(Capsule().stroke(hue.opacity(0.28)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 4)
        }
    }
}

private struct PhoneRoomReplyPreview: Equatable {
    let id: String
    let author: String
    let text: String
}

private struct PhoneRoomSessionCardData: Equatable, Identifiable {
    let id: String
    let title: String
    let status: String
    let pendingQuestions: Int
    let projectName: String?
    let branch: String?
}

/** Equatable message row so SwiftUI skips redrawing untouched earlier bubbles during active streaming. */
private struct AgentRoomMessageRowView: View, Equatable {
    let message: PhoneRoomMessage
    let agent: PhoneAgentEntry?
    let remoteLabel: String?
    let replyPreview: PhoneRoomReplyPreview?
    let referencedSessions: [PhoneRoomSessionCardData]
    let mentionAgents: [(id: String, name: String)]
    let agentHueById: [String: String]
    let fileScope: ReplyFileScope?
    let canInspectSideSession: Bool
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onOpenCodeDiff: (String) -> Void
    let onOpenSession: (String) -> Void
    let onOpenFile: (String, String?, String) -> Void
    let onOpenAttachment: (PhoneAttachChip) -> Void
    let onReply: () -> Void
    let onRetry: () -> Void
    let onStop: () -> Void

    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?

    private var sessionTitlesById: [String: String] {
        referencedSessions.isEmpty ? [:] : Dictionary(referencedSessions.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
    }

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.message == rhs.message
            && lhs.agent?.id == rhs.agent?.id
            && lhs.agent?.name == rhs.agent?.name
            && lhs.agent?.avatar == rhs.agent?.avatar
            && lhs.remoteLabel == rhs.remoteLabel
            && lhs.replyPreview == rhs.replyPreview
            && lhs.referencedSessions == rhs.referencedSessions
            && lhs.mentionAgents.count == rhs.mentionAgents.count
            && zip(lhs.mentionAgents, rhs.mentionAgents).allSatisfy { $0.id == $1.id && $0.name == $1.name }
            && lhs.agentHueById == rhs.agentHueById
            && lhs.fileScope == rhs.fileScope
            && lhs.canInspectSideSession == rhs.canInspectSideSession
            && lhs.canWrite == rhs.canWrite
    }

    private var formattedTime: String? {
        PhoneTime.parse(.string(message.at)).map { PhoneTime.message($0) }
    }

    var body: some View {
        switch message.author {
        case .system:
            HStack {
                Spacer()
                Text(PhoneConversation.visible(message.text))
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .multilineTextAlignment(.center)
                Spacer()
            }
            .padding(.vertical, 4)

        case .person:
            let pictures = message.attachments.filter(\.drawn)
            let fileChips = message.attachments.filter { !$0.drawn }
            VStack(alignment: .trailing, spacing: 4) {
                if !pictures.isEmpty {
                    MessagePictures(chips: pictures, alignment: .trailing) { chip in onOpenAttachment(chip) }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                if !message.text.isEmpty || replyPreview != nil || !fileChips.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        if let replyPreview {
                            RoomReplyQuoteStrip(preview: replyPreview)
                        }
                        if !message.text.isEmpty {
                            RoomPersonBodyView(
                                text: message.text,
                                mentionAgents: mentionAgents,
                                agentHueById: agentHueById,
                                sessionTitles: sessionTitlesById
                            )
                        }
                        if !fileChips.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(fileChips) { chip in
                                    SentAttachmentChip(chip: chip) { onOpenAttachment(chip) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                    .contextMenu {
                        if !message.text.isEmpty {
                            Button("复制", systemImage: "doc.on.doc") {
                                LocalClipboard.copy(message.text)
                            }
                        }
                        if canWrite {
                            Button("引用回复", systemImage: "arrowshape.turn.up.left", action: onReply)
                        }
                    }
                }

                if !referencedSessions.isEmpty {
                    AgentRoomSessionRefCardsView(
                        sessions: referencedSessions,
                        onOpenDiff: onOpenCodeDiff,
                        onOpenSession: onOpenSession
                    )
                    .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                }

                if let time = formattedTime {
                    Text(time)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PhoneTheme.faint)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

        case let .agent(_, agentName, _, _):
            let displayName = agent?.name ?? agentName ?? "Agent"
            let running = message.status == "running"
            let failed = message.status == "failed"
            let retryable = failed || message.status == "cancelled" || message.status == "unknown"
            let hasBody = !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    AgentFace(avatar: agent?.avatar ?? PhoneAgentAvatar.unknown, size: 24, face: running ? .running : failed ? .failed : .idle, still: !running)
                    Text(PhoneConversation.visible(displayName))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                    if let remoteLabel {
                        Label(remoteLabel, systemImage: "desktopcomputer")
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(PhoneTheme.sunken, in: Capsule())
                    }
                    Spacer()
                    if let dur = PhoneAgentRooms.formatDuration(message.durationMs) {
                        Text(dur).font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                    } else if let time = formattedTime {
                        Text(time).font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    if let replyPreview {
                        RoomReplyQuoteStrip(preview: replyPreview)
                    }

                    if running && !hasBody {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text(PhoneConversation.visible(message.liveActivity ?? "\(displayName) 正在回应…"))
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.muted)
                        }
                    } else if failed && !hasBody {
                        Text(PhoneConversation.visible(message.error ?? "本轮回应失败"))
                            .font(.subheadline)
                            .foregroundStyle(PhoneTheme.red)
                    } else {
                        let displayMarkdown = sessionTitlesById.isEmpty
                            ? message.text
                            : PhoneAgentRooms.formatAgentSessionRefs(message.text, titlesById: sessionTitlesById)
                        if let sid = message.sideSessionId, !sid.isEmpty, let fileScope {
                            ReplyMarkdown(
                                session: sid,
                                initialText: displayMarkdown,
                                streaming: running,
                                liveMessageId: nil,
                                open: { ref, root in onOpenFile(ref, root, sid) }
                            )
                            .environment(\.replyFileScope, fileScope)
                        } else {
                            MarkdownView(text: displayMarkdown, streaming: running, paced: true, equatableScope: message.id)
                        }
                        if running {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text(PhoneConversation.visible(message.liveActivity ?? "正在回应…"))
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                        }
                    }

                    if let delivery = message.delivery, delivery.files > 0 {
                        AgentRoomDeliveryCardView(
                            delivery: delivery,
                            sideSessionId: canInspectSideSession ? message.sideSessionId : nil,
                            onOpenDiff: onOpenDiff
                        )
                    }

                    if !referencedSessions.isEmpty {
                        AgentRoomSessionRefCardsView(
                            sessions: referencedSessions,
                            onOpenDiff: onOpenCodeDiff,
                            onOpenSession: onOpenSession
                        )
                    }

                    HStack(spacing: 14) {
                        if canInspectSideSession, let sid = message.sideSessionId, !sid.isEmpty {
                            Button {
                                onInspect(sid)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "list.bullet.rectangle")
                                    Text(message.toolCount > 0 ? "已执行 \(message.toolCount) 步" : "查看过程")
                                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                                }
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .frame(minHeight: 32)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if !running && hasBody {
                            Button {
                                LocalClipboard.copy(message.text)
                                copied = true
                                copyTask?.cancel()
                                copyTask = Task {
                                    try? await Task.sleep(for: .seconds(1.6))
                                    if !Task.isCancelled { copied = false }
                                }
                            } label: {
                                Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                                    .font(.caption)
                                    .foregroundStyle(copied ? PhoneTheme.green : PhoneTheme.muted)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if running && canWrite {
                            Button {
                                onStop()
                            } label: {
                                Text("停止")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if retryable && canWrite {
                            Button {
                                onRetry()
                            } label: {
                                Text("重试")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PhoneTheme.accent)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if !running && canWrite {
                            Button {
                                onReply()
                            } label: {
                                Text("引用")
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.top, 2)
                }
                .padding(.leading, 32)
            }
            .onDisappear { copyTask?.cancel() }
            .contextMenu {
                if hasBody {
                    Button("复制回复", systemImage: "doc.on.doc") {
                        LocalClipboard.copy(message.text)
                    }
                }
                if canWrite {
                    Button("引用回复", systemImage: "arrowshape.turn.up.left", action: onReply)
                }
                if canInspectSideSession, let sid = message.sideSessionId, !sid.isEmpty {
                    Button("查看执行过程", systemImage: "list.bullet.rectangle") {
                        onInspect(sid)
                    }
                }
            }
        }
    }
}

/** Interactive Code Session cards shown under room messages for 1-tap native Diff inspection or session jump. */
private struct AgentRoomSessionRefCardsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let sessions: [PhoneRoomSessionCardData]
    let onOpenDiff: (String) -> Void
    let onOpenSession: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(sessions) { item in
                let waiting = item.status == "waiting-approval" || item.pendingQuestions > 0
                let running = item.status == "running"
                let failed = item.status == "failed"
                let dotColor: Color = waiting ? PhoneTheme.amber : running ? PhoneTheme.accent : failed ? PhoneTheme.red : PhoneTheme.muted
                let stateLabel = waiting ? "等你处理" : running ? "运行中" : failed ? "失败" : "空闲"
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 7) {
                        Circle().fill(dotColor).frame(width: 7, height: 7)
                        Text(PhoneConversation.visible(item.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(stateLabel)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(dotColor)
                    }
                    HStack(spacing: 6) {
                        if let proj = item.projectName, !proj.isEmpty {
                            Text(PhoneConversation.visible(proj))
                                .font(.caption2)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                        if let branch = item.branch, !branch.isEmpty {
                            Text(PhoneConversation.visible(branch))
                                .font(.caption2.monospaced())
                                .foregroundStyle(PhoneTheme.ink2)
                                .lineLimit(1)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        Spacer(minLength: 4)
                        Button {
                            if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                            onOpenDiff(item.id)
                        } label: {
                            Text("查看改动")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(PhoneTheme.sunken, in: Capsule())
                                .overlay(Capsule().stroke(PhoneTheme.line))
                        }
                        .buttonStyle(.plain)

                        Button {
                            if !reduceMotion { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                            onOpenSession(item.id)
                        } label: {
                            HStack(spacing: 3) {
                                Text("打开会话")
                                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PhoneTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(PhoneTheme.accent.opacity(0.10), in: Capsule())
                            .overlay(Capsule().stroke(PhoneTheme.accent.opacity(0.28)))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(waiting ? PhoneTheme.amber.opacity(0.45) : PhoneTheme.line)
                )
            }
        }
    }
}

/** Compact quote strip shown inside a room message when replying to an earlier turn. */
private struct RoomReplyQuoteStrip: View {
    let preview: PhoneRoomReplyPreview

    var body: some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 1)
                .fill(PhoneTheme.lineStrong)
                .frame(width: 2)
            VStack(alignment: .leading, spacing: 1) {
                Text(PhoneConversation.visible(preview.author))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PhoneTheme.ink2)
                Text(PhoneConversation.visible(preview.text))
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(2)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/** Person bubble renderer aligned with Code sessions: agent-hue tinted `@mentions`, `#session` chips, tappable URLs, fenced code blocks, and long-text fold. */
private struct RoomPersonBodyView: View {
    @Environment(\.colorScheme) private var colorScheme
    let text: String
    let mentionAgents: [(id: String, name: String)]
    let agentHueById: [String: String]
    let sessionTitles: [String: String]

    @State private var expanded = false

    private static let foldLimit = 480

    private static func foldedText(_ raw: String) -> String {
        var prefix = String(raw.prefix(foldLimit))
        // Keep fenced code blocks balanced if the fold cut happens inside one.
        let fenceCount = prefix.components(separatedBy: "```").count - 1
        if fenceCount % 2 == 1 {
            if let lastFence = prefix.range(of: "```", options: .backwards) {
                let before = String(prefix[..<lastFence.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !before.isEmpty {
                    prefix = before
                } else {
                    prefix += "\n```"
                }
            }
        }
        return prefix + "…"
    }

    var body: some View {
        let isLong = text.count > Self.foldLimit
        let shownText = isLong && !expanded ? Self.foldedText(text) : text
        let blocks = PhoneAgentRooms.parsePersonBlocks(shownText, agents: mentionAgents, sessionTitles: sessionTitles)

        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case let .prose(segments):
                    Text(attributedProse(segments))
                        .font(PhoneTheme.body)
                        .foregroundStyle(PhoneTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                case let .code(lang, codeBody):
                    VStack(alignment: .leading, spacing: 4) {
                        if let lang, !lang.isEmpty {
                            Text(lang)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PhoneTheme.muted)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(PhoneConversation.visible(codeBody))
                                .font(.system(.footnote, design: .monospaced))
                                .foregroundStyle(PhoneTheme.ink)
                                .fixedSize(horizontal: true, vertical: true)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(PhoneTheme.line))
                }
            }

            if isLong {
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Text(expanded ? "收起长消息" : "展开全文（共 \(text.count) 字）")
                            .font(PhoneTheme.caption.weight(.medium))
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(PhoneTheme.ink2)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func attributedProse(_ segments: [PhoneRoomInlineSegment]) -> AttributedString {
        var result = AttributedString()
        for segment in segments {
            switch segment {
            case let .text(raw):
                result.append(AttributedString(PhoneConversation.visible(raw)))
            case let .mention(name, agentId):
                let hueName = agentHueById[agentId] ?? "neutral"
                let tint = PhoneTheme.agentHue(hueName)
                var pill = AttributedString("\u{2009}@\(PhoneConversation.visible(name))\u{2009}")
                pill.foregroundColor = tint
                pill.backgroundColor = tint.opacity(colorScheme == .dark ? 0.24 : 0.14)
                pill.font = PhoneTheme.body.weight(.medium)
                result.append(pill)
            case let .user(label):
                let userInk = Color(PhoneTheme.contentPathInk)
                var pill = AttributedString("\u{2009}@\(PhoneConversation.visible(label))\u{2009}")
                pill.foregroundColor = userInk
                pill.backgroundColor = userInk.opacity(0.12)
                pill.font = PhoneTheme.body.weight(.medium)
                result.append(pill)
            case let .session(label, _):
                var chip = AttributedString("\u{2009}# \(PhoneConversation.visible(label))\u{2009}")
                chip.foregroundColor = Color(PhoneTheme.contentPathInk)
                chip.backgroundColor = Color(PhoneTheme.contentChipWash)
                chip.font = PhoneTheme.body.weight(.medium)
                result.append(chip)
            case let .link(label, url):
                var link = AttributedString(PhoneConversation.visible(label))
                link.link = url
                link.foregroundColor = PhoneTheme.accent
                link.underlineStyle = .single
                result.append(link)
            }
        }
        return result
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

private struct RoomRemoteDisplayInfo: Equatable {
    let name: String
    let online: Bool
    let paired: Bool
}

/** Multi-Agent / Multi-Machine Orchestration Card aligned with Web's `RoomDispatchCard`. */
private struct AgentRoomDispatchCardView: View, Equatable {
    let messages: [PhoneRoomMessage]
    let agentById: [String: PhoneAgentEntry]
    let remoteInfoByHostId: [String: RoomRemoteDisplayInfo]
    let validTaskIds: Set<String>
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onStopAll: () -> Void
    let onStopMember: (String) -> Void
    let onSynthesize: ([String]) -> Void
    let onOpenRemote: (String, String?) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.messages == rhs.messages
            && lhs.remoteInfoByHostId == rhs.remoteInfoByHostId
            && lhs.canWrite == rhs.canWrite
            && lhs.messages.allSatisfy { msg in
                if case let .agent(aid, _, _, _) = msg.author {
                    return lhs.agentById[aid]?.name == rhs.agentById[aid]?.name
                        && lhs.agentById[aid]?.avatar == rhs.agentById[aid]?.avatar
                        && (msg.sideSessionId.map { lhs.validTaskIds.contains($0) == rhs.validTaskIds.contains($0) } ?? true)
                }
                return true
            }
    }

    var body: some View {
        let hosts = Set(messages.map { $0.remote?.hostId ?? "local" })
        let running = messages.filter { $0.remote?.status == .running || ($0.remote == nil && ($0.status == "running" || $0.status == "sending")) }.count
        let localRunning = messages.filter { $0.remote == nil && ($0.status == "running" || $0.status == "sending") }.count
        let waiting = messages.filter { $0.remote?.status == .waitingApproval || $0.status == "waiting-approval" }.count
        let completedNames: [String] = messages.compactMap { msg in
            let done = msg.remote?.status == .completed || (msg.remote == nil && msg.status == "completed")
            guard done, case let .agent(aid, name, _, _) = msg.author else { return nil }
            return PhoneConversation.visible(agentById[aid]?.name ?? name ?? "Agent")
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
                        let displayName = PhoneConversation.visible(entry?.name ?? name ?? "Agent")
                        let remoteInfo = msg.remote.flatMap { remoteInfoByHostId[$0.hostId] }
                        let isWaiting = msg.remote?.status == .waitingApproval || msg.status == "waiting-approval"
                        let isRunning = msg.remote?.status == .running || (msg.remote == nil && (msg.status == "running" || msg.status == "sending"))
                        let inspectableSid: String? = {
                            guard let sid = msg.sideSessionId, !sid.isEmpty, validTaskIds.contains(sid) else { return nil }
                            return sid
                        }()
                        HStack(spacing: 8) {
                            AgentFace(
                                avatar: entry?.avatar ?? PhoneAgentAvatar.unknown,
                                size: 20,
                                face: isRunning ? .running : .idle,
                                still: !isRunning
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(displayName).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    if let remoteInfo {
                                        HStack(spacing: 3) {
                                            Circle().fill(remoteInfo.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6)
                                            Text(PhoneConversation.visible(remoteInfo.name)).font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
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
                                        Text(msg.toolCount > 0 ? "已执行 \(msg.toolCount) 步" : PhoneConversation.visible(msg.liveActivity ?? "执行中"))
                                            .font(.caption2).foregroundStyle(PhoneTheme.accent).lineLimit(1)
                                    } else if msg.status == "completed" {
                                        Text("已完成").font(.caption2).foregroundStyle(PhoneTheme.green)
                                    } else {
                                        Text(PhoneConversation.visible(msg.status ?? "")).font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                    if let d = msg.delivery, d.files > 0, let sid = inspectableSid {
                                        Button {
                                            onOpenDiff(sid)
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
                                if remote.status == .prepared && remote.sessionId == nil {
                                    Text("需在桌面端发送").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                } else if let info = remoteInfo, info.paired {
                                    Button(isWaiting ? "去审批" : "查看") {
                                        onOpenRemote(remote.hostId, remote.sessionId)
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(isWaiting ? PhoneTheme.amber : PhoneTheme.accent)
                                    .frame(minHeight: 32)
                                    .contentShape(Rectangle())
                                    .buttonStyle(.plain)
                                }
                            } else {
                                HStack(spacing: 10) {
                                    if let sid = inspectableSid {
                                        Button("过程") { onInspect(sid) }
                                            .font(.caption)
                                            .foregroundStyle(PhoneTheme.accent)
                                            .frame(minHeight: 32)
                                            .contentShape(Rectangle())
                                            .buttonStyle(.plain)
                                    }
                                    if msg.status == "running" && canWrite {
                                        Button("停止") { onStopMember(aid) }
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(PhoneTheme.muted)
                                            .frame(minHeight: 32)
                                            .contentShape(Rectangle())
                                            .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                        .padding(8)
                        .background(isWaiting ? PhoneTheme.amber.opacity(0.08) : PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 8))
                    }
                }
            }

            if (localRunning > 0 || (completedNames.count >= 2 && running == 0)) && canWrite {
                HStack(spacing: 10) {
                    if localRunning > 0 {
                        Button("停止全部", action: onStopAll)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(PhoneTheme.muted)
                            .frame(minHeight: 32)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                    }
                    Spacer()
                    if completedNames.count >= 2 && running == 0 {
                        Button {
                            onSynthesize(completedNames)
                        } label: {
                            Label("汇总交接", systemImage: "sparkles")
                                .font(.caption.weight(.semibold))
                                .frame(minHeight: 32)
                                .contentShape(Rectangle())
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
    let onToggleMember: (String, Bool) async -> String?
    let onOpenSession: (String) -> Void
    let onOpenRemote: (String) -> Void

    @State private var togglingId: String?
    @State private var toggleError: String?

    var body: some View {
        let memberById = Dictionary(detail.members.map { ($0.agentId, $0) }, uniquingKeysWith: { _, latest in latest })
        NavigationStack {
            List {
                if let toggleError {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(PhoneTheme.red)
                            Text(toggleError).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                            Spacer()
                            Button { self.toggleError = nil } label: { Image(systemName: "xmark").font(.caption) }
                                .foregroundStyle(PhoneTheme.muted)
                                .buttonStyle(.plain)
                        }
                    }
                }
                ForEach(allAgents, id: \.id) { entry in
                    let member = memberById[entry.id]
                    let inRoom = member != nil
                    let onlyOne = inRoom && detail.members.count <= 1
                    let isBusy = togglingId == entry.id
                    HStack(spacing: 10) {
                        AgentFace(avatar: entry.avatar, size: 28, still: true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(PhoneConversation.visible(entry.name)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                            if case let .remote(hostId, _) = entry.destination {
                                let info = model.roomRemoteComputerInfo(hostId: hostId)
                                HStack(spacing: 4) {
                                    Circle().fill(info.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6)
                                    Text(PhoneConversation.visible(info.name)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                            } else if !entry.duty.isEmpty {
                                Text(PhoneConversation.visible(entry.duty)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                        }
                        Spacer()
                        if inRoom, let sid = member?.sessionId, !sid.isEmpty {
                            Button("过程") { onOpenSession(sid) }
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.accent)
                                .frame(minHeight: 34)
                                .contentShape(Rectangle())
                                .buttonStyle(.plain)
                        } else if inRoom, case let .remote(hostId, _) = entry.destination,
                                  model.roomRemoteComputerInfo(hostId: hostId).host != nil {
                            Button("打开电脑") { onOpenRemote(hostId) }
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.accent)
                                .frame(minHeight: 34)
                                .contentShape(Rectangle())
                                .buttonStyle(.plain)
                        }
                        if isBusy {
                            ProgressView().controlSize(.small).frame(minWidth: 36, minHeight: 34)
                        } else {
                            Button(inRoom ? "移除" : "加入") {
                                guard togglingId == nil else { return }
                                togglingId = entry.id
                                toggleError = nil
                                Task {
                                    let err = await onToggleMember(entry.id, inRoom)
                                    togglingId = nil
                                    if let err { toggleError = err }
                                }
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(inRoom ? PhoneTheme.muted : PhoneTheme.accent)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 32)
                            .background(inRoom ? PhoneTheme.sunken : PhoneTheme.accent.opacity(0.10), in: Capsule())
                            .disabled(!canWrite || onlyOne || togglingId != nil)
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PhoneTheme.canvas)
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

/** Native sheet for inspecting a room member's backing session or a referenced Code session's native `DiffTextView` changes. */
private struct AgentRoomDrawerSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let sessionId: String
    let initialTab: Int
    let isCodeSession: Bool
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
    @State private var steerFailed = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("视图", selection: $tab) {
                    Text(isCodeSession ? "会话概览" : "概览与纠偏").tag(0)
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
            .navigationTitle(isCodeSession ? "代码会话" : "执行过程")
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
        let index = model.roomSnapshotIndex()
        let task = index.taskById[sessionId]
        let proj = task?["workspaceId"].string.flatMap { index.workspaceNameById[$0] }
        let branch = task?["worktree"]["branch"].string ?? task?["branch"].string
        return List {
            if let task {
                Section("会话状态") {
                    LabeledContent("标题", value: PhoneConversation.visible(task["title"].string ?? "未命名"))
                    LabeledContent("状态", value: task["status"].string ?? "idle")
                    if let proj, !proj.isEmpty {
                        LabeledContent("项目", value: PhoneConversation.visible(proj))
                    }
                    if let branch, !branch.isEmpty {
                        LabeledContent("分支", value: PhoneConversation.visible(branch))
                    }
                }
            }
            if !isCodeSession && canWrite {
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
                        Text(steerFeedback)
                            .font(.caption)
                            .foregroundStyle(steerFailed ? PhoneTheme.red : PhoneTheme.green)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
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
                                    Text(PhoneConversation.visible(path)).font(.footnote.monospaced()).foregroundStyle(PhoneTheme.ink).lineLimit(1)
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
                                if let lines = diffLines[key] {
                                    if lines.isEmpty {
                                        Text("暂无可显示的文本差异")
                                            .font(.caption)
                                            .foregroundStyle(PhoneTheme.muted)
                                            .padding(8)
                                    } else {
                                        ScrollView(.horizontal) {
                                            DiffTextView(lines: lines, selection: nil, noted: [], onTap: nil)
                                        }
                                        .padding(8)
                                        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 8))
                                    }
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
            VStack {
                Spacer()
                Text(isCodeSession ? "该代码会话暂未修改项目文件。" : "该成员暂未修改项目文件。")
                    .font(PhoneTheme.row)
                    .foregroundStyle(PhoneTheme.muted)
                Spacer()
            }
        }
    }

    private func sendSteer() async {
        let clean = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !steering else { return }
        steering = true
        steerFeedback = nil
        steerFailed = false
        do {
            try await model.steerAgentRoom(roomId: roomId, sessionId: sessionId, text: clean)
            steerText = ""
            steerFeedback = "已发给当前成员继续执行"
            steerFailed = false
        } catch {
            steerFeedback = error.localizedDescription
            steerFailed = true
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
                                AgentFace(avatar: entry.avatar, size: 24, still: true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(PhoneConversation.visible(entry.name)).foregroundStyle(PhoneTheme.ink)
                                    if case let .remote(hostId, _) = entry.destination {
                                        Text(PhoneConversation.visible(model.roomRemoteComputerInfo(hostId: hostId).name))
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
                                Text(PhoneConversation.visible(ws.name)).tag(ws.id)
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
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("新建聊天室")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await create() }
                    } label: {
                        if saving { ProgressView().controlSize(.small) }
                        else { Text("开始聊天").fontWeight(.semibold) }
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
        .interactiveDismissDisabled(saving)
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
