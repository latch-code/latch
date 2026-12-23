import LatchNativeCore
import SwiftUI

enum BoardDisplayMode: String {
    case list
    case columns
}

/**
 * Full native Kanban Board ("看板") in Code's second view:
 * - Shows all 3 PC card types (Agent Proposals, WorkItems with member session rows, and standalone Code/scheduled Sessions)
 * - Supports both Focused Status List (status pills + collapsible groups + swipe actions) and Horizontal Multi-Column Kanban Board
 * - Full workflow closure: create, start, edit, complete/reopen, delete, join/leave sessions, review/accept/dismiss proposals,
 *   set priority/tags/note, and attend settlements — all backed by memoized O(1) snapshot derivation.
 */
struct WorkItemList: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var disclosure: PhoneShelfDisclosure
    var forceColumns: Bool = false
    var onToggleColumns: (() -> Void)? = nil

    var body: some View {
        let board = model.boardSnapshot()
        WorkBoardSurface(
            disclosure: $disclosure,
            board: board,
            forceColumns: forceColumns,
            onToggleColumns: onToggleColumns
        )
        .id(model.selectedHost?.id)
    }
}

private struct WorkBoardSurface: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(PhoneFaceID.key) private var faceID = false
    @AppStorage("latch.ios.board.mode") private var storedMode = BoardDisplayMode.list.rawValue

    @Binding var disclosure: PhoneShelfDisclosure
    let board: PhoneBoardSnapshot
    let forceColumns: Bool
    let onToggleColumns: (() -> Void)?

    private var filter: PhoneBoardFilter {
        get { model.workBoardFilter }
        nonmutating set { model.workBoardFilter = newValue }
    }
    private var filterBinding: Binding<PhoneBoardFilter> {
        Binding(get: { model.workBoardFilter }, set: { model.workBoardFilter = $0 })
    }
    /** Nil means "全部" (all columns); non-nil focuses a single status column in list mode. */
    private var focusedGroup: PhoneWorkGroup? {
        get { model.workBoardFocusedGroup }
        nonmutating set {
            model.workBoardFocusInitialized = true
            model.workBoardFocusedGroup = newValue
        }
    }
    @State private var startingItem: (item: PhoneWorkItemSummary, stamp: PhoneWorkReadStamp)?
    @State private var editingItem: (item: PhoneWorkItemSummary, stamp: PhoneWorkReadStamp)?
    @State private var joiningItem: (item: PhoneWorkItemSummary, stamp: PhoneWorkReadStamp)?
    @State private var deletingItem: (item: PhoneWorkItemSummary, stamp: PhoneWorkReadStamp)?
    @State private var reviewingProposal: (proposal: PhoneWorkProposalSummary, stamp: PhoneWorkReadStamp)?
    @State private var joiningSession: (session: PhoneBoardSessionCard, stamp: PhoneWorkReadStamp)?
    @State private var editingSession: PhoneBoardSessionCard?
    @State private var actionError: String?
    @State private var swiped = 0
    @State private var showsFilterChips = false
    @State private var showsUnlockRow = false
    /** Turns when an option leaves the filter menu with the connection it was read on. */
    @State private var withdrawnOptions = 0

    private var mode: BoardDisplayMode {
        if forceColumns { return .columns }
        return BoardDisplayMode(rawValue: storedMode) ?? .list
    }

    private var activeSelection: Binding<String?> {
        Binding(get: { model.workItemId ?? model.boardSessionId }, set: { next in
            guard let next else { return }
            if board.itemsById[next] != nil { model.selectWorkItem(next) }
            else if PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: next) { model.selectBoardSession(next) }
        })
    }

    var body: some View {
        let now = model.hostNow()
        let counts = board.counts(now: now, includeAllDone: filter.showAllDone)
        let filtered = board.filtered(by: filter, now: now)
        let activeTotal = (counts[.attention] ?? 0) + (counts[.running] ?? 0) + (counts[.todo] ?? 0) + (counts[.deliver] ?? 0)

        VStack(spacing: 0) {
            boardControls(counts: counts, filtered: filtered)
            if let actionError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(PhoneTheme.amber)
                    Text(actionError).font(.caption).foregroundStyle(PhoneTheme.ink).lineLimit(2)
                    Spacer(minLength: 4)
                    Button { showActionError(nil) } label: {
                        let reach = EdgeInsets(top: 18, leading: 21, bottom: 18, trailing: 14)
                        Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                            .padding(reach).contentShape(Rectangle())
                            .padding(EdgeInsets(top: -reach.top, leading: -reach.leading, bottom: -reach.bottom, trailing: -reach.trailing))
                    }.buttonStyle(.plain)
                }
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(PhoneTheme.sunken)
                // The close button reaches past the row, over the list drawn after it.
                .zIndex(1)
            }
            if mode == .columns {
                columnsView(filtered: filtered, now: now)
            } else {
                listView(filtered: filtered, counts: counts, activeTotal: activeTotal, now: now)
            }
        }
        .background(PhoneTheme.canvas)
        .sensoryFeedback(.selection, trigger: swiped)
        .onChange(of: board.projects) { before, available in
            model.workBoardFilter.projects.formIntersection(available)
            closeFilterMenu(ifWithdrawn: before, from: available)
        }
        .onChange(of: board.tags) { before, available in
            model.workBoardFilter.tags.formIntersection(available)
            closeFilterMenu(ifWithdrawn: before, from: available)
        }
        .onChange(of: filter.activeFacetCount > 0, initial: true) { before, now in follow($showsFilterChips, from: before, to: now) }
        .onChange(of: unlockRowNeeded, initial: true) { before, now in follow($showsUnlockRow, from: before, to: now) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            model.workBoardFilter.clearAll(); model.workBoardFocusedGroup = nil; model.workBoardFocusInitialized = false
            startingItem = nil; editingItem = nil; joiningItem = nil; deletingItem = nil
            reviewingProposal = nil; joiningSession = nil; editingSession = nil; actionError = nil
        }
        .onChange(of: model.hasContentWindow) { _, open in
            if !open {
                startingItem = nil; editingItem = nil; joiningItem = nil; deletingItem = nil
                reviewingProposal = nil; joiningSession = nil; editingSession = nil; actionError = nil
            }
        }
        .task(id: prefetchKey(filtered)) {
            let ids = topPrefetchIds(filtered)
            if !ids.isEmpty { model.prefetchWorkItems(ids) }
        }
        .sheet(isPresented: Binding(get: { startingItem != nil }, set: { if !$0 { startingItem = nil } })) {
            if let target = startingItem, target.stamp == model.boardListStamp {
                WorkItemStartSheet(item: target.item, stamp: target.stamp) { sessionId in
                    model.selectBoardSession(sessionId)
                }
                .presentationDetents([.large])
            }
        }
        .sheet(isPresented: Binding(get: { editingItem != nil }, set: { if !$0 { editingItem = nil } })) {
            if let target = editingItem, target.stamp == model.boardListStamp {
                WorkItemEditSheet(item: target.item, initialPrompt: nil, stamp: target.stamp, existingTags: board.tags)
                    .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: Binding(get: { joiningItem != nil }, set: { if !$0 { joiningItem = nil } })) {
            if let target = joiningItem, target.stamp == model.boardListStamp {
                WorkJoinSessionSheet(item: target.item, stamp: target.stamp)
                    .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: Binding(get: { reviewingProposal != nil }, set: { if !$0 { reviewingProposal = nil } })) {
            if let target = reviewingProposal, target.stamp == model.boardListStamp {
                WorkProposalReviewSheet(proposal: target.proposal, stamp: target.stamp) { acceptedIds in
                    if acceptedIds.count == 1, let only = acceptedIds.first {
                        model.selectWorkItem(only)
                    }
                }
                .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: Binding(get: { joiningSession != nil }, set: { if !$0 { joiningSession = nil } })) {
            if let target = joiningSession, target.stamp == model.boardListStamp {
                SessionJoinWorkItemSheet(session: target.session, stamp: target.stamp)
                    .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: Binding(get: { editingSession != nil }, set: { if !$0 { editingSession = nil } })) {
            if let target = editingSession {
                SessionBoardMetaSheet(session: target, existingTags: board.tags)
                    .presentationDetents([.medium, .large])
            }
        }
        .confirmationDialog(
            deletingItem.map { "删除待办「\($0.item.title)」？" } ?? "删除待办？",
            isPresented: Binding(get: { deletingItem != nil }, set: { if !$0 { deletingItem = nil } }),
            titleVisibility: .visible,
            presenting: deletingItem
        ) { target in
            Button("删除待办", role: .destructive) {
                Task { await performBoardWrite(.delete(item: target.item.id, revision: target.item.revision), stamp: target.stamp) }
            }
            Button("取消", role: .cancel) {}
        } message: { target in
            if target.item.sessionIds.isEmpty {
                Text("删除后无法恢复。")
            } else {
                Text("它的 \(target.item.sessionIds.count) 个关联会话将保留。")
            }
        }
    }

    /**
     * These flags can turn in the same update that withdraws Host content. Following them in the next one animates the row
     * alone: the content is already gone, and neither it nor the cards take part in the motion.
     */
    private func follow(_ row: Binding<Bool>, from before: Bool, to now: Bool) {
        if before == now { row.wrappedValue = now }
        else { withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { row.wrappedValue = now } }
    }

    private func showActionError(_ words: String?) {
        guard actionError != words else { return }
        withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { actionError = words }
    }

    /** An open menu may keep drawing names it no longer has, so losing any to a dropped connection closes it. */
    private func closeFilterMenu<Option: Hashable>(ifWithdrawn before: [Option], from available: [Option]) {
        if !model.mayReadPrivateWork, !Set(before).isSubset(of: available) { withdrawnOptions += 1 }
    }

    // MARK: - Top Controls (Search, Multi-Facet Filter, Layout Switcher & Status Pills)

    private func boardControls(counts: [PhoneWorkGroup: Int], filtered: PhoneBoardFiltered) -> some View {
        VStack(spacing: 8) {
            let rowLayout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                : AnyLayout(HStackLayout(spacing: 8))
            rowLayout {
                InboxSearchField(query: filterBinding.query, prompt: "搜索看板", identifier: "work.search")
                HStack(spacing: 6) {
                    filterMenu
                    if !forceColumns {
                        Button {
                            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                                if let onToggleColumns {
                                    onToggleColumns()
                                } else {
                                    storedMode = (mode == .columns ? BoardDisplayMode.list : .columns).rawValue
                                }
                            }
                        } label: {
                            Image(systemName: mode == .columns ? "list.bullet" : "rectangle.split.3x1")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .frame(minWidth: 44, minHeight: 44)
                                .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(PhonePressStyle())
                        .accessibilityLabel(mode == .columns ? "切换为列表视图" : "切换为看板列视图")
                        .accessibilityIdentifier("work.layout")
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)

            if mode == .list {
                statusPillBar(counts: counts, totalAll: filtered.totalAll)
            }

            if showsFilterChips {
                activeFilterChips
            }
        }
        .padding(.bottom, 6)
        .background(PhoneTheme.canvas)
    }

    private var filterMenu: some View {
        let count = filter.activeFacetCount
        return Menu {
            if !board.projects.isEmpty {
                Menu("项目" + (filter.projects.isEmpty ? "" : " (\(filter.projects.count))")) {
                    Button { filter.projects = [] } label: {
                        if filter.projects.isEmpty { Label("全部项目", systemImage: "checkmark") } else { Text("全部项目") }
                    }
                    Divider()
                    ForEach(board.projects, id: \.self) { project in
                        Toggle(PhoneConversation.visible(board.name(of: project)), isOn: Binding(
                            get: { filter.projects.contains(project) },
                            set: { on in if on { filter.projects.insert(project) } else { filter.projects.remove(project) } }
                        ))
                    }
                }
            }
            Menu("优先级" + (filter.priorities.isEmpty ? "" : " (\(filter.priorities.count))")) {
                Button { filter.priorities = [] } label: {
                    if filter.priorities.isEmpty { Label("全部优先级", systemImage: "checkmark") } else { Text("全部优先级") }
                }
                Divider()
                ForEach(PhoneWorkPriority.allCases, id: \.self) { prio in
                    Toggle(prio.label, isOn: Binding(
                        get: { filter.priorities.contains(prio) },
                        set: { on in if on { filter.priorities.insert(prio) } else { filter.priorities.remove(prio) } }
                    ))
                }
            }
            if !board.tags.isEmpty {
                Menu("标签" + (filter.tags.isEmpty ? "" : " (\(filter.tags.count))")) {
                    Button { filter.tags = [] } label: {
                        if filter.tags.isEmpty { Label("全部标签", systemImage: "checkmark") } else { Text("全部标签") }
                    }
                    Divider()
                    ForEach(board.tags, id: \.self) { tag in
                        Toggle(PhoneConversation.visible(tag), isOn: Binding(
                            get: { filter.tags.contains(tag) },
                            set: { on in if on { filter.tags.insert(tag) } else { filter.tags.remove(tag) } }
                        ))
                    }
                }
            }
            if board.hasProposals || board.hasAgentItems {
                Menu("来源") {
                    ForEach(PhoneBoardFilter.Origin.allCases, id: \.self) { origin in
                        Button { filter.origin = origin } label: {
                            if filter.origin == origin { Label(origin.label, systemImage: "checkmark") } else { Text(origin.label) }
                        }
                    }
                }
            }
            if count > 0 {
                Divider()
                Button("清除全部筛选", role: .destructive) { filter.clearAll() }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "line.3.horizontal.decrease")
                Text(count == 0 ? "筛选" : "筛选 · \(count)").lineLimit(1)
            }
            .font(.subheadline)
            .foregroundStyle(count > 0 ? PhoneTheme.canvas : PhoneTheme.ink)
            .padding(.horizontal, 11).frame(minHeight: 44)
            .fixedSize(horizontal: true, vertical: false)
            .background(count > 0 ? PhoneTheme.ink : PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(PhonePressStyle())
        .menuActionDismissBehavior(.disabled)
        .id("\(model.privateSnapshot.epoch)|\(withdrawnOptions)")
        .accessibilityLabel("筛选看板")
        .accessibilityIdentifier("work.projects")
    }

    private func statusPillBar(counts: [PhoneWorkGroup: Int], totalAll: Int) -> some View {
        let pills: [(group: PhoneWorkGroup?, title: String, count: Int)] = [
            (nil, "全部", totalAll),
            (.attention, PhoneWorkGroup.attention.label, counts[.attention] ?? 0),
            (.running, PhoneWorkGroup.running.label, counts[.running] ?? 0),
            (.todo, PhoneWorkGroup.todo.label, counts[.todo] ?? 0),
            (.deliver, PhoneWorkGroup.deliver.label, counts[.deliver] ?? 0),
            (.done, PhoneWorkGroup.done.label, counts[.done] ?? 0),
        ]
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 7) {
                ForEach(pills, id: \.title) { pill in
                    let selected = focusedGroup == pill.group
                    let isAttentionHot = pill.group == .attention && pill.count > 0
                    Button {
                        withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                            focusedGroup = pill.group
                        }
                    } label: {
                        HStack(spacing: 5) {
                            if isAttentionHot && !selected {
                                Circle().fill(PhoneTheme.amber).frame(width: 6, height: 6)
                            }
                            ZStack {
                                Text(pill.title).font(.footnote.weight(.semibold)).opacity(0).accessibilityHidden(true)
                                Text(pill.title).font(.footnote.weight(selected ? .semibold : .medium))
                            }
                            if pill.count > 0 || pill.group == nil {
                                Text("\(pill.count)")
                                    .font(.caption2.monospacedDigit().weight(.medium))
                                    .foregroundStyle(selected ? PhoneTheme.canvas.opacity(0.8) : (isAttentionHot ? PhoneTheme.amber : PhoneTheme.muted))
                            }
                        }
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(selected ? PhoneTheme.canvas : (isAttentionHot ? PhoneTheme.amber : PhoneTheme.ink))
                        .padding(.horizontal, 11).frame(minHeight: 34)
                        .background(selected ? PhoneTheme.ink : PhoneTheme.bubble, in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 16)
        }
        // The scroll view clips touches to itself: it is as tall as the targets and takes the extra out of the spacing.
        .padding(.vertical, -2)
    }

    private var activeFilterChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(filter.projects), id: \.self) { proj in
                    removableChip(board.name(of: proj)) { filter.projects.remove(proj) }
                }
                ForEach(Array(filter.priorities), id: \.self) { prio in
                    removableChip(prio.label) { filter.priorities.remove(prio) }
                }
                ForEach(Array(filter.tags), id: \.self) { tag in
                    removableChip("#\(tag)") { filter.tags.remove(tag) }
                }
                if filter.origin != .all {
                    removableChip(filter.origin.label) { filter.origin = .all }
                }
                Button { filter.clearAll() } label: {
                    Text("清除")
                        .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                        .padding(.horizontal, 8)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PhonePressStyle())
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, -4)
    }

    private func removableChip(_ label: String, remove: @escaping () -> Void) -> some View {
        Button(action: remove) {
            HStack(spacing: 4) {
                Text(PhoneConversation.visible(label)).lineLimit(1)
                Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
            }
            .font(.caption).foregroundStyle(PhoneTheme.ink2)
            .padding(.horizontal, 9).padding(.vertical, 5)
            .background(PhoneTheme.sunken, in: Capsule())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(PhonePressStyle())
    }

    // MARK: - List View (Status-Focused or Grouped Feed)

    private func listView(filtered: PhoneBoardFiltered, counts: [PhoneWorkGroup: Int], activeTotal: Int, now: Date) -> some View {
        let displayOrder: [PhoneWorkGroup] = [.attention, .running, .todo, .deliver, .done]
        let isFiltering = filter.hasSearchOrFacet
        let shownCardsCount: Int = {
            if let focused = focusedGroup { return filtered.column(focused).cards.count }
            return filtered.totalShown
        }()

        return List(selection: activeSelection) {
            if let focused = focusedGroup {
                let col = filtered.column(focused)
                if col.cards.isEmpty {
                    emptyColumnState(group: focused, filtering: isFiltering)
                        .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
                } else {
                    ForEach(col.cards) { card in
                        listCardRow(card, now: now)
                    }
                    if col.hiddenOlderDone > 0 {
                        olderDoneRow(count: col.hiddenOlderDone)
                    }
                }
            } else {
                ForEach(displayOrder, id: \.self) { group in
                    let col = filtered.column(group)
                    if !col.cards.isEmpty || col.hiddenOlderDone > 0 {
                        listGroupSection(col, defaultCollapsed: group == .done && activeTotal > 0, filtering: isFiltering, now: now)
                    }
                }
                if !filtered.unknownGroupCards.isEmpty {
                    unknownSection(filtered.unknownGroupCards, filtering: isFiltering, now: now)
                }
                if shownCardsCount == 0 {
                    overallEmptyState(filtering: isFiltering)
                        .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
                }
            }

            if showsUnlockRow {
                unlockBanner
                    .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .tint(PhoneTheme.selectedRow)
        .background(PhoneTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await model.refreshInbox() }
    }

    @ViewBuilder
    private func listGroupSection(_ col: PhoneBoardColumn, defaultCollapsed: Bool, filtering: Bool, now: Date) -> some View {
        let key = "work.group." + col.group.rawValue
        let computer = model.selectedHost?.id ?? ""
        let toggled = disclosure.isCollapsed(key, computer: computer, filtering: false)
        let collapsed = !filtering && (defaultCollapsed ? !toggled : toggled)

        Section {
            FoldableListHeading(
                title: col.group.label,
                count: col.cards.count,
                noun: "项",
                collapsed: collapsed,
                filtering: filtering,
                identifier: key,
                symbol: col.group.symbol,
                titleColor: col.group == .attention ? PhoneTheme.amber : PhoneTheme.ink
            ) {
                disclosure.toggle(key, computer: computer)
            }
            if !collapsed {
                ForEach(col.cards) { card in
                    listCardRow(card, now: now)
                }
                if col.hiddenOlderDone > 0 {
                    olderDoneRow(count: col.hiddenOlderDone)
                }
            }
        }
    }

    @ViewBuilder
    private func unknownSection(_ cards: [PhoneBoardCard], filtering: Bool, now: Date) -> some View {
        let key = "work.group.unknown"
        let computer = model.selectedHost?.id ?? ""
        let collapsed = disclosure.isCollapsed(key, computer: computer, filtering: filtering)
        Section {
            FoldableListHeading(
                title: "状态未确认",
                count: cards.count,
                noun: "待办",
                collapsed: collapsed,
                filtering: filtering,
                identifier: key
            ) {
                disclosure.toggle(key, computer: computer)
            }
            if !collapsed {
                ForEach(cards) { card in
                    listCardRow(card, now: now)
                }
            }
        }
    }

    private func olderDoneRow(count: Int) -> some View {
        Button {
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                filter.showAllDone = true
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "clock.arrow.circlepath").font(.caption)
                Text("显示更早的 \(count) 条已结束")
                    .font(.subheadline)
            }
            .foregroundStyle(PhoneTheme.muted)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowSeparator(.hidden)
        .listRowBackground(PhoneTheme.canvas)
    }

    @ViewBuilder
    private func listCardRow(_ card: PhoneBoardCard, now: Date) -> some View {
        cardContent(card, now: now, inColumn: false)
            .tag(card.id)
            .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(PhoneTheme.canvas)
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                leadingSwipeActions(for: card)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                trailingSwipeActions(for: card)
            }
    }

    // MARK: - Horizontal Multi-Column Kanban Board (iPad Full Width + iPhone Paged Columns)

    private func columnsView(filtered: PhoneBoardFiltered, now: Date) -> some View {
        GeometryReader { proxy in
            let isRegular = width == .regular || proxy.size.width >= 680
            let colWidth: CGFloat = isRegular ? max(288, min(332, (proxy.size.width - 72) / 3.2)) : max(280, proxy.size.width - 44)
            let isFiltering = filter.hasSearchOrFacet

            VStack(spacing: 0) {
                if showsUnlockRow {
                    unlockBanner.padding(.horizontal, 16).padding(.bottom, 6)
                }
                ScrollView(.horizontal, showsIndicators: isRegular) {
                    LazyHStack(alignment: .top, spacing: 12) {
                        ForEach(filtered.columns) { col in
                            kanbanColumn(col, width: colWidth, filtering: isFiltering, now: now)
                        }
                        if !filtered.unknownGroupCards.isEmpty {
                            let unknownCol = PhoneBoardColumn(group: .done, cards: filtered.unknownGroupCards, total: filtered.unknownGroupCards.count, hiddenOlderDone: 0)
                            kanbanColumn(unknownCol, customTitle: "状态未确认", width: colWidth, filtering: isFiltering, now: now)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6)
                }
                .scrollTargetBehavior(.viewAligned)
            }
        }
        .background(PhoneTheme.canvas)
    }

    private func kanbanColumn(_ col: PhoneBoardColumn, customTitle: String? = nil, width colWidth: CGFloat, filtering: Bool, now: Date) -> some View {
        let isAttentionHot = customTitle == nil && col.group == .attention && col.total > 0
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
                Image(systemName: customTitle == nil ? col.group.symbol : "questionmark.circle")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(isAttentionHot ? PhoneTheme.amber : PhoneTheme.muted)
                Text(customTitle ?? col.group.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isAttentionHot ? PhoneTheme.amber : PhoneTheme.ink)
                Text(filtering && col.cards.count != col.total ? "\(col.cards.count) / \(col.total)" : "\(col.total)")
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(isAttentionHot ? PhoneTheme.amber : PhoneTheme.faint)
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider().overlay(PhoneTheme.line)

            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if col.cards.isEmpty {
                        Text(filtering ? "无匹配卡片" : "暂无")
                            .font(.footnote).foregroundStyle(PhoneTheme.faint)
                            .frame(maxWidth: .infinity, minHeight: 84, alignment: .center)
                    } else {
                        ForEach(col.cards) { card in
                            cardContent(card, now: now, inColumn: true)
                        }
                    }
                    if col.hiddenOlderDone > 0 {
                        Button {
                            filter.showAllDone = true
                        } label: {
                            Text("显示更早的 \(col.hiddenOlderDone) 条")
                                .font(.caption).foregroundStyle(PhoneTheme.muted)
                                .frame(maxWidth: .infinity, minHeight: 36)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(10)
            }
            .refreshable { await model.refreshInbox() }
        }
        .frame(width: colWidth)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(PhoneTheme.sunken.opacity(0.55), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(PhoneTheme.line).allowsHitTesting(false))
    }

    // MARK: - Card Rendering

    @ViewBuilder
    private func cardContent(_ card: PhoneBoardCard, now: Date, inColumn: Bool) -> some View {
        switch card {
        case let .proposal(proposal):
            proposalCard(proposal, now: now)
        case let .item(item, sessions, presentation, suggestion):
            itemCard(item, sessions: sessions, presentation: presentation, suggestion: suggestion, now: now)
        case let .session(session, suggestion):
            sessionCard(session, suggestion: suggestion, now: now)
        }
    }

    private func proposalCard(_ proposal: PhoneWorkProposalSummary, now: Date) -> some View {
        let entries = proposal.pendingEntries
        let proposer = PhoneBoardSnapshot.proposerLabel(sessionId: proposal.fromSessionId, agentId: proposal.fromAgentId, snapshot: model.snapshot)
        let time = PhoneTime.relative(proposal.updatedAt, now: now)
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                openProposalReview(proposal)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "lightbulb").font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.amber)
                        Text(PhoneConversation.visible(proposal.displayTitle))
                            .font(.body.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .multilineTextAlignment(.leading)
                        Text(time).font(.caption).foregroundStyle(PhoneTheme.muted).fixedSize()
                    }
                    if proposal.goal != nil && entries.count > 1 {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(entries.prefix(4)) { entry in
                                Text("· \(PhoneConversation.visible(entry.title))")
                                    .font(.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                            }
                            if entries.count > 4 {
                                Text("另 \(entries.count - 4) 条…").font(.caption2).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                    }
                    HStack(spacing: 6) {
                        Text(entries.count > 1 ? "提议 \(entries.count) 条" : "提议")
                            .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                        Text("·").foregroundStyle(PhoneTheme.faint)
                        Text(PhoneConversation.visible(proposer))
                            .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                        if proposal.external {
                            Label("来自外部内容", systemImage: "exclamationmark.triangle")
                                .labelStyle(TightLabel())
                                .font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if model.canRun {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    Button {
                        Task { await quickDismissProposal(proposal) }
                    } label: {
                        Text("不要")
                            .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 8))
                            .frame(minWidth: 44, minHeight: 40).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                    .disabled(model.busy || !model.pending.isEmpty || !model.connected)

                    Button {
                        openProposalReview(proposal)
                    } label: {
                        Text("审阅")
                            .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.canvas)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .background(PhoneTheme.ink, in: RoundedRectangle(cornerRadius: 8))
                            .frame(minWidth: 44, minHeight: 40).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                    .disabled(!model.connected)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.canvas, in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(proposal.external ? PhoneTheme.amber.opacity(0.6) : PhoneTheme.lineStrong, style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
                .allowsHitTesting(false)
        )
    }

    private func itemCard(
        _ item: PhoneWorkItemSummary,
        sessions: [NativeJSON],
        presentation: PhoneWorkList.Presentation,
        suggestion: PhoneWorkProposalSummary?,
        now: Date
    ) -> some View {
        let selected = model.workItemId == item.id
        let time = PhoneTime.relative(presentation.updatedAt, now: now)
        let isTodo = item.group == .todo
        let canFinish = !isTodo && item.group == .deliver && item.reason == .settled && model.canRun

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                model.selectWorkItem(item.id)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        priorityDot(item.priorityLevel)
                        Image(systemName: "checklist").font(.caption).foregroundStyle(PhoneTheme.muted)
                        Text(PhoneConversation.visible(item.title))
                            .font(.body.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .multilineTextAlignment(.leading)
                        Text(time).font(.caption).foregroundStyle(PhoneTheme.muted).fixedSize()
                    }

                    // Place line: project + suggested harness / worktree
                    if presentation.project != nil || (isTodo && item.harnessId != nil) || (isTodo && item.worktree == "new") || item.sessionIds.count > 0 {
                        HStack(spacing: 8) {
                            if isTodo, let hid = item.harnessId {
                                EngineTile(mark: model.engineMark(hid), size: 14)
                            }
                            if let project = presentation.project {
                                Label(PhoneConversation.visible(project), systemImage: "folder")
                                    .lineLimit(1).truncationMode(.middle)
                            }
                            if isTodo && item.worktree == "new" {
                                Text("新工作树").foregroundStyle(PhoneTheme.ink2)
                            }
                            if item.sessionIds.count > 0 {
                                Label("\(item.sessionIds.count) 个会话", systemImage: "bubble.left.and.bubble.right")
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        .labelStyle(TightLabel()).font(.caption).foregroundStyle(PhoneTheme.muted)
                    }

                    if let reason = presentation.reason {
                        WorkStatus(reason: reason, compact: true)
                    } else if item.group == .running && model.connected {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                            Text("进行中").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                        }
                    }

                    if let note = presentation.note {
                        Label(PhoneConversation.visible(note), systemImage: "note.text")
                            .labelStyle(TightLabel())
                            .font(.caption).foregroundStyle(PhoneTheme.ink2)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    }

                    if !presentation.tags.isEmpty {
                        tagChipRow(presentation.tags)
                    }

                    if let from = item.from {
                        HStack(spacing: 5) {
                            Image(systemName: "lightbulb").font(.caption2).foregroundStyle(PhoneTheme.muted)
                            Text("来自 " + PhoneConversation.visible(PhoneBoardSnapshot.proposerLabel(
                                sessionId: from.sessionId, agentId: from.customAgentId, snapshot: model.snapshot
                            )))
                            .font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            if from.external {
                                Text("· 来自外部内容").font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                            }
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            // Inline member session rows (matching PC WorkBoardItemCard!)
            if !sessions.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(sessions.prefix(3), id: \.id) { task in
                        itemMemberMiniRow(task, itemId: item.id)
                    }
                    if sessions.count > 3 {
                        Text("+\(sessions.count - 3) 个会话").font(.caption2).foregroundStyle(PhoneTheme.muted)
                            .padding(.leading, 4)
                    }
                }
            }

            if let suggestion {
                inlineSuggestionBox(suggestion)
            }

            if (isTodo && model.canRun && model.connected) || (canFinish && model.connected) {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    if isTodo && model.canRun {
                        Button {
                            openStartSheet(item)
                        } label: {
                            Label("开始", systemImage: "play.fill")
                                .labelStyle(TightLabel())
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PhoneTheme.canvas)
                                .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 12).frame(minHeight: 32)
                                .background(PhoneTheme.ink, in: Capsule())
                                .frame(minWidth: 44, minHeight: 40).contentShape(Rectangle())
                        }
                        .buttonStyle(PhonePressStyle())
                        .disabled(model.busy || !model.pending.isEmpty)
                    }
                    if canFinish {
                        Button {
                            Task { await quickComplete(item, closed: true) }
                        } label: {
                            Label("完成", systemImage: "checkmark")
                                .labelStyle(TightLabel())
                                .font(.caption.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 12).frame(minHeight: 32)
                                .background(PhoneTheme.bubble, in: Capsule())
                                .frame(minWidth: 44, minHeight: 40).contentShape(Rectangle())
                        }
                        .buttonStyle(PhonePressStyle())
                        .disabled(model.busy || !model.pending.isEmpty)
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? PhoneTheme.rowSelectedSurface : PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(selected ? PhoneTheme.ink.opacity(0.22) : PhoneTheme.line)
                .allowsHitTesting(false)
        )
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: selected)
        .contextMenu { itemContextMenu(item) }
    }

    private func itemMemberMiniRow(_ task: NativeJSON, itemId: String) -> some View {
        let sid = task["id"].string ?? ""
        let branch = task["branch"].string ?? task["worktree"]["branch"].string
        let status = task["status"].string ?? "idle"
        let pendingQuestions = Int(task["pendingQuestions"].integer ?? 0)
        let boardGroup = task["board"]["group"].string
        let isWaiting = boardGroup == "attention" || status == "waiting-approval" || pendingQuestions > 0
        let isRunning = status == "running"
        let stateText: String = {
            if boardGroup == "attention", let label = task["board"]["reason"].string.flatMap(PhoneWorkReason.init)?.label {
                return label
            }
            if pendingQuestions > 0 { return "有问题待回答" }
            if status == "waiting-approval" { return "需要你允许" }
            if isWaiting { return "等你处理" }
            if isRunning { return "运行中" }
            if status == "failed" { return "失败" }
            return boardGroup == "deliver" ? "可交付" : "空闲"
        }()

        return Button {
            model.selectBoardSession(sid)
        } label: {
            HStack(spacing: 6) {
                EngineTile(mark: model.engineMark(task["harnessId"].string), size: 15)
                Text(stateText)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(isWaiting ? PhoneTheme.amber : (status == "failed" ? PhoneTheme.red : PhoneTheme.ink2))
                if let branch, !branch.isEmpty {
                    Label(PhoneConversation.visible(branch), systemImage: task["worktree"] != .null ? "point.3.connected.trianglepath.dotted" : "arrow.triangle.branch")
                        .labelStyle(TightLabel())
                        .font(.caption2.monospaced())
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 2)
                Image(systemName: "chevron.forward").font(.system(size: 9, weight: .semibold)).foregroundStyle(PhoneTheme.faint)
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: sid))
    }

    private func sessionCard(
        _ session: PhoneBoardSessionCard,
        suggestion: PhoneWorkProposalSummary?,
        now: Date
    ) -> some View {
        let selected = model.boardSessionId == session.id
        let time = PhoneTime.relative(session.updatedAt, now: now)
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                model.selectBoardSession(session.id)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        priorityDot(session.priority)
                        EngineTile(mark: model.engineMark(session.harnessId), size: 16)
                        Text(PhoneConversation.visible(session.title))
                            .font(.body.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .multilineTextAlignment(.leading)
                        HStack(alignment: .center, spacing: 5) {
                            if session.isRunning && model.connected && session.group == .running {
                                ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                            }
                            Text(time).font(.caption).foregroundStyle(PhoneTheme.muted).fixedSize()
                        }
                    }

                    // Place line: project + branch + agent name
                    if session.projectName != nil || session.branch != nil || session.agentName != nil {
                        HStack(spacing: 8) {
                            if let agent = session.agentName {
                                Label(PhoneConversation.visible(agent), systemImage: "person.crop.circle").lineLimit(1)
                            }
                            if let project = session.projectName {
                                Label(PhoneConversation.visible(project), systemImage: "folder")
                                    .lineLimit(1).truncationMode(.middle)
                            }
                            if let branch = session.branch {
                                Label(PhoneConversation.visible(branch), systemImage: session.isWorktree ? "point.3.connected.trianglepath.dotted" : "arrow.triangle.branch")
                                    .font(.caption2.monospaced())
                                    .lineLimit(1).truncationMode(.middle)
                            }
                        }
                        .labelStyle(TightLabel()).font(.caption).foregroundStyle(PhoneTheme.muted)
                    }

                    // Status line
                    if let attention = session.attentionWords {
                        Label(attention, systemImage: session.reason == .failed ? "exclamationmark.circle" : session.reason == .approval ? "shield" : session.reason == .question ? "questionmark.bubble" : "clock")
                            .labelStyle(TightLabel())
                            .font(.caption.weight(.medium))
                            .foregroundStyle(session.reason == .failed ? PhoneTheme.red : PhoneTheme.amber)
                    } else if session.isFailed {
                        Label("上次运行失败", systemImage: "exclamationmark.circle")
                            .labelStyle(TightLabel())
                            .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.red)
                    } else if session.group == .deliver {
                        Label("可交付", systemImage: "checkmark.seal")
                            .labelStyle(TightLabel())
                            .font(.caption).foregroundStyle(PhoneTheme.ink2)
                    }

                    if let note = session.note {
                        Label(PhoneConversation.visible(note), systemImage: "note.text")
                            .labelStyle(TightLabel())
                            .font(.caption).foregroundStyle(PhoneTheme.ink2)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    }

                    if !session.tags.isEmpty {
                        tagChipRow(session.tags)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let suggestion {
                inlineSuggestionBox(suggestion)
            }

            if session.canAttendChecked && model.canRun && model.connected {
                HStack {
                    Spacer(minLength: 0)
                    Button {
                        Task { await model.attendSessionChecked(session) }
                    } label: {
                        Text("标为已核对")
                            .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .background(PhoneTheme.bubble, in: Capsule())
                            .frame(minWidth: 44, minHeight: 40).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? PhoneTheme.rowSelectedSurface : PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(selected ? PhoneTheme.ink.opacity(0.22) : PhoneTheme.line)
                .allowsHitTesting(false)
        )
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: selected)
        .contextMenu { sessionContextMenu(session) }
    }

    private func inlineSuggestionBox(_ suggestion: PhoneWorkProposalSummary) -> some View {
        let change = suggestion.change
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "lightbulb").font(.caption2).foregroundStyle(PhoneTheme.amber)
                Text("Agent 建议更新卡片").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.ink2)
            }
            if let title = change?.title {
                Text("标题：\(PhoneConversation.visible(title))").font(.caption).foregroundStyle(PhoneTheme.ink).lineLimit(2)
            }
            if let tags = change?.tags, !tags.isEmpty {
                Text("标签：\(tags.map(PhoneConversation.visible).joined(separator: "、"))").font(.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
            }
            if let note = change?.note {
                Text("备注：\(PhoneConversation.visible(note))").font(.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(2)
            }
            if model.canRun && model.connected {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    Button {
                        Task { await quickDismissProposal(suggestion) }
                    } label: {
                        Text("不要")
                            .font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 10).frame(minHeight: 28)
                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 7))
                            .frame(minWidth: 44, minHeight: 38).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                    Button {
                        Task { await quickAcceptSuggestion(suggestion) }
                    } label: {
                        Text("接受")
                            .font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.canvas)
                            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 12).frame(minHeight: 28)
                            .background(PhoneTheme.ink, in: RoundedRectangle(cornerRadius: 7))
                            .frame(minWidth: 44, minHeight: 38).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                }
            }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(PhoneTheme.lineStrong, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                .allowsHitTesting(false)
        )
    }

    @ViewBuilder
    private func priorityDot(_ priority: PhoneWorkPriority) -> some View {
        switch priority {
        case .high:
            Circle().fill(PhoneTheme.ink).frame(width: 7, height: 7)
                .offset(y: -2.5)
                .accessibilityLabel("高优先级")
        case .low:
            Circle().strokeBorder(PhoneTheme.muted, lineWidth: 1.2).frame(width: 7, height: 7)
                .offset(y: -2.5)
                .accessibilityLabel("低优先级")
        case .mid:
            EmptyView()
        }
    }

    private func tagChipRow(_ tags: [String]) -> some View {
        HStack(spacing: 5) {
            ForEach(tags.prefix(3), id: \.self) { tag in
                Text(PhoneConversation.visible(tag))
                    .font(.caption2).foregroundStyle(PhoneTheme.ink2)
                    .lineLimit(1)
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 6))
            }
            if tags.count > 3 {
                Text("+\(tags.count - 3)").font(.caption2).foregroundStyle(PhoneTheme.muted)
            }
        }
    }

    // MARK: - Swipe Actions & Context Menus

    @ViewBuilder
    private func leadingSwipeActions(for card: PhoneBoardCard) -> some View {
        switch card {
        case .proposal:
            EmptyView()
        case let .item(item, _, _, _):
            if model.canRun && model.connected {
                if item.group == .todo {
                    Button("开始", systemImage: "play.fill") {
                        swiped += 1; openStartSheet(item)
                    }.tint(PhoneTheme.accent)
                } else {
                    let closing = item.closedAt == nil
                    Button(closing ? "完成" : "重开", systemImage: closing ? "checkmark" : "arrow.uturn.backward") {
                        swiped += 1; Task { await quickComplete(item, closed: closing) }
                    }.tint(closing ? PhoneTheme.green : PhoneTheme.accent)
                }
            }
        case let .session(session, _):
            if model.canRun && model.connected {
                Button(session.isPinned ? "取消置顶" : "置顶", systemImage: session.isPinned ? "pin.slash" : "pin") {
                    swiped += 1; Task { await model.choose(.pin, task: session.task) }
                }.tint(PhoneTheme.muted)
            }
        }
    }

    @ViewBuilder
    private func trailingSwipeActions(for card: PhoneBoardCard) -> some View {
        switch card {
        case let .proposal(proposal):
            if model.canRun && model.connected {
                // Override the list's selectedRow tint so destructive swipe actions stay red.
                Button("不要", systemImage: "xmark", role: .destructive) {
                    Task { await quickDismissProposal(proposal) }
                }.tint(PhoneTheme.redSolid)
            }
        case let .item(item, _, _, _):
            if model.canRun && model.connected {
                Button("删除", systemImage: "trash", role: .destructive) {
                    openDeleteConfirm(item)
                }.tint(PhoneTheme.redSolid)
                Button("编辑", systemImage: "pencil") {
                    openEditSheet(item)
                }.tint(PhoneTheme.ink2)
            }
        case let .session(session, _):
            if model.canRun && model.connected {
                Button("归档", systemImage: "archivebox") {
                    swiped += 1; Task { await model.choose(.archive, task: session.task) }
                }.tint(PhoneTheme.ink2)
            }
        }
    }

    @ViewBuilder
    private func itemContextMenu(_ item: PhoneWorkItemSummary) -> some View {
        Button("打开待办", systemImage: "checklist") { model.selectWorkItem(item.id) }
        if model.canRun && model.connected {
            if item.closedAt == nil {
                Button(item.sessionIds.isEmpty ? "开始待办" : "再开一个会话", systemImage: "play") { openStartSheet(item) }
            }
            Button("编辑待办…", systemImage: "pencil") { openEditSheet(item) }
            if item.sessionIds.count < 16 {
                Button("加入已有会话…", systemImage: "plus.bubble") { openJoinSheet(item) }
            }
            Menu("优先级") {
                ForEach(PhoneWorkPriority.allCases, id: \.self) { level in
                    Button {
                        Task { await quickPriority(item, level) }
                    } label: {
                        if item.priorityLevel == level { Label(level.label, systemImage: "checkmark") } else { Text(level.label) }
                    }
                }
            }
            let closing = item.closedAt == nil
            Button(closing ? "标为完成" : "重新打开", systemImage: closing ? "checkmark.circle" : "arrow.uturn.backward") {
                Task { await quickComplete(item, closed: closing) }
            }
            Divider()
            Button("删除待办…", systemImage: "trash", role: .destructive) { openDeleteConfirm(item) }
        }
    }

    @ViewBuilder
    private func sessionContextMenu(_ session: PhoneBoardSessionCard) -> some View {
        Button("打开会话", systemImage: "bubble.left") { model.selectBoardSession(session.id) }
        if model.canRun && model.connected {
            Menu("优先级") {
                ForEach(PhoneWorkPriority.allCases, id: \.self) { level in
                    Button {
                        Task { _ = await model.setSessionBoardPriority(session.task, level) }
                    } label: {
                        if session.priority == level { Label(level.label, systemImage: "checkmark") } else { Text(level.label) }
                    }
                }
            }
            Button("标签与备注…", systemImage: "tag") { editingSession = session }
            if !session.isAgent && !PhoneBoardSnapshot.openItemsForSession(items: board.items).isEmpty {
                Button("加入待办…", systemImage: "checklist") { openSessionJoinSheet(session) }
            }
            if session.canAttendChecked {
                Button("标为已核对", systemImage: "checkmark.seal") { Task { await model.attendSessionChecked(session) } }
            }
            if session.canAttendOpened {
                Button("移出等你处理", systemImage: "checkmark") { Task { await model.attendSessionOpened(session) } }
            }
            Divider()
            Button(session.isPinned ? "取消置顶" : "置顶", systemImage: session.isPinned ? "pin.slash" : "pin") {
                Task { await model.choose(.pin, task: session.task) }
            }
            Button("归档", systemImage: "archivebox") {
                Task { await model.choose(.archive, task: session.task) }
            }
        }
    }

    // MARK: - Empty & Unlock States

    @ViewBuilder
    private func emptyColumnState(group: PhoneWorkGroup, filtering: Bool) -> some View {
        if filtering {
            PhoneStateView(title: "这一栏没有匹配项", symbol: "magnifyingglass", action: ("清除筛选", { filter.clearAll() }), fill: false)
                .tint(PhoneTheme.ink)
        } else {
            PhoneStateView(title: "「\(group.label)」里还没有内容", symbol: group.symbol, fill: false)
                .tint(PhoneTheme.ink)
        }
    }

    @ViewBuilder
    private func overallEmptyState(filtering: Bool) -> some View {
        if filtering {
            PhoneStateView(title: "没有匹配的看板卡片", symbol: "magnifyingglass", action: ("清除搜索和筛选", { filter.clearAll() }), fill: false)
                .tint(PhoneTheme.ink)
        } else if !model.connected && !model.offline && !model.restoringTransport && !model.retryingFromOffline
            && model.hostNotice == nil && model.selectedHost != nil {
            PhoneWaitingState(
                title: "正在连接 \(model.currentComputerName)",
                slowHint: "连接电脑耗时较长",
                slowAction: ("立即重试", { model.retryConnection() }),
                fill: false,
                immediate: model.retryInitiated
            )
        } else if model.connected {
            if model.openingWorkWindow || model.reopeningContent || model.resumingHold || model.restoringTransport {
                PhoneWaitingState(title: "正在读取看板", fill: false)
            } else {
                PhoneStateView(title: model.hasContentWindow ? "看板还没有内容" : "没有可显示的看板内容", symbol: "rectangle.split.3x1", fill: false)
                    .tint(PhoneTheme.ink)
            }
        }
    }

    private var unlockRowNeeded: Bool {
        model.connected && !model.workWindowOpen
            && !model.openingWorkWindow && !model.reopeningContent && !model.resumingHold && !model.restoringTransport
            && (model.snapshot["device"]["dataScope"].string == "all" || model.offersWorkProposals)
    }

    private var unlockBanner: some View {
        Button { Task { await model.openWorkWindow() } } label: {
            Label(
                model.verifying ? "正在验证…" : (faceID ? "面容 ID 查看完整看板与提议" : "查看完整看板与提议"),
                systemImage: "lock.open"
            )
            .font(.subheadline).foregroundStyle(PhoneTheme.ink)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .buttonStyle(.plain).tint(PhoneTheme.ink).disabled(model.verifying)
    }

    // MARK: - Action Dispatchers

    private func openStartSheet(_ item: PhoneWorkItemSummary) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                startingItem = (item, stamp)
            }
        }
    }

    private func openEditSheet(_ item: PhoneWorkItemSummary) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                editingItem = (item, stamp)
            }
        }
    }

    private func openJoinSheet(_ item: PhoneWorkItemSummary) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                joiningItem = (item, stamp)
            }
        }
    }

    private func openDeleteConfirm(_ item: PhoneWorkItemSummary) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                deletingItem = (item, stamp)
            }
        }
    }

    private func openProposalReview(_ proposal: PhoneWorkProposalSummary) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                reviewingProposal = (proposal, stamp)
            }
        }
    }

    private func openSessionJoinSheet(_ session: PhoneBoardSessionCard) {
        Task {
            if let stamp = await model.prepareBoardStamp() {
                joiningSession = (session, stamp)
            }
        }
    }

    private func quickComplete(_ item: PhoneWorkItemSummary, closed: Bool) async {
        guard let stamp = await model.prepareBoardStamp() else { return }
        await performBoardWrite(.completion(item: item.id, revision: item.revision, closed: closed), stamp: stamp)
    }

    private func quickPriority(_ item: PhoneWorkItemSummary, _ priority: PhoneWorkPriority) async {
        guard let stamp = await model.prepareBoardStamp() else { return }
        await performBoardWrite(.edit(item: item.id, revision: item.revision, fields: ["priority": .string(priority.rawValue)]), stamp: stamp)
    }

    private func quickDismissProposal(_ proposal: PhoneWorkProposalSummary) async {
        guard let stamp = await model.prepareBoardStamp() else { return }
        await performBoardWrite(.dismissProposal(proposal: proposal.id, revision: proposal.revision, entries: nil), stamp: stamp)
    }

    private func quickAcceptSuggestion(_ proposal: PhoneWorkProposalSummary) async {
        guard let stamp = await model.prepareBoardStamp() else { return }
        await performBoardWrite(.acceptProposal(proposal: proposal.id, revision: proposal.revision, entries: nil), stamp: stamp)
    }

    private func performBoardWrite(_ change: PhoneWorkChange, stamp: PhoneWorkReadStamp) async {
        showActionError(nil)
        let outcome = await model.boardWorkChange(change, stamp: stamp)
        if case .unknown = outcome { showActionError(nil) }
        else if let msg = workChangeFailure(outcome) { showActionError(msg) }
    }

    private func prefetchKey(_ filtered: PhoneBoardFiltered) -> String {
        "\(model.generation)|\(model.privateSnapshot.epoch)|\(model.workWindowOpen)|\(topPrefetchIds(filtered).joined(separator: ","))"
    }

    private func topPrefetchIds(_ filtered: PhoneBoardFiltered) -> [String] {
        var ids: [String] = []
        for group in [PhoneWorkGroup.attention, .running, .todo, .deliver] {
            for card in filtered.column(group).cards {
                if case let .item(item, _, _, _) = card {
                    ids.append(item.id)
                    if ids.count >= 3 { return ids }
                }
            }
        }
        return ids
    }
}
