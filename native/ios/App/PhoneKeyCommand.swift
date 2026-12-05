import SwiftUI

/**
 * A hardware-keyboard shortcut with no button on screen. Its title is what iPad lists while ⌘ is held; VoiceOver and
 * touches never reach it.
 */
struct PhoneKeyCommand: View {
    let title: String
    let key: KeyEquivalent
    var modifiers: EventModifiers = .command
    var enabled = true
    let run: () -> Void
    var body: some View {
        Button(title, action: run).keyboardShortcut(key, modifiers: modifiers).disabled(!enabled)
            .opacity(0).frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true)
    }
}
