import LatchNativeCore
import SwiftUI
import UIKit

@MainActor @Observable fileprivate final class WorkDisclosureBox {
    var state = PhoneWorkDisclosure()
}

extension EnvironmentValues {
    @Entry fileprivate var workDisclosure: WorkDisclosureBox? = nil
}

/** One prompt and its answer. Prose never folds; a turn's work folds away only once it has answered. */
struct TurnView: View, Equatable {
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.phoneModel) private var phone
    @Environment(\.larkReplyTurns) private var larkReplyTurns
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let session: String
    let turn: PhoneTurn
    let latest: Bool
    let status: String?
    let running: Bool
    /** The Mac is out of reach, so nothing here may look as if it is still moving. */
    let frozen: Bool
    let delivery: String?
    /** The model or thinking changed from the turn before, as `from → to`. */
    let switched: String?
    /** Quiet IM time divider above a 1:1 Personal Agent turn when >= 15 min or a new day passed. */
    var timeDivider: String? = nil
    let mark: String?
    let engine: String
    var helper: PhoneAgentEntry? = nil
    var fileScope = PhoneFileScope()
    /** The prompt is a team's results the Host sent: drawn as their card, not as the person's words. */
    var teamCard: PhoneTeamReturn.Card? = nil
    /** This turn’s saved checklist, falling back to the session plan only on the latest turn. */
    var plan: [PhonePlanEntry] = []
    /** How the run ended; its line says it, so the footer does not say it twice. */
    var end: PhoneRunEnd? = nil
    var offersComputerCheck = false
    /** 复制, 重试 and 从这里分叉, and where the turn is in the session. */
    var actions = PhoneTurnActions.none
    /** Keeps TurnActionBar space reserved while revalidating cached detail without allowing premature taps. */
    var actionsDisabled = false
    var retryBlocked = false
    var canHandOffBase = false
    var canCopyTranscript = false
    var index = 0
    /** A settled reply's words may be quoted into the draft (`ReplyCitation`). */
    var canCite = false
    /** The note that offers to start again with the transcript, and whether that is held back for now. */
    var reseedNote: String? = nil
    var reseedBlocked = false
    let open: (String, String?) -> Void
    @State private var unfolded = false
    /** An earlier turn shows its actions once its author line is tapped, as the web's touch layout does. */
    @State private var tapped = false
    @State private var workDisclosure = WorkDisclosureBox()
    nonisolated static func == (a: TurnView, b: TurnView) -> Bool {
        a.session == b.session && a.turn == b.turn && a.latest == b.latest && a.status == b.status && a.running == b.running && a.frozen == b.frozen && a.delivery == b.delivery
            && a.switched == b.switched && a.timeDivider == b.timeDivider && a.mark == b.mark && a.engine == b.engine && a.fileScope == b.fileScope
            && a.end == b.end && a.offersComputerCheck == b.offersComputerCheck && a.actions == b.actions && a.actionsDisabled == b.actionsDisabled && a.retryBlocked == b.retryBlocked && a.canHandOffBase == b.canHandOffBase && a.canCopyTranscript == b.canCopyTranscript && a.helper == b.helper && a.teamCard == b.teamCard
            && PhoneConversation.samePlan(a.plan, b.plan) && a.canCite == b.canCite && a.reseedNote == b.reseedNote && a.reseedBlocked == b.reseedBlocked
    }
    private var outcome: String { PhoneConversation.outcome(turn, latestStatus: status) }
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note(running ? "turn.live" : "turn.settled")
        let _ = WindowProbe.turn(open: window.open)
        #endif
        let folds = !running && PhoneConversation.workFolds(turn, outcome: outcome)
        let blocks = PhoneConversation.blocks(turn, settled: !running, includeWork: !folds || unfolded)
        let external = turn.user?["requestId"].string.flatMap { larkReplyTurns[$0] }
        let delivered = external?.deliveredToLark == true ? external?.target : nil
        let deliveredAnchor = delivered == nil ? nil : blocks.compactMap { block -> String? in
            if case let .prose(message) = block { return message["id"].string }
            return nil
        }.last
        VStack(alignment: .leading, spacing: helper != nil ? 10 : 12) {
            if let timeDivider {
                HStack {
                    Spacer()
                    Text(timeDivider)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PhoneTheme.muted)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 3)
                        .background(PhoneTheme.sunken.opacity(0.75), in: Capsule())
                    Spacer()
                }
                .padding(.top, 2)
                .accessibilityLabel("时间分隔 \(timeDivider)")
            }
            if let words = PhoneConversation.divider(turn) { TimelineDivider(words: words, symbol: "eraser") }
            if let switched { TimelineDivider(words: switched, symbol: nil) }
            if let words = PhoneConversation.origin(turn) {
                Text(words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .trailing)
            }
            if let own = PhoneConversation.ownTurn(turn) {
                TimelineDivider(words: own.words, symbol: own.timer ? "alarm" : nil)
            } else if let user = turn.user {
                if let teamCard { TeamResultsView(message: user, card: teamCard) }
                else if external != nil { LarkIncomingBubble(message: user) }
                else {
                    VStack(alignment: .trailing, spacing: 4) {
                        SteerNote(message: user)
                        UserBubble(message: user, delivery: delivery, personal: helper != nil, open: open)
                            .environment(\.codeSideTextSelection, messageSelection(user))
                    }
                }
                messageCards(user)
            }
            if !turn.replies.isEmpty || running || delivered != nil || !plan.isEmpty {
                let author = AuthorLine(mark: mark, engine: engine, model: PhoneConversation.turnModel(turn), helper: helper, running: running && !frozen)
                if !latest && !actions.isEmpty {
                    Button { withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) { tapped.toggle() } } label: {
                        author.frame(minHeight: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityHint(tapped ? "收起回复操作" : "显示回复操作")
                } else { author }
            }
            if !plan.isEmpty {
                let liveStep = running ? turn.replies.last(where: { $0["role"].string == "tool" && $0["state"].string == "running" })
                    .map { let label = PhoneConversation.toolLabel($0); return [label.verb, label.object].compactMap { $0 }.joined(separator: " ") } : nil
                PlanCardView(plan: plan, active: running && !frozen, activity: liveStep, defaultOpen: latest || running).equatable()
            }
            if folds {
                Button {
                    scrollStabilizer?.noteDisclosure(expanding: !unfolded)
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { unfolded.toggle() }
                } label: {
                    HStack(spacing: 4) {
                        Text(PhoneConversation.foldWords(turn))
                        Image(systemName: unfolded ? "chevron.down" : "chevron.forward").scaledFont(10, weight: .semibold).frame(width: 12)
                    }.font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                        .frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(PhonePressStyle())
            }
            // By what each block shows, so a settling turn's rows keep their own state (`WorkRow.expanded`).
            ForEach(PhoneConversation.keyed(blocks, key: \.key)) { entry in
                Group {
                    switch entry.element {
                    case let .work(_, items):
                        let gathered = PhoneSubagents.gather(items)
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(PhoneConversation.keyed(gathered, key: \.key)) { row in
                                switch row.element {
                                case let .group(messages):
                                    SubagentGroupView(messages: messages, frozen: frozen)
                                case let .work(item):
                                    WorkRow(session: session, item: item, frozen: frozen, person: helper != nil, open: open, scope: fileScope)
                                }
                            }
                        }
                    case let .prose(message):
                        VStack(alignment: .leading, spacing: 10) {
                            if message["proposedPlan"].bool {
                                Text("建议计划").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            }
                            if let delivered, message["id"].string == deliveredAnchor {
                                DeliveredLarkReply(target: delivered, original: message["text"].string).id(delivered)
                            } else if let text = message["text"].string, !text.isEmpty, !PhoneQuestionField.repeatsQuestions(message) {
                                // Keep one SwiftUI identity across the final publication, including the code cards' folds.
                                let liveReplyId = running && message["state"].string == "streaming" ? message["id"].string : nil
                                if let helper {
                                    let isRich = PhoneAgentRooms.isRichSurface(text)
                                    let isStreamingProse = liveReplyId != nil && !frozen
                                    let agentHue = PhoneTheme.agentHue(helper.avatar.hue)
                                    let bubbleShape = UnevenRoundedRectangle(
                                        topLeadingRadius: 5,
                                        bottomLeadingRadius: 16,
                                        bottomTrailingRadius: 16,
                                        topTrailingRadius: 16,
                                        style: .continuous
                                    )
                                    let bubble = ReplyMarkdown(session: session, initialText: text, streaming: running,
                                        liveMessageId: liveReplyId, open: open)
                                        .environment(\.replyCitation, citation(for: message))
                                        .environment(\.codeSideTextSelection, messageSelection(message))
                                        .environment(\.markdownHugsContent, !isRich)
                                        .padding(.horizontal, isRich ? 14 : 12)
                                        .padding(.vertical, isRich ? 12 : 10)
                                        .frame(maxWidth: isRich ? .infinity : nil, alignment: .leading)
                                        .background {
                                            ZStack {
                                                bubbleShape.fill(PhoneTheme.raised)
                                                if isStreamingProse {
                                                    bubbleShape.fill(agentHue.opacity(0.045))
                                                }
                                            }
                                        }
                                        .overlay(
                                            bubbleShape.stroke(
                                                isStreamingProse ? agentHue.opacity(0.38) : PhoneTheme.line,
                                                lineWidth: isStreamingProse ? 1 : 0.75
                                            )
                                        )
                                        .shadow(color: .black.opacity(colorScheme == .dark ? 0.18 : 0.04), radius: 2, y: 1)
                                        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: isStreamingProse)
                                    if isRich {
                                        bubble
                                    } else {
                                        bubble.containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width * 0.88 }
                                    }
                                } else {
                                    ReplyMarkdown(session: session, initialText: text, streaming: running,
                                        liveMessageId: liveReplyId, open: open)
                                        .environment(\.replyCitation, citation(for: message))
                                        .environment(\.codeSideTextSelection, messageSelection(message))
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                            if let questions = PhoneQuestionRecord(reply: message) { QuestionRecordView(record: questions) }
                            messageCards(message)
                            ReplyAttachments(message: message, open: open)
                        }
                    case let .ui(message):
                        GenerativeUIToolRowView(message: message, inert: !window.open)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    case let .note(message) where message["steered"].bool:
                        VStack(alignment: .trailing, spacing: 4) {
                            SteerNote(message: message)
                            UserBubble(message: message, delivery: nil, open: open)
                                .environment(\.codeSideTextSelection, messageSelection(message))
                            messageCards(message)
                        }.frame(maxWidth: .infinity, alignment: .trailing)
                    case let .note(message) where end?.way != nil && (message["state"].string == "failed" || message["interrupted"].bool):
                        // The run's end line says the same with the same steps; the note is the record once a later turn follows.
                        EmptyView()
                    case let .note(message):
                        if let answered = PhoneQuestionRecord(asked: message) {
                            QuestionRecordView(record: answered)
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                if message["state"].string == "failed" {
                                    FailedNote(message: message, next: !running && actions.next?.note == message["id"].string ? actions.next : nil,
                                        turn: index, blocked: retryBlocked || actionsDisabled)
                                } else {
                                    Text(PhoneConversation.withoutCode(message["text"].string ?? "")).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                                if !running, let id = message["id"].string, reseedNote == id {
                                    Button("带文字记录重新开始") { Task { await phone.model?.reseedSession() } }
                                        .buttonStyle(PhoneActionStyle(.secondary))
                                        .disabled(reseedBlocked)
                                }
                            }
                        }
                    }
                }
                .background(TurnAnchorMarker(turnId: "\(turn.id)#\(entry.id)", ownerTurnId: turn.id))
            }
            if let delivered, deliveredAnchor == nil {
                DeliveredLarkReply(target: delivered, original: nil).id(delivered)
            }
            if !running { footer(copyInActionBar: delivered == nil) }
        }
        .environment(\.workDisclosure, workDisclosure)
        .environment(\.generativeUIActions, GenerativeUIActions(
            canWrite: window.open && phone.model?.canRun == true,
            fillPrompt: { prompt in
                guard let model = phone.model, model.sessionId == session, model.canRun else { return }
                model.addToDraft(prompt, session: session)
            },
            openFile: { path in open(path, nil) }
        ))
        .modifier(LarkTurnReceipt(row: external))
    }
    private func messageSelection(_ message: NativeJSON) -> CodeSideTextSelection? {
        guard let side, side.session == session, side.canAsk, !side.targets.isEmpty,
              let raw = message["text"].string, let id = message["id"].string else { return nil }
        return CodeSideTextSelection(raw: raw, fields: ["kind": .string("message"), "messageId": .string(id)], askLabel: side.askLabel, ask: side.ask)
    }

    @ViewBuilder private func messageCards(_ message: NativeJSON) -> some View {
        if message["clipped"] != .null { ClippedMessageButton(session: session, message: message) }
        if let side, side.session == session, let id = message["id"].string {
            CodeSideQuestionInline { $0["kind"].string == "message" && $0["messageId"].string == id }
            let rows = side.rows.filter {
                let anchor = $0["anchor"]
                return (anchor["kind"].string == "message" || anchor["kind"].string == "session")
                    && anchor["messageId"].string == id
            }
            if !rows.isEmpty { CodeSideQuestionTurns(rows: rows, session: session) }
        }
    }

    private func citation(for message: NativeJSON) -> ReplyCitation? {
        guard !running, canCite, window.open, let generation = window.host, let reading = window.selection, let row = message["id"].string else { return nil }
        let phone = phone
        return ReplyCitation { selected, block, offset in
            guard let model = phone.model, model.generation == generation, model.contentGeneration == reading, model.sessionId == session, model.canRun, model.hasContentWindow,
                  let current = model.detail["messages"].array.first(where: { $0["id"].string == row && $0["role"].string == "assistant" }),
                  let body = current["text"].string, body == message["text"].string,
                  let text = PhoneReplyQuote.create(session: session, message: row, selected: selected, body: body, block: block, blockOffset: offset) else { return }
            model.addToDraft(text + "\n\n", session: session)
        }
    }
    @ViewBuilder private func footer(copyInActionBar: Bool) -> some View {
        TurnFileCards(session: session, turn: turn, scope: fileScope, open: open).equatable()
        if let end { RunEndView(end: end, offersComputerCheck: offersComputerCheck) }
        switch end != nil || actions.next?.note != nil ? "completed" : outcome {
        case "failed": Text("失败").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
        case "stopped": Text(PhoneConversation.turnText(turn).isEmpty ? "已停止" : "已停止 · 保留了部分回复").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
        case "interrupted": Text("回复中断").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
        default: EmptyView()
        }
        if let next = actions.next, next.note == nil { NextStepsView(steps: next.steps, turn: index, blocked: retryBlocked || actionsDisabled) }
        if !actions.isEmpty && (latest || tapped) {
            TurnActionBar(actions: actions, index: index, turn: turn, showsCopy: copyInActionBar,
                          retryBlocked: retryBlocked, canHandOffBase: canHandOffBase, canCopyTranscript: canCopyTranscript)
                .disabled(actionsDisabled)
                .opacity(actionsDisabled ? 0.5 : 1)
                .padding(.leading, -8)
        }
    }
}

