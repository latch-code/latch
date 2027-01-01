import LatchNativeCore
import SwiftUI

private struct DrawerCard<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        // The card stands on the input dock and takes its corner.
        let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.dock, style: .continuous)
        VStack(alignment: .leading, spacing: 10) { content }
            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background { shape.fill(PhoneTheme.raised).phoneLift(.control) }
            .overlay { shape.strokeBorder(PhoneTheme.floatLine, lineWidth: PhoneSurface.border).allowsHitTesting(false) }
            .padding(.horizontal, 12)
    }
}

/**
 * As tall as its content up to a limit, then it scrolls. The height comes out of the layout itself, from the one copy of the
 * content: measured into state it stood at the limit for a pass first, and a transcript held to its end moved by the difference.
 */
struct BoundedScroll<Content: View>: View {
    let limit: CGFloat
    @ViewBuilder var content: Content
    /** Only decides whether a drag belongs to this box; the size does not wait for it. */
    @State private var overflows = false

    var body: some View {
        ContentHeight(limit: limit) {
            ScrollView {
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: Bool.self) { $0.size.height > limit + 1 } action: { overflows = $0 }
            }
            .scrollDisabled(!overflows)
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/** Gives a scroll view the height of what it holds, up to a limit, in the pass that first shows it. */
struct ContentHeight: Layout {
    var minimum: CGFloat = 0
    let limit: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let scroll = subviews.first else { return .zero }
        // Offered no height, a scroll view asks for all of its content's.
        let whole = scroll.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? whole.width, height: min(limit, max(minimum, whole.height)))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

/**
 * Text as tall as it is up to a limit, then it scrolls. Unlike `BoundedScroll` it never grows past its text when a drawer
 * offers more room, so a one-line prompt stays one line.
 */
private struct CappedScroll<Content: View>: View {
    let limit: CGFloat
    @ViewBuilder var content: Content
    var body: some View {
        CappedHeight(limit: limit) {
            content.fixedSize(horizontal: false, vertical: true).hidden().accessibilityHidden(true)
            ScrollView { content.frame(maxWidth: .infinity, alignment: .leading) }.scrollBounceBehavior(.basedOnSize)
        }
    }
}

/** Measures the first view at the offered width and gives the second that height, capped. */
private struct CappedHeight: Layout {
    let limit: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let measure = subviews.first else { return .zero }
        let natural = measure.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? natural.width, height: min(natural.height, limit))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews { subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size)) }
    }
}

/** The answer chosen on a notification, which the card it opens marks and names; the person still presses it here. */
enum ApprovalEmphasis: Equatable {
    case allow, reject
    /** Only 核对并批准 or 核对并拒绝 on the notification marks a button; a plain tap opens the approval as it is. */
    init?(_ intent: PhonePushHint.Intent) {
        switch intent {
        case .view: return nil
        case .approve: self = .allow
        case .reject: self = .reject
        }
    }
}

/**
 * Above the composer: what is asked, and the answers this phone really has, as the web offers them: 拒绝 and one allow,
 * the other choices under 更多. What this phone's scopes do not cover says so plainly.
 */
