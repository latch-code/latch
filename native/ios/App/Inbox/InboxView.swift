import LatchNativeCore
import SwiftUI
import UIKit

/** 会话: a list that collapses into a push on the phone and stays beside the conversation on an iPad. */
struct InboxView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(PhoneFaceID.key) private var faceID = false
    @AppStorage("latch.ios.board.ipadColumns") private var ipadBoardColumns = true
    @State private var query = ""
    @State private var swiped = 0
    /** 正在连接… waits 800 ms, so a brief reconnect does not flash a row. */
    @State private var connectingShown = false
    @State private var creatingWorkItem: PhoneWorkReadStamp?
    @State private var disclosure = PhoneShelfDisclosure()
    @State private var sideQuestionRecipient: CodeSideQuestionRecipient?
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var visibility = NavigationSplitViewVisibility.automatic
    @State private var visibilityBeforeReview: NavigationSplitViewVisibility?
    @State private var visibleTracker = InboxVisibleTracker()
    @State private var selectedShelf: String?
    @State private var selectionCoordinator = PhoneCompactListSelectionCoordinator()
    /** Prevents List(selection: nil) from collapsing detail during the frame a new-session draft opens from a session. */
    @State private var newSessionTransitionGuard = Date.distantPast
    private var bannerState: PhoneConnectionBannerState {
        PhoneReconnectPresentation.bannerState(
            connected: model.connected,
            offline: model.offline,
            restoring: model.restoringTransport,
            reconnectingVisible: model.reconnectingNoticeVisible,
            hasHostNotice: model.hostNotice != nil,
            hasSelectedHost: model.selectedHost != nil,
            retryInitiated: model.retryInitiated,
            connectingVisible: connectingShown
        )
    }
    private var showsConnectionStatus: Bool { (!model.connected && (model.selectedHost != nil || model.offline || model.hostNotice != nil)) || (model.restoringTransport && model.selectedHost != nil) }
    private var connecting: Bool { !model.connected && !model.offline && model.hostNotice == nil && model.selectedHost != nil }
    private var connectionRowShown: Bool { bannerState != .hidden }
    private var frozen: Bool { !model.connected }
    private var filtering: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var computer: String { model.selectedHost?.id ?? "" }
    private var reviewing: Bool {
        if model.workItemsShown, model.offersWorkItems {
            if case .review = model.workPath.last { return true }
            return false
        }
        return model.reviewTarget != nil
    }
    private var retainsCompactDetail: Bool { reviewing || (model.workItemsShown && (model.workItemId != nil || model.boardSessionId != nil)) }
    private var usesCompactWorkStack: Bool {
        UIDevice.current.userInterfaceIdiom == .phone && width == .compact && model.workItemsShown && model.offersWorkItems
    }
    private var usesFullWidthBoard: Bool {
        width == .regular && model.workItemsShown && model.offersWorkItems && ipadBoardColumns
            && model.workItemId == nil && model.boardSessionId == nil
    }
    private struct InboxRowTag: Hashable {
        let shelf: String
        let session: String
    }

    private func activeRowTag(in shelves: [PhoneShelf]) -> InboxRowTag? {
        guard let id = model.sessionId else { return nil }
        if let preferred = selectedShelf,
           let shelf = shelves.first(where: { $0.id == preferred }),
           !disclosure.isCollapsed(shelf.id, computer: computer, filtering: filtering),
           shelf.rows.contains(where: { row in row.id == id && (row.parentId.map { !teamCollapsed($0) } ?? true) }) {
            return InboxRowTag(shelf: preferred, session: id)
        }
        for shelf in shelves where !disclosure.isCollapsed(shelf.id, computer: computer, filtering: filtering) {
            if shelf.rows.contains(where: { row in row.id == id && (row.parentId.map { !teamCollapsed($0) } ?? true) }) {
                return InboxRowTag(shelf: shelf.id, session: id)
            }
        }
        return InboxRowTag(shelf: selectedShelf ?? "", session: id)
    }

    private func listSelection(shelves: [PhoneShelf]) -> Binding<InboxRowTag?> {
        Binding(
            get: { activeRowTag(in: shelves) },
            set: { next in
                if let next {
                    selectionCoordinator.noteSelectionActivated()
                    if selectedShelf != next.shelf { selectedShelf = next.shelf }
                    if model.reviewTarget != nil {
                        guard next.session != model.sessionId else { return }
                        visibilityBeforeReview = visibility
                        model.reviewTarget = nil
                    }
                    model.selectInboxSession(next.session)
                } else {
                    if selectedShelf != nil { selectedShelf = nil }
                    selectionCoordinator.reset()
                    if model.reviewTarget == nil, model.sessionId != nil { model.closeSession() }
                }
            }
        )
    }
    private var review: Binding<PhoneReviewTarget?> {
        Binding(get: { model.reviewTarget }, set: { next in
            if next == nil, let current = model.reviewTarget { returnFromReview(current) }
        })
    }
    var body: some View {
        Group {
            if usesCompactWorkStack {
                CompactWorkNavigation { sidebar }
            } else if usesFullWidthBoard {
                NavigationStack { fullWidthBoard }
            } else {
                NavigationSplitView(columnVisibility: $visibility, preferredCompactColumn: $column) {
                    sidebar
                } detail: {
                    if model.workItemsShown && model.offersWorkItems {
                        if let id = model.workItemId { WorkItemStack(itemId: id).id(id) }
                        else if let sid = model.boardSessionId {
                            NavigationStack { BoardStandaloneSessionPage(sessionId: sid, usesSplitBack: true) }.id(sid)
                        }
                        else if model.boardSnapshot().allCards.isEmpty { PhoneTheme.canvas.ignoresSafeArea() }
                        else {
                            PhoneStateView(title: "选择卡片", symbol: "rectangle.split.3x1").background(PhoneTheme.canvas)
                        }
                    } else { sessionDetail }
                }
            }
        }
        .toolbar(width != .compact && reviewing ? .hidden : .automatic, for: .tabBar)
        .sheet(isPresented: Binding(get: { model.agentProjectSelection != nil }, set: { if !$0 { model.agentProjectSelection = nil } })) {
            if let selection = model.agentProjectSelection { AgentProjectActivityView(selection: selection) }
        }
        .sheet(isPresented: Binding(get: { creatingWorkItem != nil }, set: { if !$0 { creatingWorkItem = nil } })) {
            if let stamp = creatingWorkItem, stamp == model.workCreationStamp {
                WorkItemCreationForm(stamp: stamp).presentationDetents([.medium, .large])
            }
        }
        .onChange(of: model.workCreationStamp) { _, updated in
            if creatingWorkItem != updated { creatingWorkItem = nil }
        }
        .onChange(of: computer) { _, _ in query = ""; sideQuestionRecipient = nil; selectedShelf = nil; selectionCoordinator.reset() }
        .onChange(of: computer, initial: true) { _, hostId in hydratePinnedDisclosure(for: hostId) }
        .onChange(of: model.sessionId) { _, next in
            if next == nil {
                if selectedShelf != nil { selectedShelf = nil }
                selectionCoordinator.reset()
            } else {
                selectionCoordinator.noteSelectionActivated()
            }
        }
        .onChange(of: model.reviewTarget?.sessionId ?? model.sessionId) { _, _ in sideQuestionRecipient = nil }
        .onChange(of: model.teamListReadKey(faceID: faceID), initial: true) { _, key in
            if key != nil { Task { await model.loadTeamList() } }
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in query = ""; sideQuestionRecipient = nil }
        .onChange(of: width == .regular && model.tab == .code && !reviewing
            && (model.workItemsShown ? (model.workItemId == nil && model.boardSessionId == nil) : model.sessionId == nil),
            initial: true) { _, showingCodeList in
            if showingCodeList { visibility = .all }
        }
        .onChange(of: model.agentProjectReturn, initial: true) { previous, route in
            if route != nil { column = .detail }
            else if previous != nil, model.sessionId == nil, model.newSessionDraft == nil { column = .sidebar }
        }
        .onChange(of: model.reviewTarget, initial: true) { old, next in
            if next != nil { column = .detail }
            else if old != nil, model.sessionId == nil, model.newSessionDraft == nil { column = .sidebar }
        }
        .onChange(of: model.newSessionDraft, initial: true) { old, next in
            if next != nil {
                newSessionTransitionGuard = Date().addingTimeInterval(0.45)
                column = .detail
            } else if old != nil, model.sessionId == nil, model.reviewTarget == nil {
                column = .sidebar
            }
        }
        .onChange(of: reviewing, initial: true) { _, active in
            if active {
                visibilityBeforeReview = visibility
                visibility = .detailOnly
            } else if let previous = visibilityBeforeReview {
                visibilityBeforeReview = nil
                visibility = previous
            }
        }
        .onChange(of: model.workItemId, initial: true) { _, id in
            if model.workItemsShown { column = (id == nil && model.boardSessionId == nil) ? .sidebar : .detail }
        }
        .onChange(of: model.boardSessionId, initial: true) { _, sid in
            if model.workItemsShown { column = (sid == nil && model.workItemId == nil) ? .sidebar : .detail }
        }
        .onChange(of: model.offersWorkItems) { _, supported in if !supported { model.resetWorkItems() } }
        .onChange(of: width) { _, now in
            selectionCoordinator.reset()
            if now == .compact, retainsCompactDetail || model.newSessionDraft != nil { column = .detail }
        }
        .onChange(of: column) { _, now in
            if width == .compact, now == .sidebar {
                if retainsCompactDetail {
                    // The split view can report its sidebar during an inner pop or a resize.
                    column = .detail
                } else if model.newSessionDraft != nil, Date() < newSessionTransitionGuard {
                    // Clearing List(selection:) when opening /new from a session can transiently report `.sidebar`.
                    column = .detail
                }
            }
        }
        .modifier(SessionDialogs())
        #if LATCH_SCREENS
        .onAppear { if model.staged, !ScreensStage.query.isEmpty { query = ScreensStage.query } }
        .task(id: model.staged) { if model.staged, ScreensStage.creating { model.openNewSession() } }
        #endif
        // The Host searches once the typing settles; a later query or a closed window drops what an earlier one finds.
        .task(id: [query, computer, model.verifiedUntil == nil ? "closed" : "open", model.workItemsShown ? "work" : "sessions", model.showArchived ? "archived" : "current", model.canSearchContent ? "search" : "unavailable"]) {
            #if LATCH_SCREENS
            if model.staged { return }
            #endif
            guard !model.workItemsShown, PhoneSearch.query(query) != nil, model.canSearchContent, !model.showArchived else { model.contentSearch = PhoneContentSearch(); return }
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { await model.searchContent(query) }
        }
    }

    private var fullWidthBoard: some View {
        WorkItemList(disclosure: $disclosure, showsConnectionStatus: connectionRowShown, forceColumns: true)
            .safeAreaInset(edge: .top, spacing: 0) {
                codeViewSwitcher
            }
            .navigationTitle("Code")
            .navigationBarTitleDisplayMode(.inline)
            .modifier(HiddenBarTitle(hidden: model.hosts.count > 1))
            .toolbar {
                if model.hosts.count > 1 {
                    ToolbarItem(placement: .topBarLeading) {
                        ComputerMenu().disabled(model.busy || model.verifying)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    PhoneNotificationBellButton()
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("分栏列表", systemImage: "sidebar.left") { ipadBoardColumns = false }
                        .labelStyle(.iconOnly)
                        .accessibilityLabel("切换为分栏列表视图")
                }
                if model.offersWorkCreation {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("新建待办", systemImage: "plus") {
                            Task { creatingWorkItem = await model.prepareWorkCreation() }
                        }.labelStyle(.iconOnly).disabled(model.busy || model.verifying || !model.pending.isEmpty)
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { VStack(spacing: 6) { PendingWritesBar(); ControlPendingBar() } }
            .syncTabBar(hidden: false)
    }

    @ViewBuilder private var codeViewSwitcher: some View {
        if model.offersWorkItems {
            Picker("Code 视图", selection: Binding(get: { model.workItemsShown }, set: model.showWorkItems)) {
                Text("会话").tag(false)
                Text("看板").tag(true)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 6)
            .background(PhoneTheme.canvas)
        }
    }

    private var sidebar: some View {
        Group {
            if model.workItemsShown && model.offersWorkItems {
                WorkItemList(
                    disclosure: $disclosure,
                    showsConnectionStatus: connectionRowShown,
                    onToggleColumns: width == .regular ? { ipadBoardColumns = true } : nil
                )
            }
            else { sessionList }
        }
        .task(id: connecting) {
            connectingShown = false
            guard connecting else { return }
            do { try await Task.sleep(for: .milliseconds(800)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { connectingShown = true }
        }
        // The bar holds only the computer and the actions; 会话 | 看板 gets a full-width row under it, so a long
        // computer name never squeezes the switch.
        .safeAreaInset(edge: .top, spacing: 0) {
            codeViewSwitcher
        }
        .navigationTitle(model.offersWorkItems ? "Code" : "会话")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(HiddenBarTitle(hidden: model.hosts.count > 1))
        .toolbar {
            if model.hosts.count > 1 {
                ToolbarItem(placement: .topBarLeading) {
                    ComputerMenu().disabled(model.busy || model.verifying)
                }
            }
            // 额度与用量 beside the session list, tinted when a subscription is nearly or wholly used.
            if !model.workItemsShown && !model.snapshot["catalog"]["harnesses"].array.isEmpty {
                ToolbarItem(placement: .topBarTrailing) { UsageToolbarButton() }
            }
            ToolbarItem(placement: .topBarTrailing) { PhoneNotificationBellButton() }
            if !model.workItemsShown || model.offersWorkCreation {
                ToolbarItem(placement: .topBarTrailing) {
                    if !model.workItemsShown {
                        // Offline or recovering over Relay still answers a tap, with why, rather than going grey without a word.
                        let blockedWords = PhoneReconnectCopy.actionBlocked(
                            action: "新建会话", restoring: model.restoringTransport, offline: model.offline, computer: model.currentComputerName
                        )
                        Button("新会话", systemImage: "square.and.pencil") {
                            if model.transportReady { model.openNewSession() } else { model.notifyTransportBlocked(blockedWords) }
                        }.labelStyle(.iconOnly).opacity(model.transportReady ? 1 : 0.4)
                            .accessibilityHint(model.transportReady ? "" : blockedWords)
                            .keyboardShortcut("n", modifiers: .command)
                    } else if model.offersWorkCreation {
                        Button("新建待办", systemImage: "plus") {
                            Task { creatingWorkItem = await model.prepareWorkCreation() }
                        }.labelStyle(.iconOnly).disabled(model.busy || model.verifying || !model.pending.isEmpty)
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { VStack(spacing: 6) { PendingWritesBar(); ControlPendingBar() } }
        // Collapsing the iPad sidebar must not restore the tab bar over the review's title.
        .background {
            if width == .compact { Color.clear.syncTabBar(hidden: false) }
        }
        .background(
            PhoneCompactSidebarAppearanceBridge(coordinator: selectionCoordinator) { returnedAfterHide in
                guard width == .compact, model.newSessionDraft != nil else { return }
                guard returnedAfterHide || Date() >= newSessionTransitionGuard else { return }
                model.newSessionDraft = nil
                if column != .sidebar { column = .sidebar }
            }
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
        )
    }

    private var sessionDetail: some View {
        NavigationStack {
            Group {
                if let id = model.sessionId {
                    let projectReturn = model.agentProjectReturn.flatMap { route in route.target.session == id ? route : nil }
                    ConversationView(id: id, back: projectReturn.map { route in { model.returnToProjectActivity(route) } },
                                     backLabel: projectReturn.map { $0.chat == nil ? "返回项目会话" : "返回 Agent 聊天" } ?? "返回", openChanges: {
                        guard model.tab == .code, !model.workItemsShown, model.sessionId == id else { return false }
                        model.openReview(id, fromConversation: true)
                        return true
                    }).id(id).modifier(CodeSideQuestionsModifier(session: id, recipient: $sideQuestionRecipient))
                } else if let draft = model.newSessionDraft {
                    NewSessionConversationView(draft: draft, onClose: width == .compact ? { model.newSessionDraft = nil } : nil)
                        .id(draft.id)
                } else if width == .regular, model.connected, !model.snapshot["catalog"]["harnesses"].array.isEmpty {
                    NewSessionConversationView(draft: PhoneNewSessionDraft(id: PhoneNewSessionDraft.homeID))
                        .id("ipad-home-\(computer)")
                } else if width == .compact || PhoneSpaces.tasks(model.snapshot, in: .code).isEmpty {
                    // On compact screens, never strand the user on an empty "选择会话" placeholder.
                    PhoneTheme.canvas.ignoresSafeArea()
                } else {
                    PhoneStateView(title: "选择会话", symbol: "bubble.left.and.bubble.right").background(PhoneTheme.canvas)
                }
            }
            .navigationDestination(item: review) { target in
                ReviewView(target: target, returnLabel: target.fromConversation ? "会话" : "会话列表", leaveReview: { returnFromReview(target) })
                    .id(target).modifier(CodeSideQuestionsModifier(session: target.sessionId, recipient: $sideQuestionRecipient, review: true))
            }
        }
    }

    private func returnFromReview(_ target: PhoneReviewTarget) {
        guard model.reviewTarget == target else { return }
        model.reviewTarget = nil
        if width == .compact { column = target.fromConversation ? .detail : .sidebar }
        else if !target.fromConversation { visibilityBeforeReview = .all }
    }

    private var sessionList: some View {
        // Memoized per-snapshot derivations so high-frequency streaming ticks avoid O(N²) array scans.
        let derived = model.inboxDerived()
        let shelves = model.shelves(query: query, archived: model.showArchived)
        let orderedTags = visibleRowTags(shelves)
        let orderedIds = orderedTags.map(\.session)
        let activeTag = activeRowTag(in: shelves)
        let selectionBinding = listSelection(shelves: shelves)
        let now = Date()
        let hostClockOffset = model.hostClockOffset
        let frozenWords = frozen ? (model.lastConfirmed.map { "上次确认 " + PhoneTime.message($0) } ?? "状态未更新") : nil
        let splitSidebar = width != .compact
        let prefetchTrigger = "\(computer)|\(model.hasContentWindow)|\(model.projectListConfirmed)|\(model.sessionId == nil)|\(model.snapshot["revision"].integer ?? 0)"
        let approvals = derived.listedApprovals
        let awaitingReturn = derived.awaitingReturn
        let archivedCount = derived.archivedCount
        let searching = PhoneSearch.query(query) != nil && model.canSearchContent && !model.showArchived
        let coldConnecting = shelves.isEmpty && connecting && !searching && !model.showArchived && !filtering
        // A Code space with nothing at all draws its state in the middle of the page, as 我的 Agent does; a search or the archive keeps it under the field.
        let firstUse = shelves.isEmpty && !searching && !showsConnectionStatus && !model.showArchived && !filtering
            && model.connected && model.snapshot["tasksComplete"].bool && archivedCount == 0
            && model.otherComputerGroups.isEmpty && !model.workItems.contains { $0.group == .attention }
        return List(selection: selectionBinding) {
            InboxSearchField(query: $query, prompt: model.showArchived ? "搜索已归档的会话" : "搜索会话或项目", identifier: "inbox.search").plainRow()
            if connectionRowShown && !coldConnecting { CodeConnectionRow() }
            if model.offersProjectActivity && !model.showArchived && !filtering {
                Button {
                    Task { await model.showProjectActivity() }
                } label: {
                    PhoneNavigationLabel {
                        Label("项目会话", systemImage: "folder").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                    }
                }.buttonStyle(.plain).plainRow()
                    .disabled(!model.transportReady || model.verifying)
                    .accessibilityIdentifier("code.project-activity.open")
            }
            if model.offersTeamListUnlock(faceID: faceID) {
                Button {
                    Task { await model.loadTeamList(userInitiated: true) }
                } label: {
                    Label("查看团队关系", systemImage: "lock.open")
                        .font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).plainRow()
            }
            if model.showArchived {
                Button { model.showArchived = false } label: { ArchivedLine(back: true, count: archivedCount) }.buttonStyle(.plain).plainRow()
            }
            let others = model.showArchived || filtering ? [] : model.otherComputerGroups
            if !others.isEmpty, shelves.first?.id != "waiting" { OtherComputersSection(groups: others) }
            let waitingItems = model.showArchived || filtering ? 0 : model.workItems.filter { $0.group == .attention }.count
            if waitingItems > 0 && shelves.first?.id != "waiting" {
                Section { workWaitingLink(count: waitingItems).plainRow() } header: { ShelfHeader(label: "等你处理", count: nil) }
            }
            ForEach(shelves, id: \.id) { shelf in
                let collapsible = PhoneSessions.isCollapsibleShelf(shelf.id)
                let collapsed = collapsible && disclosure.isCollapsed(shelf.id, computer: computer, filtering: filtering)
                let acrossProjects = ["waiting", "pinned", "running"].contains(shelf.id)
                let showPinMark = shelf.id != "pinned"
                let collapsedSummary: PhoneFoldSummary? = collapsed
                    ? PhoneSessions.foldSummary(tasks: shelf.tasks, frozen: frozen, listedApprovals: approvals) { task in
                        guard let id = task["id"].string else { return false }
                        return model.sessionId != id && model.unread(task)
                    }
                    : nil
                Section {
                    // Every group's title is a row of the same height, so the groups stand evenly apart.
                    if !collapsible && !shelf.label.isEmpty {
                        ShelfHeader(label: shelf.label, count: shelf.id == "waiting" && waitingItems > 0 ? nil : shelf.rows.count)
                            .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 0, trailing: 16))
                            .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
                            .accessibilityAddTraits(.isHeader)
                    }
                    if collapsible {
                        FoldableListHeading(
                            title: PhoneConversation.visible(shelf.label),
                            count: shelf.rows.count,
                            noun: "会话",
                            collapsed: collapsed,
                            filtering: filtering,
                            identifier: shelf.id == "pinned" ? "inbox.shelf.pinned" : "inbox.project." + shelf.id,
                            symbol: shelfSymbol(shelf.id),
                            collapsedSummary: collapsedSummary
                        ) {
                            toggleShelf(shelf.id)
                        }
                    }
                    if waitingItems > 0 && shelf.id == "waiting" { workWaitingLink(count: waitingItems).plainRow() }
                    if !collapsed {
                        let visibleRows = shelf.rows.filter { row in row.parentId.map { !teamCollapsed($0) } ?? true }
                        ForEach(Array(visibleRows.enumerated()), id: \.element.id) { index, row in
                            let tag = InboxRowTag(shelf: shelf.id, session: row.id)
                            let isRowSelected = activeTag == tag
                            let nextSelected = index + 1 < visibleRows.count
                                && activeTag == InboxRowTag(shelf: shelf.id, session: visibleRows[index + 1].id)
                            let hideSeparator = index == visibleRows.count - 1
                                || ((isRowSelected || nextSelected) && selectionCoordinator.isClearingCompactSelection == false)
                            sessionRow(
                                row,
                                acrossProjects: acrossProjects,
                                pinMark: showPinMark,
                                derived: derived,
                                isRowSelected: isRowSelected,
                                splitSidebar: splitSidebar,
                                now: now,
                                hostClockOffset: hostClockOffset,
                                frozenWords: frozenWords,
                                listedApproval: approvals.contains(row.id),
                                awaitingReturn: awaitingReturn.contains(row.id)
                            )
                                .tag(tag)
                                .tint(PhoneTheme.ink)
                                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 18))
                                .listRowBackground(
                                    PhoneListRowBackground(
                                        rowIdentity: tag,
                                        isSelected: isRowSelected,
                                        coordinator: selectionCoordinator
                                    )
                                )
                                .listRowSeparator(.hidden, edges: .top)
                                .listRowSeparator(hideSeparator ? .hidden : .visible, edges: .bottom)
                                .listRowSeparatorTint(PhoneTheme.line)
                                .sessionActions(row.task, model: model) { swiped += 1 }
                                .onAppear {
                                    visibleTracker.appeared(row.id)
                                    model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: orderedIds))
                                }
                                .onDisappear { visibleTracker.disappeared(row.id) }
                        }
                    }
                }
                if shelf.id == "waiting", !others.isEmpty { OtherComputersSection(groups: others) }
            }
            if shelves.isEmpty && !searching && !showsConnectionStatus && !firstUse { emptyState.plainRow() }
            if searching { ContentSearchSection(query: query) }
            if !model.showArchived, !filtering, archivedCount > 0 {
                Button { model.showArchived = true } label: { ArchivedLine(back: false, count: archivedCount) }.buttonStyle(.plain).plainRow()
            }
        }
        .listStyle(.plain)
        .listSectionSeparator(.hidden)
        .listSectionSpacing(.compact)
        .tint(PhoneTheme.canvas)
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if firstUse {
                PhoneStateView(title: "还没有会话", symbol: "bubble.left.and.bubble.right", action: ("新会话", { model.openNewSession() }), prominent: true)
            } else if coldConnecting {
                PhoneLoadingSkeleton(
                    style: .list,
                    label: "正在连接…",
                    slowHint: "连接电脑耗时较长",
                    slowAction: ("立即重试", { model.retryConnection() })
                ).padding(.top, 56)
            }
        }
        .refreshable { await model.refreshInbox() }
        .sensoryFeedback(.selection, trigger: swiped)
        .onChange(of: prefetchTrigger, initial: true) { _, _ in
            model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: orderedIds))
        }
        .background {
            // ⌘1…⌘9 open the list's first nine sessions as drawn, folded groups left out.
            let tags = Array(orderedTags.prefix(9))
            ForEach(Array(tags.enumerated()), id: \.offset) { index, tag in
                PhoneKeyCommand(title: "打开第 \(index + 1) 个会话", key: KeyEquivalent(Character(String(index + 1)))) {
                    selectionBinding.wrappedValue = tag
                }
            }
        }
    }

    /** A pinned session drawn in 置顶 and again in its own shelf counts once, where it first appears. */
    private func visibleRowTags(_ shelves: [PhoneShelf]) -> [InboxRowTag] {
        var seen = Set<String>()
        var result: [InboxRowTag] = []
        for shelf in shelves where !disclosure.isCollapsed(shelf.id, computer: computer, filtering: filtering) {
            for row in shelf.rows where (row.parentId.map { !teamCollapsed($0) } ?? true) {
                if seen.insert(row.id).inserted {
                    result.append(InboxRowTag(shelf: shelf.id, session: row.id))
                }
            }
        }
        return result
    }

    private func teamCollapsed(_ lead: String) -> Bool {
        disclosure.isCollapsed("team:" + lead, computer: computer, filtering: filtering)
    }

    private func shelfSymbol(_ shelfId: String) -> String {
        switch shelfId {
        case "pinned": "pin"
        case "other": "bubble.left.and.bubble.right"
        default: "folder"
        }
    }

    private func hydratePinnedDisclosure(for hostId: String) {
        #if LATCH_SCREENS
        if model.staged {
            disclosure.setCollapsed("pinned", computer: hostId, collapsed: ScreensStage.pinnedShelfCollapsed)
            return
        }
        #endif
        guard !hostId.isEmpty else { return }
        let saved = UserDefaults.standard.bool(forKey: PhoneModel.pinnedShelfCollapsedKey(hostId))
        disclosure.setCollapsed("pinned", computer: hostId, collapsed: saved)
    }

    private func toggleShelf(_ shelfId: String) {
        let next = disclosure.toggle(shelfId, computer: computer)
        if shelfId == "pinned", !computer.isEmpty {
            #if LATCH_SCREENS
            if model.staged { return }
            #endif
            UserDefaults.standard.set(next, forKey: PhoneModel.pinnedShelfCollapsedKey(computer))
        }
    }

    private func sessionRow(
        _ row: PhoneShelf.Row,
        acrossProjects: Bool,
        pinMark: Bool,
        derived: PhoneModel.InboxDerived,
        isRowSelected: Bool,
        splitSidebar: Bool,
        now: Date,
        hostClockOffset: TimeInterval,
        frozenWords: String?,
        listedApproval: Bool,
        awaitingReturn: Bool
    ) -> some View {
        let task = row.task
        let rowId = row.id
        let engine = derived.engineByTaskId[rowId] ?? (mark: model.engineMark(model.runningEngine(task)), name: model.engineName(model.runningEngine(task)))
        let projectOrBranch = acrossProjects ? (derived.projectByTaskId[rowId] ?? "对话") : task["branch"].string
        let originLabel = derived.originLabelByTaskId[rowId]
        let meta = ([engine.name] + [projectOrBranch, originLabel].compactMap { $0.map(PhoneConversation.visible) }).joined(separator: " · ")
        let isSessionOpen = model.sessionId == rowId
        let unread = !isSessionOpen && model.unread(task)
        // Running/stopping/silent/frozen rows draw the live clock or nothing, so skip relative-time formatting on every tick.
        let showsClock: Bool = switch PhoneSessions.rowStatus(task, frozen: frozen, listedApproval: listedApproval) {
        case .running, .stopping, .silent, .frozen: true
        default: false
        }
        let relativeTime = showsClock ? "" : (PhoneTime.parse(task["updatedAt"]).map { PhoneTime.relative($0, now: now) } ?? "")
        let reviewLabel = model.reviewShortcuts[rowId]
        let inFlightAction = model.sessionActionsInFlight[rowId]
        return HStack(spacing: 4) {
            InboxRow(
                task: task,
                unread: unread,
                frozen: frozen,
                selectedOnSplitSidebar: isRowSelected && splitSidebar,
                engineMark: engine.mark,
                meta: meta,
                relativeUpdatedTime: relativeTime,
                isTeamMember: row.parentId != nil,
                listedApproval: listedApproval,
                awaitingReturn: awaitingReturn,
                pinMark: pinMark,
                reviewShortcut: reviewLabel,
                inFlightAction: inFlightAction,
                hostClockOffset: hostClockOffset,
                frozenWords: frozenWords,
                onOpenReview: reviewLabel == nil ? nil : { model.openReview(rowId) }
            )
                .equatable()
                .frame(maxWidth: .infinity, alignment: .leading)
            if row.memberCount > 0 {
                let collapsed = teamCollapsed(row.id)
                let title = PhoneConversation.visible(task["title"].string ?? "会话")
                if filtering {
                    Label("\(row.memberCount)", systemImage: "person.2")
                        .font(.caption).foregroundStyle(PhoneTheme.muted)
                        .accessibilityLabel("\(row.memberCount) 个匹配的团队成员")
                } else {
                    Button {
                        withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                            disclosure.toggle("team:" + row.id, computer: computer)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(row.memberCount, format: .number).monospacedDigit()
                            Image(systemName: collapsed ? "chevron.forward" : "chevron.down")
                                .imageScale(.small)
                                .frame(width: 12)
                        }.font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                            .padding(.horizontal, 8)
                            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel((collapsed ? "展开" : "收起") + "「" + title + "」的团队成员")
                    .accessibilityValue("\(row.memberCount) 个成员，" + (collapsed ? "已折叠" : "已展开"))
                }
            }
        }
        .padding(.vertical, 6)
        .padding(.leading, row.parentId == nil ? 0 : 26)
        .overlay(alignment: .leading) {
            if row.parentId != nil { TeamBranch(last: row.isLastMember).frame(width: 20) }
        }
        .contentShape(Rectangle())
    }

    private func workWaitingLink(count: Int) -> some View {
        Button { model.showWorkItems(true) } label: {
            PhoneNavigationLabel {
                Label("\(count) 项待办", systemImage: "checklist").foregroundStyle(PhoneTheme.ink)
            }
        }.buttonStyle(.plain).accessibilityHint("打开看板中的等你处理")
    }

    @ViewBuilder private var emptyState: some View {
        if model.connected && !model.snapshot["tasksComplete"].bool {
            if model.recoveringInitialList {
                PhoneStateView.loading("正在读取会话列表", fill: false)
            } else {
                PhoneStateView(title: "会话列表尚未完整", symbol: "arrow.clockwise", action: ("刷新会话", { Task { await model.refreshInbox() } }), fill: false)
            }
        } else if model.showArchived { PhoneStateView(title: "没有已归档的会话", fill: false) }
        else if filtering { PhoneStateView(title: "没有符合的会话", fill: false) }
        else if model.connected { PhoneStateView(title: "还没有会话", symbol: "bubble.left.and.bubble.right", action: ("新会话", { model.openNewSession() }), fill: false) }
    }
}