/** Why a turn failed and what to do about it. Only a limit that ends by itself follows the clock. */
private struct FailedNote: View {
    @Environment(\.phoneModel) private var phone
    let message: NativeJSON
    let next: PhoneNextSteps?
    let turn: Int
    let blocked: Bool
    var body: some View {
        if let resetsAt = PhoneTime.parse(message["resetsAt"]), let model = phone.model {
            TimelineView(.periodic(from: .now, by: 30)) { context in
                let now = model.hostNow(at: context.date)
                note(now < resetsAt ? " " + PhoneUsage.resetWords(resetsAt, now: now) : "", steps: next?.open(now: now) ?? [])
            }
        } else { note("", steps: next?.steps ?? []) }
    }
    private func note(_ reset: String, steps: [PhoneNextSteps.Step]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(PhoneConversation.withoutCode(message["text"].string ?? "") + reset).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
            NextStepsView(steps: steps, turn: turn, blocked: blocked)
        }
    }
}

/** One line for an agent's questions, which opens to what was asked and answered. */
private struct QuestionRecordView: View {
    let record: PhoneQuestionRecord

    var body: some View {
        Group {
            if record.rows.isEmpty { Text(record.words) } else {
                DisclosureGroup(record.words) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(record.rows.enumerated()), id: \.offset) { _, row in
                            Text(row.title).font(.subheadline).foregroundStyle(PhoneTheme.ink)
                            switch row.answer {
                            case let .given(answer): Text(answer).foregroundStyle(PhoneTheme.ink2)
                            case .skipped: Text("已跳过").foregroundStyle(PhoneTheme.muted)
                            case let .open(options):
                                ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                                    Text("• " + option).foregroundStyle(PhoneTheme.ink2)
                                }
                            }
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
                }
            }
        }
        .font(PhoneTheme.caption)
        .foregroundStyle(PhoneTheme.muted)
    }
}

/** What became of a message the person added to a turn, and the way on where the turn waits for a command. */
private struct SteerNote: View {
    @Environment(\.phoneModel) private var phone
    let message: NativeJSON
    @State private var asked = false
    var body: some View {
        if let note = PhoneConversation.steerNote(message) {
            HStack(spacing: 8) {
                if note.waitsForCommand, let id = message["id"].string, let model = phone.model, model.canRun,
                   model.snapshot["catalog"]["features"]["moveToBackground"].bool {
                    Button("命令转到后台") {
                        asked = true
                        Task { await model.moveToBackground(id); asked = false }
                    }
                    .buttonStyle(PhoneChipStyle()).disabled(asked)
                    .accessibilityIdentifier("turn.command.background")
                }
                Text(note.words).font(PhoneTheme.caption)
                    .foregroundStyle(note.tone == .red ? PhoneTheme.red : note.tone == .amber ? PhoneTheme.amber : PhoneTheme.muted)
            }.frame(maxWidth: .infinity, alignment: .trailing)
        }
    }
}

