import LatchNativeCore
import SwiftUI

/** Per-computer local read/dismiss ledger for the iOS Notification Center (bounded, write-on-mutation only). */
@MainActor final class PhoneNotificationLedger: ObservableObject {
    static let shared = PhoneNotificationLedger()
    private static let maxStoredIds = 256
    private static let readKeyPrefix = "LatchNotifRead."
    private static let dismissKeyPrefix = "LatchNotifDismiss."

    @Published var sheetPresented = false
    @Published private(set) var revision = 0

    private var computerId: String?
    private var readIds: [String] = []
    private var dismissedIds: [String] = []
    private var readSet = Set<String>()
    private var dismissedSet = Set<String>()

    func currentReadSet(for computer: String?) -> Set<String> {
        load(computer: computer)
        return readSet
    }

    func currentDismissedSet(for computer: String?) -> Set<String> {
        load(computer: computer)
        return dismissedSet
    }

    // Memoized inbox summary so rapid streaming frames never rebuild the notification list.
    private var cachedKey: String?
    private var cachedSummary: PhoneNotificationSummary = .empty
    private struct Reading: Equatable {
        let computer: String
        let snapshotVersion: UInt64
        let privateConfirmed: Bool
        let revision: Int
    }
    /** The reading `cachedSummary` was last found right for; the signature over every task is not taken again for it. */
    private var cachedReading: Reading?

    func load(computer id: String?, publish: Bool = false) {
        guard computerId != id else { return }
        computerId = id
        cachedKey = nil
        cachedReading = nil
        guard let id else {
            readIds = []; dismissedIds = []; readSet = []; dismissedSet = []
            cachedSummary = .empty
            if publish { revision += 1 }
            return
        }
        let defaults = UserDefaults.standard
        readIds = (defaults.stringArray(forKey: Self.readKeyPrefix + id) ?? []).suffix(Self.maxStoredIds).map { $0 }
        dismissedIds = (defaults.stringArray(forKey: Self.dismissKeyPrefix + id) ?? []).suffix(Self.maxStoredIds).map { $0 }
        readSet = Set(readIds)
        dismissedSet = Set(dismissedIds)
        if publish { revision += 1 }
    }

    /** `snapshotVersion` names the model's own snapshot. Views pass it, since they ask again on every publish. */
    func summary(computer id: String?, snapshot: NativeJSON, snapshotVersion: UInt64? = nil, privateConfirmed: Bool = false) -> PhoneNotificationSummary {
        load(computer: id)
        guard let id else { return .empty }
        let reading = snapshotVersion.map { Reading(computer: id, snapshotVersion: $0, privateConfirmed: privateConfirmed, revision: revision) }
        if let reading, reading == cachedReading { return cachedSummary }
        let sig = PhoneNotificationInbox.cacheSignature(snapshot: snapshot)
        let key = "\(id):\(sig):\(privateConfirmed ? 1 : 0):\(revision)"
        if cachedKey == key {
            if let reading { cachedReading = reading }
            return cachedSummary
        }
        let next = PhoneNotificationInbox.build(
            snapshot: snapshot,
            readIds: readSet,
            dismissedIds: dismissedSet,
            privateConfirmed: privateConfirmed
        )
        cachedKey = key
        cachedSummary = next
        cachedReading = reading
        return next
    }

    @discardableResult
    func markRead(_ eventIds: [String]) -> Bool {
        guard let id = computerId else { return false }
        var changed = false
        for eventId in eventIds where !eventId.isEmpty && !readSet.contains(eventId) {
            readSet.insert(eventId)
            readIds.append(eventId)
            changed = true
        }
        guard changed else { return false }
        if readIds.count > Self.maxStoredIds {
            readIds = Array(readIds.suffix(Self.maxStoredIds))
            readSet = Set(readIds)
        }
        UserDefaults.standard.set(readIds, forKey: Self.readKeyPrefix + id)
        cachedKey = nil
        revision += 1
        return true
    }

