import LatchNativeCore
import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

private enum ConversationAnchor: Hashable { case latest }

enum ConversationFindMode: Identifiable {
    case search, questions
    var id: Self { self }
}

/**
 * Scroll callbacks and the reading controls share the same reference throughout a session.
 * Streaming reveal pacing observes only scrolling and the reading mode.
 */
@MainActor @Observable final class ConversationScrollActivity {
    var away = false
    var showsReturnPill = false
    var scrolling = false
}

extension EnvironmentValues {
    @Entry var conversationScrollActivity: ConversationScrollActivity? = nil
    @Entry var scrollStabilizer: ConversationScrollStabilizer? = nil
    @Entry var scrollBookmark: ConversationScrollBookmark? = nil
}

struct ConversationReader<Content: View>: View {
    @EnvironmentObject private var model: PhoneModel
    let session: String
    let contentEpoch: UUID
    let offersTurnIndex: Bool
    @Binding var finding: ConversationFindMode?
    /** When true (Personal Agent chat), always enter directly at the latest message instead of restoring an older reading anchor. */
    var startAtLatest: Bool = false
    var submittedPrompt: String? = nil
    /** Changes each time earlier messages join above; what is on screen then keeps its place. */
    var prepends = 0
    /** The turns shown; iOS 17 brings the one that was first back to the top after earlier messages join above it. */
    var turnIds: [String] = []
    /** A real lazy child to materialize if SwiftUI rendered only the trailing scroll target. */
    var tailTurnId: String?
    /** Resolves a turn ID's current index when a large LazyVStack prepend estimate undershoots by > 1 screen. */
    var turnIndexOf: ((String) -> Int?)? = nil
    let messageCount: Int
    /** Called early while scrolling up so the next earlier-message page can prefetch before reaching the top. */
    var prefetchEarlier: (() -> Void)? = nil
    /** Called as the reader moves up to within a few rows of the first message shown. */
    var nearStart: (() -> Void)? = nil
    @ViewBuilder var content: Content
    @Namespace private var viewport
    @State private var away = false
    @State private var needsHistory = false
    @State private var movement = ReadingMovement()
    @State private var pendingTurn: String?
    @State private var selectedTurn: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let fillPage = needsHistory && model.sessionId == session ? model.earlierPage : nil
        Group {
            if #available(iOS 18, *) {
                ModernConversationReader(session: session, offersTurnIndex: offersTurnIndex, startAtLatest: startAtLatest, submittedPrompt: submittedPrompt,
                    prepends: prepends, tailTurnId: tailTurnId, turnIndexOf: turnIndexOf, messageCount: messageCount, prefetchEarlier: prefetchEarlier, nearStart: nearStart,
                    needsHistory: $needsHistory, selectedTurn: $selectedTurn, openIndex: openIndex, content: { content })
            } else {
                legacyBody
            }
        }
        // Cached -> verified and a whole page of folded tools can both leave geometry unchanged.
        // Let lazy layout settle between reads and bound automatic work even if every page folds into one row.
        .task(id: fillPage) {
            guard let fillPage else { return }
            do { try await Task.sleep(for: .milliseconds(32)) } catch { return }
            guard model.earlierPage == fillPage, model.history.state == .idle else { return }
            if movement.fillReader != fillPage.reader {
                movement.fillReader = fillPage.reader
                movement.fillCount = 0
            }
            guard movement.fillCount < 4 else { return }
            movement.fillCount += 1
            model.loadEarlierIfIdle(for: session, filling: true)
        }
        .sheet(item: $finding, onDismiss: {
            if model.hasContentWindow, model.privateSnapshot.accepts(contentEpoch), model.sessionId == session {
                selectedTurn = pendingTurn
            }
            pendingTurn = nil
        }) { mode in
            ConversationFindSheet(session: session, contentEpoch: contentEpoch, mode: mode) { turn in
                pendingTurn = turn
                finding = nil
            }
            .presentationDetents(mode == .search ? [.large] : [.medium, .large])
        }
    }

    private func openIndex() {
        guard model.hasContentWindow else { return }
        PhoneKeyboard.dismiss()
        finding = .questions
    }

    private var legacyBody: some View {
        ScrollViewReader { reader in
            GeometryReader { bounds in
                ScrollView {
                    VStack(spacing: 0) {
                        content
                        Color.clear.frame(height: 1).id(ConversationAnchor.latest).accessibilityHidden(true)
                    }
                    // On iOS 17 the bottom scroll anchor also aligns short content. Keep it at the top.
                    .frame(minHeight: bounds.size.height, alignment: .top)
                    .environment(\.revealTurn, RevealTurn(session: session) { selectedTurn = $0 })
                    .background {
                        GeometryReader { transcript in
                            let frame = transcript.frame(in: .named(viewport))
                            Color.clear.preference(key: TranscriptGeometry.self, value: PhoneTranscriptFrame(
                                contentHeight: frame.height, viewportHeight: bounds.size.height, offset: -frame.minY))
                        }
                    }
                }
                .coordinateSpace(name: viewport)
                .defaultScrollAnchor(away ? nil : .bottom)
                // iOS 17 sets no offset: the turn that was first comes back to the top, near where it was.
                .onChange(of: turnIds.first) { previous, _ in
                    guard away, let previous else { return }
                    reader.scrollTo(previous, anchor: .top)
                }
                .onChange(of: submittedPrompt) { _, request in
                    guard request != nil else { return }
                    jumpToLatest(reader, animated: false)
                }
                .onChange(of: selectedTurn) { _, turn in
                    guard let turn else { return }
                    movement.jumpingToLatest = false
                    away = true
                    reader.scrollTo(turn, anchor: .top)
                    selectedTurn = nil
                }
                .onPreferenceChange(TranscriptGeometry.self) { frame in
                    guard let frame else { return }
                    if needsHistory != frame.needsHistory { needsHistory = frame.needsHistory }
                    apply(frame, reader: reader)
                }
                .clipped()
                .overlay(alignment: .bottom) {
                    ReadingControlsOverlay(away: away, messageCount: messageCount, offersTurnIndex: offersTurnIndex, reduceMotion: reduceMotion,
                        openIndex: openIndex,
                        toLatest: { jumpToLatest(reader, animated: true) })
                }
                .background {
                    PhoneKeyCommand(title: "回到最新", key: .downArrow, modifiers: [.command, .shift]) { jumpToLatest(reader, animated: true) }
                }
            }
        }
    }

    private func jumpToLatest(_ reader: ScrollViewProxy, animated: Bool) {
        let token = movement.beginJumpToLatest()
        away = false
        if animated && !reduceMotion {
            withAnimation(PhoneMotion.animation(.panel)) {
                reader.scrollTo(ConversationAnchor.latest, anchor: .bottom)
            }
        } else {
            reader.scrollTo(ConversationAnchor.latest, anchor: .bottom)
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(animated && !reduceMotion ? 320 : 120))
            guard movement.jumpToken == token, movement.jumpingToLatest else { return }
            movement.jumpingToLatest = false
            if !away, let last = movement.last, !last.isAtEnd {
                reader.scrollTo(ConversationAnchor.latest, anchor: .bottom)
            }
        }
    }

    private func apply(_ frame: PhoneTranscriptFrame, reader: ScrollViewProxy) {
        if movement.jumpingToLatest {
            movement.last = frame
            if frame.isAtEnd { movement.jumpingToLatest = false }
            return
        }
        let position = frame.position(after: movement.last, away: away, scrolling: movement.scrolling)
        movement.last = frame
        if away != position.away { away = position.away }
        if position.followEnd { reader.scrollTo(ConversationAnchor.latest, anchor: .bottom) }
    }
}

