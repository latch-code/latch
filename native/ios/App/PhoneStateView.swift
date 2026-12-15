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
    /** The symbol grows with the text, so it stays in proportion at large type. */
    @ScaledMetric(relativeTo: .headline) private var symbolSize: CGFloat = 28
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
                        Image(systemName: symbol).font(.system(size: symbolSize, weight: .regular)).imageScale(.medium)
                            .foregroundStyle(tone == .failure ? PhoneTheme.red : PhoneTheme.muted)
                            .frame(height: symbolSize * 9 / 7).accessibilityHidden(true)
                    }
                    VStack(spacing: PhoneSpace.xs) {
                        if let title {
                            HStack(spacing: PhoneSpace.xs) {
                                Text(title).font(.headline).foregroundStyle(PhoneTheme.ink).accessibilityAddTraits(.isHeader)
                                if let hint { HintButton(label: "详情", text: hint) }
                            }
                        }
                        if let detail { Text(detail).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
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

/** Calm, low-contrast skeleton placeholder shown only after a 300 ms delay on high-latency Relay loads. */
struct PhoneLoadingSkeleton: View {
    enum Style { case list, conversation }
    let style: Style
    var label: String? = nil
    var immediate = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown = false
    @State private var pulsing = false

    var body: some View {
        Group {
            if shown || immediate || reduceMotion {
                VStack(alignment: .leading, spacing: style == .list ? 18 : 20) {
                    if let label {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small).tint(PhoneTheme.muted).accessibilityHidden(true)
                            Text(label).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                        }
                        .padding(.bottom, 2)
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
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label ?? "正在读取")
            } else {
                Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(label ?? "正在读取")
            }
        }
        .task {
            if immediate || reduceMotion { shown = true; return }
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { shown = true }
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