struct UserBubble: View {
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var original: PhoneReplyQuote?
    let message: NativeJSON
    let delivery: String?
    var personal: Bool = false
    var open: ((String, String?) -> Void)? = nil
    /** A text rebuild's first message: the rebuilt conversation shown only when asked for. */
    @State private var unfolded = false
    /** Long pasted prompts collapse to a readable preview by default and render in chunks when expanded. */
    @State private var expandedLongText = false
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("bubble")
        #endif
        let fold = PhoneHistory.fold(message)
        let all = PhoneAttachments.chips(message), pictures = all.filter(\.drawn), chips = all.filter { !$0.drawn }
        VStack(alignment: .trailing, spacing: 4) {
            if !pictures.isEmpty {
                MessagePictures(chips: pictures, alignment: .trailing) { chip in open?(chip.id, PreviewFiles.attachmentRoot) }
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            let text = fold?.rest ?? message["text"].string ?? ""
            let longPreview = fold == nil ? PhoneConversation.longUserPreview(text) : nil
            if !text.isEmpty || fold != nil || !chips.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    if let fold {
                        Button {
                            scrollStabilizer?.noteDisclosure(expanding: !unfolded)
                            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { unfolded.toggle() }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "clock.arrow.circlepath").font(.caption)
                                Text(PhoneConversation.visible(fold.summary))
                                Image(systemName: unfolded ? "chevron.down" : "chevron.forward").scaledFont(10, weight: .semibold).frame(width: 12)
                            }.font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                                .frame(minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(PhonePressStyle()).accessibilityValue(unfolded ? "已展开" : "已折叠")
                        if unfolded {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(PhoneConversation.plainTextChunks(PhoneConversation.visible(fold.context)).enumerated()), id: \.offset) { part in
                                    ConversationText(text: part.element, monospaced: true, size: 14)
                                }
                            }
                        }
                    }
                    if !text.isEmpty || fold != nil {
                        if let longPreview, !expandedLongText {
                            ConversationText(text: longPreview.preview)
                        } else {
                            ForEach(Array(PhoneInputReferences.messageParts(text).enumerated()), id: \.offset) { entry in
                                switch entry.element {
                                case .text(let words):
                                    let chunks = PhoneConversation.plainTextChunks(words)
                                    if chunks.count == 1 {
                                        ConversationText(text: chunks[0])
                                    } else {
                                        VStack(alignment: .leading, spacing: 0) {
                                            ForEach(Array(chunks.enumerated()), id: \.offset) { part in
                                                ConversationText(text: part.element)
                                            }
                                        }
                                    }
                                case .reply(let quote):
                                    let visibleQuote = PhoneConversation.visible(quote.text)
                                    let interactive = quote.session == window.session
                                    let strip = HStack(alignment: .top, spacing: 8) {
                                        RoundedRectangle(cornerRadius: 1)
                                            .fill(PhoneTheme.lineStrong)
                                            .frame(width: 2)
                                        Text(verbatim: visibleQuote)
                                            .font(.caption)
                                            .foregroundStyle(PhoneTheme.ink2)
                                            .lineLimit(interactive ? 3 : nil)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                        if interactive {
                                            Image(systemName: "arrow.uturn.up")
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(PhoneTheme.faint)
                                                .padding(.top, 2)
                                                .accessibilityHidden(true)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                                    .frame(maxWidth: .infinity, minHeight: interactive ? 44 : nil, alignment: .leading)
                                    .background(PhoneTheme.canvas.opacity(0.55), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                                    .fixedSize(horizontal: false, vertical: true)
                                    .contentShape(Rectangle())
                                    if interactive {
                                        Button { original = quote } label: { strip }
                                            .buttonStyle(.plain)
                                            .accessibilityLabel("查看引用原文：\(visibleQuote)")
                                            .accessibilityHint("轻点查看引用的原段")
                                    } else {
                                        strip
                                    }
                                }
                            }
                        }
                        if let longPreview {
                            Button {
                                scrollStabilizer?.noteDisclosure(expanding: !expandedLongText)
                                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { expandedLongText.toggle() }
                            } label: {
                                HStack(spacing: 5) {
                                    Text(expandedLongText ? "收起长消息" : "展开全文（共 \(longPreview.totalChars) 字）")
                                        .font(PhoneTheme.caption.weight(.medium))
                                    Image(systemName: expandedLongText ? "chevron.up" : "chevron.down")
                                        .scaledFont(10, weight: .semibold)
                                }
                                .foregroundStyle(PhoneTheme.ink2)
                                .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityValue(expandedLongText ? "已展开" : "已折叠")
                            .accessibilityIdentifier("user-bubble-expand")
                        }
                    }
                    if !chips.isEmpty {
                        VStack(alignment: .leading, spacing: 6) { ForEach(chips) { chip in SentAttachmentChip(chip: chip) { open?(chip.id, PreviewFiles.attachmentRoot) } } }
                    }
                }.padding(.horizontal, 14).padding(.vertical, 9)
                    .background(
                        PhoneTheme.bubble,
                        in: UnevenRoundedRectangle(
                            topLeadingRadius: personal ? 16 : 18,
                            bottomLeadingRadius: personal ? 16 : 18,
                            bottomTrailingRadius: personal ? 5 : 18,
                            topTrailingRadius: personal ? 16 : 18,
                            style: .continuous
                        )
                    )
                    .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
            }
            let time = PhoneTime.parse(message["createdAt"]).map { PhoneTime.message($0) }
            let line = [time, delivery].compactMap { $0 }.joined(separator: " · ")
            if !line.isEmpty { Text(line).font(.caption).foregroundStyle(PhoneTheme.faint) }
        }.frame(maxWidth: .infinity, alignment: .trailing)
        .sheet(item: $original) { OriginalReplyPassage(quote: $0).presentationBackground(PhoneTheme.canvas) }
        .onChange(of: window.selection) { _, _ in original = nil }
    }
}

struct ConsultationQuestion: View {
    let title: String
    let text: String
    let isPerson: Bool
    var excerpt: String? = nil

    var body: some View {
        VStack(alignment: isPerson ? .trailing : .leading, spacing: 4) {
            Text(PhoneConversation.visible(title))
                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                .multilineTextAlignment(isPerson ? .trailing : .leading)
            if isPerson {
                question.padding(.horizontal, 14).padding(.vertical, 9)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.bubble))
            } else { question }
        }
        .containerRelativeFrame(.horizontal, alignment: isPerson ? .trailing : .leading) { width, _ in width * 0.86 }
        .frame(maxWidth: .infinity, alignment: isPerson ? .trailing : .leading)
    }

    private var question: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let excerpt {
                Text(PhoneConversation.visible(excerpt)).font(.system(.footnote, design: .monospaced))
                    .lineLimit(4).foregroundStyle(PhoneTheme.muted)
                    .padding(.leading, 8)
                    .overlay(alignment: .leading) { Rectangle().fill(PhoneTheme.lineStrong).frame(width: 2) }
            }
            Text(PhoneConversation.visible(text)).font(PhoneTheme.body).foregroundStyle(PhoneTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct ConsultationReply: View {
    let name: String
    let avatar: PhoneAgentAvatar
    let text: String
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @State private var expanded = false

    var body: some View {
        let prefix = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).prefix(24).joined(separator: "\n").prefix(1800)
        let shortened = prefix.utf8.count < text.utf8.count
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                AgentFace(avatar: avatar, size: 16)
                Text(PhoneConversation.visible(name)).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
            }
            MarkdownView(text: PhoneConversation.visible(expanded || !shortened ? text : String(prefix)))
                .environment(\.codeSideTextSelection, nil)
                .environment(\.replyCitation, nil)
                .frame(maxWidth: .infinity, alignment: .leading)
            if shortened {
                Button(expanded ? "收起回复" : "展开回复",
                       systemImage: expanded ? "chevron.up" : "chevron.down") {
                    scrollStabilizer?.noteDisclosure(expanding: !expanded)
                    expanded.toggle()
                }
                    .buttonStyle(PhoneActionStyle(.quiet))
                    .accessibilityValue(expanded ? "已展开" : "已折叠")
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ConsultationStatus: View {
    let label: String
    var detail: String? = nil
    var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
            if let detail, !detail.isEmpty, detail != label { Text(PhoneConversation.visible(detail)) }
        }.font(PhoneTheme.caption).foregroundStyle(failed ? PhoneTheme.red : PhoneTheme.muted)
    }
}

/** What an agent attached to its reply: its pictures drawn large, any other file a chip that previews what it can. */
private struct ReplyAttachments: View {
    let message: NativeJSON
    let open: (String, String?) -> Void
    var body: some View {
        let all = PhoneAttachments.chips(message), pictures = all.filter(\.drawn), chips = all.filter { !$0.drawn }
        if !pictures.isEmpty { MessagePictures(chips: pictures, output: true) { chip in open(chip.id, PreviewFiles.attachmentRoot) } }
        if !chips.isEmpty {
            VStack(alignment: .leading, spacing: 6) { ForEach(chips) { chip in SentAttachmentChip(chip: chip) { open(chip.id, PreviewFiles.attachmentRoot) } } }
        }
    }
}

/** The Harness, with the model secondary. */
private struct AuthorLine: View {
    let mark: String?
    let engine: String
    let model: String?
    let helper: PhoneAgentEntry?
    var running: Bool = false
    @ScaledMetric(relativeTo: .subheadline) private var markSize: CGFloat = 16
    var body: some View {
        HStack(spacing: 8) {
            if let helper {
                AgentFace(avatar: helper.avatar, size: max(markSize, 20), face: running ? .running : .idle, still: !running)
            } else {
                EngineTile(mark: mark, size: markSize)
            }
            Text(helper?.name ?? engine).scaledFont(14, weight: .medium).foregroundStyle(PhoneTheme.ink)
            if let helper, running {
                Circle()
                    .fill(PhoneTheme.agentHue(helper.avatar.hue))
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
            }
            if helper == nil, let model { Text(model).font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
        }
    }
}

private struct WorkRow: View {
    /** One line per step with the whole row width to tap; 44 pt hit target for touch ergonomics. */
    static let pitch: CGFloat = 44
    static let icon: CGFloat = 16
    static let indent: CGFloat = icon + 8
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.workDisclosure) private var disclosure
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let session: String
    let item: PhoneWorkItem
    let frozen: Bool
    let person: Bool
    let open: (String, String?) -> Void
    var scope = PhoneFileScope()
    var inRun = false
    @State private var fallbackExpanded = false

    private var expanded: Bool {
        switch item {
        case let .run(items):
            return disclosure?.state.isRunOpen(items) ?? fallbackExpanded
        case let .tool(message):
            return disclosure?.state.isStepOpen(message["id"].string) ?? fallbackExpanded
        case .thinking:
            return fallbackExpanded
        }
    }

