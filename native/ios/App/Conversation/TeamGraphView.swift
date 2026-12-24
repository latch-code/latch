import LatchNativeCore
import SwiftUI

/**
 * A team in its lead's conversation, the web's `TeamGraph` as it draws where the card is narrow: this session as a node,
 * a rail down from it that bends into a two-line pill per member, and last into the node where the results are. A pill
 * opens its member's session; 已交回 goes to the message that brought the results back. Controls let the person hold or
 * resume the round, toggle agent dispatch, edit acceptance criteria, stop/continue/steer/release a member, add a member,
 * send another round, or end the team.
 */
struct TeamGraphView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.revealTurn) private var reveal
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let card: PhoneTeamGraph.Card
    let leadName: String
    let leadMark: String?

    @State private var open: Bool
    @State private var confirmStopTeam = false
    @State private var confirmDeleteTeam = false
    @State private var editingAcceptance = false
    @State private var addingMember = false
    @State private var continuingMember: PhoneTeamGraph.Member?
    @State private var speakingMember: PhoneTeamGraph.Member?
    @State private var roundMember: PhoneTeamGraph.Member?

    init(card: PhoneTeamGraph.Card, leadName: String, leadMark: String?) {
        self.card = card
        self.leadName = leadName
        self.leadMark = leadMark
        _open = State(initialValue: card.defaultOpen)
    }

    private var canAct: Bool {
        model.canRun && model.hasContentWindow && model.privateSnapshot.confirmed && !model.busy && model.pending.isEmpty
    }

    private var hasHeadMenu: Bool {
        model.canRun && (card.canToggleDispatch || card.canEditAcceptance || card.canStopTeam || card.canDelete)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            head
            if open {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                VStack(alignment: .leading, spacing: 10) {
                    if card.dispatch || card.acceptance != nil || ((card.canHoldAll || card.canResumeAll) && card.byWords != nil) {
                        HStack(spacing: 6) {
                            if (card.canHoldAll || card.canResumeAll), let by = card.byWords {
                                Text(by).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                            if (card.canHoldAll || card.canResumeAll) && card.byWords != nil && (card.dispatch || card.acceptance != nil) {
                                Text("·").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.faint)
                            }
                            if card.dispatch {
                                Text("已让它自己派活").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                            if card.dispatch && card.acceptance != nil {
                                Text("·").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.faint)
                            }
                            if card.acceptance != nil {
                                Text("已设验收要求").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                        }
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        lead.padding(.bottom, TeamRail.gap)
                            .background { TeamRail.Stem(gap: TeamRail.gap).stroke(TeamRail.color(.idle), style: TeamRail.stroke(.idle)) }
                        ForEach(card.members) { member in
                            row(member).padding(.leading, TeamRail.width).padding(.bottom, TeamRail.gap)
                                .background { TeamRail.Branch(wire: member.wire, gap: TeamRail.gap, last: false) }
                        }
                        if card.canAddMember && model.canRun {
                            addRow.padding(.leading, TeamRail.width).padding(.bottom, TeamRail.gap)
                                .background { TeamRail.Branch(wire: .idle, gap: TeamRail.gap, last: false) }
                        }
                        end.padding(.leading, TeamRail.width)
                            .background { TeamRail.Branch(wire: card.endWire, gap: 0, last: true) }
                    }
                }
                .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 14)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("团队分工，\(card.members.count) 个成员")
        .onChange(of: card.isOpen) { previous, next in
            // Auto-expand when a previously folded team opens a new round.
            if !previous && next && !open {
                scrollStabilizer?.noteDisclosure(expanding: true)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { open = true }
            }
        }
        .confirmationDialog("结束这个团队？", isPresented: $confirmStopTeam) {
            Button("结束团队", role: .destructive) {
                let id = card.id
                Task { await model.performTeamControl { try PhoneTeamControl.stopTeam(id) } }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("还在运行的成员都会停下，结果留在这里不再交回。")
        }
        .confirmationDialog("删除这条团队分工记录？", isPresented: $confirmDeleteTeam) {
            Button("删除团队记录", role: .destructive) {
                let id = card.id
                Task { await model.performTeamControl { try PhoneTeamControl.deleteTeam(id) } }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("仅删除这条团队分工记录，成员会话、对话里的交回结果和改动文件都会保留。")
        }
        .sheet(isPresented: $editingAcceptance) {
            TeamAcceptanceSheet(teamId: card.id, initial: card.acceptance ?? "")
        }
        .sheet(isPresented: $addingMember) {
            TeamAddMemberSheet(teamId: card.id, defaultHarness: card.members.first?.harnessId)
        }
        .sheet(item: $continuingMember) { member in
            // A queued member has not started: this is its first message, so it starts rather than continues.
            TeamMemberPromptSheet(
                title: member.queued ? "改了再开始" : "改了再继续",
                subtitle: member.name,
                initial: member.prompt ?? "",
                placeholder: member.queued ? "写新要求再开始，留空按原要求开始" : "写新提示词，留空按「接着做」继续",
                allowEmpty: true,
                submitTitle: member.queued ? "开始" : "继续"
            ) { prompt in
                let teamId = card.id, itemId = member.itemId
                return await model.performTeamControl { try PhoneTeamControl.continueMember(teamId, itemId: itemId, prompt: prompt) }
            }
        }
        .sheet(item: $speakingMember) { member in
            TeamMemberSpeakSheet(teamId: card.id, member: member)
        }
        .sheet(item: $roundMember) { member in
            TeamMemberPromptSheet(
                title: "再派一轮",
                subtitle: member.name,
                placeholder: "写下这一轮要它做的事",
                allowEmpty: false,
                submitTitle: "发送"
            ) { prompt in
                let teamId = card.id, itemId = member.itemId
                return await model.performTeamControl { try PhoneTeamControl.sendRound(teamId, itemId: itemId, prompt: prompt) }
            }
        }
    }

    private var hasHeadControls: Bool {
        (model.canRun && (card.canHoldAll || card.canResumeAll)) || hasHeadMenu
    }

    private var head: some View {
        HStack(spacing: 4) {
            Button {
                let next = !open
                scrollStabilizer?.noteDisclosure(expanding: next)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { open = next }
            } label: {
                HStack(spacing: 8) {
                    Text(PhoneConversation.visible(card.title))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink2)
                        .lineLimit(1)
                    Text(card.count)
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .monospacedDigit()
                        .fixedSize()
                    if let round = card.roundWords {
                        // The desktop says who sent the round on hover; keep the head roomy when 全部停下/继续 sits beside it.
                        let inlineBy = open && !card.canHoldAll && !card.canResumeAll ? card.byWords : nil
                        Text([round, inlineBy].compactMap { $0 }.joined(separator: " · "))
                            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).monospacedDigit().lineLimit(1).fixedSize()
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(PhoneTheme.bubble, in: Capsule())
                    }
                    Spacer(minLength: 4)
                    if !open {
                        collapsedStatus
                    }
                    Image(systemName: open ? "chevron.down" : "chevron.forward")
                        .scaledFont(10, weight: .semibold)
                        .foregroundStyle(PhoneTheme.muted)
                }
                .padding(.leading, 14)
                .padding(.trailing, hasHeadControls ? 4 : 14)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(PhoneConversation.visible(card.title))，\(card.count)，\(card.endWords)")
            .accessibilityValue(open ? "已展开" : "已收起")
            if hasHeadControls {
                headActions.padding(.trailing, 4)
            }
        }
    }

    private var collapsedStatus: some View {
        HStack(spacing: 4) {
            switch card.end {
            case .members: ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
            case .returned: Image(systemName: "checkmark").scaledFont(10, weight: .semibold, relativeTo: .caption2)
            default: EmptyView()
            }
            Text(card.endWords)
            if let count = card.endCount { Text(count).monospacedDigit() }
        }
        .font(PhoneTheme.caption)
        .foregroundStyle(endTone)
        .lineLimit(1)
        .fixedSize()
    }

    private var headActions: some View {
        HStack(spacing: 6) {
            if model.canRun && card.canHoldAll {
                Button("全部停下") {
                    let id = card.id
                    Task { await model.performTeamControl { try PhoneTeamControl.holdAll(id) } }
                }
                .buttonStyle(PhoneActionStyle(.secondary))
                .disabled(!canAct)
            } else if model.canRun && card.canResumeAll {
                Button("继续") {
                    let id = card.id
                    Task { await model.performTeamControl { try PhoneTeamControl.resumeAll(id) } }
                }
                .buttonStyle(PhoneActionStyle(.primary))
                .disabled(!canAct)
            }
            if hasHeadMenu {
                Menu {
                    if card.canToggleDispatch {
                        Button {
                            let id = card.id, next = !card.dispatch
                            Task { await model.performTeamControl { try PhoneTeamControl.setDispatch(id, enabled: next) } }
                        } label: {
                            Label("让它自己派活", systemImage: card.dispatch ? "checkmark" : "arrow.triangle.branch")
                        }
                    }
                    if card.canEditAcceptance {
                        Button { editingAcceptance = true } label: {
                            Label("验收要求", systemImage: "checklist")
                        }
                        Button {
                            let id = card.id, next = !card.notesShared
                            Task { await model.performTeamControl { try PhoneTeamControl.setNotesShared(id, enabled: next) } }
                        } label: {
                            Label("成员之间互通说明", systemImage: card.notesShared ? "checkmark" : "arrow.left.arrow.right")
                        }
                    }
                    if card.canStopTeam {
                        Divider()
                        Button(role: .destructive) { confirmStopTeam = true } label: {
                            Label("结束团队", systemImage: "xmark.circle")
                        }
                    }
                    if card.canDelete {
                        if card.canToggleDispatch || card.canEditAcceptance {
                            Divider()
                        }
                        Button(role: .destructive) { confirmDeleteTeam = true } label: {
                            Label("删除团队记录", systemImage: "trash")
                        }
                    }
                } label: {
                    PhoneActionLabel("更多团队操作", systemImage: "ellipsis", iconOnly: true)
                }
                .disabled(!canAct)
            }
        }
    }

    private var lead: some View {
        HStack(spacing: 6) {
            EngineTile(mark: leadMark, size: 16)
            Text(PhoneConversation.visible(leadName)).scaledFont(14, weight: .medium, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(1)
        }
        .padding(.horizontal, 10).frame(minHeight: TeamRail.node)
        .background(PhoneTheme.raised, in: Capsule())
        .overlay(Capsule().strokeBorder(PhoneTheme.line))
    }

    private func memberHasActions(_ member: PhoneTeamGraph.Member) -> Bool {
        guard model.canRun && card.state != "kept" && card.state != "stopping" else { return false }
        return member.canStop || member.canStartNow || member.canContinue || member.canRelease || (card.canSendRound && member.sessionId != nil)
    }

    private func row(_ member: PhoneTeamGraph.Member) -> some View {
        let action: (() -> Void)? = member.sessionId.map { session in
            { Task { await model.openSession(session) } }
        }
        return MemberPill(member: member, open: action, trailingMenu: memberHasActions(member) ? AnyView(memberMenu(member)) : nil)
    }

    @ViewBuilder private func memberMenu(_ member: PhoneTeamGraph.Member) -> some View {
        Menu {
            if member.canStartNow {
                Button {
                    let teamId = card.id, itemId = member.itemId
                    Task { await model.performTeamControl { try PhoneTeamControl.startMemberNow(teamId, itemId: itemId) } }
                } label: {
                    Label("现在开始", systemImage: "play.circle")
                }
            }
            if member.canHoldQueued {
                Button {
                    let teamId = card.id, itemId = member.itemId
                    Task { await model.performTeamControl { try PhoneTeamControl.stopMember(teamId, itemId: itemId) } }
                } label: {
                    Label("停下", systemImage: "pause.circle")
                }
            }
            if member.canStop {
                Button {
                    let teamId = card.id, itemId = member.itemId
                    Task { await model.performTeamControl { try PhoneTeamControl.stopMember(teamId, itemId: itemId) } }
                } label: {
                    Label("现在停下", systemImage: "stop.circle")
                }
                if !member.stopAfterTurn {
                    Button {
                        let teamId = card.id, itemId = member.itemId
                        Task { await model.performTeamControl { try PhoneTeamControl.stopMember(teamId, itemId: itemId, afterTurn: true) } }
                    } label: {
                        Label("这一轮做完再停", systemImage: "stop.circle.fill")
                    }
                }
                Button { speakingMember = member } label: {
                    Label("发话…", systemImage: "text.bubble")
                }
            }
            if member.canContinue {
                Button { continuingMember = member } label: {
                    Label(member.queued ? "改了再开始…" : "改了再继续…", systemImage: member.queued ? "pencil.circle" : "play.circle")
                }
            }
            if member.canRelease {
                Button {
                    let teamId = card.id, itemId = member.itemId
                    Task { await model.performTeamControl { try PhoneTeamControl.releaseMember(teamId, itemId: itemId) } }
                } label: {
                    Label("不等它", systemImage: "arrow.right.circle")
                }
            }
            if card.canSendRound, member.sessionId != nil {
                Button { roundMember = member } label: {
                    Label("再派一轮…", systemImage: "arrow.clockwise")
                }
            }
            if let session = member.sessionId {
                Divider()
                Button { Task { await model.openSession(session) } } label: {
                    Label("打开会话", systemImage: "arrow.up.right")
                }
            }
        } label: {
            PhoneActionLabel("「\(PhoneConversation.visible(member.name, preservingLayout: false))」的操作", systemImage: "ellipsis", iconOnly: true)
        }
        .disabled(!canAct)
    }

    private var addRow: some View {
        Button { addingMember = true } label: {
            HStack(spacing: 6) {
                Image(systemName: "plus").scaledFont(12, weight: .semibold, relativeTo: .caption)
                Text("加成员").scaledFont(13, weight: .medium, relativeTo: .footnote)
            }
            .foregroundStyle(PhoneTheme.ink2)
            .padding(.horizontal, 12).frame(minHeight: TeamRail.node)
            .background(PhoneTheme.raised, in: Capsule())
            .overlay(Capsule().strokeBorder(PhoneTheme.line))
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canAct)
    }

    @ViewBuilder private var end: some View {
        let word = HStack(spacing: 6) {
            switch card.end {
            case .members: ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
            case .returned: Image(systemName: "checkmark").scaledFont(11, weight: .semibold, relativeTo: .caption2)
            default: EmptyView()
            }
            Text(card.endWords).foregroundStyle(endTone)
            if let count = card.endCount { Text(count).foregroundStyle(PhoneTheme.muted).monospacedDigit() }
            if let kept = card.kept { Text("· " + kept).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
        }
        .scaledFont(13, relativeTo: .footnote).foregroundStyle(endTone)
        .padding(.horizontal, 10).frame(minHeight: TeamRail.node)
        .background(card.end == .returned ? PhoneTheme.accent.opacity(0.08) : Color.clear, in: Capsule())
        .background(PhoneTheme.raised, in: Capsule())
        .overlay(Capsule().strokeBorder(endBorder))
        // Room for a finger without moving the node off its wire.
        .padding(.vertical, 6)
        if card.end == .returned, let message = card.returnedMessageId, let reveal {
            Button { reveal.go(message) } label: { word.contentShape(Rectangle()) }
                .buttonStyle(.plain).accessibilityHint("回到交回的结果")
        } else {
            word
        }
    }

    private var endTone: Color {
        switch card.end {
        case .members: PhoneTheme.accent
        case .you: PhoneTheme.amber
        case .returned: PhoneTheme.ink2
        default: PhoneTheme.muted
        }
    }
    private var endBorder: Color {
        switch card.end {
        case .returned: PhoneTheme.accent.opacity(0.35)
        case .you: PhoneTheme.amberIcon.opacity(0.45)
        default: PhoneTheme.line
        }
    }
}

/** A member's two-line pill: its Harness, name, diff/held state and optional action menu, then why it did not start or the first line it said. */
private struct MemberPill: View {
    @EnvironmentObject private var model: PhoneModel
    let member: PhoneTeamGraph.Member
    var open: (() -> Void)? = nil
    var trailingMenu: AnyView? = nil
    private var unstarted: Bool { member.state == "unstarted" }
    /** Not started yet: an outline of the place it will take. */
    private var outlined: Bool { unstarted || member.queued }

    var body: some View {
        HStack(spacing: 0) {
            if let open {
                Button(action: open) { label }.buttonStyle(.plain).accessibilityHint("打开会话")
            } else {
                label
            }
            if let trailingMenu { trailingMenu }
        }
        .background(unstarted ? Color.clear : PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(border, style: StrokeStyle(lineWidth: 1, dash: outlined ? [4, 3] : []))
            .allowsHitTesting(false))
    }

    private var label: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                EngineTile(mark: model.engineMark(member.harnessId), size: 16)
                Text(PhoneConversation.visible(member.name)).scaledFont(15, weight: .medium, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Spacer(minLength: 6)
                if let diff = member.diff, diff.hasChanges {
                    TeamDiffView(diff: diff)
                }
                if !member.atWork && member.conflicts > 0 {
                    Text("冲突 \(member.conflicts)").monospacedDigit().scaledFont(12, weight: .medium, relativeTo: .caption).foregroundStyle(PhoneTheme.red)
                }
                if !member.atWork && member.overlaps > 0 {
                    Text("同改 \(member.overlaps)").monospacedDigit().scaledFont(12, weight: .medium, relativeTo: .caption).foregroundStyle(PhoneTheme.amber)
                }
                HStack(spacing: 4) {
                    if member.held {
                        Text("已停下")
                            .scaledFont(12, weight: .medium, relativeTo: .caption)
                            .foregroundStyle(PhoneTheme.amber)
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(PhoneTheme.amberIcon.opacity(0.12), in: Capsule())
                    } else {
                        MemberStateWord(state: member.state)
                    }
                    if member.state == "running", let started = PhoneTime.parse(member.startedAt.map(NativeJSON.string) ?? .null) {
                        TimelineView(.periodic(from: .now, by: 1)) { _ in
                            Text(PhoneTime.runClock(seconds: model.hostNow().timeIntervalSince(started)))
                                .monospacedDigit().scaledFont(13, relativeTo: .footnote).foregroundStyle(PhoneTheme.accent)
                        }
                    }
                }
            }
            if let blocker = member.blocker {
                Text("需要决定：" + PhoneConversation.visible(blocker)).scaledFont(13, relativeTo: .footnote)
                    .foregroundStyle(PhoneTheme.amber).lineLimit(1)
                    .padding(.leading, 24)
            } else if let stuck = member.stuck {
                Text(stuck == "failing" ? "可能卡住：同一个调用连续失败" : "可能卡住：很久没有新动静").scaledFont(13, relativeTo: .footnote)
                    .foregroundStyle(PhoneTheme.amber).lineLimit(1)
                    .padding(.leading, 24)
            } else if let line = member.line {
                Text(PhoneConversation.visible(line)).scaledFont(13, relativeTo: .footnote)
                    .foregroundStyle(member.refused ? PhoneTheme.red.opacity(0.85) : member.holding ? PhoneTheme.amber : PhoneTheme.muted).lineLimit(1)
                    .padding(.leading, 24)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: TeamRail.row, alignment: .leading)
        .contentShape(Rectangle())
        .contentShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .contain)
        .accessibilityLabel([member.name, member.title, model.engineName(member.harnessId), member.held ? "已停下" : PhoneTeamReturn.words(member.state), member.line]
            .compactMap { $0.map(PhoneConversation.visible) }.filter { !$0.isEmpty }.joined(separator: "，"))
    }
    private var border: Color {
        if member.held { return PhoneTheme.amberIcon.opacity(0.5) }
        return switch member.state {
        case "waiting": PhoneTheme.amberIcon.opacity(0.5)
        case "failed": PhoneTheme.red.opacity(0.4)
        case "unstarted": PhoneTheme.lineStrong
        default: PhoneTheme.line
        }
    }
}

private struct TeamAcceptanceSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let teamId: String
    let initial: String
    @State private var text = ""
    @State private var saving = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text("结果交回带队会话时附上这段要求；留空则恢复默认提示。")
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                TextEditor(text: $text)
                    .scaledFont(15, relativeTo: .subheadline)
                    .scrollContentBackground(.hidden)
                    .padding(8)
                    .frame(minHeight: 120, maxHeight: 220)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                if text.utf16.count > 4_000 {
                    Text("最多 4,000 个字符").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle("验收要求")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        saving = true
                        Task {
                            let ok = await model.performTeamControl { try PhoneTeamControl.setAcceptance(teamId, acceptance: text) }
                            saving = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(saving || text.utf16.count > 4_000)
                }
            }
            .onAppear { text = initial }
        }
        .presentationDetents([.medium])
    }
}

