import LatchNativeCore
import SwiftUI
import UIKit
import UserNotifications

/** Report the drawer that is already answering a question without exposing its contents. */
struct VisibleQuestionSession: PreferenceKey {
    static let defaultValue: String? = nil
    static func reduce(value: inout String?, nextValue: () -> String?) {
        if let next = nextValue() { value = next }
    }
}

/**
 * Data-layer notification coordinator decoupled from SwiftUI view evaluation so 30s background grace alerts and
 * Home Screen icon badge updates fire reliably even when UIKit/SwiftUI suspends view rendering in `.background`,
 * and reconnects to the same Host instance seamlessly surface sessions that finished while disconnected.
 */
@MainActor final class PhoneNotificationCoordinator: ObservableObject {
    static let shared = PhoneNotificationCoordinator()
    private var feed = PhoneForegroundFeed()
    @Published private(set) var bannerQueue: [PhoneForegroundFeed.Banner] = []

    func reset() {
        feed.reset()
        if !bannerQueue.isEmpty { bannerQueue = [] }
    }

    func dismissBanner(_ eventId: String) {
        if bannerQueue.contains(where: { $0.eventId == eventId }) {
            bannerQueue.removeAll { $0.eventId == eventId }
        }
    }

    func dismissBanners(forSession sessionId: String) {
        if bannerQueue.contains(where: { $0.session == sessionId }) {
            bannerQueue.removeAll { $0.session == sessionId }
        }
    }

    func clearBanners() {
        if !bannerQueue.isEmpty { bannerQueue = [] }
    }

    func observeForeground(
        computer: String?,
        snapshot: NativeJSON,
        visibleSession: String?,
        readIds: Set<String>,
        dismissedIds: Set<String>
    ) -> [PhoneForegroundFeed.Banner] {
        let nextQueue = feed.observeQueue(
            computer: computer,
            snapshot: snapshot,
            visibleSession: visibleSession,
            currentQueue: bannerQueue,
            readIds: readIds,
            dismissedIds: dismissedIds
        )
        if nextQueue != bannerQueue { bannerQueue = nextQueue }
        return bannerQueue
    }

    /** Called directly by `PhoneModel.displaySnapshot` during the 30s background hold (independent of SwiftUI updates). */
    func handleBackgroundSnapshot(
        host: RegisteredHost?,
        snapshot: NativeJSON,
        otherComputerUrgentCount: Int
    ) {
        guard let host else { return }
        let enabled = (UserDefaults.standard.object(forKey: PhoneQuestionReminders.enabledKey) as? Bool) ?? true
        let ledger = PhoneNotificationLedger.shared
        let push = PhonePush.shared
        let summary = ledger.summary(computer: host.id, snapshot: snapshot, privateConfirmed: false)
        let badge = PhoneBadgePolicy.iconBadge(
            mode: push.badgeMode,
            summary: summary,
            otherComputerUrgentCount: otherComputerUrgentCount
        )
        // When APNs is confirmed for this computer, APNs owns background badge updates; when falling back to the 30 s
        // local grace hold, never lower an already-positive badge due to stripped private sessions.
        guard !push.confirmed(host) else { return }
        let holdBadge = PhoneBadgePolicy.backgroundHoldBadge(
            mode: push.badgeMode,
            publicBadge: badge,
            previousBadge: push.currentAppliedBadge
        )
        if let holdBadge {
            push.syncBadge(count: holdBadge)
        }
        guard enabled else { return }
        let alertBadge = push.badgeMode == .off ? 0 : (holdBadge ?? max(badge, push.currentAppliedBadge ?? 0))
        let backgroundFresh = feed.observeBackground(
            computer: host.id,
            snapshot: snapshot,
            readIds: ledger.currentReadSet(for: host.id),
            dismissedIds: ledger.currentDismissedSet(for: host.id)
        )
        for item in backgroundFresh {
            push.postLocalGraceAlert(for: item, badgeCount: alertBadge)
        }
    }
}

struct PhoneQuestionReminders: ViewModifier {
    static let enabledKey = "LatchQuestionReminders"
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject private var ledger = PhoneNotificationLedger.shared
    @ObservedObject private var push = PhonePush.shared
    @ObservedObject private var coordinator = PhoneNotificationCoordinator.shared
    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(Self.enabledKey) private var enabled = true
    @State private var drawerSession: String?
    @State private var hapticEvent: HapticEvent?

    private struct HapticEvent: Equatable {
        let id: String
        let kind: PhoneForegroundFeed.Kind
    }