struct ApprovalDrawer: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let approval: NativeJSON
    let total: Int
    var context: PhoneDecisionContext? = nil
    /** The open session's Harness, given only where this phone may type into that session: 拒绝 may then carry a note. */
    var noteHarness: NativeJSON? = nil
    /** Opened from a notification's 核对并批准 or 核对并拒绝: that button is the filled one, with a line saying so. */
    var emphasis: ApprovalEmphasis? = nil
    @State private var details = false
    @State private var stopTaps = 0
    /**
     * Written here on the approval, never taken from the input's draft; gone with the approval. A copy waits with the
     * drafts (`keepNote`), so leaving the App or this session does not lose it.
     */
    @State private var note = PhoneRejectionNote()
    @State private var noteFocused = false
    @State private var noteSending: String?
    /** Cache only for the diff projection currently in view. */
    @State private var counted: (diffs: NativeJSON, stat: PhoneDiffStat?)?
    var body: some View {
        let gate = PhoneConversation.approvalGate(approval, canApproveStandard: model.canApproveStandard, canApproveElevated: model.canApproveElevated, canRun: model.canRun)
        // What may read as something else is drawn with its hidden characters marked, as the web does.
        let mark: (String) -> String = { gate.hidden ? PhoneConversation.visible($0) : $0 }
        let tool = approval["tool"], diffValue = tool["diffs"], diffs = diffValue.array
        let planText = PhoneConversation.approvalPlan(approval)
        let command = PhoneConversation.approvalCommand(approval)
        let locations = tool["locations"].array.compactMap(\.string)
        let diffPaths = diffs.compactMap { $0["path"].string }
        var seen = Set<String>()
        let paths = (locations + diffPaths).filter { !$0.isEmpty && seen.insert($0).inserted }
        let fileEdit = !paths.isEmpty && PhoneConversation.isApprovalFileEdit(approval)
        let arguments = (command != nil ? command?.details : tool["input"].string ?? approval["arguments"].string).map(mark)
        let patchText = fileEdit && diffs.isEmpty && tool["output"].string?.isEmpty == false ? tool["output"].string.map(mark) : nil
        let stat = counted?.diffs == diffValue && diffPaths.count == paths.count && Set(diffPaths) == Set(paths) ? counted?.stat : nil
        let hasDetails = planText == nil && (arguments != nil || !diffs.isEmpty || patchText != nil || (!fileEdit && locations.count > 1))
        let id = approval["id"].string
        let rejecting = (id != nil && noteSending == id) || (id.map { model.controlsInFlight.contains(PhoneModel.approvalPath($0)) } ?? false)
        let offersNote = noteHarness.map { PhoneRejectionNote.offered(approval, harness: $0, mayType: model.canRun) } ?? false
        let noting = offersNote && note.isOpen(for: id)
        let carried = noting ? note.note(rejecting: id) : nil
        // A write whose result is unknown holds back the next one, the note's included, until it is settled.
        let uncertain = !model.pending.isEmpty || model.controlPending != .null
        let stopping = context.map { model.controlsInFlight.contains(PhoneModel.cancelPath($0.sessionId)) } ?? model.stoppingCurrent
        let stopContext = context ?? model.currentStopContext
        DrawerCard {
            HStack(spacing: 6) {
                Image(systemName: planText != nil ? "list.bullet.clipboard" : "shield").scaledFont(14)
                    .foregroundStyle(gate.riskClause == nil ? PhoneTheme.amberIcon : PhoneTheme.red)
                Text(planText != nil ? "确认执行计划" : "需要你允许").scaledFont(14, weight: .medium)
                    .foregroundStyle(gate.riskClause == nil ? PhoneTheme.amber : PhoneTheme.red)
                if total > 1 { Text("1/\(total)").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                Spacer()
                if hasDetails {
                    Button { withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { details.toggle() } } label: {
                        Label(details ? "收起详情" : "查看详情", systemImage: details ? "chevron.up" : "chevron.down")
                            .labelStyle(.iconOnly).font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(PhonePressStyle())
                }
            }
            if let planText {
                // Untrusted plan text from the Harness: links and images stay inert, as PC's PlanText does.
                BoundedScroll(limit: 280) {
                    MarkdownView(text: mark(planText), size: 15, inert: true, purpose: .document)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
            } else if let command {
                if let asker = approval["subagent"].string { Text("子 Agent \(PhoneConversation.visible(asker, preservingLayout: false))").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                Label("运行命令", systemImage: "terminal").font(PhoneTheme.body.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                // What is being allowed is never cut by the drawer: a command's tail is where it does its damage.
                BoundedScroll(limit: 124) {
                    ConversationText(text: mark(command.text), monospaced: true, size: 15).padding(10).frame(maxWidth: .infinity, alignment: .leading)
                }.background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                if command.grant == .outsideSandbox {
                    Label("Agent 请求在沙箱外运行", systemImage: "shield.lefthalf.filled").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).fixedSize(horizontal: false, vertical: true)
                } else if command.grant == .review {
                    if details {
                        Label("请核对权限请求", systemImage: "shield").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).fixedSize(horizontal: false, vertical: true)
                    } else {
                        Button { details = true } label: {
                            Label("核对权限请求", systemImage: "shield").font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink).frame(minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
                if let directory = command.directory {
                    BoundedScroll(limit: 54) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("工作目录").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).fixedSize()
                            Text(PhoneConversation.visible(directory, preservingLayout: false)).font(.system(.caption, design: .monospaced)).foregroundStyle(PhoneTheme.ink2)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else if fileEdit {
                if let asker = approval["subagent"].string { Text("子 Agent \(PhoneConversation.visible(asker, preservingLayout: false))").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                let newFile = paths.count == 1 && diffPaths == paths && diffs.count == 1 && diffs[0]["previous"].string == "none" && PhoneConversation.hasApprovalDiff(diffs[0])
                HStack(spacing: 6) {
                    Label(newFile ? "新建文件" : "修改文件", systemImage: newFile ? "doc.badge.plus" : "doc.text").font(PhoneTheme.body.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    Spacer(minLength: 6)
                    if let stat, stat.add > 0 || stat.del > 0 { DiffStatText(add: stat.add, del: stat.del) }
                }
                // The built-in writer also names the owning folder when the session spans several roots.
                if approval["toolName"].string == "write_file", let title = tool["title"].string, title.hasPrefix("写入「") {
                    BoundedScroll(limit: 54) { Text(mark(title)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).frame(maxWidth: .infinity, alignment: .leading) }
                } else {
                    BoundedScroll(limit: 110) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(paths, id: \.self) { path in
                                Text(PhoneConversation.visible(path, preservingLayout: false)).font(.system(.footnote, design: .monospaced)).foregroundStyle(PhoneTheme.ink2)
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    }.background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                }
            } else {
                BoundedScroll(limit: 124) { Text(mark(gate.heading)).font(.subheadline).foregroundStyle(PhoneTheme.ink).frame(maxWidth: .infinity, alignment: .leading) }
            }
            if let clause = gate.riskClause { Text(clause).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
            if gate.hidden { Label(PhoneConversation.hiddenNote, systemImage: "exclamationmark.triangle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).fixedSize(horizontal: false, vertical: true) }
            if details && hasDetails {
                BoundedScroll(limit: fileEdit || command != nil ? 156 : 220) {
                    VStack(alignment: .leading, spacing: 8) {
                        if !fileEdit && paths.count > 1 { ForEach(paths, id: \.self) { Text(mark($0)).font(.system(.caption, design: .monospaced)).foregroundStyle(PhoneTheme.ink2) } }
                        if let patchText, !patchText.isEmpty { argumentText(patchText) }
                        if !diffs.isEmpty {
                            ForEach(Array(diffs.enumerated()), id: \.offset) { _, diff in
                                if paths.count > 1, let path = diff["path"].string {
                                    Text(PhoneConversation.visible(path, preservingLayout: false)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                                }
                                if PhoneConversation.hasApprovalDiff(diff) {
                                    DiffPreview(diff: gate.hidden ? PhoneConversation.visibleDiff(diff) : diff)
                                } else if let text = diff["newText"].string {
                                    Text("无法比较完整差异").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                    argumentText(mark(text))
                                }
                            }
                        } else if let arguments {
                            argumentText(arguments)
                        }
                    }
                }
            }
            if !model.connected { Text("\(model.currentComputerName) 不在线，连上后可以处理").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            else {
                if !model.transportReady && !model.showsReconnectingBanner {
                    Text("正在恢复连接，连上后可以处理").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                if let line = gate.refusal { Text(line).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                if noting {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("拒绝说明").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            Spacer()
                            Button("取消") { if let open = note.approvalId { forgetNote(open) }; note.end() }.font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                                .frame(minHeight: 44).contentShape(Rectangle()).buttonStyle(.plain).disabled(rejecting)
                        }
                        ZStack(alignment: .topLeading) {
                            LocalTextEditor(text: $note.text, placeholder: "拒绝并说明改做什么…", maximumLines: 4, focused: $noteFocused)
                            if note.text.isEmpty { PromptHint(text: "拒绝并说明改做什么…") }
                        }
                        .padding(10).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control)).disabled(rejecting)
                        // Focus is refused in the update that inserts the editor, and while the 更多 menu is still closing.
                        .task {
                            try? await Task.sleep(for: .milliseconds(400))
                            noteFocused = true
                        }
                        if let problem = note.problem(for: id) { Text(problem).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                    }
                }
                if let emphasis, planText == nil, emphasis == .reject || gate.canAllow && !gate.hidden {
                    Label(emphasis == .reject ? "你在通知里选了拒绝，核对后点下方「拒绝」。" : "你在通知里选了批准，核对后点下方「\(gate.allowLabel)」。",
                          systemImage: "bell")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
                let actions = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                    : AnyLayout(HStackLayout(spacing: 8))
                actions {
                    let notable = offersNote && !noting && !uncertain
                    if !gate.more.isEmpty || notable, let id {
                        Menu {
                            if notable { Button("拒绝并说明…") { openNote(id, hidden: gate.hidden) } }
                            ForEach(gate.more) { choice in
                                Button(choice.label) { Task { await model.decide(id, option: choice.id, allows: choice.allows, context: context) } }
                                    .disabled(!model.transportReady || !model.pending.isEmpty)
                            }
                            if !gate.more.isEmpty {
                                Button("停止这一轮") { if let stopContext { stopTaps += 1; Task { await model.stop(context: stopContext) } } }
                                    .disabled(stopContext == nil || stopping || !model.transportReady)
                            }
                        } label: {
                            Label("更多审批选项", systemImage: "ellipsis").labelStyle(.iconOnly)
                                .font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                                .frame(width: 44, height: 44)
                                .overlay { Circle().strokeBorder(PhoneTheme.controlLine, lineWidth: PhoneSurface.border) }
                                .contentShape(Rectangle())
                        }.buttonStyle(PhonePressStyle()).disabled(rejecting || stopping || (!model.transportReady && !notable))
                    }
                    // A stop on its way answers this request too, so a rejection could only be told it came second.
                    let rejectLabel = rejecting ? "正在拒绝…" : planText != nil ? "继续规划" : carried != nil ? "拒绝并发送" : "拒绝"
                    let allowLabel = planText != nil ? "按计划执行" : gate.allowLabel
                    button(rejectLabel, prominent: emphasis == .reject && planText == nil) {
                        guard let id else { return }
                        // The note goes only while it is open for this approval and can go; otherwise this is a plain 拒绝.
                        if let carried {
                            noteSending = id
                            forgetNote(id)
                            Task { await model.reject(id, note: carried, context: context); if noteSending == id { noteSending = nil } }
                        } else {
                            Task { await model.reject(id, context: context) }
                        }
                    }.disabled(!model.transportReady || rejecting || stopping || (carried != nil && !model.pending.isEmpty))
                    if gate.canAllow {
                        // Marked characters keep allow unfilled even when the notification chose it.
                        button(allowLabel, prominent: !gate.hidden && (emphasis != .reject || planText != nil)) { if let id { Task { await model.allow(id, option: gate.allowOption, context: context) } } }
                            .accessibilityLabel(gate.riskClause.map { allowLabel + "，" + $0 } ?? allowLabel)
                            .disabled(!model.transportReady || stopping || !model.pending.isEmpty)
                    } else {
                        button(stopping ? "正在停止…" : "停止", prominent: false) {
                            if let stopContext { stopTaps += 1; Task { await model.stop(context: stopContext) } }
                        }.disabled(!model.transportReady || stopping || stopContext == nil)
                    }
                }.disabled(model.busy)
            }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: stopTaps)
        .task(id: diffValue) { counted = (diffValue, PhoneConversation.diffStat(tool, requireComplete: true)) }
        .task(id: id) { details = gate.hidden }
        .onChange(of: gate.hidden) { _, hidden in if hidden { details = true } }
        .onChange(of: id) { _, showing in note.follow(showing: showing, offered: offersNote); restoreNote(showing, offered: offersNote) }
        .onChange(of: offersNote) { _, offered in note.follow(showing: id, offered: offered); restoreNote(id, offered: offered) }
        .onChange(of: note) { _, next in keepNote(next) }
        .onAppear { restoreNote(id, offered: offersNote) }
        .onReceive(model.heldDrafts.adopted) { restoreNote(id, offered: offersNote) }
        #if LATCH_SCREENS
        .onAppear {
            if model.staged, ScreensStage.scene == "approval-note", offersNote, let id { openNote(id, hidden: gate.hidden); note.text = "改用 2.103，别动 Package.resolved" }
        }
        #endif
    }
    private func argumentText(_ text: String) -> some View {
        PagedConversationText(text: text, initial: .first)
    }
    private func button(_ title: String, prominent: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            // A long scope such as 「这个会话都允许这类操作」 wraps; a decision's words are never cut.
            Text(title).lineLimit(typeSize.isAccessibilitySize ? nil : 2).multilineTextAlignment(.center).minimumScaleFactor(1)
                .fixedSize(horizontal: false, vertical: true).padding(.vertical, 5).frame(maxWidth: .infinity)
        }.buttonStyle(PhoneActionStyle(prominent ? .primary : .secondary))
        // A card squeezed by large text keeps each decision's full height; the buttons never overlap.
        .fixedSize(horizontal: false, vertical: true)
    }
    /** A note written for this approval before, kept with the drafts, opens again as it was left. */
    private func restoreNote(_ id: String?, offered: Bool) {
        guard offered, let id, !note.isOpen(for: id), noteSending != id,
              let saved = model.heldDrafts.note(for: id), !saved.isEmpty else { return }
        note.begin(id); note.text = saved
    }
    /**
     * The open note's text waits with the drafts. Only 取消 and sending it take that copy away: the mode also closes while
     * offline or with the content withdrawn, and the note comes back once it is offered again.
     */
    private func keepNote(_ next: PhoneRejectionNote) {
        guard let open = next.approvalId else { return }
        model.heldDrafts.setNote(next.text, for: open, opening: model.heldDrafts.opening)
    }
    private func forgetNote(_ id: String) { model.heldDrafts.setNote("", for: id, opening: model.heldDrafts.opening) }
    /** 拒绝并说明…: an empty note of its own, focused once its editor is in place. */
    private func openNote(_ id: String, hidden: Bool) {
        note.begin(id)
        // Room for the note and the keyboard: what is being refused stays above it, its marked characters too.
        if !hidden { details = false }
        noteFocused = false
    }
}

struct QuestionDrawer: View {
    @EnvironmentObject private var model: PhoneModel
    let question: NativeJSON
    let sessionId: String
    let total: Int
    /** Who asks: the session's Harness, by the name the list shows. */
    let asker: String
    var work: PhoneWorkDecisionContext? = nil
    var room: PhoneDecisionContext? = nil
    /** About three lines of the prompt at any text size before it scrolls. */
    @ScaledMetric(relativeTo: .caption) private var promptLimit: CGFloat = 60
    @State private var page = 0
    @State private var choices: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]
    @State private var writing = false
    @State private var collapsed = false
    private var asyncReply: String? { question["asyncReply"].string }
    private var questionId: String? { question["id"].string }
    private var items: [NativeJSON] { question["questions"].array }
    private var mayEditAnswers: Bool {
        if asyncReply != nil { return model.canRun && !model.detailCached && !awaitingThisAnswer }
        return (work == nil && room == nil) || model.canRun
    }
    private var awaitingThisAnswer: Bool {
        if asyncReply != nil && question["state"].string == "answering" { return true }
        guard let questionId else { return false }
        return model.writesAwaitingConfirmation.contains { PhonePending.questionAnswerTarget($0)?.questionId == questionId }
    }
    var body: some View {
        if question["dispatch"] != .null {
            DrawerCard {
                AgentDispatchDrawer(question: question, sessionId: sessionId, work: work, room: room).id(question["id"].string)
            }
            .preference(key: VisibleQuestionSession.self, value: sessionId)
        } else { ordinary }
    }
    private var ordinary: some View {
        let item = items.indices.contains(page) ? items[page] : .null
        let id = item["id"].string ?? ""
        let canRespond = model.transportReady && model.pending.isEmpty && !awaitingThisAnswer && mayEditAnswers
            && !model.busy && question["state"].string == "pending" && model.canRun
        let submitLabel: String = {
            if awaitingThisAnswer { return "等待确认回答" }
            if !model.transportReady { return model.restoringTransport ? "重连后可提交" : "离线暂不可提交" }
            if !model.pending.isEmpty { return "先确认待处理提交" }
            if asyncReply == "new-turn" { return "发送并开始新一轮" }
            return "提交回答"
        }()
        return DrawerCard {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble").scaledFont(14).foregroundStyle(PhoneTheme.amberIcon)
                // The agent's words are untrusted: hidden characters (bidi controls among them) are drawn, never obeyed.
                Text(PhoneConversation.visible(asker) + " 想问你").foregroundStyle(PhoneTheme.amber).scaledFont(14, weight: .medium).lineLimit(1)
                if items.count > 1 { Text("\(page + 1)/\(items.count)").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                Spacer()
                if page > 0 && !collapsed {
                    Button { writing = false; page -= 1; persistDraft() } label: {
                        Label("上一题", systemImage: "chevron.backward").labelStyle(.iconOnly)
                            .font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                if asyncReply != nil {
                    Button { collapsed.toggle(); persistDraft() } label: {
                        Label(collapsed ? "展开提问" : "收起提问", systemImage: collapsed ? "chevron.down" : "chevron.up")
                            .labelStyle(.iconOnly).font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
            if collapsed && asyncReply != nil {
                Text(PhoneConversation.visible(item["label"].string ?? "")).font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.ink2).lineLimit(1)
            } else {
                if asyncReply != nil && awaitingThisAnswer {
                    Text("正在确认回答是否送达。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                } else if let asyncReply {
                    Text(asyncReply == "new-turn" ? "本轮已结束，提交回答将开始新一轮。" : "仍在执行，提交回答会追加到本轮。")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                } else if question["nonBlocking"].bool {
                    Text("不影响当前执行，Agent 可随时撤回提问").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                if let prompt = question["prompt"].string, !prompt.isEmpty, prompt != item["label"].string, page == 0 {
                    CappedScroll(limit: promptLimit) {
                        Text(PhoneConversation.visible(prompt)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                }
                BoundedScroll(limit: 280) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(PhoneConversation.visible(item["label"].string ?? "") + (item["optional"].bool ? "（选填）" : ""))
                            .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                        if !item["options"].array.isEmpty && PhoneQuestionField.hint(item) != nil { limitLine(item) }
                        ForEach(item["options"].array, id: \.id) { option in optionRow(option, question: item).disabled(!mayEditAnswers) }
                        if mayEditAnswers && item["input"].string != "options" { textAnswer(item, id: id) }
                        else if asyncReply != nil && awaitingThisAnswer, let text = other[id], !text.isEmpty {
                            Text(PhoneConversation.visible(text)).font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                        }
                    }
                }
                // Two cards may name their questions alike; a field keeps the keyboard it was made with.
                .id([questionId ?? "", id])
                if !model.connected && !model.showsReconnectingBanner {
                    Text("\(model.currentComputerName) 不在线，已选内容会保留，连上后可提交").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                } else if !mayEditAnswers && !awaitingThisAnswer {
                    Text(model.detailCached ? "会话同步后可以回答" : "回答需要运行权限").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack {
                    if question["canDecline"].bool && mayEditAnswers {
                        Button("整组不回答") { answer(decline: true) }.buttonStyle(PhoneActionStyle(.secondary))
                            .disabled(!canRespond)
                    }
                    Spacer()
                    if page < items.count - 1 {
                        Button(item["optional"].bool && (choices[id] ?? []).isEmpty && (other[id] ?? "").isEmpty ? "跳过" : "下一题") {
                            writing = false; page += 1; persistDraft()
                        }.buttonStyle(PhoneActionStyle(.secondary))
                            .disabled(mayEditAnswers && !answered(item))
                    } else if mayEditAnswers || awaitingThisAnswer {
                        Button(submitLabel) { answer() }.buttonStyle(PhoneActionStyle(.primary))
                            .disabled(!canRespond || PhoneQuestionField.submission(question, choices: choices, other: other, decline: false) == nil)
                    }
                }
            }
        }
        .preference(key: VisibleQuestionSession.self, value: sessionId)
        .onAppear { restoreDraft(for: questionId) }
        .onChange(of: questionId) { _, next in restoreDraft(for: next) }
    }
    private var asyncSession: String? { asyncReply == nil ? nil : sessionId }
    private func restoreDraft(for id: String?) {
        guard let id, let saved = model.questionDrafts[id], saved.asyncSession == asyncSession else {
            page = 0; writing = false; collapsed = false
            (choices, other) = PhoneQuestionField.opening(question)
            return
        }
        page = items.indices.contains(saved.page) ? saved.page : 0
        choices = saved.choices
        other = saved.other
        writing = saved.writing
        collapsed = saved.collapsed
    }
    private func persistDraft() {
        guard let questionId else { return }
        if asyncReply != nil {
            guard model.hasContentWindow, model.hasScope("run"), model.sessionId == sessionId || room != nil || work != nil else { return }
        }
        model.questionDrafts[questionId] = PhoneQuestionDraft(asyncSession: asyncSession, page: page, choices: choices, other: other, writing: writing, collapsed: collapsed)
    }
    private func optionRow(_ option: NativeJSON, question item: NativeJSON) -> some View {
        let id = item["id"].string ?? "", optionId = option["id"].string ?? "", on = choices[id]?.contains(optionId) == true
        return Button {
            var value = choices[id] ?? []
            if on { value.remove(optionId) } else { if !item["multiple"].bool { value.removeAll() }; value.insert(optionId) }
            choices[id] = value
            if !value.isEmpty && !item["multiple"].bool && item["input"].string != "note" {
                other[id] = nil
                writing = false
                if asyncReply != nil && page < items.count - 1 { page += 1 }
            }
            persistDraft()
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: on ? "checkmark.circle.fill" : "circle").foregroundStyle(on ? PhoneTheme.accent : PhoneTheme.faint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(PhoneConversation.visible(option["label"].string ?? "")).font(.subheadline).foregroundStyle(PhoneTheme.ink)
                    if let description = option["description"].string { Text(PhoneConversation.visible(description)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                }
                Spacer(minLength: 0)
            }.padding(.vertical, 6).frame(minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
    }
    @ViewBuilder private func textAnswer(_ item: NativeJSON, id: String) -> some View {
        let note = item["input"].string == "note" && !(choices[id] ?? []).isEmpty
        let label = note ? "补充说明" : item["options"].array.isEmpty ? "你的回答" : "其他答案"
        if writing || item["options"].array.isEmpty || other[id] != nil {
            let kind = PhoneQuestionField.kind(item)
            HStack(spacing: 0) {
                LocalTextEditor(text: Binding(get: { other[id] ?? "" }, set: { text in
                    other[id] = text
                    if !text.isEmpty && !item["multiple"].bool && item["input"].string != "note" { choices[id] = nil }
                    persistDraft()
                }), placeholder: label, keyboard: keyboard(kind))
                    .accessibilityLabel(label)
                    .padding(10)
                if kind == .date || kind == .dateTime {
                    QuestionDateButton(text: other[id] ?? "", kind: kind) { other[id] = $0; persistDraft() }
                }
            }
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            // Beside options the line of limits stands over them.
            if item["options"].array.isEmpty || PhoneQuestionField.hint(item) == nil { limitLine(item) }
        } else {
            Button { writing = true; persistDraft() } label: {
                Label(note ? "补充说明" : "填写其他答案", systemImage: "square.and.pencil")
                    .font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                    .frame(minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
    }
    /** The limits of a question and what is wrong with the answer take turns in one line, so nothing moves while typing. */
    @ViewBuilder private func limitLine(_ item: NativeJSON) -> some View {
        let problem = problem(item)
        if let words = problem ?? PhoneQuestionField.hint(item) {
            Text(words).font(PhoneTheme.caption).monospacedDigit().foregroundStyle(problem == nil ? PhoneTheme.muted : PhoneTheme.red)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
    private func problem(_ item: NativeJSON) -> String? {
        guard let id = item["id"].string else { return nil }
        return PhoneQuestionField.problem(item, chosen: choices[id]?.count ?? 0, text: other[id] ?? "")
    }
    private func keyboard(_ kind: PhoneQuestionField.Kind) -> UIKeyboardType {
        switch kind {
        case .words: .default
        case .email: .emailAddress
        case .uri: .URL
        // The number pads have no minus, exponent or colon.
        case .number, .date, .dateTime: .numbersAndPunctuation
        }
    }
    private func answered(_ item: NativeJSON) -> Bool {
        guard let id = item["id"].string else { return false }
        let text = (other[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if problem(item) != nil { return false }
        return item["optional"].bool || !(choices[id] ?? []).isEmpty || !text.isEmpty
    }
    private func answer(decline: Bool = false) {
        guard let id = questionId, let payload = PhoneQuestionField.submission(question, choices: choices, other: other, decline: decline) else { return }
        Task { await model.mutate(.post, path: "/link/api/tasks/\(sessionId)/questions/\(id)/answer", fields: payload, context: room ?? work?.decision(in: model)) }
    }
}

/** Picks the day or moment a question asks for and writes it into the field beside it. */
private struct QuestionDateButton: View {
    let text: String
    let kind: PhoneQuestionField.Kind
    let write: (String) -> Void
    @State private var shown = false

    var body: some View {
        Button {
            // The picker opens on today, and a press on a day already chosen reports nothing.
            if PhoneQuestionField.date(text, kind: kind) == nil { write(PhoneQuestionField.text(.now, kind: kind)) }
            shown = true
        } label: {
            Label("选日期", systemImage: "calendar").labelStyle(.iconOnly).font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $shown, arrowEdge: .bottom) {
            DatePicker("", selection: Binding(get: { PhoneQuestionField.date(text, kind: kind) ?? .now },
                                              set: { write(PhoneQuestionField.text($0, kind: kind)) }),
                       displayedComponents: kind == .date ? [.date] : [.date, .hourAndMinute])
                .datePickerStyle(.graphical).labelsHidden()
                .environment(\.calendar, Calendar(identifier: .gregorian))
                .frame(width: 320).padding(12)
                .presentationCompactAdaptation(.popover)
        }
    }
}

/** Compact capsule badge for attachment counts, avoiding SwiftUI Label's oversized icon spacing. */
struct AttachmentCountPill: View {
    let count: Int
    var emphasized = false

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "paperclip")
                .scaledFont(10, weight: .semibold, relativeTo: .caption2)
                .accessibilityHidden(true)
            Text("\(count) 个附件")
                .font(.caption2.weight(.medium))
                .monospacedDigit()
                .lineLimit(1)
        }
        .phoneMark(emphasized ? PhoneTheme.ink2 : nil)
        .fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(count) 个附件")
    }
}

/** The Host owns the queue; a move submits the complete order the person saw. */
struct QueueChips: View {
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let items: [NativeJSON]
    let sessionId: String
    let canSend: Bool
    @State private var editing: PhoneQueueEdit?
    @State private var expanded = false
    @State private var feedback: String?
    @State private var confirmClearKey: String?
    /** The item whose own request stops the run, which keeps its button meanwhile; and one that did not go after all. */
    @State private var interrupting: (id: String, action: PhoneQueueDelivery)?
    @State private var unsent: (id: String, words: String)?
    @ScaledMetric(relativeTo: .footnote) private var rowHeight: CGFloat = 56
    private var minimumRowHeight: CGFloat { max(48, rowHeight) }
    private var order: [String] { items.compactMap { $0["id"].string } }
    /** One that waits for its time stands last and takes no part in the order. */
    private var ordered: [NativeJSON] { items.filter { $0["sendAt"] == .null } }
    private var control: Bool { model.snapshot["catalog"]["features"]["queueControl"].bool }
    private var supportsResume: Bool { model.snapshot["catalog"]["features"]["queueResume"].bool }
    private var canAct: Bool {
        model.canRun && model.hasContentWindow && model.transportReady && !model.detailCached
            && model.sessionId == sessionId && model.detail["summary"]["id"].string == sessionId
    }
    private var canOrder: Bool {
        canAct && canSend && control && ordered.count > 1 && ordered.allSatisfy { $0["delivery"] == .null }
    }
    private var activeSummary: NativeJSON { model.currentSummary != .null ? model.currentSummary : model.detail["summary"] }
    private var running: Bool {
        PhoneSessionMenu.active(activeSummary) || PhoneSessionMenu.active(model.detail["summary"]) || !model.detail["approvals"].array.isEmpty
    }
    private var activeRun: String? { PhoneFollowUp.attachmentSteerRun(summary: activeSummary, detail: model.detail) }
    private var resumeRunId: String? { PhoneQueueControl.activeRunId(detail: model.detail, summary: activeSummary) }
    private var revision: UInt64 { items.first?["orderRevision"].integer ?? 0 }
    private var clearKey: String { "\(revision):\(order.joined(separator: ","))" }
    private struct QueueAnalysis {
        var allFreeOfDelivery = true
        var hasSteerUnknown = false
        var hasSending = false
        var hasWaitingFree = false
        var parkedTotal = 0
        var firstParkedReason: String?
        var uncertainHead: NativeJSON?
        var droppedItems: [NativeJSON] = []
        var resumableItems: [NativeJSON] = []
        var notice: Notice?

        init(items: [NativeJSON]) {
            var hasUnknownNotice = false
            var prefixOpen = true
            var rawResumable: [NativeJSON] = []
            for (index, item) in items.enumerated() {
                let delivery = item["delivery"].string
                let state = item["state"].string
                if let delivery {
                    allFreeOfDelivery = false
                    if delivery == "sending" { hasSending = true }
                    if delivery == "steer-unknown" {
                        hasSteerUnknown = true
                        hasUnknownNotice = true
                    } else if delivery == "uncertain" {
                        hasUnknownNotice = true
                        if index == 0 { uncertainHead = item }
                    }
                    prefixOpen = false
                } else if state == "dropped" {
                    droppedItems.append(item)
                    prefixOpen = false
                } else if state == "waiting" {
                    hasWaitingFree = true
                } else if state == "parked" {
                    parkedTotal += 1
                    if firstParkedReason == nil { firstParkedReason = item["reason"].string }
                    if prefixOpen { rawResumable.append(item) }
                }
            }
            resumableItems = (allFreeOfDelivery && !hasSteerUnknown && droppedItems.isEmpty) ? rawResumable : []
            if hasUnknownNotice { notice = .unknown }
            else if !droppedItems.isEmpty { notice = .dropped }
            else if parkedTotal > 0 { notice = .paused }
        }
    }
    private var analysis: QueueAnalysis { QueueAnalysis(items: items) }
    private var hasSteerUnknown: Bool { analysis.hasSteerUnknown }
    private var uncertainHead: NativeJSON? { analysis.uncertainHead }
    private var droppedItems: [NativeJSON] { analysis.droppedItems }
    private var resumableItems: [NativeJSON] { analysis.resumableItems }
    private var canConfirm: Bool {
        let state = analysis
        guard canAct && canSend && supportsResume && !model.stoppingCurrent, !state.resumableItems.isEmpty else { return false }
        if running { return resumeRunId != nil }
        return model.detail["approvals"].array.isEmpty
    }
    private var sharedPauseRaw: String? {
        let state = analysis
        return state.resumableItems.first?["reason"].string ?? state.firstParkedReason
    }
    private static func trimConfirmSuffix(_ reason: String?) -> String? {
        guard let reason, !reason.isEmpty, reason != "发送第一条后，后续消息将依次发送" else { return nil }
        let suffixes = [
            "，请确认后继续发送", "，请核对后继续发送", "，请确认后发送", ", 请确认后发送", "，请检查后发送",
            "，请确认队列", "，请核对队列", "，请检查队列",
            "请确认后继续发送", "请核对后继续发送", "请确认后发送", "请检查后发送", "请确认队列", "请核对队列", "请检查队列",
        ]
        var text = reason
        for suffix in suffixes where text.hasSuffix(suffix) {
            text = String(text.dropLast(suffix.count))
            break
        }
        let cleaned = text.trimmingCharacters(in: CharacterSet(charactersIn: " ，,。.\n\t"))
        return cleaned.isEmpty ? nil : cleaned
    }
    private var barSummary: String? {
        let state = analysis
        if state.hasSteerUnknown { return "追加结果未确认，请核对会话记录并移除后再继续。" }
        if state.uncertainHead != nil { return "第 1 条发送结果未确认，请核对会话记录后再重试或移除。" }
        if !state.droppedItems.isEmpty {
            if state.droppedItems.count == items.count {
                return "全部排队消息因权限或配置变化无法发送。"
            }
            return state.parkedTotal > 0
                ? "有 \(state.droppedItems.count) 条失效消息阻塞队列，移除后可确认恢复。"
                : "有 \(state.droppedItems.count) 条失效消息阻塞队列，移除后恢复正常排队。"
        }
        if !state.resumableItems.isEmpty {
            let raw = state.resumableItems.first?["reason"].string ?? state.firstParkedReason
            let cause = Self.trimConfirmSuffix(raw).map(PhoneConversation.visible)
            let prefix = cause.map { "\($0) · " } ?? ""
            if canConfirm {
                if running {
                    return prefix + (state.resumableItems.count > 1 ? "确认后恢复排队，本轮完成将依次自动发送" : "确认后恢复排队，本轮完成将自动发送")
                }
                return prefix + (state.resumableItems.count > 1 ? "确认后恢复排队，下一轮完成将依次自动发送" : "确认后恢复排队，下一轮完成将自动发送")
            }
            if canAct && canSend && !supportsResume {
                return "当前电脑暂不支持直接恢复排队，请等空闲时手动发送或更新应用。"
            }
            return cause ?? raw.map(PhoneConversation.visible) ?? "排队已暂停"
        }
        return nil
    }
    private var confirmLabel: String {
        let count = analysis.resumableItems.count
        return count == 1 ? "确认恢复" : "确认全部恢复 (\(count))"
    }
    private enum Notice: String {
        case unknown = "发送结果待确认", dropped = "未发送", paused = "已暂停"
        var tint: Color { self == .dropped ? PhoneTheme.red : PhoneTheme.amber }
    }
    private var notice: Notice? { analysis.notice }
    private var steerHint: String? {
        guard running, !model.stoppingCurrent else { return nil }
        if control && model.detail["steer"].bool && activeRun != nil { return nil }
        if items.contains(where: { if case .interrupt? = delivery(for: $0) { true } else { false } }) { return nil }
        return "本轮暂不能从队列引导"
    }
    private var writing: Bool { model.busy || !model.pending.isEmpty }
    private var working: Bool {
        guard let id = model.submittingRequestId else { return false }
        return model.pending.contains {
            $0.requestId == id && $0.path.hasPrefix("/link/api/tasks/\(sessionId)/queue") && PhoneQueueControl($0) != nil
        }
    }
    private func editable(_ item: NativeJSON) -> Bool { canAct && canSend && item["state"].string != "dropped" && item["delivery"] == .null }
    private func delivery(for item: NativeJSON) -> PhoneQueueDelivery? {
        guard canAct && canSend else { return nil }
        return PhoneQueueDelivery(
            item: item,
            detail: model.detail,
            summary: activeSummary,
            control: control,
            stopping: model.stoppingCurrent,
            resumeSupported: supportsResume,
            interrupts: model.snapshot["catalog"]["features"]["queueInterrupt"].bool
        )
    }
    var body: some View {
        let alert = notice
        let border = alert?.tint.opacity(colorScheme == .dark ? 0.36 : 0.30) ?? PhoneTheme.line
        VStack(alignment: .leading, spacing: 0) {
            disclosure(alert)
            if expanded {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                if let feedback, !items.contains(where: { $0["reason"].string == feedback }) {
                    Text(feedback).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12).padding(.top, 8)
                }
                if let barSummary {
                    queueActionBar(summary: barSummary)
                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                }
                queueRows
                if barSummary == nil && canAct && supportsResume && items.count > 1 {
                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                    queueClearFooter
                }
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(border, lineWidth: PhoneSurface.border).allowsHitTesting(false))
        #if LATCH_SCREENS
        .onGeometryChange(for: CGSize.self) { $0.size } action: { if model.staged { ScreensStage.queueSize = $0 } }
        #endif
        .padding(.horizontal, 12)
        .sheet(item: $editing) { edit in
            QueueEditor(itemId: edit.id, sessionId: sessionId, canSend: canSend)
        }
        .onChange(of: model.contentGeneration) { _, _ in editing = nil; feedback = nil; unsent = nil; confirmClearKey = nil }
        .onChange(of: model.selectedHost?.id) { _, _ in editing = nil; feedback = nil; confirmClearKey = nil; expanded = false }
        .task(id: feedback) {
            guard feedback != nil, !voiceOver else { return }
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { feedback = nil }
        }
    }

    private func disclosure(_ alert: Notice?) -> some View {
        let sending = items.contains { $0["delivery"].string == "sending" }
        let idleWaiting = !running && alert == nil && !sending && !working
            && items.contains { $0["state"].string == "waiting" && $0["delivery"] == .null }
        let due = items.lazy.compactMap { PhoneQueueControl.due($0, now: model.hostNow()) }.first
        let progress = working ? "正在更新" : (sending ? "正在发送" : due ?? (idleWaiting ? "下一轮后发送" : nil))
        return Button {
            if expanded { feedback = nil; confirmClearKey = nil }
            let approving = !model.detail["approvals"].array.isEmpty
            withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion || approving)) { expanded.toggle() }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "list.bullet")
                    .font(PhoneIcon.leading)
                    .foregroundStyle(PhoneTheme.muted)
                    .accessibilityHidden(true)
                Text("接下来")
                    .font(PhoneTheme.caption.weight(.semibold))
                    .foregroundStyle(PhoneTheme.ink2)
                Text("\(items.count)")
                    .monospacedDigit()
                    .phoneMark()
                    .fixedSize()
                Spacer(minLength: 4)
                if let alert {
                    Label(alert.rawValue, systemImage: "exclamationmark.circle.fill")
                        .font(PhoneTheme.caption.weight(.medium)).foregroundStyle(alert.tint)
                } else if let progress {
                    Text(progress).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                } else if expanded, let steerHint {
                    Text(steerHint).font(.caption2).foregroundStyle(PhoneTheme.muted)
                } else if expanded, items.count > 3 {
                    Text("上下滑动查看全部").font(.caption2).foregroundStyle(PhoneTheme.muted)
                }
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                    .frame(width: 18).accessibilityHidden(true)
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        #if LATCH_SCREENS
        .buttonStyle(ScreensStage.QueueButtonProbe())
        #endif
        .buttonStyle(PhonePressStyle(scale: 0.99))
        .accessibilityLabel("接下来，\(items.count) 条排队消息" + ((alert?.rawValue ?? progress).map { "，" + $0 } ?? ""))
        .accessibilityValue(expanded ? "已展开" : "已收起")
        .accessibilityHint(expanded ? "收起排队列表" : "展开查看排队消息")
        .accessibilityIdentifier("queue.toggle")
    }

    private var queueRows: some View {
        let base = ordered.compactMap { $0["id"].string }, rev = revision
        let reorderable = canOrder && base.count == ordered.count
        let hasBar = barSummary != nil
        let resumableIds = Set(resumableItems.compactMap { $0["id"].string })
        let sharedReason = sharedPauseRaw
        return BoundedScroll(limit: min(184, 3 * minimumRowHeight + 1)) {
            LazyVStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if let id = item["id"].string {
                        row(
                            item,
                            id: id,
                            index: index,
                            base: base,
                            revision: rev,
                            reorderable: reorderable && item["sendAt"] == .null,
                            hasBar: hasBar,
                            resumableIds: resumableIds,
                            sharedReason: sharedReason
                        )
                        if index + 1 < items.count {
                            Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider).padding(.leading, 42)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func row(
        _ item: NativeJSON,
        id: String,
        index: Int,
        base: [String],
        revision: UInt64,
        reorderable: Bool,
        hasBar: Bool,
        resumableIds: Set<String>,
        sharedReason: String?
    ) -> some View {
        let delivery = item["delivery"].string, state = item["state"].string
        let caption = item["text"].string ?? ""
        let preview = String(caption.prefix(240))
        let attachments = item["attachmentCount"].integer ?? 0
        let action = interrupting?.id == id ? interrupting?.action : self.delivery(for: item)
        let previous = index > 0 ? items[index - 1] : .null
        let rawReason = item["reason"].string
        let coveredByBar = hasBar && resumableIds.contains(id)
            && (rawReason == nil || rawReason == sharedReason || rawReason == "发送第一条后，后续消息将依次发送")
        let repeated = !coveredByBar && state == "parked" && delivery == nil && previous["state"].string == state
            && previous["delivery"] == .null && previous["reason"] == item["reason"]
        let due = PhoneQueueControl.due(item, now: model.hostNow())
        let warningText: String? = if let due {
            due
        } else if let unsent, unsent.id == id {
            unsent.words
        } else if coveredByBar || repeated {
            nil
        } else if let reason = rawReason, !reason.isEmpty {
            PhoneConversation.visible(reason)
        } else if items.count > 1 && state == "parked" {
            "已暂停"
        } else if items.count > 1 && state == "dropped" {
            "未发送"
        } else {
            nil
        }
        HStack(alignment: .center, spacing: 10) {
            Text("\(index + 1)")
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(PhoneTheme.muted)
                .frame(width: 22, height: 22)
                .background(PhoneTheme.sunken, in: Circle())
                .overlay(Circle().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                if !caption.isEmpty || item["textClipped"].bool {
                    Text(PhoneConversation.visible(preview) + (preview != caption || item["textClipped"].bool ? "…" : ""))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.ink)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .lineLimit(attachments > 0 || warningText != nil ? 1 : 2)
                }
                if attachments > 0 || warningText != nil {
                    HStack(spacing: 6) {
                        if attachments > 0 {
                            AttachmentCountPill(count: Int(attachments), emphasized: caption.isEmpty)
                        }
                        if let warningText {
                            Text(warningText)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(due != nil ? PhoneTheme.muted : state == "dropped" ? PhoneTheme.red : PhoneTheme.amber)
                                .lineLimit(state == "parked" || unsent?.id == id ? 2 : 1)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
            .accessibilityElement(children: .combine)
            .accessibilityHint(repeated ? PhoneConversation.visible(item["reason"].string ?? "已暂停") : "")
            if canAct {
                HStack(spacing: 2) {
                    if let action {
                        Button(action.label) { deliver(action, id: id) }
                            .buttonStyle(PhoneChipStyle())
                            .disabled(writing)
                            .accessibilityLabel(action.label)
                            .accessibilityHint(action.hint)
                            .accessibilityIdentifier("queue.\(action.identifier).\(id)")
                    }
                    Menu {
                        if let action {
                            switch action {
                            case .steer:
                                Button("引导本轮", systemImage: "arrow.up") { deliver(action, id: id) }
                            case .interrupt:
                                Button("打断并发送", systemImage: "arrow.up") { deliver(action, id: id) }
                            case .send:
                                Button("立即发送", systemImage: "paperplane") { deliver(action, id: id) }
                            case .retry:
                                Button("重试发送", systemImage: "arrow.clockwise") { deliver(action, id: id) }
                            }
                        }
                        if reorderable {
                            if index > 0 { Button("上移", systemImage: "arrow.up") { shift(index, by: -1, base: base, revision: revision) } }
                            if index + 1 < base.count { Button("下移", systemImage: "arrow.down") { shift(index, by: 1, base: base, revision: revision) } }
                        }
                        if editable(item), let edit = PhoneQueueEdit(session: sessionId, item: item) {
                            Button("编辑", systemImage: "pencil") { editing = edit }
                        }
                        Button("移除", systemImage: "trash", role: .destructive) {
                            submit { try NativePendingWrite(method: .delete, path: "/link/api/tasks/\(sessionId)/queue/\(id)", fields: [:]) }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(PhoneIcon.action)
                            .foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(writing)
                    .accessibilityLabel("排队消息操作")
                }
            }
        }
        .padding(.leading, 12).padding(.trailing, 4)
        .frame(minHeight: minimumRowHeight)
    }

    private func deliver(_ action: PhoneQueueDelivery, id: String) {
        let generation = model.contentGeneration
        func current() -> PhoneQueueEdit? {
            guard model.contentGeneration == generation,
                  let row = model.detail["queue"].array.first(where: { $0["id"].string == id }),
                  delivery(for: row) == action else { return nil }
            return PhoneQueueEdit(session: sessionId, item: row)
        }
        Task {
            guard !writing, var row = current() else { return }
            feedback = nil; unsent = nil
            if case .interrupt = action { interrupting = (id, action) }
            defer { interrupting = nil }
            do {
                for attempt in 0...1 {
                    let request = try action.request(session: sessionId, row: row)
                    var changed = false, unsettled = false
                    var issue: String?
                    let done = await model.submit(request, whileCurrent: {
                        current() != nil && model.pending.isEmpty
                    }, queueIssue: { message, code in
                        changed = code == "queue-content-changed"; unsettled = code == "queue-run-unsettled"
                        issue = message
                    })
                    guard !done, model.contentGeneration == generation, model.sessionId == sessionId else { return }
                    // Only a definitive pre-delivery rejection can follow a concurrent edit. Never
                    // recreate a pending request, cross turns, or turn a steer into a send.
                    guard attempt == 0, changed, action != .retry, !writing, let next = current(),
                          next.contentRevision > row.contentRevision else {
                        if let issue, unsettled { unsent = (id, issue) } else { feedback = issue }
                        return
                    }
                    row = next
                }
            } catch { model.report(error) }
        }
    }

    @ViewBuilder private func queueActionBar(summary: String) -> some View {
        let confirming = confirmClearKey == clearKey
        let hasUnknown = items.contains { ["uncertain", "steer-unknown", "sending"].contains($0["delivery"].string ?? "") }
        let isError = !droppedItems.isEmpty && !hasSteerUnknown && uncertainHead == nil
        VStack(alignment: .leading, spacing: 8) {
            if confirming {
                HStack(spacing: 8) {
                    Text(hasUnknown ? "确认清空全部 \(items.count) 条（含未确认项）？" : "确认清空全部 \(items.count) 条排队消息？")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.ink2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("取消") { confirmClearKey = nil }
                        .buttonStyle(PhoneChipStyle())
                        .disabled(writing)
                    Button("确认清空") { clearQueue(scope: "all", targets: items) }
                        .buttonStyle(PhoneChipStyle())
                        .foregroundStyle(PhoneTheme.red)
                        .disabled(writing)
                        .accessibilityIdentifier("queue.clear.confirm")
                }
            } else {
                HStack(alignment: .center, spacing: 8) {
                    Text(summary)
                        .font(PhoneTheme.caption)
                        .foregroundStyle(isError ? PhoneTheme.red : PhoneTheme.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if canConfirm {
                        Button(confirmLabel) { resumeQueue() }
                            .buttonStyle(PhoneChipStyle())
                            .disabled(writing)
                            .accessibilityIdentifier("queue.resume")
                    }
                    if canAct && supportsResume && !droppedItems.isEmpty {
                        Button(droppedItems.count == 1 ? "移除失效项" : "移除 \(droppedItems.count) 条失效项") {
                            clearQueue(scope: "dropped", targets: droppedItems)
                        }
                        .buttonStyle(PhoneChipStyle())
                        .disabled(writing)
                        .accessibilityIdentifier("queue.clear.dropped")
                    }
                    if canAct && supportsResume && items.count > 1 && droppedItems.count < items.count {
                        Button("清空") { confirmClearKey = clearKey }
                            .buttonStyle(PhoneChipStyle())
                            .disabled(writing)
                            .accessibilityIdentifier("queue.clear")
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    @ViewBuilder private var queueClearFooter: some View {
        let confirming = confirmClearKey == clearKey
        HStack(spacing: 8) {
            if confirming {
                Text("确认清空全部 \(items.count) 条排队消息？")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.ink2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("取消") { confirmClearKey = nil }
                    .buttonStyle(PhoneChipStyle())
                    .disabled(writing)
                Button("确认清空") { clearQueue(scope: "all", targets: items) }
                    .buttonStyle(PhoneChipStyle())
                    .foregroundStyle(PhoneTheme.red)
                    .disabled(writing)
                    .accessibilityIdentifier("queue.clear.confirm")
            } else {
                Spacer(minLength: 4)
                Button("清空队列") { confirmClearKey = clearKey }
                    .buttonStyle(PhoneChipStyle())
                    .disabled(writing)
                    .accessibilityIdentifier("queue.clear")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    private func resumeQueue() {
        guard canConfirm, !writing, supportsResume else { return }
        let entries = resumableItems.compactMap { row -> (id: String, contentRevision: UInt64)? in
            guard let id = row["id"].string else { return nil }
            return (id: id, contentRevision: row["contentRevision"].integer ?? 0)
        }
        guard !entries.isEmpty else { return }
        confirmClearKey = nil
        let run = running ? resumeRunId : nil
        let rev = revision
        submit {
            try PhoneQueueControl.resume(session: sessionId, orderRevision: rev, items: entries, mode: "arm", runId: run)
        }
    }

    private func clearQueue(scope: String, targets: [NativeJSON]) {
        guard canAct, supportsResume, !writing else { return }
        let ids = targets.compactMap { $0["id"].string }
        guard !ids.isEmpty else { return }
        let rev = revision
        confirmClearKey = nil
        submit { try PhoneQueueControl.clear(session: sessionId, orderRevision: rev, scope: scope, ids: ids) }
    }

    private func shift(_ index: Int, by offset: Int, base: [String], revision: UInt64) {
        var next = base
        next.swapAt(index, index + offset)
        move(base: base, next: next, revision: revision)
    }
    private func move(base: [String], next: [String], revision: UInt64) {
        guard canOrder, !writing, next != base else { return }
        submit { try PhoneQueueControl.reorder(session: sessionId, revision: revision, base: base, order: next) }
    }
    private func submit(_ make: @escaping () throws -> NativePendingWrite) {
        let generation = model.contentGeneration
        Task {
            guard model.contentGeneration == generation, model.sessionId == sessionId, canAct else { return }
            guard !writing else { return }
            feedback = nil
            do {
                let request = try make()
                await model.submit(request, whileCurrent: {
                    canAct && model.contentGeneration == generation && model.pending.isEmpty
                }, queueIssue: { message, _ in feedback = message })
            } catch { model.report(error) }
        }
    }
}

private extension PhoneQueueDelivery {
    var label: String {
        switch self { case .steer: "引导"; case .interrupt: "打断并发送"; case .send: "发送"; case .retry: "重试" }
    }
    var identifier: String {
        switch self { case .steer: "steer"; case .interrupt: "interrupt"; case .send: "send"; case .retry: "retry" }
    }
    var hint: String {
        switch self {
        case .steer: "追加到正在运行的这一轮"
        case .interrupt: "停止正在运行的这一轮，然后发送这条消息"
        case .send: "现在发送这条消息，其余的继续排队"
        case .retry: "重试上次发送"
        }
    }
}

private struct QueueEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let itemId: String
    let sessionId: String
    let canSend: Bool
    @State private var text = ""
    @State private var original: String?
    @State private var revision: UInt64?
    @State private var problem: String?
    @State private var loading = false

    private var modified: Bool {
        guard let original else { return false }
        return !text.utf8.elementsEqual(original.utf8)
    }

    private var latest: PhoneQueueEdit? {
        guard model.sessionId == sessionId, model.detail["summary"]["id"].string == sessionId,
              model.hasContentWindow, canSend, model.canRun, !model.detailCached,
              let item = model.detail["queue"].array.first(where: { $0["id"].string == itemId }),
              item["delivery"] == .null, item["state"].string != "dropped" else { return nil }
        return PhoneQueueEdit(session: sessionId, item: item)
    }

    var body: some View {
        let edit = latest
        let issue = PhoneConversation.promptLengthIssue(text)
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                if let edit {
                    if original != nil {
                        if modified, revision != edit.contentRevision {
                            Text("其他设备也修改了这条消息。保存会替换最新文字，保留最新附件。")
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                        }
                        LocalTextEditor(text: $text, placeholder: "编辑待发送内容", maximumLines: nil)
                        if edit.attachmentCount > 0 {
                            Label("保留现有的 \(edit.attachmentCount) 个附件", systemImage: "paperclip")
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        }
                        if let issue { Text(issue).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                    } else if loading || problem == nil {
                        ProgressView("正在读取完整内容…")
                    }
                    if let problem, !loading {
                        Text(problem).font(.subheadline).foregroundStyle(PhoneTheme.amber)
                        if original == nil {
                            Button("重新读取") { Task { await load(edit) } }
                                .buttonStyle(PhoneActionStyle(.secondary))
                                .disabled(!model.transportReady)
                        }
                    }
                } else if model.detailCached || model.busy {
                    ProgressView("正在同步队列…")
                } else {
                    Text("这条消息已无法编辑。").foregroundStyle(PhoneTheme.amber)
                    if original != nil, model.hasContentWindow, model.canRun, model.sessionId == sessionId {
                        LocalTextEditor(text: $text, placeholder: "保留的修改", maximumLines: nil)
                    }
                }
            }
            .padding().navigationTitle("编辑待发送内容").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if let edit {
                        Button("保存") { commit(edit) }
                            .disabled(!modified || loading || model.busy || !model.pending.isEmpty || !model.transportReady
                                || issue != nil || (edit.attachmentCount == 0 && phonePromptTrim(text).isEmpty))
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(PhoneTheme.canvas)
        .task(id: edit?.contentRevision) {
            guard let edit else { return }
            if !modified { await load(edit) }
        }
    }

    private func commit(_ edit: PhoneQueueEdit) {
        guard modified else { return }
        let submitted = text, generation = model.contentGeneration
        Task {
            guard generation == model.contentGeneration, latest?.contentRevision == edit.contentRevision,
                  !model.busy, model.pending.isEmpty else { return }
            problem = nil
            do {
                let request = try edit.save(submitted)
                let done = await model.submit(request, whileCurrent: {
                    generation == model.contentGeneration && latest?.contentRevision == edit.contentRevision && model.pending.isEmpty
                }, queueIssue: { message, _ in problem = message })
                if generation == model.contentGeneration, done || model.pending.contains(where: { $0.requestId == request.requestId }) { dismiss() }
            } catch { model.report(error) }
        }
    }

    private func load(_ edit: PhoneQueueEdit) async {
        guard latest?.contentRevision == edit.contentRevision else { return }
        let generation = model.contentGeneration
        original = nil
        problem = nil
        loading = true
        defer { if latest?.contentRevision == edit.contentRevision { loading = false } }
        do {
            if let initial = edit.initialText {
                text = initial
            } else {
                guard let workspace = model.workspace, let transport = model.installedTransport else { throw NativeFailure.unavailable }
                let content = try await workspace.read(edit.path, body: true, on: transport)
                guard !Task.isCancelled, generation == model.contentGeneration, latest?.contentRevision == edit.contentRevision else { return }
                guard model.installedTransport === transport, transport.valid else { throw NativeFailure.unavailable }
                text = try edit.fullText(content)
            }
            original = text
            revision = edit.contentRevision
        } catch {
            guard !Task.isCancelled, generation == model.contentGeneration, latest?.contentRevision == edit.contentRevision else { return }
            if let failure = error as? NativeFailure, [.expired, .forbidden, .contextChanged].contains(failure) { model.report(failure) }
            problem = "暂时无法读取完整消息，内容仍在队列里。"
        }
    }
}

struct AbandonSessionWrite: View {
    @EnvironmentObject private var model: PhoneModel
    let pending: NativePendingWrite
    @State private var confirming = false
    var body: some View {
        if let receipt = pending.teamRound, PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: receipt.session) {
            Button("查看带队会话") { Task { await model.openSession(receipt.session) } }
                .buttonStyle(PhoneChipStyle())
                .disabled(model.busy || !model.transportReady)
        }
        let abandon = pending.teamRound == nil ? "放弃重试" : "结束等待"
        Button(abandon) { confirming = true }
            .buttonStyle(PhoneChipStyle())
            .disabled(model.busy || !model.hasContentWindow)
            .confirmationDialog(pending.teamRound == nil ? "放弃重试这次队列操作？" : "结束等待这次派活？", isPresented: $confirming) {
                Button(abandon, role: .destructive) { Task { await model.abandonSessionWrite(pending) } }
                Button("取消", role: .cancel) {}
            } message: { Text(pending.teamRound == nil ? "电脑可能已经处理。请核对队列和会话记录，已完成的操作不会撤回。" : "电脑可能已经派活。请查看成员的会话记录，已经开始的任务会继续运行。") }
    }
}