/** Tracks currently visible Inbox row IDs (refcounted across 置顶 and project shelves) without triggering SwiftUI redraws. */
@MainActor private final class InboxVisibleTracker {
    private var visibleCounts: [String: Int] = [:]
    func appeared(_ id: String) { visibleCounts[id, default: 0] += 1 }
    func disappeared(_ id: String) {
        guard let count = visibleCounts[id] else { return }
        if count <= 1 { visibleCounts.removeValue(forKey: id) } else { visibleCounts[id] = count - 1 }
    }
    func orderedCandidates(from orderedIds: [String]) -> [String] {
        if visibleCounts.isEmpty { return Array(orderedIds.prefix(4)) }
        let onScreen = orderedIds.filter { visibleCounts[$0] != nil }
        return onScreen.isEmpty ? Array(orderedIds.prefix(4)) : onScreen
    }
}

struct InboxSearchField: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var query: String
    let prompt: String
    let identifier: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
            LocalSearchInput(query: $query, prompt: prompt, identifier: identifier)
                .id([model.generation, model.privateSnapshot.epoch])
        }.font(.subheadline).padding(.leading, 12).padding(.trailing, 4)
            .frame(minHeight: 44).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
            .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { query = "" } }
    }
}

private extension View {
    func plainRow() -> some View { tint(PhoneTheme.ink).listRowSeparator(.hidden).listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16)) }
    /**
     * The session menu held down, and swiped: 已读 or 未读 and 置顶 from the leading edge, 归档 and 删除 from the trailing one.
     * A full swipe takes the first: 已读 or 未读, and 归档, both with 撤销; 删除 always asks first. `swiped`: 置顶 or 归档 was
     * chosen from a swipe, to be felt as a selection.
     */
    @ViewBuilder func sessionActions(_ task: NativeJSON, model: PhoneModel, swiped: @escaping () -> Void) -> some View {
        if PhoneSessionMenu.sections(task, canRun: model.canRun).isEmpty { self }
        else {
            let rowBusy = task["id"].string.map { model.isSessionActionInFlight($0) } ?? false
            let busy = model.busy || rowBusy
            let unread = model.unread(task)
            contextMenu {
                // This device keeps what it has seen, so read state changes without the Host.
                if let id = task["id"].string {
                    Button(unread ? "标为已读" : "标为未读", systemImage: unread ? "checkmark.circle" : "app.badge") { model.toggleSeen(id) }
                }
                SessionMenuButtons(task: task)
            }
                .tint(PhoneTheme.ink)
                .swipeActions(edge: .leading) {
                    if let id = task["id"].string {
                        Button(unread ? "标为已读" : "标为未读", systemImage: unread ? "checkmark.circle" : "app.badge") { model.toggleSeen(id) }
                            .tint(PhoneTheme.accent)
                    }
                    Button(task["pinned"].bool ? "取消置顶" : "置顶", systemImage: task["pinned"].bool ? "pin.slash" : "pin") { swiped(); Task { await model.choose(.pin, task: task) } }
                        .tint(PhoneTheme.muted).disabled(busy)
                }
                .swipeActions(edge: .trailing) {
                    Button(task["archived"].bool ? "取消归档" : "归档", systemImage: "archivebox") { swiped(); Task { await model.choose(.archive, task: task) } }
                        .tint(PhoneTheme.ink2).disabled(busy)
                    if !PhoneSessionMenu.active(task) {
                        // Override the list's selectedRow tint so destructive swipe actions stay red.
                        Button("删除", systemImage: "trash", role: .destructive) { Task { await model.choose(.delete, task: task) } }
                            .tint(PhoneTheme.redSolid).disabled(busy)
                    }
                }
        }
    }
}

