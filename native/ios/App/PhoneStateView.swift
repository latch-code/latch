import SwiftUI

/**
 * Loading, empty, locked, offline and failed in one shape: a symbol, a title, an optional short detail and at most one
 * action. Every screen and sheet draws its states with this, so they sit in the same place at the same sizes. A wait
 * shorter than 300 ms shows nothing, so a quick read does not flash a spinner, and the space it holds is the space the
 * content takes, so nothing jumps when it arrives. `fill` centres it in the region it is given (a little above the
 * middle, where the eye expects it); otherwise it sits 48 points below what comes before it, as in a list.
 */
struct PhoneStateView: View {
    enum Tone { case plain, failure }
    var title: String?
    var detail: String? = nil
    var symbol: String? = nil
    var action: (title: String, run: () -> Void)? = nil
    /** The action is the one thing to do here (查看 on locked content), drawn filled. */
    var prominent = false
    var loading = false
    var fill = true
    var tone: Tone = .plain
    /** The fine print, behind ⓘ beside the title rather than under it. */
    var hint: String? = nil
    /** Skips the 300 ms debounce when an explicit user retry or foreground resume needs immediate calm feedback. */
    var immediate = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var colorScheme
    /** The symbol grows with the text, so it stays in proportion at large type. */
    @ScaledMetric(relativeTo: .headline) private var symbolSize: CGFloat = 24
    @State private var waited = false

    static func loading(_ words: String? = nil, fill: Bool = true, immediate: Bool = false) -> PhoneStateView {
        PhoneStateView(title: words, loading: true, fill: fill, immediate: immediate)
    }

    var body: some View {
        Group {
            if loading {
                if waited || immediate || reduceMotion {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small).tint(PhoneTheme.muted).accessibilityHidden(true)
                        if let title { Text(title).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
                    }
                    .accessibilityElement(children: .combine).accessibilityLabel(title ?? "正在读取")
                    .transition(.opacity)
                } else {
                    // Holds the place (and keeps this view, and any task on it, alive) until the spinner is due,
                    // while exposing the loading state to VoiceOver immediately from 0 ms.
                    Color.clear.frame(height: fill ? nil : 20)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(title ?? "正在读取")
                }
            } else {
                VStack(spacing: PhoneSpace.m) {
                    if let symbol {
                        let badgeSide = min(max(symbolSize * 2.3, 52), 76)
                        let tint = tone == .failure ? PhoneTheme.red : PhoneTheme.muted
                        let fill = tone == .failure
                            ? PhoneTheme.red.opacity(colorScheme == .dark ? 0.16 : 0.10)
                            : PhoneTheme.raised
                        let ring = tone == .failure
                            ? PhoneTheme.red.opacity(colorScheme == .dark ? 0.34 : 0.24)
                            : PhoneTheme.line
                        ZStack {
                            Circle().fill(fill)
                            Circle().strokeBorder(ring, lineWidth: 0.75)
                            Image(systemName: symbol)
                                .font(.system(size: symbolSize, weight: .medium))
                                .imageScale(.medium)
                                .foregroundStyle(tint)
                        }
                        .frame(width: badgeSide, height: badgeSide)
                        .accessibilityHidden(true)
                    }
                    VStack(spacing: PhoneSpace.xs) {
                        if let title {
                            HStack(spacing: PhoneSpace.xs) {
                                Text(title).font(.headline).foregroundStyle(PhoneTheme.ink).accessibilityAddTraits(.isHeader)
                                if let hint { HintButton(label: "详情", text: hint) }
                            }
                        }
                        if let detail {
                            Text(detail)
                                .font(.subheadline)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineSpacing(2)
                        }
                    }
                    if let action {
                        Button(action.title, action: action.run).buttonStyle(PhoneActionStyle(prominent ? .primary : .secondary))
                            .padding(.top, PhoneSpace.xs)
                    }
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: typeSize.isAccessibilitySize ? 520 : 320)
                .padding(.horizontal, PhoneSpace.l)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: fill ? .infinity : nil)
        .padding(.top, fill ? 0 : 48)
        .padding(.bottom, fill ? 40 : 0)
        .task(id: loading) {
            guard loading else { waited = false; return }
            if immediate || reduceMotion { waited = true; return }
            waited = false
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { waited = true }
        }
    }
}

