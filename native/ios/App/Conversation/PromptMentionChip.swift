import LatchNativeCore
import SwiftUI
import UIKit

/**
 * Unified native rounded highlight pill for both live composers (`LocalTextEditor` / `NSTextAttachment`)
 * and rendered chat bubbles (`Text(Image)`), featuring real dot-matrix mini avatars, per-Agent hues,
 * hairline borders, vertical breathing room, and `@MainActor` `NSCache` memoization for 120Hz scrolling.
 */
struct PromptMentionChip: Hashable {
    enum Icon: Hashable {
        case member(String?)
        case file
        case agent(PhoneAgentAvatar, String)
        case user
        case session
    }

    let marker: String
    let name: String
    let icon: Icon

    var usesFlexibleBoundaries: Bool {
        switch icon {
        case .agent, .user, .session: true
        case .member, .file: false
        }
    }

    @MainActor private static let imageCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 256
        return cache
    }()

    @MainActor private static func fileIcon(_ name: String, ink: UIColor, traits: UITraitCollection) -> UIImage? {
        let symbol: String
        switch (name as NSString).pathExtension.lowercased() {
        case "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "avif", "bmp", "tif", "tiff", "ico": symbol = "photo"
        case "mp4", "mov", "m4v", "webm", "mkv", "avi": symbol = "film"
        case "mp3", "m4a", "wav", "aac", "flac", "ogg", "opus": symbol = "waveform"
        case "xls", "xlsx", "csv", "tsv", "numbers": symbol = "tablecells"
        case "ppt", "pptx", "key": symbol = "rectangle.on.rectangle"
        case "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar": symbol = "doc.zipper"
        case "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "yml", "yaml", "toml", "py", "rb", "go", "rs",
             "java", "kt", "swift", "c", "cc", "cpp", "h", "hpp", "cs", "php", "sh", "zsh", "bash", "css",
             "scss", "htm", "html", "xml", "sql", "ipynb":
            return UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16), format: UIGraphicsImageRendererFormat(for: traits)).image { _ in
                let path = UIBezierPath()
                func stroke(_ points: [CGPoint]) {
                    guard let first = points.first else { return }
                    path.move(to: first)
                    for point in points.dropFirst() { path.addLine(to: point) }
                }
                stroke([CGPoint(x: 3, y: 1), CGPoint(x: 9, y: 1), CGPoint(x: 13, y: 5), CGPoint(x: 13, y: 15), CGPoint(x: 3, y: 15)])
                path.close()
                stroke([CGPoint(x: 9, y: 1), CGPoint(x: 9, y: 5), CGPoint(x: 13, y: 5)])
                stroke([CGPoint(x: 6.7, y: 8), CGPoint(x: 5, y: 9.7), CGPoint(x: 6.7, y: 11.4)])
                stroke([CGPoint(x: 9.2, y: 8), CGPoint(x: 10.9, y: 9.7), CGPoint(x: 9.2, y: 11.4)])
                ink.setStroke(); path.lineJoinStyle = .round; path.lineCapStyle = .round; path.lineWidth = 1.3; path.stroke()
            }
        default: symbol = "doc.text"
        }
        return UIImage(systemName: symbol)?.withTintColor(ink, renderingMode: .alwaysOriginal)
    }

    /** Draws a crisp Retina mini dot-matrix icon directly from `PhoneAgentMatrix` coordinates (zero SwiftUI view overhead). */
    @MainActor private static func agentMatrixIcon(
        avatar: PhoneAgentAvatar,
        hue: String,
        side: CGFloat,
        traits: UITraitCollection
    ) -> UIImage {
        let iconId = avatar.icon ?? PhoneAgentMatrix.fallbackIcon(bracket: avatar.bracket, eyes: avatar.eyes)
        let spec = PhoneAgentMatrix.spec(for: iconId) ?? PhoneAgentMatrix.all[0]
        let frame = spec.base
        let tintMode = avatar.tone == "tint"
        let accent = PhoneTheme.uiAgentHue(hue).resolvedColor(with: traits)
        let bodyColor = tintMode ? accent : UIColor.label.resolvedColor(with: traits)
        let shadeColor = bodyColor.withAlphaComponent(0.36)
        let cheekColor = accent.withAlphaComponent(0.55)
        let format = UIGraphicsImageRendererFormat(for: traits)
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { ctx in
            let cg = ctx.cgContext
            // Tight 5.5...34.5 crop matching `AgentFace` bare mode so tiny 14pt pills stay super crisp.
            let cropMin: CGFloat = 5.5
            let cropSpan: CGFloat = 29.0
            let scale = side / cropSpan
            let bodyHalf = CGFloat(PhoneAgentMatrix.bodyHalf) * scale
            let shadeHalf = CGFloat(PhoneAgentMatrix.shadeHalf) * scale
            let radius = max(0.35, CGFloat(PhoneAgentMatrix.dotCorner) * scale)

            func fillDots(_ dots: [PhoneAgentMatrix.Dot], half: CGFloat, color: UIColor) {
                guard !dots.isEmpty else { return }
                cg.setFillColor(color.cgColor)
                for dot in dots {
                    let cx = (CGFloat(dot.x) - cropMin) * scale
                    let cy = (CGFloat(dot.y) - cropMin) * scale
                    let rect = CGRect(x: cx - half, y: cy - half, width: half * 2, height: half * 2)
                    let path = UIBezierPath(roundedRect: rect, cornerRadius: radius)
                    cg.addPath(path.cgPath)
                }
                cg.fillPath()
            }

            fillDots(frame.shade, half: shadeHalf, color: shadeColor)
            fillDots(frame.body, half: bodyHalf, color: bodyColor)
            fillDots(frame.cheek, half: shadeHalf, color: cheekColor)
            fillDots(frame.accents, half: bodyHalf, color: accent)
            fillDots(frame.eyes, half: bodyHalf, color: accent)
        }
    }

    private func cacheKey(font: UIFont, traits: UITraitCollection, maxWidth: CGFloat) -> NSString {
        let dark = traits.userInterfaceStyle == .dark ? "d" : "l"
        let bucketWidth = Int((maxWidth / 8).rounded() * 8)
        let iconKey: String
        switch icon {
        case let .member(mark): iconKey = "m:\(mark ?? "")"
        case .file: iconKey = "f"
        case let .agent(avatar, hue): iconKey = "a:\(avatar.icon ?? avatar.bracket):\(avatar.tone):\(hue)"
        case .user: iconKey = "u"
        case .session: iconKey = "s"
        }
        return "\(iconKey)|\(name)|\(Int(round(font.pointSize * 10)))|\(dark)|\(Int(round(traits.displayScale)))|\(bucketWidth)" as NSString
    }

    @MainActor func renderedImage(font: UIFont, traits: UITraitCollection, maxWidth: CGFloat) -> UIImage {
        let key = cacheKey(font: font, traits: traits, maxWidth: maxWidth)
        if let cached = Self.imageCache.object(forKey: key) { return cached }

        let dark = traits.userInterfaceStyle == .dark
        let iconSide = round(font.pointSize * 0.88)
        let labelFont: UIFont
        let ink: UIColor
        let wash: UIColor
        let stroke: UIColor
        let glyph: UIImage?
        let displayText: String

        switch icon {
        case let .member(mark):
            labelFont = UIFont.systemFont(ofSize: font.pointSize * 0.90, weight: .medium)
            ink = UIColor.label.resolvedColor(with: traits)
            wash = PhoneTheme.uiDynamic(0x12121C, 0xFFFFFF, alpha: (0.06, 0.09)).resolvedColor(with: traits)
            stroke = PhoneTheme.uiDynamic(0x12121C, 0xFFFFFF, alpha: (0.12, 0.16)).resolvedColor(with: traits)
            let original = EngineTile.icon(mark, dark: dark)
            glyph = original?.renderingMode == .alwaysTemplate ? original?.withTintColor(ink, renderingMode: .alwaysOriginal) : original
            displayText = PhoneConversation.visible(name, preservingLayout: false)

        case .file:
            labelFont = UIFont.systemFont(ofSize: font.pointSize * 0.90, weight: .medium)
            ink = PhoneTheme.uiDynamic(0x1D52C4, 0x80AAFB).resolvedColor(with: traits)
            wash = PhoneTheme.uiDynamic(0x2461E0, 0x6B9BFA, alpha: (0.08, 0.14)).resolvedColor(with: traits)
            stroke = PhoneTheme.uiDynamic(0x2461E0, 0x6B9BFA, alpha: (0.20, 0.28)).resolvedColor(with: traits)
            glyph = Self.fileIcon(name, ink: ink, traits: traits)
            displayText = PhoneConversation.visible(name, preservingLayout: false)

        case let .agent(avatar, hue):
            labelFont = UIFont.systemFont(ofSize: font.pointSize * 0.89, weight: .medium)
            let baseHue = PhoneTheme.uiAgentHue(hue).resolvedColor(with: traits)
            ink = baseHue
            wash = baseHue.withAlphaComponent(dark ? 0.20 : 0.12)
            stroke = baseHue.withAlphaComponent(dark ? 0.36 : 0.26)
            glyph = Self.agentMatrixIcon(avatar: avatar, hue: hue, side: iconSide, traits: traits)
            displayText = PhoneConversation.visible(name, preservingLayout: false)

        case .user:
            labelFont = UIFont.systemFont(ofSize: font.pointSize * 0.89, weight: .medium)
            ink = PhoneTheme.uiDynamic(0x2D5BE3, 0x86B0FF).resolvedColor(with: traits)
            wash = PhoneTheme.uiDynamic(0x2D5BE3, 0x6B9BFA, alpha: (0.10, 0.20)).resolvedColor(with: traits)
            stroke = PhoneTheme.uiDynamic(0x2D5BE3, 0x6B9BFA, alpha: (0.24, 0.36)).resolvedColor(with: traits)
            glyph = UIImage(
                systemName: "person.fill",
                withConfiguration: UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.66, weight: .semibold)
            )?.withTintColor(ink, renderingMode: .alwaysOriginal)
            displayText = PhoneConversation.visible(name, preservingLayout: false)

        case .session:
            labelFont = UIFont.systemFont(ofSize: font.pointSize * 0.89, weight: .medium)
            ink = PhoneTheme.contentPathInk.resolvedColor(with: traits)
            wash = PhoneTheme.contentChipWash.resolvedColor(with: traits)
            stroke = ink.withAlphaComponent(dark ? 0.32 : 0.22)
            glyph = UIImage(
                systemName: "number",
                withConfiguration: UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.68, weight: .semibold)
            )?.withTintColor(ink, renderingMode: .alwaysOriginal)
            displayText = PhoneConversation.visible(name, preservingLayout: false)
        }

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let label = NSAttributedString(
            string: displayText,
            attributes: [.font: labelFont, .foregroundColor: ink, .paragraphStyle: paragraph]
        )

        let marginX: CGFloat = 2
        let marginY: CGFloat = 1.5
        let leading: CGFloat = 5.5
        let gap: CGFloat = 4
        let trailing: CGFloat = 6.5
        let hasGlyph = glyph != nil && (glyph?.size.width ?? 0) > 0
        let fixed = 2 * marginX + leading + (hasGlyph ? iconSide + gap : 0) + trailing
        let textWidth = min(ceil(label.size().width), labelFont.pointSize * 15, max(12, maxWidth - fixed))
        let pillHeight = max(20, ceil(labelFont.lineHeight) + 2)
        let canvasHeight = pillHeight + 2 * marginY
        let size = CGSize(width: fixed + textWidth, height: canvasHeight)

        let format = UIGraphicsImageRendererFormat(for: traits)
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let surface = CGRect(x: marginX, y: marginY, width: size.width - 2 * marginX, height: pillHeight)
            let cornerRadius = min(7.5, pillHeight * 0.36)
            let borderPath = UIBezierPath(roundedRect: surface.insetBy(dx: 0.4, dy: 0.4), cornerRadius: cornerRadius)
            wash.setFill()
            UIBezierPath(roundedRect: surface, cornerRadius: cornerRadius).fill()
            stroke.setStroke()
            borderPath.lineWidth = 0.75
            borderPath.stroke()

            var textX = surface.minX + leading
            if let glyph, glyph.size.width > 0, glyph.size.height > 0 {
                let targetSide: CGFloat
                switch icon {
                case .user, .session:
                    targetSide = round(iconSide * 0.78)
                default:
                    targetSide = iconSide
                }
                let scale = targetSide / max(glyph.size.width, glyph.size.height)
                let w = glyph.size.width * scale
                let h = glyph.size.height * scale
                glyph.draw(in: CGRect(
                    x: textX + (iconSide - w) / 2,
                    y: surface.midY - h / 2,
                    width: w,
                    height: h
                ))
                textX += iconSide + gap
            }
            label.draw(
                with: CGRect(
                    x: textX,
                    y: surface.midY - labelFont.lineHeight / 2,
                    width: textWidth,
                    height: labelFont.lineHeight
                ),
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine],
                context: nil
            )
        }
        Self.imageCache.setObject(image, forKey: key)
        return image
    }

    @MainActor func attachment(font: UIFont, traits: UITraitCollection, maxWidth: CGFloat) -> NSTextAttachment {
        let image = renderedImage(font: font, traits: traits, maxWidth: maxWidth)
        let result = NSTextAttachment(image: image)
        result.bounds = CGRect(x: 0, y: (font.capHeight - image.size.height) / 2, width: image.size.width, height: image.size.height)
        result.accessibilityLabel = marker
        return result
    }

    /** Inline SwiftUI `Text` embedding the exact same rounded pill for message bubbles (zero sharp-corner `AttributedString.backgroundColor`). */
    @MainActor func inlineText(font: UIFont, traits: UITraitCollection, maxWidth: CGFloat = 240) -> Text {
        let image = renderedImage(font: font, traits: traits, maxWidth: maxWidth)
        let offset = (font.capHeight - image.size.height) / 2
        return Text(Image(uiImage: image)).baselineOffset(offset)
    }
}