/** 已归档 at the end of the list, and the way back from it, as the phone web draws them. */
private struct ArchivedLine: View {
    let back: Bool
    let count: Int
    var body: some View {
        Group {
            if back { label.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle()) }
            else { PhoneNavigationLabel { label } }
        }.accessibilityElement(children: .combine)
            .accessibilityLabel(back ? "返回会话 · 已归档 \(count)" : "已归档的会话（\(count)）")
    }

    private var label: some View {
        HStack(spacing: 8) {
            Image(systemName: back ? "chevron.backward" : "archivebox").font(.subheadline).foregroundStyle(PhoneTheme.muted)
            Text("已归档").font(.subheadline).foregroundStyle(back ? PhoneTheme.ink : PhoneTheme.ink2)
            Text("\(count)").font(.caption).foregroundStyle(PhoneTheme.faint)
        }
    }
}

struct FoldableListHeading: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    let title: String
    let count: Int
    let noun: String
    let collapsed: Bool
    let filtering: Bool
    let identifier: String
    var symbol: String? = nil
    var titleColor = PhoneTheme.ink
    var collapsedSummary: PhoneFoldSummary? = nil
    let toggle: () -> Void

    var body: some View {
        // A group's title is a quiet line, not a card: the rows are what is read.
        let summaryPart = collapsed ? collapsedSummary.map { "，\($0.words)" } ?? "" : ""
        let label = HStack(spacing: 7) {
            if let symbol { Image(systemName: symbol).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.muted) }
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(titleColor).lineLimit(2)
            if collapsed, let summary = collapsedSummary {
                collapsedMarkView(summary.mark)
                    .accessibilityHidden(true)
            }
            Text(count, format: .number).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
            Spacer(minLength: 4)
            if !filtering {
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.faint).frame(width: 12)
                    .rotationEffect(.degrees(collapsed ? (layoutDirection == .rightToLeft ? 90 : -90) : 0))
            }
        }.padding(.horizontal, 4).frame(minHeight: 44).contentShape(Rectangle())
        Group {
            if filtering {
                label.accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
            } else {
                Button {
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                        toggle()
                    }
                } label: { label }
                    .buttonStyle(.plain)
                    .accessibilityLabel(title)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityValue("\(count) 个\(noun)\(summaryPart)，" + (collapsed ? "已折叠" : "已展开"))
                    .accessibilityHint((collapsed ? "展开" : "折叠") + noun)
                    .accessibilityIdentifier(identifier)
            }
        }
        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 0, trailing: 16))
        .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
    }

    @ViewBuilder private func collapsedMarkView(_ mark: PhoneFoldSummary.Mark) -> some View {
        switch mark {
        case .waiting:
            Circle().fill(PhoneTheme.amberIcon).frame(width: 7, height: 7)
        case .failed:
            Circle().fill(PhoneTheme.red).frame(width: 7, height: 7)
        case .running:
            if reduceMotion {
                Circle().fill(PhoneTheme.accent).frame(width: 7, height: 7)
            } else {
                ProgressView().controlSize(.mini).tint(PhoneTheme.accent).scaleEffect(0.75).frame(width: 12, height: 12)
            }
        case .unread:
            Circle().fill(PhoneTheme.accent).frame(width: 7, height: 7)
        }
    }
}

