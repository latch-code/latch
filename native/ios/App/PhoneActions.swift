import SwiftUI
import UIKit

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
    /** Nil on a row of a list of chats, where every row opens and the end of the row says its state. */
    var systemImage: String? = "chevron.forward"
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 12) {
            content.frame(maxWidth: .infinity, alignment: .leading)
            if let systemImage {
                Image(systemName: systemImage)
                    .font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                    .fixedSize()
                    .accessibilityHidden(true)
            }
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
        let shape = Capsule(style: .continuous)
        let visualHeight: CGFloat = capsule ? 36 : 44
        let pressMotion = PhoneMotion.fading(.micro, reduce: reduceMotion)
        configuration.label
            .contentTransition(.identity)
            .font(.subheadline.weight(.semibold))
            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            .minimumScaleFactor(typeSize.isAccessibilitySize ? 1 : 0.92)
            .foregroundStyle(primary ? PhoneTheme.canvas : ink)
            .padding(.horizontal, quiet ? 6 : 16)
            // Text taller than the minimum height still keeps room above and below inside the button's shape.
            .padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0)
            .frame(minWidth: visualHeight, minHeight: visualHeight)
            .background {
                shape
                    .fill(primary ? ink : PhoneTheme.selectedRow)
                    .animation(pressMotion) { fill in
                        fill.opacity(primary || configuration.isPressed ? 1 : 0)
                    }
                    .allowsHitTesting(false)
            }
            .overlay { if emphasis == .secondary { shape.strokeBorder(PhoneTheme.controlLine, lineWidth: PhoneSurface.border).allowsHitTesting(false) } }
            .contentShape(.hoverEffect, shape)
            .hoverEffect(.highlight)
            .padding(.vertical, capsule ? 4 : 0)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.interaction, Rectangle())
            // Strip SwiftUI Button's leaked highlight-release transaction (~0.47 s) while preserving explicit caller animations (e.g. PhoneMotion.panel)
            // and keeping tactile press feedback scoped strictly to opacity and scale.
            .animation(pressMotion) { view in
                view
                    .opacity(enabled ? (configuration.isPressed && primary ? 0.78 : 1) : 0.45)
                    .scaleEffect(configuration.isPressed && enabled && !reduceMotion ? 0.98 : 1)
            }
            .stripButtonReleaseTransaction(isPressed: configuration.isPressed)
            .layoutPriority(1)
    }
}

/**
 * A small action inside a banner, a card's footer or a row: a 30-point capsule in a 44-point target. `neutral` is a
 * wash and ring of the ink, which reads on any surface; a tone is that colour's wash, ring and ink, for the one action
 * its surface is about.
 */
struct PhoneChipStyle: ButtonStyle {
    enum Tone { case neutral, accent, amber, red }
    let tone: Tone
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var enabled
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ tone: Tone = .neutral) { self.tone = tone }

    func makeBody(configuration: Configuration) -> some View {
        let dark = colorScheme == .dark
        let hue: Color? = switch tone {
        case .neutral: nil
        case .accent: PhoneTheme.accent
        case .amber: PhoneTheme.amber
        case .red: PhoneTheme.red
        }
        let ink: Color = switch tone {
        case .neutral: PhoneTheme.ink
        case .accent: PhoneTheme.accentText
        case .amber: PhoneTheme.amber
        case .red: PhoneTheme.red
        }
        configuration.label
            .font(.caption.weight(.semibold))
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 12)
            // Larger text keeps room above and below inside the capsule.
            .padding(.vertical, typeSize.isAccessibilitySize ? 6 : 0)
            .frame(minHeight: 30)
            .background((hue ?? PhoneTheme.ink).opacity(hue == nil ? (dark ? 0.10 : 0.05) : (dark ? 0.22 : 0.14)), in: Capsule())
            .overlay {
                Capsule().strokeBorder((hue ?? PhoneTheme.ink).opacity(hue == nil ? (dark ? 0.18 : 0.14) : (dark ? 0.45 : 0.34)), lineWidth: PhoneSurface.border)
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .opacity(enabled ? (configuration.isPressed ? 0.65 : 1) : 0.45)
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
            .contentTransition(.identity)
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { view in
                view
                    .opacity(enabled && configuration.isPressed ? 0.82 : 1)
                    .scaleEffect(configuration.isPressed && enabled && !reduceMotion ? scale : 1)
            }
            .stripButtonReleaseTransaction(isPressed: configuration.isPressed)
    }
}

