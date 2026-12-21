import LatchNativeCore
import SwiftUI
import UIKit

/**
 * A passing line at the top of the screen: an ordinary failure in its own words, with 重试 where asking again is safe, or
 * 撤销 after a change to the list. Failures that need a decision stay alerts (`PhoneFailures.shown`).
 */
struct PhoneNotice: Identifiable, Equatable {
    /** `info`: a plain fact worth knowing once; `warning`: transient interruption or unconfirmed state in amber. */
    enum Kind { case failure, warning, undo, info }
    let id = UUID()
    let kind: Kind
    let words: String
    var action: (title: String, run: @MainActor () async -> Void)?
    nonisolated static func == (a: Self, b: Self) -> Bool { a.id == b.id }
    /** Seconds on screen; with VoiceOver running it stays until it is closed. */
    var seconds: Double { kind == .undo ? 5 : kind == .info || kind == .warning || action != nil ? 6 : 4 }
}

/** Rich interactive foreground reminder card hosted inside `PhoneNoticeWindow` above navigation bars & sheets. */
struct PhoneReminderBanner: Identifiable, Equatable {
    let id = UUID()
    let eventId: String
    let icon: String
    let tint: Color
    let borderTint: Color
    let badgeTag: String?
    let title: String
    let subtitle: String
    let actionLabel: String
    let closeLabel: String
    let remainingCount: Int
    let displaySeconds: Int
    let open: @MainActor () -> Void
    let openCenter: @MainActor () -> Void
    let dismiss: @MainActor () -> Void
    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.eventId == b.eventId && a.title == b.title && a.subtitle == b.subtitle
            && a.remainingCount == b.remainingCount && a.badgeTag == b.badgeTag
    }
}

/** The notices on screen. An undo is kept apart from failures, so a failure that follows does not take it away. */
@MainActor final class PhoneNotices: ObservableObject {
    @Published private(set) var failure: PhoneNotice?
    @Published private(set) var undo: PhoneNotice?
    @Published private(set) var reminder: PhoneReminderBanner?
    /** Where each card is drawn, in its window's coordinates: touches land there and pass through everywhere else. */
    var areas: [UUID: CGRect] = [:]
    /** How far below the top safe area the cards start: under the navigation bar on screen, so it stays reachable. */
    @Published private(set) var below: CGFloat = 0
    /** Measures the app's navigation bar; set by `PhoneNoticeWindow`. */
    var measure: (() -> CGFloat)?
    private var following: Task<Void, Never>?
    private var hasVisibleCard: Bool { undo != nil || failure != nil || reminder != nil }
    private func updateBelow(hadCard: Bool) {
        let measured = measure?() ?? 0
        if !hadCard {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) { below = measured }
        } else if abs(measured - below) >= 2 {
            below = measured
        }
    }
    func show(_ notice: PhoneNotice) {
        let had = hasVisibleCard
        updateBelow(hadCard: had)
        if notice.kind == .undo { undo.map { areas[$0.id] = nil }; undo = notice } else { failure.map { areas[$0.id] = nil }; failure = notice }
        follow()
    }
    func setReminder(_ next: PhoneReminderBanner?) {
        if let next {
            if reminder == next { return }
            let had = hasVisibleCard
            updateBelow(hadCard: had)
            reminder.map { areas[$0.id] = nil }
            reminder = next
            follow()
        } else if let current = reminder {
            areas[current.id] = nil
            reminder = nil
        }
    }
    /** Re-measures bar clearance on orientation/layout shifts and a gentle 1.5 s cadence while a card is up. */
    private func follow() {
        guard following == nil else { return }
        following = Task { @MainActor [weak self] in
            let orientationObserver = NotificationCenter.default.addObserver(
                forName: UIDevice.orientationDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.hasVisibleCard else { return }
                    let next = self.measure?() ?? 0
                    if abs(next - self.below) >= 2 { self.below = next }
                }
            }
            defer { NotificationCenter.default.removeObserver(orientationObserver) }
            while let self, self.hasVisibleCard {
                let next = self.measure?() ?? 0
                if abs(next - self.below) >= 2 { self.below = next }
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { break }
            }
            self?.following = nil
        }
    }
    /** A card leaving keeps moving after it is dismissed; only one still shown takes touches. */
    func place(_ id: UUID, _ area: CGRect) { if undo?.id == id || failure?.id == id || reminder?.id == id { areas[id] = area } }
    func dismiss(_ id: UUID) {
        areas[id] = nil
        if undo?.id == id { undo = nil }
        if failure?.id == id { failure = nil }
        if reminder?.id == id { reminder = nil }
    }
    func clear() { failure = nil; undo = nil; reminder = nil; areas = [:] }
}

