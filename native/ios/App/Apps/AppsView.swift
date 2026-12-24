import LatchNativeCore
import SwiftUI

/** Tracks visible App-originated session IDs in `应用` without mutating SwiftUI state, feeding background session prefetch. */
@MainActor private final class AppVisibleSessionTracker {
    private var visible = Set<String>()
    func appeared(_ id: String?) { if let id { visible.insert(id) } }
    func disappeared(_ id: String?) { if let id { visible.remove(id) } }
    func orderedCandidates(from orderedIds: [String]) -> [String] {
        guard !orderedIds.isEmpty else { return [] }
        let onScreen = orderedIds.filter { visible.contains($0) }
        return onScreen.isEmpty ? Array(orderedIds.prefix(4)) : Array(onScreen.prefix(4))
    }
}

/**
 * `应用`: applied `formatVersion: 2` plugin pages on this computer.
 * On phones the list is the root and choosing an App pushes its native companion inspector; on iPad they sit side by side.
 */
struct AppsTabView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var selectionCoordinator = PhoneCompactListSelectionCoordinator()
    @State private var initialDiagnosticsTarget: String?

    private var selection: Binding<String?> {
        Binding(
            get: { model.appPath.first },
            set: { next in
                if let next {
                    selectionCoordinator.noteSelectionActivated()
                    model.appPath = [next]
                } else {
                    selectionCoordinator.reset()
                    model.appPath = []
                }
            }
        )
    }

    var body: some View {
        let dashboard = model.appsDashboard()
        NavigationSplitView(preferredCompactColumn: $column) {
            AppsListView(
                selection: selection,
                selectionCoordinator: selectionCoordinator,
                openDiagnosticsFor: { appId in
                    initialDiagnosticsTarget = appId
                    selectionCoordinator.noteSelectionActivated()
                    model.appPath = [appId]
                }
            )
            .syncTabBar(hidden: false)
            .background(
                PhoneCompactSidebarAppearanceBridge(coordinator: selectionCoordinator)
                    .frame(width: 0, height: 0)
                    .allowsHitTesting(false)
            )
        } detail: {
            if let id = model.appPath.first {
                if let row = dashboard.rows.first(where: { $0.id == id }) {
                    NavigationStack {
                        AppPageView(
                            row: row,
                            sessions: dashboard.sessionsByApp[id] ?? [],
                            openDiagnosticsInitially: initialDiagnosticsTarget == id,
                            consumedInitialDiagnostics: {
                                if initialDiagnosticsTarget == id { initialDiagnosticsTarget = nil }
                            }
                        )
                    }
                    .id([model.generation.uuidString, id])
                } else if model.snapshot == .null && !model.offline {
                    PhoneStateView.loading("正在加载…").background(PhoneTheme.canvas)
                } else {
                    PhoneStateView(
                        title: "找不到这个页面",
                        detail: "该插件页面可能已被停用或移除。",
                        symbol: "questionmark.square.dashed",
                        action: ("回到应用", { model.appPath = [] })
                    )
                    .background(PhoneTheme.canvas)
                }
            } else if width == .compact || dashboard.rows.isEmpty {
                PhoneTheme.canvas.ignoresSafeArea()
            } else {
                PhoneStateView(title: "选择应用", symbol: "square.grid.2x2")
                    .background(PhoneTheme.canvas)
            }
        }
        .onChange(of: width) { _, _ in selectionCoordinator.reset() }
        .onChange(of: model.appPath.first, initial: true) { _, id in
            if id == nil { selectionCoordinator.reset() }
            else { selectionCoordinator.noteSelectionActivated() }
            column = id == nil ? .sidebar : .detail
        }
    }
}

