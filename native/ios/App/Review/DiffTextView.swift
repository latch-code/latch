import LatchNativeCore
import SwiftUI
import UIKit

/**
 * A run of diff lines in a read-only TextKit 2 view: monospaced, a line-number gutter, the added and removed lines on
 * pale green and red, picked lines in pale blue and lines a note covers marked in the gutter. A tap on a line picks it.
 * The text is not selectable, so nothing is copied or dragged out of it.
 */
struct DiffTextView: UIViewRepresentable {
    let lines: [PhoneReviewLine]
    let selection: PhoneLineSelection?
    let noted: Set<Int>
    let onTap: ((PhoneReviewLine) -> Void)?
    @Environment(\.colorScheme) private var scheme

    func makeUIView(context: Context) -> DiffLinesView {
        let view = DiffLinesView(usingTextLayoutManager: true)
        view.isEditable = false; view.isSelectable = false; view.isScrollEnabled = false
        view.backgroundColor = .clear; view.textContainerInset = UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 8)
        view.textContainer.lineFragmentPadding = 0
        view.textDragInteraction?.isEnabled = false
        if #available(iOS 18, *) { view.writingToolsBehavior = .none }
        view.adjustsFontForContentSizeCategory = false
        view.isAccessibilityElement = true
        view.accessibilityLabel = "差异代码行"
        view.accessibilityTraits = .adjustable
        view.activateLine = { [weak coordinator = context.coordinator] index in coordinator?.activate(index) ?? false }
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        view.addGestureRecognizer(tap)
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }
    func updateUIView(_ view: DiffLinesView, context: Context) {
        context.coordinator.parent = self
        view.canSelectLine = onTap != nil
        let tones = lines.enumerated().map { index, line -> DiffLinesView.Tone in
            if selection?.contains(line) == true { return .picked }
            switch line.kind { case .add: return .add; case .remove: return .remove; case .context: return .plain }
        }
        let key = DiffLinesView.Key(lines: lines, tones: tones, noted: noted, dark: scheme == .dark)
        guard view.key != key else { return }
        view.key = key
        view.attributedText = Self.text(lines, noted: noted)
        view.tones = tones
        view.setNeedsLayout()
        view.invalidateIntrinsicContentSize()
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: DiffLinesView, context: Context) -> CGSize? {
        let width = proposal.width ?? 320
        return CGSize(width: width, height: uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
    }
    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    static func text(_ lines: [PhoneReviewLine], noted: Set<Int>) -> NSAttributedString {
        let font = UIFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        let gutter = max(3, String(lines.compactMap { max($0.oldLine ?? 0, $0.newLine ?? 0) }.max() ?? 0).count)
        let out = NSMutableAttributedString()
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byCharWrapping
        // A wrapped line continues under its text, not under the number.
        paragraph.headIndent = CGFloat(gutter + 3) * font.pointSize * 0.6
        for (index, line) in lines.enumerated() {
            let number = line.number(on: line.side).map(String.init) ?? ""
            let pad = String(repeating: " ", count: max(0, gutter - number.count))
            let mark = noted.contains(index) ? "▍" : line.kind == .add ? "+" : line.kind == .remove ? "−" : " "
            let gutterColor: UIColor = noted.contains(index) ? UIColor(PhoneTheme.amberIcon) : UIColor(PhoneTheme.faint)
            out.append(NSAttributedString(string: pad + number + " ", attributes: [.font: font, .foregroundColor: UIColor(PhoneTheme.faint), .paragraphStyle: paragraph]))
            out.append(NSAttributedString(string: mark + " ", attributes: [.font: font, .foregroundColor: gutterColor, .paragraphStyle: paragraph]))
            // Hidden and bidirectional characters are drawn as \u{XXXX}, as everywhere in the App, never acted on.
            let shown = PhoneConversation.visible(line.text)
            out.append(NSAttributedString(string: shown + (index < lines.count - 1 ? "\n" : ""),
                attributes: [.font: font, .foregroundColor: UIColor(PhoneTheme.ink), .paragraphStyle: paragraph]))
        }
        return out
    }

    @MainActor final class Coordinator: NSObject {
        var parent: DiffTextView
        init(parent: DiffTextView) { self.parent = parent }
        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? DiffLinesView, let index = view.line(at: gesture.location(in: view)) else { return }
            _ = activate(index)
        }
        func activate(_ index: Int) -> Bool {
            guard let onTap = parent.onTap, parent.lines.indices.contains(index) else { return false }
            let line = parent.lines[index]
            guard line.number(on: line.side) != nil else { return false }
            onTap(line)
            return true
        }
    }
}