private struct ShelfHeader: View {
    let label: String
    let count: Int?
    var body: some View {
        HStack(spacing: 7) {
            Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(2)
            if let count { Text("\(count)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint) }
            Spacer(minLength: 0)
        }.textCase(nil).padding(.horizontal, 4).frame(minHeight: 44)
    }
}

/** The same connection status and recovery action precede each Code list. */
struct CodeConnectionRow: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var attempt: PathAttempt?
    private enum PathAttempt { case relayWorking, relayFailed, directWorking, directFailed }
    /** What the computer's verified address book says of its ways in, read once when offline or recovering. */
    @State private var ways: (lan: Bool, hasRelay: Bool, noBook: Bool)?
    var body: some View {
        Group {
            if let notice = model.hostNotice {
                HostNoticeBanner(words: notice.words(computer: model.currentComputerName)).plainRow()
            } else if model.offline && !model.connected {
                let host = model.selectedHost
                let lan = ways?.lan == true
                let hasRelay = ways?.hasRelay == true
                let noRelay = ways?.noBook == false && !hasRelay
                let mode = host.map { model.connectionMode(for: $0.id).effective(hasRelay: hasRelay) } ?? .auto
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        Image(systemName: "wifi.slash").font(.subheadline).foregroundStyle(PhoneTheme.amberIcon)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text((host.map(model.computerName) ?? "Mac") + " 不在线")
                                    .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                if mode != .auto {
                                    Text(mode.shortLabel)
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(PhoneTheme.muted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(PhoneTheme.raised, in: Capsule())
                                }
                            }
                            // No book makes no claim about relays; the network here can still be the reason.
                            if let reason = model.offlineReason(hasRelay: !noRelay) { Text(reason).font(.caption).foregroundStyle(PhoneTheme.amber) }
                            if attempt == .relayWorking {
                                Text("正在经中继连接…").font(.caption).foregroundStyle(PhoneTheme.muted)
                            } else if attempt == .relayFailed {
                                Text("中继暂未连上，可重试或改用局域网").font(.caption).foregroundStyle(PhoneTheme.amber)
                            } else if attempt == .directWorking {
                                Text("正在用局域网地址连接…").font(.caption).foregroundStyle(PhoneTheme.muted)
                            } else if attempt == .directFailed {
                                Text("局域网地址没有连上").font(.caption).foregroundStyle(PhoneTheme.muted)
                            } else if let at = model.lastConfirmed {
                                Text("上次在线 " + PhoneTime.message(at)).font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                        Spacer(minLength: 4)
                        Button {
                            attempt = nil
                            model.retryConnection()
                        } label: {
                            Text("重试")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 12)
                                .frame(height: 30)
                                .background(PhoneTheme.raised, in: Capsule())
                                .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .disabled(model.busy || attempt == .relayWorking || attempt == .directWorking)
                    }
                    if let host, hasRelay || lan {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) {
                                offlinePathButtons(host: host, hasRelay: hasRelay, lan: lan)
                            }
                            VStack(alignment: .leading, spacing: 6) {
                                offlinePathButtons(host: host, hasRelay: hasRelay, lan: lan)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 28)
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 14, style: .continuous)).plainRow()
            } else if model.restoringTransport {
                let host = model.selectedHost
                let hasRelay = ways?.hasRelay == true
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small).tint(PhoneTheme.amber).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("正在重连 \(model.currentComputerName)…")
                                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                .lineLimit(typeSize.isAccessibilitySize ? 3 : 2)
                                .fixedSize(horizontal: false, vertical: true)
                            Text(attempt == .relayWorking ? "正在经中继重连…"
                                : attempt == .relayFailed ? "中继暂未连上，继续自动重连中"
                                : "恢复连接后可继续")
                                .font(.caption).foregroundStyle(PhoneTheme.muted)
                                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                        }
                        Spacer(minLength: 4)
                        Button {
                            attempt = nil
                            model.retryConnection()
                        } label: {
                            Text("立即重试")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 10)
                                .frame(height: 30)
                                .background(PhoneTheme.raised, in: Capsule())
                                .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .disabled(model.busy || attempt == .relayWorking)
                        .accessibilityLabel("立即重试连接")
                    }
                    if let host, hasRelay, model.connectionMode(for: host.id) != .relayOnly {
                        HStack(spacing: 8) {
                            pathChoicePill(
                                title: "改用中继重连",
                                symbol: "network",
                                working: attempt == .relayWorking,
                                disabled: model.busy || attempt == .relayWorking
                            ) {
                                attempt = .relayWorking
                                Task { attempt = await model.reconnectViaRelay(host) ? nil : .relayFailed }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.leading, 28)
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(
                    PhoneTheme.amber.opacity(colorScheme == .dark ? 0.14 : 0.10),
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.34 : 0.24), lineWidth: 0.75)
                )
                .plainRow()
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(model.status.isEmpty ? "正在连接…" : model.status).font(.subheadline).foregroundStyle(PhoneTheme.muted)
                    Spacer(minLength: 4)
                    if model.retryInitiated {
                        Button { model.retryConnection() } label: {
                            PhoneActionLabel("重试").font(.footnote.weight(.medium)).frame(minWidth: 44).contentShape(Rectangle())
                        }.buttonStyle(.borderless).foregroundStyle(PhoneTheme.ink2).disabled(model.busy)
                    }
                }.plainRow()
            }
        }
        .onChange(of: model.connected) { _, live in if live && !model.restoringTransport { attempt = nil } }
        .onChange(of: model.offline) { _, isOffline in if !isOffline, attempt == .directFailed || attempt == .relayFailed { attempt = nil } }
        .onChange(of: (model.offline || model.restoringTransport) ? model.selectedHost?.id : nil, initial: true) { _, id in
            // Only what the verified book says, checked once rather than at every redraw: no book, no claim about its ways in.
            guard let id, let host = model.hosts.first(where: { $0.id == id }) ?? model.selectedHost else { ways = nil; return }
            #if LATCH_SCREENS
            if model.staged, let stagedWays = model.stagedHostWays {
                ways = (lan: stagedWays.lan, hasRelay: stagedWays.relayCount > 0, noBook: false)
                return
            }
            #endif
            if let book = host.device.currentAddressBook() {
                ways = (lan: !NativeDirectEndpoint.signed(book).isEmpty, hasRelay: model.hasConfiguredRelay(for: host), noBook: false)
            } else {
                ways = (lan: false, hasRelay: false, noBook: true)
            }
        }
    }

    @ViewBuilder private func offlinePathButtons(host: RegisteredHost, hasRelay: Bool, lan: Bool) -> some View {
        let working = attempt == .relayWorking || attempt == .directWorking || model.busy
        if hasRelay {
            pathChoicePill(title: "经中继重连", symbol: "network", working: attempt == .relayWorking, disabled: working) {
                attempt = .relayWorking
                Task { attempt = await model.reconnectViaRelay(host) ? nil : .relayFailed }
            }
        }
        if lan {
            pathChoicePill(title: "局域网重连", symbol: "wifi", working: attempt == .directWorking, disabled: working) {
                attempt = .directWorking
                Task { attempt = await model.reconnectUsingBook(host) ? nil : .directFailed }
            }
        }
    }

    private func pathChoicePill(title: String, symbol: String, working: Bool, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if working {
                    ProgressView().controlSize(.mini).tint(PhoneTheme.ink2)
                } else {
                    Image(systemName: symbol).font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.ink2)
                }
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(PhoneTheme.raised, in: Capsule())
            .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .disabled(disabled)
    }
}