private struct AppsListView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var selection: String?
    let selectionCoordinator: PhoneCompactListSelectionCoordinator
    let openDiagnosticsFor: (String) -> Void
    @State private var query = ""
    @State private var visibleTracker = AppVisibleSessionTracker()
    @State private var navConnectingShown = false
    @State private var slowConnectingShown = false

    private var filtering: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var connecting: Bool { !model.connected && !model.offline && !model.restoringTransport && !model.retryingFromOffline && model.hostNotice == nil && model.selectedHost != nil }

    var body: some View {
        let dashboard = model.appsDashboard()
        let allRows = dashboard.rows
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let rows: [PhoneAppOverviewRow] = needle.isEmpty ? allRows : allRows.filter { row in
            row.entry.title.lowercased().contains(needle)
                || row.entry.pluginName.lowercased().contains(needle)
                || (row.latestSessionTitle?.lowercased().contains(needle) ?? false)
                || row.capabilities.contains {
                    $0.title.lowercased().contains(needle) || $0.shortBadge.lowercased().contains(needle)
                }
        }

        let attention = filtering ? [] : dashboard.attentionSessions
        let running = filtering ? [] : dashboard.runningSessions
        let showsSearch = allRows.count >= 4 || filtering
        let hasMultiPagePlugin = !filtering && dashboard.pluginGroups.contains { $0.rows.count > 1 }
        let hasActivityLanes = !attention.isEmpty || !running.isEmpty
        let bare = !filtering && allRows.isEmpty
        let hostNow = model.hostNow()

        let prefetchOrder: [String] = {
            var seen = Set<String>()
            var ids: [String] = []
            for item in attention where seen.insert(item.id).inserted { ids.append(item.id) }
            for item in running where seen.insert(item.id).inserted { ids.append(item.id) }
            for row in rows {
                if let sid = row.prefetchSessionId, seen.insert(sid).inserted { ids.append(sid) }
            }
            return ids
        }()
        let prefetchTrigger = "\(model.selectedHost?.id ?? "")|\(model.hasContentWindow)|\(model.projectListConfirmed)|\(model.sessionId == nil)|\(model.snapshot["revision"].integer ?? 0)"
        let surface = PhoneHomeConnectionSurface.resolve(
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

        List(selection: $selection) {
            if !bare {
                if showsSearch {
                    InboxSearchField(query: $query, prompt: "搜索应用或插件", identifier: "apps.search")
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 6, trailing: 16))
                        .listRowSeparator(.hidden)
                        .listRowBackground(PhoneTheme.canvas)
                }

                if !attention.isEmpty {
                    Section {
                        AgentsSectionHeader(title: "等你处理", count: attention.count, symbol: "flag", symbolTint: PhoneTheme.amberIcon)
                            .appSectionHeaderRow()
                        ForEach(Array(attention.enumerated()), id: \.element.id) { index, item in
                            appSessionRow(
                                item: item,
                                now: hostNow,
                                identity: "app-attn:\(item.id)",
                                showSeparator: index < attention.count - 1,
                                prefetchOrder: prefetchOrder
                            )
                        }
                    }
                }

                if !running.isEmpty {
                    Section {
                        AgentsSectionHeader(title: "在工作", count: running.count, symbol: "arrow.triangle.2.circlepath")
                            .appSectionHeaderRow()
                        ForEach(Array(running.enumerated()), id: \.element.id) { index, item in
                            appSessionRow(
                                item: item,
                                now: hostNow,
                                identity: "app-run:\(item.id)",
                                showSeparator: index < running.count - 1,
                                prefetchOrder: prefetchOrder
                            )
                        }
                    }
                }

                if filtering && rows.isEmpty {
                    PhoneStateView(title: "没有符合的应用", fill: false)
                        .appSectionPlainRow()
                } else if hasMultiPagePlugin {
                    ForEach(dashboard.pluginGroups) { group in
                        Section {
                            let groupSubtitle = group.version.map { "\(group.name) · v\($0)" } ?? group.name
                            AgentsSectionHeader(title: PhoneConversation.visible(groupSubtitle), count: group.rows.count, symbol: "shippingbox")
                                .appSectionHeaderRow()
                            ForEach(Array(group.rows.enumerated()), id: \.element.id) { index, row in
                                appRosterRow(
                                    row: row,
                                    index: index,
                                    rows: group.rows,
                                    hostNow: hostNow,
                                    prefetchOrder: prefetchOrder
                                )
                            }
                        }
                    }
                } else if !rows.isEmpty {
                    Section {
                        if hasActivityLanes {
                            AgentsSectionHeader(title: "已启用应用", count: rows.count)
                                .appSectionHeaderRow()
                        }
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            appRosterRow(
                                row: row,
                                index: index,
                                rows: rows,
                                hostNow: hostNow,
                                prefetchOrder: prefetchOrder
                            )
                        }
                    }
                }

                if !filtering && !rows.isEmpty {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "macwindow")
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.faint)
                            .padding(.top, 1)
                            .accessibilityHidden(true)
                        Text("插件页面在 \(model.currentComputerName) 的桌面端管理与交互；手机端可跟进关联会话、存储状态与诊断。")
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.faint)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .listRowInsets(EdgeInsets(top: 14, leading: 20, bottom: 16, trailing: 20))
                    .listRowSeparator(.hidden)
                    .listRowBackground(PhoneTheme.canvas)
                }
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
            if bare {
                if surface.centeredColdConnect || (model.snapshot == .null && !model.offline) {
                    let action: (title: String, run: () -> Void) = model.connected
                        ? ("刷新", { _ = Task { await model.refreshInbox() } })
                        : ("立即重试", { model.retryConnection() })
                    PhoneWaitingState(
                        title: model.connected ? "正在读取应用" : "正在连接 \(model.currentComputerName)",
                        slowHint: "读取耗时较长",
                        slowAction: action,
                        immediate: model.retryInitiated
                    )
                } else if model.offline && model.snapshot == .null {
                    EmptyView()
                } else {
                    PhoneStateView(
                        title: "还没有启用的应用",
                        detail: "可在 \(model.currentComputerName) 的 Latch 桌面端「设置 › 插件」中添加并启用应用页面。",
                        symbol: "square.grid.2x2"
                    )
                }
            }
        }
        .navigationTitle("应用")
        .navigationBarTitleDisplayMode(.large)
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
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            HomeConnectionDock(card: surface.dockCard)
                .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: surface.dockCard)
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
        .refreshable {
            await model.refreshInbox()
        }
        .onChange(of: prefetchTrigger, initial: true) { _, _ in
            guard !prefetchOrder.isEmpty else { return }
            model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
        }
    }

    private func appSessionRow(
        item: PhoneAppOriginSession,
        now: Date,
        identity: String,
        showSeparator: Bool,
        prefetchOrder: [String]
    ) -> some View {
        Button {
            model.openAppOriginSession(item.id)
        } label: {
            PhoneNavigationLabel {
                HStack(spacing: 12) {
                    AppIcon(name: item.appIcon, size: 34, badgeTone: item.waitsOnYou ? .warn : nil)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(PhoneConversation.visible(item.title))
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text("来自 " + PhoneConversation.visible(item.appTitle))
                            if let at = item.updatedAt {
                                Text("·").accessibilityHidden(true)
                                Text(PhoneTime.relative(at, now: now)).monospacedDigit()
                            }
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                    }
                    .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                    Spacer(minLength: 6)
                    if let words = item.statusWords {
                        ToneWord(word: words, tone: item.tone)
                    }
                }
            }
        }
        .buttonStyle(.plain)
        .appCardRow(coordinator: selectionCoordinator, identity: identity, showSeparator: showSeparator)
        .onAppear {
            visibleTracker.appeared(item.id)
            model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
        }
        .onDisappear { visibleTracker.disappeared(item.id) }
    }

    private func appRosterRow(
        row: PhoneAppOverviewRow,
        index: Int,
        rows: [PhoneAppOverviewRow],
        hostNow: Date,
        prefetchOrder: [String]
    ) -> some View {
        let isSelected = row.id == selection
        let nextSelected = index + 1 < rows.count && rows[index + 1].id == selection
        let isLast = index == rows.count - 1
        let hideSeparator = isLast || ((isSelected || nextSelected) && !selectionCoordinator.isClearingCompactSelection)
        let formattedUpdated = row.updatedAt.map { PhoneTime.relative($0, now: hostNow) }

        return NavigationLink(value: row.id) {
            AppOverviewRowView(
                row: row,
                connected: model.connected,
                formattedUpdated: formattedUpdated
            )
            .equatable()
        }
        .tag(row.id)
        .tint(PhoneTheme.ink)
        .listRowInsets(EdgeInsets(top: 12, leading: 20, bottom: 12, trailing: 20))
        .listRowBackground(
            PhoneListRowBackground(
                rowIdentity: row.id,
                isSelected: isSelected,
                coordinator: selectionCoordinator,
                insets: UIEdgeInsets(top: 2.5, left: 8, bottom: 2.5, right: 8),
                cornerRadius: PhoneSurface.Radius.card
            )
        )
        .listRowSeparator(.hidden, edges: .top)
        .listRowSeparator(hideSeparator ? .hidden : .visible, edges: .bottom)
        .listRowSeparatorTint(PhoneTheme.line)
        .contextMenu {
            Button("查看应用详情", systemImage: "square.grid.2x2") {
                selection = row.id
            }
            if let latestSession = row.prefetchSessionId {
                Button("打开最新关联会话", systemImage: "bubble.left.and.text.bubble.right") {
                    model.openAppOriginSession(latestSession)
                }
            }
            Button("查看运行诊断", systemImage: "doc.text.magnifyingglass") {
                openDiagnosticsFor(row.id)
            }
        }
        .onAppear {
            visibleTracker.appeared(row.prefetchSessionId)
            model.scheduleInboxPrefetch(candidates: visibleTracker.orderedCandidates(from: prefetchOrder))
        }
        .onDisappear { visibleTracker.disappeared(row.prefetchSessionId) }
    }
}

