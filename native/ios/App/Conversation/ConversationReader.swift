import LatchNativeCore
import SwiftUI

private enum ConversationAnchor: Hashable { case latest }

enum ConversationFindMode: Identifiable {
    case search, questions
    var id: Self { self }
}

struct ConversationReader<Content: View>: View {
    @EnvironmentObject private var model: PhoneModel
    let session: String
    let contentEpoch: UUID
    let offersTurnIndex: Bool
    @Binding var finding: ConversationFindMode?
    var submittedPrompt: String? = nil
    /** Changes each time earlier messages join above; what is on screen then keeps its place. */
    var prepends = 0
    /** The turns shown; iOS 17 brings the one that was first back to the top after earlier messages join above it. */
    var turnIds: [String] = []
    /** True while the session is actively streaming at the bottom (suppresses post-prepend height compensation). */
    var live = false
    /** Called early while scrolling up so the next earlier-message page can prefetch before reaching the top. */
    var prefetchEarlier: (() -> Void)? = nil
    /** Called as the reader moves up to within a few rows of the first message shown. */
    var nearStart: (() -> Void)? = nil
    @ViewBuilder var content: Content
    @Namespace private var viewport
    @State private var away = false
    @State private var movement = ReadingMovement()
    @State private var pendingTurn: String?
    @State private var selectedTurn: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if #available(iOS 18, *) {
                ModernConversationReader(session: session, offersTurnIndex: offersTurnIndex, submittedPrompt: submittedPrompt,
                    prepends: prepends, live: live, prefetchEarlier: prefetchEarlier, nearStart: nearStart,
                    selectedTurn: $selectedTurn, openIndex: openIndex, content: { content })
            } else {
                legacyBody
            }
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
                    apply(frame, reader: reader)
                }
                .clipped()
                .overlay(alignment: .bottom) {
                    ReadingControlsOverlay(away: away, offersTurnIndex: offersTurnIndex, reduceMotion: reduceMotion,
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
    let submittedPrompt: String?
    let prepends: Int
    let live: Bool
    let prefetchEarlier: (() -> Void)?
    let nearStart: (() -> Void)?
    @EnvironmentObject private var model: PhoneModel
    @Binding var selectedTurn: String?
    let openIndex: () -> Void
    @ViewBuilder let content: () -> Content
    private let initialAway: Bool
    @State private var scrollPosition: ScrollPosition
    @State private var away: Bool
    /** The joins whose height the offset has taken up. */
    @State private var keptPrepends: Int
    @State private var movement = ReadingMovement()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @MainActor init(session: String, offersTurnIndex: Bool, submittedPrompt: String?, prepends: Int, live: Bool,
                    prefetchEarlier: (() -> Void)?, nearStart: (() -> Void)?, selectedTurn: Binding<String?>,
                    openIndex: @escaping () -> Void, @ViewBuilder content: @escaping () -> Content) {
        self.session = session
        self.offersTurnIndex = offersTurnIndex
        self.submittedPrompt = submittedPrompt
        self.prepends = prepends
        self.live = live
        self.prefetchEarlier = prefetchEarlier
        self.nearStart = nearStart
        self._selectedTurn = selectedTurn
        self.openIndex = openIndex
        self.content = content
        let saved = ConversationScrollMemory.shared.restore(session: session)
        let restoredAway = saved?.away == true
        self.initialAway = restoredAway
        self._away = State(initialValue: restoredAway)
        self._scrollPosition = State(initialValue: restoredAway ? ScrollPosition(y: saved?.top ?? 0) : ScrollPosition(edge: .bottom))
        self._keptPrepends = State(initialValue: prepends)
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 0) {
                    content()
                    Color.clear.frame(height: 1).id(ConversationAnchor.latest).accessibilityHidden(true)
                }
                .environment(\.revealTurn, RevealTurn(session: session) { selectedTurn = $0 })
            }
            .scrollPosition($scrollPosition)
            .defaultScrollAnchor(initialAway ? .top : .bottom, for: .initialOffset)
            .defaultScrollAnchor(away ? nil : .bottom, for: .sizeChanges)
            .onAppear {
                keptPrepends = prepends
                if let saved = ConversationScrollMemory.shared.restore(session: session),
                   saved.away, movement.lastTop.map({ abs($0 - saved.top) > 4 }) ?? false {
                    away = true
                    scrollPosition.scrollTo(y: saved.top)
                }
            }
            .onDisappear {
                model.readerCoasting = false
                if let top = movement.lastTop {
                    ConversationScrollMemory.shared.save(session: session, away: away, top: max(0, top))
                }
            }
            .onScrollPhaseChange { _, phase in
                model.readerCoasting = phase == .decelerating || phase == .animating
                movement.scrolling = phase == .interacting || phase == .decelerating
                if phase == .interacting {
                    movement.jumpingToLatest = false
                    movement.prependSettleUntil = nil
                } else if phase == .idle, movement.jumpingToLatest {
                    movement.jumpingToLatest = false
                    if !away, let last = movement.last, !last.isAtEnd {
                        scrollPosition.scrollTo(edge: .bottom)
                    }
                }
            }
            .onScrollGeometryChange(for: ReaderScroll.self) { geometry in
                let top = geometry.contentOffset.y + geometry.contentInsets.top
                return ReaderScroll(height: geometry.contentSize.height, viewport: geometry.containerSize.height, top: top,
                    frame: PhoneTranscriptFrame(
                        contentHeight: geometry.contentSize.height,
                        viewportHeight: geometry.containerSize.height,
                        offset: top))
            } action: { old, new in
                movement.lastTop = new.top
                // Earlier messages joined above: move down by the height they added, so what was on screen stays anchored.
                if prepends != keptPrepends, new.height > old.height {
                    keptPrepends = prepends
                    away = true
                    movement.prependSettleUntil = .now.advanced(by: .milliseconds(350))
                    scrollPosition.scrollTo(y: max(0, old.top + new.height - old.height))
                    movement.last = new.frame
                    return
                }
                // Compensate LazyVStack estimated-height refinements for newly prepended rows during the brief settle window.
                if let settleUntil = movement.prependSettleUntil {
                    if ContinuousClock.now >= settleUntil || movement.scrolling == true {
                        movement.prependSettleUntil = nil
                    } else if !live, away, new.height > old.height, abs(new.top - old.top) < 2, new.height - old.height < 4000 {
                        scrollPosition.scrollTo(y: max(0, old.top + new.height - old.height))
                        movement.last = new.frame
                        return
                    }
                }
                // Predictive prefetch ~2 screens ahead and splice seamlessly well before hitting the top wall.
                if new.top < old.top {
                    if new.top < max(new.viewport * 2.0, 1200) { prefetchEarlier?() }
                    if new.top < max(new.viewport * 0.75, 420) { nearStart?() }
                }
                let frame = new.frame
                if movement.jumpingToLatest {
                    movement.last = frame
                    if frame.isAtEnd { movement.jumpingToLatest = false }
                    return
                }
                let position = frame.position(after: movement.last, away: away, scrolling: movement.scrolling)
                movement.last = frame
                if away != position.away { away = position.away }
                // Avoid fighting SwiftUI's `.defaultScrollAnchor(.bottom, for: .sizeChanges)` during live height growth:
                // only nudge imperatively if significantly drifted while idle with stable content height.
                if position.followEnd, movement.scrolling == false, old.height == new.height,
                   new.height - new.viewport - new.top > 36 {
                    scrollPosition.scrollTo(edge: .bottom)
                }
            }
            .onChange(of: submittedPrompt) { _, request in
                guard request != nil else { return }
                jumpToLatest(animated: false)
            }
            .onChange(of: selectedTurn) { _, turn in
                guard let turn else { return }
                movement.jumpingToLatest = false
                away = true
                reader.scrollTo(turn, anchor: .top)
                selectedTurn = nil
            }
            .clipped()
            .overlay(alignment: .bottom) {
                ReadingControlsOverlay(away: away, offersTurnIndex: offersTurnIndex, reduceMotion: reduceMotion,
                    openIndex: openIndex,
                    toLatest: { jumpToLatest(animated: true) })
            }
        }
    }

    private func jumpToLatest(animated: Bool) {
        let token = movement.beginJumpToLatest()
        away = false
        if animated && !reduceMotion {
            withAnimation(PhoneMotion.animation(.panel)) {
                scrollPosition.scrollTo(edge: .bottom)
            }
        } else {
            scrollPosition.scrollTo(edge: .bottom)
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(animated && !reduceMotion ? 320 : 120))
            guard movement.jumpToken == token, movement.jumpingToLatest else { return }
            movement.jumpingToLatest = false
            if !away, let last = movement.last, !last.isAtEnd {
                scrollPosition.scrollTo(edge: .bottom)
            }
        }
    }
}

