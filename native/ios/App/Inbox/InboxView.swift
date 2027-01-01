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
    /** Quiet 300 ms nav-bar activity and 2.5 s slow-connect bottom dock timers for cached cold opens. */
    @State private var navConnectingShown = false
    @State private var slowConnectingShown = false
    @State private var creatingWorkItem: PhoneWorkReadStamp?
    @State private var disclosure = PhoneShelfDisclosure()
    @State private var sideQuestionRecipient: CodeSideQuestionRecipient?
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var visibility = NavigationSplitViewVisibility.automatic
    @State private var visibilityBeforeReview: NavigationSplitViewVisibility?
    @State private var visibleTracker = InboxVisibleTracker()
    @State private var selectedShelf: String?
    @State private var projectRoute: PhoneProjectRoute?
    @State private var projectIntent = UUID()
    @State private var selectionCoordinator = PhoneCompactListSelectionCoordinator()
    /** Prevents List(selection: nil) from collapsing detail during the frame a new-session draft opens from a session. */
    @State private var newSessionTransitionGuard = Date.distantPast
    private var showsConnectionStatus: Bool { (!model.connected && (model.selectedHost != nil || model.offline || model.hostNotice != nil)) || (model.restoringTransport && model.selectedHost != nil) }
    private var connecting: Bool { !model.connected && !model.offline && !model.restoringTransport && !model.retryingFromOffline && model.hostNotice == nil && model.selectedHost != nil }
    private func hasActiveCodeRows(board: Bool, others: [PhoneComputerGroup]) -> Bool {
        if board {
            return !model.boardSnapshot().allCards.isEmpty || model.snapshot != .null
        }
        let searching = PhoneSearch.query(query) != nil && model.canSearchContent && !model.showArchived
        let list = model.shelfList(query: query, archived: model.showArchived)
        return !list.shelves.isEmpty || !list.otherProjects.isEmpty || searching || model.showArchived || filtering
            || !others.isEmpty || model.workItems.contains { $0.group == .attention }
    }
    private var detailOwnsConnectionSurface: Bool {
        guard width == .regular, !usesFullWidthBoard else { return false }
        if model.workItemsShown && model.offersWorkItems {
            return model.workItemId != nil || model.boardSessionId != nil
        }
        return model.sessionId != nil
    }
    private func homeSurface(hasVisibleRows: Bool, allowSplitSuppression: Bool = true) -> PhoneHomeConnectionSurface {
        if allowSplitSuppression && detailOwnsConnectionSurface {
            return PhoneHomeConnectionSurface(navActivity: .none, dockCard: .none, centeredColdConnect: false)
        }
        return PhoneHomeConnectionSurface.resolve(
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
            recoveringInitialList: model.recoveringInitialList,
            hasVisibleRows: hasVisibleRows
        )
    }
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
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private static let coveredOffset: CGFloat = 4_000
    /** The phone's board is a stack of its own above the split view, which stays mounted so the session list keeps its place. */
    private var usesCompactWorkStack: Bool {
        isPhone && width == .compact && model.workItemsShown && model.offersWorkItems
    }
    /** What the split view shows once its columns collapse. Under the phone's board it always rests on the session list. */
    private var opensCompactDetail: Bool {
        if usesCompactWorkStack { return false }
        if model.workItemsShown { return model.offersWorkItems && (model.workItemId != nil || model.boardSessionId != nil) }
        return model.sessionId != nil || model.reviewTarget != nil || model.newSessionDraft != nil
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
        // Under the phone's board the open session is the board's own, not a row chosen here.
        guard !usesCompactWorkStack, let id = model.sessionId else { return nil }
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
                guard !usesCompactWorkStack else { return }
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
        // Under the phone's board the review belongs to the board session's page.
        Binding(get: { usesCompactWorkStack ? nil : model.reviewTarget }, set: { next in
            if !usesCompactWorkStack, next == nil, let current = model.reviewTarget { returnFromReview(current) }
        })
    }
    var body: some View {
        Group {
            if usesFullWidthBoard {
                NavigationStack { fullWidthBoard }
            } else if isPhone {
                ZStack {
                    splitView
                        .opacity(usesCompactWorkStack ? 0 : 1)
                        // Two navigation bars over the same points leave VoiceOver on the covered one, whose buttons
                        // are hidden, so the board's 通知 and ＋ could not be reached. Off screen it keeps its layout.
                        .offset(x: usesCompactWorkStack ? Self.coveredOffset : 0)
                        .allowsHitTesting(!usesCompactWorkStack)
                        .accessibilityHidden(usesCompactWorkStack)
                    if usesCompactWorkStack { CompactWorkNavigation { sidebar(covered: false) } }
                }
            } else {
                splitView
            }
        }
        .toolbar(width != .compact && reviewing ? .hidden : .automatic, for: .tabBar)
        .sheet(item: $projectRoute) { route in
            if #available(iOS 18, *), width == .regular {
                ProjectWorkspaceView(route: route).presentationSizing(.page)
            } else {
                ProjectWorkspaceView(route: route)
            }
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in projectRoute = nil }
        .task(id: model.projectPinWindow) { await model.loadProjectPins() }
        .onChange(of: model.requestedProject?.id, initial: true) { _, _ in
            guard let route = model.requestedProject else { return }
            model.requestedProject = nil
            if route.current(model) != nil { projectRoute = route }
        }
        .sheet(isPresented: Binding(get: { model.agentProjectSelection != nil }, set: { if !$0 { model.agentProjectSelection = nil } })) {
            if let selection = model.agentProjectSelection { AgentProjectActivityView(selection: selection) }
        }
        .sheet(isPresented: Binding(get: { creatingWorkItem != nil }, set: { if !$0 { creatingWorkItem = nil } })) {
            if let opened = creatingWorkItem, model.keepsWorkCreation(opened) {
                WorkItemCreationForm(opened: opened).presentationDetents([.medium, .large])
            }
        }
        .onChange(of: creatingWorkItem.map(model.keepsWorkCreation)) { _, kept in
            if kept == false { creatingWorkItem = nil }
        }
        .onChange(of: computer) { _, _ in query = ""; sideQuestionRecipient = nil; selectedShelf = nil; selectionCoordinator.reset(); projectIntent = UUID(); projectRoute = nil }
        .onChange(of: computer, initial: true) { _, hostId in hydratePinnedDisclosure(for: hostId) }
        .onChange(of: model.sessionId, initial: true) { _, next in
            if next == nil {
                if selectedShelf != nil { selectedShelf = nil }
                selectionCoordinator.reset()
            } else {
                selectionCoordinator.noteSelectionActivated()
                if width == .compact && !model.workItemsShown && column != .detail {
                    column = .detail
                }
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
        .onChange(of: usesCompactWorkStack) { _, covered in
            // A search field left focused under the board would keep the keyboard up and take the typing.
            if covered { PhoneKeyboard.dismiss() }
            column = opensCompactDetail ? .detail : .sidebar
        }
        .onChange(of: model.agentProjectReturn, initial: true) { previous, route in
            guard !usesCompactWorkStack else { return }
            if route != nil { column = .detail }
            else if previous != nil, model.sessionId == nil, model.newSessionDraft == nil { column = .sidebar }
        }
        .onChange(of: model.reviewTarget, initial: true) { old, next in
            guard !usesCompactWorkStack else { return }
            if next != nil { column = .detail }
            else if old != nil, model.sessionId == nil, model.newSessionDraft == nil { column = .sidebar }
        }
        .onChange(of: model.newSessionDraft, initial: true) { old, next in
            guard !usesCompactWorkStack else { return }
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
            if model.workItemsShown, !usesCompactWorkStack { column = (id == nil && model.boardSessionId == nil) ? .sidebar : .detail }
        }
        .onChange(of: model.boardSessionId, initial: true) { _, sid in
            if model.workItemsShown, !usesCompactWorkStack { column = (sid == nil && model.workItemId == nil) ? .sidebar : .detail }
        }
        .onChange(of: model.offersWorkItems) { _, supported in if !supported { model.resetWorkItems() } }
        .onChange(of: width) { _, now in
            selectionCoordinator.reset()
            if now == .compact, !usesCompactWorkStack, retainsCompactDetail || model.newSessionDraft != nil { column = .detail }
        }
        .onChange(of: column) { _, now in
            if width == .compact, !usesCompactWorkStack, now == .sidebar {
                if retainsCompactDetail {
                    // The split view can report its sidebar during an inner pop or a resize.
                    column = .detail
                } else if model.newSessionDraft != nil, Date() < newSessionTransitionGuard {
                    // Clearing List(selection:) when opening /new from a session can transiently report `.sidebar`.
                    column = .detail
                }
            }
        }
        // Keep cold-connect quiet timers above mode switches (sidebar / fullWidthBoard) so switching layouts never resets them.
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
        .modifier(SessionDialogs())
        #if LATCH_SCREENS
        .onAppear { if model.staged, !ScreensStage.query.isEmpty { query = ScreensStage.query } }
        .task(id: model.staged) { stageInbox() }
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

    private var splitView: some View {
        NavigationSplitView(columnVisibility: $visibility, preferredCompactColumn: $column) {
            sidebar(covered: usesCompactWorkStack)
        } detail: {
            if model.workItemsShown && model.offersWorkItems && !usesCompactWorkStack {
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

    private var fullWidthBoard: some View {
        let surface = homeSurface(hasVisibleRows: hasActiveCodeRows(board: true, others: []), allowSplitSuppression: false)
        return WorkItemList(disclosure: $disclosure, forceColumns: true)
            .safeAreaInset(edge: .top, spacing: 0) {
                codeViewSwitcher
            }
            .navigationTitle("项目")
            .navigationBarTitleDisplayMode(.inline)
            .modifier(HiddenBarTitle(hidden: model.hosts.count > 1))
            .toolbar {
                if model.hosts.count > 1 {
                    ToolbarItem(placement: .topBarLeading) {
                        ComputerMenu(activity: surface.navActivity).disabled(model.busy || model.verifying)
                    }
                } else {
                    HomeLeadingActivityItem(activity: surface.navActivity)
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
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 6) {
                    HomeConnectionDock(card: surface.dockCard)
                    PendingWritesBar()
                    ControlPendingBar()
                }
                .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: surface.dockCard)
            }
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

    #if LATCH_SCREENS
    private func stageInbox() {
        guard model.staged else { return }
        if ScreensStage.creating { model.openNewSession() }
        if ScreensStage.scene == "project-start" {
            let destination = PhoneStart.Destination(workspaceId: "latch")
            let choice = destination.choice(model.snapshot["catalog"])
            model.openNewSession(choice: choice, prompt: "核对项目改动")
        } else if ScreensStage.scene.hasPrefix("project-desk") {
            projectRoute = PhoneProjectRoute(id: "latch", host: model.generation, window: model.privateSnapshot.epoch, scope: "all")
        }
    }
    #endif

    /** `covered`: the split view's own list while the phone's board is above it, kept as the session list and inert. */
    private func sidebar(covered: Bool) -> some View {
        let work = model.workItemsShown && !covered
        let board = work && model.offersWorkItems
        let others = board ? [] : model.otherComputerGroups
        let surface = homeSurface(hasVisibleRows: hasActiveCodeRows(board: board, others: others))
        let title = model.offersWorkItems ? "项目" : "会话"
        return Group {
            if board {
                WorkItemList(
                    disclosure: $disclosure,
                    onToggleColumns: width == .regular ? { ipadBoardColumns = true } : nil
                )
            }
            else { sessionList(others: others) }
        }
        // The bar holds only the computer and the actions; 会话 | 看板 gets a full-width row under it, so a long
        // computer name never squeezes the switch.
        .safeAreaInset(edge: .top, spacing: 0) {
            codeViewSwitcher
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(HiddenBarTitle(hidden: model.hosts.count > 1))
        .toolbar {
            if model.hosts.count > 1 {
                ToolbarItem(placement: .topBarLeading) {
                    ComputerMenu(activity: surface.navActivity).disabled(model.busy || model.verifying)
                }
            } else {
                HomeLeadingActivityItem(activity: surface.navActivity)
            }
            // 额度与用量 beside the session list, tinted when a subscription is nearly or wholly used.
            if !work && !model.snapshot["catalog"]["harnesses"].array.isEmpty {
                ToolbarItem(placement: .topBarTrailing) { UsageToolbarButton() }
            }
            ToolbarItem(placement: .topBarTrailing) { PhoneNotificationBellButton(presents: !covered) }
            if !work || model.offersWorkCreation {
                ToolbarItem(placement: .topBarTrailing) {
                    if !work {
                        // Offline or recovering over Relay still answers a tap, with why, rather than going grey without a word.
                        let blockedWords = PhoneReconnectCopy.actionBlocked(
                            action: "新建会话", restoring: model.restoringTransport, offline: model.offline, computer: model.currentComputerName
                        )
                        Button("新会话", systemImage: "square.and.pencil") {
                            if model.transportReady { model.openNewSession() } else { model.notifyTransportBlocked(blockedWords) }
                        }.labelStyle(.iconOnly).opacity(model.transportReady ? 1 : 0.45)
                            .accessibilityHint(model.transportReady ? "" : blockedWords)
                            .keyboardShortcut(covered ? nil : KeyboardShortcut("n", modifiers: .command))
                    } else if model.offersWorkCreation {
                        Button("新建待办", systemImage: "plus") {
                            Task { creatingWorkItem = await model.prepareWorkCreation() }
                        }.labelStyle(.iconOnly).disabled(model.busy || model.verifying || !model.pending.isEmpty)
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 6) {
                HomeConnectionDock(card: surface.dockCard)
                PendingWritesBar()
                ControlPendingBar()
            }
            .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: surface.dockCard)
        }
        // Collapsing the iPad sidebar must not restore the tab bar over the review's title.
        .background {
            if width == .compact && !covered { Color.clear.syncTabBar(hidden: false) }
        }
        .background(
            PhoneCompactSidebarAppearanceBridge(coordinator: covered ? nil : selectionCoordinator) { returnedAfterHide in
                guard !usesCompactWorkStack else { return }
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
                if usesCompactWorkStack {
                    // The board's stack mounts the open session; a second page for it here would act on it too.
                    PhoneTheme.canvas.ignoresSafeArea()
                } else if let id = model.sessionId {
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

    private func openProject(_ project: PhoneProject) {
        let intent = UUID(), host = model.generation
        projectIntent = intent
        Task { @MainActor in
            @MainActor func current() -> Bool {
                host == model.generation && intent == projectIntent && model.tab == .code && !model.workItemsShown
                    && model.transportReady && projectRoute == nil
            }
            guard current() else { return }
            do {
                if !model.hasContentWindow || !model.privateSnapshot.confirmed {
                    try await model.ensureVerified(whileCurrent: current)
                    guard current(), await model.refresh() else { return }
                }
                guard current(), model.hasContentWindow, model.privateSnapshot.confirmed,
                      model.projectDirectory[project.id] != nil else { return }
                projectRoute = PhoneProjectRoute(id: project.id, host: host, window: model.privateSnapshot.epoch,
                                                 scope: model.snapshot["device"]["dataScope"].string)
            } catch {
                if current(), !model.wentAway(error), (error as? NativeFailure) != .declined { model.report(error) }
            }
        }
    }

    @ViewBuilder private var pinnedProjects: some View {
        if !filtering, !model.showArchived, model.projectPinWindow != nil, let pins = model.projectPins, !pins.ids.isEmpty {
            let visible = pins.available(in: model.projectDirectory)
            if !visible.isEmpty {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(visible) { project in
                                let name = PhoneConversation.visible(project.name)
                                Button { openProject(project) } label: {
                                    Label(name, systemImage: "pin.fill")
                                }
                                .buttonStyle(PhoneChipStyle()).disabled(!model.transportReady || model.verifying)
                                .accessibilityLabel("打开置顶项目 " + name)
                                .accessibilityIdentifier("project.pinned." + project.id)
                            }
                        }
                    }.plainRow()
                } header: { ShelfHeader(label: "置顶项目", count: visible.count) }
            }
        }
    }

    private func sessionList(others: [PhoneComputerGroup]) -> some View {
        // Memoized per-snapshot derivations so high-frequency streaming ticks avoid O(N²) array scans.
        let derived = model.inboxDerived()
        let list = model.shelfList(query: query, archived: model.showArchived)
        let shelves = list.shelves, otherProjects = list.otherProjects
        let projectByShelf = model.showArchived ? [:] : model.projectDirectory.byShelf
        let orderedTags = visibleRowTags(shelves)
        let orderedIds = orderedTags.map(\.session)
        let activeTag = activeRowTag(in: shelves)
        let selectionBinding = listSelection(shelves: shelves)
        let now = Date()
        let hostClockOffset = model.hostClockOffset
        let frozenWords = frozen ? (model.lastConfirmed.map { "上次确认 " + PhoneTime.message($0) } ?? "状态未更新") : nil
        let splitSidebar = width != .compact
        let prefetchTrigger = "\(computer)|\(model.hasContentWindow)|\(model.projectListConfirmed)|\(model.sessionId == nil)|\(model.snapshot["revision"].integer ?? 0)|\(usesCompactWorkStack)"
        let approvals = derived.listedApprovals
        let awaitingReturn = derived.awaitingReturn
        let archivedCount = derived.archivedCount
        let searching = PhoneSearch.query(query) != nil && model.canSearchContent && !model.showArchived
        let hasVisibleSessionRows = !shelves.isEmpty || !otherProjects.isEmpty || searching || model.showArchived || filtering
            || !others.isEmpty || model.workItems.contains { $0.group == .attention }
        let surface = homeSurface(hasVisibleRows: hasVisibleSessionRows)
        let recoveringEmptyList = !hasVisibleSessionRows && model.connected && !model.snapshot["tasksComplete"].bool && model.recoveringInitialList
        let incompleteEmptyList = !hasVisibleSessionRows && model.connected && !model.snapshot["tasksComplete"].bool && !model.recoveringInitialList
        // A Code space with nothing at all draws its waiting/empty states in the exact same centered overlay, so cold connect -> syncing -> empty never jumps.
        let firstUse = !hasVisibleSessionRows && !showsConnectionStatus
            && model.connected && model.snapshot["tasksComplete"].bool && archivedCount == 0
        return List(selection: selectionBinding) {
            InboxSearchField(query: $query, prompt: model.showArchived ? "搜索已归档的会话" : "搜索会话或项目", identifier: "inbox.search").plainRow()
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
            let listedOthers = model.showArchived || filtering ? [] : others
            if !listedOthers.isEmpty, shelves.first?.id != "waiting" { OtherComputersSection(groups: listedOthers) }
            let waitingItems = model.showArchived || filtering ? 0 : model.workItems.filter { $0.group == .attention }.count
            if waitingItems > 0 && shelves.first?.id != "waiting" {
                Section { workWaitingLink(count: waitingItems).plainRow() } header: { ShelfHeader(label: "等你处理", count: nil) }
            }
            if shelves.first?.id != "waiting" { pinnedProjects }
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
                            collapsedSummary: collapsedSummary,
                            openProject: projectByShelf[shelf.id].map { project in { openProject(project) } },
                            projectId: projectByShelf[shelf.id]?.id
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
                                    prefetchVisibleRows(orderedIds)
                                }
                                .onDisappear { visibleTracker.disappeared(row.id) }
                        }
                    }
                }
                if shelf.id == "waiting" {
                    if !listedOthers.isEmpty { OtherComputersSection(groups: listedOthers) }
                    pinnedProjects
                }
            }
            if shelves.isEmpty && otherProjects.isEmpty && !searching && !showsConnectionStatus && !firstUse && !recoveringEmptyList && !incompleteEmptyList {
                emptyState.plainRow()
            }
            if !otherProjects.isEmpty {
                Section {
                    ForEach(otherProjects) { project in
                        HStack(spacing: 4) {
                            Button { openProject(project) } label: {
                                Label(PhoneConversation.visible(project.name), systemImage: "folder")
                                    .font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                                .disabled(!model.transportReady || model.verifying)
                                .accessibilityLabel("打开项目 " + PhoneConversation.visible(project.name))
                                .accessibilityIdentifier("project.open." + project.id)
                            ProjectPinButton(id: project.id, title: PhoneConversation.visible(project.name))
                        }.plainRow()
                    }
                } header: { ShelfHeader(label: shelves.isEmpty ? "项目" : "其他项目", count: otherProjects.count) }
            }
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
            } else if surface.centeredColdConnect {
                PhoneWaitingState(
                    title: "正在连接 \(model.currentComputerName)",
                    slowHint: "连接电脑耗时较长",
                    slowAction: ("立即重试", { model.retryConnection() }),
                    immediate: model.retryInitiated
                )
            } else if recoveringEmptyList {
                PhoneWaitingState(
                    title: "正在读取会话列表",
                    slowHint: "读取会话列表耗时较长",
                    slowAction: ("刷新会话", { Task { await model.refreshInbox() } })
                )
            } else if incompleteEmptyList {
                PhoneStateView(
                    title: "会话列表尚未完整",
                    symbol: "arrow.clockwise",
                    action: ("刷新会话", { Task { await model.refreshInbox() } })
                )
            }
        }
        .refreshable { await model.refreshInbox() }
        .sensoryFeedback(.selection, trigger: swiped)
        .onChange(of: prefetchTrigger, initial: true) { _, _ in prefetchVisibleRows(orderedIds) }
        .background {
            // ⌘1…⌘9 open the list's first nine sessions as drawn, folded groups left out.
            let tags = Array(orderedTags.prefix(9))
            ForEach(Array(tags.enumerated()), id: \.offset) { index, tag in
                PhoneKeyCommand(title: "打开第 \(index + 1) 个会话", key: KeyEquivalent(Character(String(index + 1))), enabled: !usesCompactWorkStack) {
                    selectionBinding.wrappedValue = tag
                }
            }
        }
    }

    /** Rows still come and go in the list under the phone's board; only a list being read warms its sessions. */
    private func prefetchVisibleRows(_ orderedIds: [String]) {
        guard !usesCompactWorkStack else { return }
        model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: orderedIds))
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
                PhoneWaitingState(title: "正在读取会话列表", fill: false)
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
        }.font(.subheadline).phoneSearchField()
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
            Image(systemName: back ? "chevron.backward" : "archivebox").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
            Text("已归档").font(.subheadline).foregroundStyle(back ? PhoneTheme.ink : PhoneTheme.ink2)
            Text("\(count)").font(.caption).foregroundStyle(PhoneTheme.faint)
        }
    }
}