    @discardableResult
    func unmarkRead(_ eventIds: [String]) -> Bool {
        guard let id = computerId else { return false }
        let targets = Set(eventIds)
        guard !targets.isEmpty, readIds.contains(where: { targets.contains($0) }) else { return false }
        readIds.removeAll { targets.contains($0) }
        readSet.subtract(targets)
        UserDefaults.standard.set(readIds, forKey: Self.readKeyPrefix + id)
        cachedKey = nil
        revision += 1
        return true
    }

    @discardableResult
    func markSessionRead(_ sessionId: String, in summary: PhoneNotificationSummary) -> [PhoneNotificationEntry] {
        let matching = summary.entries.filter { $0.sessionId == sessionId && !$0.isActionRequired && $0.unread }
        guard !matching.isEmpty else { return [] }
        return markRead(matching.map(\.id)) ? matching : []
    }

    @discardableResult
    func markAllRead(in summary: PhoneNotificationSummary) -> [PhoneNotificationEntry] {
        let targets = summary.entries.filter { !$0.isActionRequired && $0.unread }
        let ids = targets.map(\.id)
        guard !ids.isEmpty, markRead(ids) else { return [] }
        return targets
    }

    @discardableResult
    func dismissAllRead(in summary: PhoneNotificationSummary) -> [PhoneNotificationEntry] {
        let targets = summary.entries.filter { !$0.isActionRequired && !$0.unread }
        let ids = targets.map(\.id)
        guard let computer = computerId, !ids.isEmpty else { return [] }
        var changed = false
        for eventId in ids where !eventId.isEmpty {
            if !readSet.contains(eventId) {
                readSet.insert(eventId)
                readIds.append(eventId)
                changed = true
            }
            if !dismissedSet.contains(eventId) {
                dismissedSet.insert(eventId)
                dismissedIds.append(eventId)
                changed = true
            }
        }
        guard changed else { return [] }
        if readIds.count > Self.maxStoredIds {
            readIds = Array(readIds.suffix(Self.maxStoredIds))
            readSet = Set(readIds)
        }
        if dismissedIds.count > Self.maxStoredIds {
            dismissedIds = Array(dismissedIds.suffix(Self.maxStoredIds))
            dismissedSet = Set(dismissedIds)
        }
        UserDefaults.standard.set(readIds, forKey: Self.readKeyPrefix + computer)
        UserDefaults.standard.set(dismissedIds, forKey: Self.dismissKeyPrefix + computer)
        cachedKey = nil
        revision += 1
        return targets
    }

    func dismiss(_ eventId: String) {
        guard let id = computerId, !eventId.isEmpty else { return }
        var changed = false
        if !readSet.contains(eventId) {
            readSet.insert(eventId)
            readIds.append(eventId)
            changed = true
        }
        if !dismissedSet.contains(eventId) {
            dismissedSet.insert(eventId)
            dismissedIds.append(eventId)
            changed = true
        }
        guard changed else { return }
        if readIds.count > Self.maxStoredIds {
            readIds = Array(readIds.suffix(Self.maxStoredIds))
            readSet = Set(readIds)
        }
        if dismissedIds.count > Self.maxStoredIds {
            dismissedIds = Array(dismissedIds.suffix(Self.maxStoredIds))
            dismissedSet = Set(dismissedIds)
        }
        UserDefaults.standard.set(readIds, forKey: Self.readKeyPrefix + id)
        UserDefaults.standard.set(dismissedIds, forKey: Self.dismissKeyPrefix + id)
        cachedKey = nil
        revision += 1
    }
}

