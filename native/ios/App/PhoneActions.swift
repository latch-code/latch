import SwiftUI

struct PhoneActionLabel: View {
    let title: String
    var systemImage: String?
    var iconOnly: Bool

    init(_ title: String, systemImage: String? = nil, iconOnly: Bool = false) {
        self.title = title
        self.systemImage = systemImage
        self.iconOnly = iconOnly
    }

    var body: some View {
        Group {
            if let systemImage {
                if iconOnly { Label(title, systemImage: systemImage).labelStyle(.iconOnly) }
                else { Label(title, systemImage: systemImage) }
            } else { Text(title) }
        }
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityLabel(title)
    }
}

/** Use for custom rows. A standard List NavigationLink already draws its disclosure indicator. */
struct PhoneNavigationLabel<Content: View>: View {
    var systemImage = "chevron.forward"
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 12) {
            content.frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: systemImage)
                .font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

struct PhoneActionStyle: ButtonStyle {
    enum Emphasis { case primary, secondary, quiet }

    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let emphasis: Emphasis

    init(_ emphasis: Emphasis) { self.emphasis = emphasis }

    func makeBody(configuration: Configuration) -> some View {
        let primary = emphasis == .primary
        let quiet = emphasis == .quiet
        let ink = configuration.role == .destructive ? PhoneTheme.red : PhoneTheme.ink
        let shape = RoundedRectangle(cornerRadius: 10)
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(primary ? PhoneTheme.canvas : ink)
            .padding(.horizontal, quiet ? 4 : 12)
            .frame(minWidth: 44, minHeight: 44)
            .background(primary ? ink : configuration.isPressed ? PhoneTheme.selectedRow : .clear, in: shape)
            .overlay { if emphasis == .secondary { shape.strokeBorder(PhoneTheme.lineStrong).allowsHitTesting(false) } }
            .contentShape(.interaction, Rectangle())
            // A pointer on iPad lights the control's own shape, as the Agent profile button does.
            .contentShape(.hoverEffect, shape)
            .hoverEffect(.highlight)
            .opacity(enabled ? (configuration.isPressed && primary ? 0.76 : 1) : 0.46)
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: configuration.isPressed)
    }
}