/** Pure value-driven App row: `.equatable()` skips body evaluation on unrelated PhoneModel updates. */
private struct AppOverviewRowView: View, @MainActor Equatable {
    let row: PhoneAppOverviewRow
    let connected: Bool
    let formattedUpdated: String?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row
            && lhs.connected == rhs.connected
            && lhs.formattedUpdated == rhs.formattedUpdated
    }

    private var entry: PhoneAppEntry { row.entry }

    private var badgeTone: PhoneTone? {
        if entry.status == .needsMigration || (connected && row.waitingCount > 0) { return .warn }
        if entry.status == .dataNewer || row.latestFailed { return .failed }
        return nil
    }

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            AppIcon(name: entry.icon, size: 46, badgeTone: badgeTone)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(PhoneConversation.visible(entry.title))
                        .font(.headline)
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    trailingMark
                }
                Text(PhoneConversation.visible(subtitleLine))
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.ink2)
                    .lineLimit(1)
                if let facts = factsLine {
                    Text(PhoneConversation.visible(facts))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                }
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder private var trailingMark: some View {
        if let badge = row.rowBadge {
            if badge.tone == .running && connected {
                HStack(spacing: 5) {
                    ProgressView().controlSize(.mini)
                    Text(badge.words)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                }
                .fixedSize()
            } else {
                ToneWord(word: badge.words, tone: connected ? badge.tone : .neutral)
                    .fixedSize()
            }
        } else if let updated = formattedUpdated {
            Text(updated)
                .font(.caption.monospacedDigit())
                .foregroundStyle(PhoneTheme.faint)
                .fixedSize()
        } else if let version = entry.version {
            Text("v" + PhoneConversation.visible(version))
                .font(.caption.monospacedDigit())
                .foregroundStyle(PhoneTheme.faint)
                .fixedSize()
        }
    }

    private var subtitleLine: String {
        if let latest = row.latestSessionTitle, !latest.isEmpty {
            return "\(entry.plugin) · \(latest)"
        }
        return entry.plugin
    }

    private var factsLine: String? {
        var parts: [String] = []
        if row.sessionCount > 0 {
            parts.append("\(row.sessionCount) 个关联会话")
        }
        if !row.shortCapabilities.isEmpty {
            parts.append(contentsOf: row.shortCapabilities.prefix(row.sessionCount > 0 ? 2 : 3))
        }
        if parts.isEmpty, !row.pluginSkills.isEmpty {
            parts.append("同插件含 \(row.pluginSkills.count) 个技能")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/**
 * Per-App native companion inspector: identity & platform guidance, live originated sessions, Host storage generation
 * & redacted diagnostics (`AppsPage.tsx` / `DiagnosticsDialog` parity), approved manifest capabilities, and sibling contributions.
 */
private struct AppPageView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let row: PhoneAppOverviewRow
    let sessions: [PhoneAppOriginSession]
    let openDiagnosticsInitially: Bool
    let consumedInitialDiagnostics: () -> Void

    @State private var dataRead: PhoneAgentRead = .loading
    @State private var diagnosticsRead: PhoneAgentRead = .loading
    @State private var reloadToken = UUID()
    @State private var showingDiagnostics = false
    @State private var allSessionsExpanded = false

    private var page: PhoneAppEntry { row.entry }

    private var readTrigger: String {
        "\(model.generation.uuidString)|\(model.privateSnapshot.epoch.uuidString)|\(model.connected)|\(model.hasContentWindow)|\(page.id)|\(page.revision ?? "")|\(reloadToken.uuidString)"
    }

    var body: some View {
        let hostNow = model.hostNow()
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                heroCard
                if !sessions.isEmpty || page.canStartTasks {
                    sessionsSection(now: hostNow)
                }
                runtimeAndDataSection(now: hostNow)
                capabilitiesSection
                if !row.siblingPages.isEmpty || !row.pluginSkills.isEmpty {
                    pluginContributionsSection
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 28)
        }
        .background(PhoneTheme.canvas)
        .navigationTitle(PhoneConversation.visible(page.title))
        .navigationBarTitleDisplayMode(.inline)
        .syncTabBar(hidden: width == .compact)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showingDiagnostics = true
                } label: {
                    Image(systemName: "doc.text.magnifyingglass")
                        .accessibilityLabel("查看诊断")
                }
            }
        }
        .sheet(isPresented: $showingDiagnostics) {
            AppDiagnosticsSheet(
                page: page,
                read: diagnosticsRead,
                onReload: { reloadToken = UUID() }
            )
        }
        .onAppear {
            if openDiagnosticsInitially {
                consumedInitialDiagnostics()
                showingDiagnostics = true
            }
            let ids = Array(sessions.prefix(4).map(\.id))
            if !ids.isEmpty {
                model.scheduleInboxPrefetch(candidates: ids)
            }
        }
        .task(id: readTrigger) {
            await loadRuntimeState()
        }
    }

    private var heroCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center, spacing: 14) {
                AppIcon(name: page.icon, size: 52, badgeTone: page.status == .ready ? nil : page.status.tone)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(PhoneConversation.visible(page.title))
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        statusPill
                    }
                    Text(PhoneConversation.visible(page.pluginLine))
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(2)
                }
            }

            Rectangle()
                .fill(PhoneTheme.line)
                .frame(height: PhoneSurface.divider)

            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "desktopcomputer")
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.ink2)
                    .frame(width: 20)
                    .padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    // Side by side where both fit; on a narrow phone the mark goes under the title rather than breaking it.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) { openElsewhereTitle; nativeFrameMark }
                        VStack(alignment: .leading, spacing: 4) { openElsewhereTitle; nativeFrameMark }
                    }
                    Text("iOS 原生端不执行插件页面脚本；可在 \(model.currentComputerName) 的 Latch 桌面端或已连接浏览器打开此应用，发起的会话、数据版本与运行诊断会同步到下方。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border)
        )
    }

    @ViewBuilder private var statusPill: some View {
        if !model.connected {
            HStack(spacing: 4) {
                Image(systemName: "wifi.slash").font(.caption2)
                Text("不在线")
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(PhoneTheme.amber)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(PhoneTheme.amber.opacity(0.14), in: Capsule())
        } else if page.status != .ready {
            Text(page.status.words)
                .font(.caption.weight(.medium))
                .foregroundStyle(page.status.tone == .failed ? PhoneTheme.red : PhoneTheme.amber)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background((page.status.tone == .failed ? PhoneTheme.red : PhoneTheme.amber).opacity(0.14), in: Capsule())
        } else {
            Text("已启用")
                .font(.caption.weight(.medium))
                .foregroundStyle(PhoneTheme.ink2)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(PhoneTheme.bubble, in: Capsule())
        }
    }

    private func sessionsSection(now: Date) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            AgentsSectionHeader(title: "此应用发起的会话", count: sessions.isEmpty ? nil : sessions.count, symbol: "bubble.left.and.text.bubble.right")

            if sessions.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "sparkles.rectangle.stack")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 22)
                        .accessibilityHidden(true)
                    Text("此应用还没有发起过会话。在电脑或浏览器从「\(PhoneConversation.visible(page.title))」发起检查或任务后，可在这里实时跟进与审批。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                        .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border)
                )
            } else {
                let shown = allSessionsExpanded ? sessions : Array(sessions.prefix(5))
                VStack(spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, session in
                        Button {
                            model.openAppOriginSession(session.id)
                        } label: {
                            HStack(spacing: 12) {
                                EngineTile(mark: session.engineMark, size: 22)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(PhoneConversation.visible(session.title))
                                        .font(.subheadline.weight(session.waitsOnYou ? .semibold : .medium))
                                        .foregroundStyle(PhoneTheme.ink)
                                        .lineLimit(1)
                                    HStack(spacing: 5) {
                                        Text(PhoneConversation.visible(session.engineName))
                                        if let project = session.projectOrBranch, !project.isEmpty {
                                            Text("·").accessibilityHidden(true)
                                            Text(PhoneConversation.visible(project))
                                                .lineLimit(1)
                                        }
                                        if let at = session.updatedAt {
                                            Text("·").accessibilityHidden(true)
                                            Text(PhoneTime.relative(at, now: now)).monospacedDigit()
                                        }
                                    }
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                }
                                Spacer(minLength: 6)
                                if let words = session.statusWords {
                                    if session.isRunning && !session.waitsOnYou {
                                        HStack(spacing: 4) {
                                            ProgressView().controlSize(.mini)
                                            Text(words)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(PhoneTheme.muted)
                                        }
                                    } else {
                                        ToneWord(word: words, tone: session.tone)
                                    }
                                }
                                Image(systemName: "chevron.forward")
                                    .font(PhoneIcon.disclosure)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .accessibilityHidden(true)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if index < shown.count - 1 {
                            Rectangle()
                                .fill(PhoneTheme.line)
                                .frame(height: PhoneSurface.divider)
                                .padding(.leading, 48)
                        }
                    }
                }
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                        .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border)
                )

                if sessions.count > 5 {
                    Button {
                        withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { allSessionsExpanded.toggle() }
                    } label: {
                        Text(allSessionsExpanded ? "收起" : "展开其余 \(sessions.count - 5) 个会话")
                            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
                    .padding(.leading, 4)
                }
            }
        }
    }

    @ViewBuilder private func runtimeAndDataSection(now: Date) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            AgentsSectionHeader(title: page.hasStorage ? "存储与运行诊断" : "运行诊断", symbol: "waveform.path.ecg")

            if !model.connected {
                HStack(spacing: 10) {
                    Image(systemName: "wifi.slash")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.amberIcon)
                    Text("\(model.currentComputerName) 当前不在线，连上后可读取实时存储统计与诊断记录。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            } else if !model.hasContentWindow {
                HStack(spacing: 12) {
                    Image(systemName: "lock")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.muted)
                    Text("解锁内容窗口后可读取此应用的存储统计与运行诊断。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    Spacer(minLength: 8)
                    Button("查看") {
                        Task { await model.openAgents() }
                    }
                    .buttonStyle(PhoneActionStyle(.primary))
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            } else {
                VStack(spacing: 0) {
                    if page.hasStorage {
                        storageSummaryBlock
                        Rectangle()
                            .fill(PhoneTheme.line)
                            .frame(height: PhoneSurface.divider)
                            .padding(.leading, 14)
                    }
                    diagnosticsSummaryButton(now: now)
                }
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                        .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border)
                )
            }
        }
    }

    @ViewBuilder private var storageSummaryBlock: some View {
        switch dataRead {
        case let .ready(value):
            if let status = PhoneAppsDashboard.parseDataStatus(value) {
                storageStats(
                    version: "\(status.codeVersion)",
                    generation: status.generation > 0 ? "第 \(status.generation) 代" : "尚未写入",
                    documents: "\(status.documents) 份",
                    bytes: status.byteWords
                )
            } else {
                storageFallbackRow(text: "数据格式 v\(page.dataVersion)")
            }
        case .loading:
            storageStats(version: "\(page.dataVersion)", generation: "尚未写入", documents: "0 份", bytes: "0 KB", loading: true)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("正在读取存储统计")
        default:
            storageFallbackRow(text: "数据格式 v\(page.dataVersion) · 暂未读到实时统计")
        }
    }

    private var openElsewhereTitle: some View {
        Text("在电脑或浏览器中打开页面")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(PhoneTheme.ink)
    }

    private var nativeFrameMark: some View {
        Text("原生页面框尚未实现")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(PhoneTheme.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
    }

    /** The same block while its read runs, with the values drawn as placeholders, so the sections below keep their place. */
    private func storageStats(version: String, generation: String, documents: String, bytes: String, loading: Bool = false) -> some View {
        let values: RedactionReasons = loading ? .placeholder : []
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("结构化数据存储", systemImage: "externaldrive")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink)
                Spacer()
                Text("格式 v\(version)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PhoneTheme.muted)
                    .redacted(reason: values)
            }
            HStack(spacing: 12) {
                statPill(label: "数据代数", value: generation, redacted: values)
                statPill(label: "文档数量", value: documents, redacted: values)
                statPill(label: "占用空间", value: bytes, redacted: values)
            }
        }
        .padding(14)
    }

    private func storageFallbackRow(text: String) -> some View {
        HStack {
            Label("结构化数据存储", systemImage: "externaldrive")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(PhoneTheme.ink)
            Spacer()
            Text(text)
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
        }
        .padding(14)
    }

    private func statPill(label: String, value: String, redacted: RedactionReasons) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption2)
                .foregroundStyle(PhoneTheme.muted)
            Text(value)
                .font(.footnote.weight(.semibold).monospacedDigit())
                .foregroundStyle(PhoneTheme.ink)
                .lineLimit(1)
                .redacted(reason: redacted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
    }

    private func diagnosticsSummaryButton(now: Date) -> some View {
        let parsed: [PhoneAppDiagnostic]? = {
            if case let .ready(value) = diagnosticsRead {
                return PhoneAppsDashboard.parseDiagnostics(value)
            }
            return nil
        }()
        return Button {
            showingDiagnostics = true
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.ink2)
                        .frame(width: 20)
                        .accessibilityHidden(true)
                    Text("诊断记录")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink)
                    Spacer(minLength: 6)
                    if let parsed {
                        if parsed.isEmpty {
                            Text("没有异常")
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                        } else {
                            ToneWord(
                                word: "\(parsed.count) 条记录",
                                tone: parsed.first?.source.tone ?? .warn
                            )
                        }
                    } else if diagnosticsRead == .loading {
                        Text("没有异常")
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .redacted(reason: .placeholder)
                            .accessibilityLabel("正在读取")
                    } else {
                        Text("查看")
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                    }
                    Image(systemName: "chevron.forward")
                        .font(PhoneIcon.disclosure)
                        .foregroundStyle(PhoneTheme.muted)
                        .accessibilityHidden(true)
                }

                if let latest = parsed?.first {
                    HStack(spacing: 6) {
                        Text(latest.source.label)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(PhoneTheme.bubble, in: Capsule())
                        Text(latest.message)
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                        if let at = latest.at {
                            Spacer(minLength: 4)
                            Text(PhoneTime.relative(at, now: now))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PhoneTheme.faint)
                        }
                    }
                    .padding(.leading, 30)
                }
            }
            .padding(14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var capabilitiesSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            AgentsSectionHeader(
                title: "已批准的页面能力",
                count: row.capabilities.isEmpty ? nil : row.capabilities.count,
                symbol: "checkmark.shield"
            )

            if row.capabilities.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "lock.shield")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 22)
                        .accessibilityHidden(true)
                    Text("仅基础页面展示，未申请读取会话、发起会话、数据存储或调用插件方法的权限。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(row.capabilities.enumerated()), id: \.element.id) { index, cap in
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: cap.symbol)
                                .font(.subheadline)
                                .foregroundStyle(PhoneTheme.ink2)
                                .frame(width: 22)
                                .padding(.top, 1)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(cap.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                Text(cap.detail)
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(14)

                        if index < row.capabilities.count - 1 {
                            Rectangle()
                                .fill(PhoneTheme.line)
                                .frame(height: PhoneSurface.divider)
                                .padding(.leading, 48)
                        }
                    }
                }
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            }
        }
    }

    private var pluginContributionsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            AgentsSectionHeader(title: "同插件贡献", symbol: "shippingbox")

            VStack(spacing: 0) {
                ForEach(Array(row.siblingPages.enumerated()), id: \.element.id) { index, sibling in
                    Button {
                        model.appPath = [sibling.id]
                    } label: {
                        HStack(spacing: 12) {
                            AppIcon(name: sibling.icon, size: 32)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(PhoneConversation.visible(sibling.title))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                Text("同插件应用页面")
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer()
                            Image(systemName: "chevron.forward")
                                .font(PhoneIcon.disclosure)
                                .foregroundStyle(PhoneTheme.muted)
                                .accessibilityHidden(true)
                        }
                        .padding(14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if index < row.siblingPages.count - 1 || !row.pluginSkills.isEmpty {
                        Rectangle()
                            .fill(PhoneTheme.line)
                            .frame(height: PhoneSurface.divider)
                            .padding(.leading, 48)
                    }
                }

                if !row.pluginSkills.isEmpty {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: "sparkles")
                            .font(.subheadline)
                            .foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 22)
                            .padding(.top, 1)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("提供给 Agent 的技能（\(row.pluginSkills.count)）")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                            Text(row.pluginSkills.map(PhoneConversation.visible).joined(separator: "、"))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(14)
                }
            }
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        }
    }

    private func loadRuntimeState() async {
        guard model.connected, model.hasContentWindow else { return }

        if let diagPath = PhoneAppsDashboard.diagnosticsPath(for: page) {
            if let cached = model.cachedAgentPart(diagPath) {
                diagnosticsRead = .ready(cached)
            } else if case .ready = diagnosticsRead {
                // Keep prior read visible during refresh.
            } else {
                diagnosticsRead = .loading
            }
        } else {
            diagnosticsRead = .ready(.object(["diagnostics": .array([])]))
        }

        if let statusPath = PhoneAppsDashboard.dataStatusPath(for: page) {
            if let cached = model.cachedAgentPart(statusPath) {
                dataRead = .ready(cached)
            } else if case .ready = dataRead {
                // Keep prior read visible during refresh.
            } else {
                dataRead = .loading
            }
        }

        async let storage: Void = readStorage()
        async let diagnostics: Void = readDiagnostics()
        _ = await (storage, diagnostics)
    }

    private func readStorage() async {
        guard let path = PhoneAppsDashboard.dataStatusPath(for: page) else { return }
        let next = await model.readAgentPart(path)
        if next != .loading, next != dataRead, !Task.isCancelled {
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { dataRead = next }
        }
    }

    /** Records add a line under the row. How many there are is only known now, so the line moves in. */
    private func readDiagnostics() async {
        guard let path = PhoneAppsDashboard.diagnosticsPath(for: page) else { return }
        let next = await model.readAgentPart(path)
        if next != .loading, next != diagnosticsRead, !Task.isCancelled {
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { diagnosticsRead = next }
        }
    }
}

