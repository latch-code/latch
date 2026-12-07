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
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @AppStorage(Self.enabledKey) private var enabled = true
    @State private var drawerSession: String?
    @State private var feed = PhoneForegroundFeed()
    @State private var reminder: PhoneForegroundFeed.Banner?

    private var activeVisibleSession: String? {
        if let drawerSession { return drawerSession }
        if model.hasContentWindow, !model.workItemsShown, model.reviewTarget == nil,
           (model.tab == .code || model.tab == .agents) {
            return model.sessionId
        }
        return nil
    }

    private func reconcile() {
        guard enabled, phase == .active, model.connected else {
            reminder = nil
            if !model.connected { feed.reset() }
            return
        }
        reminder = feed.observe(
            computer: model.selectedHost?.id,
            snapshot: model.snapshot,
            visibleSession: activeVisibleSession,
            currentBanner: reminder
        )
    }

    func body(content: Content) -> some View {
        content
            .onPreferenceChange(VisibleQuestionSession.self) { next in
                drawerSession = next
                if let next, reminder?.session == next { reminder = nil }
            }
            .onChange(of: model.lastConfirmed, initial: true) { _, _ in reconcile() }
            .onChange(of: model.questionAttention) { _, _ in reconcile() }
            .onChange(of: model.sessionId) { _, _ in reconcile() }
            .onChange(of: model.tab) { _, _ in reconcile() }
            .onChange(of: model.hasContentWindow) { _, _ in reconcile() }
            .onChange(of: phase) { _, next in
                if next != .active { reminder = nil }
                else { reconcile() }
            }
            .onChange(of: enabled) { _, on in
                if !on { reminder = nil }
                else { reconcile() }
            }
            .overlay(alignment: .top) {
                if enabled, phase == .active, let reminder, reminder.session != activeVisibleSession {
                    banner(reminder)
                        .task(id: reminder.eventId) {
                            if voiceOver {
                                UIAccessibility.post(notification: .announcement, argument: copy(for: reminder).title)
                                return
                            }
                            do { try await Task.sleep(for: .seconds(8)) } catch { return }
                            if self.reminder?.eventId == reminder.eventId { self.reminder = nil }
                        }
                }
            }
    }

    private func copy(for target: PhoneForegroundFeed.Banner) -> (icon: String, tint: Color, title: String, action: String, closeLabel: String) {
        let attention = model.questionAttention
        let row = model.snapshot["tasks"].array.first { $0["id"].string == target.session }
        let isPrivate = row.map { $0["agentPrivate"].bool || $0["personal"] != .null || PhoneAgentChat.owner($0) != nil } ?? false
        let rawTitle = isPrivate ? nil : row?["title"].string.map(PhoneConversation.visible)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionTitle = rawTitle.flatMap { !$0.isEmpty && $0 != "会话" && $0 != "新会话" ? $0 : nil }
        let running = attention?.runningSessions.count ?? 0
        func subtitle(_ action: String) -> String {
            if let sessionTitle { return "\(sessionTitle) · \(action)" }
            if running > 1 { return "\(running) 个运行中 · \(action)" }
            return action
        }
        switch target.kind {
        case .approval:
            let count = attention?.approvalSessions.count ?? 0
            let title = count > 1 ? "有 \(count) 个审批等你处理" : "有审批等你处理"
            return ("hand.raised.fill", PhoneTheme.amberIcon, title, subtitle("去处理"), "关闭审批提醒")
        case .question:
            let count = attention?.entries.count ?? 0
            let title = count > 1 ? "有 \(count) 个问题等你回答" : "有问题等你回答"
            return ("questionmark.bubble.fill", PhoneTheme.amberIcon, title, subtitle("去回答"), "关闭提问提醒")
        case .completed:
            return ("checkmark.circle.fill", PhoneTheme.accent, "会话已完成", subtitle("查看"), "关闭完成提醒")
        case .failed:
            return ("exclamationmark.circle.fill", PhoneTheme.red, "会话需要你查看", subtitle("查看"), "关闭异常提醒")
        }
    }

    private func banner(_ target: PhoneForegroundFeed.Banner) -> some View {
        let words = copy(for: target)
        return HStack(spacing: 0) {
            Button {
                reminder = nil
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
            Button { reminder = nil } label: {
                PhoneActionLabel(words.closeLabel, systemImage: "xmark", iconOnly: true)
                    .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
            }
        }
        .buttonStyle(.plain).foregroundStyle(PhoneTheme.ink)
        .background {
            RoundedRectangle(cornerRadius: 16).fill(PhoneTheme.raised).shadow(color: .black.opacity(0.14), radius: 8, y: 2)
        }
        .frame(maxWidth: 460).padding(.horizontal, 12).padding(.top, 4)
    }
}