@available(iOS 18, *)
private struct ModernConversationReader<Content: View>: View {
    let session: String
    let offersTurnIndex: Bool
    let startAtLatest: Bool
    let submittedPrompt: String?
    let prepends: Int
    let tailTurnId: String?
    let turnIndexOf: ((String) -> Int?)?
    let messageCount: Int
    let prefetchEarlier: (() -> Void)?
    let nearStart: (() -> Void)?
    @Binding var needsHistory: Bool
    @Binding var selectedTurn: String?
    let openIndex: () -> Void
    @ViewBuilder let content: () -> Content
    /** The joins whose height the stabilizer has accounted for. */
    @State private var keptPrepends: Int
    @State private var movement = ReadingMovement()
    @State private var scrollActivity = ConversationScrollActivity()
    @State private var stabilizer = ConversationScrollStabilizer()
    @Environment(\.scrollBookmark) private var bookmark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @MainActor init(session: String, offersTurnIndex: Bool, startAtLatest: Bool = false, submittedPrompt: String?, prepends: Int, tailTurnId: String?,
                    turnIndexOf: ((String) -> Int?)?, messageCount: Int,
                    prefetchEarlier: (() -> Void)?, nearStart: (() -> Void)?, needsHistory: Binding<Bool>, selectedTurn: Binding<String?>,
                    openIndex: @escaping () -> Void, @ViewBuilder content: @escaping () -> Content) {
        self.session = session
        self.offersTurnIndex = offersTurnIndex
        self.startAtLatest = startAtLatest
        self.submittedPrompt = submittedPrompt
        self.prepends = prepends
        self.tailTurnId = tailTurnId
        self.turnIndexOf = turnIndexOf
        self.messageCount = messageCount
        self.prefetchEarlier = prefetchEarlier
        self.nearStart = nearStart
        self._needsHistory = needsHistory
        self._selectedTurn = selectedTurn
        self.openIndex = openIndex
        self.content = content
        self._keptPrepends = State(initialValue: prepends)
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 0) {
                    content()
                    // Keep a stable boundary outside the lazy stack for prepend compensation.
                    Color.clear.frame(height: TurnAnchorMarker.endInset).accessibilityHidden(true)
                }
                .background(ScrollViewStabilizerHost(stabilizer: stabilizer, turnIndexOf: turnIndexOf))
                .environment(\.revealTurn, RevealTurn(session: session) { selectedTurn = $0 })
                .environment(\.scrollStabilizer, stabilizer)
                .environment(\.conversationScrollActivity, scrollActivity)
            }
            // Never attach `.defaultScrollAnchor(.bottom, ...)` or `.scrollPosition(edge: .bottom)`:
            // SwiftUI's HostingScrollView snaps `contentOffset` back to bottom on `contentSize` updates even when
            // `.for: .sizeChanges` is nil. `ConversationScrollStabilizer` is the single synchronous owner of
            // initial bottom placement, follow-mode pinning, and reading/prepend anchor compensation.
            .onAppear {
                keptPrepends = prepends
                movement.memoryGeneration = ConversationScrollMemory.shared.generation
                bookmark?.attach(stabilizer)
                let saved = startAtLatest ? nil : ConversationScrollMemory.shared.restore(session: session, turnIndexOf: turnIndexOf)
                scrollActivity.away = saved != nil
                scrollActivity.showsReturnPill = saved != nil
                stabilizer.tailTurnId = tailTurnId
                stabilizer.onRequestTail = { turn in
                    reader.scrollTo(turn, anchor: .bottom)
                }
                stabilizer.onRequestHistory = { turn in
                    reader.scrollTo(turn, anchor: .top)
                }
                stabilizer.onStateChanged = { [scrollActivity] isAway, showPill in
                    if scrollActivity.away != isAway { scrollActivity.away = isAway }
                    if scrollActivity.showsReturnPill != showPill { scrollActivity.showsReturnPill = showPill }
                }
                stabilizer.configure(restore: saved)
                // Target a real lazy child. A spacer outside the stack can be visible while every turn is unmounted.
                if saved == nil, let tailTurnId {
                    reader.scrollTo(tailTurnId, anchor: .bottom)
                }
            }
            .onChange(of: tailTurnId) { old, next in
                stabilizer.tailTurnId = next
                if old == nil, let next, !stabilizer.isAway { reader.scrollTo(next, anchor: .bottom) }
            }
            .onDisappear {
                scrollActivity.scrolling = false
                if !startAtLatest, movement.memoryGeneration == ConversationScrollMemory.shared.generation {
                    let position = bookmark?.take(from: stabilizer) ?? stabilizer.currentSavedAnchor()
                    ConversationScrollMemory.shared.save(session: session, anchor: position)
                }
                stabilizer.teardown()
            }
            .onChange(of: prepends) { _, next in
                guard next != keptPrepends else { return }
                keptPrepends = next
                stabilizer.markPrependPending()
            }
            .onScrollPhaseChange { _, phase in
                let active = phase == .interacting || phase == .decelerating
                let isTouching = phase == .interacting
                movement.scrolling = active
                if scrollActivity.scrolling != active { scrollActivity.scrolling = active }
                stabilizer.setInteracting(isTouching)
                if isTouching {
                    movement.jumpingToLatest = false
                    stabilizer.cancelJumpToBottom()
                } else if phase == .idle {
                    if movement.jumpingToLatest {
                        movement.jumpingToLatest = false
                    }
                    stabilizer.didBecomeIdle()
                }
            }
            .onScrollGeometryChange(for: ReaderPaginationTrigger.self) { geometry in
                let top = geometry.contentOffset.y + geometry.contentInsets.top
                let height = geometry.contentSize.height
                let viewport = geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom
                let ready = viewport > 0 && height > 0
                let frame = PhoneTranscriptFrame(contentHeight: height, viewportHeight: viewport, offset: top)
                let prefetchLimit = max(viewport * 2.5, 1600)
                let loadLimit = max(viewport * 0.85, 480)
                let zone: Int
                if !ready || top >= prefetchLimit {
                    zone = 0
                } else if top >= loadLimit {
                    zone = 1
                } else {
                    // 96 pt steps inside the top load band so continuing upward after a small splice still fires.
                    zone = 2 + min(16, max(0, Int(((loadLimit - top) / 96).rounded(.down))))
                }
                return ReaderPaginationTrigger(ready: ready, needsAutoFill: frame.needsHistory, topZone: zone)
            } action: { old, new in
                if needsHistory != new.needsAutoFill { needsHistory = new.needsAutoFill }
                guard !stabilizer.hasPendingPrepend, old.ready, new.ready, stabilizer.isAway,
                      new.topZone > old.topZone else { return }
                if new.topZone >= 2 { nearStart?() }
                else { prefetchEarlier?() }
            }
            .onChange(of: submittedPrompt) { _, request in
                guard request != nil else { return }
                jumpToLatest(animated: false)
            }
            .onChange(of: selectedTurn) { _, turn in
                guard let turn else { return }
                movement.jumpingToLatest = false
                stabilizer.revealTurn(turn)
                selectedTurn = nil
            }
            .clipped()
            .overlay(alignment: .bottom) {
                ReadingControlsOverlay(away: scrollActivity.showsReturnPill, messageCount: messageCount, offersTurnIndex: offersTurnIndex, reduceMotion: reduceMotion,
                    openIndex: openIndex,
                    toLatest: { jumpToLatest(animated: true) })
            }
            .background {
                PhoneKeyCommand(title: "回到最新", key: .downArrow, modifiers: [.command, .shift], enabled: scrollActivity.showsReturnPill) {
                    jumpToLatest(animated: true)
                }
            }
        }
    }

    private func jumpToLatest(animated: Bool) {
        let shouldAnimate = animated && !reduceMotion
        movement.jumpingToLatest = shouldAnimate
        scrollActivity.showsReturnPill = false
        scrollActivity.away = false
        stabilizer.jumpToBottom(animated: shouldAnimate) { [movement] in
            movement.jumpingToLatest = false
        }
    }
}

// MARK: - Single-Owner Synchronous UIKit Pre-Commit Scroll Anchor Stabilizer

/**
 * Single synchronous owner of `UIScrollView.contentOffset` during layout changes.
 *
 * - **Follow mode (`!isAway && !isInteracting`)**: keeps the viewport cleanly pinned to the bottom as live
 *   streaming grows, without relying on SwiftUI's `ScrollPosition(edge: .bottom)` binding.
 * - **Immediate escape**: the instant the reader touches the screen (`isTracking`/`isDragging`) or scrolls
 *   upward by even 2 pt (`gap > 2`), auto-follow releases synchronously before the next layout pass so live
 *   streaming never yanks the reader back to the bottom.
 * - **Reading / anchored mode (`isAway || isInteracting || prependFramesRemaining > 0`)**: tracks the topmost visible
 *   turn's `TurnAnchorMarker` in `UIScrollView` content coordinates. Whenever layout shifts that anchor's `minY`
 *   (earlier-message prepend, LazyVStack height refinement above viewport, async image/Mermaid/Markdown resize),
 *   shifts `scrollView.contentOffset.y` synchronously BEFORE CoreAnimation commits the frame (`CFRunLoopObserver`
 *   ordered immediately before `CA::Transaction::commit`), preserving active drag and deceleration momentum.
 *   Growth BELOW the anchor (streaming at bottom) has `deltaY == 0` and causes 0.0 pt drift.
 */
@MainActor final class ConversationScrollStabilizer {
    private struct WeakView { weak var view: UIView? }
    private struct Anchor { let turnId: String; var contentY: CGFloat }
    private struct PendingRefine { let turnId: String; let oldContentY: CGFloat; var expectedScreenY: CGFloat; var framesLeft: Int }

    private static let followReenterGap: CGFloat = 24
    private static let pillGapThreshold: CGFloat = 24

    private weak var scrollView: UIScrollView?
    private weak var contentView: UIView?
    private var contentSizeObs: NSKeyValueObservation?
    private var boundsObs: NSKeyValueObservation?
    private var runLoopObserver: CFRunLoopObserver?
    private var touchTracker: ScrollTouchTracker?
    private var postTouchWorkItem: DispatchWorkItem?
    private var jumpLink: CADisplayLink?
    private var jumpTarget: ScrollFrameTarget?
    private var jumpStartOffsetY: CGFloat = 0
    private var jumpStartTime: CFTimeInterval = 0
    private var jumpDuration: CFTimeInterval = 0.22
    private var jumpCompletion: (() -> Void)?

    private var markers: [String: WeakView] = [:]
    private var anchor: Anchor?
    private var pendingRefine: PendingRefine?
    private(set) var isAway = false
    private var isInteracting = false
    private var isTouchActive = false
    private var interactionMaxOffsetY: CGFloat?
    private var lastTouchContentY: CGFloat?
    private var lastTouchTime: CFTimeInterval = 0
    private var touchHoldUntil: CFTimeInterval = 0
    private var heldFromFollow = false
    private var closingFromFollowUntil: CFTimeInterval = 0
    private var openingFromFollowUntil: CFTimeInterval = 0
    private var followCeilingOffsetY: CGFloat?
    private var isProgrammaticJump = false
    private var prependFramesRemaining = 0
    private var prependBaselineHeight: CGFloat?
    private var prependLink: CADisplayLink?
    private var receivedPrependFrame = false
    private var restoreRetry: Task<Void, Never>?
    private var pendingRestoreAnchor: ConversationScrollMemory.Saved? {
        didSet {
            restoreRetry?.cancel()
            restoreRetry = nil
        }
    }
    private var restorePasses = 0
    private var attachSettleUntil: CFTimeInterval = 0
    private var lastContentSizeChangeTime: CFTimeInterval = 0
    private var isAdjustingOffset = false
    private var isReconciling = false
    private var needsReconcile = false
    private var lastContentHeight: CGFloat = 0
    private var lastViewportHeight: CGFloat = 0
    private var lastInsetTop: CGFloat = 0
    private var lastInsetBottom: CGFloat = 0
    private var lastOffsetY: CGFloat = 0
    private var reportedAway = false
    private var reportedPill = false
    private var consecutiveBlankFrames = 0
    private var blankRecoveryAttempts = 0

    var hasPendingPrepend: Bool { prependFramesRemaining > 0 }
    var tailTurnId: String? {
        didSet {
            if oldValue != tailTurnId {
                resetBlankRecovery()
                needsReconcile = true
            }
        }
    }
    var turnIndexOf: ((String) -> Int?)?
    var onRequestTail: ((String) -> Void)?
    var onRequestHistory: ((String) -> Void)?
    var onStateChanged: ((_ away: Bool, _ showPill: Bool) -> Void)?

    private func resetBlankRecovery() {
        consecutiveBlankFrames = 0
        blankRecoveryAttempts = 0
    }

    private var isTouchingScrollView: Bool {
        guard let sv = scrollView else { return false }
        return sv.isTracking || sv.isDragging
    }