/** Full redacted Host diagnostics sheet for an App page, matching web `DiagnosticsDialog` in `AppsPage.tsx`. */
private struct AppDiagnosticsSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let page: PhoneAppEntry
    let read: PhoneAgentRead
    let onReload: () -> Void

    var body: some View {
        NavigationStack {
            Group {
                if !model.connected {
                    PhoneStateView(
                        title: "\(model.currentComputerName) 不在线",
                        detail: "连上后可查看此应用最近的诊断记录。",
                        symbol: "wifi.slash"
                    )
                } else if !model.hasContentWindow {
                    PhoneStateView(
                        title: "内容已锁定",
                        detail: "解锁后可查看此应用的运行诊断。",
                        symbol: "lock",
                        action: ("查看", { Task { await model.openAgents(); onReload() } }),
                        prominent: true
                    )
                } else {
                    switch read {
                    case .loading:
                        PhoneStateView.loading("正在读取…")
                    case let .ready(value):
                        let items = PhoneAppsDashboard.parseDiagnostics(value)
                        if items.isEmpty {
                            PhoneStateView(
                                title: "没有诊断",
                                detail: "「\(PhoneConversation.visible(page.title))」目前没有构建、握手或运行时错误记录。",
                                symbol: "checkmark.circle"
                            )
                        } else {
                            List {
                                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack(spacing: 8) {
                                            ToneWord(word: item.source.label, tone: item.source.tone)
                                            if let code = item.code {
                                                Text(code)
                                                    .font(.caption.monospaced())
                                                    .foregroundStyle(PhoneTheme.ink2)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 5))
                                            }
                                            Spacer(minLength: 4)
                                            if let at = item.at {
                                                Text(PhoneTime.message(at))
                                                    .font(.caption.monospacedDigit())
                                                    .foregroundStyle(PhoneTheme.faint)
                                            }
                                        }
                                        Text(item.message)
                                            .font(.subheadline)
                                            .foregroundStyle(PhoneTheme.ink)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    .padding(.vertical, 6)
                                    .listRowInsets(EdgeInsets(top: 6, leading: 20, bottom: 6, trailing: 20))
                                    .listRowBackground(PhoneTheme.canvas)
                                    .listRowSeparator(.hidden, edges: .top)
                                    .listRowSeparator(index == items.count - 1 ? .hidden : .visible, edges: .bottom)
                                    .listRowSeparatorTint(PhoneTheme.line)
                                }
                            }
                            .listStyle(.plain)
                            .listSectionSeparator(.hidden)
                            .scrollContentBackground(.hidden)
                            .background(PhoneTheme.canvas)
                        }
                    default:
                        PhoneStateView(
                            title: "没能读取诊断",
                            symbol: "exclamationmark.triangle",
                            action: ("重试", onReload),
                            tone: .failure
                        )
                    }
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("诊断")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if model.connected && model.hasContentWindow {
                        Button("刷新", action: onReload)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(28)
    }
}