/**
 * SwiftUI's `Button` injects its own highlight-release animation (~0.47 s) into `ButtonStyle.makeBody`
 * across touch-up passes. When the button's action mutates sibling layout without `withAnimation`, that
 * leaked transaction animates the tapped button's frame across its stack. Capture the exact `Animation`
 * injected on the `isPressed: true -> false` transition and strip only that animation on immediate
 * follow-up passes, leaving explicit caller animations (e.g. `PhoneMotion.panel`) intact.
 */
@MainActor private final class ButtonReleaseTransactionFilter {
    private var wasPressed = false
    private var leakedRelease: Animation?
    private var leakedUntil: CFTimeInterval = 0

    func filter(_ transaction: inout Transaction, isPressed: Bool) {
        let now = CACurrentMediaTime()
        if isPressed {
            wasPressed = true
            leakedRelease = nil
            leakedUntil = 0
            transaction.animation = nil
            return
        }
        if wasPressed {
            wasPressed = false
            if let animation = transaction.animation {
                leakedRelease = animation
                leakedUntil = now + 0.15
                transaction.animation = nil
            }
            return
        }
        if let leaked = leakedRelease {
            if now <= leakedUntil, transaction.animation == leaked {
                transaction.animation = nil
            } else {
                leakedRelease = nil
                leakedUntil = 0
            }
        }
    }
}

private struct StripButtonReleaseTransaction: ViewModifier {
    let isPressed: Bool
    @State private var filter = ButtonReleaseTransactionFilter()

    func body(content: Content) -> some View {
        content.transaction { filter.filter(&$0, isPressed: isPressed) }
    }
}