    private var isHoldingTouch: Bool {
        isTouchActive || isTouchingScrollView || CACurrentMediaTime() < touchHoldUntil
    }

    private var shouldStabilize: Bool {
        !isProgrammaticJump && (isAway || isInteracting || isHoldingTouch || scrollView?.isDecelerating == true || prependFramesRemaining > 0)
    }

    private func clearDisclosureFollowState() {
        heldFromFollow = false
        closingFromFollowUntil = 0
        openingFromFollowUntil = 0
        followCeilingOffsetY = nil
    }

    func configure(restore: ConversationScrollMemory.Saved?) {
        isAway = restore != nil
        reportedAway = isAway
        reportedPill = isAway
        clearDisclosureFollowState()
        pendingRestoreAnchor = restore
        restorePasses = 0
        anchor = nil
        needsReconcile = true
        if !isAway { settleTailLayout() }
        if let sv = scrollView {
            lastInsetTop = sv.adjustedContentInset.top
            lastInsetBottom = sv.adjustedContentInset.bottom
            if !isAway, sv.contentSize.height > 0, sv.bounds.height > 0 { convergeInitialBottom(sv) }
            reportStateIfNeeded(in: sv)
        }
    }

    func currentSavedAnchor() -> ConversationScrollMemory.Saved? {
        guard isAway, let sv = scrollView else { return nil }
        // A block inside a turn is a fine local anchor but has no ScrollViewProxy target of its own.
        captureBestAnchor(in: sv)
        guard let anchor else { return nil }
        let marker = markers[anchor.turnId]?.view as? TurnAnchorMarker.MarkerView
        let turn = marker?.ownerTurnId ?? anchor.turnId
        guard let frame = markerFrame(turn, in: sv), frame.intersects(sv.bounds.inset(by: sv.adjustedContentInset)) else { return nil }
        return .init(turnId: turn, screenY: frame.minY - sv.contentOffset.y - sv.adjustedContentInset.top)
    }