    private func setExpanded(_ open: Bool) {
        if let disclosure {
            switch item {
            case let .run(items):
                disclosure.state.setRunOpen(items, open: open)
            case let .tool(message):
                disclosure.state.setStepOpen(message["id"].string, open: open, inRun: inRun)
            case .thinking:
                fallbackExpanded = open
            }
        } else {
            fallbackExpanded = open
        }
    }

    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("workrow")
        #endif
        Group {
            switch item {
            case let .thinking(message):
                ThinkingRowView(session: session, message: message, frozen: frozen, person: person, inRun: inRun)
            case let .run(items):
                let tools = PhoneWorkRuns.tools(items)
                row(icon: runIcon(tools), words: Text(PhoneWorkRuns.words(tools)), detail: nil, stat: nil, tail: nil, steps: items)
                    // A side question asked about one of its steps opens the run, so the thread is not hidden behind it.
                    .onChange(of: anchored(tools), initial: true) { _, anchored in if anchored { setExpanded(true) } }
                    .onChange(of: PhoneWorkDisclosure.memberIds(items), initial: true) { _, _ in
                        disclosure?.state.syncOpenRun(items)
                    }
            case let .tool(message):
                if case .object = message["subagent"] { SubagentRowView(message: message) }
                else if PhoneConversation.toolKind(message) == "execute", PhoneConversation.blocked(message) == nil {
                    CommandRowView(session: session, message: message, frozen: frozen, open: open, scope: scope, selection: toolSelection(message), inRun: inRun)
                } else { tool(message) }
            }
        }
        #if LATCH_SCREENS
        .onAppear { if ScreensStage.opensWork(item) { setExpanded(true) } }
        #endif
    }
    private func runIcon(_ tools: [NativeJSON]) -> String {
        switch PhoneWorkRuns.glyph(tools) { case .read: "doc.text"; case .search: "magnifyingglass"; case .steps: "list.bullet" }
    }
    private func anchored(_ tools: [NativeJSON]) -> Bool {
        guard let side else { return false }
        let ids = Set(tools.compactMap { $0["id"].string })
        return side.rows.contains { $0["anchor"]["kind"].string == "tool" && ids.contains($0["anchor"]["messageId"].string ?? "") }
    }
    private func thinkingWords(_ message: NativeJSON) -> String {
        if person {
            if message["state"].string == "streaming" { return "在想" }
            if let ms = message["reasoningMs"].integer, ms > 0 { return "想了 \(max(1, Int((Double(ms) / 1000).rounded()))) 秒" }
            return "想法"
        }
        let spent = PhoneTime.duration(seconds: Double(message["reasoningMs"].integer ?? 0) / 1000)
        return spent.map { "思考了 " + $0 } ?? "思考"
    }
    @ViewBuilder private func tool(_ message: NativeJSON) -> some View {
        let label = PhoneConversation.toolLabel(message), state = message["state"].string, unrun = PhoneConversation.unrun(message)
        let verb = label.verb.map { Text($0 + " ") } ?? Text("")
        let object = label.mono ? Text(label.object).font(PhoneTheme.caption.monospaced()) : Text(label.object)
        let output = message["tool"]["output"].string ?? message["text"].string ?? ""
        let diffs = message["tool"]["diffs"].array
        let judged = PhoneConversation.judgement(message), blocked = PhoneConversation.blocked(message)
        let tail: (String, Color)? = {
            if blocked != nil { return ("拦下", PhoneTheme.muted) }
            if let judged, judged.review, state == "completed" || state == "failed" { return (judged.words, PhoneTheme.muted) }
            if let unrun { return (unrun == "rejected" ? "已拒绝" : unrun == "expired" ? "已过期" : "已取消", PhoneTheme.muted) }
            if state == "failed" { return (PhoneConversation.failureReason(message), PhoneTheme.red) }
            if state == "cancelled" { return ("已停止", PhoneTheme.muted) }
            if let judged, state == "completed" { return (judged.words, PhoneTheme.muted) }
            return nil
        }()
        // A refused call says who stopped it and why above what it reported.
        let detail = blocked.map { reason in expanded && !output.isEmpty ? reason.line + "\n\n" + output : reason.line }
            ?? (output.isEmpty ? nil : output)
        let places = diffs.isEmpty ? message["tool"]["locations"].array.compactMap(\.string) : []
        // An edit reported only as patch text is drawn as a diff; it never stands in for the structured diffs approvals use.
        let patch = expanded && diffs.isEmpty && blocked == nil && ["edit", "delete", "move"].contains(message["tool"]["kind"].string ?? "")
            ? PhonePatchText.parse(output, paths: places) : nil
        row(icon: icon(message), words: verb + object, detail: patch == nil ? detail : nil, stat: blocked == nil ? PhoneConversation.diffStat(message["tool"]) : nil, tail: tail,
            running: state == "running" && !frozen, diff: blocked == nil ? diffs : [], open: blocked == nil && diffs.count == 1 ? diffs.first?["path"].string : nil,
            places: patch == nil ? places : [], patch: patch, expandable: patch != nil || !(detail ?? "").isEmpty || !places.isEmpty || message["tool"]["plan"].string != nil || PhoneFullText(session: session, message: message) != nil, message: message)
        if !message["attachments"].array.isEmpty {
            ReplyAttachments(message: message, open: open).padding(.leading, Self.indent).padding(.bottom, 6)
        }
        if let side, let id = message["id"].string {
            CodeSideQuestionInline { $0["kind"].string == "tool" && $0["messageId"].string == id }
            CodeSideQuestionTurns(rows: side.rows.filter { $0["anchor"]["kind"].string == "tool"
                && $0["anchor"]["messageId"].string == id }, session: side.session)
        }
    }
    private func icon(_ message: NativeJSON) -> String {
        if PhoneConversation.judgement(message)?.review == true { return "scale.3d" }
        if PhoneConversation.blocked(message) != nil { return "nosign" }
        return switch PhoneConversation.toolKind(message) {
        case "read": "doc.text"; case "edit": "square.and.pencil"; case "delete": "trash"; case "move": "arrow.right.doc.on.clipboard"
        case "search": "magnifyingglass"; case "execute": "terminal"; case "fetch": "globe"; default: "wrench"
        }
    }
    private func row(icon: String, words: Text, detail: String?, stat: PhoneDiffStat?, tail: (String, Color)?, running: Bool = false, diff: [NativeJSON] = [], open path: String? = nil, places: [String] = [], thought: Bool = false, steps: [PhoneWorkItem] = [], patch: PhonePatch? = nil, expandable opens: Bool = false, message: NativeJSON? = nil) -> some View {
        let expandable = opens || !(detail ?? "").isEmpty || !diff.isEmpty || !places.isEmpty || !steps.isEmpty
        let heading = HStack(spacing: 8) {
            Group {
                if running { ProgressView().controlSize(.mini).tint(PhoneTheme.accent) }
                else { Image(systemName: icon).font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted) }
            }.frame(width: Self.icon).accessibilityHidden(true)
            words.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(expanded ? nil : 1)
            if let stat { DiffStatText(add: stat.add, del: stat.del) }
            if expandable {
                Image(systemName: expanded ? "chevron.down" : "chevron.forward").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                    .accessibilityHidden(true)
            }
            Spacer(minLength: 0)
        }
        return VStack(alignment: .leading, spacing: 0) {
            if expandable {
                Button {
                    let next = !expanded
                    scrollStabilizer?.noteDisclosure(expanding: next)
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { setExpanded(next) }
                } label: {
                    heading.frame(minHeight: Self.pitch).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityValue(expanded ? "已展开" : "已收起")
            } else { heading.frame(minHeight: Self.pitch) }
            if let tail { Text(tail.0).font(PhoneTheme.caption).foregroundStyle(tail.1).lineLimit(2).padding(.leading, Self.indent).padding(.top, -6).padding(.bottom, 6) }
            if expanded && !steps.isEmpty {
                StepList(session: session, items: steps, frozen: frozen, person: person, open: open, scope: scope).padding(.leading, Self.indent)
            } else if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let patch { PatchPreview(patch: patch, scope: scope, open: open).padding(.leading, Self.indent) }
                    opened(detail: detail, diff: diff, path: path, places: places, thought: thought, message: message)
                }
                    .padding(.bottom, 8)
            }
        }
    }
    @ViewBuilder private func opened(detail: String?, diff: [NativeJSON], path: String?, places: [String], thought: Bool, message: NativeJSON?) -> some View {
        ForEach(Array(places.enumerated()), id: \.offset) { _, place in
            Button { self.open(place, nil) } label: {
                Text(place).font(.subheadline).foregroundStyle(PhoneTheme.ink).underline().lineLimit(1).truncationMode(.head)
                    .frame(minHeight: Self.pitch).contentShape(Rectangle())
            }.buttonStyle(.plain).padding(.leading, Self.indent)
        }
        if let toolPlan = message?["tool"]["plan"].string, !toolPlan.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            BoundedScroll(limit: 260) {
                MarkdownView(text: toolPlan, size: 14, inert: true, purpose: .document)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
            .padding(.leading, Self.indent)
        }
        if !diff.isEmpty { ForEach(Array(diff.enumerated()), id: \.offset) { index, entry in
            DiffPreview(diff: entry, messageId: message?["id"].string, diffIndex: index)
        }.padding(.leading, Self.indent)
            if let path {
                Button("打开文件", systemImage: "doc.text") { self.open(path, nil) }
                    .buttonStyle(PhoneActionStyle(.quiet)).padding(.leading, Self.indent)
            }
            if let detail {
                DisclosureGroup("工具输出") {
                    PagedConversationText(text: detail, initial: .last, selection: toolSelection(message))
                }.font(PhoneTheme.caption).padding(.leading, Self.indent)
            }
        } else if let detail {
            let codeLang: String? = (!thought && message.map { PhoneConversation.toolKind($0) == "read" } == true)
                ? places.first.flatMap { PreviewTextFormat.language(for: $0) }
                : nil
            if let codeLang, detail.utf16.count <= 48_000 {
                ScrollView(.horizontal, showsIndicators: false) {
                    ConversationText(rich: CodeHighlight.attributed(PhoneConversation.visible(detail), language: codeLang, size: 13), wraps: false)
                        .padding(10)
                }
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .padding(.leading, Self.indent)
            } else {
                PagedConversationText(text: detail, initial: .last, thought: thought, selection: toolSelection(message))
                    .padding(thought ? 0 : 10)
                    .background { if !thought { RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).fill(PhoneTheme.sunken) } }
                    .padding(.leading, Self.indent)
            }
        }
        if let message, message["clipped"] != .null {
            ClippedMessageButton(session: session, message: message)
                .padding(.leading, Self.indent)
        }
    }
    private func toolSelection(_ message: NativeJSON?) -> CodeSideTextSelection? {
        guard let side, side.canAsk, !side.targets.isEmpty, let message, let id = message["id"].string,
              let raw = message["tool"]["output"].string ?? message["text"].string else { return nil }
        return CodeSideTextSelection(raw: raw, fields: ["kind": .string("tool"), "messageId": .string(id)], askLabel: side.askLabel, ask: side.ask)
    }

}

/** Structured agent plan checklist matching PC's PlanRow/PlanCard. Keeps its mounted open state so starting a new turn never jumps above the prompt. */
struct PlanCardView: View, Equatable {
    let plan: [PhonePlanEntry]
    var active: Bool = false
    var activity: String? = nil
    @State private var visibleSteps = 8
    @State private var open: Bool
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(plan: [PhonePlanEntry], active: Bool = false, activity: String? = nil, defaultOpen: Bool = true) {
        self.plan = plan
        self.active = active
        self.activity = activity
        _open = State(initialValue: defaultOpen)
    }

    nonisolated static func == (a: PlanCardView, b: PlanCardView) -> Bool {
        PhoneConversation.samePlan(a.plan, b.plan) && a.active == b.active && a.activity == b.activity
    }

