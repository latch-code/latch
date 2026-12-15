import SwiftUI

struct PhoneActionLabel: View {
    let title: String
    var systemImage: String?
    var iconOnly: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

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
        .lineLimit(iconOnly || typeSize.isAccessibilitySize ? nil : 1)
        // At accessibility sizes a symbol outgrows the 44 pt target, and neighbouring icons would touch.
        .padding(.horizontal, iconOnly && typeSize.isAccessibilitySize ? 6 : 0)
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
                .fixedSize()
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
    @Environment(\.dynamicTypeSize) private var typeSize
    let emphasis: Emphasis
    let capsule: Bool

    init(_ emphasis: Emphasis, capsule: Bool = false) {
        self.emphasis = emphasis
        self.capsule = capsule
    }

    func makeBody(configuration: Configuration) -> some View {
        let primary = emphasis == .primary
        let quiet = emphasis == .quiet
        let ink = configuration.role == .destructive ? PhoneTheme.red : PhoneTheme.ink
        let shape = RoundedRectangle(cornerRadius: capsule ? 999 : 10, style: .continuous)
        let visualHeight: CGFloat = capsule ? 36 : 44
        configuration.label
            .font(.subheadline.weight(.semibold))
            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            .minimumScaleFactor(typeSize.isAccessibilitySize ? 1 : 0.92)
            .foregroundStyle(primary ? PhoneTheme.canvas : ink)
            .transaction { $0.animation = nil }
            .padding(.horizontal, quiet ? 6 : 12)
            // Text taller than the minimum height still keeps room above and below inside the button's shape.
            .padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0)
            .frame(minWidth: visualHeight, minHeight: visualHeight)
            .background(primary ? ink : configuration.isPressed ? PhoneTheme.selectedRow : .clear, in: shape)
            .overlay { if emphasis == .secondary { shape.strokeBorder(PhoneTheme.lineStrong).allowsHitTesting(false) } }
            .contentShape(.hoverEffect, shape)
            .hoverEffect(.highlight)
            .padding(.vertical, capsule ? 4 : 0)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.interaction, Rectangle())
            .opacity(enabled ? (configuration.isPressed && primary ? 0.78 : 1) : 0.45)
            .scaleEffect(configuration.isPressed && enabled && !reduceMotion ? 0.98 : 1)
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: configuration.isPressed)
            .layoutPriority(1)
    }
}

/**
 * Tactile press feedback for concentric composer circle and capsule buttons without altering their token fills
 * or leaking press animations into label text and frame geometry.
 */
struct PhonePressStyle: ButtonStyle {
    var scale: CGFloat = 0.96
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .transaction { $0.animation = nil }
            .opacity(enabled && configuration.isPressed ? 0.82 : 1)
            .scaleEffect(configuration.isPressed && enabled && !reduceMotion ? scale : 1)
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: configuration.isPressed)
    }
}

/**
 * Caps a control's width to `maxWidth` (and the parent's proposal) without greedily expanding short titles to `maxWidth`,
 * preventing toolbar titles and menus from stretching across navigation bars and squeezing neighbouring items.
 */
struct PhoneCappedWidth: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let limit = max(0, min(maxWidth, proposal.width ?? maxWidth))
        let natural = subview.sizeThatFits(ProposedViewSize(width: nil, height: proposal.height))
        if natural.width <= limit {
            return natural
        }
        let constrained = subview.sizeThatFits(ProposedViewSize(width: limit, height: proposal.height))
        return CGSize(width: min(limit, constrained.width), height: constrained.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let subview = subviews.first else { return }
        subview.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(bounds.size))
    }
}

extension View {
    func cappedWidth(_ maxWidth: CGFloat) -> some View {
        PhoneCappedWidth(maxWidth: maxWidth) { self }
    }
}