private struct ProjectPinButton: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    let title: String

    var body: some View {
        if model.projectPinWindow != nil, let pins = model.projectPins {
            let pinned = pins.ids.contains(id)
            Button { Task { await model.changeProjectPin(id) } } label: {
                Image(systemName: pinned ? "pin.fill" : "pin")
                    .font(PhoneIcon.leading).foregroundStyle(pinned ? PhoneTheme.ink : PhoneTheme.muted)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.buttonStyle(.plain)
                .accessibilityLabel((pinned ? "取消置顶项目 " : "置顶项目 ") + title)
                .accessibilityIdentifier("project.pin." + id)
                .disabled(!model.transportReady || model.projectPinWrite != nil)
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
    var topInset: CGFloat = 10
    var bottomDivider = false
    var openProject: (() -> Void)? = nil
    var projectId: String? = nil
    let toggle: () -> Void

    var body: some View {
        // A group's title is a quiet line, not a card: the rows are what is read.
        let summaryPart = collapsed ? collapsedSummary.map { "，\($0.words)" } ?? "" : ""
        let label = HStack(spacing: 7) {
            if let symbol { Image(systemName: symbol).font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted) }
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(titleColor).lineLimit(2)
            if collapsed, let summary = collapsedSummary {
                collapsedMarkView(summary.mark)
                    .accessibilityHidden(true)
            }
            Text(count, format: .number).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
            Spacer(minLength: 4)
            if !filtering && openProject == nil {
                Image(systemName: "chevron.down")
                    .font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted).frame(width: 12)
                    .rotationEffect(.degrees(collapsed ? (layoutDirection == .rightToLeft ? 90 : -90) : 0))
            }
        }.padding(.horizontal, 4).frame(minHeight: 44).contentShape(Rectangle())
        Group {
            if let openProject {
                HStack(spacing: 0) {
                    if !filtering {
                        Button { withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { toggle() } } label: {
                            Image(systemName: "chevron.down").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                                .rotationEffect(.degrees(collapsed ? (layoutDirection == .rightToLeft ? 90 : -90) : 0))
                                .frame(width: 44, height: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                            .accessibilityIdentifier(identifier)
                            .accessibilityLabel((collapsed ? "展开" : "折叠") + title)
                            .accessibilityValue("\(count) 个\(noun)\(summaryPart)")
                    }
                    Button(action: openProject) { label }
                        .buttonStyle(.plain)
                        .accessibilityLabel("打开项目 " + title)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier(identifier + ".open")
                    if let projectId { ProjectPinButton(id: projectId, title: title) }
                }
            } else if filtering {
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
        .overlay(alignment: .bottom) {
            if bottomDivider {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
            }
        }
        .listRowInsets(EdgeInsets(top: topInset, leading: 16, bottom: 0, trailing: 16))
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

/** Subtle fixed-frame navigation activity dot/spinner so transient connecting or list sync never shifts rows or titles. */
struct HomeNavActivityIndicator: View {
    let activity: PhoneHomeConnectionSurface.NavActivity
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let tint = activity == .reconnecting ? PhoneTheme.amber : PhoneTheme.muted
        Group {
            if activity != .none {
                if reduceMotion {
                    Circle()
                        .fill(tint)
                        .frame(width: 7, height: 7)
                        .transition(.opacity)
                } else {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(tint)
                        .scaleEffect(0.85)
                        .transition(.opacity)
                }
            }
        }
        .frame(width: 16, height: 16)
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: activity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityWords)
        .accessibilityHidden(activity == .none)
    }

    private var accessibilityWords: String {
        switch activity {
        case .none: ""
        case .connecting: "正在连接电脑"
        case .syncingList: "正在同步列表"
        case .reconnecting: "正在重新连接"
        }
    }
}

/** Leading toolbar activity item for single-computer home tabs (`Code`, `看板`, `我的 Agent`, `应用`). */
struct HomeLeadingActivityItem: ToolbarContent {
    let activity: PhoneHomeConnectionSurface.NavActivity

    var body: some ToolbarContent {
        if activity != .none {
            if #available(iOS 26, *) {
                ToolbarItem(placement: .topBarLeading) {
                    HomeNavActivityIndicator(activity: activity)
                }
                .sharedBackgroundVisibility(.hidden)
            } else {
                ToolbarItem(placement: .topBarLeading) {
                    HomeNavActivityIndicator(activity: activity)
                }
            }
        }
    }
}

/**
 * Floating bottom connection and recovery dock shared across home tabs (`Code`, `看板`, `我的 Agent`, `应用`).
 * Mounted in `.safeAreaInset(edge: .bottom)` so top search bars, shelves, and session rows stay anchored with 0 pt jump,
 * and retrying from offline updates the card in place instead of collapsing height and bouncing back.
 */
struct HomeConnectionDock: View {
    let card: PhoneHomeConnectionSurface.DockCard
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /** What the computer's verified address book says of its ways in, read once when offline. */
    @State private var ways: (hasRelay: Bool, noBook: Bool)?

    private var waysHostId: String? {
        (model.offline || model.retryingFromOffline) ? model.selectedHost?.id : nil
    }

    var body: some View {
        Group {
            switch card {
            case .none:
                EmptyView()
            case .hostNotice:
                if let notice = model.hostNotice {
                    hostNoticeCard(notice: notice)
                        .dockShell()
                        .transition(PhoneMotion.rise(reduce: reduceMotion))
                }
            case let .offline(retrying):
                offlineCard(retrying: retrying)
                    .dockShell()
                    .transition(PhoneMotion.rise(reduce: reduceMotion))
            case .reconnecting:
                reconnectingCard
                    .dockShell()
                    .transition(PhoneMotion.rise(reduce: reduceMotion))
            case .slowConnecting:
                slowConnectingCard
                    .dockShell()
                    .transition(PhoneMotion.rise(reduce: reduceMotion))
            }
        }
        .onChange(of: waysHostId, initial: true) { _, id in
            // Only what the verified book says, checked once rather than at every redraw: no book, no claim about its ways in.
            guard let id, let host = model.hosts.first(where: { $0.id == id }) ?? model.selectedHost else { ways = nil; return }
            #if LATCH_SCREENS
            if model.staged, let stagedWays = model.stagedHostWays {
                ways = (hasRelay: stagedWays.relayCount > 0, noBook: false)
                return
            }
            #endif
            if host.device.currentAddressBook() != nil {
                ways = (hasRelay: model.hasConfiguredRelay(for: host), noBook: false)
            } else {
                ways = (hasRelay: false, noBook: true)
            }
        }
    }

    private var opaqueSurface: Color {
        PhoneTheme.pop
    }

    private func cardSurface(amberTint: Bool, amberBorder: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
        let border: Color = amberBorder
            ? PhoneTheme.amber.opacity(colorScheme == .dark ? (amberTint ? 0.36 : 0.28) : (amberTint ? 0.24 : 0.20))
            : PhoneTheme.floatLine
        return ZStack {
            shape.fill(opaqueSurface)
            if amberTint {
                shape.fill(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.06 : 0.04))
            }
        }
        .phoneLift(.control)
        .overlay { shape.strokeBorder(border, lineWidth: PhoneSurface.border) }
    }

    private func leadingBadge(amber: Bool, spinning: Bool, symbol: String? = nil) -> some View {
        ZStack {
            Circle().fill(amber
                ? PhoneTheme.amber.opacity(colorScheme == .dark ? 0.18 : 0.11)
                : PhoneTheme.sunken)
            if spinning {
                ProgressView().controlSize(.small).tint(amber ? PhoneTheme.amber : PhoneTheme.muted)
            } else if let symbol {
                Image(systemName: symbol)
                    .scaledFont(12, weight: .semibold, relativeTo: .footnote)
                    .foregroundStyle(amber ? PhoneTheme.amberIcon : PhoneTheme.muted)
            }
        }
        .frame(width: 26, height: 26)
        .accessibilityHidden(true)
    }

    private func dockRetryButton(title: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(PhoneChipStyle())
            .disabled(disabled)
    }

    private func offlineCard(retrying: Bool) -> some View {
        let host = model.selectedHost
        let name = host.map(model.computerName) ?? "Mac"
        let hasRelay = ways?.hasRelay == true
        let noRelay = ways?.noBook == false && !hasRelay
        let mode = host.map { model.connectionMode(for: $0.id).effective(hasRelay: hasRelay) } ?? .auto
        let busy = retrying || model.busy
        return HStack(spacing: 10) {
            leadingBadge(amber: true, spinning: retrying, symbol: "wifi.slash")
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(retrying ? "正在重连 \(name)…" : "\(name) 不在线")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    if mode != .auto {
                        Text(mode.shortLabel)
                            .phoneMark()
                    }
                }
                if !retrying, let reason = model.offlineReason(hasRelay: !noRelay) {
                    Text(reason).font(.caption).foregroundStyle(PhoneTheme.muted)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                } else if retrying {
                    Text("正在同时尝试可用路径…").font(.caption).foregroundStyle(PhoneTheme.muted)
                } else if let at = model.lastConfirmed {
                    Text("上次在线 " + PhoneTime.message(at)).font(.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !retrying {
                dockRetryButton(title: "重试", disabled: busy) {
                    model.retryConnection()
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background { cardSurface(amberTint: false, amberBorder: true) }
    }

    private var reconnectingCard: some View {
        HStack(spacing: 10) {
            leadingBadge(amber: true, spinning: true)
            Text("正在重连 \(model.currentComputerName)…")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(PhoneTheme.ink)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .frame(maxWidth: .infinity, alignment: .leading)
            dockRetryButton(title: "重试", disabled: model.busy) {
                model.retryConnection()
            }
            .accessibilityLabel("重试连接")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
        .background { cardSurface(amberTint: true, amberBorder: true) }
    }

    private var slowConnectingCard: some View {
        HStack(spacing: 10) {
            leadingBadge(amber: false, spinning: true)
            VStack(alignment: .leading, spacing: 1) {
                Text(model.status.isEmpty ? "正在连接 \(model.currentComputerName)…" : model.status)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Text("当前显示本地缓存")
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            dockRetryButton(title: "重试", disabled: model.busy) {
                model.retryConnection()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background { cardSurface(amberTint: false, amberBorder: false) }
    }

    private func hostNoticeCard(notice: PhoneHostNotice) -> some View {
        let words = notice.words(computer: model.currentComputerName)
        let isPassive = notice.state == "sleeping" || notice.state == "stopped"
        let symbol: String? = notice.state == "sleeping" ? "moon.fill" : notice.state == "stopped" ? "power" : nil
        return HStack(spacing: 10) {
            leadingBadge(amber: false, spinning: !isPassive, symbol: symbol)
            VStack(alignment: .leading, spacing: 1) {
                Text(PhoneConversation.visible(words.title))
                    .foregroundStyle(PhoneTheme.ink)
                    .scaledFont(14, weight: .medium)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Text(words.body)
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            }
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(minHeight: 52)
        .background { cardSurface(amberTint: false, amberBorder: false) }
        .accessibilityElement(children: .combine)
    }
}

private extension View {
    func dockShell() -> some View {
        frame(maxWidth: 460)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity)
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
                            if let going = PhoneBackgroundWork.atRest(task, status: status) {
                                Image(systemName: PhoneBackgroundWork.Kind.task.symbol).font(.caption).foregroundStyle(PhoneTheme.muted)
                                    .accessibilityLabel(PhoneBackgroundWork.words(going))
                            }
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
 * conversation it belongs to. Always rendered on an opaque elevated card so it never bleeds over scrolled list rows.
 */
struct PendingWritesBar: View {
    @EnvironmentObject private var model: PhoneModel
    @State private var checked: String?
    @State private var abandoningWork: NativePendingWrite?
    @State private var abandoningUnknown: NativePendingWrite?

    var body: some View {
        let items = model.writesAwaitingConfirmation
        if checked != nil || !items.isEmpty {
            VStack(spacing: 6) {
                if let checked {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PhoneTheme.muted)
                            .accessibilityHidden(true)
                        Text(checked)
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        Button { self.checked = nil } label: {
                            ZStack {
                                Circle().fill(PhoneTheme.sunken)
                                Image(systemName: "xmark")
                                    .scaledFont(10, weight: .bold, relativeTo: .caption2)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            .frame(width: 24, height: 24)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                            // The target reaches into the card's padding, so the row keeps its height.
                            .padding(-8)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("关闭提示")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background {
                        let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                        shape.fill(PhoneTheme.pop).phoneLift(.control)
                            .overlay { shape.strokeBorder(PhoneTheme.floatLine, lineWidth: PhoneSurface.border) }
                    }
                    .task(id: checked) {
                        try? await Task.sleep(for: .seconds(6))
                        if !Task.isCancelled { self.checked = nil }
                    }
                }
                ForEach(items, id: \.requestId) { pending in
                    PendingWriteCard(title: pendingTitle(pending), detail: pendingDetail(pending)) {
                        pendingActions(pending)
                    }
                }
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity)
            .confirmationDialog(
                "放弃重试这次待办操作？",
                isPresented: Binding(get: { abandoningWork != nil }, set: { if !$0 { abandoningWork = nil } }),
                presenting: abandoningWork
            ) { request in
                Button("放弃重试", role: .destructive) { Task { await model.abandonWorkChange(request) } }
                Button("取消", role: .cancel) {}
            } message: { _ in Text("电脑可能已经处理。放弃重试不会撤回已经完成的操作。") }
            .confirmationDialog(
                "放弃等待这次提交？",
                isPresented: Binding(get: { abandoningUnknown != nil }, set: { if !$0 { abandoningUnknown = nil } }),
                presenting: abandoningUnknown
            ) { request in
                Button("放弃等待", role: .destructive) { Task { await model.abandonUnknownWrite(request) } }
                Button("取消", role: .cancel) {}
            } message: { _ in Text("只在这台设备上放下待确认状态，电脑可能已经收到并处理。放弃后请查看会话确认最新状态。") }
        }
    }

    private func pendingTitle(_ pending: NativePendingWrite) -> String {
        if PhoneSessionFollows.recognizes(pending) { return "会话跟进待确认" }
        return PhoneWorkChange(pending)?.pendingWords
            ?? PhoneReview.pendingWords(pending)
            ?? PhoneDelivery.pendingWords(pending)
            ?? PhoneFileEdit.pendingWords(pending)
            ?? PhoneHandoffs.pendingWords(pending)
            ?? PhoneAgentWrites.words(pending, proposals: model.proposals.all.flatMap { $0 })
    }

    private func pendingDetail(_ pending: NativePendingWrite) -> String {
        if !model.transportReady {
            if model.hasVisibleReconnectSurface {
                return "连上后可沿用原请求重试，不会重复执行"
            }
            return model.restoringTransport
                ? "正在恢复连接，连上后可沿用原请求重试"
                : "\(model.currentComputerName) 不在线，连上后可沿用原请求重试"
        }
        if case let .session(sid) = PhonePending.kind(pending), model.sessionId != sid {
            let summary = model.summary(of: sid)
            if let title = summary["title"].string, !title.isEmpty {
                return "会话「\(PhoneConversation.visible(title))」· 重试沿用原请求"
            }
        }
        return "未收到电脑回执，重试沿用原请求，不会重复执行"
    }

    private func hasDedicatedAbandon(_ pending: NativePendingWrite) -> Bool {
        if PhoneWorkChange(pending) != nil { return true }
        if PhoneHistory.isImport(pending) { return true }
        if PhoneAgentWrites.handles(pending) && !PhoneHelperCreate.isCreation(pending) { return true }
        if PhoneDelivery.isStage(pending) || PhoneFileEdit.pendingSave(pending) != nil { return true }
        if pending.teamRound != nil || PhoneQueueControl(pending) != nil || PhoneTeamControl(pending) != nil { return true }
        if PhonePending.prompt(pending) != nil, case .session = PhonePending.kind(pending) { return true }
        return false
    }

    @ViewBuilder private func pendingActions(_ pending: NativePendingWrite) -> some View {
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
            }
            .buttonStyle(PhoneChipStyle(.amber))
            .disabled(model.busy || !model.transportReady)
        }
        if model.sessionId == nil, case let .session(sid) = PhonePending.kind(pending),
           PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: sid) {
            Button("打开会话") { Task { await model.openSession(sid) } }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy)
        }
        if PhoneWorkChange(pending) != nil {
            Button("放弃重试") { abandoningWork = pending }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy)
        } else if PhoneHistory.isImport(pending) {
            Button("核对并放下") { Task { checked = await model.checkImportFromList(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy || !model.transportReady)
        } else if PhoneAgentWrites.handles(pending) && !PhoneHelperCreate.isCreation(pending) {
            Button("核对并放下") { Task { checked = await model.checkAgentWrite(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy || !model.transportReady)
        } else if PhoneDelivery.isStage(pending) || PhoneFileEdit.pendingSave(pending) != nil {
            Button("核对并放下") { Task { checked = await model.checkAndDrop(pending) ?? "没能核对，稍后再试" } }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy || !model.transportReady)
        }
        if pending.teamRound != nil || PhoneQueueControl(pending) != nil || PhoneTeamControl(pending) != nil {
            AbandonSessionWrite(pending: pending)
        }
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
            }
            .buttonStyle(PhoneChipStyle())
            .disabled(model.busy)
            InfoHint(text: PromptComposer.abandonHint)
        } else if !hasDedicatedAbandon(pending) {
            Button("放弃等待") { abandoningUnknown = pending }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy)
        }
    }
}

/** The computer menu: each computer's name, state and what waits there; choosing one switches to it. */
struct ComputerMenu: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    var activity: PhoneHomeConnectionSurface.NavActivity = .none
    var body: some View {
        let rows = model.computerRows
        Menu {
            ForEach(rows) { row in
                let pathSuffix: String? = row.selected && row.state == .online
                    ? model.activePathKind.map { $0 == .direct ? "局域网直连" : "经中继" }
                    : nil
                let subtitle = [row.line, pathSuffix].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                Button { Task { await model.switchComputer(row.host) } } label: {
                    if row.selected { Image(systemName: "checkmark") }
                    Text(row.name)
                    Text(subtitle)
                }.accessibilityLabel("\(row.name)，\(subtitle)")
            }
        } label: {
            HStack(spacing: 4) {
                // Capped without greedily expanding short names, leaving room for all three trailing Liquid Glass bar actions.
                Text(model.selectedHost.map(model.computerName) ?? "选择 Mac").lineLimit(1).truncationMode(.middle)
                    .cappedWidth(width == .compact ? 124 : 220)
                if activity != .none {
                    HomeNavActivityIndicator(activity: activity)
                }
                // Something waits on another computer that answers now: an amber dot, no number, as the tab bar's.
                if rows.contains(where: { !$0.selected && $0.state == .online && $0.waiting > 0 }) {
                    Circle().fill(PhoneTheme.amberIcon).frame(width: 6, height: 6).accessibilityLabel("其他电脑有等你处理")
                }
                Image(systemName: "chevron.down").font(PhoneIcon.mark)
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
                            PhoneNavigationLabel(systemImage: nil) { OtherRow(item: item, computer: group.name) }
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