    var body: some View {
        let progress = PhoneConversation.planProgress(plan)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                let next = !open
                scrollStabilizer?.noteDisclosure(expanding: next)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { open = next }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checklist")
                        .font(PhoneIcon.leading)
                        .foregroundStyle(active ? PhoneTheme.accent : PhoneTheme.muted)
                    Text("计划")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                    Text("\(progress.done)/\(progress.total)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PhoneTheme.muted)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(PhoneTheme.bubble, in: Capsule())
                    Spacer(minLength: 4)
                    Image(systemName: open ? "chevron.down" : "chevron.forward")
                        .scaledFont(10, weight: .semibold)
                        .foregroundStyle(PhoneTheme.muted)
                }
                .padding(.horizontal, 12).frame(minHeight: 42)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "已展开" : "已收起")
            if open {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(plan.prefix(visibleSteps)) { entry in
                        HStack(alignment: .top, spacing: 8) {
                            stepIcon(entry.status)
                                .frame(width: 16, height: 18)
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(PhoneConversation.visible(entry.content))
                                    .font(.subheadline)
                                    .foregroundStyle(entry.status == .completed || entry.status == .skipped ? PhoneTheme.muted : PhoneTheme.ink)
                                    .strikethrough(entry.status == .completed || entry.status == .skipped, color: PhoneTheme.faint)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let note = entry.note, !note.isEmpty {
                                    Text(PhoneConversation.visible(note))
                                        .font(PhoneTheme.caption)
                                        .foregroundStyle(PhoneTheme.muted)
                                }
                                if active, entry.id == progress.current?.id {
                                    // Keep the line in place as consecutive tool calls start and finish.
                                    Text(PhoneConversation.visible(activity ?? "进行中"))
                                        .font(.system(.caption, design: .monospaced))
                                        .foregroundStyle(PhoneTheme.ink2)
                                        .lineLimit(1).truncationMode(.tail)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        // One element per step: its words, then its state, which the icon and strikethrough only show.
                        .accessibilityElement(children: .combine)
                        .accessibilityValue(!active && entry.status == .inProgress ? "未完成" : Self.statusWords(entry.status))
                    }
                    if plan.count > visibleSteps {
                        if active, let current = progress.current, !plan.prefix(visibleSteps).contains(where: { $0.id == current.id }) {
                            Text("当前 · \(PhoneConversation.visible(current.content))")
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink).lineLimit(2)
                        }
                        Button {
                            scrollStabilizer?.noteDisclosure(expanding: true)
                            visibleSteps += 32
                        } label: {
                            Label("显示更多步骤（还有 \(plan.count - visibleSteps) 项）", systemImage: "chevron.down")
                                .font(PhoneTheme.caption.weight(.medium)).frame(minHeight: 44)
                        }.buttonStyle(.plain).foregroundStyle(PhoneTheme.muted)
                    }
                }
                .padding(12)
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }

    static func statusWords(_ status: PhonePlanEntry.Status) -> String {
        switch status {
        case .completed: "已完成"
        case .inProgress: "进行中"
        case .failed: "失败"
        case .skipped: "已跳过"
        case .pending: "待做"
        }
    }

    @ViewBuilder private func stepIcon(_ status: PhonePlanEntry.Status) -> some View {
        switch status {
        case .completed:
            Image(systemName: "checkmark.circle.fill").font(.footnote).foregroundStyle(PhoneTheme.accent).accessibilityHidden(true)
        case .inProgress:
            if active { ProgressView().controlSize(.mini).tint(PhoneTheme.accent).accessibilityHidden(true) }
            else { Image(systemName: "circle.inset.filled").font(.footnote).foregroundStyle(PhoneTheme.accent).accessibilityHidden(true) }
        case .failed:
            Image(systemName: "xmark.circle.fill").font(.footnote).foregroundStyle(PhoneTheme.red).accessibilityHidden(true)
        case .skipped:
            Image(systemName: "minus.circle").font(.footnote).foregroundStyle(PhoneTheme.faint).accessibilityHidden(true)
        case .pending:
            Image(systemName: "circle").font(.footnote).foregroundStyle(PhoneTheme.faint).accessibilityHidden(true)
        }
    }
}

/** Agent thinking block matching PC's ThinkingRow: auto-opens while live, shows section title + timer, folds on prose. */
private struct ThinkingRowView: View {
    let session: String
    let message: NativeJSON
    let frozen: Bool
    let person: Bool
    var inRun = false
    @State private var fallbackChoice: Bool?
    @Environment(\.workDisclosure) private var disclosure
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.phoneModel) private var phone

    private var streaming: Bool { message["state"].string == "streaming" }
    private var live: Bool { streaming && (message["text"].string ?? "").isEmpty && message["reasoningMs"] == .null }
    private var rawReasoning: String {
        if live, let stream = phone.model?.liveStream,
           stream.sessionId == session, stream.messageId == message["id"].string, !stream.reasoning.isEmpty {
            return stream.reasoning
        }
        return message["reasoning"].string ?? ""
    }
    private var userChoice: Bool? { disclosure?.state.thoughtChoice(message["id"].string) ?? fallbackChoice }
    private var expanded: Bool { userChoice ?? live }
    private var startedAt: Date? { PhoneTime.parse(message["reasoningStartedAt"]) }

    var body: some View {
        let sections = PhoneConversation.reasoningSections(rawReasoning, streaming: live)
        let activeTitle = live ? sections.last?.title : nil
        VStack(alignment: .leading, spacing: 0) {
            Button {
                let next = !expanded
                scrollStabilizer?.noteDisclosure(expanding: next)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                    if let disclosure, let id = message["id"].string, !id.isEmpty {
                        disclosure.state.setThoughtChoice(id, open: next, keepRunOpen: !live, inRun: inRun)
                    } else {
                        fallbackChoice = next
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    Group {
                        if live && !frozen {
                            ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                        } else {
                            Image(systemName: "brain").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                    .frame(width: WorkRow.icon)
                    .accessibilityHidden(true)

                    Text(headerLabel)
                        .font(PhoneTheme.caption.weight(live ? .medium : .regular))
                        .foregroundStyle(live ? PhoneTheme.ink : PhoneTheme.ink2)

                    if let activeTitle, !activeTitle.isEmpty {
                        Text("· " + PhoneConversation.visible(activeTitle))
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1).truncationMode(.tail)
                    }

                    if live && !frozen, let startedAt {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            let elapsed = max(0, context.date.timeIntervalSince(startedAt))
                            if let formatted = PhoneTime.duration(seconds: elapsed) {
                                Text(formatted)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                        }
                    }

                    Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                        .font(PhoneIcon.disclosure)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 12)
                        .accessibilityHidden(true)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: WorkRow.pitch)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "已展开" : "已收起")

            if expanded && !rawReasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let bodyContent = VStack(alignment: .leading, spacing: 8) {
                    if sections.contains(where: { $0.title != nil }) {
                        ForEach(Array(sections.enumerated()), id: \.element.id) { index, section in
                            let sectionLive = live && index == sections.count - 1
                            if let title = section.title {
                                Text(PhoneConversation.visible(title))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.ink2)
                            }
                            if !section.body.isEmpty {
                                MarkdownView(text: section.body, streaming: sectionLive, size: 13.5, inert: true,
                                    ink: UIColor(PhoneTheme.muted))
                            }
                        }
                    } else {
                        MarkdownView(text: rawReasoning, streaming: live, size: 13.5, inert: true,
                            ink: UIColor(PhoneTheme.muted))
                    }
                }
                .padding(.leading, 10)
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1).fill(PhoneTheme.lineStrong).frame(width: 2)
                }

                ThinkingScrollBox(limit: live ? 220 : 360, followTail: live && !frozen) {
                    bodyContent
                }
                .padding(.leading, WorkRow.indent)
                .padding(.bottom, 8)
                if message["clipped"] != .null {
                    ClippedMessageButton(session: session, message: message)
                        .padding(.leading, WorkRow.indent)
                }
            }
        }
    }

    private var headerLabel: String {
        if live { return person ? "在想" : "思考中" }
        let ms = message["reasoningMs"].integer ?? 0
        if ms > 0, let spent = PhoneTime.duration(seconds: Double(ms) / 1000) {
            return person ? "想了 \(spent)" : "思考了 \(spent)"
        }
        return person ? "想法" : "思考过程"
    }
}

/**
 * Single-pass height-capped scroll container for reasoning blocks:
 * - Mounts `content` once and takes its height from the layout, so a step opened near the end does not move the transcript.
 * - Disables inner scrolling while content fits below `limit` so vertical drags pass straight to the transcript.
 * - Auto-follows the growing bottom tail while `followTail` is true unless the reader scrolls upward inside the box.
 */
private struct ThinkingScrollBox<Content: View>: View {
    let limit: CGFloat
    let followTail: Bool
    @ViewBuilder var content: Content
    @State private var overflows = false

    var body: some View {
        ContentHeight(minimum: 24, limit: limit) {
            ScrollView {
                content
                    .onGeometryChange(for: Bool.self) { [limit] in ceil($0.size.height) > limit } action: { overflows = $0 }
                    .background(ThinkingTailFollower(followTail: followTail))
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDisabled(!overflows)
        }
    }
}

private struct ThinkingTailFollower: UIViewRepresentable {
    let followTail: Bool

    func makeUIView(context: Context) -> FollowerView {
        let view = FollowerView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.followTail = followTail
        return view
    }

    func updateUIView(_ uiView: FollowerView, context: Context) {
        uiView.followTail = followTail
        uiView.attachIfNeeded()
    }

    static func dismantleUIView(_ uiView: FollowerView, coordinator: ()) {
        uiView.detach()
    }

    final class FollowerView: UIView {
        var followTail = false {
            didSet {
                if !followTail { userDetached = false }
            }
        }
        private weak var scrollView: UIScrollView?
        private var sizeObs: NSKeyValueObservation?
        private var offsetObs: NSKeyValueObservation?
        private var adjusting = false
        private var userDetached = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { attachIfNeeded() } else { detach() }
        }

