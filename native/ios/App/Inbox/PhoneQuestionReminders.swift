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
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(Self.enabledKey) private var enabled = true
    @State private var drawerSession: String?
    @State private var feed = PhoneForegroundFeed()
    @State private var bannerQueue: [PhoneForegroundFeed.Banner] = []

    private var reminder: PhoneForegroundFeed.Banner? { bannerQueue.first }

    private var activeVisibleSession: String? {
        if let drawerSession { return drawerSession }
        if model.hasContentWindow, !model.workItemsShown, model.reviewTarget == nil,
           (model.tab == .code || model.tab == .agents) {
            return model.sessionId
        }
        return nil
    }

    private func dismissBanner(_ eventId: String) {
        if bannerQueue.contains(where: { $0.eventId == eventId }) {
            bannerQueue.removeAll { $0.eventId == eventId }
        }
    }

    private func clearBanners() {
        if !bannerQueue.isEmpty { bannerQueue = [] }
    }

    private func reconcile() {
        let computerId = model.selectedHost?.id
        let summary = ledger.summary(computer: computerId, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
        PhonePush.shared.syncBadge(count: summary.urgentBadgeCount)
        if phase == .active {
            PhonePush.shared.retractDeliveredIfNeeded(activeCount: summary.urgentBadgeCount, host: model.selectedHost)
            if let visible = activeVisibleSession {
                ledger.markSessionRead(visible, in: summary)
            }
        }
        guard model.connected else {
            clearBanners()
            feed.reset()
            return
        }
        // During the app's existing 30s background connection window, post a local fallback alert if APNs is not active.
        if phase != .active {
            clearBanners()
            if enabled, !PhonePush.shared.confirmed(model.selectedHost) {
                let backgroundFresh = feed.observeBackground(computer: computerId, snapshot: model.snapshot)
                for item in backgroundFresh {
                    PhonePush.shared.postLocalGraceAlert(for: item)
                }
            }
            return
        }
        guard enabled else {
            clearBanners()
            return
        }
        let nextQueue = feed.observeQueue(
            computer: computerId,
            snapshot: model.snapshot,
            visibleSession: activeVisibleSession,
            currentQueue: bannerQueue
        )
        if nextQueue != bannerQueue {
            bannerQueue = nextQueue
        }
    }

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(VisibleQuestionSession.self) { next in
                if drawerSession != next { drawerSession = next }
                if let next, bannerQueue.contains(where: { $0.session == next }) {
                    bannerQueue.removeAll { $0.session == next }
                }
            }
            .onChange(of: model.lastConfirmed, initial: true) { _, _ in reconcile() }
            .onChange(of: model.questionAttention) { _, _ in reconcile() }
            .onChange(of: model.sessionId) { _, _ in reconcile() }
            .onChange(of: model.tab) { _, _ in reconcile() }
            .onChange(of: model.hasContentWindow) { _, _ in reconcile() }
            .onChange(of: ledger.revision) { _, _ in
                let summary = ledger.summary(computer: model.selectedHost?.id, snapshot: model.snapshot, privateConfirmed: model.hasContentWindow && model.privateSnapshot.confirmed)
                PhonePush.shared.syncBadge(count: summary.urgentBadgeCount)
            }
            .onChange(of: phase) { _, _ in reconcile() }
            .onChange(of: enabled) { _, on in
                if !on { clearBanners() }
                else { reconcile() }
            }
            .overlay(alignment: .top) {
                if enabled, phase == .active, let reminder, reminder.session != activeVisibleSession {
                    banner(reminder, remainingCount: max(0, bannerQueue.count - 1))
                        .transition(PhoneMotion.rise(reduce: reduceMotion))
                        .task(id: reminder.eventId) {
                            if voiceOver {
                                UIAccessibility.post(notification: .announcement, argument: copy(for: reminder).title)
                                return
                            }
                            do { try await Task.sleep(for: .seconds(8)) } catch { return }
                            dismissBanner(reminder.eventId)
                        }
                }
            }
            .animation(PhoneMotion.moving(.panel, reduce: reduceMotion), value: reminder?.eventId)
    }

    private func copy(for target: PhoneForegroundFeed.Banner) -> (icon: String, tint: Color, title: String, action: String, closeLabel: String) {
        let attention = model.questionAttention
        let row = model.snapshot["tasks"].array.first { $0["id"].string == target.session }
        let isPrivate = row.map { $0["agentPrivate"].bool || $0["personal"] != .null || PhoneAgentChat.owner($0) != nil } ?? false
        let rawTitle = isPrivate ? nil : row?["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionTitle = rawTitle.flatMap { !$0.isEmpty && $0 != "会话" && $0 != "新会话" ? $0 : nil }
        let running = attention?.runningSessions.count ?? 0
        func subtitle(_ action: String) -> String {
            let context = [sessionTitle, isPrivate ? nil : target.projectName].compactMap { $0 }.joined(separator: " · ")
            if !context.isEmpty { return "\(context) · \(action)" }
            if running > 1 { return "\(running) 个运行中 · \(action)" }
            return action
        }
        switch target.kind {
        case .approval:
            let count = attention?.approvalSessions.count ?? 0
            let title: String
            if target.risk == "elevated" && count <= 1 {
                title = "高风险审批等你确认"
            } else if target.feedKind == "plan-approval" && count <= 1 {
                title = "实现方案已就绪，等你确认"
            } else if target.feedKind == "proposal-ready" && count <= 1 {
                title = "团队分工草案待确认"
            } else {
                title = count > 1 ? "有 \(count) 个审批等你处理" : "有审批等你处理"
            }
            return ("hand.raised.fill", PhoneTheme.amberIcon, title, subtitle("去处理"), "关闭审批提醒")
        case .question:
            let count = attention?.entries.count ?? 0
            let title = target.feedKind == "stuck" && count == 0
                ? "会话遇到阻塞，等你处理"
                : count > 1 ? "有 \(count) 个问题等你回答" : "有问题等你回答"
            return ("questionmark.bubble.fill", PhoneTheme.amberIcon, title, subtitle("去回答"), "关闭提问提醒")
        case .completed:
            let title: String
            switch target.feedKind {
            case "schedule-result": title = "定时任务已完成"
            case "team-ready": title = "团队本轮已完成汇总"
            case "pr-feedback": title = "PR 有新反馈"
            default: title = "会话已完成"
            }
            return ("checkmark.circle.fill", PhoneTheme.accent, title, subtitle("查看"), "关闭完成提醒")
        case .failed:
            let title: String
            if target.feedKind == "unknown-outcome" {
                if let count = target.unknownCount, count > 0 {
                    title = "会话有 \(count) 条结果未知待核对"
                } else {
                    title = "会话有结果未知待核对"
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
            return ("exclamationmark.circle.fill", PhoneTheme.red, title, subtitle("去查看"), "关闭异常提醒")
        }
    }

    private func banner(_ target: PhoneForegroundFeed.Banner, remainingCount: Int) -> some View {
        let words = copy(for: target)
        return HStack(spacing: 4) {
            Button {
                dismissBanner(target.eventId)
                ledger.markRead([target.eventId])
                Task { await model.openNotifiedSession(computer: target.computer, session: target.session) }
            } label: {
                PhoneNavigationLabel {
                    HStack(spacing: 8) {
                        Image(systemName: words.icon).foregroundStyle(words.tint)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(words.title).font(.subheadline.weight(.medium)).lineLimit(1)
                            Text(words.action).font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                        }
                    }
                }
                .padding(.leading, 14).padding(.vertical, 8).frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("\(words.title)，\(words.action)")
            if remainingCount > 0 {
                Button {
                    ledger.sheetPresented = true
                } label: {
                    Text("+\(remainingCount)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(PhoneTheme.ink)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(PhoneTheme.bubble, in: Capsule())
                        // The capsule stays small; the place that takes the tap is a full 44 pt.
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("还有 \(remainingCount) 条通知，打开通知中心")
            }
            Button { dismissBanner(target.eventId) } label: {
                PhoneActionLabel(words.closeLabel, systemImage: "xmark", iconOnly: true)
                    .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
            }
        }
        .buttonStyle(PhonePressStyle()).foregroundStyle(PhoneTheme.ink)
        .background {
            RoundedRectangle(cornerRadius: 16).fill(PhoneTheme.raised).shadow(color: .black.opacity(0.14), radius: 8, y: 2)
        }
        .frame(maxWidth: 460).padding(.horizontal, 12).padding(.top, 52)
    }
}