    private var activeVisibleSession: String? {
        if let drawerSession { return drawerSession }
        if model.hasContentWindow, !model.workItemsShown, model.reviewTarget == nil {
            if model.tab == .agents, let roomId = model.selectedRoomId {
                return roomId
            }
            if model.tab == .code || model.tab == .agents {
                return model.sessionId
            }
        }
        return nil
    }

    private var otherComputerUrgentCount: Int {
        model.otherComputerGroups.reduce(0) { $0 + $1.items.count }
    }

    private func iconBadgeCount(for summary: PhoneNotificationSummary) -> Int {
        PhoneBadgePolicy.iconBadge(
            mode: push.badgeMode,
            summary: summary,
            otherComputerUrgentCount: otherComputerUrgentCount
        )
    }

    private func dismissBanner(_ eventId: String) {
        coordinator.dismissBanner(eventId)
        publishBanner()
    }

    private func clearBanners() {
        coordinator.clearBanners()
        model.notices.setReminder(nil)
    }

    private func syncIconBadge(_ summary: PhoneNotificationSummary) {
        // Never overwrite the Home Screen badge or retract APNs notices from an offline cache, disconnected state,
        // non-active transition (Notification Center / App Switcher / wake before reconnect), or staged screenshot scene.
        #if LATCH_SCREENS
        if model.staged { return }
        #endif
        guard phase == .active, model.hasLiveSnapshot else { return }
        let badge = iconBadgeCount(for: summary)
        push.syncBadge(count: badge)
        push.retractDeliveredIfNeeded(activeCount: summary.urgentBadgeCount, badgeCount: badge, host: model.selectedHost)
    }

    private func publishBanner() {
        guard enabled, phase == .active, push.hint == nil,
              let head = coordinator.bannerQueue.first, head.session != activeVisibleSession else {
            model.notices.setReminder(nil)
            return
        }
        let words = copy(for: head)
        let isElevated = head.risk == "elevated"
        let remaining = max(0, coordinator.bannerQueue.count - 1)
        let eventId = head.eventId
        let computer = head.computer
        let session = head.session
        model.notices.setReminder(PhoneReminderBanner(
            eventId: eventId,
            icon: words.icon,
            tint: words.tint,
            borderTint: borderTint(for: head, isElevated: isElevated),
            actionTone: actionTone(for: head, isElevated: isElevated),
            badgeTag: words.badgeTag,
            title: words.title,
            subtitle: words.subtitle,
            actionLabel: words.actionLabel,
            closeLabel: words.closeLabel,
            remainingCount: remaining,
            displaySeconds: head.kind.displaySeconds,
            open: {
                dismissBanner(eventId)
                ledger.markRead([eventId])
                push.retractDelivered(forSession: session, computer: computer)
                Task { await model.openNotifiedSession(computer: computer, session: session) }
            },
            openCenter: {
                ledger.sheetPresented = true
            },
            dismiss: {
                dismissBanner(eventId)
            }
        ))
    }

    private func reconcile() {
        let computerId = model.selectedHost?.id
        let privateConfirmed = model.notifiesPrivate
        var summary = ledger.summary(
            computer: computerId,
            snapshot: model.snapshot,
            snapshotVersion: model.snapshotVersion,
            privateConfirmed: privateConfirmed
        )
        if phase == .active, model.hasLiveSnapshot, let visible = activeVisibleSession {
            let newlyRead = ledger.markSessionRead(visible, in: summary)
            if !newlyRead.isEmpty {
                model.attendNotifications(entries: newlyRead)
                summary = ledger.summary(
                    computer: computerId,
                    snapshot: model.snapshot,
                    snapshotVersion: model.snapshotVersion,
                    privateConfirmed: privateConfirmed
                )
            }
            push.retractDelivered(forSession: visible, computer: computerId)
        }
        syncIconBadge(summary)
        guard model.hasLiveSnapshot else {
            clearBanners()
            // Preserve the feed's `(computer, instanceId, watermark)` across temporary disconnects / 30s holds so
            // sessions that finished while away cleanly pop an arrival banner once reconnected.
            return
        }
        if phase == .active {
            #if LATCH_SCREENS
            let stagedScene = model.staged
            #else
            let stagedScene = false
            #endif
            if !stagedScene {
                push.promptForLocalNotificationsIfNeeded(wantsLocalAlerts: enabled)
            }
        }
        if phase != .active {
            clearBanners()
            return
        }
        guard enabled else {
            clearBanners()
            return
        }
        let previousHead = coordinator.bannerQueue.first?.eventId
        let nextQueue = coordinator.observeForeground(
            computer: computerId,
            snapshot: model.snapshot,
            visibleSession: activeVisibleSession,
            readIds: ledger.currentReadSet(for: computerId),
            dismissedIds: ledger.currentDismissedSet(for: computerId)
        )
        if let head = nextQueue.first, head.eventId != previousHead {
            hapticEvent = HapticEvent(id: head.eventId, kind: head.kind)
        }
        publishBanner()
    }

