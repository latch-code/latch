import SwiftUI
import UIKit

/** The product's colour tokens, in the words of the desktop's: blue is for execution and ticks, amber for what waits on you, red for real failure. */
enum PhoneTheme {
    private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color { Color(uiDynamic(light, dark)) }
    /** The same pair for text drawn by TextKit, which takes UIKit colours. */
    static func uiDynamic(_ light: UInt32, _ dark: UInt32, alpha: (light: CGFloat, dark: CGFloat) = (1, 1)) -> UIColor {
        func color(_ value: UInt32, _ alpha: CGFloat) -> UIColor {
            UIColor(red: CGFloat(value >> 16 & 255) / 255, green: CGFloat(value >> 8 & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: alpha)
        }
        return UIColor { $0.userInterfaceStyle == .dark ? color(dark, alpha.dark) : color(light, alpha.light) }
    }
    static let uiInk = uiDynamic(0x18181B, 0xF4F4F5)
    static let uiInk2 = uiDynamic(0x3F3F46, 0xD4D4D8)
    static let uiMuted = uiDynamic(0x6A6A73, 0xA1A1AA)
    static let uiAccent = uiDynamic(0x2461E0, 0x2F6FEB)
    static let ink = Color(uiInk)
    static let ink2 = Color(uiInk2)
    static let muted = Color(uiMuted)
    /** WCAG AA >= 4.5:1 tertiary ink matching web tokens without dropping below readable contrast. */
    static let faint = dynamic(0x6E6E77, 0x8B8B95)
    static let uiCanvas = uiDynamic(0xFFFFFF, 0x111113)
    static let canvas = Color(uiCanvas)
    static let raised = dynamic(0xFFFFFF, 0x18181B)
    /** Elevated card and floating surface tokens so dark-mode cards & banners separate cleanly from canvas. */
    static let card = dynamic(0xFFFFFF, 0x222226)
    static let pop = dynamic(0xFFFFFF, 0x26262B)
    static let sunken = dynamic(0xF7F7F8, 0x0E0E10)
    static let bubble = dynamic(0xF1F1F3, 0x1E1E21)
    static let uiLine = uiDynamic(0xEBEBED, 0x2A2A2D)
    static let uiLineStrong = uiDynamic(0xDCDCE0, 0x38383B)
    static let line = Color(uiLine)
    static let selectedRow = dynamic(0xF7F7F8, 0x2A2A2D)
    /** Solid surface matching `rowSelectedFill` over `canvas`, for status-dot cutout rings on split sidebars. */
    static let rowSelectedSurface = dynamic(0xF3F3F5, 0x222225)
    static let rowPressedFill = uiDynamic(0x18181B, 0xFFFFFF, alpha: (0.065, 0.095))
    static let rowSelectedFill = uiDynamic(0x18181B, 0xFFFFFF, alpha: (0.045, 0.075))
    static let rowSelectedBorder = uiDynamic(0x18181B, 0xFFFFFF, alpha: (0.075, 0.11))
    static let lineStrong = Color(uiLineStrong)
    /** The edge of an opaque surface that floats over the page: a strong line by day, a light rim at night. */
    static let floatLine = Color(uiDynamic(0xDCDCE0, 0xFFFFFF, alpha: (1, 0.14)))
    /** The ring of an outlined control. At night it is a wash of white, so it shows on a card or a bar as well as on the page. */
    static let controlLine = Color(uiDynamic(0xDCDCE0, 0xFFFFFF, alpha: (1, 0.18)))
    static let accent = dynamic(0x2461E0, 0x2F6FEB)
    /** Accessible blue ink for text buttons, links, and inline accents (6.9:1 light & dark, matching web --accent-ink). */
    static let accentText = dynamic(0x1D52C4, 0x6B9BFA)
    /** Darkened light amber (#884A06, matching web --amber) so amber text passes AA even on 10-16% tinted badges. */
    static let amber = dynamic(0x884A06, 0xFBBF24)
    static let amberIcon = dynamic(0xD47306, 0xFBBF24)
    static let red = dynamic(0xB91C1C, 0xF87171)
    /** Filled destructive controls that carry white ink, matching web's --red-solid. */
    static let redSolid = dynamic(0xB91C1C, 0xDC2626)
    static let green = dynamic(0x15803D, 0x4ADE80)
    /** Links in a reply: blue words, as the web's --accent-ink. */
    static let accentInk = uiDynamic(0x1D52C4, 0x6B9BFA)
    /** Reply references use the desktop --content-path-ink and --content-chip-wash pair. */
    static let contentPathInk = uiDynamic(0x1D52C4, 0x80AAFB)
    static let contentChipWash = uiDynamic(0x2461E0, 0x6B9BFA, alpha: (0.05, 0.09))
    /** Inline code's chip, the web's --content-code-tint. */
    static let codeTint = uiDynamic(0xE2E5E8, 0x2C3135)
    /** Code colours by role, the web's --syn-* tokens. */
    enum Syntax: CaseIterable {
        case plain, keyword, string, comment, number, function, punctuation
        case type, attribute, property, `operator`, flag, variable, path
    }
    private static let synPlain = uiDynamic(0x27272A, 0xE4E4E7)
    private static let synPunctuation = uiDynamic(0x6A6A73, 0xA1A1AA)
    private static let synKeyword = uiDynamic(0x7C3AA8, 0xC8A2F0)
    private static let synString = uiDynamic(0x16794B, 0x7FD6A4)
    private static let synComment = uiDynamic(0x8B8B94, 0x71717A)
    private static let synNumber = uiDynamic(0xB45309, 0xF2A072)
    private static let synFunction = uiDynamic(0x0F6E78, 0x79D0D6)
    private static let synType = uiDynamic(0x1D52C4, 0x7DB0FA)
    private static let synAttribute = uiDynamic(0x9A5A16, 0xE6B47C)
    private static let synProperty = uiDynamic(0x1E56A0, 0x93C5FD)
    private static let synVariable = uiDynamic(0x9A3412, 0xFDBA74)
    private static let synPath = uiDynamic(0x0F6E78, 0x67E8F9)
    static func syntax(_ role: Syntax) -> UIColor {
        switch role {
        case .plain: synPlain
        case .punctuation, .operator: synPunctuation
        case .keyword: synKeyword
        case .string: synString
        case .comment: synComment
        case .number: synNumber
        case .function: synFunction
        case .type: synType
        case .attribute, .flag: synAttribute
        case .property: synProperty
        case .variable: synVariable
        case .path: synPath
        }
    }
    /** Terminal ANSI SGR palette matching web's --ansi-* content colours. */
    enum Ansi: CaseIterable {
        case red, green, yellow, blue, magenta, cyan, grey
    }
    private static let ansiRed = uiDynamic(0xB91C1C, 0xF87171)
    private static let ansiGreen = uiDynamic(0x15803D, 0x4ADE80)
    private static let ansiYellow = uiDynamic(0xB45309, 0xFBBF24)
    private static let ansiBlue = uiDynamic(0x1D52C4, 0x60A5FA)
    private static let ansiMagenta = uiDynamic(0x7C3AA8, 0xC084FC)
    private static let ansiCyan = uiDynamic(0x0F6E78, 0x22D3EE)
    private static let ansiGrey = uiDynamic(0x6A6A73, 0xA1A1AA)
    static func ansi(_ color: Ansi) -> UIColor {
        switch color {
        case .red: ansiRed
        case .green: ansiGreen
        case .yellow: ansiYellow
        case .blue: ansiBlue
        case .magenta: ansiMagenta
        case .cyan: ansiCyan
        case .grey: ansiGrey
        }
    }
    static let diffAddInk = uiDynamic(0x15803D, 0x4ADE80)
    static let diffRemoveInk = uiDynamic(0xB91C1C, 0xF87171)
    static let diffAddBg = uiDynamic(0x15803D, 0x4ADE80, alpha: (0.09, 0.13))
    static let diffRemoveBg = uiDynamic(0xB91C1C, 0xF87171, alpha: (0.09, 0.14))
    /** Text styles whose default size is the one drawn here before, so they follow Dynamic Type: 16, 15 and 13 pt. */
    static let body = Font.callout
    static let row = Font.subheadline.weight(.medium)
    static let caption = Font.footnote

    /** 我的 Agent's hues, the web's --agent-* tokens: muted, never red, orange, yellow, bright green or bright blue. */
    private static let agentHues: [String: (light: UInt32, dark: UInt32)] = [
        "neutral": (0x6B6B74, 0x9A9AA4), "ink": (0x3D4049, 0xB4B8C2), "slate": (0x5F7389, 0x8599B0), "pine": (0x4E7A68, 0x6FA18B),
        "plum": (0x8A5A7A, 0xB582A5), "wisteria": (0x7A72B8, 0x9D96D9), "cocoa": (0x8A6A55, 0xB08E77), "sand": (0xA88C5E, 0xC6AA7A),
        "moss": (0x7E8E5E, 0xA0B07E), "mist": (0x7F96AE, 0xA0B6CD),
        "cobalt": (0x466FB8, 0x7BA6EE), "teal": (0x348496, 0x6AC1D4), "rose": (0xA85C78, 0xD98CA8), "coral": (0xB8664E, 0xE08D72),
    ]
    static func agentHue(_ hue: String) -> Color {
        let pair = agentHues[hue] ?? agentHues["neutral"]!
        return dynamic(pair.light, pair.dark)
    }
    static func uiAgentHue(_ hue: String) -> UIColor {
        let pair = agentHues[hue] ?? agentHues["neutral"]!
        return uiDynamic(pair.light, pair.dark)
    }
    private static func mixHex(_ top: UInt32, _ base: UInt32, weight: Double) -> UInt32 {
        [16, 8, 0].reduce(UInt32(0)) { result, shift in
            let t = Double(top >> UInt32(shift) & 255), b = Double(base >> UInt32(shift) & 255)
            return result | UInt32((t * weight + b * (1 - weight)).rounded()) << UInt32(shift)
        }
    }
    /** The face's plate: 13% of the hue over the canvas, as the web mixes it over the surface. */
    static func agentPlate(_ hue: String) -> Color {
        let pair = agentHues[hue] ?? agentHues["neutral"]!
        return dynamic(mixHex(pair.light, 0xFFFFFF, weight: 0.13), mixHex(pair.dark, 0x111113, weight: 0.13))
    }
    /** Dot-matrix tile plate: quiet monochrome in spark tone (7% ink over surface); gentle 13% hue wash in tint tone. */
    static func agentMatrixPlate(_ hue: String, tint: Bool) -> Color {
        guard tint else {
            return dynamic(mixHex(0x18181B, 0xFFFFFF, weight: 0.07), mixHex(0xF4F4F5, 0x111113, weight: 0.07))
        }
        let pair = agentHues[hue] ?? agentHues["neutral"]!
        return dynamic(mixHex(pair.light, 0xFFFFFF, weight: 0.13), mixHex(pair.dark, 0x111113, weight: 0.13))
    }
    /** Dot-matrix tile hairline: neutral line in spark tone; soft hue-tinted edge in tint tone. */
    static func agentMatrixStroke(_ hue: String, tint: Bool) -> Color {
        guard tint else { return line }
        let pair = agentHues[hue] ?? agentHues["neutral"]!
        return dynamic(mixHex(pair.light, 0xEBEBED, weight: 0.28), mixHex(pair.dark, 0x2A2A2D, weight: 0.28))
    }
}

/**
 * A size no text style has (14 pt, a 10 pt chevron), drawn exactly at the default setting and grown with Dynamic Type as
 * `style` grows. Sizes a text style has use that style instead.
 */
private struct ScaledSystemFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    let weight: Font.Weight
    let design: Font.Design
    init(size: CGFloat, weight: Font.Weight, design: Font.Design, style: Font.TextStyle) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
        self.weight = weight
        self.design = design
    }
    func body(content: Content) -> some View { content.font(.system(size: size, weight: weight, design: design)) }
}