/** The Host said it is installing an update or asleep: a plain line, not a failure; it reconnects by itself. */
private struct HostNoticeBanner: View {
    let words: (title: String, body: String)
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small).tint(PhoneTheme.muted)
            VStack(alignment: .leading, spacing: 1) {
                Text(PhoneConversation.visible(words.title)).foregroundStyle(PhoneTheme.ink2).scaledFont(14, weight: .medium).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Text(words.body).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            }
            Spacer(minLength: 4)
        }.padding(.horizontal, 12).frame(minHeight: 52).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 14))
            .accessibilityElement(children: .combine)
    }
}

private struct TeamBranch: View {
    @Environment(\.layoutDirection) private var direction
    let last: Bool

    var body: some View {
        Canvas { context, size in
            let rtl = direction == .rightToLeft
            let trunk: CGFloat = rtl ? size.width - 5 : 5
            let end: CGFloat = rtl ? 0 : size.width
            let middle = size.height / 2
            var branch = Path()
            branch.move(to: CGPoint(x: trunk, y: 0))
            if last {
                branch.addLine(to: CGPoint(x: trunk, y: middle - 5))
                branch.addQuadCurve(to: CGPoint(x: trunk + (rtl ? -5 : 5), y: middle),
                                    control: CGPoint(x: trunk, y: middle))
            } else {
                branch.addLine(to: CGPoint(x: trunk, y: size.height))
                branch.move(to: CGPoint(x: trunk, y: middle))
            }
            branch.addLine(to: CGPoint(x: end, y: middle))
            context.stroke(branch, with: .color(PhoneTheme.lineStrong), lineWidth: 1)
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }
}

/**
 * A session row as the leading agent apps lay it out, in the web's words: its Harness with a mark for what needs you
 * (amber), what failed (red) or a new answer (blue); the title with the time, or the run's clock while it works; then
 * what it is doing or waits on, the Harness and its project or branch.
 *
 * Pure value row (`Equatable`, no `@EnvironmentObject PhoneModel` subscription) so tapping or switching sessions never
 * re-evaluates unrelated rows, and selection never shifts font weight or causes glyph reflow.
 */
struct InboxRow: View, Equatable {
    @Environment(\.dynamicTypeSize) private var typeSize
    let task: NativeJSON
    let unread: Bool
    let frozen: Bool
    let selectedOnSplitSidebar: Bool
    let engineMark: String?
    let meta: String
    let relativeUpdatedTime: String
    let isTeamMember: Bool
    let listedApproval: Bool
    /** Handed off and not yet back; worked out once for the whole list. */
    let awaitingReturn: Bool
    /** Off in 置顶, whose heading already says so. */
    var pinMark = true
    var reviewShortcut: String? = nil
    var inFlightAction: PhoneSessionActionKind? = nil
    let hostClockOffset: TimeInterval
    let frozenWords: String?
    var onOpenReview: (() -> Void)? = nil

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.unread == rhs.unread
            && lhs.frozen == rhs.frozen
            && lhs.selectedOnSplitSidebar == rhs.selectedOnSplitSidebar
            && lhs.engineMark == rhs.engineMark
            && lhs.meta == rhs.meta
            && lhs.relativeUpdatedTime == rhs.relativeUpdatedTime
            && lhs.isTeamMember == rhs.isTeamMember
            && lhs.listedApproval == rhs.listedApproval
            && lhs.awaitingReturn == rhs.awaitingReturn
            && lhs.pinMark == rhs.pinMark
            && lhs.reviewShortcut == rhs.reviewShortcut
            && lhs.inFlightAction == rhs.inFlightAction
            && lhs.frozenWords == rhs.frozenWords
            && abs(lhs.hostClockOffset - rhs.hostClockOffset) < 0.5
            && PhoneSessions.sameVisibleRow(lhs.task, rhs.task)
    }