extension View {
    func stripButtonReleaseTransaction(isPressed: Bool) -> some View {
        modifier(StripButtonReleaseTransaction(isPressed: isPressed))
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

/**
 * Coordinates compact NavigationSplitView pop deselection from Frame 0 (`viewWillAppear`) alongside UIKit's
 * interactive or animated transition coordinator, so returning to a root list fades the active row pill out with
 * the pop gesture instead of staying stuck until SwiftUI clears `List(selection:)` after `didShow`.
 */
@MainActor
final class PhoneCompactListSelectionCoordinator {
    private(set) var isClearingCompactSelection = false
    private let mountedViews = NSHashTable<PhoneListRowBackgroundView>.weakObjects()

    func register(_ view: PhoneListRowBackgroundView) {
        mountedViews.add(view)
    }

    func unregister(_ view: PhoneListRowBackgroundView) {
        mountedViews.remove(view)
    }

    func noteSelectionActivated() {
        guard isClearingCompactSelection else { return }
        isClearingCompactSelection = false
        for view in mountedViews.allObjects {
            view.syncAppearance(animated: false, insideTransition: false)
        }
    }

    func reset() {
        guard isClearingCompactSelection else { return }
        isClearingCompactSelection = false
        for view in mountedViews.allObjects {
            view.syncAppearance(animated: false, insideTransition: false)
        }
    }

    func beginCompactReturn(with coordinator: (any UIViewControllerTransitionCoordinator)?, animated: Bool) {
        isClearingCompactSelection = true
        if animated, let coordinator {
            coordinator.animate(alongsideTransition: { [weak self] _ in
                guard let self else { return }
                for view in self.mountedViews.allObjects {
                    view.syncAppearance(animated: false, insideTransition: true)
                }
            }, completion: { [weak self] context in
                guard let self, context.isCancelled else { return }
                self.isClearingCompactSelection = false
                for view in self.mountedViews.allObjects {
                    view.syncAppearance(animated: false, insideTransition: false)
                }
            })
        } else {
            for view in mountedViews.allObjects {
                view.syncAppearance(animated: animated, insideTransition: false)
            }
        }
    }
}

/**
 * Opaque canvas row background with an inset continuous-curve pill that responds on `touchesBegan` (`0 ms` via the
 * enclosing `UICollectionViewCell.isHighlighted`) and holds a quiet hairline-framed surface while selected.
 */
struct PhoneListRowBackground: UIViewRepresentable {
    let rowIdentity: AnyHashable
    let isSelected: Bool
    var coordinator: PhoneCompactListSelectionCoordinator? = nil
    var insets = UIEdgeInsets(top: 2.5, left: 8, bottom: 2.5, right: 8)
    var cornerRadius: CGFloat = 12

    func makeUIView(context: Context) -> PhoneListRowBackgroundView {
        let view = PhoneListRowBackgroundView()
        view.configure(
            rowIdentity: rowIdentity,
            isSelected: isSelected,
            coordinator: coordinator,
            insets: insets,
            cornerRadius: cornerRadius
        )
        return view
    }

    func updateUIView(_ uiView: PhoneListRowBackgroundView, context: Context) {
        uiView.configure(
            rowIdentity: rowIdentity,
            isSelected: isSelected,
            coordinator: coordinator,
            insets: insets,
            cornerRadius: cornerRadius
        )
    }
}

@MainActor
final class PhoneListRowBackgroundView: UIView {
    private let pillView = UIView()
    private var rowIdentity: AnyHashable?
    private var isSelectedRow = false
    private var isCellHighlighted = false
    private var pillInsets = UIEdgeInsets(top: 2.5, left: 8, bottom: 2.5, right: 8)
    private var pillCornerRadius: CGFloat = 12
    weak var coordinator: PhoneCompactListSelectionCoordinator?

    private weak var observedCell: UICollectionViewCell?
    private var highlightObservation: NSKeyValueObservation?
    private var installedConfigHandler = false

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor(PhoneTheme.canvas)
        isUserInteractionEnabled = false

        pillView.isUserInteractionEnabled = false
        pillView.layer.cornerCurve = .continuous
        pillView.layer.cornerRadius = pillCornerRadius
        pillView.alpha = 0
        addSubview(pillView)

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitDisplayScale.self]) { (self: Self, _) in
            self.refreshBorderAppearance()
        }
    }

    required init?(coder: NSCoder) { fatalError("unused") }

    func configure(
        rowIdentity: AnyHashable,
        isSelected: Bool,
        coordinator: PhoneCompactListSelectionCoordinator?,
        insets: UIEdgeInsets,
        cornerRadius: CGFloat
    ) {
        let sameRow = self.rowIdentity == rowIdentity
        let selectionChanged = self.isSelectedRow != isSelected
        if self.coordinator !== coordinator {
            self.coordinator?.unregister(self)
            self.coordinator = coordinator
            if window != nil { coordinator?.register(self) }
        }
        let geometryChanged = self.pillInsets != insets || self.pillCornerRadius != cornerRadius
        self.rowIdentity = rowIdentity
        self.isSelectedRow = isSelected
        self.pillInsets = insets
        self.pillCornerRadius = cornerRadius
        if geometryChanged { setNeedsLayout() }
        attachToCellIfNeeded()
        if sameRow && selectionChanged && window != nil {
            syncAppearance(animated: true, insideTransition: false)
        } else if !sameRow || selectionChanged {
            syncAppearance(animated: false, insideTransition: false)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = max(0, bounds.width - pillInsets.left - pillInsets.right)
        let height = max(0, bounds.height - pillInsets.top - pillInsets.bottom)
        pillView.frame = CGRect(x: pillInsets.left, y: pillInsets.top, width: width, height: height)
        pillView.layer.cornerRadius = pillCornerRadius
    }

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        attachToCellIfNeeded()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            coordinator?.register(self)
            attachToCellIfNeeded()
            syncAppearance(animated: false, insideTransition: false)
        } else {
            detachFromCell()
            coordinator?.unregister(self)
        }
    }

    private func attachToCellIfNeeded() {
        var cursor = superview
        var foundCell: UICollectionViewCell?
        while let node = cursor {
            if let cell = node as? UICollectionViewCell {
                foundCell = cell
                break
            }
            cursor = node.superview
        }
        guard foundCell !== observedCell else { return }
        detachFromCell()
        guard let cell = foundCell else { return }
        observedCell = cell
        isCellHighlighted = cell.isHighlighted
        highlightObservation = cell.observe(\.isHighlighted, options: [.new]) { [weak self] observed, _ in
            guard Thread.isMainThread else { return }
            MainActor.assumeIsolated {
                self?.setCellHighlighted(observed.isHighlighted)
            }
        }
        if cell.configurationUpdateHandler == nil {
            installedConfigHandler = true
            cell.configurationUpdateHandler = { [weak self] _, state in
                self?.setCellHighlighted(state.isHighlighted)
            }
        }
    }

    private func detachFromCell() {
        highlightObservation?.invalidate()
        highlightObservation = nil
        if installedConfigHandler, let cell = observedCell {
            cell.configurationUpdateHandler = nil
        }
        installedConfigHandler = false
        observedCell = nil
        isCellHighlighted = false
    }

    private func setCellHighlighted(_ highlighted: Bool) {
        guard isCellHighlighted != highlighted else { return }
        isCellHighlighted = highlighted
        if highlighted {
            // 0 ms tactile response on finger-down without waiting for gesture disambiguation or SwiftUI.
            syncAppearance(animated: false, insideTransition: false)
        } else {
            syncAppearance(animated: true, insideTransition: false)
        }
    }

    private var showsSelectedSurface: Bool {
        isSelectedRow && coordinator?.isClearingCompactSelection != true
    }

    private func refreshBorderAppearance() {
        guard !isCellHighlighted && (showsSelectedSurface || pillView.alpha > 0) else { return }
        pillView.layer.borderColor = PhoneTheme.rowSelectedBorder.resolvedColor(with: traitCollection).cgColor
        pillView.layer.borderWidth = 1.0 / max(traitCollection.displayScale, 2.0)
    }

    func syncAppearance(animated: Bool, insideTransition: Bool) {
        let highlighted = isCellHighlighted
        let selected = showsSelectedSurface
        let targetAlpha: CGFloat = (highlighted || selected) ? 1 : 0

        let applyColorsAndAlpha = {
            if highlighted {
                self.pillView.backgroundColor = PhoneTheme.rowPressedFill
                self.pillView.layer.borderWidth = 0
                self.pillView.layer.borderColor = nil
            } else if selected {
                self.pillView.backgroundColor = PhoneTheme.rowSelectedFill
                self.pillView.layer.borderColor = PhoneTheme.rowSelectedBorder.resolvedColor(with: self.traitCollection).cgColor
                self.pillView.layer.borderWidth = 1.0 / max(self.traitCollection.displayScale, 2.0)
            } else if self.pillView.backgroundColor == nil {
                self.pillView.backgroundColor = PhoneTheme.rowSelectedFill
            }
            // When fading out to alpha 0, retain the current fill and border so both dissolve smoothly without popping.
            self.pillView.alpha = targetAlpha
        }

        if insideTransition {
            applyColorsAndAlpha()
        } else if animated && window != nil {
            if targetAlpha > 0 && pillView.alpha == 0 {
                // Pre-seed surface color & border before fading alpha in so it never interpolates from stale transparent black.
                UIView.performWithoutAnimation {
                    if highlighted {
                        pillView.backgroundColor = PhoneTheme.rowPressedFill
                        pillView.layer.borderWidth = 0
                        pillView.layer.borderColor = nil
                    } else if selected {
                        pillView.backgroundColor = PhoneTheme.rowSelectedFill
                        pillView.layer.borderColor = PhoneTheme.rowSelectedBorder.resolvedColor(with: traitCollection).cgColor
                        pillView.layer.borderWidth = 1.0 / max(traitCollection.displayScale, 2.0)
                    }
                }
            }
            UIView.animate(
                withDuration: PhoneMotion.duration(.micro),
                delay: 0,
                options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut],
                animations: applyColorsAndAlpha
            )
        } else {
            UIView.performWithoutAnimation(applyColorsAndAlpha)
        }
    }
}