/** Compact fixed-height inline status row for bottom docks and cards, avoiding full-page 48 pt top padding jumps. */
struct PhoneInlineLoadingRow: View {
    let title: String
    var immediate = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false

    var body: some View {
        HStack(spacing: 8) {
            if shown || immediate || reduceMotion {
                ProgressView().controlSize(.small).tint(PhoneTheme.muted).accessibilityHidden(true)
                Text(title).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 36)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .task {
            if immediate || reduceMotion { shown = true; return }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { shown = true }
        }
    }
}

/** Amber status card for an unconfirmed submission or control write, replacing bare floating amber text above the dock. */
struct PendingWriteCard<Actions: View>: View {
    let title: String
    var detail: String? = nil
    var elevated = true
    @ViewBuilder let actions: () -> Actions
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize

    private var header: some View {
        HStack(spacing: 9) {
            ZStack {
                Circle().fill(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.22 : 0.15))
                Image(systemName: "clock")
                    .scaledFont(12, weight: .semibold, relativeTo: .footnote)
                    .foregroundStyle(PhoneTheme.amber)
            }
            .frame(width: 26, height: 26)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PhoneTheme.amber)
                    .multilineTextAlignment(.leading)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                if let detail {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(PhoneTheme.muted)
                        .multilineTextAlignment(.leading)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                }
            }
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                header
                Spacer(minLength: 6)
                HStack(spacing: 6) { actions() }
            }
            .padding(.vertical, 6)
            VStack(alignment: .leading, spacing: 4) {
                header
                HStack(spacing: 8) {
                    actions()
                    Spacer(minLength: 0)
                }
                .padding(.leading, 35)
            }
            .padding(.top, 10)
            .padding(.bottom, 4)
        }
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            ZStack {
                shape.fill(PhoneTheme.pop)
                shape.fill(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.12 : 0.06))
            }
            .shadow(
                color: elevated ? .black.opacity(colorScheme == .dark ? 0.48 : 0.11) : .clear,
                radius: elevated ? 12 : 0,
                y: elevated ? 4 : 0
            )
        }
        .overlay(
            shape.strokeBorder(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.40 : 0.28), lineWidth: 0.85)
        )
    }
}

/** Tactile pill button style for pending-write retry and abandon actions inside `PendingWriteCard`. */
struct PendingWritePillButtonStyle: ButtonStyle {
    enum Emphasis { case primary, secondary }
    let emphasis: Emphasis
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let fill: Color = emphasis == .primary
            ? PhoneTheme.amber.opacity(colorScheme == .dark ? 0.22 : 0.16)
            : PhoneTheme.raised
        let border: Color = emphasis == .primary
            ? PhoneTheme.amber.opacity(colorScheme == .dark ? 0.45 : 0.34)
            : PhoneTheme.lineStrong
        let ink: Color = emphasis == .primary ? PhoneTheme.amber : PhoneTheme.ink2
        configuration.label
            .font(.caption.weight(.semibold))
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 11)
            .frame(height: 30)
            .background(fill, in: Capsule())
            .overlay(Capsule().strokeBorder(border, lineWidth: 0.75))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .opacity(isEnabled ? (configuration.isPressed ? 0.65 : 1) : 0.45)
    }
}

/**
 * Centered or inline zero-shift waiting state with an unframed native spinner and headline.
 * Debounces brief waits (220 ms) so cached/LAN reads never flash, and pre-reserves the slow-hint and recovery-action
 * slots so crossing the 4 s threshold fades them in place with 0 pt vertical movement.
 */
struct PhoneWaitingState: View {
    let title: String
    var detail: String? = nil
    var slowHint: String? = nil
    var slowAction: (title: String, run: () -> Void)? = nil
    var fill = true
    var immediate = false
    /** Asked once, as the words are due: false keeps them away, for a wait that is already over. */
    var showing: (() -> Bool)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var shown = false
    @State private var slowed = false