    func attach(scrollView: UIScrollView, contentView: UIView) {
        self.contentView = contentView
        guard self.scrollView !== scrollView else { return }
        if let old = self.scrollView, let tracker = touchTracker {
            old.removeGestureRecognizer(tracker)
            touchTracker = nil
        }
        self.scrollView = scrollView
        let tracker = ScrollTouchTracker(target: nil, action: nil)
        tracker.onTouchChange = { [weak self] active, point in
            MainActor.assumeIsolated {
                self?.handleTouchChange(active: active, pointInScroll: point)
            }
        }
        scrollView.addGestureRecognizer(tracker)
        touchTracker = tracker
        lastContentHeight = scrollView.contentSize.height
        committedHeight = scrollView.bounds.height
        lastViewportHeight = scrollView.bounds.height
        lastInsetTop = scrollView.adjustedContentInset.top
        lastInsetBottom = scrollView.adjustedContentInset.bottom
        lastOffsetY = scrollView.contentOffset.y

        if !isAway {
            attachSettleUntil = max(attachSettleUntil, CACurrentMediaTime() + 0.55)
            if scrollView.contentSize.height > 0, scrollView.bounds.height > 0 {
                convergeInitialBottom(scrollView)
            }
        }

        contentSizeObs = scrollView.observe(\.contentSize, options: [.old, .new]) { [weak self] _, change in
            let oldH = change.oldValue?.height
            let newH = change.newValue?.height
            let apply: @MainActor () -> Void = {
                guard let self else { return }
                if let oldH, let newH, abs(newH - oldH) > 0.5 {
                    self.lastContentSizeChangeTime = CACurrentMediaTime()
                }
                self.scheduleReconcile(immediate: true)
            }
            if Thread.isMainThread { MainActor.assumeIsolated(apply) }
            else { DispatchQueue.main.async { MainActor.assumeIsolated(apply) } }
        }
        boundsObs = scrollView.observe(\.bounds, options: [.old, .new]) { [weak self] sv, _ in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.handleBoundsChange(sv) }
            } else {
                DispatchQueue.main.async { [weak self, weak sv] in
                    guard let sv else { return }
                    MainActor.assumeIsolated { self?.handleBoundsChange(sv) }
                }
            }
        }
        installPreCommitObserverIfNeeded()
    }

    func teardown() {
        stopJumpGlide(notify: false)
        postTouchWorkItem?.cancel(); postTouchWorkItem = nil
        if let tracker = touchTracker {
            scrollView?.removeGestureRecognizer(tracker)
            touchTracker = nil
        }
        isTouchActive = false
        isInteracting = false
        interactionMaxOffsetY = nil
        cancelPrepend()
        pendingRestoreAnchor = nil
        touchHoldUntil = 0
        clearDisclosureFollowState()
        contentSizeObs?.invalidate(); contentSizeObs = nil
        boundsObs?.invalidate(); boundsObs = nil
        if let observer = runLoopObserver {
            CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes)
            runLoopObserver = nil
        }
        scrollView = nil
        contentView = nil
        markers.removeAll()
        anchor = nil
        turnIndexOf = nil
        tailTurnId = nil
        onRequestTail = nil
        onRequestHistory = nil
        onStateChanged = nil
        needsReconcile = false
    }

    func register(turnId: String, view: UIView) {
        markers[turnId] = WeakView(view: view)
        if shouldStabilize || turnId == tailTurnId || blankRecoveryAttempts > 0 || pendingRefine?.turnId == turnId {
            scheduleReconcile(immediate: false)
        }
    }

    func unregister(turnId: String, view: UIView) {
        if markers[turnId]?.view === view {
            markers.removeValue(forKey: turnId)
            // Lazy rows can leave the window without a new contentSize or bounds notification.
            if !isAway { needsReconcile = true }
        }
    }

    func setAway(_ away: Bool) {
        pendingRestoreAnchor = nil
        isAway = away
        clearDisclosureFollowState()
        if away {
            if anchor == nil, let sv = scrollView { captureBestAnchor(in: sv) }
        } else if !isInteracting && !isHoldingTouch && prependFramesRemaining == 0 {
            anchor = nil
        }
        reportStateIfNeeded(in: scrollView)
    }

    func setInteracting(_ interacting: Bool) {
        let wasInteracting = isInteracting
        isInteracting = interacting
        if interacting {
            stopJumpGlide(notify: true)
            pendingRestoreAnchor = nil
            clearDisclosureFollowState()
            if let sv = scrollView {
                interactionMaxOffsetY = max(interactionMaxOffsetY ?? sv.contentOffset.y, sv.contentOffset.y)
                captureBestAnchor(in: sv)
            }
        } else {
            interactionMaxOffsetY = nil
            if wasInteracting, !isProgrammaticJump, let sv = scrollView, sv.bounds.height > 0 {
                let minY = -sv.adjustedContentInset.top
                let maxY = bottomOffset(in: sv)
                let overflow = maxY - minY
                let gap = max(0, maxY - sv.contentOffset.y)
                if overflow > 1 && gap > Self.followReenterGap {
                    isAway = true
                    if anchor == nil { captureBestAnchor(in: sv) }
                    reportStateIfNeeded(in: sv)
                } else if isAway && !heldFromFollow && gap <= Self.followReenterGap && prependFramesRemaining == 0 && !sv.isDecelerating {
                    isAway = false
                    clearDisclosureFollowState()
                    anchor = nil
                    pinToBottom(sv)
                    lastOffsetY = sv.contentOffset.y
                    reportStateIfNeeded(in: sv)
                }
            }
            if !isAway && !isHoldingTouch && prependFramesRemaining == 0 {
                anchor = nil
            }
        }
    }

    func didBecomeIdle() {
        guard pendingRestoreAnchor == nil, !isProgrammaticJump, jumpLink == nil, let sv = scrollView, sv.bounds.height > 0 else { return }
        interactionMaxOffsetY = nil
        let minY = -sv.adjustedContentInset.top
        let maxY = bottomOffset(in: sv)
        let overflow = maxY - minY
        let gap = max(0, maxY - sv.contentOffset.y)
        if isAway && !heldFromFollow && prependFramesRemaining == 0 && (overflow <= 1 || gap <= Self.followReenterGap) {
            isAway = false
            clearDisclosureFollowState()
            anchor = nil
        }
        if !shouldStabilize { pinToBottom(sv) }
        lastOffsetY = sv.contentOffset.y
        needsReconcile = true
        reportStateIfNeeded(in: sv)
    }

    /**
     * Holds a tapped disclosure header in view across its transition:
     * - Non-trailing disclosures opened from follow mode switch to anchored reading mode so height growth
     *   below the header never launches the header off the top of the viewport.
     * - Trailing disclosures (within ~5 step rows of the content end) allow bottom-following to reveal the
     *   opened steps up until doing so would push the header past the 16 pt top margin, then hand off to reading mode.
     * - Collapsing a disclosure that left follow via `heldFromFollow` resumes follow mode once back at the bottom.
     */
    func noteDisclosure(expanding: Bool) {
        postTouchWorkItem?.cancel()
        postTouchWorkItem = nil
        touchHoldUntil = 0
        guard !isProgrammaticJump, let sv = scrollView, sv.bounds.height > 0 else { return }

        let now = CACurrentMediaTime()
        let minY = -sv.adjustedContentInset.top
        let maxY = bottomOffset(in: sv)
        let overflow = maxY - minY
        let visibleTop = sv.contentOffset.y + sv.adjustedContentInset.top
        let recentTouchY: CGFloat? = (now - lastTouchTime < 0.5) ? lastTouchContentY : nil

        if expanding {
            closingFromFollowUntil = 0
            guard !isAway else {
                if anchor == nil { captureBestAnchor(in: sv) }
                return
            }
            if let touchY = recentTouchY, sv.contentSize.height - touchY <= 185 {
                let approxHeaderTopY = max(visibleTop, touchY - 18)
                let initialOffsetFromTop = max(0, approxHeaderTopY - visibleTop)
                let topMargin = min(initialOffsetFromTop, 16)
                followCeilingOffsetY = approxHeaderTopY - sv.adjustedContentInset.top - topMargin
                openingFromFollowUntil = 0
                return
            }
            followCeilingOffsetY = nil
            if overflow > 1 {
                isAway = true
                heldFromFollow = true
                openingFromFollowUntil = 0
                captureBestAnchor(in: sv)
                reportStateIfNeeded(in: sv)
            } else {
                openingFromFollowUntil = now + 0.55
            }
        } else {
            openingFromFollowUntil = 0
            followCeilingOffsetY = nil
            if isAway && heldFromFollow {
                closingFromFollowUntil = now + 0.55
            }
        }
    }

    private func handleTouchChange(active: Bool, pointInScroll: CGPoint?) {
        let now = CACurrentMediaTime()
        if let pointInScroll {
            lastTouchContentY = pointInScroll.y
            lastTouchTime = now
        }
        if active {
            let wasJumping = jumpLink != nil || pendingRestoreAnchor != nil
            stopJumpGlide(notify: true)
            postTouchWorkItem?.cancel()
            postTouchWorkItem = nil
            if !isTouchActive {
                isTouchActive = true
                if let sv = scrollView {
                    // A tap can interrupt a jump without ever entering the dragging phase.
                    if wasJumping && hasMountedVisibleMarker(in: sv) {
                        pendingRestoreAnchor = nil
                        isAway = bottomOffset(in: sv) - sv.contentOffset.y > Self.followReenterGap
                        anchor = nil
                        reportStateIfNeeded(in: sv)
                    }
                    interactionMaxOffsetY = sv.contentOffset.y
                    if anchor == nil {
                        captureBestAnchor(in: sv)
                    }
                }
            }
        } else if isTouchActive {
            isTouchActive = false
            if !isInteracting { interactionMaxOffsetY = nil }
            // Keep follow-pinning paused across touch-up so SwiftUI Button actions firing on touch-up
            // (or after UIScrollView's touch delay) see the exact unshifted row under the finger.
            touchHoldUntil = now + 0.09
            schedulePostTouchReconcile(delay: 0.1)
        }
    }

    private func schedulePostTouchReconcile(delay: TimeInterval) {
        postTouchWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.postTouchWorkItem = nil
                if self.isTouchActive || self.isTouchingScrollView {
                    self.schedulePostTouchReconcile(delay: 0.1)
                    return
                }
                if self.isInteracting, let sv = self.scrollView, !sv.isDragging {
                    self.setInteracting(false)
                }
                if self.pendingRestoreAnchor != nil {
                    self.needsReconcile = true
                    self.scrollView?.setNeedsLayout()
                } else if !self.isAway && !self.isInteracting && self.prependFramesRemaining == 0 {
                    self.anchor = nil
                    self.scheduleReconcile(immediate: true)
                }
            }
        }
        postTouchWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func markPrependPending() {
        // Filling a short tail must stay in follow mode. Only an existing reading position needs compensation.
        guard pendingRestoreAnchor == nil, isAway || isInteracting else {
            scheduleReconcile(immediate: true)
            return
        }
        // A page may only change a folded count. Do not block future loads waiting for it to grow.
        prependFramesRemaining = 3
        receivedPrependFrame = false
        if prependLink == nil {
            let target = ScrollFrameTarget(self)
            let link = CADisplayLink(target: target, selector: #selector(ScrollFrameTarget.prepend(_:)))
            link.add(to: .main, forMode: .common)
            prependLink = link
        }
        clearDisclosureFollowState()
        if let sv = scrollView {
            if prependBaselineHeight == nil {
                prependBaselineHeight = lastContentHeight > 0 ? lastContentHeight : sv.contentSize.height
            }
            if anchor == nil { captureBestAnchor(in: sv) }
            reportStateIfNeeded(in: sv)
        }
        scheduleReconcile(immediate: false)
    }

    // Several beforeWaiting callbacks can precede a single SwiftUI layout. Keep correcting at
    // every commit, but consume the bounded wait for a new height or a remounted row once per frame.
    fileprivate func advancePrependFrame() {
        guard let sv = scrollView, sv.bounds.height > 0, hasPendingPrepend || pendingRefine != nil else {
            cancelPrepend()
            return
        }
        receivedPrependFrame = true
        needsReconcile = true
    }

    private func cancelPrepend() {
        prependLink?.invalidate()
        prependLink = nil
        receivedPrependFrame = false
        prependFramesRemaining = 0
        prependBaselineHeight = nil
        pendingRefine = nil
    }

    /** A search result and an index selection use the same measured target as a restored reading position. */
    func revealTurn(_ id: String) {
        guard turnIndexOf?(id) != nil else { return }
        stopJumpGlide(notify: true)
        isAway = true
        pendingRestoreAnchor = .init(turnId: id, screenY: 0)
        restorePasses = 0
        cancelPrepend()
        interactionMaxOffsetY = nil
        clearDisclosureFollowState()
        anchor = nil
        if let sv = scrollView, sv.isDecelerating {
            sv.setContentOffset(sv.contentOffset, animated: false)
        }
        reportStateIfNeeded(in: scrollView)
        needsReconcile = true
        scrollView?.setNeedsLayout()
    }

    func cancelJumpToBottom() {
        stopJumpGlide(notify: true)
    }

    /**
     * Smooth, LazyVStack-aware return to the live bottom:
     * - Far jumps (> 2.2 screens up) pre-warp to 1.15 screens above the bottom so LazyVStack never materializes
     *   dozens of intermediate turns mid-flight.
     * - Animated jumps run a CADisplayLink cubic glide tracking the LIVE `maxY` on every frame (including active
     *   30 Hz streaming growth), cancelling in 0 ms on any finger touch and landing with zero post-flight snap.
     */
    func jumpToBottom(animated: Bool, completion: (() -> Void)? = nil) {
        stopJumpGlide(notify: false)
        isAway = false
        pendingRestoreAnchor = nil
        resetBlankRecovery()
        needsReconcile = true
        cancelPrepend()
        interactionMaxOffsetY = nil
        clearDisclosureFollowState()
        anchor = nil

        guard let sv = scrollView, sv.bounds.height > 0 else {
            reportStateIfNeeded(in: scrollView)
            completion?()
            return
        }
        // Halt any ongoing UIScrollView deceleration before taking over contentOffset.
        if sv.isDecelerating {
            isAdjustingOffset = true
            sv.setContentOffset(sv.contentOffset, animated: false)
            isAdjustingOffset = false
        }

        if !animated {
            isProgrammaticJump = false
            settleTailLayout()
            convergeInitialBottom(sv)
            reportStateIfNeeded(in: sv)
            completion?()
            return
        }

        let viewportH = sv.bounds.height
        let minY = -sv.adjustedContentInset.top
        var maxY = bottomOffset(in: sv)
        let initialDistance = maxY - sv.contentOffset.y
        if initialDistance <= 1.5 {
            isProgrammaticJump = false
            settleTailLayout()
            pinToBottom(sv)
            lastContentHeight = sv.contentSize.height
            lastOffsetY = sv.contentOffset.y
            reportStateIfNeeded(in: sv)
            completion?()
            return
        }

        isProgrammaticJump = true
        if initialDistance > viewportH * 2.2 {
            let warpY = max(minY, maxY - viewportH * 1.15)
            isAdjustingOffset = true
            sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: warpY)
            isAdjustingOffset = false
            sv.setNeedsLayout()
            sv.layoutIfNeeded()
            maxY = bottomOffset(in: sv)
            let refinedWarpY = max(minY, min(maxY, maxY - viewportH * 1.15))
            if abs(sv.contentOffset.y - refinedWarpY) > 1 {
                isAdjustingOffset = true
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: refinedWarpY)
                isAdjustingOffset = false
            }
        }

        jumpStartOffsetY = sv.contentOffset.y
        jumpStartTime = CACurrentMediaTime()
        jumpDuration = 0.22
        jumpCompletion = completion
        reportStateIfNeeded(in: sv)

        let target = ScrollFrameTarget(self)
        let link = CADisplayLink(target: target, selector: #selector(ScrollFrameTarget.step(_:)))
        link.add(to: .main, forMode: .common)
        jumpTarget = target
        jumpLink = link
    }

    fileprivate func stepJumpGlide(_ timestamp: CFTimeInterval) {
        guard let sv = scrollView, sv.bounds.height > 0 else {
            stopJumpGlide(notify: true)
            return
        }
        if isTouchActive || isTouchingScrollView {
            stopJumpGlide(notify: true)
            if anchor == nil { captureBestAnchor(in: sv) }
            return
        }
        var liveMaxY = bottomOffset(in: sv)
        let elapsed = max(0, timestamp - jumpStartTime)
        let progress = min(1.0, elapsed / jumpDuration)
        let eased = 1.0 - pow(1.0 - progress, 3)
        let nextY = jumpStartOffsetY + (liveMaxY - jumpStartOffsetY) * CGFloat(eased)

        isAdjustingOffset = true
        sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
        isAdjustingOffset = false
        lastOffsetY = sv.contentOffset.y

        if progress >= 1.0 {
            sv.layoutIfNeeded()
            liveMaxY = bottomOffset(in: sv)
            if abs(liveMaxY - sv.contentOffset.y) <= 1.5 {
                pinToBottom(sv)
                settleTailLayout()
                stopJumpGlide(notify: true)
                lastContentHeight = sv.contentSize.height
                lastViewportHeight = sv.bounds.height
                lastOffsetY = sv.contentOffset.y
                reportStateIfNeeded(in: sv)
            } else {
                // One newly materialized bottom turn extended maxY: glide smoothly for 70 ms instead of snapping.
                jumpStartOffsetY = sv.contentOffset.y
                jumpStartTime = timestamp
                jumpDuration = 0.07
            }
        }
    }

    private func stopJumpGlide(notify: Bool) {
        jumpLink?.invalidate()
        jumpLink = nil
        jumpTarget = nil
        if isProgrammaticJump {
            isProgrammaticJump = false
        }
        let done = jumpCompletion
        jumpCompletion = nil
        if notify { done?() }
    }

    func scrollToBottom(animated: Bool) {
        jumpToBottom(animated: animated)
    }

    func contentDidLayout() {
        needsReconcile = true
        reconcileBeforeRender(layoutReady: true)
    }

    func markerDidLayout(_ view: UIView) {
        // A lazy tail can finish measuring without any change to the estimated contentSize.
        guard shouldStabilize || tailTurnId.flatMap({ markers[$0]?.view }) === view else { return }
        scheduleReconcile(immediate: false)
    }

    /** Bounded multi-pass initial bottom placement so LazyVStack transcripts reach the live tail without stalling Frame 0. */
    private func convergeInitialBottom(_ sv: UIScrollView) {
        guard sv.bounds.height > 0 else { return }
        for _ in 0..<4 {
            let beforeH = sv.contentSize.height
            pinToBottom(sv)
            sv.setNeedsLayout()
            sv.layoutIfNeeded()
            let afterH = sv.contentSize.height
            let maxY = bottomOffset(in: sv)
            if abs(afterH - beforeH) <= 0.5 && abs(sv.contentOffset.y - maxY) <= 0.5 {
                break
            }
            pinToBottom(sv)
        }
        lastContentHeight = sv.contentSize.height
        lastViewportHeight = sv.bounds.height
        lastInsetTop = sv.adjustedContentInset.top
        lastInsetBottom = sv.adjustedContentInset.bottom
        lastOffsetY = sv.contentOffset.y
    }

    private var committedHeight: CGFloat?
    private func installPreCommitObserverIfNeeded() {
        guard runLoopObserver == nil else { return }
        // CA::Transaction::commit runs in `.beforeWaiting` at order 2_000_000. Running at 1_999_000
        // lets SwiftUI finish updating all subview frames first, then adjusts contentOffset before paint.
        let observer = CFRunLoopObserverCreateWithHandler(
            kCFAllocatorDefault,
            CFRunLoopActivity.beforeWaiting.rawValue,
            true,
            1_999_000
        ) { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self, let scrollView = self.scrollView else { return }
                // SwiftUI may resize the dock after its geometry callback, without changing contentOffset.
                // Compare the actual viewport at commit, independently of intermediate KVO notifications.
                let height = scrollView.bounds.height
                // The last steps of a queue disclosure can each be one 2x or 3x pixel. Skipping
                // them while updating committedHeight lets their combined gap survive the animation.
                if let previous = self.committedHeight, height > 0, height != previous,
                   !self.isProgrammaticJump, !self.shouldStabilize {
                    self.settleTailLayout()
                }
                self.committedHeight = height
                guard self.needsReconcile else { return }
                self.needsReconcile = false
                self.reconcileBeforeRender(isPreCommit: true)
            }
        }
        if let observer {
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            runLoopObserver = observer
        }
    }

    private func scheduleReconcile(immediate: Bool) {
        needsReconcile = true
        if immediate { reconcileBeforeRender(isPreCommit: false) }
    }

    // ScrollViewProxy and lazy layout can each publish an offset after UIKit has finished a jump.
    // Keep their delayed corrections in follow mode. The first real gesture still takes over immediately.
    private func settleTailLayout() {
        attachSettleUntil = CACurrentMediaTime() + 0.55
        needsReconcile = true
    }

    private func handleBoundsChange(_ sv: UIScrollView) {
        guard !isAdjustingOffset, !isReconciling, !isProgrammaticJump, sv.bounds.height > 0 else {
            lastOffsetY = sv.contentOffset.y
            lastViewportHeight = sv.bounds.height
            return
        }
        let touching = sv.isTracking || sv.isDragging
        if sv.isDragging && !isInteracting {
            isInteracting = true
            clearDisclosureFollowState()
            captureBestAnchor(in: sv)
        } else if sv.isTracking && anchor == nil {
            captureBestAnchor(in: sv)
        }
        let viewportChanged = abs(sv.bounds.height - lastViewportHeight) > 0.5
        let insetChanged = abs(sv.adjustedContentInset.top - lastInsetTop) > 0.5
            || abs(sv.adjustedContentInset.bottom - lastInsetBottom) > 0.5
        let newY = sv.contentOffset.y
        let curHeight = sv.contentSize.height
        let contentHeightStable = abs(curHeight - lastContentHeight) < 1.0
        let maxY = bottomOffset(in: sv)
        let gap = max(0, maxY - newY)
        let overflow = maxY - (-sv.adjustedContentInset.top)

        if viewportChanged || insetChanged {
            // UIKit may restore the previous offset after this callback, even with unchanged content.
            needsReconcile = true
            let oldVisible = lastViewportHeight - lastInsetTop - lastInsetBottom
            let newVisible = sv.bounds.height - sv.adjustedContentInset.top - sv.adjustedContentInset.bottom
            if newVisible < oldVisible - 24 {
                followCeilingOffsetY = nil
            }
            lastViewportHeight = sv.bounds.height
            lastInsetTop = sv.adjustedContentInset.top
            lastInsetBottom = sv.adjustedContentInset.bottom
            // Keep bottom pinned when safe-area insets, composer height, or keyboard open/close in follow mode.
            // Only an active finger on the scroll view itself pauses this (do not let post-tap `touchHoldUntil`
            // block keyboard-open pinning right after tapping the composer).
            if !isAway && !isInteracting && !isTouchingScrollView && !isTouchActive && !sv.isDecelerating && abs(maxY - newY) > 0.5 {
                if let ceiling = followCeilingOffsetY, maxY > ceiling + 2 {
                    followCeilingOffsetY = nil
                    isAdjustingOffset = true
                    sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: min(maxY, max(-sv.adjustedContentInset.top, ceiling)))
                    isAdjustingOffset = false
                    isAway = true
                    heldFromFollow = true
                    captureBestAnchor(in: sv)
                } else {
                    pinToBottom(sv)
                }
            } else if isAway && !isTouchingScrollView && newVisible < oldVisible - 1 {
                // Viewport shrank from the bottom (keyboard opened or composer grew while reading history): keep top anchor still.
                reconcileBeforeRender()
            }
            lastOffsetY = sv.contentOffset.y
            reportStateIfNeeded(in: sv)
            return
        }

        if touching || isInteracting {
            interactionMaxOffsetY = max(interactionMaxOffsetY ?? lastOffsetY, lastOffsetY)
        }

        // Immediate upward-scroll escape from follow mode:
        // - During touch / drag / deceleration: also compare against cumulative `interactionMaxOffsetY` so slow
        //   < 1 pt/frame upward drags on 120 Hz ProMotion screens escape reliably after 2 pt without getting yanked back.
        // - Without touch, suppress spurious HostingScrollView layout nudges during initial LazyVStack mount settle
        //   or synchronously inside a `setContentSize` layout pass.
        let now = CACurrentMediaTime()
        let userScrolling = touching || isInteracting || sv.isDecelerating || isTouchActive
        if !userScrolling && newY > maxY + 0.5 {
            if !isAway { settleTailLayout() }
            needsReconcile = true
        } else if !userScrolling && !isAway && now < attachSettleUntil && gap > 0.5 {
            needsReconcile = true
        }
        let referenceHighY = userScrolling ? max(interactionMaxOffsetY ?? lastOffsetY, lastOffsetY) : lastOffsetY
        let escapedByCumulativeTouch = userScrolling && newY < referenceHighY - 1.5 && gap > 2.0
        let nonTouchEscapeAllowed = contentHeightStable && now >= attachSettleUntil && (now - lastContentSizeChangeTime) >= 0.004
        let escapedByStep = (userScrolling || nonTouchEscapeAllowed) && newY < lastOffsetY - 1.0 && gap > 2.0

        if !isAway, overflow > 1, (escapedByCumulativeTouch || escapedByStep) {
            isAway = true
            clearDisclosureFollowState()
            if anchor == nil { captureBestAnchor(in: sv) }
            reportStateIfNeeded(in: sv)
        } else if isAway, pendingRestoreAnchor == nil, !touching, !isInteracting, !heldFromFollow, prependFramesRemaining == 0,
                  gap <= Self.followReenterGap, (newY > lastOffsetY + 0.25 || (!sv.isDecelerating && gap <= 4.0)) {
            // Reader scrolled or coasted back down to the bottom (even while streaming grows contentSize): re-enter follow mode.
            isAway = false
            clearDisclosureFollowState()
            anchor = nil
            reportStateIfNeeded(in: sv)
        } else if isAway, pendingRestoreAnchor == nil, overflow <= 1 {
            isAway = false
            clearDisclosureFollowState()
            anchor = nil
            reportStateIfNeeded(in: sv)
        }

        // Keep pendingRefine aligned with any user scroll motion BEFORE any early return on contentHeight instability.
        if shouldStabilize, var refine = pendingRefine {
            let userScrollDelta = newY - lastOffsetY
            if abs(userScrollDelta) > 0.01 {
                refine.expectedScreenY -= userScrollDelta
                pendingRefine = refine
            }
        }

        // If layout shifted contentSize right alongside this bounds change, reconcile FIRST before recapturing.
        if !contentHeightStable {
            lastOffsetY = newY
            reconcileBeforeRender(layoutReady: true)
            lastOffsetY = sv.contentOffset.y
            return
        }

        // Pure scroll with stable contentHeight: verify anchor did not shift silently; if it did, compensate!
        if shouldStabilize {
            if let current = anchor, let frame = markerFrame(current.turnId, in: sv) {
                let deltaY = frame.minY - current.contentY
                if abs(deltaY) > 0.5 && abs(deltaY) < 60_000 {
                    applyOffsetCompensation(deltaY, to: sv)
                    anchor = Anchor(turnId: current.turnId, contentY: frame.minY)
                } else if frame.maxY < sv.bounds.minY + 12 || frame.minY > sv.bounds.maxY - 12 {
                    captureBestAnchor(in: sv)
                }
            } else {
                captureBestAnchor(in: sv)
            }
        }
        lastOffsetY = sv.contentOffset.y
        reportStateIfNeeded(in: sv)
    }

    func reconcileBeforeRender(isPreCommit: Bool = false, layoutReady: Bool = false) {
        guard !isAdjustingOffset, !isReconciling, let sv = scrollView, sv.bounds.height > 0 else { return }
        isReconciling = true
        let prependFrame = isPreCommit && receivedPrependFrame
        if prependFrame { receivedPrependFrame = false }
        defer {
            isReconciling = false
            if prependFrame && prependFramesRemaining > 0 {
                prependFramesRemaining -= 1
                if prependFramesRemaining == 0 { prependBaselineHeight = nil }
            }
            if prependLink != nil, !hasPendingPrepend, pendingRefine == nil { cancelPrepend() }
        }
        let curHeight = sv.contentSize.height
        guard curHeight > 0 else { return }

        if let restore = pendingRestoreAnchor {
            guard isPreCommit, !isHoldingTouch, !isInteracting, !sv.isDecelerating else {
                needsReconcile = true
                return
            }
            let top = sv.adjustedContentInset.top
            let savedY = top + restore.screenY
            if let frame = markerFrame(restore.turnId, in: sv) {
                // A formerly expanded turn may now be much shorter. Never restore below all of its text.
                let bottom = sv.bounds.height - sv.adjustedContentInset.bottom
                let height = frame.height - (restore.turnId == tailTurnId ? TurnAnchorMarker.tailPadding : 0)
                let visible = min(bottom, savedY + height) - max(top, savedY)
                let canRestore = height > 0 && visible >= min(16, height)
                // Short final turns cannot be aligned at the top. Once we land at their
                // measured end the reader must follow the next delta, even if the list overestimates.
                let tailOffset = max(-top, frame.maxY + TurnAnchorMarker.endInset - bottom)
                restorePasses += 1
                pendingRestoreAnchor = nil
                if restore.turnId == tailTurnId && (!canRestore || frame.minY - savedY >= tailOffset - 0.5) {
                    isAway = false
                    anchor = nil
                    settleTailLayout()
                    pinToBottom(sv)
                } else {
                    let destination = canRestore ? savedY : top
                    let delta = frame.minY - sv.contentOffset.y - destination
                    if abs(delta) > 0.5 {
                        applyOffsetCompensation(delta, to: sv)
                        // The scroll proxy may finish its own positioning one layout later.
                        if restorePasses < 6 {
                            pendingRestoreAnchor = restore
                            needsReconcile = true
                            sv.setNeedsLayout()
                        }
                    }
                    anchor = Anchor(turnId: restore.turnId, contentY: frame.minY)
                }
                lastContentHeight = sv.contentSize.height
                lastViewportHeight = sv.bounds.height
                lastOffsetY = sv.contentOffset.y
                reportStateIfNeeded(in: sv)
                return
            }
            // The lazy stack may not accept a scrollTo during onAppear. Request the real child
            // once the scroll view has a viewport and correct against its measured frame next pass.
            // Several run-loop commits can precede a single lazy layout. Let a marker immediately
            // finish a pending seek, but do not issue another request on each of those commits.
            guard restoreRetry == nil else { return }
            restorePasses += 1
            if restorePasses <= 3, turnIndexOf?(restore.turnId) != nil {
                restoreRetry = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
                    guard !Task.isCancelled, let self else { return }
                    self.restoreRetry = nil
                    self.needsReconcile = true
                    self.scrollView?.setNeedsLayout()
                }
                if restore.turnId == tailTurnId {
                    pinToBottom(sv)
                    onRequestTail?(restore.turnId)
                } else {
                    if restorePasses > 1 {
                        stepTowardUnmountedPrependAnchor(turnId: restore.turnId, expectedScreenY: savedY, in: sv)
                    }
                    onRequestHistory?(restore.turnId)
                }
                needsReconcile = true
                sv.setNeedsLayout()
                return
            }
            pendingRestoreAnchor = nil
            if restore.turnId == tailTurnId || !hasMountedVisibleMarker(in: sv) {
                isAway = false
                anchor = nil
                settleTailLayout()
            }
        }

        if isProgrammaticJump {
            lastContentHeight = curHeight
            lastOffsetY = sv.contentOffset.y
            return
        }

        // The cached anchor may have been valid until the verified detail folded the last turn.
        // An empty region below that measured turn is never a valid history position.
        if isPreCommit, isAway, pendingRefine == nil, prependFramesRemaining == 0,
           !isInteracting, !isHoldingTouch, !sv.isDecelerating,
           let end = measuredTailEnd(in: sv),
           end - TurnAnchorMarker.endInset - TurnAnchorMarker.tailPadding <= sv.bounds.minY + sv.adjustedContentInset.top,
           !hasMountedVisibleMarker(in: sv) {
            isAway = false
            clearDisclosureFollowState()
            settleTailLayout()
        }

        let now = CACurrentMediaTime()
        let minY = -sv.adjustedContentInset.top
        let maxY = bottomOffset(in: sv)

        if !isAway, openingFromFollowUntil > 0 {
            if now > openingFromFollowUntil {
                openingFromFollowUntil = 0
            } else if maxY - minY > 1 {
                openingFromFollowUntil = 0
                isAway = true
                heldFromFollow = true
                captureBestAnchor(in: sv)
            }
        }

        if !isAway, !isInteracting, !isHoldingTouch, prependFramesRemaining == 0, let ceiling = followCeilingOffsetY {
            if maxY > ceiling + 2 {
                followCeilingOffsetY = nil
                isAdjustingOffset = true
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: min(maxY, max(minY, ceiling)))
                isAdjustingOffset = false
                isAway = true
                heldFromFollow = true
                captureBestAnchor(in: sv)
                lastContentHeight = sv.contentSize.height
                lastViewportHeight = sv.bounds.height
                lastInsetTop = sv.adjustedContentInset.top
                lastInsetBottom = sv.adjustedContentInset.bottom
                lastOffsetY = sv.contentOffset.y
                reportStateIfNeeded(in: sv)
                return
            }
        }

        // Follow mode: pin cleanly to the bottom as live streaming grows, never fighting user touches.
        if !shouldStabilize {
            anchor = nil
            prependBaselineHeight = nil
            // Reuse this pass's bounds. Reading the tail marker can require walking several hosting views.
            pinToBottom(sv, target: maxY)
            lastContentHeight = sv.contentSize.height
            lastViewportHeight = sv.bounds.height
            lastInsetTop = sv.adjustedContentInset.top
            lastInsetBottom = sv.adjustedContentInset.bottom
            lastOffsetY = sv.contentOffset.y
            reportStateIfNeeded(in: sv)
            if isPreCommit { recoverBlankViewportIfNeeded(in: sv) }
            return
        }

        if anchor == nil && prependFramesRemaining == 0 {
            captureBestAnchor(in: sv)
        }

        // Reading / Anchored mode: preserve the tracked visible turn's exact screen Y across any layout change above it.
        if let refine = pendingRefine {
            if let frameInScroll = markerFrame(refine.turnId, in: sv) {
                // Ignore a stale pooled UIView still sitting at the pre-prepend coordinate.
                if abs(frameInScroll.minY - refine.oldContentY) > 16 {
                    let curScreenY = frameInScroll.minY - sv.contentOffset.y
                    let residual = curScreenY - refine.expectedScreenY
                    if abs(residual) > 0.5 && abs(residual) < 10_000 {
                        applyOffsetCompensation(residual, to: sv)
                    }
                    anchor = Anchor(turnId: refine.turnId, contentY: frameInScroll.minY)
                    pendingRefine = nil
                    lastContentHeight = sv.contentSize.height
                    lastViewportHeight = sv.bounds.height
                    lastOffsetY = sv.contentOffset.y
                    reportStateIfNeeded(in: sv)
                    return
                }
            } else if prependFrame, refine.framesLeft <= 7 {
                // `refine.turnId` remained unmounted after SwiftUI flushed post-prepend layout (`deltaH` missed by > 1 screen):
                // step `contentOffset` once per frame toward `refine.turnId`'s resolved index so SwiftUI mounts it on the next frame,
                // where the branch above locks it to `refine.expectedScreenY` with sub-pixel accuracy.
                stepTowardUnmountedPrependAnchor(turnId: refine.turnId, expectedScreenY: refine.expectedScreenY, in: sv)
            }
            if prependFrame {
                if refine.framesLeft <= 1 {
                    pendingRefine = nil
                    captureBestAnchor(in: sv)
                } else {
                    pendingRefine = PendingRefine(turnId: refine.turnId, oldContentY: refine.oldContentY, expectedScreenY: refine.expectedScreenY, framesLeft: refine.framesLeft - 1)
                    needsReconcile = true
                }
            }
        }

        let baseline = prependBaselineHeight ?? lastContentHeight
        let deltaH = baseline > 0 ? (curHeight - baseline) : 0
        let grewAbove = prependFramesRemaining > 0 && deltaH > 16 && deltaH < 60_000
        // Another scroll tick can arrive before the run loop waits. Once both the content
        // and scroll view agree on the new height, preserve the old row's slot immediately.
        // Never do this in the contentSize setter, which may still write its own offset.
        let placePrepend = grewAbove && (isPreCommit || (layoutReady && anchor != nil
            && abs((contentView?.bounds.height ?? 0) - curHeight) <= 1))
        var staleMountedDuringPrepend = false

        if let current = anchor, let frameInScroll = markerFrame(current.turnId, in: sv) {
            let newContentY = frameInScroll.minY
            let deltaY = newContentY - current.contentY
            if abs(deltaY) > 0.5 && abs(deltaY) < 60_000 {
                applyOffsetCompensation(deltaY, to: sv)
                anchor = Anchor(turnId: current.turnId, contentY: newContentY)
                if prependFramesRemaining > 0 && (deltaY > max(120, deltaH * 0.4) || abs(deltaY - deltaH) < 1) {
                    prependFramesRemaining = 0
                    prependBaselineHeight = nil
                }
                lastContentHeight = curHeight
                lastOffsetY = sv.contentOffset.y
                reportStateIfNeeded(in: sv)
                return
            }
            // During KVO `contentSize` change (before subviews lay out), defer updating `lastContentHeight`
            // until the `.beforeWaiting` pre-commit barrier so a prepend height delta is never lost and
            // HostingScrollView's `setContentSize` epilogue never overwrites our compensated offset.
            if !isPreCommit && !placePrepend && abs(curHeight - lastContentHeight) > 0.5 {
                needsReconcile = true
                return
            }
            if placePrepend {
                staleMountedDuringPrepend = true
            } else if frameInScroll.maxY < sv.bounds.minY + 12 || frameInScroll.minY > sv.bounds.maxY - 12 {
                captureBestAnchor(in: sv)
            }
        } else {
            staleMountedDuringPrepend = true
        }

        if staleMountedDuringPrepend {
            if !isPreCommit && !placePrepend {
                needsReconcile = true
                return
            }
            // Apply `deltaH` fallback ONLY for an actual pending top prepend — never when an anchor simply scrolled
            // off the bottom while live streaming grew `contentSize.height` below the viewport.
            if placePrepend {
                let savedAnchor = anchor
                let expectedScreenY = savedAnchor.map { $0.contentY - sv.contentOffset.y }
                applyOffsetCompensation(deltaH, to: sv)
                prependFramesRemaining = 0
                prependBaselineHeight = nil
                lastContentHeight = sv.contentSize.height
                lastOffsetY = sv.contentOffset.y
                if isPreCommit { sv.layoutIfNeeded() }
                else { sv.setNeedsLayout() }
                if let saved = savedAnchor, let expY = expectedScreenY {
                    if let frame = markerFrame(saved.turnId, in: sv), abs(frame.minY - saved.contentY) > 16 {
                        let residual = (frame.minY - sv.contentOffset.y) - expY
                        if abs(residual) > 0.5 && abs(residual) < 10_000 {
                            applyOffsetCompensation(residual, to: sv)
                        }
                        anchor = Anchor(turnId: saved.turnId, contentY: frame.minY)
                        pendingRefine = nil
                    } else {
                        pendingRefine = PendingRefine(turnId: saved.turnId, oldContentY: saved.contentY, expectedScreenY: expY, framesLeft: 8)
                        needsReconcile = true
                        captureBestAnchor(in: sv)
                    }
                } else {
                    captureBestAnchor(in: sv)
                }
                lastContentHeight = sv.contentSize.height
                lastViewportHeight = sv.bounds.height
                lastOffsetY = sv.contentOffset.y
                reportStateIfNeeded(in: sv)
                return
            }
            captureBestAnchor(in: sv)
        }
        if isPreCommit && !isTouchingScrollView && !isTouchActive && !sv.isDecelerating && prependFramesRemaining == 0 {
            let curMaxY = bottomOffset(in: sv)
            if sv.contentOffset.y > curMaxY + 0.5 {
                isAdjustingOffset = true
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: curMaxY)
                isAdjustingOffset = false
            }
            if closingFromFollowUntil > 0 {
                if now > closingFromFollowUntil {
                    closingFromFollowUntil = 0
                } else if curMaxY - sv.contentOffset.y <= 20 {
                    isAway = false
                    clearDisclosureFollowState()
                    anchor = nil
                }
            }
        }
        lastContentHeight = curHeight
        lastViewportHeight = sv.bounds.height
        lastOffsetY = sv.contentOffset.y
        reportStateIfNeeded(in: sv)
        if isPreCommit { recoverBlankViewportIfNeeded(in: sv) }
    }

    /**
     * Detects when LazyVStack's estimated height shifts or a stale restored offset leaves zero mounted turn markers
     * intersecting the visible scroll viewport (presenting a blank white/black canvas despite `hasContent == true`),
     * and self-heals by asking SwiftUI's ScrollViewProxy to rematerialize the tail anchor.
     */
    private func recoverBlankViewportIfNeeded(in sv: UIScrollView) {
        // Non-turn cards can legitimately fill the viewport. Never take a reader back to the
        // live tail while they are reading history or while a prepend is still settling.
        guard !isAway, pendingRefine == nil, pendingRestoreAnchor == nil, let tailTurnId,
              sv.bounds.height > 120,
              sv.contentSize.height > 80,
              !isInteracting,
              !isTouchingScrollView,
              !isTouchActive,
              !sv.isDecelerating,
              !isProgrammaticJump,
              prependFramesRemaining == 0 else {
            consecutiveBlankFrames = 0
            return
        }
        if hasMountedVisibleMarker(in: sv) {
            resetBlankRecovery()
            return
        }
        guard blankRecoveryAttempts < 3 else { return }
        consecutiveBlankFrames += 1
        if consecutiveBlankFrames < 2 {
            needsReconcile = true
            sv.setNeedsLayout()
            return
        }
        consecutiveBlankFrames = 0
        settleTailLayout()
        blankRecoveryAttempts += 1
        onRequestTail?(tailTurnId)
        // Give the lazy child one layout pass before the next pre-commit bottom adjustment.
        sv.setNeedsLayout()
        lastContentHeight = sv.contentSize.height
        lastOffsetY = sv.contentOffset.y
        reportStateIfNeeded(in: sv)
    }

    /** Ignore views retained by a previous lazy layout, including ones parked under a hidden ancestor. */
    private func markerFrame(_ id: String, in sv: UIScrollView) -> CGRect? {
        guard let view = markers[id]?.view, view.window != nil, view.bounds.height > 0.5 else { return nil }
        var parent: UIView? = view
        while let node = parent, node !== sv {
            guard !node.isHidden, node.alpha > 0.01 else { return nil }
            parent = node.superview
        }
        guard parent === sv else { return nil }
        return view.convert(view.bounds, to: sv)
    }

    private func hasMountedVisibleMarker(in sv: UIScrollView) -> Bool {
        let viewport = sv.bounds.inset(by: sv.adjustedContentInset)
        if let tailTurnId, let frame = markerFrame(tailTurnId, in: sv),
           frame.minY < viewport.maxY, frame.maxY - TurnAnchorMarker.tailPadding > viewport.minY { return true }
        return markers.keys.contains { $0 != tailTurnId && markerFrame($0, in: sv)?.intersects(viewport) == true }
    }

    /**
     * Nudges `contentOffset.y` by one bounded step toward an unmounted `turnId` using live `turnIndexOf` positions
     * of currently mounted neighbor turns, allowing SwiftUI's next frame pass to mount `turnId` so `pendingRefine`
     * can lock it to `expectedScreenY`.
     */
    private func stepTowardUnmountedPrependAnchor(turnId: String, expectedScreenY expY: CGFloat, in sv: UIScrollView) {
        guard markerFrame(turnId, in: sv) == nil,
              let resolveIndex = turnIndexOf,
              let targetIdx = resolveIndex(turnId) else { return }

        var bestAbove: (index: Int, frame: CGRect)?
        var bestBelow: (index: Int, frame: CGRect)?
        for otherId in markers.keys {
            guard let frame = markerFrame(otherId, in: sv), let otherIdx = resolveIndex(otherId) else { continue }
            if otherIdx < targetIdx {
                if bestAbove == nil || otherIdx > bestAbove!.index {
                    bestAbove = (otherIdx, frame)
                }
            } else if otherIdx > targetIdx {
                if bestBelow == nil || otherIdx < bestBelow!.index {
                    bestBelow = (otherIdx, frame)
                }
            }
        }
        let minY = -sv.adjustedContentInset.top
        let maxY = bottomOffset(in: sv)
        let desiredY: CGFloat
        if bestAbove != nil && bestBelow != nil {
            // Mounted turns already straddle `targetIdx` inside the viewport; do not disturb `contentOffset`.
            return
        } else if let above = bestAbove {
            let gapTurns = max(0, targetIdx - above.index - 1)
            desiredY = above.frame.maxY + 20 + CGFloat(gapTurns) * 320 - expY
        } else if let below = bestBelow {
            let gapTurns = max(1, below.index - targetIdx)
            let minTargetHeight = max(320, -expY + 40)
            let estTargetMinY = below.frame.minY - 20 - minTargetHeight - CGFloat(gapTurns - 1) * 320
            desiredY = estTargetMinY - expY
        } else {
            return
        }
        let delta = min(maxY, max(minY, desiredY)) - sv.contentOffset.y
        if abs(delta) > sv.bounds.height * 0.45 {
            applyOffsetCompensation(delta, to: sv)
            lastOffsetY = sv.contentOffset.y
        }
    }

    private func measuredTailEnd(in sv: UIScrollView) -> CGFloat? {
        guard let tailTurnId, let frame = markerFrame(tailTurnId, in: sv),
              frame.height > TurnAnchorMarker.tailPadding, frame.maxY > 0 else { return nil }
        return frame.maxY + TurnAnchorMarker.endInset
    }

    private func bottomOffset(in sv: UIScrollView) -> CGFloat {
        // LazyVStack can keep an oversized estimate even when some of the last row is visible.
        // Clamp before painting, instead of first scrolling into the estimate and correcting on a later frame.
        var height = sv.contentSize.height
        if !isAway, let end = measuredTailEnd(in: sv) {
            // Each edge may round by one pixel. When those ranges overlap, stay within one
            // pixel of both the measured row and the scroll limit. A larger gap is a lazy estimate.
            let pixel = 1 / max(1, sv.traitCollection.displayScale)
            if height > end {
                let excess = ((height - end) / pixel).rounded()
                height = excess > 2 ? end : min(height, end + pixel)
            }
        }
        return max(-sv.adjustedContentInset.top, height - sv.bounds.height + sv.adjustedContentInset.bottom)
    }

    private func pinToBottom(_ sv: UIScrollView, target: CGFloat? = nil) {
        let maxY = target ?? bottomOffset(in: sv)
        guard abs(sv.contentOffset.y - maxY) * max(1, sv.traitCollection.displayScale) > 0.5 else { return }
        isAdjustingOffset = true
        sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: maxY)
        isAdjustingOffset = false
    }

    private func applyOffsetCompensation(_ deltaY: CGFloat, to sv: UIScrollView) {
        let minY = -sv.adjustedContentInset.top
        let maxY = bottomOffset(in: sv)
        let targetY = min(maxY, max(minY, sv.contentOffset.y + deltaY))
        let applied = targetY - sv.contentOffset.y
        guard abs(applied) > 0.25 else { return }

        isAdjustingOffset = true
        defer { isAdjustingOffset = false }

        // Direct contentOffset write preserves ongoing deceleration momentum and never cancels scrolling.
        sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: targetY)
        if sv.panGestureRecognizer.state == .changed {
            let translation = sv.panGestureRecognizer.translation(in: sv)
            sv.panGestureRecognizer.setTranslation(CGPoint(x: translation.x, y: translation.y - applied), in: sv)
        }
    }

    private func reportStateIfNeeded(in sv: UIScrollView?) {
        let showPill: Bool = {
            guard isAway, let sv, sv.bounds.height > 0 else { return false }
            let maxY = bottomOffset(in: sv)
            return maxY - sv.contentOffset.y > Self.pillGapThreshold
        }()
        if reportedAway != isAway || reportedPill != showPill {
            reportedAway = isAway
            reportedPill = showPill
            onStateChanged?(isAway, showPill)
        }
    }

    private func captureBestAnchor(in sv: UIScrollView) {
        // Match currentSavedAnchor's visibility check. A row behind the iPad navigation bar
        // would otherwise win the search and then be discarded when saving the bookmark.
        let viewport = sv.bounds.inset(by: sv.adjustedContentInset)
        var bestInside: (id: String, minY: CGFloat)?
        var bestCrossing: (id: String, minY: CGFloat, overlap: CGFloat)?
        var deadKeys: [String] = []

        for (id, box) in markers {
            guard box.view != nil else { deadKeys.append(id); continue }
            guard let frame = markerFrame(id, in: sv), frame.intersects(viewport) else { continue }
            if frame.minY >= viewport.minY - 8 && frame.minY <= viewport.maxY - 24 {
                if bestInside == nil || frame.minY < bestInside!.minY {
                    bestInside = (id, frame.minY)
                }
            } else {
                let overlap = min(frame.maxY, viewport.maxY) - max(frame.minY, viewport.minY)
                if bestCrossing == nil || overlap > bestCrossing!.overlap {
                    bestCrossing = (id, frame.minY, overlap)
                }
            }
        }
        for key in deadKeys { markers.removeValue(forKey: key) }

        if let picked = bestInside {
            anchor = Anchor(turnId: picked.id, contentY: picked.minY)
        } else if let picked = bestCrossing {
            anchor = Anchor(turnId: picked.id, contentY: picked.minY)
        } else {
            anchor = nil
        }
    }
}