/**
 * Notices in a window of their own above the app's, so one raised inside a sheet or a cover is seen too; every touch
 * outside a notice passes through to the app. They sit under the navigation bar, so Back and the bar's buttons stay
 * reachable; a screen without one has them at the top.
 */
struct PhoneNoticeWindow: UIViewRepresentable {
    let notices: PhoneNotices
    func makeUIView(context: Context) -> Anchor { Anchor(notices: notices) }
    func updateUIView(_ view: Anchor, context: Context) {}

    final class Anchor: UIView {
        private let notices: PhoneNotices
        private var overlay: UIWindow?
        init(notices: PhoneNotices) { self.notices = notices; super.init(frame: .zero); isUserInteractionEnabled = false }
        required init?(coder: NSCoder) { nil }
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard overlay?.windowScene !== window?.windowScene else { return }
            overlay?.isHidden = true; overlay = nil
            guard let scene = window?.windowScene else { return }
            notices.measure = { [weak self] in self?.barBottom() ?? 0 }
            let next = PassThroughWindow(windowScene: scene, notices: notices)
            let host = UIHostingController(rootView: PhoneNoticeStack(notices: notices))
            host.view.backgroundColor = .clear
            next.rootViewController = host
            // Above the app and its sheets, below the cover that hides the screen from the app switcher.
            next.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue + 1)
            next.isHidden = false
            overlay = next
        }
        /** The lowest edge of a navigation bar drawn near the top of the app's window, below its top safe area; 0 with none. */
        private func barBottom() -> CGFloat {
            guard let window else { return 0 }
            var bottom: CGFloat = 0
            // A half-height sheet's bar sits mid-screen; the card stays at the top instead of covering that sheet.
            let top = window.bounds.height / 3
            func visit(_ view: UIView) {
                if let bar = view as? UINavigationBar {
                    let frame = bar.convert(bar.bounds, to: window)
                    if Self.drawn(bar), frame.height > 0, frame.minY < top, frame.intersects(window.bounds) { bottom = max(bottom, frame.maxY) }
                    return
                }
                if view is UIScrollView { return }
                view.subviews.forEach(visit)
            }
            visit(window)
            return max(0, bottom - window.safeAreaInsets.top)
        }
        private static func drawn(_ view: UIView) -> Bool {
            var current: UIView? = view
            while let next = current {
                if next.isHidden || next.alpha < 0.01 { return false }
                current = next.superview
            }
            return true
        }
    }

    private final class PassThroughWindow: UIWindow {
        private let notices: PhoneNotices
        init(windowScene: UIWindowScene, notices: PhoneNotices) { self.notices = notices; super.init(windowScene: windowScene) }
        required init?(coder: NSCoder) { nil }
        // SwiftUI answers a hit test with its hosting view wherever it draws, so the cards' own frames decide.
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            guard notices.areas.values.contains(where: { $0.contains(point) }) else { return nil }
            return super.hitTest(point, with: event)
        }
    }
}

