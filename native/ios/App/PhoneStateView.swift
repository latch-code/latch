import SwiftUI

/**
 * Loading, empty, failed and offline in one shape: a title, an optional detail and symbol, and at most one action. A
 * wait shorter than 300 ms shows nothing, so a quick read does not flash a spinner. `fill` centres it in the space it is
 * given; otherwise it sits 48 points below what comes before it.
 */
struct PhoneStateView: View {
    var title: String?
    var detail: String? = nil
    var symbol: String? = nil
    var action: (title: String, run: () -> Void)? = nil
    var loading = false
    var fill = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var waited = false

    static func loading(_ words: String? = nil, fill: Bool = true) -> PhoneStateView { PhoneStateView(title: words, loading: true, fill: fill) }

    var body: some View {
        Group {
            if loading {
                if waited {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small).tint(PhoneTheme.muted)
                        if let title { Text(title).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
                    }.transition(.opacity)
                }
            } else {
                VStack(spacing: 10) {
                    if let symbol { Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true) }
                    if let title { Text(title).font(PhoneTheme.body).foregroundStyle(detail == nil ? PhoneTheme.muted : PhoneTheme.ink) }
                    if let detail { Text(detail).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                    if let action { Button(action.title, action: action.run).buttonStyle(PhoneActionStyle(.secondary)) }
                }.multilineTextAlignment(.center).padding(.horizontal, 16)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: fill ? .infinity : nil)
        .padding(.top, fill ? 0 : 48)
        .task {
            guard loading, !waited else { return }
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            withAnimation(PhoneMotion.fading(.enter, reduce: reduceMotion)) { waited = true }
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