/** The text view under a diff run: each line's fragment paints its full width behind the text, as TextKit 2 lays it out. */
final class DiffLinesView: UITextView, @preconcurrency NSTextLayoutManagerDelegate {
    enum Tone: Equatable { case plain, add, remove, picked }
    struct Key: Equatable { let lines: [PhoneReviewLine]; let tones: [Tone]; let noted: Set<Int>; let dark: Bool }
    var key: Key? {
        didSet {
            if oldValue?.lines != key?.lines {
                accessibilityLine = key?.tones.firstIndex(of: .picked) ?? 0
            } else if oldValue?.tones != key?.tones, let tones = key?.tones,
                      tones.indices.contains(accessibilityLine), tones[accessibilityLine] != .picked,
                      let picked = tones.firstIndex(of: .picked) {
                accessibilityLine = picked
            }
            updateAccessibilityLine()
        }
    }
    var tones: [Tone] = [] { didSet { relayout() } }
    var canSelectLine = false { didSet { if canSelectLine != oldValue { updateAccessibilityLine() } } }
    var activateLine: ((Int) -> Bool)?
    private var accessibilityLine = 0
    private lazy var selectAccessibilityLine = UIAccessibilityCustomAction(name: "选择当前行") { [weak self] _ in
        self?.accessibilityActivate() ?? false
    }
    /** Where each line starts, in UTF-16 units of the text. */
    private var starts: [Int] = []
    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        textLayoutManager?.delegate = self
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: DiffLinesView, _) in view.relayout() }
    }
    required init?(coder: NSCoder) { nil }
    override var attributedText: NSAttributedString! {
        didSet {
            var offset = 0
            starts = (attributedText?.string ?? "").components(separatedBy: "\n").map { line in defer { offset += line.utf16.count + 1 }; return offset }
        }
    }
    private func relayout() {
        guard let manager = textLayoutManager else { return }
        // The text view makes its layout manager after init: take it over here, before the fragments are made again.
        if manager.delegate !== self { manager.delegate = self }
        manager.invalidateLayout(for: manager.documentRange)
        setNeedsLayout()
    }
    private var laidWidth: CGFloat = 0
    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.width != laidWidth { laidWidth = bounds.width; relayout() }
    }
    func color(_ index: Int) -> UIColor? {
        guard tones.indices.contains(index) else { return nil }
        let dark = traitCollection.userInterfaceStyle == .dark
        switch tones[index] {
        case .plain: return nil
        case .add: return UIColor(PhoneTheme.green).withAlphaComponent(dark ? 0.16 : 0.10)
        case .remove: return UIColor(PhoneTheme.red).withAlphaComponent(dark ? 0.16 : 0.09)
        case .picked: return UIColor(PhoneTheme.accent).withAlphaComponent(0.18)
        }
    }
    func index(of location: NSTextLocation) -> Int? {
        guard let manager = textLayoutManager else { return nil }
        let offset = manager.offset(from: manager.documentRange.location, to: location)
        var first = 0, end = starts.count
        while first < end {
            let middle = first + (end - first) / 2
            if starts[middle] <= offset { first = middle + 1 }
            else { end = middle }
        }
        return first == 0 ? nil : first - 1
    }
    func textLayoutManager(_ manager: NSTextLayoutManager, textLayoutFragmentFor location: any NSTextLocation, in element: NSTextElement) -> NSTextLayoutFragment {
        let fragment = LineFragment(textElement: element, range: element.elementRange)
        fragment.fill = index(of: location).flatMap(color)
        fragment.width = bounds.width
        return fragment
    }
    func line(at point: CGPoint) -> Int? {
        guard let manager = textLayoutManager,
              let fragment = manager.textLayoutFragment(for: CGPoint(x: 1, y: point.y - textContainerInset.top)) else { return nil }
        return index(of: fragment.rangeInElement.location)
    }
    /** Adjusting goes through logical lines even when TextKit wraps a long line into several rows. */
    override func accessibilityIncrement() { moveAccessibilityLine(1) }
    override func accessibilityDecrement() { moveAccessibilityLine(-1) }

    private func moveAccessibilityLine(_ by: Int) {
        guard let lines = key?.lines, lines.indices.contains(accessibilityLine + by) else { return }
        accessibilityLine += by
        updateAccessibilityLine()
    }

    private func updateAccessibilityLine() {
        guard let key, key.lines.indices.contains(accessibilityLine) else {
            accessibilityValue = nil
            accessibilityCustomActions = nil
            return
        }
        let line = key.lines[accessibilityLine]
        let side: String
        switch line.kind {
        case .add: side = line.newLine.map { "新增，第 \($0) 行" } ?? "新增"
        case .remove: side = line.oldLine.map { "删除，原第 \($0) 行" } ?? "删除"
        case .context:
            if let old = line.oldLine, let new = line.newLine, old != new { side = "未改动，原第 \(old) 行，现第 \(new) 行" }
            else { side = (line.newLine ?? line.oldLine).map { "第 \($0) 行，未改动" } ?? "未改动" }
        }
        let shown = PhoneConversation.visible(line.text)
        let selected = key.tones[accessibilityLine] == .picked ? "，已选中" : ""
        let noted = key.noted.contains(accessibilityLine) ? "，有反馈" : ""
        let canSelect = canSelectLine && line.number(on: line.side) != nil
        let text = shown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "空行" : shown
        accessibilityValue = "本段第 \(accessibilityLine + 1) 行，共 \(key.lines.count) 行。" + side + selected + noted + "。" + text
        accessibilityHint = canSelect ? "上下轻扫切换代码行。双击选择当前行。" : "上下轻扫浏览代码行。"
        accessibilityCustomActions = canSelect ? [selectAccessibilityLine] : nil
    }

    override func accessibilityActivate() -> Bool {
        guard canSelectLine else { return false }
        return activateLine?(accessibilityLine) ?? false
    }
}

/** One line, its background across the whole width. */
final class LineFragment: NSTextLayoutFragment {
    var fill: UIColor?
    var width: CGFloat = 0
    override var renderingSurfaceBounds: CGRect {
        let base = super.renderingSurfaceBounds
        return base.union(CGRect(x: -layoutFragmentFrame.minX, y: 0, width: max(width, layoutFragmentFrame.width), height: layoutFragmentFrame.height))
    }
    override func draw(at point: CGPoint, in context: CGContext) {
        if let fill {
            context.saveGState()
            context.setFillColor(fill.cgColor)
            context.fill(CGRect(x: point.x - layoutFragmentFrame.minX, y: point.y, width: max(width, layoutFragmentFrame.width), height: layoutFragmentFrame.height))
            context.restoreGState()
        }
        super.draw(at: point, in: context)
    }
}