private extension View {
    func appSectionHeaderRow() -> some View {
        listRowInsets(EdgeInsets(top: 14, leading: 20, bottom: 4, trailing: 20))
            .listRowSeparator(.hidden)
            .listRowBackground(PhoneTheme.canvas)
    }

    func appSectionPlainRow() -> some View {
        tint(PhoneTheme.ink)
            .listRowInsets(EdgeInsets(top: 6, leading: 20, bottom: 6, trailing: 20))
            .listRowSeparator(.hidden)
            .listRowBackground(PhoneTheme.canvas)
    }

    func appCardRow(
        coordinator: PhoneCompactListSelectionCoordinator,
        identity: AnyHashable,
        showSeparator: Bool
    ) -> some View {
        tint(PhoneTheme.ink)
            .listRowInsets(EdgeInsets(top: 9, leading: 20, bottom: 9, trailing: 20))
            .listRowBackground(
                PhoneListRowBackground(
                    rowIdentity: identity,
                    isSelected: false,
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

/**
 * The page's icon mapped across all 24 official web manifest icon names (`AppsPage.tsx`) plus legacy aliases,
 * rendered inside a crisp bordered squircle with optional status indicator dot.
 */
struct AppIcon: View {
    let name: String?
    var size: CGFloat = 36
    var badgeTone: PhoneTone? = nil

    private static let symbols: [String: String] = [
        // Complete parity with web `AppsPage.tsx` `ICONS`
        "list-checks": "checklist",
        "clipboard-list": "list.clipboard",
        "layout-dashboard": "rectangle.3.group",
        "chart-column": "chart.bar",
        "file-text": "doc.text",
        "git-pull-request": "arrow.triangle.pull",
        "bug": "ladybug",
        "rocket": "paperplane",
        "calendar": "calendar",
        "notebook-pen": "square.and.pencil",
        "table": "tablecells",
        "gauge": "gauge.with.dots.needle.33percent",
        "square-kanban": "rectangle.split.3x1",
        "search": "magnifyingglass",
        "sparkles": "sparkles",
        "flask-conical": "flask",
        "shield-check": "checkmark.shield",
        "package": "shippingbox",
        "wrench": "wrench.and.screwdriver",
        "square-check-big": "checkmark.square",
        "messages-square": "bubble.left.and.bubble.right",
        "inbox": "tray",
        "book-open": "book",
        // Legacy aliases
        "layout-grid": "square.grid.2x2",
        "chart-bar": "chart.bar",
        "folder": "folder",
        "book": "book",
        "flag": "flag",
        "clock": "clock",
        "settings": "gearshape",
        "star": "star",
    ]

    private var badgeColor: Color? {
        switch badgeTone {
        case .warn: PhoneTheme.amberIcon
        case .failed: PhoneTheme.red
        case .neutral, .running, .done, nil: nil
        }
    }

    var body: some View {
        let radius = size * 0.27
        Image(systemName: name.flatMap { Self.symbols[$0] } ?? "macwindow")
            .font(.system(size: size * 0.43, weight: .medium))
            .foregroundStyle(PhoneTheme.ink)
            .frame(width: size, height: size)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(PhoneTheme.lineStrong.opacity(0.65), lineWidth: 0.75)
            )
            .overlay(alignment: .topTrailing) {
                if let badgeColor {
                    Circle()
                        .fill(badgeColor)
                        .frame(width: max(8, size * 0.2), height: max(8, size * 0.2))
                        .overlay(Circle().stroke(PhoneTheme.canvas, lineWidth: 2))
                        .offset(x: 2, y: -2)
                }
            }
            .accessibilityHidden(true)
    }
}