private struct TeamMemberPromptSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let subtitle: String
    var initial: String = ""
    let placeholder: String
    let allowEmpty: Bool
    let submitTitle: String
    let submit: (String) async -> Bool

    @State private var text = ""
    @State private var sending = false
    @State private var filled = false

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSend: Bool {
        !sending && trimmed.utf16.count <= 4_000 && (allowEmpty || !trimmed.isEmpty)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text(PhoneConversation.visible(subtitle))
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                ZStack(alignment: .topLeading) {
                    if text.isEmpty {
                        Text(placeholder).scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.faint)
                            .padding(.horizontal, 13).padding(.vertical, 16)
                    }
                    TextEditor(text: $text)
                        .scaledFont(15, relativeTo: .subheadline)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                }
                .frame(minHeight: 110, maxHeight: 200)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                if trimmed.utf16.count > 4_000 {
                    Text("最多 4,000 个字符").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(submitTitle) {
                        sending = true
                        Task {
                            let ok = await submit(trimmed)
                            sending = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(!canSend)
                }
            }
        }
        .presentationDetents([.medium])
        .onAppear {
            // Once: the member's current instruction, to edit rather than retype.
            guard !filled else { return }
            filled = true
            text = initial
        }
    }
}

private struct TeamMemberSpeakSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let teamId: String
    let member: PhoneTeamGraph.Member

    @State private var delivery: PhoneTeamControl.Delivery = .queue
    @State private var text = ""
    @State private var sending = false

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                Picker("送法", selection: $delivery) {
                    Text("排队").tag(PhoneTeamControl.Delivery.queue)
                    Text("并入这一轮").tag(PhoneTeamControl.Delivery.steer)
                    Text("打断").tag(PhoneTeamControl.Delivery.interrupt)
                }
                .pickerStyle(.segmented)
                ZStack(alignment: .topLeading) {
                    if text.isEmpty {
                        Text("写给「\(PhoneConversation.visible(member.name))」的话").scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.faint)
                            .padding(.horizontal, 13).padding(.vertical, 16)
                    }
                    TextEditor(text: $text)
                        .scaledFont(15, relativeTo: .subheadline)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                }
                .frame(minHeight: 110, maxHeight: 200)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle("发话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("发送") {
                        sending = true
                        let itemId = member.itemId, how = delivery, prompt = trimmed
                        Task {
                            let ok = await model.performTeamControl {
                                try PhoneTeamControl.steerMember(teamId, itemId: itemId, prompt: prompt, delivery: how)
                            }
                            sending = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(sending || trimmed.isEmpty || trimmed.utf16.count > 4_000)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

private struct TeamAddMemberSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let teamId: String
    let defaultHarness: String?

    @State private var harnessId = ""
    @State private var prompt = ""
    @State private var adding = false

    private var readyHarnesses: [(id: String, name: String)] {
        model.snapshot["catalog"]["harnesses"].array.compactMap { item in
            guard item["status"].string == "ready", let id = item["id"].string else { return nil }
            return (id, model.engineName(id))
        }
    }

    private var trimmed: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Harness").scaledFont(14, relativeTo: .subheadline).foregroundStyle(PhoneTheme.muted)
                    Spacer()
                    Picker("Harness", selection: $harnessId) {
                        ForEach(readyHarnesses, id: \.id) { item in
                            Text(item.name).tag(item.id)
                        }
                    }
                    .tint(PhoneTheme.ink)
                }
                ZStack(alignment: .topLeading) {
                    if prompt.isEmpty {
                        Text("这个成员要做的事").scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.faint)
                            .padding(.horizontal, 13).padding(.vertical, 16)
                    }
                    TextEditor(text: $prompt)
                        .scaledFont(15, relativeTo: .subheadline)
                        .scrollContentBackground(.hidden)
                        .padding(8)
                }
                .frame(minHeight: 110, maxHeight: 200)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle("加成员")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("开始") {
                        adding = true
                        let picked = harnessId, text = trimmed
                        Task {
                            let ok = await model.performTeamControl {
                                try PhoneTeamControl.addMember(teamId, prompt: text, harnessId: picked)
                            }
                            adding = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(adding || harnessId.isEmpty || trimmed.isEmpty || trimmed.utf16.count > 4_000)
                }
            }
            .onAppear {
                let list = readyHarnesses
                if let defaultHarness, list.contains(where: { $0.id == defaultHarness }) {
                    harnessId = defaultHarness
                } else {
                    harnessId = list.first?.id ?? ""
                }
            }
        }
        .presentationDetents([.medium])
    }
}

