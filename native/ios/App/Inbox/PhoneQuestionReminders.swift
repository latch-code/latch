import LatchNativeCore
import SwiftUI
import UIKit

/** Report the drawer that is already answering a question without exposing its contents. */
struct VisibleQuestionSession: PreferenceKey {
    static let defaultValue: String? = nil
    static func reduce(value: inout String?, nextValue: () -> String?) {
        if let next = nextValue() { value = next }
    }
}

struct PhoneQuestionReminders: ViewModifier {
    static let enabledKey = "LatchQuestionReminders"
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject private var ledger = PhoneNotificationLedger.shared
    @ObservedObject private var push = PhonePush.shared
    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage(Self.enabledKey) private var enabled = true
    @State private var drawerSession: String?
    @State private var feed = PhoneForegroundFeed()
    @State private var bannerQueue: [PhoneForegroundFeed.Banner] = []
    @State private var hapticEvent: HapticEvent?

    private struct HapticEvent: Equatable {
        let id: String
        let kind: PhoneForegroundFeed.Kind
    }

    private var activeVisibleSession: String? {
        if let drawerSession { return drawerSession }
        if model.hasContentWindow, !model.workItemsShown, model.reviewTarget == nil,
           (model.tab == .code || model.tab == .agents) {
            return model.sessionId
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
        if bannerQueue.contains(where: { $0.eventId == eventId }) {
            bannerQueue.removeAll { $0.eventId == eventId }
        }
        publishBanner()
    }

    private func clearBanners() {
        if !bannerQueue.isEmpty { bannerQueue = [] }
        model.notices.setReminder(nil)
    }

    private func syncIconBadge(_ summary: PhoneNotificationSummary) {
        let badge = iconBadgeCount(for: summary)
        push.syncBadge(count: badge)
        if phase == .active {
            push.retractDeliveredIfNeeded(activeCount: summary.urgentBadgeCount, badgeCount: badge, host: model.selectedHost)
        }
    }

    private func publishBanner() {
        guard enabled, phase == .active, push.hint == nil,
              let head = bannerQueue.first, head.session != activeVisibleSession else {
            model.notices.setReminder(nil)
            return
        }
        let words = copy(for: head)
        let isElevated = head.risk == "elevated"
        let remaining = max(0, bannerQueue.count - 1)
        let eventId = head.eventId
        let computer = head.computer
        let session = head.session
        model.notices.setReminder(PhoneReminderBanner(
            eventId: eventId,
            icon: words.icon,
            tint: words.tint,
            borderTint: borderTint(for: head, isElevated: isElevated),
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
        var summary = ledger.summary(computer: computerId, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
        if phase == .active, let visible = activeVisibleSession {
            if ledger.markSessionRead(visible, in: summary) {
                summary = ledger.summary(computer: computerId, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
            }
            push.retractDelivered(forSession: visible, computer: computerId)
        }
        syncIconBadge(summary)
        guard model.connected else {
            clearBanners()
            feed.reset()
            return
        }
        // During the app's existing 30s background connection window, post a local fallback alert if APNs is not active.
        if phase != .active {
            clearBanners()
            if enabled, !push.confirmed(model.selectedHost) {
                let backgroundFresh = feed.observeBackground(computer: computerId, snapshot: model.snapshot)
                let badge = iconBadgeCount(for: summary)
                for item in backgroundFresh {
                    push.postLocalGraceAlert(for: item, badgeCount: badge)
                }
            }
            return
        }
        guard enabled else {
            clearBanners()
            return
        }
        let previousHead = bannerQueue.first?.eventId
        let nextQueue = feed.observeQueue(
            computer: computerId,
            snapshot: model.snapshot,
            visibleSession: activeVisibleSession,
            currentQueue: bannerQueue
        )
        if nextQueue != bannerQueue {
            bannerQueue = nextQueue
            if let head = nextQueue.first, head.eventId != previousHead {
                hapticEvent = HapticEvent(id: head.eventId, kind: head.kind)
            }
        }
        publishBanner()
    }

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(VisibleQuestionSession.self) { next in
                if drawerSession != next { drawerSession = next }
                if let next, bannerQueue.contains(where: { $0.session == next }) {
                    bannerQueue.removeAll { $0.session == next }
                }
                publishBanner()
            }
            .onChange(of: model.lastConfirmed, initial: true) { _, _ in reconcile() }
            .onChange(of: model.snapshotVersion) { _, _ in reconcile() }
            .onChange(of: model.questionAttention) { _, _ in reconcile() }
            .onChange(of: model.sessionId) { _, _ in reconcile() }
            .onChange(of: model.tab) { _, _ in reconcile() }
            .onChange(of: model.hasContentWindow) { _, _ in reconcile() }
            .onChange(of: push.hint) { _, _ in publishBanner() }
            .onChange(of: colorScheme) { _, _ in publishBanner() }
            .onChange(of: otherComputerUrgentCount) { _, _ in
                let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
                syncIconBadge(summary)
            }
            .onChange(of: push.badgeMode) { _, _ in
                let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
                syncIconBadge(summary)
            }
            .onChange(of: ledger.revision) { _, _ in
                let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
                syncIconBadge(summary)
            }
            .onChange(of: phase) { _, _ in reconcile() }
            .onChange(of: enabled) { _, on in
                if !on { clearBanners() }
                else { reconcile() }
            }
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
            switch target.feedKind {
            case "schedule-result": title = "定时任务已完成"
            case "team-ready": title = "团队本轮已完成汇总"
            case "pr-feedback": title = "PR 有新反馈"
            default: title = "会话已完成"
            }
            return BannerCopy(
                icon: "checkmark.circle.fill",
                tint: PhoneTheme.green,
                badgeTag: nil,
                title: title,
                subtitle: subtitle("任务已执行完毕"),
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