    private struct ReconcileKey: Equatable {
        let hostId: String?
        let snapshotVersion: UInt64
        let liveSnapshotVersion: UInt64
        let connected: Bool
        let restoringTransport: Bool
        let hasLiveSnapshot: Bool
        let questionAttention: PhoneQuestionAttention?
        let sessionId: String?
        let selectedRoomId: String?
        let tab: PhoneTab
        let hasContentWindow: Bool
        let enabled: Bool
        let phase: ScenePhase
    }

    private struct BadgeSyncKey: Equatable {
        let authStatus: UNAuthorizationStatus
        let otherUrgentCount: Int
        let badgeMode: PhoneBadgeMode
        let ledgerRevision: Int
    }

    private var reconcileKey: ReconcileKey {
        ReconcileKey(
            hostId: model.selectedHost?.id,
            snapshotVersion: model.snapshotVersion,
            liveSnapshotVersion: model.liveSnapshotVersion,
            connected: model.connected,
            restoringTransport: model.restoringTransport,
            hasLiveSnapshot: model.hasLiveSnapshot,
            questionAttention: model.questionAttention,
            sessionId: model.sessionId,
            selectedRoomId: model.selectedRoomId,
            tab: model.tab,
            hasContentWindow: model.hasContentWindow,
            enabled: enabled,
            phase: phase
        )
    }