private struct PhoneNoticeStack: View {
    @ObservedObject var notices: PhoneNotices
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    private var hasCard: Bool { notices.reminder != nil || notices.undo != nil || notices.failure != nil }
    var body: some View {
        ZStack(alignment: .top) {
            // Soft top fade strictly below the navigation bar so scrolled transcript lines never appear sliced above a floating notice.
            if hasCard {
                LinearGradient(
                    stops: [
                        .init(color: PhoneTheme.canvas.opacity(colorScheme == .dark ? 0.94 : 0.92), location: 0),
                        .init(color: PhoneTheme.canvas.opacity(colorScheme == .dark ? 0.72 : 0.65), location: 0.48),
                        .init(color: PhoneTheme.canvas.opacity(0), location: 1),
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 112)
                .padding(.top, notices.below)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .transition(.opacity)
            }
            VStack(spacing: 8) {
                if let reminder = notices.reminder { PhoneReminderCard(banner: reminder, notices: notices) }
                if let undo = notices.undo { PhoneNoticeCard(notice: undo, notices: notices) }
                if let failure = notices.failure { PhoneNoticeCard(notice: failure, notices: notices) }
                Spacer(minLength: 0)
            }
            .padding(.top, notices.below > 0 ? notices.below + 8 : 8)
            .frame(maxWidth: .infinity)
        }
        .animation(PhoneMotion.moving(.panel, reduce: reduceMotion), value: notices.reminder?.eventId)
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: notices.undo?.id)
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: notices.failure?.id)
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: notices.below)
    }
}

private struct PhoneReminderCard: View {
    let banner: PhoneReminderBanner
    let notices: PhoneNotices
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var dragOffset: CGFloat = 0
    @State private var dragging = false