        func attachIfNeeded() {
            guard window != nil else { return }
            var current = superview
            while let parent = current {
                if let sv = parent as? UIScrollView, !(sv is UITextView) {
                    guard scrollView !== sv else { return }
                    detach()
                    scrollView = sv
                    sizeObs = sv.observe(\.contentSize, options: [.old, .new]) { [weak self] sv, change in
                        let oldH = change.oldValue?.height
                        let newH = change.newValue?.height
                        let apply: @MainActor () -> Void = {
                            guard let self, self.followTail, !self.userDetached, !self.adjusting else { return }
                            guard !sv.isTracking, !sv.isDragging else {
                                self.userDetached = true
                                return
                            }
                            let resolvedOldH = oldH ?? 0
                            let resolvedNewH = newH ?? sv.contentSize.height
                            guard resolvedNewH > sv.bounds.height + 1, abs(resolvedNewH - resolvedOldH) > 0.5 else { return }
                            let maxY = max(0, resolvedNewH - sv.bounds.height + sv.adjustedContentInset.bottom)
                            if abs(sv.contentOffset.y - maxY) > 0.5 {
                                self.adjusting = true
                                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: maxY)
                                self.adjusting = false
                            }
                        }
                        if Thread.isMainThread { MainActor.assumeIsolated(apply) }
                        else { DispatchQueue.main.async { MainActor.assumeIsolated(apply) } }
                    }
                    offsetObs = sv.observe(\.contentOffset, options: [.old, .new]) { [weak self] sv, change in
                        let oldY = change.oldValue?.y
                        let apply: @MainActor () -> Void = {
                            guard let self, self.followTail, !self.adjusting, sv.bounds.height > 0 else { return }
                            let maxY = max(0, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
                            let gap = maxY - sv.contentOffset.y
                            if (sv.isTracking || sv.isDragging || sv.isDecelerating),
                               let oldY, sv.contentOffset.y < oldY - 1, gap > 8 {
                                self.userDetached = true
                            } else if self.userDetached && gap <= 12 {
                                self.userDetached = false
                            }
                        }
                        if Thread.isMainThread { MainActor.assumeIsolated(apply) }
                        else { DispatchQueue.main.async { MainActor.assumeIsolated(apply) } }
                    }
                    return
                }
                current = parent.superview
            }
        }

        func detach() {
            sizeObs?.invalidate(); sizeObs = nil
            offsetObs?.invalidate(); offsetObs = nil
            scrollView = nil
        }
    }
}

