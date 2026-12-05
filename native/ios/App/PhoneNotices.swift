import LatchNativeCore
import SwiftUI
import UIKit

/**
 * A passing line at the top of the screen: an ordinary failure in its own words, with 重试 where asking again is safe, or
 * 撤销 after a change to the list. Failures that need a decision stay alerts (`PhoneFailures.shown`).
 */
struct PhoneNotice: Identifiable, Equatable {
    enum Kind { case failure, undo }
    let id = UUID()
    let kind: Kind
    let words: String
    var action: (title: String, run: @MainActor () async -> Void)?
    nonisolated static func == (a: Self, b: Self) -> Bool { a.id == b.id }
    /** Seconds on screen; with VoiceOver running it stays until it is closed. */
    var seconds: Double { kind == .undo ? 5 : action == nil ? 4 : 6 }
}

/** The notices on screen. An undo is kept apart from failures, so a failure that follows does not take it away. */
@MainActor final class PhoneNotices: ObservableObject {
    @Published private(set) var failure: PhoneNotice?
    @Published private(set) var undo: PhoneNotice?
    /** Where each card is drawn, in its window's coordinates: touches land there and pass through everywhere else. */
    var areas: [UUID: CGRect] = [:]
    func show(_ notice: PhoneNotice) {
        if notice.kind == .undo { undo.map { areas[$0.id] = nil }; undo = notice } else { failure.map { areas[$0.id] = nil }; failure = notice }
    }
    /** A card leaving keeps moving after it is dismissed; only one still shown takes touches. */
    func place(_ id: UUID, _ area: CGRect) { if undo?.id == id || failure?.id == id { areas[id] = area } }
    func dismiss(_ id: UUID) {
        areas[id] = nil
        if undo?.id == id { undo = nil }
        if failure?.id == id { failure = nil }
    }
    func clear() { failure = nil; undo = nil; areas = [:] }
}

/**
 * Notices in a window of their own above the app's, so one raised inside a sheet or a cover is seen too; every touch
 * outside a notice passes through to the app.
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
            let next = PassThroughWindow(windowScene: scene, notices: notices)
            let host = UIHostingController(rootView: PhoneNoticeStack(notices: notices))
            host.view.backgroundColor = .clear
            next.rootViewController = host
            // Above the app and its sheets, below the cover that hides the screen from the app switcher.
            next.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue + 1)
            next.isHidden = false
            overlay = next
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
    var body: some View {
        VStack(spacing: 8) {
            if let undo = notices.undo { PhoneNoticeCard(notice: undo, notices: notices) }
            if let failure = notices.failure { PhoneNoticeCard(notice: failure, notices: notices) }
            Spacer(minLength: 0)
        }
        .padding(.top, 4)
        .frame(maxWidth: .infinity)
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: notices.undo?.id)
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: notices.failure?.id)
    }
}

private struct PhoneNoticeCard: View {
    let notice: PhoneNotice
    let notices: PhoneNotices
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: notice.kind == .undo ? "checkmark.circle" : "exclamationmark.circle")
                .foregroundStyle(notice.kind == .undo ? PhoneTheme.muted : PhoneTheme.red).accessibilityHidden(true)
            Text(notice.words).font(.subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let action = notice.action {
                Button {
                    notices.dismiss(notice.id)
                    Task { await action.run() }
                } label: {
                    Text(action.title).font(.subheadline.weight(.semibold)).padding(.horizontal, 6)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).foregroundStyle(PhoneTheme.accent)
            }
            Button { notices.dismiss(notice.id) } label: {
                PhoneActionLabel("关闭", systemImage: "xmark", iconOnly: true)
                    .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
            }.buttonStyle(.plain)
        }
        .padding(.leading, 14)
        .background {
            RoundedRectangle(cornerRadius: 16).fill(PhoneTheme.raised).shadow(color: .black.opacity(0.14), radius: 8, y: 2)
                .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.5) }
        }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { notices.place(notice.id, $0) }
        .frame(maxWidth: 460).padding(.horizontal, 12)
        .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
        .gesture(DragGesture(minimumDistance: 12).onEnded { if $0.translation.height < -12 { notices.dismiss(notice.id) } })
        .task(id: notice.id) {
            let action = notice.action.map { "，" + $0.title } ?? ""
            UIAccessibility.post(notification: .announcement, argument: notice.words + action)
            guard !voiceOver else { return }
            do { try await Task.sleep(for: .seconds(notice.seconds)) } catch { return }
            notices.dismiss(notice.id)
        }
    }
}
