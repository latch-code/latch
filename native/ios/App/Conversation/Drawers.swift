import LatchNativeCore
import SwiftUI

private struct DrawerCard<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 22))
            .overlay(RoundedRectangle(cornerRadius: 22).stroke(PhoneTheme.lineStrong))
            .shadow(color: .black.opacity(0.08), radius: 16, y: 4)
            .padding(.horizontal, 12)
    }
}

/** As tall as its content up to a limit, then it scrolls; sizes synchronously on Frame 0 with no 0 -> limit jump. */
/** Single-pass height-capped scroll box: measures content once instead of double-instantiating via ViewThatFits. */
struct BoundedScroll<Content: View>: View {
    let limit: CGFloat
    @ViewBuilder var content: Content
    @State private var measuredHeight: CGFloat?

    var body: some View {
        let cap = limit
        let clamped = min(cap, max(1, measuredHeight ?? cap))
        ScrollView {
            content
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { geo in
                    geo.size.height
                } action: { next in
                    let quantized = next.rounded(.up)
                    if measuredHeight == nil || abs((measuredHeight ?? 0) - quantized) >= 1 {
                        measuredHeight = quantized
                    }
                }
        }
        .scrollDisabled((measuredHeight ?? 0) <= cap + 1)
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: clamped)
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
                            .labelStyle(.iconOnly).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(PhonePressStyle())
                }
            }
            if let planText {
                // Untrusted plan text from the Harness: links and images stay inert, as PC's PlanText does.
                BoundedScroll(limit: 280) {
                    MarkdownView(text: mark(planText), size: 15, inert: true, cacheParsedText: false)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(PhoneTheme.line, lineWidth: 0.5))
            } else if let command {
                if let asker = approval["subagent"].string { Text("子 Agent \(PhoneConversation.visible(asker, preservingLayout: false))").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                Label("运行命令", systemImage: "terminal").font(PhoneTheme.body.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                // What is being allowed is never cut by the drawer: a command's tail is where it does its damage.
                BoundedScroll(limit: 124) {
                    ConversationText(text: mark(command.text), monospaced: true, size: 15).padding(10).frame(maxWidth: .infinity, alignment: .leading)
                }.background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
                if command.grant == .outsideSandbox {
                    Label("Agent 请求在沙箱外运行", systemImage: "shield.lefthalf.filled").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                } else if command.grant == .review {
                    if details {
                        Label("请核对权限请求", systemImage: "shield").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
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
                    }.background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
                }
            } else {
                BoundedScroll(limit: 124) { Text(mark(gate.heading)).font(.subheadline).foregroundStyle(PhoneTheme.ink).frame(maxWidth: .infinity, alignment: .leading) }
            }
            if let clause = gate.riskClause { Text(clause).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
            if gate.hidden { Label(PhoneConversation.hiddenNote, systemImage: "exclamationmark.triangle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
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
                        .padding(10).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 12)).disabled(rejecting)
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
                          systemImage: "hand.point.down")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).fixedSize(horizontal: false, vertical: true)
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
                            }
                            if !gate.more.isEmpty {
                                Button("停止这一轮") { if let stopContext { stopTaps += 1; Task { await model.stop(context: stopContext) } } }
                                    .disabled(stopContext == nil || stopping)
                            }
                        } label: {
                            Label("更多审批选项", systemImage: "ellipsis").labelStyle(.iconOnly)
                                .font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                                .frame(width: 44, height: 44).background(PhoneTheme.bubble, in: Circle())
                                .contentShape(Rectangle())
                        }.buttonStyle(PhonePressStyle()).disabled(rejecting || stopping)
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
                    }.disabled(rejecting || stopping || carried != nil && !model.pending.isEmpty)
                    if gate.canAllow {
                        // Marked characters keep allow unfilled even when the notification chose it.
                        button(allowLabel, prominent: !gate.hidden && (emphasis != .reject || planText != nil)) { if let id { Task { await model.allow(id, option: gate.allowOption, context: context) } } }
                            .accessibilityLabel(gate.riskClause.map { allowLabel + "，" + $0 } ?? allowLabel)
                            .disabled(stopping)
                    } else {
                        button(stopping ? "正在停止…" : "停止", prominent: false) {
                            if let stopContext { stopTaps += 1; Task { await model.stop(context: stopContext) } }
                        }.disabled(stopping || stopContext == nil)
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
            Text(title).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity)
        }.buttonStyle(PhoneActionStyle(prominent ? .primary : .secondary))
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
    /** About three lines of the prompt at any text size before it scrolls. */
    @ScaledMetric(relativeTo: .caption) private var promptLimit: CGFloat = 60
    @State private var page = 0
    @State private var choices: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]
    @State private var writing = false
    private var items: [NativeJSON] { question["questions"].array }
    private var mayEditAnswers: Bool { work == nil || model.canRun }
    var body: some View {
        if question["dispatch"] != .null {
            DrawerCard {
                AgentDispatchDrawer(question: question, sessionId: sessionId, work: work).id(question["id"].string)
            }
            .preference(key: VisibleQuestionSession.self, value: sessionId)
        } else { ordinary }
    }
    private var ordinary: some View {
        let item = items.indices.contains(page) ? items[page] : .null
        let id = item["id"].string ?? ""
        return DrawerCard {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble").scaledFont(14).foregroundStyle(PhoneTheme.amberIcon)
                // The agent's words are untrusted: hidden characters (bidi controls among them) are drawn, never obeyed.
                Text(PhoneConversation.visible(asker) + " 想问你").foregroundStyle(PhoneTheme.amber).scaledFont(14, weight: .medium).lineLimit(1)
                if items.count > 1 { Text("\(page + 1)/\(items.count)").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                Spacer()
                if page > 0 {
                    Button { page -= 1 } label: {
                        Label("上一题", systemImage: "chevron.backward").labelStyle(.iconOnly)
                            .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
            if let prompt = question["prompt"].string, !prompt.isEmpty, page == 0 {
                CappedScroll(limit: promptLimit) {
                    Text(PhoneConversation.visible(prompt)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
            Text(PhoneConversation.visible(item["label"].string ?? "")).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
            BoundedScroll(limit: 240) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(item["options"].array, id: \.id) { option in optionRow(option, question: item).disabled(!mayEditAnswers) }
                    if mayEditAnswers, writing {
                        LocalTextEditor(text: Binding(get: { other[id] ?? "" }, set: { other[id] = $0 }), placeholder: "其他想法")
                            .padding(10).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 12))
                    } else if mayEditAnswers {
                        Button { writing = true } label: {
                            Label("填写其他答案", systemImage: "square.and.pencil")
                                .font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                                .frame(minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }
            if !model.connected {
                Text("\(model.currentComputerName) 不在线，连上后可以提交").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !mayEditAnswers {
                Text("回答需要运行权限").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                if page < items.count - 1 {
                    Button("下一题") { writing = false; page += 1 }.buttonStyle(PhoneActionStyle(.secondary))
                        .disabled(mayEditAnswers && !answered(item))
                } else if mayEditAnswers {
                    Button("提交回答") { answer() }.buttonStyle(PhoneActionStyle(.primary))
                        .disabled(!model.connected || !items.allSatisfy(answered) || model.busy || question["state"].string != "pending" || !model.canRun)
                }
            }
        }
        .preference(key: VisibleQuestionSession.self, value: sessionId)
        .onChange(of: question["id"].string) { _, _ in page = 0; choices = [:]; other = [:]; writing = false }
    }
    private func optionRow(_ option: NativeJSON, question item: NativeJSON) -> some View {
        let id = item["id"].string ?? "", optionId = option["id"].string ?? "", on = choices[id]?.contains(optionId) == true
        return Button {
            var value = choices[id] ?? []
            if on { value.remove(optionId) } else { if !item["multiple"].bool { value.removeAll() }; value.insert(optionId) }
            choices[id] = value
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
    private func answered(_ item: NativeJSON) -> Bool {
        guard let id = item["id"].string else { return false }
        return !(choices[id] ?? []).isEmpty || !(other[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private func answer() {
        guard let id = question["id"].string else { return }
        let answers = items.compactMap { value -> NativeJSON? in
            guard let id = value["id"].string else { return nil }
            var fields: [String: NativeJSON] = ["questionId": .string(id), "optionIds": .array((choices[id] ?? []).sorted().map(NativeJSON.string))]
            if let text = other[id], !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { fields["other"] = .string(text) }
            return .object(fields)
        }
        Task { await model.mutate(.post, path: "/link/api/tasks/\(sessionId)/questions/\(id)/answer", fields: ["answers": .array(answers)], context: work?.decision(in: model)) }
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
        .foregroundStyle(emphasized ? PhoneTheme.ink2 : PhoneTheme.muted)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(PhoneTheme.sunken, in: Capsule())
        .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: 0.5))
        .fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(count) 个附件")
    }
}

/** The Host owns the queue; a move submits the complete order the person saw. */
struct QueueChips: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var colorScheme
    let items: [NativeJSON]
    let sessionId: String
    let canSend: Bool
    @State private var editing: PhoneQueueEdit?
    @ScaledMetric(relativeTo: .footnote) private var rowHeight: CGFloat = 56
    private var minimumRowHeight: CGFloat { max(48, rowHeight) }
    private var order: [String] { items.compactMap { $0["id"].string } }
    private var control: Bool { model.snapshot["catalog"]["features"]["queueControl"].bool }
    private var canAct: Bool { model.canRun && model.hasContentWindow && model.transportReady }
    private var canOrder: Bool {
        canAct && canSend && control && items.count > 1 && items.allSatisfy { $0["delivery"] == .null }
    }
    private var activeSummary: NativeJSON { model.currentSummary != .null ? model.currentSummary : model.detail["summary"] }
    private var running: Bool { PhoneSessionMenu.active(activeSummary) || PhoneSessionMenu.active(model.detail["summary"]) }
    private var activeRun: String? { PhoneQueueControl.activeRunId(detail: model.detail, summary: activeSummary) }
    private var hasAttention: Bool {
        items.contains(where: {
            ["steer-unknown", "uncertain"].contains($0["delivery"].string ?? "")
                || ["parked", "dropped"].contains($0["state"].string ?? "")
        })
    }
    private var heading: String {
        if items.contains(where: { ["steer-unknown", "uncertain"].contains($0["delivery"].string ?? "") }) { return "发送结果待确认" }
        if items.contains(where: { $0["state"].string == "parked" }) { return "已暂停 · 请确认后发送" }
        if items.contains(where: { $0["state"].string == "dropped" }) { return "未发送 · 请检查排队内容" }
        return "接下来"
    }
    private var steerHint: String? {
        guard running, !model.stoppingCurrent else { return nil }
        if control, model.detail["steer"].bool, activeRun != nil { return nil }
        return "本轮暂不能从队列引导"
    }
    private var writing: Bool { model.busy || !model.pending.isEmpty }
    private func editable(_ item: NativeJSON) -> Bool { canAct && canSend && item["state"].string != "dropped" && item["delivery"] == .null }
    private func canSteer(_ item: NativeJSON) -> Bool {
        let attachments = item["attachmentCount"].integer ?? 0
        return canAct && canSend && control && running && !model.stoppingCurrent
            && model.detail["steer"].bool && item["canSteer"].bool
            && (attachments == 0 || model.detail["steerAttachments"].bool)
            && item["delivery"].string == nil && activeRun != nil
    }
    var body: some View {
        let base = order, revision = items.first?["orderRevision"].integer ?? 0
        let reorderable = canOrder && base.count == items.count
        let borderColor = hasAttention
            ? PhoneTheme.amber.opacity(colorScheme == .dark ? 0.36 : 0.30)
            : PhoneTheme.line
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: hasAttention ? "exclamationmark.circle.fill" : "text.line.first.and.arrowtriangle.forward")
                    .scaledFont(11, weight: .semibold, relativeTo: .caption2)
                    .foregroundStyle(hasAttention ? PhoneTheme.amber : PhoneTheme.muted)
                    .accessibilityHidden(true)
                Text(heading)
                    .font(PhoneTheme.caption.weight(.semibold))
                    .foregroundStyle(hasAttention ? PhoneTheme.amber : PhoneTheme.ink2)
                Text("\(items.count)")
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(hasAttention ? PhoneTheme.amber : PhoneTheme.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(hasAttention ? PhoneTheme.amber.opacity(0.14) : PhoneTheme.sunken, in: Capsule())
                    .fixedSize()
                Spacer(minLength: 4)
                if let steerHint {
                    Text(steerHint).font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                } else if items.count > 3 {
                    Text("上下滑动查看全部")
                        .font(.caption2)
                        .foregroundStyle(PhoneTheme.faint)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 12).padding(.top, 9).padding(.bottom, 7)
            Rectangle().fill(PhoneTheme.line).frame(height: 0.5)
            // Plain VStack (wrapped in ScrollView only above 3 items) avoids UITableView edit-mode touch hijacking so "引导" and menu actions stay instant and reliable.
            let rows = VStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if let id = item["id"].string {
                        row(item, id: id, index: index, base: base, revision: revision, reorderable: reorderable)
                        if index + 1 < items.count {
                            Rectangle().fill(PhoneTheme.line).frame(height: 0.5).padding(.leading, 42)
                        }
                    }
                }
            }
            if items.count > 3 {
                ScrollView { rows }
                    .id(sessionId)
                    .scrollIndicators(.visible)
                    // Three actions, including the two hairlines. Do not expose a fourth half-button.
                    .frame(maxHeight: min(184, 3 * minimumRowHeight + 1))
            } else {
                rows
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(borderColor, lineWidth: 0.75))
        .padding(.horizontal, 12)
        .sheet(item: $editing) { edit in
            QueueEditor(edit: edit, sessionId: sessionId, canSend: canSend)
        }
        .onChange(of: model.contentGeneration) { _, _ in editing = nil }
        .onChange(of: model.selectedHost?.id) { _, _ in editing = nil }
    }

    @ViewBuilder private func row(_ item: NativeJSON, id: String, index: Int, base: [String], revision: UInt64, reorderable: Bool) -> some View {
        let delivery = item["delivery"].string, state = item["state"].string
        let caption = item["text"].string ?? ""
        let preview = String(caption.prefix(240))
        let attachments = item["attachmentCount"].integer ?? 0
        let steerable = canSteer(item)
        let warningText: String? = if let reason = item["reason"].string, !reason.isEmpty {
            PhoneConversation.visible(reason)
        } else if state == "parked" {
            "已暂停"
        } else if state == "dropped" {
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
                .overlay(Circle().strokeBorder(PhoneTheme.line, lineWidth: 0.5))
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
                                .foregroundStyle(PhoneTheme.amber)
                                .lineLimit(1)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(PhoneTheme.amber.opacity(colorScheme == .dark ? 0.16 : 0.12), in: Capsule())
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
            if canAct {
                HStack(spacing: 2) {
                    if steerable, let run = activeRun {
                        Button {
                            submit { try PhoneQueueControl.steer(session: sessionId, item: id, run: run, contentRevision: item["contentRevision"].integer ?? 0) }
                        } label: {
                            Text("引导")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .padding(.horizontal, 12)
                                .frame(height: 30)
                                .background(PhoneTheme.canvas, in: Capsule())
                                .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(writing)
                        .accessibilityLabel("引导")
                        .accessibilityHint("追加到正在运行的这一轮")
                        .accessibilityIdentifier("queue.steer.\(id)")
                    } else if canSend, !running, id == base.first, state == "parked", delivery == nil || delivery == "uncertain" {
                        Button { change(.post, id: id, suffix: "/send") } label: {
                            Text("发送")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .padding(.horizontal, 12)
                                .frame(height: 30)
                                .background(PhoneTheme.canvas, in: Capsule())
                                .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75))
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(writing)
                    }
                    Menu {
                        if steerable, let run = activeRun {
                            Button("引导本轮", systemImage: "arrow.up") {
                                submit { try PhoneQueueControl.steer(session: sessionId, item: id, run: run, contentRevision: item["contentRevision"].integer ?? 0) }
                            }
                        }
                        if reorderable {
                            if index > 0 { Button("上移", systemImage: "arrow.up") { shift(index, by: -1, base: base, revision: revision) } }
                            if index + 1 < base.count { Button("下移", systemImage: "arrow.down") { shift(index, by: 1, base: base, revision: revision) } }
                        }
                        if editable(item) {
                            Button("编辑", systemImage: "pencil") { editing = PhoneQueueEdit(session: sessionId, item: item) }
                        }
                        Button("移除", systemImage: "trash", role: .destructive) { change(.delete, id: id) }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.subheadline)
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

    private func shift(_ index: Int, by offset: Int, base: [String], revision: UInt64) {
        var next = base
        next.swapAt(index, index + offset)
        move(base: base, next: next, revision: revision)
    }
    private func move(base: [String], next: [String], revision: UInt64) {
        guard canOrder, !writing, next != base else { return }
        submit { try PhoneQueueControl.reorder(session: sessionId, revision: revision, base: base, order: next) }
    }
    private func change(_ method: NativeHTTPMethod, id: String, suffix: String = "", fields: [String: NativeJSON] = [:]) {
        submit { try NativePendingWrite(method: method, path: "/link/api/tasks/\(sessionId)/queue/\(id)" + suffix, fields: fields) }
    }
    private func submit(_ make: @escaping () throws -> NativePendingWrite) {
        let generation = model.contentGeneration
        Task {
            guard model.contentGeneration == generation, model.sessionId == sessionId, canAct else { return }
            let done = await model.perform(make)
            // A conflicting order or a turn that just finished may have changed the available actions.
            if !done, model.contentGeneration == generation, model.sessionId == sessionId { await model.refresh() }
        }
    }
}

private struct QueueEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let edit: PhoneQueueEdit
    let sessionId: String
    let canSend: Bool
    @State private var text = ""
    @State private var loaded = false
    @State private var problem: String?

    private var current: Bool {
        model.sessionId == sessionId && model.detail["summary"]["id"].string == sessionId && model.hasContentWindow
            && canSend && model.canRun && model.detail["queue"].array.contains {
                edit.matches($0) && $0["delivery"] == .null && $0["state"].string != "dropped"
            }
    }

    var body: some View {
        let valid = current
        let issue = PhoneConversation.promptLengthIssue(text)
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                if !valid {
                    Text("排队内容或权限已变化，请关闭后重新查看。").foregroundStyle(PhoneTheme.amber)
                } else if loaded {
                    LocalTextEditor(text: $text, placeholder: "编辑待发送内容", maximumLines: nil)
                    if edit.attachmentCount > 0 {
                        Label("保留原来的 \(edit.attachmentCount) 个附件", systemImage: "paperclip")
                            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    if let issue { Text(issue).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                } else if let problem {
                    Text(problem).foregroundStyle(PhoneTheme.amber)
                } else {
                    ProgressView("正在读取完整内容…")
                }
            }
            .padding().navigationTitle("编辑待发送内容").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let submitted = text
                        Task {
                            guard current else { return }
                            if await model.perform({ try edit.save(submitted) }) { dismiss() }
                        }
                    }.disabled(!valid || !loaded || model.busy || !model.pending.isEmpty || !model.transportReady
                        || issue != nil || (edit.attachmentCount == 0 && phonePromptTrim(text).isEmpty))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(PhoneTheme.canvas)
        .task { await load() }
    }

    private func load() async {
        guard !loaded, current else { return }
        if let initial = edit.initialText { text = initial; loaded = true; return }
        guard let workspace = model.workspace, let transport = model.installedTransport else {
            problem = "连上电脑后重新打开即可编辑。"; return
        }
        let generation = model.contentGeneration
        do {
            let content = try await workspace.read(edit.path, body: true, on: transport)
            guard !Task.isCancelled, generation == model.contentGeneration, current else { return }
            guard model.installedTransport === transport else { throw NativeFailure.unavailable }
            text = try edit.fullText(content)
            loaded = true
        } catch {
            guard !Task.isCancelled, generation == model.contentGeneration, current else { return }
            if let failure = error as? NativeFailure, [.expired, .forbidden, .contextChanged].contains(failure) { model.report(failure) }
            problem = "未能读取完整内容，请关闭后重新查看。"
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
                .buttonStyle(PendingWritePillButtonStyle(emphasis: .secondary))
                .disabled(model.busy || !model.transportReady)
        }
        let abandon = pending.teamRound == nil ? "放弃重试" : "结束等待"
        Button(abandon) { confirming = true }
            .buttonStyle(PendingWritePillButtonStyle(emphasis: .secondary))
            .disabled(model.busy || !model.hasContentWindow)
            .confirmationDialog(pending.teamRound == nil ? "放弃重试这次队列操作？" : "结束等待这次派活？", isPresented: $confirming) {
                Button(abandon, role: .destructive) { Task { await model.abandonSessionWrite(pending) } }
                Button("取消", role: .cancel) {}
            } message: { Text(pending.teamRound == nil ? "电脑可能已经处理。请核对队列和会话记录，已完成的操作不会撤回。" : "电脑可能已经派活。请查看成员的会话记录，已经开始的任务会继续运行。") }
    }
}