    private var slowTimerKey: String {
        "\(slowHint ?? "")|\(slowAction?.title ?? "")"
    }

    var body: some View {
        Group {
            if shown || immediate || reduceMotion {
                VStack(spacing: PhoneSpace.s) {
                    ProgressView()
                        .controlSize(.regular)
                        .tint(PhoneTheme.muted)
                        .accessibilityHidden(true)

                    VStack(spacing: PhoneSpace.xs) {
                        Text(title)
                            .font(.headline)
                            .foregroundStyle(PhoneTheme.ink)
                            .accessibilityAddTraits(.isHeader)

                        if detail != nil || slowHint != nil {
                            ZStack {
                                if let detail {
                                    Text(detail)
                                        .font(.subheadline)
                                        .foregroundStyle(PhoneTheme.muted)
                                        .lineSpacing(2)
                                        .opacity(slowed && slowHint != nil ? 0 : 1)
                                }
                                if let slowHint {
                                    Text(slowHint)
                                        .font(.subheadline)
                                        .foregroundStyle(PhoneTheme.muted)
                                        .lineSpacing(2)
                                        .opacity(slowed ? 1 : 0)
                                }
                            }
                            .accessibilityHidden(slowed ? (slowHint == nil && detail == nil) : (detail == nil))
                        }
                    }

                    if let slowAction {
                        Button(slowAction.title, action: slowAction.run)
                            .buttonStyle(PhoneActionStyle(.secondary))
                            .padding(.top, PhoneSpace.xs)
                            .opacity(slowed ? 1 : 0)
                            .allowsHitTesting(slowed)
                            .accessibilityHidden(!slowed)
                    }
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: typeSize.isAccessibilitySize ? 520 : 320)
                .padding(.horizontal, PhoneSpace.l)
                .transition(.opacity)
                .accessibilityElement(children: slowed && slowAction != nil ? .contain : .combine)
            } else {
                Color.clear.frame(height: fill ? nil : 20)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(title)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: fill ? .infinity : nil)
        .padding(.top, fill ? 0 : 48)
        .padding(.bottom, fill ? 40 : 0)
        .task(id: immediate) {
            guard !shown else { return }
            if !immediate && !reduceMotion {
                do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
            }
            guard showing?() ?? true else { return }
            if immediate || reduceMotion { shown = true; return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { shown = true }
        }
        .task(id: slowTimerKey) {
            slowed = false
            guard slowHint != nil || slowAction != nil else { return }
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { slowed = true }
        }
    }
}

/** Calm, low-contrast skeleton placeholder shown on high-latency Relay loads, with a gentle recovery button if waiting exceeds 4 s. */
struct PhoneLoadingSkeleton: View {
    enum Style { case list, conversation }
    let style: Style
    var label: String? = nil
    var immediate = false
    var slowHint: String? = nil
    var slowAction: (title: String, run: () -> Void)? = nil
    /** Asked once, as the outline is due: false keeps it away, for a wait that is already over. */
    var showing: (() -> Bool)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false
    @State private var slowed = false
    @State private var pulsing = false

    var body: some View {
        Group {
            if shown || immediate || reduceMotion {
                VStack(alignment: .leading, spacing: style == .list ? 18 : 20) {
                    if let label {
                        // Reserve slow-hint and slow-action geometry from frame 0 so the 4 s transition never pushes blocks down.
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small).tint(PhoneTheme.muted).accessibilityHidden(true)
                                Text(label).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                                Spacer(minLength: 8)
                                if let slowAction {
                                    Button(action: slowAction.run) {
                                        Text(slowAction.title)
                                            .font(.footnote.weight(.semibold))
                                            .foregroundStyle(PhoneTheme.ink)
                                            .lineLimit(1)
                                            .fixedSize(horizontal: true, vertical: false)
                                            .padding(.horizontal, 10)
                                            .frame(height: 30)
                                            .background(PhoneTheme.raised, in: Capsule())
                                            .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .opacity(slowed ? 1 : 0)
                                    .allowsHitTesting(slowed)
                                    .accessibilityHidden(!slowed)
                                }
                            }
                            .frame(minHeight: 44)
                            if let slowHint {
                                Text(slowHint)
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .opacity(slowed ? 1 : 0)
                                    .accessibilityHidden(!slowed)
                            }
                        }
                    }
                    Group {
                        if style == .list {
                            ForEach(0..<5, id: \.self) { index in
                                HStack(spacing: 12) {
                                    RoundedRectangle(cornerRadius: 6).fill(PhoneTheme.bubble).frame(width: 24, height: 24)
                                    VStack(alignment: .leading, spacing: 6) {
                                        RoundedRectangle(cornerRadius: 4).fill(PhoneTheme.bubble)
                                            .frame(width: CGFloat(140 + (index * 37) % 90), height: 14)
                                        RoundedRectangle(cornerRadius: 4).fill(PhoneTheme.sunken)
                                            .frame(width: CGFloat(90 + (index * 29) % 60), height: 11)
                                    }
                                    Spacer(minLength: 0)
                                }
                            }
                        } else {
                            // Calm user bubble + assistant reply blocks.
                            HStack {
                                Spacer(minLength: 80)
                                RoundedRectangle(cornerRadius: 16).fill(PhoneTheme.bubble).frame(width: 190, height: 38)
                            }
                            VStack(alignment: .leading, spacing: 10) {
                                RoundedRectangle(cornerRadius: 5).fill(PhoneTheme.bubble).frame(maxWidth: .infinity).frame(height: 14)
                                RoundedRectangle(cornerRadius: 5).fill(PhoneTheme.bubble).frame(maxWidth: 280).frame(height: 14)
                                RoundedRectangle(cornerRadius: 5).fill(PhoneTheme.sunken).frame(maxWidth: 220).frame(height: 14)
                            }
                            HStack {
                                Spacer(minLength: 110)
                                RoundedRectangle(cornerRadius: 16).fill(PhoneTheme.bubble).frame(width: 150, height: 36)
                            }
                            VStack(alignment: .leading, spacing: 10) {
                                RoundedRectangle(cornerRadius: 5).fill(PhoneTheme.bubble).frame(maxWidth: .infinity).frame(height: 14)
                                RoundedRectangle(cornerRadius: 5).fill(PhoneTheme.sunken).frame(maxWidth: 240).frame(height: 14)
                            }
                        }
                    }
                    .opacity(reduceMotion ? 0.7 : (pulsing ? 0.45 : 0.85))
                    .animation(reduceMotion ? nil : .easeInOut(duration: 1.0).repeatForever(autoreverses: true), value: pulsing)
                    .onAppear { if !reduceMotion { pulsing = true } }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, PhoneSpace.page).padding(.top, PhoneSpace.m)
                .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .transition(.opacity)
                .accessibilityElement(children: slowed && slowAction != nil ? .contain : .ignore)
                .accessibilityLabel(label ?? "正在读取")
            } else {
                Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(label ?? "正在读取")
            }
        }
        .task {
            if !immediate && !reduceMotion {
                do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
            }
            guard showing?() ?? true else { return }
            if immediate || reduceMotion { shown = true }
            else { withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { shown = true } }
            guard slowHint != nil || slowAction != nil else { return }
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { slowed = true }
        }
    }
}

/** The spacing steps every screen uses, in points: 4, 8, 12, 16, 24, 32. */
enum PhoneSpace {
    static let xs: CGFloat = 4
    static let s: CGFloat = 8
    static let m: CGFloat = 12
    static let page: CGFloat = 16
    static let l: CGFloat = 24
    static let xl: CGFloat = 32
}

/**
 * The actions at the bottom of a full-screen step (the scanner): one row, centred and no wider than a phone, above the
 * home indicator. Two that do not fit side by side stack.
 */
struct PhoneBottomBar<Content: View>: View {
    @ViewBuilder let content: Content
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: PhoneSpace.m) { content }
            VStack(spacing: PhoneSpace.m) { content }
        }
        .frame(maxWidth: 460)
        .padding(.horizontal, PhoneSpace.page).padding(.top, PhoneSpace.m).padding(.bottom, PhoneSpace.s)
        .frame(maxWidth: .infinity)
    }
}
