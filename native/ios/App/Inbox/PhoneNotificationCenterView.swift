import LatchNativeCore
import SwiftUI

/** Per-computer local read/dismiss ledger for the iOS Notification Center (bounded, write-on-mutation only). */
@MainActor final class PhoneNotificationLedger: ObservableObject {
    static let shared = PhoneNotificationLedger()
    private static let maxStoredIds = 120
    private static let readKeyPrefix = "LatchNotifRead."
    private static let dismissKeyPrefix = "LatchNotifDismiss."

    @Published var sheetPresented = false
    @Published private(set) var revision = 0

    private var computerId: String?
    private var readIds: [String] = []
    private var dismissedIds: [String] = []
    private var readSet = Set<String>()
    private var dismissedSet = Set<String>()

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
        let seq = snapshot["notifications"]["sequence"].integer ?? 0
        let activeCount = snapshot["notifications"]["activeIds"].array.count
        let approvalCount = snapshot["approvals"].array.count
        let taskCount = snapshot["tasks"].array.count
        let key = "\(id):\(seq):\(activeCount):\(approvalCount):\(taskCount):\(privateConfirmed ? 1 : 0):\(revision)"
        if cachedKey == key { return cachedSummary }
        let next = PhoneNotificationInbox.build(snapshot: snapshot, readIds: readSet, dismissedIds: dismissedSet)
        cachedKey = key
        cachedSummary = next
        return next
    }

    func markRead(_ eventIds: [String]) {
        guard let id = computerId else { return }
        var changed = false
        for eventId in eventIds where !eventId.isEmpty && !readSet.contains(eventId) {
            readSet.insert(eventId)
            readIds.append(eventId)
            changed = true
        }
        guard changed else { return }
        if readIds.count > Self.maxStoredIds {
            readIds = Array(readIds.suffix(Self.maxStoredIds))
            readSet = Set(readIds)
        }
        UserDefaults.standard.set(readIds, forKey: Self.readKeyPrefix + id)
        cachedKey = nil
        revision += 1
    }

    func markSessionRead(_ sessionId: String, in summary: PhoneNotificationSummary) {
        let ids = summary.entries.filter { $0.sessionId == sessionId && $0.category != .decision && $0.unread }.map(\.id)
        if !ids.isEmpty { markRead(ids) }
    }

    func markAllRead(in summary: PhoneNotificationSummary) {
        let ids = summary.entries.filter { $0.category != .decision && $0.unread }.map(\.id)
        if !ids.isEmpty { markRead(ids) }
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

/** Native iOS toolbar bell button with live monochrome/amber badge count opening the Notification Center sheet. */
struct PhoneNotificationBellButton: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject private var ledger = PhoneNotificationLedger.shared

    var body: some View {
        let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
        let count = summary.badgeCount
        let urgent = summary.decisionCount > 0 || summary.problemCount > 0
        Button {
            ledger.sheetPresented = true
        } label: {
            Image(systemName: "bell")
                .foregroundStyle(urgent ? PhoneTheme.amberIcon : PhoneTheme.ink)
                .overlay(alignment: .topTrailing) {
                    if count > 0 {
                        Text(count > 99 ? "99+" : "\(count)")
                            .font(.system(size: 10, weight: .semibold).monospacedDigit())
                            .foregroundStyle(PhoneTheme.canvas)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 15, minHeight: 15)
                            .background(urgent ? PhoneTheme.amber : PhoneTheme.ink, in: Capsule())
                            .fixedSize()
                            .offset(x: 7, y: -5)
                            .allowsHitTesting(false)
                    }
                }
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
    @Environment(\.dismiss) private var dismiss
    @State private var filter: PhoneNotificationFilter = .all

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
                    List {
                        ForEach(filtered) { entry in
                            row(entry)
                                .swipeActions(edge: .trailing, allowsFullSwipe: entry.category != .decision || !entry.active) {
                                    if entry.category != .decision || !entry.active {
                                        Button("忽略", role: .destructive) {
                                            ledger.dismiss(entry.id)
                                        }
                                        .tint(PhoneTheme.redSolid)
                                    }
                                }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("通知")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                if summary.unreadCount > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("全部已读") {
                            ledger.markAllRead(in: summary)
                        }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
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

    private func row(_ entry: PhoneNotificationEntry) -> some View {
        Button {
            ledger.markRead([entry.id])
            let computer = model.selectedHost?.id
            dismiss()
            if let computer {
                Task { await model.openNotifiedSession(computer: computer, session: entry.sessionId) }
            }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: iconName(entry))
                    .foregroundStyle(iconColor(entry))
                    .font(.body)
                    .frame(width: 24, height: 24)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    let hidePrivate = entry.isPrivate && !model.hasContentWindow
                    let shownTitle = hidePrivate ? "私有会话" : (entry.sessionTitle ?? "未命名会话")
                    let meta = hidePrivate ? "" : [entry.projectName, entry.agentName].compactMap { $0 }.joined(separator: " · ")
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(shownTitle)
                            .font(.subheadline.weight(entry.unread ? .semibold : .medium))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if entry.unread {
                            Circle()
                                .fill(entry.category == .problem ? PhoneTheme.red : entry.category == .decision ? PhoneTheme.amber : PhoneTheme.ink)
                                .frame(width: 7, height: 7)
                        }
                        if let at = entry.at {
                            Text(at, style: .relative)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                    }
                    HStack(spacing: 6) {
                        Text(entry.headline)
                            .font(.caption)
                            .foregroundStyle(headlineColor(entry))
                            .lineLimit(1)
                        if !meta.isEmpty {
                            Text(meta)
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func iconName(_ entry: PhoneNotificationEntry) -> String {
        switch entry.kind {
        case "approval", "plan-approval", "proposal-ready": "hand.raised.fill"
        case "question": "questionmark.bubble.fill"
        case "stuck", "unknown-outcome", "failed", "schedule-paused": "exclamationmark.circle.fill"
        default: "checkmark.circle.fill"
        }
    }

    private func iconColor(_ entry: PhoneNotificationEntry) -> Color {
        switch entry.category {
        case .decision: PhoneTheme.amberIcon
        case .problem: PhoneTheme.red
        case .ready: PhoneTheme.accent
        }
    }

    private func headlineColor(_ entry: PhoneNotificationEntry) -> Color {
        switch entry.category {
        case .decision: PhoneTheme.amber
        case .problem: PhoneTheme.red
        case .ready: PhoneTheme.muted
        }
    }
}