    var body: some View {
        let status = PhoneSessions.rowStatus(task, frozen: frozen, listedApproval: listedApproval)
        let inboxStatus = PhoneSessions.inboxStatus(task, status: status, frozen: frozen, listedApproval: listedApproval)
        let mark = PhoneSessions.mark(status, unread: unread, unknownChecked: PhoneSessions.unknownResultsChecked(task))
        let title = PhoneConversation.visible(task["title"].string ?? "会话")
        let needsAttention = inboxStatus?.accessibilityHint != nil
        let titleWeight: Font.Weight = needsAttention ? .medium : .regular
        let trailing = RowTrailing(
            live: task["live"],
            status: status,
            relativeUpdatedTime: relativeUpdatedTime,
            hostClockOffset: hostClockOffset,
            inFlightAction: inFlightAction
        )
        HStack(spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                RowMarkTile(
                    mark: engineMark,
                    state: mark,
                    surface: selectedOnSplitSidebar ? PhoneTheme.rowSelectedSurface : PhoneTheme.canvas
                )
                    .padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            if pinMark && task["pinned"].bool {
                                Image(systemName: "pin").font(.caption).foregroundStyle(PhoneTheme.muted)
                                    .accessibilityLabel("已置顶")
                            }
                            Text(title).font(.body.weight(titleWeight)).foregroundStyle(PhoneTheme.ink)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                                .accessibilityLabel((isTeamMember ? "团队成员，" : "") + title)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if !typeSize.isAccessibilitySize { trailing.lineLimit(1).layoutPriority(1) }
                        }
                        RowSecondLine(
                            live: task["live"],
                            status: status,
                            inboxStatus: inboxStatus,
                            meta: meta,
                            awaitingReturn: awaitingReturn,
                            hostClockOffset: hostClockOffset,
                            frozenWords: frozenWords
                        )
                        if typeSize.isAccessibilitySize { trailing }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityValue(unread ? "有新内容" : "")
                    .accessibilityHint(inboxStatus?.accessibilityHint ?? "打开会话")
                    if let label = reviewShortcut, let onOpenReview {
                        Button(action: onOpenReview) {
                            PhoneNavigationLabel {
                                Text(label).font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.ink2)
                            }
                        }.buttonStyle(.borderless).accessibilityHint("打开复核页")
                    }
                }
            }
            if needsAttention && inFlightAction == nil {
                Image(systemName: "chevron.forward")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PhoneTheme.muted)
                    .accessibilityHidden(true)
            }
        }
        .opacity(inFlightAction != nil ? 0.62 : 1)
        .frame(minHeight: 48, alignment: .center)
    }
}

