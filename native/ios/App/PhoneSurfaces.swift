import SwiftUI

/**
 * What every surface is drawn with, so two of a kind look the same wherever they are. Corners: `tag` for a mark inside
 * a line of text, `control` for a field or a well inside a card, `card` for a card or a picture, `bubble` for a message,
 * `panel` for what floats over the page or holds cards, `dock` for the input. A button, chip, pill or search field that
 * stands alone is a capsule.
 */
enum PhoneSurface {
    enum Radius {
        static let tag: CGFloat = 6
        static let control: CGFloat = 10
        static let card: CGFloat = 14
        static let bubble: CGFloat = 18
        static let panel: CGFloat = 18
        static let dock: CGFloat = 26
    }

    /** The edge of a container and the ring of a control. */
    static let border: CGFloat = 0.75
    /** A rule between rows inside one surface. */
    static let divider: CGFloat = 0.5

    /** How far a surface stands off the page: a control or menu beside the input, or a panel laid over the page. */
    enum Lift {
        case control, panel

        func shadow(dark: Bool) -> (color: Color, radius: CGFloat, y: CGFloat) {
            switch self {
            case .control: (.black.opacity(dark ? 0.40 : 0.10), 10, 3)
            case .panel: (.black.opacity(dark ? 0.55 : 0.15), 18, 8)
            }
        }
    }
}

/**
 * A symbol's size and weight by the job it does, so two symbols doing the same job match. Each follows Dynamic Type.
 * A symbol set in a line of text takes that text's own font and needs none of these.
 */
enum PhoneIcon {
    /** A symbol that is a button by itself: copy, more, delete, close. */
    static let action = Font.subheadline.weight(.medium)
    /** A symbol before a row's title or a section's name. */
    static let leading = Font.footnote.weight(.medium)
    /** A chevron saying that a row opens or unfolds. */
    static let disclosure = Font.footnote.weight(.semibold)
    /** A symbol inside a chip, a caption or a state mark. */
    static let mark = Font.caption2.weight(.semibold)
}

private struct PhoneLift: ViewModifier {
    let lift: PhoneSurface.Lift
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let shadow = lift.shadow(dark: colorScheme == .dark)
        content.shadow(color: shadow.color, radius: shadow.radius, y: shadow.y)
    }
}

extension View {
    /** The one shadow of its level. Put it on the filled shape, under the border. */
    func phoneLift(_ lift: PhoneSurface.Lift) -> some View { modifier(PhoneLift(lift: lift)) }
}

/** A mark's place: beside a row's title, or the one mark of a page's or a card's own heading. */
enum PhoneMarkSize { case row, header }

private struct PhoneMark: ViewModifier {
    let tint: Color?
    let size: PhoneMarkSize
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        let dark = colorScheme == .dark
        content
            .font((size == .row ? Font.caption2 : .caption).weight(.medium))
            .foregroundStyle(tint ?? PhoneTheme.muted)
            // What a colour says, a warning first of all, wraps at the largest text sizes rather than being cut.
            .lineLimit(tint != nil && typeSize.isAccessibilitySize ? nil : 1)
            .padding(.horizontal, size == .row ? 6 : 8)
            .padding(.vertical, size == .row ? 2 : 3)
            .background((tint ?? PhoneTheme.ink).opacity(tint == nil ? (dark ? 0.10 : 0.055) : (dark ? 0.20 : 0.12)), in: Capsule())
    }
}

private struct PhoneTag: ViewModifier {
    let code: Bool
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .font(code ? .caption2.monospaced() : .caption2)
            .foregroundStyle(PhoneTheme.ink2)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(PhoneTheme.ink.opacity(colorScheme == .dark ? 0.10 : 0.055), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.tag, style: .continuous))
    }
}

extension View {
    /**
     * A state, a kind or a count written beside a title: a few words in a capsule washed with their own colour, or with
     * the ink when the colour says nothing. The wash reads on any surface, so it needs no ring.
     */
    func phoneMark(_ tint: Color? = nil, _ size: PhoneMarkSize = .row) -> some View { modifier(PhoneMark(tint: tint, size: size)) }

    /** A name somebody gave, beside other text: a tag, or with `code` a branch, a path or a command. */
    func phoneTag(code: Bool = false) -> some View { modifier(PhoneTag(code: code)) }

    /** A text field a person writes in, on a page or in a card. */
    func phoneField() -> some View {
        let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
        return textFieldStyle(.plain).padding(10).background(PhoneTheme.sunken, in: shape)
            .overlay { shape.strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border).allowsHitTesting(false) }
    }

    /** The one shape of a search field on a page or a sheet. */
    func phoneSearchField() -> some View {
        padding(.leading, 14).padding(.trailing, 4).frame(minHeight: 44).background(PhoneTheme.bubble, in: Capsule())
    }
}

/**
 * The surface of a control that floats over content: the system's glass where there is one, as the bar buttons and
 * the tab bar beside it are, and a tinted material with the floating edge before that.
 */
struct PhoneFloatingGlass<S: InsettableShape>: View {
    let shape: S

    var body: some View {
        Group {
            if #available(iOS 26, *) {
                Color.clear.glassEffect(.regular, in: shape)
            } else {
                ZStack {
                    shape.fill(.regularMaterial)
                    shape.fill(PhoneTheme.pop.opacity(0.88))
                }
                .overlay { shape.strokeBorder(PhoneTheme.floatLine, lineWidth: PhoneSurface.border) }
                .phoneLift(.control)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/**
 * The capsule that floats over a transcript above its input: one or more actions side by side, each a button with its
 * own 44-point target, drawn 36 points high. `PhoneFloatingPillRule` goes between two of them.
 */
struct PhoneFloatingPill<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        HStack(spacing: 0) { content }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(PhoneTheme.ink)
            .buttonStyle(PhoneFloatingPillPress())
            .background { PhoneFloatingGlass(shape: Capsule()).padding(.vertical, 4) }
    }
}

/** A pill action's label: an optional symbol at the text's own size and weight, and the words. */
struct PhoneFloatingPillLabel: View {
    var title: String?
    let systemImage: String

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: systemImage).accessibilityHidden(true)
            if let title { Text(title).monospacedDigit().lineLimit(1) }
        }
        .padding(.horizontal, title == nil ? 0 : 14)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
}

struct PhoneFloatingPillRule: View {
    var body: some View {
        Rectangle().fill(PhoneTheme.lineStrong).frame(width: PhoneSurface.border, height: 16).accessibilityHidden(true)
    }
}

private struct PhoneFloatingPillPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.55 : 1)
    }
}