extension View {
    func scaledFont(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default, relativeTo style: Font.TextStyle = .subheadline) -> some View {
        modifier(ScaledSystemFont(size: size, weight: weight, design: design, style: style))
    }
}

/** These marks are loose files in the bundle, which SwiftUI's named images do not look through. */
func bundled(_ name: String) -> Image { UIImage(named: name).map(Image.init(uiImage:)) ?? Image(systemName: "cpu") }

/** WidgetKit rejects images much larger than their view. */
@MainActor func widgetImage(_ name: String, points: CGFloat) -> Image? {
    guard let source = UIImage(named: name) else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 3
    let size = CGSize(width: points, height: points)
    let small = UIGraphicsImageRenderer(size: size, format: format).image { _ in
        source.draw(in: CGRect(origin: .zero, size: size))
    }
    return Image(uiImage: small)
}

/** An engine's own mark, the app's own icon for the built-in engine, or a neutral glyph. Never a letter. */
struct EngineTile: View {
    /** The Host's key for its icon; nil draws the neutral glyph. */
    let mark: String?
    var size: CGFloat = 16
    @Environment(\.colorScheme) private var scheme
    private static let marks: [String: (light: String, dark: String, mono: Bool)] = [
        "codex": ("brand-codex", "brand-codex", false), "pi": ("brand-pi", "brand-pi", false),
        "opencode": ("brand-opencode-light", "brand-opencode-dark", false), "dsh": ("brand-deepseek-harness", "brand-deepseek-harness", true),
        "qwen": ("brand-qwen-code", "brand-qwen-code", false), "goose": ("brand-goose", "brand-goose", true),
        "claude-agent": ("brand-claude", "brand-claude", false),
        "cursor": ("brand-cursor-light", "brand-cursor-dark", false),
        "grok": ("brand-grok-dark", "brand-grok-light", false),
        "antigravity": ("brand-antigravity", "brand-antigravity", false),
        "copilot": ("brand-copilot", "brand-copilot", true),
        "kimi": ("brand-kimi-code", "brand-kimi-code", true),
        "kiro": ("brand-kiro", "brand-kiro", false),
        "kilo": ("brand-kilo", "brand-kilo", true),
        "cline": ("brand-cline", "brand-cline", true),
        "auggie": ("brand-auggie", "brand-auggie", true),
        "droid": ("brand-factory-droid", "brand-factory-droid", true),
        "devin": ("brand-devin", "brand-devin", true),
        "codebuddy": ("brand-codebuddy", "brand-codebuddy", true),
        "hermes": ("brand-hermes-light", "brand-hermes-dark", false),
        "mimo": ("brand-mimo-light", "brand-mimo-dark", false),
        "qoder": ("brand-qoder", "brand-qoder", true),
        "omp": ("brand-omp", "brand-omp", false),
        "mistral-vibe": ("brand-mistral-vibe", "brand-mistral-vibe", false),
    ]
    /** Native menus require an Image label, not the tile's composed View. */
    static func menuImage(_ mark: String?, scheme: ColorScheme) -> Image {
        icon(mark, dark: scheme == .dark).map(Image.init(uiImage:)) ?? Image(systemName: "cpu")
    }
    static func icon(_ mark: String?, dark: Bool) -> UIImage? {
        if mark == "latch" { return UIImage(named: "LatchMark")?.withRenderingMode(.alwaysOriginal) }
        guard let art = mark.flatMap({ marks[$0] }), let image = UIImage(named: dark ? art.dark : art.light) else {
            return UIImage(systemName: "cpu")?.withRenderingMode(.alwaysTemplate)
        }
        return image.withRenderingMode(art.mono ? .alwaysTemplate : .alwaysOriginal)
    }
    /**
     * A copy drawn `points` wide, for a widget: WidgetKit keeps no image far larger than it is shown, and some marks are
     * vectors a thousand points across. Mono marks come back as templates for the ink to tint.
     */
    static func smallImage(_ mark: String?, scheme: ColorScheme, points: CGFloat) -> Image? {
        guard let art = mark.flatMap({ marks[$0] }) else { return nil }
        return widgetImage(scheme == .dark ? art.dark : art.light, points: points)?.renderingMode(art.mono ? .template : .original)
    }
    var body: some View {
        Group {
            if mark == "latch" {
                bundled("LatchMark").resizable().interpolation(.high).clipShape(RoundedRectangle(cornerRadius: size * 0.22))
                    // Its charcoal tile would merge with a dark ground.
                    .overlay { if scheme == .dark { RoundedRectangle(cornerRadius: size * 0.22).stroke(PhoneTheme.lineStrong, lineWidth: 0.5) } }
            } else if mark.flatMap({ Self.marks[$0] }) != nil {
                Self.menuImage(mark, scheme: scheme).resizable().interpolation(.high)
                    .foregroundStyle(PhoneTheme.ink)
            } else {
                Image(systemName: "cpu").resizable().scaledToFit().foregroundStyle(PhoneTheme.muted)
            }
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
}