/** Dedicated shell/command tool view matching PC's ShellLine + CommandEvidence + AnsiText. */
private struct CommandRowView: View {
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.workDisclosure) private var disclosure
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let session: String
    let message: NativeJSON
    let frozen: Bool
    let open: (String, String?) -> Void
    let scope: PhoneFileScope
    let selection: CodeSideTextSelection?
    var inRun = false
    @State private var fallbackExpanded = false
    @State private var copiedCommand = false
    @State private var copiedOutput = false
    @State private var runningLongEnough = false

    private var expanded: Bool { disclosure?.state.isStepOpen(message["id"].string) ?? fallbackExpanded }
    private var state: String { message["state"].string ?? "" }
    private var running: Bool { state == "running" && !frozen }
    private var failed: Bool { state == "failed" && PhoneConversation.unrun(message) == nil }
    private var output: String { message["tool"]["output"].string ?? message["text"].string ?? "" }

    var body: some View {
        let info = PhoneConversation.commandInfo(message, scope: scope)
        let command = info?.command ?? PhoneConversation.toolLabel(message).object
        let firstLine = info?.firstLine ?? command
        let cleanOutput = expanded || (running && runningLongEnough) ? PhoneAnsi.strip(output) : ""
        let hasOutput = !cleanOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let exitCode = info?.exitCode
        let duration = info?.durationMs.flatMap { $0 >= 100 ? PhoneTime.duration(seconds: Double($0) / 1000) : nil }
        let unrun = PhoneConversation.unrun(message)

        VStack(alignment: .leading, spacing: 0) {
            Button {
                let next = !expanded
                scrollStabilizer?.noteDisclosure(expanding: next)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                    if let disclosure, let id = message["id"].string, !id.isEmpty {
                        disclosure.state.setStepOpen(id, open: next, inRun: inRun)
                    } else {
                        fallbackExpanded = next
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    Group {
                        if running { ProgressView().controlSize(.mini).tint(PhoneTheme.accent) }
                        else {
                            Image(systemName: "terminal")
                                .font(PhoneIcon.leading)
                                .foregroundStyle(failed ? PhoneTheme.red : PhoneTheme.muted)
                        }
                    }
                    .frame(width: WorkRow.icon)
                    .accessibilityHidden(true)

                    Text("$ " + PhoneConversation.visible(firstLine))
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(PhoneTheme.ink2)
                        .lineLimit(1).truncationMode(.tail)

                    Spacer(minLength: 4)

                    if let unrun {
                        Text(unrun == "rejected" ? "已拒绝" : unrun == "expired" ? "已过期" : "已取消")
                            .font(.caption2).foregroundStyle(PhoneTheme.muted)
                    } else if let exitCode, exitCode != 0 {
                        Text("退出 \(exitCode)")
                            .monospacedDigit()
                            .phoneMark(PhoneTheme.red)
                    } else if failed {
                        Text("失败").font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.red)
                    } else if state == "cancelled" {
                        Text("已停止").font(.caption2).foregroundStyle(PhoneTheme.muted)
                    } else if let duration {
                        Text(duration).font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                    }

                    Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                        .font(PhoneIcon.disclosure)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 12)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: WorkRow.pitch)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(running ? (expanded ? "运行中，已展开" : "运行中，已收起") : (expanded ? "已展开" : "已收起"))

            // Live 4-line terminal tail while running >= ~1 s even when collapsed (avoids sub-second pop-and-snap jumps).
            if running && runningLongEnough && !expanded && hasOutput {
                let tailLines = cleanOutput.components(separatedBy: "\n").filter { !$0.isEmpty }.suffix(4).joined(separator: "\n")
                if !tailLines.isEmpty {
                    Text(PhoneConversation.visible(tailLines))
                        .scaledFont(11.5, design: .monospaced, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                        .padding(.leading, WorkRow.indent)
                        .padding(.bottom, 6)
                }
            }

            if expanded {
                VStack(alignment: .leading, spacing: 0) {
                    // Header bar: optional working directory + copy command/output buttons.
                    HStack(spacing: 8) {
                        if let cwd = info?.cwd {
                            HStack(spacing: 4) {
                                Image(systemName: "folder").font(.caption2)
                                Text(PhoneConversation.visible(cwd)).lineLimit(1).truncationMode(.head)
                            }
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(PhoneTheme.muted)
                        } else {
                            Text("命令").font(.caption2).foregroundStyle(PhoneTheme.muted)
                        }
                        Spacer(minLength: 4)
                        commandCopyButton(copied: copiedCommand, idleTitle: "复制命令", idleSymbol: "doc.on.doc") {
                            LocalClipboard.copy(command)
                            copiedCommand = true
                            Task { try? await Task.sleep(for: .seconds(2)); copiedCommand = false }
                        }
                        if hasOutput {
                            commandCopyButton(copied: copiedOutput, idleTitle: "输出", idleSymbol: "doc.text") {
                                LocalClipboard.copy(cleanOutput)
                                copiedOutput = true
                                Task { try? await Task.sleep(for: .seconds(2)); copiedOutput = false }
                            }
                        }
                    }
                    .padding(.leading, 10).padding(.trailing, 4)
                    .frame(minHeight: 40)
                    .background { Rectangle().fill(PhoneTheme.bubble.opacity(0.6)) }

                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)

                    // Highlighted full command
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 6) {
                            Text("$").scaledFont(13, weight: .semibold, design: .monospaced, relativeTo: .footnote).foregroundStyle(PhoneTheme.accent)
                            ConversationText(rich: CodeHighlight.shellLine(PhoneConversation.visible(command), size: 13), wraps: false)
                        }
                        .padding(10)
                    }

                    if hasOutput {
                        Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                        if output.utf16.count <= 48_000 {
                            BoundedScroll(limit: 320) {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    ConversationText(rich: CodeHighlight.ansi(output, size: 12.5), wraps: false)
                                        .padding(10)
                                        .environment(\.codeSideTextSelection, selection)
                                }
                            }
                        } else {
                            PagedConversationText(text: cleanOutput, initial: .last, selection: selection)
                                .padding(10)
                        }
                    }
                }
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .padding(.leading, WorkRow.indent)
                .padding(.bottom, 8)
                if message["clipped"] != .null {
                    ClippedMessageButton(session: session, message: message)
                        .padding(.leading, WorkRow.indent)
                }
            }

            if !message["attachments"].array.isEmpty {
                ReplyAttachments(message: message, open: open).padding(.leading, WorkRow.indent).padding(.bottom, 6)
            }

            if let side, let id = message["id"].string {
                CodeSideQuestionInline { $0["kind"].string == "tool" && $0["messageId"].string == id }
                CodeSideQuestionTurns(rows: side.rows.filter { $0["anchor"]["kind"].string == "tool"
                    && $0["anchor"]["messageId"].string == id }, session: side.session)
            }
        }
        .task(id: running) {
            guard running else { runningLongEnough = false; return }
            if let started = PhoneTime.parse(message["createdAt"]), Date().timeIntervalSince(started) >= 0.85 {
                runningLongEnough = true
                return
            }
            runningLongEnough = false
            do { try await Task.sleep(for: .milliseconds(850)) } catch { return }
            if !Task.isCancelled { runningLongEnough = true }
        }
    }

    private func commandCopyButton(copied: Bool, idleTitle: String, idleSymbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            ZStack {
                Label(idleTitle, systemImage: idleSymbol).opacity(0).accessibilityHidden(true)
                Label("已复制", systemImage: "checkmark").opacity(0).accessibilityHidden(true)
                Label(copied ? "已复制" : idleTitle, systemImage: copied ? "checkmark" : idleSymbol)
            }
            .font(.caption2)
            .foregroundStyle(copied ? PhoneTheme.accent : PhoneTheme.muted)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 6)
            .frame(minWidth: 44, minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(PhonePressStyle())
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
    }
}
private struct StepList: View {
    let session: String
    let items: [PhoneWorkItem]
    let frozen: Bool
    let person: Bool
    let open: (String, String?) -> Void
    let scope: PhoneFileScope
    @Environment(\.codeSideQuestions) private var side
    @Environment(\.workDisclosure) private var disclosure
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var fallbackAll = false
    private var all: Bool { disclosure?.state.isRestOpen(items) ?? fallbackAll }
    var body: some View {
        let capped = PhoneWorkRuns.cap(items)
        VStack(alignment: .leading, spacing: 0) {
            rows(capped.count == 0 ? items : capped.shown)
            if capped.count > 0 {
                if all || anchored(capped.rest) { rows(capped.rest) } else {
                    Button {
                        scrollStabilizer?.noteDisclosure(expanding: true)
                        withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                            if let disclosure {
                                disclosure.state.setRestOpen(items, open: true)
                            } else {
                                fallbackAll = true
                            }
                        }
                    } label: {
                        Text("显示其余 \(capped.count) 步").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            .padding(.leading, WorkRow.indent)
                            .frame(maxWidth: .infinity, minHeight: WorkRow.pitch, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                rows(capped.tail)
            }
        }
        .onChange(of: PhoneWorkDisclosure.memberIds(items), initial: true) { _, _ in
            disclosure?.state.syncOpenRest(items)
        }
    }
    /** A step with a side question is never hidden behind 「显示其余 N 步」. */
    private func anchored(_ items: [PhoneWorkItem]) -> Bool {
        guard let side else { return false }
        let ids = Set(PhoneWorkRuns.tools(items).compactMap { $0["id"].string })
        return side.rows.contains { $0["anchor"]["kind"].string == "tool" && ids.contains($0["anchor"]["messageId"].string ?? "") }
    }
    private func rows(_ items: [PhoneWorkItem]) -> some View {
        ForEach(PhoneConversation.keyed(items, key: \.key)) { row in
            WorkRow(session: session, item: row.element, frozen: frozen, person: person, open: open, scope: scope, inRun: true)
        }
    }
}

struct PagedConversationText: View {
    let text: String
    let initial: PhoneTranscriptTextPage.Cursor
    var thought = false
    var selection: CodeSideTextSelection?
    @State private var cursor: PhoneTranscriptTextPage.Cursor?
    var body: some View {
        let page = PhoneTranscriptTextPage(text, at: cursor ?? initial)
        VStack(alignment: .leading, spacing: 4) {
            if let earlier = page.earlier { PageButton(earlier: true) { cursor = earlier } }
            if thought && page.earlier == nil && page.later == nil {
                MarkdownView(text: text, size: 14, inert: true, ink: UIColor(PhoneTheme.ink2))
            } else {
                // A slice can start inside a Markdown fence. Keep its projected source readable on every page.
                ConversationText(text: String(page.text), monospaced: !thought, size: 14)
                    .environment(\.codeSideTextSelection, pageSelection(page.text))
            }
            if let later = page.later { PageButton(earlier: false) { cursor = later } }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    /** Work in this page's UTF-16 coordinates, excluding any Host-supplied refusal heading before the raw output. */
    private func pageSelection(_ slice: Substring) -> CodeSideTextSelection? {
        guard let selection, text.hasSuffix(selection.raw) else { return nil }
        let rawStart = text.utf16.count - selection.raw.utf16.count
        let start = slice.startIndex.utf16Offset(in: text)
        let decoration = max(0, rawStart - start)
        guard decoration < slice.utf16.count else { return nil }
        let raw = String(decoding: slice.utf16.dropFirst(decoration), as: UTF16.self)
        return CodeSideTextSelection(raw: raw, fields: selection.fields, askLabel: selection.askLabel,
                                     ask: selection.ask, sourceOffset: max(0, start - rawStart), decorationLength: decoration)
    }

}

private struct PageButton: View {
    let earlier: Bool
    let action: () -> Void
    var body: some View {
        Button(earlier ? "查看上一段" : "查看下一段", systemImage: earlier ? "chevron.up" : "chevron.down", action: action)
            .buttonStyle(PhoneActionStyle(.quiet))
    }
}

/** A unified diff, never split: a phone has no room for two columns. */
struct DiffPreview: View {
    @Environment(\.codeSideQuestions) private var side
    let diff: NativeJSON
    var messageId: String? = nil
    var diffIndex: Int = 0
    private var changedLines: [DiffRow] {
        let old = diff["oldText"].string, new = diff["newText"].string ?? ""
        func lineStarts(_ text: String) -> [Int] {
            [0] + text.utf16.enumerated().compactMap { index, unit in unit == 10 ? index + 1 : nil }
        }
        let oldStarts = lineStarts(old ?? ""), newStarts = lineStarts(new)
        var oldLine = 0, newLine = 0
        return PhoneConversation.diffLines(old: old, new: new).compactMap { line in
            switch line.kind {
            case .context:
                oldLine += 1; newLine += 1
                return nil
            case .remove:
                defer { oldLine += 1 }
                return DiffRow(kind: .remove, text: line.text, offset: oldStarts[oldLine])
            case .add:
                defer { newLine += 1 }
                return DiffRow(kind: .add, text: line.text, offset: newStarts[newLine])
            }
        }
    }
    var body: some View {
        DiffLinesPage(lines: changedLines, language: diff["path"].string.flatMap(PhonePatchText.language), messageId: messageId, diffIndex: diffIndex)
    }
}

/** An edit reported only as patch text, drawn as `DiffPreview` draws one: each file's path once, then its lines. Display only. */
private struct PatchPreview: View {
    let patch: PhonePatch
    let scope: PhoneFileScope
    let open: (String, String?) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(patch.files.enumerated()), id: \.offset) { _, file in
                VStack(alignment: .leading, spacing: 0) {
                    Button { open(file.path, nil) } label: {
                        Text(PhoneConversation.visible(scope.display(file.path))).font(PhoneTheme.caption.monospaced()).foregroundStyle(PhoneTheme.ink2).underline()
                            .lineLimit(1).truncationMode(.head)
                            .frame(maxWidth: .infinity, minHeight: WorkRow.pitch, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if !file.lines.isEmpty {
                        DiffLinesPage(lines: file.lines.map { DiffRow(kind: $0.kind, text: $0.text) }, language: PhonePatchText.language(file.path))
                    }
                }
            }
            if let rest = patch.rest {
                Text(PhoneConversation.visible(rest)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
            if patch.truncated { Text("…（内容过长，已截断）").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
        }
    }
}

/** One drawn diff line, and for a structured diff where it starts in that side's text. */
private struct DiffRow: Equatable {
    let kind: PhonePatchFile.Kind
    let text: String
    var offset: Int? = nil
}

private struct DiffLinesPage: View {
    @Environment(\.codeSideQuestions) private var side
    let lines: [DiffRow]
    var language: String? = nil
    var messageId: String? = nil
    var diffIndex: Int = 0
    private static let limit = 400
    @State private var start = 0
    var body: some View {
        let last = max(0, lines.count - 1) / Self.limit * Self.limit
        let first = min(start, last), end = min(first + Self.limit, lines.count)
        LazyVStack(alignment: .leading, spacing: 0) {
            if first > 0 { PageButton(earlier: true) { start = first - Self.limit } }
            ForEach(first..<end, id: \.self) { index in line(lines[index]) }
            if end < lines.count { PageButton(earlier: false) { start = end } }
            if let side, let messageId {
                CodeSideQuestionInline {
                    $0["kind"].string == "tool-diff" && $0["messageId"].string == messageId
                        && $0["diffIndex"].integer == UInt64(diffIndex)
                }
                let rows = side.rows.filter { $0["anchor"]["kind"].string == "tool-diff" && $0["anchor"]["messageId"].string == messageId
                    && $0["anchor"]["diffIndex"].integer == UInt64(diffIndex) }
                if !rows.isEmpty { CodeSideQuestionTurns(rows: rows, session: side.session) }
            }
        }.padding(10).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
    }
    @ViewBuilder private func line(_ row: DiffRow) -> some View {
        switch row.kind {
        case .hunk, .note:
            Text(PhoneConversation.visible(row.text)).scaledFont(12, design: .monospaced, relativeTo: .caption).foregroundStyle(PhoneTheme.faint)
                .lineLimit(1).truncationMode(.tail).padding(.vertical, 2).frame(maxWidth: .infinity, alignment: .leading)
        case .context, .add, .remove:
            let tint: Color? = row.kind == .add ? PhoneTheme.green : row.kind == .remove ? PhoneTheme.red : nil
            let rich = Self.rich(row, language: language, tint: tint)
            Group {
                if let side, side.canAsk, !side.targets.isEmpty, let messageId, let offset = row.offset {
                    ConversationText(rich: rich)
                        .environment(\.codeSideTextSelection, CodeSideTextSelection(raw: row.text, fields: ["kind": .string("tool-diff"),
                            "messageId": .string(messageId), "diffIndex": .number(Double(diffIndex)), "side": .string(row.kind == .add ? "new" : "old")],
                            askLabel: side.askLabel, ask: side.ask, sourceOffset: offset, decorationLength: 2))
                } else {
                    Text(Self.styled(rich)).scaledFont(12, design: .monospaced, relativeTo: .caption)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint?.opacity(0.1) ?? Color.clear)
        }
    }
    /** The same runs for a plain `Text`: a row nobody can ask about needs no text view. */
    private static func styled(_ rich: NSAttributedString) -> AttributedString {
        var out = AttributedString()
        rich.enumerateAttribute(.foregroundColor, in: NSRange(location: 0, length: rich.length)) { value, range, _ in
            var part = AttributedString(rich.attributedSubstring(from: range).string)
            if let color = value as? UIColor { part.foregroundColor = Color(uiColor: color) }
            out.append(part)
        }
        return out
    }
    /** The sign in a two-column gutter, then the line in the language's colours. */
    private static func rich(_ row: DiffRow, language: String?, tint: Color?) -> NSAttributedString {
        let sign = row.kind == .add ? "+ " : row.kind == .remove ? "- " : "  "
        let out = NSMutableAttributedString(string: sign, attributes: [.font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular),
            .foregroundColor: UIColor(tint ?? PhoneTheme.faint)])
        out.append(CodeHighlight.attributed(PhoneConversation.visible(row.text), language: language, size: 12))
        return out
    }
}

/** Isolates turn file projection and disclosure cards from unrelated `TurnView` state changes (work fold, action bar, flags). */
private struct TurnFileCards: View, Equatable {
    let session: String
    let turn: PhoneTurn
    let scope: PhoneFileScope
    let open: (String, String?) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.session == rhs.session && lhs.turn == rhs.turn && lhs.scope == rhs.scope
    }

    var body: some View {
        let files = PhoneConversation.turnFiles(turn, scope: scope)
        if !files.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if !files.onlyProduced && !files.summary.files.isEmpty {
                    ChangedFilesCard(summary: files.summary, partial: files.partial, open: open)
                }
                if !files.produced.isEmpty {
                    ProducedFilesCard(
                        files: files.produced,
                        ignoredCount: files.ignoredProducedCount,
                        partial: files.onlyProduced && files.partial,
                        open: open
                    )
                } else if files.partial && files.summary.files.isEmpty {
                    Text("可能还有没列出的文件")
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.amber)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                }
            }
        }
    }
}

private struct ChangedFilesCard: View {
    private static let initialLimit = 6
    private static let pageStep = 24
    let summary: PhoneTurnSummary
    let partial: Bool
    let open: (String, String?) -> Void
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var expanded = false
    @State private var visibleLimit = Self.initialLimit
    var body: some View {
        let shownCount = min(visibleLimit, summary.files.count)
        let remaining = summary.files.count - shownCount
        let collapse: () -> Void = {
            scrollStabilizer?.noteDisclosure(expanding: false)
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                expanded = false
                visibleLimit = Self.initialLimit
            }
        }
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if expanded {
                    collapse()
                } else {
                    scrollStabilizer?.noteDisclosure(expanding: true)
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                        expanded = true
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if typeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("改动了 \(summary.files.count) 个文件").scaledFont(14, weight: .medium).foregroundStyle(PhoneTheme.ink)
                            DiffStatText(add: summary.add, del: summary.del)
                        }
                    } else {
                        Text("改动了 \(summary.files.count) 个文件").scaledFont(14, weight: .medium).foregroundStyle(PhoneTheme.ink)
                        DiffStatText(add: summary.add, del: summary.del)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.down")
                        .scaledFont(10, weight: .semibold)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 12)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .accessibilityHidden(true)
                }.padding(.horizontal, 12).padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(PhonePressStyle())
            .accessibilityLabel("改动了 \(summary.files.count) 个文件")
            .accessibilityValue(expanded ? "已展开" : "已折叠")
            .accessibilityHint(expanded ? "收起改动的文件列表" : "展开查看改动的文件")
            .accessibilityIdentifier("turn.changed-files")
            if partial {
                Text("可能还有没列出的文件").font(.caption).foregroundStyle(PhoneTheme.amber).padding(.horizontal, 12).padding(.bottom, 8)
            }
            if expanded {
                Divider().overlay(PhoneTheme.line)
                let visibleFiles = Array(summary.files.prefix(shownCount))
                ForEach(Array(visibleFiles.enumerated()), id: \.element.id) { index, file in
                    if index > 0 {
                        Divider().overlay(PhoneTheme.line.opacity(0.6)).padding(.leading, 12)
                    }
                    Button { if !file.deleted { open(file.path, file.root) } } label: {
                        FileRowLabel(file: file)
                            .padding(.horizontal, 12).padding(.vertical, 8)
                            .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(PhonePressStyle())
                    .disabled(file.deleted)
                }
                if summary.files.count > Self.initialLimit {
                    Divider().overlay(PhoneTheme.line)
                    FileCardFooterControls(
                        remaining: remaining,
                        moreIdentifier: "turn.changed-files.more",
                        loadMore: {
                            scrollStabilizer?.noteDisclosure(expanding: true)
                            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                                visibleLimit += Self.pageStep
                            }
                        },
                        collapse: collapse
                    )
                }
            }
        }
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
}