/**
 * Passive touch observer on `UIScrollView` that never delays, cancels or claims touches (`state = .failed`),
 * letting `ConversationScrollStabilizer` freeze follow-pinning the instant a finger touches down on a row
 * and record the tapped coordinate for trailing-disclosure reveals.
 */
private final class ScrollTouchTracker: UIGestureRecognizer, UIGestureRecognizerDelegate {
    var onTouchChange: ((_ active: Bool, _ pointInScroll: CGPoint?) -> Void)?
    private var activeTouches = Set<UITouch>()

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        requiresExclusiveTouchType = false
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        activeTouches.formUnion(touches)
        let point = (touches.first ?? activeTouches.first).flatMap { view.map($0.location(in:)) }
        onTouchChange?(true, point)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        let point = (touches.first ?? activeTouches.first).flatMap { view.map($0.location(in:)) }
        onTouchChange?(true, point)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        let point = (touches.first ?? activeTouches.first).flatMap { view.map($0.location(in:)) }
        activeTouches.subtract(touches)
        onTouchChange?(!activeTouches.isEmpty, point)
        if activeTouches.isEmpty { state = .failed }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        let point = (touches.first ?? activeTouches.first).flatMap { view.map($0.location(in:)) }
        activeTouches.subtract(touches)
        onTouchChange?(!activeTouches.isEmpty, point)
        if activeTouches.isEmpty { state = .failed }
    }

    override func reset() {
        super.reset()
        if !activeTouches.isEmpty {
            activeTouches.removeAll()
            onTouchChange?(false, nil)
        }
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }
}

