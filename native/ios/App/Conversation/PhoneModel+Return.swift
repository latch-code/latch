import SwiftUI
import LatchNativeCore

extension PhoneModel {
    /** The first body published after a return names the first message that came while away, once. */
    func noteAwayCatchUp(_ detail: NativeJSON, session: String) {
        guard let mark = awayMark, mark.session == session else { return }
        if let first = mark.firstNew(in: detail) {
            awayFirstNew = (session, first)
            awayMark = nil
        }
    }
    func clearAwayDivider() {
        if awayFirstNew != nil { awayFirstNew = nil }
    }
    /** The turn the 「新」 divider goes above (`PhoneAwayMark.dividerTurn`). */
    func awayDividerTurn(session: String, turns: [PhoneTurn]) -> String? {
        guard let first = awayFirstNew, first.session == session else { return nil }
        return PhoneAwayMark.dividerTurn(firstNew: first.message, in: turns)
    }
}

/** Above the first row that arrived while the person was away; gone after a send, tap, or leaving the session. */
struct ConversationAwayDivider: View {
    @EnvironmentObject private var model: PhoneModel

    var body: some View {
        Button { model.clearAwayDivider() } label: {
            HStack(spacing: 8) {
                Rectangle().fill(PhoneTheme.lineStrong).frame(height: 0.75)
                Text("新消息")
                    .font(PhoneTheme.caption.weight(.semibold))
                    .foregroundStyle(PhoneTheme.accentText)
                    .fixedSize()
                Rectangle().fill(PhoneTheme.lineStrong).frame(height: 0.75)
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("新消息分隔线")
        .accessibilityHint("轻点清除标记")
    }
}

/** The Host's own announcement, in the inbox card's words, kept to one line above the composer. */
struct ConversationHostNotice: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    let notice: PhoneHostNotice

    var body: some View {
        let words = notice.words(computer: model.currentComputerName)
        HStack(spacing: 8) {
            Image(systemName: notice.state == "sleeping" ? "moon" : "arrow.triangle.2.circlepath")
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
                .accessibilityHidden(true)
            Text(PhoneConversation.visible(words.title))
                .font(PhoneTheme.caption.weight(.medium))
                .foregroundStyle(PhoneTheme.ink)
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            Text(words.body)
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
                .lineLimit(1)
                .layoutPriority(-1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 36)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .padding(.horizontal, 16)
        .accessibilityElement(children: .combine)
    }
}

/** Said only when a return has not been confirmed within half a second; the conversation stays readable beneath it. */
struct ConversationUpdatingMark: View {
    var body: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
            Text("更新中").font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(PhoneTheme.raised, in: Capsule())
        .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .accessibilityElement(children: .combine)
    }
}

/** 更新中 over the top of a transcript: it comes and goes without taking height from what is being read. */
private struct ReturnUpdatingOverlay: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let shown: Bool

    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            ZStack {
                if shown { ConversationUpdatingMark().padding(.top, 8).transition(.opacity) }
            }
            .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: shown)
            .allowsHitTesting(false)
        }
    }
}

extension View {
    func returnUpdatingMark(_ shown: Bool) -> some View { modifier(ReturnUpdatingOverlay(shown: shown)) }
}
