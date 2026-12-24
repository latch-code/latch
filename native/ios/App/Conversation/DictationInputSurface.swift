import SwiftUI
import UIKit

/// The editor and the UIKit press target remain the same views when the controls move into the footer.
struct DictationInputSurface<Menu: View, Editor: View, Microphone: View, Action: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var dictation: LocalDictation
    @Binding var focused: Bool
    var inSheet = false
    /// When true (e.g. focused or multi-line composer on mobile), expands cleanly to a 2-row card with 100%-wide editor above the toolbar.
    var expandedLayout = false
    @ViewBuilder let menu: () -> Menu
    @ViewBuilder let editor: () -> Editor
    @ViewBuilder let microphone: () -> Microphone
    @ViewBuilder let action: () -> Action

    private var arrival: AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 3))
    }

    var body: some View {
        let active = dictation.isActive
        let twoRow = !active && !inSheet && expandedLayout
        let showsDismissButton = focused && !active
        let cornerRadius: CGFloat = active ? PhoneSurface.Radius.panel : inSheet ? 16 : twoRow ? 22 : PhoneSurface.Radius.dock
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return DictationInputLayout(active: active, inSheet: inSheet, twoRow: twoRow, showsDismissButton: showsDismissButton) {
            ZStack { if !active { menu() } }.transaction { if !active { $0.animation = nil } }
            ZStack {
                editor()
                    .background {
                        Color.clear.contentShape(Rectangle())
                            .onTapGesture { focused = true }.accessibilityHidden(true)
                    }
            }
            HStack(spacing: 0) {
                if showsDismissButton { DismissKeyboardButton(focused: $focused) }
                microphone()
            }.transaction { if !active { $0.animation = nil } }
            ZStack { if !active { action() } }.transaction { if !active { $0.animation = nil } }
            ZStack {
                if active { DictationRecordingStatus(state: dictation).transition(arrival) }
            }.animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: active)
            ZStack {
                if active { DictationCancelButton(state: dictation).transition(arrival) }
            }.animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: active)
        }
        .fixedSize(horizontal: false, vertical: true)
        .background {
            shape.fill(inSheet && !active ? PhoneTheme.bubble : PhoneTheme.raised)
                .shadow(color: inSheet || colorScheme == .dark ? .clear : .black.opacity(0.06), radius: 8, y: 2)
        }
        .overlay {
            if active || !inSheet { shape.strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border).allowsHitTesting(false) }
        }
        .padding(.horizontal, inSheet ? 0 : 12)
    }
}

/** Keep the microphone and primary action anchored while the editor gains a keyboard control. */
private struct DismissKeyboardButton: UIViewRepresentable {
    @Binding var focused: Bool

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.setImage(UIImage(systemName: "keyboard.chevron.compact.down",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)), for: .normal)
        button.accessibilityIdentifier = "composer.dismiss-keyboard"
        button.accessibilityLabel = "收起键盘"
        button.accessibilityHint = "保留草稿，继续查看消息"
        button.addAction(UIAction { [weak button] _ in
            button?.window?.endEditing(true)
            focused = false
        }, for: .primaryActionTriggered)
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        button.tintColor = UIColor(PhoneTheme.ink2)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIButton, context: Context) -> CGSize? {
        CGSize(width: 44, height: 44)
    }
}