struct ScrollViewStabilizerHost: UIViewRepresentable {
    let stabilizer: ConversationScrollStabilizer
    var turnIndexOf: ((String) -> Int?)? = nil

    func makeUIView(context: Context) -> HostView {
        let view = HostView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        stabilizer.turnIndexOf = turnIndexOf
        view.stabilizer = stabilizer
        return view
    }

    func updateUIView(_ view: HostView, context: Context) {
        stabilizer.turnIndexOf = turnIndexOf
        view.stabilizer = stabilizer
        view.attachIfPossible()
    }

    final class HostView: UIView {
        weak var stabilizer: ConversationScrollStabilizer?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attachIfPossible()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            attachIfPossible()
            stabilizer?.contentDidLayout()
        }

        func attachIfPossible() {
            guard window != nil, let stabilizer else { return }
            var current = superview
            while let parent = current {
                if let sv = parent as? UIScrollView, !(sv is UITextView) {
                    stabilizer.attach(scrollView: sv, contentView: self)
                    return
                }
                current = parent.superview
            }
        }
    }
}

/** Zero-cost invisible marker attached behind each turn so `ConversationScrollStabilizer` tracks its exact content Y. */
struct TurnAnchorMarker: UIViewRepresentable {
    static let tailPadding: CGFloat = 24
    static let endInset: CGFloat = 1
    @Environment(\.scrollStabilizer) private var stabilizer
    let turnId: String
    var ownerTurnId: String? = nil