    var body: some View {
        HStack(spacing: 8) {
            Button {
                banner.open()
            } label: {
                HStack(spacing: 10) {
                    ZStack {
                        Circle().fill(banner.tint.opacity(colorScheme == .dark ? 0.20 : 0.13))
                        Image(systemName: banner.icon)
                            .scaledFont(14, weight: .semibold, relativeTo: .subheadline)
                            .foregroundStyle(banner.tint)
                    }
                    .frame(width: 32, height: 32)
                    .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(banner.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            if let tag = banner.badgeTag {
                                Text(tag)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.red)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(PhoneTheme.red.opacity(colorScheme == .dark ? 0.20 : 0.12), in: Capsule())
                                    .fixedSize()
                            }
                        }
                        Text(banner.subtitle)
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Text(banner.actionLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(banner.tint)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 9)
                        .frame(height: 26)
                        .background(banner.tint.opacity(colorScheme == .dark ? 0.18 : 0.11), in: Capsule())
                }
                .padding(.leading, 12)
                .padding(.vertical, 8)
                .frame(minHeight: 52)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(banner.title)，\(banner.subtitle)，\(banner.actionLabel)")

            if banner.remainingCount > 0 {
                Button {
                    banner.openCenter()
                } label: {
                    Text("+\(banner.remainingCount)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(PhoneTheme.ink)
                        .padding(.horizontal, 7)
                        .frame(height: 24)
                        .background(PhoneTheme.bubble, in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("还有 \(banner.remainingCount) 条通知，打开通知中心")
            }

            Button { banner.dismiss() } label: {
                ZStack {
                    Circle().fill(PhoneTheme.sunken)
                    Image(systemName: "xmark")
                        .scaledFont(10, weight: .bold, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.muted)
                }
                .frame(width: 24, height: 24)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(banner.closeLabel)
        }
        .padding(.trailing, 6)
        .background {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            shape
                .fill(PhoneTheme.pop)
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.58 : 0.16), radius: 18, y: 8)
                .overlay {
                    shape.strokeBorder(banner.borderTint, lineWidth: 0.85)
                }
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { notices.place(banner.id, $0) }
        .frame(maxWidth: 460)
        .padding(.horizontal, 12)
        .offset(y: min(0, dragOffset) + (dragOffset > 0 ? dragOffset * 0.18 : 0))
        .transition(reduceMotion ? .opacity : .asymmetric(
            insertion: .offset(y: -14).combined(with: .scale(scale: 0.96, anchor: .top)),
            removal: .offset(y: -14).combined(with: .opacity)
        ))
        .gesture(
            DragGesture(minimumDistance: 8)
                .onChanged { value in
                    dragging = true
                    dragOffset = value.translation.height
                }
                .onEnded { value in
                    if value.translation.height < -24 || value.predictedEndTranslation.height < -60 {
                        banner.dismiss()
                    } else {
                        withAnimation(PhoneMotion.moving(.enter, reduce: reduceMotion)) {
                            dragOffset = 0
                            dragging = false
                        }
                    }
                }
        )
        .task(id: "\(banner.eventId)|\(dragging)") {
            if voiceOver {
                UIAccessibility.post(notification: .announcement, argument: "\(banner.title)，\(banner.subtitle)")
                return
            }
            guard !dragging else { return }
            do { try await Task.sleep(for: .seconds(banner.displaySeconds)) } catch { return }
            banner.dismiss()
        }
    }
}

private struct PhoneNoticeCard: View {
    let notice: PhoneNotice
    let notices: PhoneNotices
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var dragOffset: CGFloat = 0
    @State private var dragging = false

    private var iconName: String {
        switch notice.kind {
        case .undo: "checkmark.circle.fill"
        case .info: "info.circle.fill"
        case .warning: "wifi.exclamationmark"
        case .failure: "exclamationmark.triangle.fill"
        }
    }
    private var accentColor: Color {
        switch notice.kind {
        case .undo: PhoneTheme.green
        case .info: PhoneTheme.accent
        case .warning: PhoneTheme.amber
        case .failure: PhoneTheme.red
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            ZStack {
                Circle().fill(accentColor.opacity(colorScheme == .dark ? 0.22 : 0.13))
                Image(systemName: iconName)
                    .scaledFont(13, weight: .semibold, relativeTo: .footnote)
                    .foregroundStyle(accentColor)
            }
            .frame(width: 30, height: 30)
            .accessibilityHidden(true)

            Text(notice.words)
                .font(.footnote.weight(.medium))
                .foregroundStyle(PhoneTheme.ink)
                .lineSpacing(2)
                .multilineTextAlignment(.leading)
                .lineLimit(typeSize.isAccessibilitySize ? 6 : 3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)

            if let action = notice.action {
                Button {
                    notices.dismiss(notice.id)
                    Task { await action.run() }
                } label: {
                    Text(action.title)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PhoneTheme.accentText)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(PhoneTheme.accent.opacity(colorScheme == .dark ? 0.20 : 0.11), in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            Button { notices.dismiss(notice.id) } label: {
                ZStack {
                    Circle().fill(PhoneTheme.sunken)
                    Image(systemName: "xmark")
                        .scaledFont(10, weight: .bold, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.muted)
                }
                .frame(width: 24, height: 24)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭")
        }
        .padding(.leading, 12)
        .padding(.trailing, 6)
        .padding(.vertical, 8)
        .background {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            shape
                .fill(PhoneTheme.pop)
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.58 : 0.15), radius: 18, y: 8)
                .overlay {
                    shape.strokeBorder(
                        notice.kind == .failure ? PhoneTheme.red.opacity(colorScheme == .dark ? 0.42 : 0.28)
                            : notice.kind == .warning ? PhoneTheme.amber.opacity(colorScheme == .dark ? 0.44 : 0.30)
                            : (colorScheme == .dark ? Color.white.opacity(0.16) : PhoneTheme.lineStrong),
                        lineWidth: 0.85
                    )
                }
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { notices.place(notice.id, $0) }
        .frame(maxWidth: 460)
        .padding(.horizontal, 12)
        .offset(y: min(0, dragOffset) + (dragOffset > 0 ? dragOffset * 0.18 : 0))
        .transition(reduceMotion ? .opacity : .asymmetric(
            insertion: .offset(y: -14).combined(with: .scale(scale: 0.96, anchor: .top)),
            removal: .offset(y: -14).combined(with: .opacity)
        ))
        .gesture(
            DragGesture(minimumDistance: 8)
                .onChanged { value in
                    dragging = true
                    dragOffset = value.translation.height
                }
                .onEnded { value in
                    if value.translation.height < -20 || value.predictedEndTranslation.height < -56 {
                        notices.dismiss(notice.id)
                    } else {
                        withAnimation(PhoneMotion.moving(.enter, reduce: reduceMotion)) {
                            dragOffset = 0
                            dragging = false
                        }
                    }
                }
        )
        .task(id: "\(notice.id)|\(dragging)") {
            let action = notice.action.map { "，" + $0.title } ?? ""
            UIAccessibility.post(notification: .announcement, argument: notice.words + action)
            #if LATCH_SCREENS
            if ScreensStage.scene.hasPrefix("notice-") { return }
            #endif
            guard !voiceOver, !dragging else { return }
            do { try await Task.sleep(for: .seconds(notice.seconds)) } catch { return }
            notices.dismiss(notice.id)
        }
    }
}