/** The Harness's mark with a small dot at its corner for the row's state; a working run says so on its clock instead. */
private struct RowMarkTile: View {
    let mark: String?
    let state: PhoneSessions.Mark?
    var surface: Color = PhoneTheme.canvas
    /** The mark keeps pace with the title beside it. */
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 20
    var body: some View {
        EngineTile(mark: mark, size: size)
            .overlay(alignment: .bottomTrailing) {
                if let color {
                    Circle().fill(color).frame(width: 8, height: 8)
                        .overlay(Circle().stroke(surface, lineWidth: 2))
                        .offset(x: 3, y: 3)
                        .accessibilityHidden(true)
                }
            }
            .frame(width: size + 2, height: size + 2)
    }
    private var color: Color? {
        switch state {
        case .waiting, .unknown: PhoneTheme.amberIcon
        case .failed: PhoneTheme.red
        case .unread: PhoneTheme.accent
        case .running, .silent, nil: nil
        }
    }
}

/** The time it last changed, or, while it works, a small ring and the run's clock, counted on the Host's clock. */
private struct RowTrailing: View {
    let live: NativeJSON
    let status: PhoneRowStatus
    let relativeUpdatedTime: String
    let hostClockOffset: TimeInterval
    var inFlightAction: PhoneSessionActionKind? = nil
    var body: some View {
        if let action = inFlightAction {
            let tint = action == .delete ? PhoneTheme.red : PhoneTheme.muted
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                ProgressView().controlSize(.mini).tint(tint)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                Text(action.inFlightLabel).font(PhoneTheme.caption.weight(.medium)).foregroundStyle(tint).fixedSize()
            }
        } else {
            switch status {
            case .running, .stopping, .silent:
                // The ring sits on the clock's line, so the row keeps the height of a row at rest.
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let clock = PhoneSessions.runningClock(live, hostNow: context.date.addingTimeInterval(hostClockOffset))
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
                        if let clock, !clock.isEmpty {
                            Text(clock).font(PhoneTheme.caption.monospacedDigit()).foregroundStyle(PhoneTheme.ink2).fixedSize()
                        }
                    }
                }
            case .frozen:
                EmptyView()
            default:
                Text(relativeUpdatedTime).font(PhoneTheme.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
            }
        }
    }
}

/** The row's status comes before its Harness and project. */
private struct RowSecondLine: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let live: NativeJSON
    let status: PhoneRowStatus
    let inboxStatus: PhoneSessions.InboxStatus?
    let meta: String
    let awaitingReturn: Bool
    let hostClockOffset: TimeInterval
    let frozenWords: String?
    var body: some View {
        if let inboxStatus {
            VStack(alignment: .leading, spacing: 4) {
                statusText(inboxStatus)
                metadata
                if awaitingReturn { handoff }
            }
        } else if status == .read && !awaitingReturn {
            // Fast single-pass layout for resting rows without ViewThatFits double measurement.
            metadata
        } else if typeSize.isAccessibilitySize {
            stacked
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    livePhrase
                    if status != .read { dot }
                    metadata
                    if awaitingReturn {
                        dot
                        handoff
                    }
                }.fixedSize(horizontal: true, vertical: false).font(.caption)
                stacked
            }
        }
    }
    private var dot: Text { Text("·").foregroundColor(PhoneTheme.faint) }
    private var metadata: some View {
        Text(meta).font(.caption).foregroundStyle(PhoneTheme.muted)
            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
    }
    private var handoff: some View { Text("待交回").font(.caption).foregroundStyle(PhoneTheme.amber) }
    private func statusText(_ status: PhoneSessions.InboxStatus) -> some View {
        let color: Color = switch status.tone {
        case .amber: PhoneTheme.amber
        case .red: PhoneTheme.red
        case .muted: PhoneTheme.muted
        }
        return Text(status.text).font(.subheadline).foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
    }
    private var stacked: some View {
        VStack(alignment: .leading, spacing: 3) {
            livePhrase.fixedSize(horizontal: false, vertical: true)
            metadata
            if awaitingReturn { handoff }
        }.font(.caption)
    }
    @ViewBuilder private var livePhrase: some View {
        switch status {
        case .silent:
            TimelineView(.periodic(from: .now, by: 30)) { context in
                Text(PhoneSessions.silentWords(live, hostNow: context.date.addingTimeInterval(hostClockOffset)))
                    .foregroundStyle(PhoneTheme.muted)
            }
        case .stopping: Text("正在停止").foregroundStyle(PhoneTheme.ink2)
        case .running: Text(PhoneSessions.activityWords(live)).foregroundStyle(PhoneTheme.ink2)
        case .frozen: Text(frozenWords ?? "状态未更新").foregroundStyle(PhoneTheme.muted)
        default: EmptyView()
        }
    }
}