/**
 * The rail, drawn a row at a time so a row may grow with its text: the spine runs under the middle of this session's
 * mark, and each row's wire bends off it into the row at its middle, coloured by what went in to that member.
 */
private enum TeamRail {
    static let width: CGFloat = 32
    /** Under the middle of the lead's mark: the node's inset (10) and half its 16pt mark. */
    static let spine: CGFloat = 18
    static let gap: CGFloat = 8
    static let row: CGFloat = 52
    static let node: CGFloat = 32

    static func color(_ wire: PhoneTeamGraph.Wire) -> Color {
        switch wire {
        case .flow: PhoneTheme.accent.opacity(0.4)
        case .done: PhoneTheme.accent.opacity(0.7)
        case .waiting: PhoneTheme.amberIcon.opacity(0.75)
        case .quiet: PhoneTheme.muted.opacity(0.6)
        case .none, .idle: PhoneTheme.lineStrong
        }
    }
    static func stroke(_ wire: PhoneTeamGraph.Wire) -> StrokeStyle {
        StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: wire == .none ? [1, 4] : [])
    }

    /** From under the lead's node down to the first row. */
    struct Stem: Shape {
        let gap: CGFloat
        func path(in rect: CGRect) -> Path {
            Path { path in
                path.move(to: CGPoint(x: spine, y: rect.maxY - gap))
                path.addLine(to: CGPoint(x: spine, y: rect.maxY))
            }
        }
    }

    /** A row's wire off the spine, and the spine on past it to the next row unless it is the last. */
    struct Branch: View {
        let wire: PhoneTeamGraph.Wire
        let gap: CGFloat
        let last: Bool
        var body: some View {
            ZStack {
                if !last { Continue(gap: gap).stroke(color(.idle), style: stroke(.idle)) }
                Elbow(gap: gap).stroke(color(wire), style: stroke(wire))
            }
        }
    }
    private struct Elbow: Shape {
        let gap: CGFloat
        func path(in rect: CGRect) -> Path {
            let middle = (rect.height - gap) / 2
            return Path { path in
                path.move(to: CGPoint(x: spine, y: 0))
                path.addLine(to: CGPoint(x: spine, y: middle - 8))
                path.addQuadCurve(to: CGPoint(x: spine + 8, y: middle), control: CGPoint(x: spine, y: middle))
                path.addLine(to: CGPoint(x: width, y: middle))
            }
        }
    }
    private struct Continue: Shape {
        let gap: CGFloat
        func path(in rect: CGRect) -> Path {
            Path { path in
                path.move(to: CGPoint(x: spine, y: (rect.height - gap) / 2 - 8))
                path.addLine(to: CGPoint(x: spine, y: rect.maxY))
            }
        }
    }
}

/** Brings a turn of the conversation into view. One conversation's is always equal, so redrawing it moves nothing. */
struct RevealTurn: Equatable {
    let session: String
    let go: @MainActor (String) -> Void
    static func == (left: RevealTurn, right: RevealTurn) -> Bool { left.session == right.session }
}

extension EnvironmentValues {
    /** Set where the conversation can scroll to a turn. */
    @Entry var revealTurn: RevealTurn? = nil
}