private struct ReadingControlsOverlay: View {
    let away: Bool
    let offersTurnIndex: Bool
    let reduceMotion: Bool
    let openIndex: () -> Void
    let toLatest: () -> Void

    var body: some View {
        ZStack {
            if away {
                HStack(spacing: 0) {
                    if offersTurnIndex {
                        Button(action: openIndex) {
                            Label("定位提问", systemImage: "list.bullet")
                                .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                        }
                        Rectangle().fill(PhoneTheme.line).frame(width: 1, height: 14).accessibilityHidden(true)
                    }
                    Button(action: toLatest) {
                        Label("回到最新", systemImage: "arrow.down")
                            .padding(.horizontal, 12).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                }
                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2).buttonStyle(ReadingPillButtonStyle())
                .background {
                    Capsule().fill(PhoneTheme.raised).overlay { Capsule().strokeBorder(PhoneTheme.line) }
                        .padding(.vertical, 6).shadow(color: .black.opacity(0.08), radius: 3, y: 1)
                        .allowsHitTesting(false)
                }
                .background(KeyboardDismissExclusion())
                .frame(maxWidth: .infinity)
                .background {
                    LinearGradient(stops: [
                        .init(color: PhoneTheme.canvas.opacity(0), location: 0),
                        .init(color: PhoneTheme.canvas, location: 0.68),
                        .init(color: PhoneTheme.canvas, location: 1),
                    ], startPoint: .top, endPoint: .bottom)
                    .padding(.top, -12)
                    .allowsHitTesting(false).accessibilityHidden(true)
                }
                // Fades both ways: a jump back to the latest takes the pill with it rather than cutting it out.
                .transition(.asymmetric(insertion: .opacity, removal: .opacity.animation(PhoneMotion.exit(.enter))))
            }
        }
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: away)
    }
}