/** Native iOS toolbar bell button with live semantic badge count opening the Notification Center sheet. */
struct PhoneNotificationBellButton: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject private var ledger = PhoneNotificationLedger.shared
    /** Off for a button under another layer: `sheetPresented` is shared, so two mounted buttons would both present. */
    var presents = true

    var body: some View {
        let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, snapshotVersion: model.snapshotVersion, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
        let count = summary.badgeCount
        let hasProblem = summary.problemCount > 0
        let hasDecision = summary.decisionCount > 0
        let badgeFill: Color = hasProblem ? PhoneTheme.redSolid : hasDecision ? PhoneTheme.amber : PhoneTheme.ink
        let badgeForeground: Color = hasProblem ? .white : PhoneTheme.canvas
        let badgeLabel = count > 99 ? "99+" : "\(count)"
        Button {
            ledger.sheetPresented = true
        } label: {
            ZStack {
                ZStack {
                    Image(systemName: "bell")
                        .scaledFont(17, weight: .medium, relativeTo: .body)
                        .foregroundStyle(PhoneTheme.ink)
                        .offset(x: count > 0 ? -2 : 0, y: count > 0 ? 1.5 : 0)
                    if count > 0 {
                        // Cut a clean moat out of the bell strokes directly beneath the badge so strokes never bleed through.
                        Text(badgeLabel)
                            .scaledFont(9.5, weight: .bold, relativeTo: .caption2)
                            .monospacedDigit()
                            .padding(.horizontal, 5.5)
                            .frame(minWidth: 18, minHeight: 18)
                            .background(.black, in: Capsule())
                            .fixedSize()
                            .offset(x: 7, y: -7)
                            .blendMode(.destinationOut)
                    }
                }
                .compositingGroup()

                if count > 0 {
                    Text(badgeLabel)
                        .scaledFont(9.5, weight: .bold, relativeTo: .caption2)
                        .monospacedDigit()
                        .foregroundStyle(badgeForeground)
                        .padding(.horizontal, 4)
                        .frame(minWidth: 15, minHeight: 15)
                        .background(badgeFill, in: Capsule())
                        .fixedSize()
                        .offset(x: 7, y: -7)
                        .allowsHitTesting(false)
                }
            }
            .frame(width: 28, height: 28)
        }
        .accessibilityLabel(count > 0 ? "通知，\(count) 条未读" : "通知")
        .sheet(isPresented: presents ? $ledger.sheetPresented : .constant(false)) {
            PhoneNotificationCenterSheet()
                .environmentObject(model)
        }
    }
}

private enum PhoneNotificationFilter: String, CaseIterable, Identifiable {
    case all
    case decision
    case problem
    case ready

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: "全部"
        case .decision: "待处理"
        case .problem: "异常"
        case .ready: "已完成"
        }
    }
}

