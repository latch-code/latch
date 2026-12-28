import LatchNativeCore
import SwiftUI

/** 我的 Agent: the list is the root; choosing an Agent opens its conversation or Home workbench, pushed on a phone and beside the list on an iPad. */
struct AgentsTabView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var selectionCoordinator = PhoneCompactListSelectionCoordinator()
    private var selection: Binding<String?> {
        Binding(
            get: { model.selectedRoomId ?? model.agentPath.first },
            set: { next in
                if let next {
                    selectionCoordinator.noteSelectionActivated()
                    if PhoneAgentRooms.validRoomId(next) {
                        model.selectAgentRoom(next)
                    } else {
                        model.selectAgent(next)
                    }
                } else {
                    selectionCoordinator.reset()
                    model.selectedRoomId = nil
                    model.agentPath = []
                    if model.sessionId != nil { model.closeSession() }
                }
            }
        )
    }
    private struct ActiveComputerKey: Equatable {
        let host: UUID
        let transport: NativeTransportEpoch?
    }
    private var activeComputer: ActiveComputerKey? {
        guard model.tab == .agents, model.connected, model.transportReady,
              model.snapshot["catalog"]["features"]["customAgents"].bool else { return nil }
        return ActiveComputerKey(host: model.generation, transport: model.installedTransport)
    }
    var body: some View {
        NavigationSplitView(preferredCompactColumn: $column) {
            AgentList(selection: selection, selectionCoordinator: selectionCoordinator)
                .syncTabBar(hidden: false)
                .background(
                    PhoneCompactSidebarAppearanceBridge(coordinator: selectionCoordinator)
                        .frame(width: 0, height: 0)
                        .allowsHitTesting(false)
                )
        } detail: {
            if let roomId = model.selectedRoomId {
                NavigationStack { AgentRoomView(roomId: roomId) }.id(["room", model.generation.uuidString, roomId])
            } else if let id = model.agentPath.first {
                NavigationStack { AgentChat(id: id) }.id([model.generation.uuidString, id])
            }
            // Only a list with Agents in it asks for a choice on iPad/regular widths; compact never renders empty detail.
            else if width != .compact && model.agentAccess == .ready && !model.agentsDashboard().rows.isEmpty {
                PhoneStateView(title: "选择 Agent", symbol: "person.crop.circle").background(PhoneTheme.canvas)
            } else {
                PhoneTheme.canvas.ignoresSafeArea()
            }
        }
        .modifier(LarkInboxReader())
        .onChange(of: width) { _, _ in selectionCoordinator.reset() }
        .onChange(of: column) { old, next in
            if width == .compact && old == .detail && next == .sidebar {
                selectionCoordinator.reset()
                if model.selectedRoomId != nil { model.selectedRoomId = nil }
                if !model.agentPath.isEmpty { model.agentPath = [] }
                if model.sessionId != nil { model.closeSession() }
            }
        }
        .onChange(of: model.selectedRoomId ?? model.agentPath.first, initial: true) { _, id in
            if id == nil { selectionCoordinator.reset() }
            else { selectionCoordinator.noteSelectionActivated() }
            column = id == nil ? .sidebar : .detail
        }
        .onChange(of: activeComputer, initial: true) { _, current in
            guard let current else { return }
            Task {
                guard activeComputer == current, model.agentAccess == .closed else { return }
                await model.openAgents()
            }
        }
    }
}

/** A detail a person may need, behind ⓘ. */
struct HintButton: View {
    let label: String
    let text: String
    @State private var shown = false
    var body: some View {
        Button { shown = true } label: { PhoneActionLabel(label, systemImage: "info.circle", iconOnly: true) }
            .buttonStyle(.plain).foregroundStyle(PhoneTheme.muted)
            .popover(isPresented: $shown) {
                Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).padding(14).frame(idealWidth: 280)
                    .fixedSize(horizontal: false, vertical: true).presentationCompactAdaptation(.popover)
            }
    }
}

/** A few words under a control, which open the whole explanation: the words say what matters, ⓘ says there is more. */
struct HintLine: View {
    let words: String
    let text: String
    @State private var shown = false
    var body: some View {
        Button { shown = true } label: {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(words).font(PhoneTheme.caption).multilineTextAlignment(.leading)
                Image(systemName: "info.circle").font(PhoneIcon.mark).accessibilityHidden(true)
            }
            .foregroundStyle(PhoneTheme.muted)
            // The line, the gap over it and the one below make a 44-point target that stops short of the next control.
            .padding(.bottom, 12)
            .padding(8).contentShape(Rectangle()).padding(-8)
        }
        .buttonStyle(PhonePressStyle(scale: 1))
        .accessibilityHint("查看说明")
        .popover(isPresented: $shown) {
            Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).padding(14).frame(idealWidth: 280)
                .fixedSize(horizontal: false, vertical: true).presentationCompactAdaptation(.popover)
        }
    }
}

/** A smaller data scope: what is locked, with the fine print behind ⓘ. Never an empty list. */
struct LockedAgents: View {
    var body: some View {
        PhoneStateView(title: "这台设备看不到 Agent", symbol: "lock",
            hint: "Agent 的指令、记忆和会话只对能读取全部数据的设备开放。在这台 Mac 的 设置 › 设备 里为这台设备打开「可以看项目文件」后可见。")
    }
}

/** The Host confirms an earlier write and leaves Agents out until it knows. */
struct ConfirmingAgents: View {
    var body: some View {
        PhoneStateView(title: "正在确认上一项修改", symbol: "clock", hint: "结果确认前不能读取或修改 Agent，Mac 会自己重试。")
    }
}

/** Whether a session can start on the Agent now, shown only when it cannot. */
struct Unavailable: View {
    let reason: String?
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "exclamationmark.triangle").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.amberIcon).accessibilityHidden(true)
            Text("不可用").font(.caption).foregroundStyle(PhoneTheme.amber)
            if let reason { HintButton(label: "为什么不可用", text: reason) }
        }
    }
}

/** Tracks visible session IDs in 我的 Agent without mutating SwiftUI state, guiding background session prefetch. */
@MainActor private final class AgentVisibleTracker {
    private var visible = Set<String>()
    func appeared(_ id: String?) { if let id { visible.insert(id) } }
    func disappeared(_ id: String?) { if let id { visible.remove(id) } }
    func orderedCandidates(from orderedIds: [String]) -> [String] {
        guard !orderedIds.isEmpty else { return [] }
        let onScreen = orderedIds.filter { visible.contains($0) }
        return onScreen.isEmpty ? Array(orderedIds.prefix(4)) : Array(onScreen.prefix(4))
    }
}

/** What `AgentList` derives from the list and the search, kept so a publish that changes neither does not filter and index it again. */
@MainActor private final class AgentListMemo {
    struct Key: Equatable {
        let snapshotVersion: UInt64
        /** The window the rows were read in: closing it withdraws them even when the list itself has not moved. */
        let window: UUID?
        let connected: Bool
        let controls: Set<String>
        let offersRooms: Bool
        let pins: [String: String?]
        let needle: String
    }
    struct Value {
        var pinned: [PhoneUnifiedChatItem] = []
        var feed: [PhoneUnifiedChatItem] = []
        var roomAttention: [PhoneRoomSummary] = []
        var runningRooms: [PhoneRoomSummary] = []
        var avatarById: [String: PhoneAgentAvatar] = [:]
        var sessionPrefetch: [String] = []
        var roomPrefetch: [String] = []
    }
    private var hit: (key: Key, value: Value)?
    /** No key while the list may not be shown: what was kept is dropped with it. */
    func value(_ key: Key?, build: () -> Value) -> Value {
        guard let key else { hit = nil; return Value() }
        if let hit, hit.key == key { return hit.value }
        let built = build()
        hit = (key, built)
        return built
    }
}

/** The list's shape: which rows the chats hold, in order, and which sections are there. */
private struct AgentListArrangement: Equatable {
    let feed: [String]
    let sections: [Bool]
}

private extension EnvironmentValues {
    @Entry var agentListArrangement: AgentListArrangement? = nil
}

/** A row moves with the list, while what it draws changes at once. */
private struct SteadyRowContent: ViewModifier {
    @Environment(\.agentListArrangement) private var arrangement
    func body(content: Content) -> some View { content.transaction(value: arrangement) { $0.animation = nil } }
}

private struct AgentTopicsSheetMode: Identifiable {
    let id = UUID()
    let archived: Bool
}