    func makeUIView(context: Context) -> MarkerView {
        let view = MarkerView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.turnId = turnId
        view.ownerTurnId = ownerTurnId
        view.stabilizer = stabilizer
        return view
    }

    func updateUIView(_ view: MarkerView, context: Context) {
        view.ownerTurnId = ownerTurnId
        if view.turnId != turnId || view.stabilizer !== stabilizer {
            view.stabilizer?.unregister(turnId: view.turnId, view: view)
            view.turnId = turnId
            view.stabilizer = stabilizer
        }
        if view.window != nil {
            stabilizer?.register(turnId: turnId, view: view)
        }
    }

    static func dismantleUIView(_ view: MarkerView, coordinator: ()) {
        view.stabilizer?.unregister(turnId: view.turnId, view: view)
        view.stabilizer = nil
    }

    final class MarkerView: UIView {
        var turnId = ""
        var ownerTurnId: String?
        weak var stabilizer: ConversationScrollStabilizer?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil {
                stabilizer?.register(turnId: turnId, view: self)
            } else {
                stabilizer?.unregister(turnId: turnId, view: self)
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            if window != nil {
                stabilizer?.markerDidLayout(self)
            }
        }
    }
}

private struct ReadingControlsOverlay: View {
    let away: Bool
    let messageCount: Int
    @State private var countAtDeparture: Int?
    let offersTurnIndex: Bool
    let reduceMotion: Bool
    let openIndex: () -> Void
    let toLatest: () -> Void