/**
 * Collapsible summary card for files produced in a turn (documents, media, and ignored temporary outputs).
 * Collapsed by default and paginated when expanded so turns with dozens of artifacts stay compact and smooth.
 */
private struct ProducedFilesCard: View {
    private static let initialLimit = 6
    private static let pageStep = 24
    let files: [PhoneProducedFile]
    let ignoredCount: Int
    let partial: Bool
    let open: (String, String?) -> Void
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var expanded: Bool
    @State private var visibleLimit = Self.initialLimit

    init(files: [PhoneProducedFile], ignoredCount: Int, partial: Bool, open: @escaping (String, String?) -> Void) {
        self.files = files
        self.ignoredCount = ignoredCount
        self.partial = partial
        self.open = open
        #if LATCH_SCREENS
        self._expanded = State(initialValue: ScreensStage.producedFilesDefaultOpen)
        #else
        self._expanded = State(initialValue: false)
        #endif
    }

    private var ignoredNote: String? {
        guard ignoredCount > 0 else { return nil }
        return ignoredCount == files.count ? "临时产物" : "含 \(ignoredCount) 个忽略文件"
    }

    var body: some View {
        let shownCount = min(visibleLimit, files.count)
        let remaining = files.count - shownCount
        let collapse: () -> Void = {
            scrollStabilizer?.noteDisclosure(expanding: false)
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                expanded = false
                visibleLimit = Self.initialLimit
            }
        }
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if expanded {
                    collapse()
                } else {
                    scrollStabilizer?.noteDisclosure(expanding: true)
                    withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                        expanded = true
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if typeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("生成了 \(files.count) 个文件").scaledFont(14, weight: .medium).foregroundStyle(PhoneTheme.ink)
                            if let ignoredNote {
                                Text(ignoredNote).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                    } else {
                        Text("生成了 \(files.count) 个文件").scaledFont(14, weight: .medium).foregroundStyle(PhoneTheme.ink)
                        if let ignoredNote {
                            Text(ignoredNote).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.down")
                        .scaledFont(10, weight: .semibold)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(width: 12)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .accessibilityHidden(true)
                }.padding(.horizontal, 12).padding(.vertical, typeSize.isAccessibilitySize ? 8 : 0).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(PhonePressStyle())
            .accessibilityLabel(ignoredNote.map { "生成了 \(files.count) 个文件，\($0)" } ?? "生成了 \(files.count) 个文件")
            .accessibilityValue(expanded ? "已展开" : "已折叠")
            .accessibilityHint(expanded ? "收起生成的文件列表" : "展开查看生成的文件")
            .accessibilityIdentifier("turn.produced-files")
            if partial {
                Text("可能还有没列出的文件").font(.caption).foregroundStyle(PhoneTheme.amber).padding(.horizontal, 12).padding(.bottom, 8)
            }
            if expanded {
                Divider().overlay(PhoneTheme.line)
                let visibleFiles = Array(files.prefix(shownCount))
                let markRowIgnored = ignoredCount < files.count
                ForEach(Array(visibleFiles.enumerated()), id: \.element.id) { index, file in
                    if index > 0 {
                        Divider().overlay(PhoneTheme.line.opacity(0.6)).padding(.leading, 40)
                    }
                    Button { open(file.path, file.root) } label: {
                        ProducedFileRow(file: file, showIgnoredTag: markRowIgnored && file.gitIgnored)
                    }
                    .buttonStyle(PhonePressStyle())
                }
                if files.count > Self.initialLimit {
                    Divider().overlay(PhoneTheme.line)
                    FileCardFooterControls(
                        remaining: remaining,
                        moreIdentifier: "turn.produced-files.more",
                        loadMore: {
                            scrollStabilizer?.noteDisclosure(expanding: true)
                            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) {
                                visibleLimit += Self.pageStep
                            }
                        },
                        collapse: collapse
                    )
                }
            }
        }
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
}

private struct FileCardFooterControls: View {
    let remaining: Int
    let moreIdentifier: String
    let loadMore: () -> Void
    let collapse: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            if remaining > 0 {
                Button(action: loadMore) {
                    HStack(spacing: 6) {
                        Text("显示更多文件（还有 \(remaining) 个）").font(PhoneTheme.caption.weight(.medium))
                        Image(systemName: "chevron.down").scaledFont(10, weight: .semibold)
                    }
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PhonePressStyle())
                .accessibilityIdentifier(moreIdentifier)
                Button(action: collapse) {
                    Text("收起")
                        .font(PhoneTheme.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                        .padding(.horizontal, 12)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PhonePressStyle())
            } else {
                Button(action: collapse) {
                    HStack(spacing: 6) {
                        Text("收起列表").font(PhoneTheme.caption.weight(.medium))
                        Image(systemName: "chevron.up").scaledFont(10, weight: .semibold)
                    }
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PhonePressStyle())
            }
        }
    }
}

private struct ProducedFileRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let file: PhoneProducedFile
    let showIgnoredTag: Bool

    private static func symbol(for kind: String?) -> String {
        switch kind {
        case "image", "svg": "photo"
        case "video": "film"
        case "audio": "waveform"
        case "xlsx", "csv": "tablecells"
        case "pptx": "rectangle.on.rectangle"
        case "pdf": "doc.richtext"
        case "html": "globe"
        default: "doc.text"
        }
    }

    var body: some View {
        let name = PhoneConversation.visible(file.fileName)
        let folder = file.folderPath.map(PhoneConversation.visible)
        let sizeText = file.size.map(PhoneConversation.formatByteSize)
        HStack(spacing: 10) {
            Image(systemName: Self.symbol(for: file.kind))
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.muted)
                .frame(width: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .scaledFont(14)
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .truncationMode(.middle)
                if folder != nil || showIgnoredTag || (typeSize.isAccessibilitySize && sizeText != nil) {
                    HStack(spacing: 4) {
                        if let folder {
                            Text(folder)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                        if showIgnoredTag {
                            if folder != nil { Text("·") }
                            Text("临时产物").fixedSize()
                        }
                        if typeSize.isAccessibilitySize, let sizeText {
                            if folder != nil || showIgnoredTag { Text("·") }
                            Text(sizeText).monospacedDigit().fixedSize()
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                }
            }
            Spacer(minLength: 6)
            if !typeSize.isAccessibilitySize {
                if let sizeText {
                    Text(sizeText)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PhoneTheme.faint)
                        .fixedSize()
                }
                Text("打开")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("打开文件")
    }
}

/** A thin line across the column with its words in the middle: the session changed between two turns. */
private struct TimelineDivider: View {
    let words: String
    let symbol: String?
    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(PhoneTheme.line).frame(height: 1)
            Group {
                if let symbol { Label(words, systemImage: symbol) } else { Text(words) }
            }.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).fixedSize()
            Rectangle().fill(PhoneTheme.line).frame(height: 1)
        }.accessibilityElement(children: .combine)
    }
}