/**
 * Observes genuine UIKit return-to-sidebar transitions in a collapsed NavigationSplitView: drives interactive or
 * animated row pill deselection on `viewWillAppear` and notifies SwiftUI once `viewDidAppear` settles.
 */
struct PhoneCompactSidebarAppearanceBridge: UIViewControllerRepresentable {
    var coordinator: PhoneCompactListSelectionCoordinator? = nil
    var onReturnedToSidebar: (@MainActor (Bool) -> Void)? = nil

    func makeUIViewController(context: Context) -> Controller {
        Controller(coordinator: coordinator, onReturnedToSidebar: onReturnedToSidebar)
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.coordinator = coordinator
        controller.onReturnedToSidebar = onReturnedToSidebar
    }

    final class Controller: UIViewController {
        weak var coordinator: PhoneCompactListSelectionCoordinator?
        var onReturnedToSidebar: (@MainActor (Bool) -> Void)?
        private var wasHiddenInCollapsedSplit = false

        init(coordinator: PhoneCompactListSelectionCoordinator?, onReturnedToSidebar: (@MainActor (Bool) -> Void)?) {
            self.coordinator = coordinator
            self.onReturnedToSidebar = onReturnedToSidebar
            super.init(nibName: nil, bundle: nil)
        }

        required init?(coder: NSCoder) { fatalError("unused") }