struct TightLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View { HStack(spacing: 4) { configuration.icon; configuration.title } }
}

/**
 * A write whose answer never came blocks every later one until it is sent again, so the list offers it too, not only the
 * conversation it belongs to.
 */
struct PendingWritesBar: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var checked: String?
    @State private var abandoningWork: NativePendingWrite?
    var body: some View {
        if let checked {
            Label(checked, systemImage: "info.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.horizontal, 16)
                .task { try? await Task.sleep(for: .seconds(6)); self.checked = nil }
        }
        ForEach(model.writesAwaitingConfirmation, id: \.requestId) { pending in
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 4) {
                        pendingLabel(pending)
                        pendingActions(pending)
                    }
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            pendingLabel(pending)
                            Spacer(minLength: 6)
                            pendingActions(pending)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            pendingLabel(pending)
                            HStack(spacing: 6) {
                                pendingActions(pending)
                                Spacer(minLength: 0)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 6)
        }
        .confirmationDialog("放弃重试这次待办操作？", isPresented: Binding(get: { abandoningWork != nil }, set: { if !$0 { abandoningWork = nil } }), presenting: abandoningWork) { request in
            Button("放弃重试", role: .destructive) { Task { await model.abandonWorkChange(request) } }
            Button("取消", role: .cancel) {}
        } message: { _ in Text("电脑可能已经处理。放弃重试不会撤回已经完成的操作。") }
    }

    private func pendingLabel(_ pending: NativePendingWrite) -> some View {
        Label(
            PhoneWorkChange(pending)?.pendingWords
                ?? PhoneReview.pendingWords(pending)
                ?? PhoneDelivery.pendingWords(pending)
                ?? PhoneFileEdit.pendingWords(pending)
                ?? PhoneHandoffs.pendingWords(pending)
                ?? PhoneAgentWrites.words(pending, proposals: model.proposals.all.flatMap { $0 }),
            systemImage: "clock"
        )
        .font(.caption).foregroundStyle(PhoneTheme.amber)
    }

    @ViewBuilder private func pendingActions(_ pending: NativePendingWrite) -> some View {
        if PhoneWorkChange(pending) != nil {
            Button("放弃重试") { abandoningWork = pending }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy)
        } else if PhoneHistory.isImport(pending) {
            Button("核对并放下") { Task { checked = await model.checkImportFromList(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
        } else if PhoneAgentWrites.handles(pending) && !PhoneHelperCreate.isCreation(pending) {
            Button("核对并放下") { Task { checked = await model.checkAgentWrite(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
        } else if PhoneDelivery.isStage(pending) || PhoneFileEdit.pendingSave(pending) != nil {
            Button("核对并放下") { Task { checked = await model.checkAndDrop(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
        }
        let retryLabel: String = switch PhoneWorkChange(pending) {
        case .creation: "核对保存结果"
        case .post(_, _, .some): "核对投递"
        default: "重试这次提交"
        }
        if pending.teamRound == nil {
            Button(retryLabel) {
                Task {
                    // A new topic's start opens its topic in 我的 Agent, where the conversation with that Agent is.
                    if let owner = PhonePending.topicOwner(pending) {
                        if await model.finishTopic(pending) { model.tab = .agents; model.agentPath = [owner] }
                    } else { await model.retryPending(pending) }
                }
            }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
        }
        if pending.teamRound != nil || PhoneQueueControl(pending) != nil || PhoneTeamControl(pending) != nil { AbandonSessionWrite(pending: pending) }
        if PhonePending.prompt(pending) != nil, case let .session(id) = PhonePending.kind(pending) {
            Button("放弃这次提交") {
                Task {
                    switch await model.abandonPrompt(pending) {
                    case .delivered: checked = "已送达"
                    case let .text(back, twin):
                        model.addToDraft(back, session: id)
                        if twin { checked = PhoneAbandoned.queuedTwinWords }
                    case nil: break
                    }
                }
            }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy)
            InfoHint(text: PromptComposer.abandonHint)
        }
    }
}

/** The computer menu: each computer's name, state and what waits there; choosing one switches to it. */
struct ComputerMenu: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    var body: some View {
        let rows = model.computerRows
        Menu {
            ForEach(rows) { row in
                Button { Task { await model.switchComputer(row.host) } } label: {
                    if row.selected { Image(systemName: "checkmark") }
                    Text(row.name)
                    Text(row.line)
                }.accessibilityLabel("\(row.name)，\(row.line)")
            }
        } label: {
            HStack(spacing: 4) {
                // Capped without greedily expanding short names, leaving room for all three trailing Liquid Glass bar actions.
                Text(model.selectedHost.map(model.computerName) ?? "选择 Mac").lineLimit(1).truncationMode(.middle)
                    .cappedWidth(width == .compact ? 124 : 220)
                // Something waits on another computer that answers now: an amber dot, no number, as the tab bar's.
                if rows.contains(where: { !$0.selected && $0.state == .online && $0.waiting > 0 }) {
                    Circle().fill(PhoneTheme.amberIcon).frame(width: 6, height: 6).accessibilityLabel("其他电脑有等你处理")
                }
                Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
            }
        }
    }
}

/** The computer menu names the list, so the centred title gives way to it; before iOS 18 the bar drops the title itself when room runs out. */
private struct HiddenBarTitle: ViewModifier {
    let hidden: Bool
    func body(content: Content) -> some View {
        if hidden, #available(iOS 18, *) { content.toolbar(removing: .title) } else { content }
    }
}

/** 其他电脑 under 等你处理: live rows while a computer answers, one grey 「离线前 N 项」 row while it does not. */
private struct OtherComputersSection: View {
    @EnvironmentObject private var model: PhoneModel
    let groups: [PhoneComputerGroup]
    var body: some View {
        Section {
            ForEach(groups, id: \.id) { group in
                if group.live {
                    ForEach(group.items, id: \.taskId) { item in
                        Button { Task { await model.openOther(computer: group.id, session: item.taskId) } } label: {
                            PhoneNavigationLabel { OtherRow(item: item, computer: group.name) }
                        }
                            .buttonStyle(.plain).otherRow()
                    }
                } else {
                    Button { Task { await model.openOther(computer: group.id, session: nil) } } label: {
                        PhoneNavigationLabel { StaleRow(group: group) }
                    }
                        .buttonStyle(.plain).otherRow()
                }
            }
        } header: { ShelfHeader(label: "其他电脑", count: nil) }
    }
}

private struct OtherRow: View {
    let item: PhoneComputerItem
    let computer: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(item.title.isEmpty ? "未命名会话" : PhoneConversation.visible(item.title)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Spacer(minLength: 4)
                Text(item.since.map { PhoneTime.relative($0) } ?? "").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
            HStack(spacing: 5) {
                Image(systemName: "laptopcomputer").font(.caption2).foregroundStyle(PhoneTheme.muted)
                Text(computer).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                Text("· " + item.kind.words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).lineLimit(1)
            }
        }.frame(minHeight: 48).contentShape(Rectangle())
            .accessibilityElement(children: .combine).accessibilityLabel("\(item.title)，\(computer)，\(item.kind.words)").accessibilityHint("切换到这台电脑并打开")
    }
}

private struct StaleRow: View {
    @EnvironmentObject private var model: PhoneModel
    let group: PhoneComputerGroup
    var body: some View {
        let reading = model.computerReadings[group.id]
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(group.name).font(.subheadline).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                Spacer(minLength: 4)
                Text("离线前 \(group.items.count) 项").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
            HStack(spacing: 5) {
                Image(systemName: "laptopcomputer").font(.caption2)
                Text(PhoneComputers.stateWords(reading?.state, lastSeen: reading?.lastSeen)).font(PhoneTheme.caption).lineLimit(1)
            }.foregroundStyle(PhoneTheme.muted)
        }.frame(minHeight: 48).contentShape(Rectangle())
            .accessibilityElement(children: .combine).accessibilityLabel("\(group.name)，离线前 \(group.items.count) 项，不是实时")
    }
}

private extension View {
    func otherRow() -> some View { listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 8, trailing: 20)).listRowBackground(Color.clear) }
}
