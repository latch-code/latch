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

    func load(computer id: String?) {
        guard computerId != id else { return }
        computerId = id
        cachedKey = nil
        guard let id else {
            readIds = []; dismissedIds = []; readSet = []; dismissedSet = []
            cachedSummary = .empty
            revision += 1
            return
        }
        let defaults = UserDefaults.standard
        readIds = (defaults.stringArray(forKey: Self.readKeyPrefix + id) ?? []).suffix(Self.maxStoredIds).map { $0 }
        dismissedIds = (defaults.stringArray(forKey: Self.dismissKeyPrefix + id) ?? []).suffix(Self.maxStoredIds).map { $0 }
        readSet = Set(readIds)
        dismissedSet = Set(dismissedIds)
        revision += 1
    }

    func summary(computer id: String?, snapshot: NativeJSON, privateConfirmed: Bool = false) -> PhoneNotificationSummary {
        load(computer: id)
        guard let id else { return .empty }
        let sig = PhoneNotificationInbox.cacheSignature(snapshot: snapshot)
        let key = "\(id):\(sig):\(privateConfirmed ? 1 : 0):\(revision)"
        if cachedKey == key { return cachedSummary }
        let next = PhoneNotificationInbox.build(
            snapshot: snapshot,
            readIds: readSet,
            dismissedIds: dismissedSet,
            privateConfirmed: privateConfirmed
        )
        cachedKey = key
        cachedSummary = next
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
    func markSessionRead(_ sessionId: String, in summary: PhoneNotificationSummary) -> [PhoneNotificationEntry] {
        let matching = summary.entries.filter { $0.sessionId == sessionId && !$0.isActionRequired && $0.unread }
        guard !matching.isEmpty else { return [] }
        return markRead(matching.map(\.id)) ? matching : []
    }

    func markAllRead(in summary: PhoneNotificationSummary) {
        let ids = summary.entries.filter { !$0.isActionRequired && $0.unread }.map(\.id)
        if !ids.isEmpty { markRead(ids) }
    }

    func dismissAllRead(in summary: PhoneNotificationSummary) {
        let ids = summary.entries.filter { !$0.isActionRequired && !$0.unread }.map(\.id)
        guard let computer = computerId, !ids.isEmpty else { return }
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
        guard changed else { return }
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

    var body: some View {
        let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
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
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(PhoneTheme.ink)
                        .offset(x: count > 0 ? -2 : 0, y: count > 0 ? 1.5 : 0)
                    if count > 0 {
                        // Cut a clean moat out of the bell strokes directly beneath the badge so strokes never bleed through.
                        Text(badgeLabel)
                            .font(.system(size: 9.5, weight: .bold).monospacedDigit())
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
                        .font(.system(size: 9.5, weight: .bold).monospacedDigit())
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
        .sheet(isPresented: $ledger.sheetPresented) {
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

    private var summary: PhoneNotificationSummary {
        ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
    }

    private var filtered: [PhoneNotificationEntry] {
        switch filter {
        case .all: summary.entries
        case .decision: summary.entries.filter { $0.category == .decision }
        case .problem: summary.entries.filter { $0.category == .problem }
        case .ready: summary.entries.filter { $0.category == .ready }
        }
    }

    private var hasClearableRead: Bool {
        summary.entries.contains { !$0.isActionRequired && !$0.unread }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("通知筛选", selection: $filter) {
                    ForEach(PhoneNotificationFilter.allCases) { tab in
                        Text(tabTitle(tab)).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                if filtered.isEmpty {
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
                            } else {
                                Section {
                                    notificationRows(filtered, hostNow: hostNow)
                                }
                            }
                        }
                        .listStyle(.insetGrouped)
                    }
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("通知")
            .navigationBarTitleDisplayMode(.inline)
            .sensoryFeedback(.impact(weight: .light), trigger: actionHaptic)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                if summary.unreadCount > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("全部已读") {
                            let toAttend = summary.entries.filter { !$0.isActionRequired && $0.unread }
                            ledger.markAllRead(in: summary)
                            model.attendNotifications(entries: toAttend)
                            actionHaptic &+= 1
                        }
                    }
                } else if hasClearableRead {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("清空已读") {
                            ledger.dismissAllRead(in: summary)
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
                            PhonePush.shared.retractDelivered(forSession: entry.sessionId, computer: model.selectedHost?.id)
                            model.attendNotifications(entries: [entry])
                            actionHaptic &+= 1
                        }
                        .tint(PhoneTheme.redSolid)
                    }
                }
                .swipeActions(edge: .leading, allowsFullSwipe: true) {
                    if !entry.isActionRequired && entry.unread {
                        Button("已读") {
                            ledger.markRead([entry.id])
                            PhonePush.shared.retractDelivered(forSession: entry.sessionId, computer: model.selectedHost?.id)
                            model.attendNotifications(entries: [entry])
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

    private func tabTitle(_ tab: PhoneNotificationFilter) -> String {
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
            ledger.markRead([entry.id])
            let computer = model.selectedHost?.id
            PhonePush.shared.retractDelivered(forSession: entry.sessionId, computer: computer)
            if !entry.isActionRequired {
                model.attendNotifications(entries: [entry])
            }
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
                                .fill(entry.category == .problem ? PhoneTheme.red : entry.category == .decision ? PhoneTheme.amber : PhoneTheme.green)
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