private struct DictationInputLayout: Layout {
    private enum Slot: Int, CaseIterable { case menu, editor, microphone, action, status, cancel }
    struct Cache {
        var key: Key?
        var frames: [CGRect] = []
    }
    struct Key: Equatable {
        let width: CGFloat
        let active: Bool
        let inSheet: Bool
        let twoRow: Bool
        let showsDismissButton: Bool
    }
    let active: Bool
    let inSheet: Bool
    let twoRow: Bool
    let showsDismissButton: Bool

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func updateCache(_ cache: inout Cache, subviews: Subviews) { cache.key = nil }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        let width = proposal.width ?? 320
        let positions = resolvedPositions(width: width, subviews: subviews, cache: &cache)
        let height = positions.map(\.maxY).max() ?? 0
        return CGSize(width: width, height: height + (active ? 7 : inSheet ? 8 : twoRow ? 6 : 4))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        let frames = resolvedPositions(width: bounds.width, subviews: subviews, cache: &cache)
        for (subview, frame) in zip(subviews, frames) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                anchor: .topLeading, proposal: ProposedViewSize(frame.size))
        }
    }

    private func resolvedPositions(width: CGFloat, subviews: Subviews, cache: inout Cache) -> [CGRect] {
        let key = Key(width: width, active: active, inSheet: inSheet, twoRow: twoRow, showsDismissButton: showsDismissButton)
        if cache.key == key { return cache.frames }
        let computed = positions(width: width, subviews: subviews)
        cache.key = key
        cache.frames = computed
        return computed
    }

    private func positions(width: CGFloat, subviews: Subviews) -> [CGRect] {
        var frames = Array(repeating: CGRect.zero, count: Slot.allCases.count)
        func size(_ slot: Slot, width: CGFloat? = nil) -> CGSize {
            subviews[slot.rawValue].sizeThatFits(ProposedViewSize(width: width, height: nil))
        }
        func place(_ slot: Slot, x: CGFloat, y: CGFloat, size: CGSize) {
            frames[slot.rawValue] = CGRect(origin: CGPoint(x: x, y: y), size: size)
        }
        let mic = size(.microphone)
        if active {
            let inset: CGFloat = 14
            let inner = max(0, width - 2 * inset)
            let editor = size(.editor, width: inner)
            let cancel = size(.cancel)
            let actionsWidth = cancel.width + 4 + mic.width
            let statusWidth = max(0, inner - actionsWidth - 8)
            let stacked = size(.status).width > statusWidth
            let status = size(.status, width: stacked ? inner : statusWidth)
            let footer = inset + max(26, editor.height) + 6
            let actionTop = stacked ? footer + status.height + 4 : footer
            let rowHeight = max(44, cancel.height, mic.height, stacked ? 0 : status.height)
            place(.editor, x: inset, y: inset, size: CGSize(width: inner, height: max(26, editor.height)))
            place(.status, x: inset, y: stacked ? footer : footer + (rowHeight - status.height) / 2, size: status)
            place(.cancel, x: width - inset - actionsWidth, y: actionTop + (rowHeight - cancel.height) / 2, size: cancel)
            place(.microphone, x: width - inset - mic.width, y: actionTop + (rowHeight - mic.height) / 2, size: mic)
        } else {
            let menu = size(.menu), action = size(.action)
            if inSheet {
                let inner = max(0, width - 28)
                let editor = size(.editor, width: inner)
                let footer = max(58, 14 + editor.height + 4)
                place(.editor, x: 14, y: 14, size: CGSize(width: inner, height: editor.height))
                place(.menu, x: 10, y: footer, size: menu)
                place(.microphone, x: width - 10 - mic.width, y: footer, size: mic)
            } else if twoRow {
                // Full-width top text area (~342pt on 390pt iPhone) with crisp bottom toolbar row.
                let padX: CGFloat = 14
                let topY: CGFloat = 12
                let inner = max(0, width - 2 * padX)
                let editor = size(.editor, width: inner)
                let editorH = max(24, editor.height)
                let rowHeight = max(44, menu.height, mic.height, action.height)
                let footerY = topY + editorH + 4
                let micX = width - 6 - action.width - (action.width > 0 ? 2 : 0) - mic.width
                place(.editor, x: padX, y: topY, size: CGSize(width: inner, height: editorH))
                place(.menu, x: 6, y: footerY + (rowHeight - menu.height) / 2, size: menu)
                place(.microphone, x: micX, y: footerY + (rowHeight - mic.height) / 2, size: mic)
                place(.action, x: width - 6 - action.width, y: footerY + (rowHeight - action.height) / 2, size: action)
            } else {
                let controls = [menu, mic, action]
                let spacing = CGFloat(controls.filter { $0.width > 0 }.count) * 4
                let editorWidth = max(0, width - 8 - spacing - controls.reduce(0) { $0 + $1.width })
                let editor = size(.editor, width: editorWidth)
                let height = max(44, editor.height + 16, menu.height, mic.height, action.height)
                let editorX = 4 + menu.width + (menu.width > 0 ? 4 : 0)
                let micX = width - 4 - action.width - (action.width > 0 ? 4 : 0) - mic.width
                place(.menu, x: 4, y: 4 + height - menu.height, size: menu)
                place(.editor, x: editorX, y: 4 + max(8, (height - editor.height) / 2),
                    size: CGSize(width: editorWidth, height: editor.height))
                place(.microphone, x: micX, y: 4 + height - mic.height, size: mic)
                place(.action, x: width - 4 - action.width, y: 4 + height - action.height, size: action)
            }
        }
        return frames
    }
}