    var body: some View {
        let fresh = max(0, messageCount - (countAtDeparture ?? messageCount))
        ZStack {
            if away {
                PhoneFloatingPill {
                    if offersTurnIndex {
                        Button(action: openIndex) { PhoneFloatingPillLabel(systemImage: "list.bullet") }
                            .accessibilityLabel("定位提问")
                        PhoneFloatingPillRule()
                    }
                    Button(action: toLatest) {
                        PhoneFloatingPillLabel(title: fresh > 0 ? "\(fresh) 条新内容" : "回到最新", systemImage: "arrow.down")
                    }
                    .accessibilityLabel(fresh > 0 ? "回到最新，\(fresh) 条新内容" : "回到最新")
                }
                .background(KeyboardDismissExclusion())
                .frame(maxWidth: .infinity)
                .background {
                    LinearGradient(stops: [
                        .init(color: PhoneTheme.canvas.opacity(0), location: 0),
                        .init(color: PhoneTheme.canvas.opacity(0.86), location: 0.55),
                        .init(color: PhoneTheme.canvas, location: 1),
                    ], startPoint: .top, endPoint: .bottom)
                    .padding(.top, -20)
                    .allowsHitTesting(false).accessibilityHidden(true)
                }
                // Fades both ways: a jump back to the latest takes the pill with it rather than cutting it out.
                .transition(.asymmetric(insertion: .opacity, removal: .opacity.animation(PhoneMotion.exit(.enter))))
            }
        }
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: away)
        .onChange(of: away, initial: true) { _, reading in
            countAtDeparture = reading ? messageCount : nil
        }
    }
}

private extension PhoneTranscriptFrame {
    var isAtEnd: Bool {
        !position(after: nil, away: false, scrolling: false).followEnd
    }
}

private final class ReadingMovement {
    var memoryGeneration: UUID?
    var fillReader: UUID?
    var fillCount = 0
    var last: PhoneTranscriptFrame?
    var scrolling: Bool? = if #available(iOS 18, *) { false } else { nil }
    var jumpingToLatest = false
    var jumpToken = 0

    func beginJumpToLatest() -> Int {
        jumpToken += 1
        jumpingToLatest = true
        return jumpToken
    }
}

@MainActor private final class ScrollFrameTarget: NSObject {
    weak var stabilizer: ConversationScrollStabilizer?
    init(_ stabilizer: ConversationScrollStabilizer) { self.stabilizer = stabilizer }
    @objc func step(_ link: CADisplayLink) {
        guard let stabilizer else { link.invalidate(); return }
        stabilizer.stepJumpGlide(link.targetTimestamp)
    }
    @objc func prepend(_ link: CADisplayLink) {
        guard let stabilizer else { link.invalidate(); return }
        stabilizer.advancePrependFrame()
    }
}

private struct ReaderPaginationTrigger: Equatable {
    let ready: Bool
    let needsAutoFill: Bool
    let topZone: Int
}

private enum TranscriptGeometry: PreferenceKey {
    static var defaultValue: PhoneTranscriptFrame? { nil }
    static func reduce(value: inout PhoneTranscriptFrame?, nextValue: () -> PhoneTranscriptFrame?) { value = nextValue() ?? value }
}

/** A tab can remove lazy markers before onDisappear. Measure while the reader is still on screen. */
@MainActor final class ConversationScrollBookmark {
    private weak var reader: ConversationScrollStabilizer?
    private var captured: ConversationScrollMemory.Saved?

    fileprivate func attach(_ reader: ConversationScrollStabilizer) {
        self.reader = reader
        captured = nil
    }

    func capture() { captured = reader?.currentSavedAnchor() }

    fileprivate func take(from reader: ConversationScrollStabilizer) -> ConversationScrollMemory.Saved? {
        guard self.reader === reader else { return nil }
        defer { captured = nil; self.reader = nil }
        return captured
    }
}

/** Keep an on-screen turn and its position across session switches. Never persist a lazy height estimate. */
@MainActor final class ConversationScrollMemory {
    static let shared = ConversationScrollMemory()
    private(set) var generation = UUID()
    struct Saved {
        let turnId: String
        let screenY: CGFloat
    }
    private var entries: [String: Saved] = [:]
    private var order: [String] = []
    func save(session: String, anchor: Saved?) {
        guard let anchor else { entries.removeValue(forKey: session); order.removeAll { $0 == session }; return }
        entries[session] = anchor
        order.removeAll { $0 == session }; order.append(session)
        while order.count > 32 { entries.removeValue(forKey: order.removeFirst()) }
    }
    func restore(session: String, turnIndexOf: ((String) -> Int?)?) -> Saved? {
        guard let saved = entries[session], turnIndexOf?(saved.turnId) != nil else { return nil }
        return saved
    }
    func clear() { generation = UUID(); entries.removeAll(); order.removeAll() }
}