    private var badgeSyncKey: BadgeSyncKey {
        BadgeSyncKey(
            authStatus: push.authorizationStatus,
            otherUrgentCount: otherComputerUrgentCount,
            badgeMode: push.badgeMode,
            ledgerRevision: ledger.revision
        )
    }

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(VisibleQuestionSession.self) { next in
                if drawerSession != next { drawerSession = next }
                if let next { coordinator.dismissBanners(forSession: next) }
                publishBanner()
            }
            .onChange(of: reconcileKey, initial: true) { old, next in
                if old.phase != next.phase, next.phase == .active { push.invalidateBadgeMemo() }
                if !next.enabled { clearBanners() }
                reconcile()
            }
            .onChange(of: badgeSyncKey) { _, _ in
                let summary = ledger.summary(
                    computer: model.selectedHost?.id,
                    snapshot: model.snapshot,
                    snapshotVersion: model.snapshotVersion,
                    privateConfirmed: model.notifiesPrivate
                )
                syncIconBadge(summary)
            }
            .onChange(of: push.hint) { _, _ in publishBanner() }
            .onChange(of: colorScheme) { _, _ in publishBanner() }
            .onDisappear { model.notices.setReminder(nil) }
            .sensoryFeedback(trigger: hapticEvent) { _, event in
                guard let event else { return nil }
                return event.kind == .completed ? .success : .warning
            }
    }

    private struct BannerCopy {
        let icon: String
        let tint: Color
        let badgeTag: String?
        let title: String
        let subtitle: String
        let actionLabel: String
        let closeLabel: String
    }

    private func copy(for target: PhoneForegroundFeed.Banner) -> BannerCopy {
        let attention = model.questionAttention
        let row = model.snapshot["tasks"].array.first { $0["id"].string == target.session }
        let isPrivate = row.map { $0["agentPrivate"].bool || $0["personal"] != .null || PhoneAgentChat.owner($0) != nil } ?? false
        let rawTitle = isPrivate ? nil : row?["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionTitle = rawTitle.flatMap { !$0.isEmpty && $0 != "会话" && $0 != "新会话" ? $0 : nil }
        let running = attention?.runningSessions.count ?? 0
        func subtitle(_ fallback: String) -> String {
            let parts = [sessionTitle, isPrivate ? nil : target.agentName, isPrivate ? nil : target.projectName].compactMap { $0 }
            if !parts.isEmpty { return parts.joined(separator: " · ") }
            if running > 1 { return "\(running) 个会话运行中" }
            return fallback
        }
        switch target.kind {
        case .approval:
            let count = attention?.approvalSessions.count ?? 0
            let isElevated = target.risk == "elevated"
            let title: String
            if isElevated && count <= 1 {
                title = "审批等你确认"
            } else if target.feedKind == "plan-approval" && count <= 1 {
                title = "实现方案已就绪"
            } else if target.feedKind == "proposal-ready" && count <= 1 {
                title = "团队分工草案待确认"
            } else if target.feedKind == "room-limit" {
                title = "聊天室停住了，等你继续"
            } else {
                title = count > 1 ? "有 \(count) 个审批等你处理" : "有审批等你处理"
            }
            return BannerCopy(
                icon: isElevated ? "exclamationmark.shield.fill" : "hand.raised.fill",
                tint: isElevated ? PhoneTheme.red : PhoneTheme.amberIcon,
                badgeTag: isElevated ? "高风险" : nil,
                title: title,
                subtitle: subtitle("点击核对并处理"),
                actionLabel: "去处理",
                closeLabel: "关闭审批提醒"
            )
        case .question:
            let count = attention?.entries.count ?? 0
            let title = target.feedKind == "stuck" && count == 0
                ? "会话遇到阻塞"
                : count > 1 ? "有 \(count) 个问题等你回答" : "Agent 有问题等你回答"
            return BannerCopy(
                icon: "questionmark.bubble.fill",
                tint: PhoneTheme.amberIcon,
                badgeTag: nil,
                title: title,
                subtitle: subtitle("点击前往回答"),
                actionLabel: "去回答",
                closeLabel: "关闭提问提醒"
            )
        case .completed:
            let title: String
            let icon: String
            let tint: Color
            let badgeTag: String?
            switch target.feedKind {
            case "room-mention":
                title = "在聊天室 @ 了你"
                icon = "at"
                tint = PhoneTheme.amberIcon
                badgeTag = "@提及"
            case "room-ready":
                title = "聊天室本轮已完成"
                icon = "bubble.left.and.bubble.right.fill"
                tint = PhoneTheme.green
                badgeTag = nil
            case "schedule-result":
                title = "定时任务已完成"
                icon = "checkmark.circle.fill"
                tint = PhoneTheme.green
                badgeTag = nil
            case "team-ready":
                title = "团队本轮已完成汇总"
                icon = "checkmark.circle.fill"
                tint = PhoneTheme.green
                badgeTag = nil
            case "pr-feedback":
                title = "PR 有新反馈"
                icon = "checkmark.circle.fill"
                tint = PhoneTheme.green
                badgeTag = nil
            default:
                title = "会话已完成"
                icon = "checkmark.circle.fill"
                tint = PhoneTheme.green
                badgeTag = nil
            }
            return BannerCopy(
                icon: icon,
                tint: tint,
                badgeTag: badgeTag,
                title: title,
                subtitle: subtitle(target.feedKind == "room-mention" ? "点击前往查看" : "任务已执行完毕"),
                actionLabel: "查看",
                closeLabel: "关闭完成提醒"
            )
        case .failed:
            let title: String
            if target.feedKind == "unknown-outcome" {
                if let count = target.unknownCount, count > 0 {
                    title = "有 \(count) 条结果未知待核对"
                } else {
                    title = "有结果未知待核对"
                }
            } else if target.feedKind == "schedule-paused" {
                title = "定时任务已暂停"
            } else if target.endReason == "login-required" {
                title = "会话需要重新登录"
            } else if target.endReason == "process-exited" {
                title = "Agent 进程意外退出"
            } else if target.endReason == "turn-ended" {
                title = "会话回合意外中断"
            } else {
                title = "会话执行失败"
            }
            return BannerCopy(
                icon: "exclamationmark.circle.fill",
                tint: PhoneTheme.red,
                badgeTag: nil,
                title: title,
                subtitle: subtitle("点击查看原因"),
                actionLabel: "查看",
                closeLabel: "关闭异常提醒"
            )
        }
    }

    private func actionTone(for target: PhoneForegroundFeed.Banner, isElevated: Bool) -> PhoneChipStyle.Tone {
        switch target.kind {
        case .approval: isElevated ? .red : .amber
        case .question: .amber
        case .failed: .red
        case .completed: .neutral
        }
    }

    private func borderTint(for target: PhoneForegroundFeed.Banner, isElevated: Bool) -> Color {
        if isElevated || target.kind == .failed {
            return PhoneTheme.red.opacity(colorScheme == .dark ? 0.36 : 0.24)
        }
        if target.kind == .approval || target.kind == .question {
            return PhoneTheme.amber.opacity(colorScheme == .dark ? 0.38 : 0.26)
        }
        return PhoneTheme.green.opacity(colorScheme == .dark ? 0.30 : 0.22)
    }
}