struct PhoneNotificationCenterSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject private var ledger = PhoneNotificationLedger.shared
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @State private var filter: PhoneNotificationFilter = .all
    @State private var actionHaptic = 0
    @State private var checkingUnknown: PhoneNotificationEntry?

    private var currentSummary: PhoneNotificationSummary {
        ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, snapshotVersion: model.snapshotVersion, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
    }

    private var otherComputers: [PhoneComputerGroup] {
        model.otherComputerGroups.filter { !$0.items.isEmpty }
    }

    private var otherComputerUrgentCount: Int {
        otherComputers.reduce(0) { $0 + $1.items.count }
    }

    private func remainingBadgeExplanation(_ summary: PhoneNotificationSummary) -> String? {
        guard summary.unreadCount == 0 else { return nil }
        let actionRequiredRemainingCount = summary.entries.filter(\.isActionRequired).count
        var parts: [String] = []
        if actionRequiredRemainingCount > 0 {
            parts.append("本机还有 \(actionRequiredRemainingCount) 项待处理或待核对")
        }
        if otherComputerUrgentCount > 0 {
            parts.append("其他电脑还有 \(otherComputerUrgentCount) 项待处理")
        }
        guard !parts.isEmpty else { return nil }
        return parts.joined(separator: "，") + "，处理后角标清零。"
    }

    private func syncAfterRead(_ entries: [PhoneNotificationEntry]) {
        let sessions = Set(entries.map(\.sessionId))
        for sessionId in sessions {
            _ = model.markSeen(sessionId)
        }
        PhonePush.shared.retractDelivered(forSessions: sessions, computer: model.selectedHost?.id)
        model.attendNotifications(entries: entries)
        model.reconcileIconBadgeAfterUserRead()
    }

    private func filtered(_ summary: PhoneNotificationSummary) -> [PhoneNotificationEntry] {
        switch filter {
        case .all: summary.entries
        case .decision: summary.entries.filter { $0.category == .decision }
        case .problem: summary.entries.filter { $0.category == .problem }
        case .ready: summary.entries.filter { $0.category == .ready }
        }
    }

    private func hasClearableRead(_ summary: PhoneNotificationSummary) -> Bool {
        summary.entries.contains { !$0.isActionRequired && !$0.unread }
    }

    var body: some View {
        let summary = currentSummary
        let filtered = self.filtered(summary)
        NavigationStack {
            VStack(spacing: 0) {
                Picker("通知筛选", selection: $filter) {
                    ForEach(PhoneNotificationFilter.allCases) { tab in
                        Text(tabTitle(tab, summary)).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                if let explanation = remainingBadgeExplanation(summary) {
                    HStack(spacing: 6) {
                        Image(systemName: "info.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PhoneTheme.amberIcon)
                            .accessibilityHidden(true)
                        Text(explanation)
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)
                }

                if filtered.isEmpty && (filter != .all || otherComputers.isEmpty) {
                    ContentUnavailableView(
                        emptyTitle,
                        systemImage: "bell.slash",
                        description: Text(emptyDescription)
                    )
                } else {
                    // Refresh static past-tense timestamps at most once a minute while open; zero per-second redraws.
                    TimelineView(.periodic(from: .now, by: 60)) { timeline in
                        let hostNow = model.hostNow(at: timeline.date)
                        List {
                            if filter == .all {
                                let decisions = summary.entries.filter { $0.category == .decision }
                                let problems = summary.entries.filter { $0.category == .problem }
                                let ready = summary.entries.filter { $0.category == .ready }
                                if !decisions.isEmpty {
                                    Section {
                                        notificationRows(decisions, hostNow: hostNow)
                                    } header: {
                                        sectionHeader("需要你处理", detail: "\(decisions.count)", tint: PhoneTheme.amberIcon)
                                    }
                                }
                                if !problems.isEmpty {
                                    Section {
                                        notificationRows(problems, hostNow: hostNow)
                                    } header: {
                                        let problemDetail = summary.problemCount > 0 && summary.problemCount < problems.count
                                            ? "\(problems.count) · \(summary.problemCount) 未读"
                                            : "\(problems.count)"
                                        sectionHeader("异常与待核对", detail: problemDetail, tint: PhoneTheme.red)
                                    }
                                }
                                if !ready.isEmpty {
                                    Section {
                                        notificationRows(ready, hostNow: hostNow)
                                    } header: {
                                        let readyDetail = summary.readyUnreadCount > 0 && summary.readyUnreadCount < ready.count
                                            ? "\(ready.count) · \(summary.readyUnreadCount) 未读"
                                            : "\(ready.count)"
                                        sectionHeader("已完成", detail: readyDetail, tint: PhoneTheme.muted)
                                    }
                                }
                                if !otherComputers.isEmpty {
                                    Section {
                                        ForEach(otherComputers, id: \.id) { group in
                                            Button {
                                                if let target = model.hosts.first(where: { $0.id == group.id }) {
                                                    dismiss()
                                                    Task { await model.switchComputer(target) }
                                                }
                                            } label: {
                                                HStack(spacing: 10) {
                                                    Image(systemName: "desktopcomputer")
                                                        .font(.subheadline)
                                                        .foregroundStyle(PhoneTheme.amberIcon)
                                                        .frame(width: 28, height: 28)
                                                    VStack(alignment: .leading, spacing: 2) {
                                                        Text(group.name)
                                                            .font(.subheadline.weight(.medium))
                                                            .foregroundStyle(PhoneTheme.ink)
                                                        Text("\(group.items.count) 项待处理 · 切换查看")
                                                            .font(.caption)
                                                            .foregroundStyle(PhoneTheme.muted)
                                                    }
                                                    Spacer(minLength: 4)
                                                    Image(systemName: "chevron.forward")
                                                        .font(.caption2.weight(.semibold))
                                                        .foregroundStyle(PhoneTheme.faint)
                                                }
                                                .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.plain)
                                        }
                                    } header: {
                                        sectionHeader("其他电脑待处理", detail: "\(otherComputerUrgentCount)", tint: PhoneTheme.amberIcon)
                                    }
                                }
                            } else {
                                Section {
                                    notificationRows(filtered, hostNow: hostNow)
                                }
                            }
                        }
                        .listStyle(.insetGrouped)
                        .scrollContentBackground(.hidden)
                    }
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("通知")
            .navigationBarTitleDisplayMode(.inline)
            .sensoryFeedback(.impact(weight: .light), trigger: actionHaptic)
            .confirmationDialog(
                "确认已核对这轮会话的结果？",
                isPresented: Binding(get: { checkingUnknown != nil }, set: { if !$0 { checkingUnknown = nil } }),
                presenting: checkingUnknown
            ) { entry in
                if let settle = entry.settle {
                    Button("标为已核对") {
                        Task { await model.attendUnknownChecked(sessionId: entry.sessionId, settle: settle) }
                        actionHaptic &+= 1
                    }
                }
                Button("取消", role: .cancel) {}
            } message: { _ in
                Text("确认已检查可能已执行的命令和改动后，这条异常提醒与角标才会消除。")
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                if summary.unreadCount > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("全部已读") {
                            let marked = ledger.markAllRead(in: summary)
                            syncAfterRead(marked)
                            actionHaptic &+= 1
                        }
                    }
                } else if hasClearableRead(summary) {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("清空已读") {
                            let cleared = ledger.dismissAllRead(in: summary)
                            syncAfterRead(cleared)
                            actionHaptic &+= 1
                        }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func notificationRows(_ entries: [PhoneNotificationEntry], hostNow: Date) -> some View {
        ForEach(entries) { entry in
            row(entry, hostNow: hostNow)
                .swipeActions(edge: .trailing, allowsFullSwipe: !entry.isActionRequired) {
                    if !entry.isActionRequired {
                        Button("忽略", role: .destructive) {
                            ledger.dismiss(entry.id)
                            syncAfterRead([entry])
                            actionHaptic &+= 1
                        }
                        .tint(PhoneTheme.redSolid)
                    } else if entry.kind == "unknown-outcome", model.canRun, entry.settle != nil {
                        Button("已核对") {
                            checkingUnknown = entry
                        }
                        .tint(PhoneTheme.accent)
                    }
                }
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    if !entry.isActionRequired && entry.unread {
                        Button("已读") {
                            ledger.markRead([entry.id])
                            syncAfterRead([entry])
                            actionHaptic &+= 1
                        }
                        .tint(PhoneTheme.accent)
                    }
                }
        }
    }

    private func sectionHeader(_ title: String, detail: String, tint: Color) -> some View {
        HStack(spacing: 5) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(detail)
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(PhoneTheme.muted)
        }
        .textCase(nil)
    }

    private func tabTitle(_ tab: PhoneNotificationFilter, _ summary: PhoneNotificationSummary) -> String {
        switch tab {
        case .all: return tab.label
        case .decision: return summary.decisionCount > 0 ? "\(tab.label) \(summary.decisionCount)" : tab.label
        case .problem: return summary.problemCount > 0 ? "\(tab.label) \(summary.problemCount)" : tab.label
        case .ready: return summary.readyUnreadCount > 0 ? "\(tab.label) \(summary.readyUnreadCount)" : tab.label
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .all: "暂无通知"
        case .decision: "没有待处理项"
        case .problem: "没有异常会话"
        case .ready: "暂无已完成通知"
        }
    }

    private var emptyDescription: String {
        switch filter {
        case .all: "会话完成、遇到异常或需要你审批时会出现在这里。"
        case .decision: "当前没有等待审批或回答的会话。"
        case .problem: "所有会话均运行正常。"
        case .ready: "会话完成后的新提醒会显示在这里。"
        }
    }

    private func row(_ entry: PhoneNotificationEntry, hostNow: Date) -> some View {
        let tint = iconColor(entry)
        let hidePrivate = entry.isPrivate && !model.hasContentWindow
        let shownTitle = hidePrivate ? "私有会话" : (entry.sessionTitle ?? "未命名会话")
        let meta = hidePrivate ? "" : [entry.projectName, entry.agentName].compactMap { $0 }.joined(separator: " · ")
        let shownExcerpt = hidePrivate ? nil : entry.excerpt
        let isElevated = entry.risk == "elevated"
        return Button {
            if !entry.isActionRequired {
                ledger.markRead([entry.id])
                syncAfterRead([entry])
            } else {
                PhonePush.shared.retractDelivered(forSession: entry.sessionId, computer: model.selectedHost?.id)
            }
            let computer = model.selectedHost?.id
            dismiss()
            if let computer {
                Task { await model.openNotifiedSession(computer: computer, session: entry.sessionId) }
            }
        } label: {
            HStack(alignment: .center, spacing: 11) {
                ZStack {
                    Circle().fill(tint.opacity(colorScheme == .dark ? 0.18 : 0.12))
                    Image(systemName: iconName(entry))
                        .scaledFont(13, weight: .semibold, relativeTo: .footnote)
                        .foregroundStyle(tint)
                }
                .frame(width: 32, height: 32)
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(shownTitle)
                            .font(.subheadline.weight(entry.unread ? .semibold : .regular))
                            .foregroundStyle(entry.unread ? PhoneTheme.ink : PhoneTheme.ink2)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if entry.unread {
                            Circle()
                                .fill(entry.category == .problem ? PhoneTheme.red : entry.category == .decision ? PhoneTheme.amber : PhoneTheme.accent)
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                        }
                        if let at = entry.at {
                            Text(PhoneTime.notificationStamp(at, now: hostNow))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                    }

                    HStack(spacing: 6) {
                        Text(isElevated ? "审批等你确认" : entry.headline)
                            .font(.caption.weight(entry.category == .ready ? .regular : .medium))
                            .foregroundStyle(headlineColor(entry))
                            .lineLimit(1)
                        if isElevated {
                            Text("高风险")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PhoneTheme.red)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(PhoneTheme.red.opacity(colorScheme == .dark ? 0.20 : 0.12), in: Capsule())
                                .fixedSize()
                        }
                    }

                    if let shownExcerpt, !shownExcerpt.isEmpty {
                        Text(shownExcerpt)
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.ink2)
                            .lineLimit(2)
                    }

                    if !meta.isEmpty {
                        Text(meta)
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                    }
                }

                Image(systemName: "chevron.forward")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PhoneTheme.faint)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(entry.unread ? "未读，" : "")\(shownTitle)，\(isElevated ? "高风险审批等你确认" : entry.headline)\(meta.isEmpty ? "" : "，\(meta)")")
    }

    private func iconName(_ entry: PhoneNotificationEntry) -> String {
        switch entry.kind {
        case "approval" where entry.risk == "elevated": "exclamationmark.shield.fill"
        case "approval", "plan-approval", "proposal-ready": "hand.raised.fill"
        case "question": "questionmark.bubble.fill"
        case "stuck", "unknown-outcome", "failed", "schedule-paused": "exclamationmark.circle.fill"
        default: "checkmark.circle.fill"
        }
    }

    private func iconColor(_ entry: PhoneNotificationEntry) -> Color {
        if entry.risk == "elevated" { return PhoneTheme.red }
        switch entry.category {
        case .decision: return PhoneTheme.amberIcon
        case .problem: return PhoneTheme.red
        case .ready: return PhoneTheme.green
        }
    }

    private func headlineColor(_ entry: PhoneNotificationEntry) -> Color {
        if entry.risk == "elevated" { return PhoneTheme.red }
        switch entry.category {
        case .decision: return PhoneTheme.amber
        case .problem: return PhoneTheme.red
        case .ready: return PhoneTheme.muted
        }
    }
}