private struct ReadingPillButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.55 : 1)
    }
}

private extension PhoneTranscriptFrame {
    var isAtEnd: Bool {
        !position(after: nil, away: false, scrolling: false).followEnd
    }
}

private final class ReadingMovement {
    var last: PhoneTranscriptFrame?
    var lastTop: CGFloat?
    var scrolling: Bool? = if #available(iOS 18, *) { false } else { nil }
    var jumpingToLatest = false
    var jumpToken = 0
    var prependSettleUntil: ContinuousClock.Instant?

    func beginJumpToLatest() -> Int {
        jumpToken += 1
        jumpingToLatest = true
        return jumpToken
    }
}

private struct ReaderScroll: Equatable {
    let height: CGFloat
    let viewport: CGFloat
    let top: CGFloat
    let frame: PhoneTranscriptFrame
}

private enum TranscriptGeometry: PreferenceKey {
    static var defaultValue: PhoneTranscriptFrame? { nil }
    static func reduce(value: inout PhoneTranscriptFrame?, nextValue: () -> PhoneTranscriptFrame?) { value = nextValue() ?? value }
}

/** Remembers per-session reading scroll offsets in memory across session switches (cleared on lock). */
@MainActor final class ConversationScrollMemory {
    static let shared = ConversationScrollMemory()
    struct Saved { let away: Bool; let top: CGFloat }
    private var entries: [String: Saved] = [:]
    private var order: [String] = []
    func save(session: String, away: Bool, top: CGFloat) {
        if !away { entries.removeValue(forKey: session); order.removeAll { $0 == session }; return }
        entries[session] = Saved(away: true, top: top)
        order.removeAll { $0 == session }; order.append(session)
        while order.count > 32 { entries.removeValue(forKey: order.removeFirst()) }
    }
    func restore(session: String) -> Saved? { entries[session] }
    func clear() { entries.removeAll(); order.removeAll() }
}
