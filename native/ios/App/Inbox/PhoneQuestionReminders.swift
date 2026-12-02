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
                                UIAccessibility.post(notification: .announcement, argument: copy(for: reminder.kind).title)
                                return
                            }
                            do { try await Task.sleep(for: .seconds(8)) } catch { return }
                            if self.reminder?.eventId == reminder.eventId { self.reminder = nil }
                        }
                }
            }
    }

    private func copy(for kind: PhoneForegroundFeed.Kind) -> (icon: String, tint: Color, title: String, action: String, closeLabel: String) {
        switch kind {
        case .approval:
            ("hand.raised.fill", PhoneTheme.amberIcon, "有审批等你处理", "去处理", "关闭审批提醒")
        case .question:
            ("questionmark.bubble.fill", PhoneTheme.amberIcon, "有问题等你回答", "去回答", "关闭提问提醒")
        case .completed:
            ("checkmark.circle.fill", PhoneTheme.accent, "另一个会话已完成", "查看", "关闭完成提醒")
        case .failed:
            ("exclamationmark.circle.fill", PhoneTheme.red, "另一个会话需要你查看", "查看", "关闭异常提醒")
        }
    }

    private func banner(_ target: PhoneForegroundFeed.Banner) -> some View {
        let words = copy(for: target.kind)
        return HStack(spacing: 0) {
            Button {
                reminder = nil
                Task { await model.openNotifiedSession(computer: target.computer, session: target.session) }
            } label: {
                PhoneNavigationLabel {
                    HStack(spacing: 8) {
                        Image(systemName: words.icon).foregroundStyle(words.tint)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(words.title).font(.subheadline.weight(.medium))
                            Text(words.action).font(.caption).foregroundStyle(PhoneTheme.muted)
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
