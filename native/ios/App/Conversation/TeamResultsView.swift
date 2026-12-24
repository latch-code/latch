import LatchNativeCore
import SwiftUI

/**
 * A team's results, in place of the person's bubble the Host's message would be (the web's `TeamResults`): a row per
 * member with its Harness, name, first line and how it ended; a row opens to that member's whole reply, read from its
 * own session, with 打开会话. The message as it was sent waits behind 发给 Agent 的原文.
 */
struct TeamResultsView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.layoutDirection) private var layoutDirection
    let message: NativeJSON
    let card: PhoneTeamReturn.Card
    @State private var opened: Set<String> = []
    @State private var source = false
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Label(card.title, systemImage: "person.2").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 4)
            ForEach(card.rows) { row in
                VStack(alignment: .leading, spacing: 0) {
                    Button { if row.sessionId != nil { withAnimation(.easeOut(duration: 0.2)) { toggle(row.itemId) } } } label: { head(row) }
                        .buttonStyle(.plain).disabled(row.sessionId == nil)
                        .accessibilityValue(row.sessionId == nil ? "" : opened.contains(row.itemId) ? "已展开" : "已折叠")
                    if opened.contains(row.itemId), let session = row.sessionId {
                        MemberReplyView(sessionId: session, requestId: row.requestId)
                            .padding(.horizontal, 12).padding(.bottom, 10).transition(.opacity)
                    }
                }
            }
            Button { withAnimation(.easeOut(duration: 0.2)) { source.toggle() } } label: {
                HStack(spacing: 8) {
                    chevron(source)
                    Text("发给 Agent 的原文").scaledFont(14, relativeTo: .subheadline).foregroundStyle(PhoneTheme.muted)
                    Spacer(minLength: 0)
                }.padding(.horizontal, 12).frame(minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(source ? "已展开" : "已折叠")
            if source {
                ConversationText(text: PhoneConversation.visible(message["text"].string ?? ""), size: 14)
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                    .padding(.horizontal, 12).padding(.bottom, 12)
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
    private func toggle(_ id: String) { if opened.contains(id) { opened.remove(id) } else { opened.insert(id) } }
    private func chevron(_ open: Bool) -> some View {
        Image(systemName: "chevron.forward").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
            // The words beside it have a fixed size and its column a fixed width.
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .rotationEffect(.degrees(open ? (layoutDirection == .rightToLeft ? -90 : 90) : 0)).frame(width: 12)
    }
    private func head(_ row: PhoneTeamReturn.Row) -> some View {
        let open = opened.contains(row.itemId)
        return HStack(spacing: 8) {
            if row.sessionId != nil { chevron(open) } else { Color.clear.frame(width: 12) }
            EngineTile(mark: model.engineMark(row.harnessId), size: 16)
            Text(PhoneConversation.visible(row.name)).scaledFont(15, weight: .medium, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(1).layoutPriority(1)
            if !open, let said = row.state == "unstarted" ? row.refusal : row.said {
                Text(PhoneConversation.visible(said)).scaledFont(14, relativeTo: .subheadline).foregroundStyle(row.state == "unstarted" ? PhoneTheme.red.opacity(0.85) : PhoneTheme.muted).lineLimit(1)
            }
            Spacer(minLength: 6)
            if let diff = row.diff, diff.hasChanges { TeamDiffView(diff: diff) }
            MemberStateWord(state: row.state)
        }.padding(.horizontal, 12).frame(minHeight: 44).contentShape(Rectangle())
    }
}

/** Host-computed Git diff totals (+A −R) for a member's worktree. */
struct TeamDiffView: View {
    let diff: PhoneTeamGraph.Diff
    var body: some View {
        HStack(spacing: 3) {
            if diff.files > 0 {
                Text("\(diff.files) 文件").foregroundStyle(PhoneTheme.muted)
            }
            if diff.added > 0 || diff.removed > 0 {
                Text("+\(diff.added)").foregroundStyle(PhoneTheme.green)
                Text("−\(diff.removed)").foregroundStyle(PhoneTheme.red)
            }
        }
        .scaledFont(12, relativeTo: .caption).monospacedDigit().lineLimit(1).fixedSize()
    }
}

/** How a member ended, in the tone the web gives it: blue at work, amber waiting, red failed or never started, a tick when done. */
struct MemberStateWord: View {
    let state: String
    var body: some View {
        HStack(spacing: 4) {
            switch state {
            case "running", "starting": ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
            case "done": Image(systemName: "checkmark").font(PhoneIcon.mark).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            case "failed": Image(systemName: "xmark").font(PhoneIcon.mark).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            default: EmptyView()
            }
            Text(PhoneTeamReturn.words(state))
        }
        .scaledFont(13, relativeTo: .footnote).foregroundStyle(tone).lineLimit(1).fixedSize()
    }
    private var tone: Color {
        switch state {
        case "running", "starting": PhoneTheme.accentText
        case "waiting": PhoneTheme.amber
        case "failed", "unstarted": PhoneTheme.red
        case "done": PhoneTheme.ink2
        default: PhoneTheme.muted
        }
    }
}

/** A member's whole reply to the round, read from its own session when its row opens. */
private struct MemberReplyView: View {
    @EnvironmentObject private var model: PhoneModel
    let sessionId: String
    let requestId: String?
    @State private var reply: Result<String, PhoneMemberReplyFailure>?
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch reply {
            case nil: HStack(spacing: 6) { ProgressView().controlSize(.small); Text("读取中") }.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            case let .failure(failure): Text(failure.words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            case let .success(text) where text.isEmpty: Text("没有回复").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            case let .success(text): MarkdownView(text: text, size: 15)
            }
            Button("打开会话", systemImage: "arrow.up.forward.app") { Task { await model.openSession(sessionId) } }
                .buttonStyle(PhoneActionStyle(.secondary))
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .task(id: sessionId + (requestId ?? "")) { reply = await model.memberReply(session: sessionId, requestId: requestId) }
    }
}

struct PhoneMemberReplyFailure: Error, Equatable { let words: String }

extension PhoneModel {
    /** A team member's reply, read through the window already open; a closed window says so rather than asking for one. */
    func memberReply(session: String, requestId: String?) async -> Result<String, PhoneMemberReplyFailure> {
        #if LATCH_SCREENS
        if staged { return .success(PhoneTeamReturn.reply(stagedMemberSessions[session] ?? [], requestId: requestId)) }
        #endif
        guard hasContentWindow, let workspace else { return .failure(PhoneMemberReplyFailure(words: "打开会话后可以看到它的回复")) }
        do {
            let detail = try await workspace.detail(session)
            return .success(PhoneTeamReturn.reply(detail["messages"].array, requestId: requestId))
        } catch {
            return .failure(PhoneMemberReplyFailure(words: (error as? NativeFailure) == .expired ? "查看已过期，重新打开后再看" : "没能读取它的回复"))
        }
    }
}