private struct AgentList: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var horizontalWidth
    @Binding var selection: String?
    let selectionCoordinator: PhoneCompactListSelectionCoordinator
    @State private var creating = false
    @State private var creatingRoom = false
    @State private var renamingRoom: PhoneRoomSummary?
    @State private var roomTitleDraft = ""
    @State private var deletingRoom: PhoneRoomSummary?
    @State private var optimisticPins: [String: (stamp: String?, settled: Bool, seq: Int)] = [:]
    @State private var pinSeq = 0
    @State private var pinsCollapsed = false
    @State private var pinsExpanded = false
    @State private var query = ""
    @State private var reply: PhoneSourceReply.Target?
    @State private var topicsSheet: AgentTopicsSheetMode?
    @State private var schedulesSheet = false
    @State private var runningExpanded = false
    @Environment(\.larkInbox) private var allLarkTopics
    @Environment(\.retryLarkInbox) private var retryLarkInbox
    @State private var visibleTracker = AgentVisibleTracker()
    @State private var listMemo = AgentListMemo()
    @State private var navConnectingShown = false
    @State private var slowConnectingShown = false

    private var externalSelection: String? {
        guard let sessionId = model.sessionId, let owner = model.agentPath.first else { return nil }
        return allLarkTopics.first { $0.latest.owner == owner && $0.topics.contains { $0.id == sessionId } }?.id
    }
    private var filtering: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var connecting: Bool { !model.connected && !model.offline && !model.restoringTransport && !model.retryingFromOffline && model.hostNotice == nil && model.selectedHost != nil }

    var body: some View {
        let access = model.agentAccess
        let dashboard = access == .ready ? model.agentsDashboard() : .empty
        let allRows = dashboard.rows
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let larkTopics = needle.isEmpty ? allLarkTopics : allLarkTopics.filter { $0.matchingTopic(needle) != nil }
        let retryLark = retryLarkInbox

        let allRooms = access == .ready && model.offersAgentRooms ? model.agentRooms() : []
        let optimisticPinStamps: [String: String?] = optimisticPins.mapValues(\.stamp)
        let memoKey = access == .ready ? AgentListMemo.Key(
            snapshotVersion: model.snapshotVersion,
            window: model.hasContentWindow && model.privateSnapshot.confirmed ? model.privateSnapshot.epoch : nil,
            connected: model.connected,
            controls: model.controlsInFlight,
            offersRooms: model.offersAgentRooms,
            pins: optimisticPinStamps,
            needle: needle
        ) : nil
        let list = listMemo.value(memoKey) {
            projectList(dashboard: dashboard, allRooms: allRooms, needle: needle, optimisticPins: optimisticPinStamps)
        }
        let taskById = access == .ready ? model.roomSnapshotIndex().taskById : [:]
        let serverPinDigest: [String: Bool] = {
            guard !optimisticPins.isEmpty else { return [:] }
            var map: [String: Bool] = [:]
            for row in allRows { map["agent:\(row.id)"] = row.entry.pinnedAt != nil }
            for room in allRooms { map["room:\(room.id)"] = room.pinnedAt != nil }
            return map
        }()
        let pinnedItems = list.pinned
        let feedItems = list.feed
        let roomAttention = list.roomAttention
        let runningRooms = list.runningRooms

        let attentionTopics = filtering ? [] : dashboard.attentionTopics
        let delegated = filtering ? [] : dashboard.delegatedAttention
        let replies = filtering ? [] : dashboard.replyAttention
        let proposals = filtering ? [] : dashboard.proposalAttention
        let handoffAttention = filtering ? [] : dashboard.actionableHandoffs
        let attentionTotal = attentionTopics.count + delegated.count + replies.count + proposals.count + handoffAttention.count + roomAttention.count

        // Show background running items when non-personal topics, active chat rooms, or delegated Code tasks are working.
        let runningNonPersonal = filtering ? [] : dashboard.runningTopics.filter { $0.kind != .personal }
        let runningHandoffs = filtering ? [] : dashboard.runningHandoffs
        let runningTotal = runningNonPersonal.count + runningHandoffs.count + runningRooms.count

        let offersSchedules = access == .ready && model.snapshot["catalog"]["features"]["automations"].bool && dashboard.totalScheduleCount > 0
        let offersTopics = access == .ready && dashboard.hasAnyTopics
        let showsSearch = access == .ready && (allRows.count + allRooms.count >= 5 || dashboard.openTopicCount >= 6 || filtering)
        let hasUpperOrLowerSections = !pinnedItems.isEmpty || attentionTotal > 0 || !larkTopics.isEmpty || runningTotal > 0 || offersTopics || offersSchedules

        // A list with nothing in it draws its state in the middle of the page, not as a row under the title.
        let bare = access != .ready || (!filtering && allRows.isEmpty && allRooms.isEmpty && attentionTotal == 0 && allLarkTopics.isEmpty && retryLark == nil && model.createdHelper == nil)

        let prefetchOrder: [String] = {
            guard access == .ready else { return [] }
            var ids = list.sessionPrefetch
            // Outside the memo: which topic a group opens also follows what was read, not only the snapshot.
            for group in larkTopics.prefix(4) {
                let target = model.larkDestination(group, query: needle)
                if !ids.contains(target.id) { ids.append(target.id) }
            }
            return ids
        }()
        let roomPrefetchOrder = list.roomPrefetch
        let prefetchTrigger = "\(model.selectedHost?.id ?? "")|\(model.hasContentWindow)|\(model.projectListConfirmed)|\(model.sessionId == nil)|\(model.snapshot["revision"].integer ?? 0)"
        let hostNow = model.hostNow()
        let detailOwnsConnection = horizontalWidth == .regular && (model.selectedRoomId != nil || !model.agentPath.isEmpty)
        let surface = detailOwnsConnection
            ? PhoneHomeConnectionSurface(navActivity: .none, dockCard: .none, centeredColdConnect: false)
            : PhoneHomeConnectionSurface.resolve(
                connected: model.connected,
                offline: model.offline,
                restoring: model.restoringTransport,
                reconnectingVisible: model.reconnectingNoticeVisible,
                hasHostNotice: model.hostNotice != nil,
                hasSelectedHost: model.selectedHost != nil,
                retryInitiated: model.retryInitiated,
                retryingFromOffline: model.retryingFromOffline,
                connectingQuietVisible: navConnectingShown,
                slowConnectingVisible: slowConnectingShown,
                recoveringInitialList: false,
                hasVisibleRows: !bare
            )
        // Avoid showing offline twice when `AgentsAway` already fills the centered empty view.
        let dockCard: PhoneHomeConnectionSurface.DockCard = {
            if bare && (access == .closed || access == .hidden), case .offline = surface.dockCard { return .none }
            return surface.dockCard
        }()

        let offersFooter = !filtering && (offersTopics || offersSchedules)
        let arrangement = AgentListArrangement(
            feed: feedItems.map(\.id),
            sections: [
                showsSearch, model.createdHelper != nil, !pinnedItems.isEmpty, attentionTotal > 0, runningTotal > 0,
                retryLark != nil, !larkTopics.isEmpty, offersFooter,
            ]
        )
        // A first fill, another computer and a search replace the list rather than rearrange it.
        let listIdentity = [String(bare), model.generation.uuidString, needle]

        let activeExternal = externalSelection
        let listSelection = Binding<String?>(get: { activeExternal == nil ? selection : nil }, set: { value in
            if activeExternal == nil || value != nil { selection = value }
        })
        List(selection: listSelection) {
            switch access {
            case .loading, .locked, .confirming, .closed, .hidden:
                EmptyView()
            case .ready where bare:
                EmptyView()
            case .ready:
                if showsSearch {
                    InboxSearchField(query: $query, prompt: "搜索 Agent 或对话", identifier: "agents.search")
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 6, trailing: 16))
                        .listRowSeparator(.hidden)
                        .listRowBackground(PhoneTheme.canvas)
                }

                createdHelperBanner(allRows: allRows)

                if !pinnedItems.isEmpty {
                    unifiedPinnedSection(items: pinnedItems, taskById: taskById)
                }

                if attentionTotal > 0 {
                    attentionSection(
                        attentionTotal: attentionTotal,
                        replies: replies,
                        topics: attentionTopics,
                        delegated: delegated,
                        handoffs: handoffAttention,
                        proposals: proposals,
                        rooms: roomAttention,
                        avatarById: list.avatarById,
                        now: hostNow,
                        prefetchOrder: prefetchOrder
                    )
                }

                if runningTotal > 0 {
                    runningSection(
                        runningTotal: runningTotal,
                        runningNonPersonal: runningNonPersonal,
                        runningRooms: runningRooms,
                        runningHandoffs: runningHandoffs,
                        avatarById: list.avatarById
                    )
                }

                unifiedChatsSection(
                    allRows: allRows,
                    feedItems: feedItems,
                    taskById: taskById,
                    bare: bare,
                    larkEmpty: larkTopics.isEmpty,
                    hasUpperOrLowerSections: hasUpperOrLowerSections,
                    hostNow: hostNow,
                    prefetchOrder: prefetchOrder
                )

                if let retryLark {
                    LarkInboxFailure(retry: retryLark).agentSectionRow()
                }
                if !larkTopics.isEmpty {
                    LarkConversationList(
                        groups: larkTopics,
                        query: needle,
                        selected: activeExternal,
                        now: hostNow,
                        coordinator: selectionCoordinator,
                        onOpen: { topic in
                            guard model.hasContentWindow, model.agentAccess == .ready,
                                  PhoneSourceReply.visibleSession(model.snapshot, session: topic.id) else { return }
                            model.selectAgent(topic.owner, topic: topic.id)
                        },
                        onVisibleChange: { id, appeared in
                            if appeared {
                                visibleTracker.appeared(id)
                                model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
                            } else {
                                visibleTracker.disappeared(id)
                            }
                        }
                    )
                }

                if offersFooter {
                    spaceFooterSection(
                        dashboard: dashboard,
                        offersTopics: offersTopics,
                        offersSchedules: offersSchedules
                    )
                }
            }
        }
        .environment(\.agentListArrangement, arrangement)
        .transaction(value: listIdentity) { $0.animation = nil }
        .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: arrangement)
        .listStyle(.plain)
        .listSectionSeparator(.hidden)
        .listSectionSpacing(.compact)
        .tint(PhoneTheme.canvas)
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if bare {
                switch access {
                case .loading: LoadingAgents()
                case .locked: LockedAgents()
                case .confirming: ConfirmingAgents()
                case .closed: ClosedAgents()
                case .hidden: if !model.connected { AgentsAway() }
                case .ready: NoAgents(creating: $creating, fill: true)
                }
            }
        }
        .navigationTitle("我的 Agent")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            if model.hosts.count > 1 {
                ToolbarItem(placement: .topBarLeading) {
                    ComputerMenu(activity: surface.navActivity).disabled(model.busy || model.verifying)
                }
            } else {
                HomeLeadingActivityItem(activity: surface.navActivity)
            }
            // Both hold their place until the list is ready. The bell draws in a fixed ink, so it is dimmed by hand.
            ToolbarItem(placement: .topBarTrailing) {
                PhoneNotificationBellButton(presents: access == .ready)
                    .disabled(access != .ready)
                    .opacity(access == .ready ? 1 : 0.45)
            }
            ToolbarItem(placement: .topBarTrailing) {
                if model.offersAgentRooms && !allRows.isEmpty {
                    Menu {
                        Button("新建 Agent", systemImage: "person.crop.circle.badge.plus") { creating = true }
                        Button("新建聊天室", systemImage: "bubble.left.and.bubble.right") { creatingRoom = true }
                    } label: {
                        Label("新建", systemImage: "plus").labelStyle(.iconOnly)
                    }
                    .disabled(access != .ready || !model.canRun)
                } else {
                    Button("新建 Agent", systemImage: "plus") { creating = true }
                        .labelStyle(.iconOnly)
                        .disabled(access != .ready || !model.canRun)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            HomeConnectionDock(card: dockCard)
                .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: dockCard)
        }
        .task(id: connecting) {
            navConnectingShown = false
            slowConnectingShown = false
            guard connecting else { return }
            do {
                try await Task.sleep(for: PhoneHomeConnectionSurface.navIndicatorDelay)
                withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { navConnectingShown = true }
                try await Task.sleep(for: PhoneHomeConnectionSurface.slowConnectingDockDelay - PhoneHomeConnectionSurface.navIndicatorDelay)
                withAnimation(PhoneMotion.moving(.sheet, reduce: reduceMotion)) { slowConnectingShown = true }
            } catch { return }
        }
        .sheet(isPresented: $creating) {
            HelperCreateSheet { id in
                creating = false
                model.createdHelper = nil
                model.selectAgent(id)
            }
            .presentationCornerRadius(28)
        }
        .sheet(isPresented: $creatingRoom) {
            AgentRoomCreateSheet { roomId in
                creatingRoom = false
                model.selectAgentRoom(roomId)
            }
            .presentationCornerRadius(28)
        }
        .sheet(item: $topicsSheet) { mode in
            AgentTopicsSheet(showArchived: mode.archived) { owner, topicId in
                model.selectAgent(owner, topic: topicId)
            }
        }
        .sheet(isPresented: $schedulesSheet) {
            AgentSchedulesSheet { owner, sessionId in
                if PhoneAgentChat.home(model.snapshot["tasks"].array, session: sessionId, owner: owner) == .agents {
                    model.selectAgent(owner, topic: sessionId)
                } else {
                    Task { model.tab = .code; await model.openSession(sessionId, fromInbox: true) }
                }
            }
        }
        #if LATCH_SCREENS
        .onAppear {
            if ScreensStage.scene == "agent-create" { creating = true }
            if ScreensStage.scene == "agent-source-reply" { reply = replies.first?.target }
        }
        #endif
        .sheet(item: $reply) { SourceReplySheet(target: $0) }
        .onChange(of: model.selectedHost?.id ?? "", initial: true) { _, hostId in
            hydrateAgentPinsCollapsed(for: hostId)
        }
        .onChange(of: model.verifiedUntil == nil) { _, closed in
            if closed { query = ""; topicsSheet = nil; schedulesSheet = false }
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            creating = false; query = ""; reply = nil; topicsSheet = nil; schedulesSheet = false
            renamingRoom = nil; deletingRoom = nil; optimisticPins = [:]
        }
        .onChange(of: serverPinDigest) { _, digest in
            guard !optimisticPins.isEmpty, !digest.isEmpty else { return }
            var next = optimisticPins
            var changed = false
            for (key, entry) in optimisticPins where entry.settled {
                let serverPinned = digest[key] ?? false
                let targetPinned = entry.stamp != nil
                if serverPinned == targetPinned {
                    next.removeValue(forKey: key)
                    changed = true
                }
            }
            if changed { optimisticPins = next }
        }
        .alert(
            "重命名聊天室",
            isPresented: Binding(get: { renamingRoom != nil }, set: { if !$0 { renamingRoom = nil } })
        ) {
            TextField("聊天室名称", text: $roomTitleDraft)
            Button("取消", role: .cancel) { renamingRoom = nil }
            Button("保存") {
                guard let room = renamingRoom else { return }
                let next = roomTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                renamingRoom = nil
                guard !next.isEmpty, next != room.title else { return }
                Task {
                    do {
                        _ = try await model.renameAgentRoom(roomId: room.id, baseRevision: room.revision, title: next)
                    } catch {
                        model.notify(error.localizedDescription)
                    }
                }
            }
            .disabled(roomTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .sheet(item: $deletingRoom) { room in
            let defaultClean = model.snapshot["catalog"]["worktreeCleanup"]["autoCleanPristineOnDelete"] != .bool(false)
            AgentRoomDeleteSheet(
                roomId: room.id,
                roomTitle: room.title,
                defaultClean: defaultClean,
                onDeleted: { released in
                    model.dropAttachments(PhoneModel.roomTray(room.id))
                    if released > 0 {
                        model.notify("已删除聊天室 · 释放 \(released) 个工作树")
                    }
                }
            )
        }
        .onChange(of: prefetchTrigger, initial: true) { _, _ in
            guard access == .ready else { return }
            model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
            if !roomPrefetchOrder.isEmpty {
                model.scheduleRoomPrefetch(roomIds: roomPrefetchOrder)
            }
        }
        .refreshable {
            if model.agentAccess == .closed && model.connected { await model.openAgents() }
            else { await model.refreshInbox() }
            if let retryLark { await retryLark() }
        }
    }

    private func projectList(
        dashboard: PhoneAgentsDashboard,
        allRooms: [PhoneRoomSummary],
        needle: String,
        optimisticPins: [String: String?]
    ) -> AgentListMemo.Value {
        var value = AgentListMemo.Value()
        value.avatarById = Dictionary(dashboard.rows.map { ($0.id, $0.entry.avatar) }, uniquingKeysWith: { first, _ in first })
        if needle.isEmpty {
            let chats = model.unifiedAgentChats(optimisticPins: optimisticPins)
            value.pinned = chats.pinned
            value.feed = chats.feed
            value.roomAttention = allRooms.filter { $0.attention != nil }
            value.runningRooms = allRooms.filter { !$0.activeSpeakers.isEmpty && $0.attention == nil }
        } else {
            let rows = dashboard.rows.filter { row in
                row.entry.name.lowercased().contains(needle)
                    || row.entry.duty.lowercased().contains(needle)
                    || (row.entry.place?.lowercased().contains(needle) ?? false)
                    || (row.latestTopicTitle?.lowercased().contains(needle) ?? false)
                    || row.capabilities.contains { $0.lowercased().contains(needle) }
            }
            let rooms = allRooms.filter {
                $0.title.lowercased().contains(needle)
                    || ($0.lastMessage?.preview.lowercased().contains(needle) ?? false)
            }
            value.feed = PhoneAgentsDashboard.unifiedChats(
                rows: rows,
                rooms: rooms,
                connected: model.connected,
                optimisticPins: optimisticPins
            ).feed
        }
        var seen = Set<String>()
        for item in needle.isEmpty ? dashboard.attentionTopics : [] where seen.insert(item.id).inserted { value.sessionPrefetch.append(item.id) }
        for item in value.pinned + value.feed {
            if let sid = item.row?.prefetchSessionId, seen.insert(sid).inserted { value.sessionPrefetch.append(sid) }
        }
        var seenRooms = Set<String>()
        for item in value.pinned + value.feed where item.kind == .room && seenRooms.insert(item.rawId).inserted {
            value.roomPrefetch.append(item.rawId)
        }
        return value
    }

    private func resolveRemoteComputerName(_ destination: PhoneAgentDestination) -> String? {
        guard case let .remote(hostId, _) = destination else { return nil }
        let host = model.hosts.first { $0.device.hostId == hostId }
        return host.map(model.computerName) ?? ("工作电脑 · " + String(hostId.prefix(8)))
    }

    @ViewBuilder private func createdHelperBanner(allRows: [PhoneAgentOverviewRow]) -> some View {
        if let receipt = model.createdHelper {
            if allRows.contains(where: { $0.id == receipt.id }) {
                Button {
                    model.createdHelper = nil
                    model.selectAgent(receipt.id)
                } label: {
                    PhoneNavigationLabel {
                        Label("打开新建的 Agent", systemImage: "sparkles")
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                    }
                }
                .buttonStyle(.plain)
                .agentCardRow(coordinator: selectionCoordinator, identity: "created:\(receipt.id)", showSeparator: false)
            } else {
                HStack {
                    Text("已创建 · 列表暂未更新").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    Spacer()
                    Button { Task { await model.refresh() } } label: {
                        PhoneActionLabel("刷新列表", systemImage: "arrow.clockwise", iconOnly: true)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PhoneTheme.ink)
                }
                .agentSectionRow()
            }
        }
    }

    private func attentionSection(
        attentionTotal: Int,
        replies: [PhoneSourceReply.Attention],
        topics: [PhoneAgentTopicItem],
        delegated: [PhoneDelegatedTask],
        handoffs: [PhoneAgentHandoffItem],
        proposals: [PhoneAgentProposalSummary],
        rooms: [PhoneRoomSummary],
        avatarById: [String: PhoneAgentAvatar],
        now: Date,
        prefetchOrder: [String]
    ) -> some View {
        let items = buildAttentionEntries(
            replies: replies,
            topics: topics,
            delegated: delegated,
            handoffs: handoffs,
            proposals: proposals,
            rooms: rooms
        )
        return Section {
            AgentsSectionHeader(title: "等你处理", count: attentionTotal, symbol: "flag", symbolTint: PhoneTheme.amberIcon)
                .agentSectionHeaderRow()
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                attentionRowView(item, avatarById: avatarById, now: now)
                    .agentCardRow(
                        coordinator: selectionCoordinator,
                        identity: item.id,
                        showSeparator: index < items.count - 1
                    )
                    .onAppear {
                        visibleTracker.appeared(item.prefetchSessionId)
                        model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
                    }
                    .onDisappear { visibleTracker.disappeared(item.prefetchSessionId) }
            }
        }
    }

    private func runningSection(
        runningTotal: Int,
        runningNonPersonal: [PhoneAgentTopicItem],
        runningRooms: [PhoneRoomSummary],
        runningHandoffs: [PhoneAgentHandoffItem],
        avatarById: [String: PhoneAgentAvatar]
    ) -> some View {
        let limit = runningExpanded ? Int.max : 3
        let shownTopics = Array(runningNonPersonal.prefix(limit))
        let afterTopics = max(0, limit - shownTopics.count)
        let shownRooms = Array(runningRooms.prefix(afterTopics))
        let afterRooms = max(0, afterTopics - shownRooms.count)
        let shownHandoffs = Array(runningHandoffs.prefix(afterRooms))
        let totalShown = shownTopics.count + shownRooms.count + shownHandoffs.count
        return Section {
            AgentsSectionHeader(title: "在工作", count: runningTotal, symbol: "arrow.triangle.2.circlepath")
                .agentSectionHeaderRow()
            ForEach(Array(shownTopics.enumerated()), id: \.element.id) { index, topic in
                runningTopicRow(topic: topic, showSeparator: index < totalShown - 1)
            }
            ForEach(Array(shownRooms.enumerated()), id: \.element.id) { offset, room in
                runningRoomRow(
                    room: room,
                    avatarById: avatarById,
                    showSeparator: shownTopics.count + offset < totalShown - 1
                )
            }
            ForEach(Array(shownHandoffs.enumerated()), id: \.element.id) { offset, handoff in
                runningHandoffRow(handoff: handoff, showSeparator: shownTopics.count + shownRooms.count + offset < totalShown - 1)
            }
            if runningTotal > 3 {
                Button(runningExpanded ? "收起" : "查看其余 \(runningTotal - 3) 项") {
                    runningExpanded.toggle()
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(PhoneTheme.ink2)
                .agentSectionRow()
            }
        }
    }

    private func runningRoomRow(
        room: PhoneRoomSummary,
        avatarById: [String: PhoneAgentAvatar],
        showSeparator: Bool
    ) -> some View {
        let speakerAvatar = room.activeSpeakers.first.flatMap { avatarById[$0.agentId] }
            ?? room.memberIds.first.flatMap { avatarById[$0] }
            ?? .unknown
        let activity = room.activeSpeakers.first?.activity
        return Button {
            selectionCoordinator.noteSelectionActivated()
            model.selectAgentRoom(room.id)
        } label: {
            PhoneNavigationLabel(systemImage: nil) {
                HStack(spacing: 12) {
                    AgentFace(avatar: speakerAvatar, size: 32, face: .running)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(PhoneConversation.visible(room.title))
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text("聊天室")
                            Text("·").accessibilityHidden(true)
                            Text(activity.map { PhoneConversation.visible($0) } ?? "\(room.activeSpeakers.count) 位正在回应")
                                .lineLimit(1)
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 6)
                    Text("运行中")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
            }
        }
        .buttonStyle(.plain)
        .agentCardRow(coordinator: selectionCoordinator, identity: "run-room:\(room.id)", showSeparator: showSeparator)
    }

    private func togglePin(_ item: PhoneUnifiedChatItem) {
        guard model.canRun, model.connected else { return }
        let nextPinned = item.pinnedAt == nil
        let key = item.id
        let stamp: String? = nextPinned ? model.hostNow().ISO8601Format() : nil
        let host = model.generation
        pinSeq &+= 1
        let seq = pinSeq
        _ = withAnimation(PhoneMotion.moving(.sheet, reduce: reduceMotion)) {
            optimisticPins[key] = (stamp: stamp, settled: false, seq: seq)
        }
        Task {
            var ok = false
            var failureMessage: String?
            switch item.kind {
            case .agent:
                ok = await model.setAgentPinned(agentId: item.rawId, pinned: nextPinned)
            case .room:
                if let room = item.room {
                    do {
                        try await model.setRoomPinned(roomId: room.id, baseRevision: room.revision, pinned: nextPinned)
                        ok = true
                    } catch {
                        failureMessage = error.localizedDescription
                        ok = false
                    }
                }
            }
            guard model.generation == host, optimisticPins[key]?.seq == seq else { return }
            if ok {
                let serverReflectsTarget: Bool = {
                    switch item.kind {
                    case .agent:
                        return (PhoneAgents.record(model.snapshot, id: item.rawId)["pinnedAt"].string != nil) == nextPinned
                    case .room:
                        return (model.agentRoomSummary(item.rawId)?.pinnedAt != nil) == nextPinned
                    }
                }()
                if serverReflectsTarget {
                    optimisticPins.removeValue(forKey: key)
                } else {
                    optimisticPins[key] = (stamp: stamp, settled: true, seq: seq)
                    // Fallback cleanup if the snapshot never reflects the change while offline.
                    try? await Task.sleep(for: .seconds(6))
                    if model.generation == host, optimisticPins[key]?.seq == seq {
                        optimisticPins.removeValue(forKey: key)
                    }
                }
            } else {
                _ = withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) {
                    optimisticPins.removeValue(forKey: key)
                }
                model.notify(failureMessage ?? (nextPinned ? "暂时无法置顶，请稍后再试。" : "暂时无法取消置顶，请稍后再试。"))
            }
        }
    }

    private func hydrateAgentPinsCollapsed(for hostId: String) {
        #if LATCH_SCREENS
        if model.staged {
            pinsCollapsed = false
            return
        }
        #endif
        guard !hostId.isEmpty else {
            pinsCollapsed = false
            return
        }
        pinsCollapsed = UserDefaults.standard.bool(forKey: PhoneModel.agentPinsCollapsedKey(hostId))
    }

    private func toggleAgentPinsCollapsed() {
        let next = !pinsCollapsed
        pinsCollapsed = next
        let hostId = model.selectedHost?.id ?? ""
        guard !hostId.isEmpty else { return }
        #if LATCH_SCREENS
        if model.staged { return }
        #endif
        UserDefaults.standard.set(next, forKey: PhoneModel.agentPinsCollapsedKey(hostId))
    }

    private func isItemUnread(_ item: PhoneUnifiedChatItem, taskById: [String: NativeJSON]) -> Bool {
        guard item.kind == .agent, let sid = item.row?.personalSessionId, let task = taskById[sid] else { return false }
        return model.unread(task)
    }

    private func unifiedPinnedSection(items: [PhoneUnifiedChatItem], taskById: [String: NativeJSON]) -> some View {
        let colCount = horizontalWidth == .regular ? 5 : 4
        let collapsedLimit = colCount
        let overflow = items.count > collapsedLimit
        let shown = pinsExpanded || !overflow ? items : Array(items.prefix(collapsedLimit))
        let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: colCount)
        let collapsedSummary = pinsCollapsed
            ? PhoneAgentsDashboard.pinnedFoldSummary(items: items, connected: model.connected)
            : nil
        return Section {
            FoldableListHeading(
                title: "置顶",
                count: items.count,
                noun: "置顶",
                collapsed: pinsCollapsed,
                filtering: false,
                identifier: "agents.shelf.pinned",
                symbol: "pin",
                collapsedSummary: collapsedSummary,
                topInset: 2,
                bottomDivider: pinsCollapsed
            ) {
                toggleAgentPinsCollapsed()
            }
            .modifier(SteadyRowContent())
            if !pinsCollapsed {
                VStack(spacing: 8) {
                    LazyVGrid(columns: columns, spacing: 10) {
                        ForEach(shown) { item in
                            let active = selection == item.rawId && externalSelection == nil
                            Button {
                                selectionCoordinator.noteSelectionActivated()
                                if item.kind == .room { model.selectAgentRoom(item.rawId) }
                                else { model.selectAgent(item.rawId) }
                            } label: {
                                UnifiedPinnedTileView(
                                    item: item,
                                    active: active,
                                    connected: model.connected,
                                    unread: isItemUnread(item, taskById: taskById)
                                )
                                .equatable()
                                .modifier(SteadyRowContent())
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                if model.canRun {
                                    Button("取消置顶", systemImage: "pin.slash") {
                                        togglePin(item)
                                    }
                                    if item.kind == .room, let room = item.room {
                                        Button("重命名", systemImage: "pencil") {
                                            roomTitleDraft = room.title
                                            renamingRoom = room
                                        }
                                        Button("删除聊天室", systemImage: "trash", role: .destructive) {
                                            deletingRoom = room
                                        }
                                    } else if item.kind == .agent {
                                        Button("Agent 主页", systemImage: "rectangle.grid.1x2") {
                                            model.selectAgent(item.rawId, mode: .home)
                                        }
                                        Button("运行设置", systemImage: "gearshape") {
                                            model.selectAgent(item.rawId, mode: .chat, profilePart: .runSettings)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if overflow {
                        Button {
                            withAnimation(PhoneMotion.moving(.sheet, reduce: reduceMotion)) {
                                pinsExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: pinsExpanded ? "chevron.up" : "chevron.down")
                                    .font(PhoneIcon.mark)
                                Text(pinsExpanded ? "收起" : "展开全部 \(items.count) 个置顶")
                                    .font(.caption)
                            }
                            .foregroundStyle(PhoneTheme.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 4)
                            .minimumTapArea()
                            .modifier(SteadyRowContent())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 0)
                .padding(.bottom, 10)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 2, trailing: 16))
                .listRowSeparator(.hidden)
                .listRowBackground(PhoneTheme.canvas)
                .transition(.opacity)
            }
        }
    }

    @ViewBuilder private func unifiedChatsSection(
        allRows: [PhoneAgentOverviewRow],
        feedItems: [PhoneUnifiedChatItem],
        taskById: [String: NativeJSON],
        bare: Bool,
        larkEmpty: Bool,
        hasUpperOrLowerSections: Bool,
        hostNow: Date,
        prefetchOrder: [String]
    ) -> some View {
        if allRows.isEmpty && feedItems.isEmpty && !bare && !filtering {
            NoAgents(creating: $creating, fill: false).agentSectionRow()
        } else if filtering && feedItems.isEmpty && larkEmpty {
            PhoneStateView(title: "没有符合的聊天", fill: false).agentSectionRow()
        } else if !feedItems.isEmpty {
            Section {
                let showNewRoom = model.offersAgentRooms && model.canRun && !allRows.isEmpty
                if hasUpperOrLowerSections || showNewRoom {
                    HStack(spacing: 8) {
                        AgentsSectionHeader(title: "聊天", count: feedItems.count)
                        if showNewRoom {
                            Button {
                                creatingRoom = true
                            } label: {
                                Label("新建聊天室", systemImage: "plus.bubble")
                                    .labelStyle(.iconOnly)
                                    .font(PhoneIcon.action)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .frame(width: 44, height: 44, alignment: .trailing)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .agentSectionHeaderRow()
                }
                ForEach(Array(feedItems.enumerated()), id: \.element.id) { index, item in
                    unifiedFeedRowContainer(
                        item: item,
                        index: index,
                        items: feedItems,
                        taskById: taskById,
                        hostNow: hostNow,
                        prefetchOrder: prefetchOrder
                    )
                }
            }
        }
    }

    @ViewBuilder private func unifiedFeedRowContainer(
        item: PhoneUnifiedChatItem,
        index: Int,
        items: [PhoneUnifiedChatItem],
        taskById: [String: NativeJSON],
        hostNow: Date,
        prefetchOrder: [String]
    ) -> some View {
        let isSelected = item.rawId == selection && externalSelection == nil
        let nextSelected = index + 1 < items.count && items[index + 1].rawId == selection && externalSelection == nil
        let hideSeparator = index == items.count - 1 || ((isSelected || nextSelected) && !selectionCoordinator.isClearingCompactSelection)
        let formattedTime = PhoneAgentsDashboard.formatImTime(item.activityDate, now: hostNow)
        let remoteName = item.row.flatMap { resolveRemoteComputerName($0.entry.destination) }
        let unread = isItemUnread(item, taskById: taskById)
        let canPin = model.canRun && model.connected && (item.kind == .room || (item.row.map { !$0.gone && $0.entry.revision > 0 } ?? false))

        Group {
            if item.kind == .room {
                Button {
                    selectionCoordinator.noteSelectionActivated()
                    model.selectAgentRoom(item.rawId)
                } label: {
                    UnifiedIMRowView(
                        item: item,
                        formattedTime: formattedTime,
                        remoteComputerName: nil,
                        connected: model.connected,
                        unread: false
                    )
                    .equatable()
                }
                .buttonStyle(.plain)
            } else {
                UnifiedIMRowView(
                    item: item,
                    formattedTime: formattedTime,
                    remoteComputerName: remoteName,
                    connected: model.connected,
                    unread: unread
                )
                .equatable()
            }
        }
        .modifier(SteadyRowContent())
        .tag(item.rawId)
        .tint(PhoneTheme.ink)
        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
        .listRowBackground(
            PhoneListRowBackground(
                rowIdentity: item.rawId,
                isSelected: isSelected,
                coordinator: selectionCoordinator,
                insets: UIEdgeInsets(top: 2, left: 8, bottom: 2, right: 8),
                cornerRadius: PhoneSurface.Radius.card
            )
        )
        .listRowSeparator(.hidden, edges: .top)
        .listRowSeparator(hideSeparator ? .hidden : .visible, edges: .bottom)
        .listRowSeparatorTint(PhoneTheme.line)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if canPin {
                Button {
                    togglePin(item)
                } label: {
                    Label(item.pinnedAt != nil ? "取消置顶" : "置顶", systemImage: item.pinnedAt != nil ? "pin.slash" : "pin")
                }
                .tint(PhoneTheme.accent)
            }
        }
        .contextMenu {
            if canPin {
                Button(item.pinnedAt != nil ? "取消置顶" : "置顶", systemImage: item.pinnedAt != nil ? "pin.slash" : "pin") {
                    togglePin(item)
                }
            }
            if let room = item.room, model.canRun {
                Button("重命名", systemImage: "pencil") {
                    roomTitleDraft = room.title
                    renamingRoom = room
                }
                Button("删除聊天室", systemImage: "trash", role: .destructive) {
                    deletingRoom = room
                }
            } else if let row = item.row, !row.gone {
                Button("打开对话", systemImage: "bubble.left") {
                    model.selectAgent(row.id, mode: .chat)
                }
                Button("Agent 主页", systemImage: "rectangle.grid.1x2") {
                    model.selectAgent(row.id, mode: .home)
                }
                if let waitingId = row.waitingSessionId {
                    Button("处理待办话题", systemImage: "flag") {
                        model.selectAgent(row.id, topic: waitingId, mode: .chat)
                    }
                }
                Divider()
                Button("记忆", systemImage: "bookmark") {
                    model.selectAgent(row.id, mode: .chat, profilePart: .memory)
                }
                Button("运行设置", systemImage: "gearshape") {
                    model.selectAgent(row.id, mode: .chat, profilePart: .runSettings)
                }
            }
        }
        .onAppear {
            if let sid = item.row?.prefetchSessionId {
                visibleTracker.appeared(sid)
                model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
            }
        }
        .onDisappear {
            if let sid = item.row?.prefetchSessionId {
                visibleTracker.disappeared(sid)
            }
        }
    }

    private func runningTopicRow(topic: PhoneAgentTopicItem, showSeparator: Bool) -> some View {
        Button {
            model.selectAgent(topic.owner, topic: topic.id)
        } label: {
            PhoneNavigationLabel(systemImage: nil) {
                HStack(spacing: 12) {
                    AgentFace(avatar: topic.ownerAvatar, size: 32, face: .running)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(PhoneConversation.visible(topic.title))
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text(PhoneConversation.visible(topic.ownerName)).lineLimit(1)
                            Text("·").accessibilityHidden(true)
                            Text(topic.kind.words)
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 6)
                    Text(topic.statusWords ?? "运行中")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
            }
        }
        .buttonStyle(.plain)
        .agentCardRow(coordinator: selectionCoordinator, identity: "run-topic:\(topic.id)", showSeparator: showSeparator)
    }

    private func runningHandoffRow(handoff: PhoneAgentHandoffItem, showSeparator: Bool) -> some View {
        Button {
            if let tid = handoff.targetSessionId,
               PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: tid) {
                Task { model.tab = .code; await model.openSession(tid, fromInbox: true) }
            } else {
                model.selectAgent(handoff.owner, topic: handoff.sourceSessionId)
            }
        } label: {
            PhoneNavigationLabel(systemImage: nil) {
                HStack(spacing: 12) {
                    AgentFace(avatar: handoff.ownerAvatar, size: 32, face: .running)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(PhoneConversation.visible(handoff.title))
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text(PhoneConversation.visible(handoff.ownerName)).lineLimit(1)
                            if let branch = handoff.branch, !branch.isEmpty {
                                Text("·").accessibilityHidden(true)
                                Text(PhoneConversation.visible(branch))
                                    .font(.caption.monospaced())
                                    .lineLimit(1)
                            }
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 6)
                    Text("代码会话")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                }
            }
        }
        .buttonStyle(.plain)
        .agentCardRow(coordinator: selectionCoordinator, identity: "run-handoff:\(handoff.id)", showSeparator: showSeparator)
    }

    private func spaceFooterSection(
        dashboard: PhoneAgentsDashboard,
        offersTopics: Bool,
        offersSchedules: Bool
    ) -> some View {
        Section {
            if offersTopics {
                Button {
                    topicsSheet = AgentTopicsSheetMode(archived: dashboard.openTopicCount == 0 && dashboard.archivedTopicCount > 0)
                } label: {
                    PhoneNavigationLabel {
                        HStack(spacing: 10) {
                            Image(systemName: "clock.arrow.circlepath")
                                .font(PhoneIcon.leading)
                                .foregroundStyle(PhoneTheme.muted)
                                .frame(width: 20)
                                .accessibilityHidden(true)
                            Text("全部聊天")
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                            if dashboard.openTopicCount > 0 {
                                Text(dashboard.openTopicCount, format: .number)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                            if dashboard.archivedTopicCount > 0 {
                                Text("· 已归档 \(dashboard.archivedTopicCount)")
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                        }
                    }
                }
                .buttonStyle(.plain)
                .agentCardRow(
                    coordinator: selectionCoordinator,
                    identity: "space:all-topics",
                    showSeparator: offersSchedules
                )
            }
            if offersSchedules {
                Button {
                    schedulesSheet = true
                } label: {
                    PhoneNavigationLabel {
                        HStack(spacing: 10) {
                            Image(systemName: "alarm")
                                .font(PhoneIcon.leading)
                                .foregroundStyle(PhoneTheme.muted)
                                .frame(width: 20)
                                .accessibilityHidden(true)
                            Text("定时任务")
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                            Text(dashboard.totalScheduleCount, format: .number)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(PhoneTheme.faint)
                            if dashboard.enabledScheduleCount > 0 {
                                Text("· \(dashboard.enabledScheduleCount) 个已开启")
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                        }
                    }
                }
                .buttonStyle(.plain)
                .agentCardRow(
                    coordinator: selectionCoordinator,
                    identity: "space:all-schedules",
                    showSeparator: false
                )
            }
        }
    }

    private enum AttentionEntry: Identifiable {
        case reply(PhoneSourceReply.Attention, agentName: String, avatar: PhoneAgentAvatar)
        case topic(PhoneAgentTopicItem)
        case delegated(PhoneDelegatedTask)
        case handoff(PhoneAgentHandoffItem)
        case proposal(PhoneAgentProposalSummary)
        case room(PhoneRoomSummary)

        var id: String {
            switch self {
            case let .reply(item, _, _): "reply:\(item.id)"
            case let .topic(item): "topic:\(item.id)"
            case let .delegated(item): "delegated:\(item.id)"
            case let .handoff(item): "handoff:\(item.id)"
            case let .proposal(item): "proposal:\(item.owner)"
            case let .room(item): "room-attn:\(item.id)"
            }
        }

        var prefetchSessionId: String? {
            switch self {
            case let .reply(item, _, _): item.target.session
            case let .topic(item): item.id
            case let .delegated(item): item.id
            case let .handoff(item): item.targetSessionId ?? item.sourceSessionId
            case .proposal, .room: nil
            }
        }
    }

    private func buildAttentionEntries(
        replies: [PhoneSourceReply.Attention],
        topics: [PhoneAgentTopicItem],
        delegated: [PhoneDelegatedTask],
        handoffs: [PhoneAgentHandoffItem],
        proposals: [PhoneAgentProposalSummary],
        rooms: [PhoneRoomSummary]
    ) -> [AttentionEntry] {
        var list: [AttentionEntry] = []
        for item in replies {
            let record = PhoneAgents.record(model.snapshot, id: item.owner)
            let name = record["name"].string ?? "Agent"
            let avatar = PhoneAgentAvatar.parse(record["avatar"])
            list.append(.reply(item, agentName: name, avatar: avatar))
        }
        for topic in topics { list.append(.topic(topic)) }
        for task in delegated { list.append(.delegated(task)) }
        for handoff in handoffs { list.append(.handoff(handoff)) }
        for proposal in proposals { list.append(.proposal(proposal)) }
        for room in rooms { list.append(.room(room)) }
        return list
    }

    @ViewBuilder private func attentionRowView(_ entry: AttentionEntry, avatarById: [String: PhoneAgentAvatar], now: Date) -> some View {
        switch entry {
        case let .reply(item, agentName, avatar):
            Button { reply = item.target } label: {
                PhoneNavigationLabel(systemImage: nil) {
                    HStack(spacing: 12) {
                        AgentFace(avatar: avatar, size: 34, face: .waiting)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("审阅回复 · " + PhoneConversation.visible(agentName))
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            let sessionTitle = model.snapshot["tasks"].array
                                .first { $0["id"].string == item.target.session }?["title"].string
                            if let sessionTitle, !sessionTitle.isEmpty {
                                Text(PhoneConversation.visible(sessionTitle))
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 6)
                        ToneWord(word: "待审批", tone: .warn)
                    }
                }
            }
            .buttonStyle(.plain)

        case let .topic(topic):
            Button {
                model.selectAgent(topic.owner, topic: topic.id)
            } label: {
                PhoneNavigationLabel(systemImage: nil) {
                    HStack(spacing: 12) {
                        AgentFace(avatar: topic.ownerAvatar, size: 34, face: topic.face)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(PhoneConversation.visible(topic.title))
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            HStack(spacing: 5) {
                                Text(PhoneConversation.visible(topic.ownerName)).lineLimit(1)
                                if let at = topic.updatedAt {
                                    Text("·").accessibilityHidden(true)
                                    Text(PhoneTime.relative(at, now: now)).monospacedDigit()
                                }
                            }
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                        }
                        Spacer(minLength: 6)
                        if let words = topic.statusWords {
                            ToneWord(word: words, tone: topic.tone)
                        }
                    }
                }
            }
            .buttonStyle(.plain)

        case let .delegated(task):
            DelegatedTaskRow(task: task, listed: true)

        case let .handoff(handoff):
            Button {
                if handoff.bucket == .delivery || handoff.canHandNow {
                    model.selectAgent(handoff.owner, mode: .home)
                } else {
                    model.selectAgent(handoff.owner, topic: handoff.sourceSessionId)
                }
            } label: {
                PhoneNavigationLabel(systemImage: nil) {
                    HStack(spacing: 12) {
                        AgentFace(avatar: handoff.ownerAvatar, size: 34, face: .waiting)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(PhoneConversation.visible(handoff.title))
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            Text(PhoneConversation.visible(handoff.ownerName))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 6)
                        ToneWord(word: handoff.statusWords, tone: handoff.tone)
                    }
                }
            }
            .buttonStyle(.plain)

        case let .proposal(proposal):
            Button {
                model.selectAgent(proposal.owner, mode: .home)
            } label: {
                PhoneNavigationLabel(systemImage: nil) {
                    HStack(spacing: 12) {
                        AgentFace(avatar: proposal.ownerAvatar, size: 34, face: .waiting)
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(proposal.count) 条待确认提议")
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                            Text(PhoneConversation.visible(proposal.ownerName))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 6)
                        ToneWord(word: "去主页", tone: .warn)
                    }
                }
            }
            .buttonStyle(.plain)

        case let .room(room):
            let attn = room.attention
            let face: PhoneAgentFace = attn?.kind == .failed ? .failed : .waiting
            let avatar = room.memberIds.first.flatMap { avatarById[$0] } ?? .unknown
            let relative = PhoneTime.parse(.string(room.updatedAt)).map { PhoneTime.relative($0, now: now) }
            Button {
                selectionCoordinator.noteSelectionActivated()
                model.selectAgentRoom(room.id)
            } label: {
                PhoneNavigationLabel(systemImage: nil) {
                    HStack(spacing: 12) {
                        AgentFace(avatar: avatar, size: 34, face: face)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(PhoneConversation.visible(room.title))
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            HStack(spacing: 5) {
                                Text("聊天室")
                                if let relative {
                                    Text("·").accessibilityHidden(true)
                                    Text(relative).monospacedDigit()
                                }
                            }
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                        }
                        Spacer(minLength: 6)
                        if let attn {
                            ToneWord(word: attn.label, tone: attn.kind == .failed ? .failed : .warn)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
        }
    }
}

/** Compact 2x2 group-chat avatar collage (like Feishu/WeChat group tiles) using bare still `AgentFace` cells. */
struct RoomAvatarCollageView: View, @MainActor Equatable {
    let avatars: [PhoneAgentAvatar]
    var size: CGFloat = 44

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.avatars == rhs.avatars && lhs.size == rhs.size
    }

    var body: some View {
        let shown = Array(avatars.prefix(4))
        let count = shown.count
        let corner = size * 0.30
        let inset: CGFloat = size <= 32 ? 4 : 6
        let cellSize: CGFloat = count <= 1 ? floor(size * 0.66) : floor((size - inset) / 2)
        ZStack {
            RoundedRectangle(cornerRadius: corner, style: .continuous)
                .fill(PhoneTheme.sunken)
                .overlay(
                    RoundedRectangle(cornerRadius: corner, style: .continuous)
                        .stroke(PhoneTheme.line, lineWidth: PhoneSurface.border)
                )
            if count == 0 {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.system(size: size * 0.36, weight: .medium))
                    .foregroundStyle(PhoneTheme.muted)
            } else if count == 1 {
                AgentFace(avatar: shown[0], size: cellSize, bare: true, still: true)
            } else if count == 2 {
                HStack(spacing: 1) {
                    AgentFace(avatar: shown[0], size: cellSize, bare: true, still: true)
                    AgentFace(avatar: shown[1], size: cellSize, bare: true, still: true)
                }
            } else if count == 3 {
                VStack(spacing: 1) {
                    AgentFace(avatar: shown[0], size: cellSize, bare: true, still: true)
                    HStack(spacing: 1) {
                        AgentFace(avatar: shown[1], size: cellSize, bare: true, still: true)
                        AgentFace(avatar: shown[2], size: cellSize, bare: true, still: true)
                    }
                }
            } else {
                VStack(spacing: 1) {
                    HStack(spacing: 1) {
                        AgentFace(avatar: shown[0], size: cellSize, bare: true, still: true)
                        AgentFace(avatar: shown[1], size: cellSize, bare: true, still: true)
                    }
                    HStack(spacing: 1) {
                        AgentFace(avatar: shown[2], size: cellSize, bare: true, still: true)
                        AgentFace(avatar: shown[3], size: cellSize, bare: true, still: true)
                    }
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/** One tile in the Unified Pinned Grid (1:1 Agent or 2x2 Room collage + status/unread dot + 1-line label). */
private struct UnifiedPinnedTileView: View, @MainActor Equatable {
    let item: PhoneUnifiedChatItem
    let active: Bool
    let connected: Bool
    let unread: Bool

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.item == rhs.item && lhs.active == rhs.active && lhs.connected == rhs.connected && lhs.unread == rhs.unread
    }

    private var dotColor: Color? {
        guard connected else { return nil }
        switch item.face {
        case .waiting: return PhoneTheme.amber
        case .failed: return PhoneTheme.red
        case .running: return PhoneTheme.accent
        case .idle, .resting: return unread ? PhoneTheme.accent : nil
        }
    }

    var body: some View {
        VStack(spacing: 5) {
            ZStack(alignment: .topTrailing) {
                if item.kind == .room {
                    RoomAvatarCollageView(avatars: item.memberAvatars, size: 42)
                } else {
                    // The tile draws its own top-trailing status dot, so keep the avatar face calm and still to avoid double badges and per-tile timers.
                    AgentFace(avatar: item.memberAvatars.first ?? .unknown, size: 42, face: .idle, still: true)
                }
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 9, height: 9)
                        .overlay(Circle().stroke(PhoneTheme.canvas, lineWidth: 1.8))
                        .offset(x: 2, y: -2)
                }
            }
            .padding(2)
            .overlay(
                RoundedRectangle(cornerRadius: 14.5, style: .continuous)
                    .stroke(active ? PhoneTheme.ink : Color.clear, lineWidth: 1.5)
            )
            Text(PhoneConversation.visible(item.title))
                .font(.caption2.weight(active ? .semibold : .regular))
                .foregroundStyle(active ? PhoneTheme.ink : PhoneTheme.ink2)
                .lineLimit(1)
                .truncationMode(.tail)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        .padding(.horizontal, 2)
        .background(
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
                .fill(active ? PhoneTheme.selectedRow : Color.clear)
        )
        .contentShape(Rectangle())
    }
}

/** Unified real-IM feed row (1:1 Personal Agent or Agent Chat Room) with `.equatable()` for 120Hz scrolling. */
private struct UnifiedIMRowView: View, @MainActor Equatable {
    let item: PhoneUnifiedChatItem
    let formattedTime: String?
    let remoteComputerName: String?
    let connected: Bool
    let unread: Bool

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.item == rhs.item
            && lhs.formattedTime == rhs.formattedTime
            && lhs.remoteComputerName == rhs.remoteComputerName
            && lhs.connected == rhs.connected
            && lhs.unread == rhs.unread
    }

    private var previewColor: Color {
        switch item.previewTone {
        case .warn: return PhoneTheme.amber
        case .failed: return PhoneTheme.red
        case .running: return PhoneTheme.ink2
        case .done, .neutral: return PhoneTheme.muted
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            if item.kind == .room {
                RoomAvatarCollageView(avatars: item.memberAvatars, size: 44)
            } else {
                AgentFace(avatar: item.memberAvatars.first ?? .unknown, size: 44, face: item.face, still: item.face != .running)
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(PhoneConversation.visible(item.title))
                        .font(.body.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(1)
                    if item.kind == .room {
                        Text("群")
                            .phoneMark()
                    }
                    if item.kind == .room, let room = item.room, !room.remoteHosts.isEmpty {
                        Image(systemName: "desktopcomputer")
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.muted)
                            .accessibilityLabel("包含远程电脑")
                    } else if let remoteComputerName {
                        Image(systemName: "desktopcomputer")
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.muted)
                            .accessibilityLabel(remoteComputerName)
                    }
                    Spacer(minLength: 4)
                    if let formattedTime {
                        Text(formattedTime)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(PhoneTheme.faint)
                            .fixedSize()
                    }
                }
                HStack(spacing: 6) {
                    if let prefix = item.previewPrefix, !prefix.isEmpty {
                        (Text(PhoneConversation.visible(prefix) + ": ").foregroundStyle(PhoneTheme.ink2)
                            + Text(PhoneConversation.visible(item.previewText)).foregroundStyle(previewColor))
                            .font(.subheadline)
                            .lineLimit(1)
                    } else {
                        Text(PhoneConversation.visible(item.previewText))
                            .font(.subheadline)
                            .foregroundStyle(previewColor)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if unread {
                        Circle()
                            .fill(PhoneTheme.accent)
                            .frame(width: 7, height: 7)
                            .accessibilityLabel("有未读消息")
                    }
                    if let row = item.row, row.activeDelegatedCount > 0 {
                        Text("代码 \(row.activeDelegatedCount)")
                            .phoneMark(connected && row.delegatedNeedsAttention ? PhoneTheme.amber : nil)
                            .fixedSize()
                    }
                }
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        }
        .contentShape(Rectangle())
    }
}

/** Previews are fetched only while the private Agent list is open, aligned on the 20pt roster grid with tactile press feedback. */
private struct LarkConversationList: View {
    @EnvironmentObject private var model: PhoneModel
    let groups: [PhoneSourceReply.ConversationGroup]
    let query: String
    let selected: String?
    let now: Date
    let coordinator: PhoneCompactListSelectionCoordinator
    let onOpen: (PhoneSourceReply.Conversation) -> Void
    let onVisibleChange: (String, Bool) -> Void
    @State private var expanded = false

    var body: some View {
        if !groups.isEmpty {
            Section {
                AgentsSectionHeader(title: "飞书对话", count: groups.count, symbol: "message")
                    .agentSectionHeaderRow()
                let shown = expanded ? groups : Array(groups.prefix(5))
                let hasExpandButton = groups.count > 5
                ForEach(Array(shown.enumerated()), id: \.element.id) { index, group in
                    let target = model.larkDestination(group, query: query)
                    let topic = query.isEmpty ? group.latest : target
                    Button {
                        onOpen(target)
                    } label: {
                        LarkConversationRowView(
                            group: group,
                            unread: model.unreadLarkTopic(target),
                            topic: topic,
                            relativeReceivedTime: PhoneTime.relative(topic.received, now: now)
                        )
                        .equatable()
                    }
                    .buttonStyle(.plain)
                    .agentCardRow(
                        coordinator: coordinator,
                        identity: "lark:\(group.id)",
                        selected: selected == group.id,
                        showSeparator: index < shown.count - 1 || hasExpandButton
                    )
                    .onAppear { onVisibleChange(target.id, true) }
                    .onDisappear { onVisibleChange(target.id, false) }
                    .onChange(of: target.id) { old, new in
                        onVisibleChange(old, false)
                        onVisibleChange(new, true)
                    }
                }
                if hasExpandButton {
                    Button(expanded ? "收起" : "查看其余 \(groups.count - 5) 个对话") {
                        expanded.toggle()
                    }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
                    .agentSectionRow()
                }
            }
        }
    }
}

private struct LarkConversationRowView: View, @MainActor Equatable {
    let group: PhoneSourceReply.ConversationGroup
    let unread: Bool
    let topic: PhoneSourceReply.Conversation
    let relativeReceivedTime: String

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.topic == rhs.topic && lhs.unread == rhs.unread && lhs.relativeReceivedTime == rhs.relativeReceivedTime
            && lhs.group.topics.count == rhs.group.topics.count && lhs.group.draftCount == rhs.group.draftCount
            && lhs.group.unknownCount == rhs.group.unknownCount
    }

    var body: some View {
        PhoneNavigationLabel(systemImage: nil) {
            HStack(alignment: .top, spacing: 12) {
                AgentFace(avatar: topic.ownerAvatar, size: 38, still: true)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        if unread {
                            Circle().fill(PhoneTheme.ink).frame(width: 6, height: 6).accessibilityLabel("有未读消息")
                        }
                        Text(verbatim: PhoneConversation.visible(topic.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Text(relativeReceivedTime)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(PhoneTheme.faint)
                            .fixedSize()
                    }
                    Text(verbatim: PhoneConversation.visible(topic.preview))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        if let kind = topic.kindWords, kind != topic.title {
                            Text(kind)
                            Text("·").accessibilityHidden(true)
                        }
                        Text(verbatim: PhoneConversation.visible(topic.ownerName))
                            .lineLimit(1)
                        LarkGroupStatus(group: group)
                    }
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.faint)
                }
                .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            }
        }
    }
}

struct LoadingAgents: View {
    @EnvironmentObject private var model: PhoneModel
    var body: some View {
        PhoneWaitingState(
            title: "正在读取 Agent",
            slowHint: "读取耗时较长",
            slowAction: model.connected ? ("重试", { Task { await model.openAgents() } }) : nil
        )
    }
}

/** None is built in: people make their own, here when this device may run sessions, otherwise on the Mac. */
private struct NoAgents: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var creating: Bool
    let fill: Bool
    var body: some View {
        PhoneStateView(title: "还没有 Agent", detail: model.canRun ? nil : "在 Mac 上新建", symbol: "person.crop.circle.badge.plus",
            action: model.canRun ? ("新建 Agent", { creating = true }) : nil, prominent: true, fill: fill)
    }
}

/** The Host has not told this phone about Agents and is out of reach. */
struct AgentsAway: View {
    @EnvironmentObject private var model: PhoneModel
    var body: some View {
        PhoneStateView(title: "\(model.currentComputerName) 不在线", detail: "连上后可以查看", symbol: "wifi.slash",
            action: model.offline ? ("重试", { model.retryConnection() }) : nil)
    }
}

/** Outside a content window the list is not sent; one tap opens it. A failed read says so and offers the same tap. */
struct ClosedAgents: View {
    @EnvironmentObject private var model: PhoneModel
    @AppStorage(PhoneFaceID.key) private var faceID = false
    var body: some View {
        if !model.connected {
            AgentsAway()
        } else if model.agentsReadFailed == model.generation {
            PhoneStateView(title: "没能读取 Agent", symbol: "exclamationmark.triangle", action: ("重试", { Task { await model.openAgents() } }), tone: .failure)
        } else {
            PhoneStateView(title: "Agent 已锁定", symbol: faceID ? "faceid" : "lock",
                action: (model.hasContentWindow ? "重新读取" : PhoneUnlock.reopenWords(faceID: faceID), { Task { await model.openAgents() } }), prominent: true)
        }
    }
}

extension View {
    func plainAgentRow() -> some View {
        tint(PhoneTheme.ink)
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
    }

    /** A 44-point tap area centred on a smaller control, which keeps its drawn size and its place in the layout. */
    func minimumTapArea() -> some View {
        contentShape(Rectangle())
            .overlay { Color.clear.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
    }

    func agentSectionHeaderRow() -> some View {
        modifier(SteadyRowContent())
            .listRowInsets(EdgeInsets(top: 14, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(PhoneTheme.canvas)
    }

    func agentSectionRow() -> some View {
        modifier(SteadyRowContent())
            .tint(PhoneTheme.ink)
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(PhoneTheme.canvas)
    }

    func agentCardRow(
        coordinator: PhoneCompactListSelectionCoordinator,
        identity: AnyHashable,
        selected: Bool = false,
        showSeparator: Bool
    ) -> some View {
        modifier(SteadyRowContent())
            .tint(PhoneTheme.ink)
            .listRowInsets(EdgeInsets(top: 9, leading: 16, bottom: 9, trailing: 16))
            .listRowBackground(
                PhoneListRowBackground(
                    rowIdentity: identity,
                    isSelected: selected,
                    coordinator: coordinator,
                    insets: UIEdgeInsets(top: 2.5, left: 8, bottom: 2.5, right: 8),
                    cornerRadius: PhoneSurface.Radius.card
                )
            )
            .listRowSeparator(.hidden, edges: .top)
            .listRowSeparator(showSeparator ? .visible : .hidden, edges: .bottom)
            .listRowSeparatorTint(PhoneTheme.line)
    }
}

/** Every read state but the ready one, in the words the rest of the App uses. */
struct AgentReadState: View {
    @EnvironmentObject private var model: PhoneModel
    @AppStorage(PhoneFaceID.key) private var faceID = false
    let read: PhoneAgentRead
    let retry: () -> Void
    var body: some View {
        Group {
            switch read {
            case .loading, .ready: PhoneStateView.loading(fill: false)
            case .locked: LockedAgents()
            case .confirming: ConfirmingAgents()
            case .offline: Text("\(model.currentComputerName) 不在线，连上后可以查看").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
            case .closed:
                Button(PhoneUnlock.reopenWords(faceID: faceID)) { Task { await model.openAgents(); retry() } }
                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(!model.connected || model.verifying)
            case .missing: Text("找不到这个 Agent").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
            case .failed:
                VStack(spacing: 10) {
                    Label("读取失败", systemImage: "exclamationmark.circle").font(PhoneTheme.body).foregroundStyle(PhoneTheme.red)
                    Button("重试", action: retry).buttonStyle(PhoneActionStyle(.secondary))
                }
            }
        }.frame(maxWidth: .infinity).padding(.top, 32)
    }
}

struct MemoryDraft: Identifiable, Hashable {
    let id = UUID()
    let memory: NativeJSON?
    var text: String
    static func == (a: MemoryDraft, b: MemoryDraft) -> Bool { a.id == b.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/** A write's state: refused, changed meanwhile, or unknown with a retry of the same request. */
struct WriteNotice: View {
    @EnvironmentObject private var model: PhoneModel
    let state: PhoneAgentWrite
    var retry: (() -> Void)? = nil
    var reload: (() -> Void)? = nil
    /** The unconfirmed write itself, for 核对并放下: what the Host now says is shown and the write is let go. */
    var held: NativePendingWrite? = nil
    var settled: (() -> Void)? = nil
    @State private var checked: String?
    @State private var abandoning = false
    var body: some View {
        switch state {
        case .done: EmptyView()
        case .unknown:
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label("结果未知", systemImage: "questionmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    Spacer()
                    if let held {
                        if PhoneHelperCreate.isCreation(held) {
                            Button("放弃这次创建") { abandoning = true }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                                .confirmationDialog("放下这次创建？", isPresented: $abandoning, titleVisibility: .visible) {
                                    Button("放下这次创建", role: .destructive) { settle(held, failure: "没能放下，稍后再试") }
                                } message: { Text("只在这台设备放下待确认的请求。电脑上如果已经创建，它仍会保留；再次创建会新增一个 Agent。") }
                        } else {
                            Button("核对并放下") { settle(held, failure: "没能核对，稍后再试") }
                                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                        }
                    }
                    if let retry { Button("重试同一请求", action: retry).buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.connected) }
                }
                if let checked { Text(checked).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            }
        case .changed:
            HStack {
                Label("已在别处修改", systemImage: "exclamationmark.triangle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                Spacer()
                if let reload { Button("载入最新", action: reload).buttonStyle(PhoneActionStyle(.quiet)) }
            }
        case .refused(let message):
            Label("没有保存：" + message, systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
        }
    }
    private func settle(_ write: NativePendingWrite, failure: String) {
        let current = model.generation, content = model.privateSnapshot.epoch
        Task {
            let result = await model.checkAgentWrite(write)
            guard current == model.generation, model.privateSnapshot.accepts(content) else { return }
            checked = result ?? failure
            if result != nil { settled?() }
        }
    }
}

struct MemoryEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let owner: String
    @State var draft: MemoryDraft
    let saved: () -> Void
    /** Made once, on the first 保存, so a retry is the same request. */
    @State private var write: NativePendingWrite?
    @State private var state: PhoneAgentWrite?
    @State private var saving = false
    private var text: String { draft.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var unchanged: Bool { draft.memory.map { text == $0["content"].string } ?? false }
    var body: some View {
        // Pushed inside the profile sheet's own navigation, never a second sheet over it.
        VStack(alignment: .leading, spacing: 12) {
                LocalTextEditor(text: $draft.text, placeholder: draft.memory == nil ? "新记忆" : "修改记忆", maximumLines: 10)
                    .padding(14).frame(minHeight: 140, alignment: .topLeading)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                    .disabled(write != nil)
                if draft.text.count > PhoneMemoryWrite.maximum { Text("最多 \(PhoneMemoryWrite.maximum) 字").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                if let state { WriteNotice(state: state, retry: { save() }, reload: { saved(); dismiss() }, held: write.flatMap { held in model.pending.first { $0.requestId == held.requestId } }) }
                // In the content rather than the bar: a pushed page's bar items do not follow its state inside a sheet.
                HStack(spacing: 10) {
                    Spacer()
                    Button("取消") { dismiss() }.buttonStyle(PhoneActionStyle(.quiet)).disabled(saving)
                    Button("保存") { save() }.buttonStyle(PhoneActionStyle(.primary))
                        .disabled(saving || text.isEmpty || unchanged || draft.text.count > PhoneMemoryWrite.maximum || !model.connected)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle(draft.memory == nil ? "新记忆" : "修改记忆").navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(true)
            .background(PhoneTheme.canvas)
        .interactiveDismissDisabled(saving || state == .unknown)
        // An unconfirmed write stays with the model and is offered again on the page; the text goes with the window.
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { dismiss() } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            draft = MemoryDraft(memory: nil, text: ""); write = nil; state = nil; dismiss()
        }
    }
    private func save() {
        if write == nil {
            write = draft.memory.map { try? PhoneMemoryWrite.change(owner: owner, memory: $0, text: draft.text) } ?? (try? PhoneMemoryWrite.create(owner: owner, text: draft.text))
        }
        guard let write else { return }
        let content = model.privateSnapshot.epoch
        saving = true
        Task {
            let outcome = await model.writeAgent(write)
            guard model.privateSnapshot.accepts(content) else { return }
            saving = false
            if outcome == .done { saved(); dismiss() }
            else {
                state = outcome
                // A refusal or a change elsewhere ends this request; the text stays to try again as a new one.
                if outcome != .unknown { self.write = nil }
            }
        }
    }
}

/** Where a person would look for something not built: says so, and where it is. */
struct NotYet: View {
    let text: String
    var body: some View {
        HStack(spacing: 6) {
            Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            Text("尚未实现").scaledFont(11, weight: .medium, relativeTo: .caption2).foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 6).padding(.vertical, 2).overlay(Capsule().stroke(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
            HintButton(label: "在哪里修改", text: "在网页或桌面端修改。")
        }.padding(.top, 8)
    }
}

struct ScheduleRow: View {
    @EnvironmentObject private var model: PhoneModel
    let item: NativeJSON
    /** Beside a switch only a run or a pause is worth words: the switch already says on and off. */
    var besideSwitch = false
    var body: some View {
        let now = model.hostNow()
        let paused = item["state"].string == "paused"
        let running = item["state"].string == "running"
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(item["name"].string ?? "定时任务").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Spacer()
                if !besideSwitch || paused || running {
                    Text(PhoneAgents.automationState(item)).font(PhoneTheme.caption)
                        .foregroundStyle(paused ? PhoneTheme.amber : PhoneTheme.muted)
                }
            }
            Text(([PhoneAgents.scheduleWords(item["schedule"])] + [item["lastRun"] == .null ? "还没有运行" : PhoneAgents.runWords(item["lastRun"]["state"].string)
                + (PhoneTime.parse(item["lastRun"]["at"]).map { " " + PhoneTime.relative($0, now: now) } ?? "")]).joined(separator: " · "))
                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
            if let message = item["pause"]["message"].string { Text(message).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).lineLimit(2) }
        }.padding(.vertical, 6).contentShape(Rectangle())
    }
}

struct AutomationRuns: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let id: String
    let name: String
    /** A run's session is a topic of the Agent: it opens in the conversation. */
    let openTopic: (String) -> Void
    @State private var read = PhoneAgentRead.loading
    @State private var reading = UUID()
    var body: some View {
        List {
            switch read {
            case .ready(let value):
                Section("运行记录") {
                    if value["runs"].array.isEmpty { Text("还没有运行").foregroundStyle(PhoneTheme.muted) }
                    ForEach(Array(value["runs"].array.prefix(50).enumerated()), id: \.offset) { _, run in
                        let session = run["sessionId"].string.flatMap { id in model.snapshot["tasks"].array.contains { $0["id"].string == id } ? id : nil }
                        Button {
                            if let session {
                                dismiss()
                                openTopic(session)
                            }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(PhoneTime.parse(run["at"]).map { PhoneTime.message($0, now: model.hostNow()) } ?? "").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                                    Text(run["trigger"].string == "manual" ? "立即运行" : "按时运行").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                                Spacer()
                                Text(PhoneAgents.runWords(run["state"].string)).font(PhoneTheme.caption)
                                    .foregroundStyle(run["state"].string == "failed" ? PhoneTheme.red : ["waiting", "unknown"].contains(run["state"].string ?? "") ? PhoneTheme.amber : PhoneTheme.muted)
                                if session != nil { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true) }
                            }
                            .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).disabled(session == nil)
                    }
                }
            default: AgentReadState(read: read, retry: { reading = UUID() }).listRowBackground(Color.clear)
            }
        }
        .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
        .task(id: reading) {
            if case .ready = read {} else if let cached = model.cachedAgentPart("/link/api/automations/" + id) {
                read = .ready(cached)
            } else {
                read = .loading
            }
            let next = await model.readAutomation(id)
            if next != .loading, !Task.isCancelled { read = next }
        }
    }
}

/** 设置: what the Agent is, read-only here. */
struct AgentSettingsSection: View {
    @EnvironmentObject private var model: PhoneModel
    let detail: NativeJSON
    let general: Bool
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    var body: some View {
        let agent = detail["agent"]
        VStack(alignment: .leading, spacing: 14) {
            if !general {
                field("名称") { Text(agent["name"].string ?? "") }
                if let described = agent["description"].string, !described.isEmpty { field("说明") { Text(described) } }
                field("Harness · 模型") { Text(PhoneAgents.runsWith(catalog, agent: agent)) }
                field("工作位置") { Text(PhoneAgents.worksIn(catalog, projectId: agent["defaultProjectId"].string)) }
            }
            field("指令") {
                let text = agent["instructions"].string ?? ""
                Text(text.isEmpty ? "没有指令" : text).foregroundStyle(text.isEmpty ? PhoneTheme.muted : PhoneTheme.ink).textSelection(.disabled)
            }
            field("技能") { Text(PhoneAgents.skillWords(catalog, skills: agent["skills"])) }
            if !general {
                field("内置工具") {
                    if agent["harnessId"].string == "standard" { Text(PhoneAgents.toolWords(agent["tools"])) }
                    else { Text(PhoneAgents.toolWords(agent["tools"]) + "（切回内置后生效）").foregroundStyle(PhoneTheme.muted) }
                }
            }
            NotYet(text: general ? "修改指令" : "修改名字、职责与指令")
        }
    }
    private func field<Value: View>(_ label: String, @ViewBuilder value: () -> Value) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            value().scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