        override func loadView() {
            let empty = UIView()
            empty.isUserInteractionEnabled = false
            empty.backgroundColor = .clear
            view = empty
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            guard splitViewController?.isCollapsed == true else { return }
            let presentingModal = presentedViewController != nil
                || navigationController?.presentedViewController != nil
                || splitViewController?.presentedViewController != nil
                || tabBarController?.presentedViewController != nil
            if !presentingModal {
                wasHiddenInCollapsedSplit = true
            }
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            guard let split = splitViewController, split.isCollapsed, wasHiddenInCollapsedSplit else { return }
            guard isInsideTopNavigationChild() else { return }
            coordinator?.beginCompactReturn(with: transitionCoordinator, animated: animated)
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            let returnedAfterHide = wasHiddenInCollapsedSplit
            wasHiddenInCollapsedSplit = false
            guard let split = splitViewController, split.isCollapsed else { return }
            guard isInsideTopNavigationChild() else { return }
            onReturnedToSidebar?(returnedAfterHide)
        }

        private func isInsideTopNavigationChild() -> Bool {
            guard let nav = navigationController, let top = nav.topViewController else { return true }
            var current: UIViewController? = self
            while let node = current {
                if node === top { return true }
                current = node.parent
            }
            return false
        }
    }
}

/**
 * A fold on a page or in a card: the whole heading opens it, and its arrow is the grey one every other row draws. Set at
 * the root; a fold that is a row of a system list keeps the list's own.
 */
struct PhoneFoldStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View { PhoneFold(configuration: configuration) }
}

private struct PhoneFold: View {
    let configuration: DisclosureGroupStyleConfiguration
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        let open = configuration.isExpanded
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { configuration.isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    configuration.label.foregroundStyle(.tint).multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.down")
                        .font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted).frame(width: 12)
                        .rotationEffect(.degrees(open ? 0 : layoutDirection == .rightToLeft ? 90 : -90))
                        .accessibilityHidden(true)
                }
                // A caption's heading is shorter than a finger: the row keeps the height of the tool rows beside it, and the
                // target reaches past it.
                .frame(minHeight: 24)
                .contentShape(Rectangle().inset(by: -10))
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "已展开" : "已折叠")
            if open { configuration.content.transition(.opacity) }
        }
        // What unfolds shows only as far as the fold has grown, never over the row below it.
        .clipShape(PhoneFoldEdge())
    }
}

/** Cuts at the bottom only: a card's edge and shadow at the sides stay whole. */
private struct PhoneFoldEdge: Shape {
    func path(in rect: CGRect) -> Path {
        Path(CGRect(x: rect.minX - 20, y: rect.minY - 20, width: rect.width + 40, height: rect.height + 21))
    }
}
