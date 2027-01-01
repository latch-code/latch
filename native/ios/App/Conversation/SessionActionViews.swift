import LatchNativeCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/** The same copy rule as the conversation's own text: this device only, gone in two minutes. */
@MainActor enum LocalClipboard {
    static func copy(_ text: String, to pasteboard: UIPasteboard = .general) {
        write([UTType.utf8PlainText.identifier: text], to: pasteboard)
    }
    static func copy(png: Data) {
        write([UTType.png.identifier: png])
    }
    private static func write(_ item: [String: Any], to pasteboard: UIPasteboard = .general) {
        pasteboard.setItems([item], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
    }
}

/** Pure 1 s elapsed clock leaf so live subagent duration ticks without invalidating parent rows or sheets. */
struct SubagentElapsedText: View {
    let since: Date
    var clockOffset: TimeInterval = 0
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let elapsed = context.date.addingTimeInterval(clockOffset).timeIntervalSince(since)
            if elapsed >= 1 && elapsed < 86_400, let words = PhoneSubagents.formatDuration(seconds: elapsed) {
                Text(words).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
            }
        }
    }
}

/** Semantic status badge shared across subagent cards, groups, team sheets, and the inspector. */
struct SubagentStatusBadge: View {
    let status: String
    let rawStatus: String?
    let waiting: Bool
    let stopping: Bool
    var connected: Bool = true
    var compact: Bool = false

    private var stale: Bool { !connected && (stopping || waiting || rawStatus == "running") }

    private var tint: Color? {
        if stale { return nil }
        if waiting { return PhoneTheme.amber }
        if rawStatus == "failed" { return PhoneTheme.red }
        if !stopping && rawStatus == "running" && connected { return PhoneTheme.accentText }
        return nil
    }

    var body: some View {
        Text(stale ? "状态未知" : status)
            .phoneMark(tint, compact ? .row : .header)
            .fixedSize(horizontal: true, vertical: false)
    }
}

/** Leading status glyph for a subagent row or header. */
struct SubagentLeadingMark: View {
    let rawStatus: String?
    let waiting: Bool
    let stopping: Bool
    let connected: Bool

    var body: some View {
        Group {
            if connected && (stopping || rawStatus == "running") {
                ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
            } else if waiting && connected {
                Image(systemName: "exclamationmark.circle.fill").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.amber)
            } else if rawStatus == "failed" {
                Image(systemName: "xmark.circle.fill").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.red)
            } else if rawStatus == "done" {
                Image(systemName: "checkmark.circle.fill").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
            } else if rawStatus == "cancelled" {
                Image(systemName: "stop.circle").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
            } else {
                Image(systemName: "person.2").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
            }
        }
        // The column keeps its width, so its symbol stops growing before it reaches the title.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .frame(width: 18, height: 18)
        .accessibilityHidden(true)
    }
}

/** Several consecutive subagents gathered into one block, open while any runs or waits. */
struct SubagentGroupView: View {
    @Environment(\.phoneSubagents) private var state
    @Environment(\.scrollStabilizer) private var scrollStabilizer
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let messages: [NativeJSON]
    let frozen: Bool
    @State private var choice: Bool?
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("subagent")
        #endif
        let approvals = state.approvals
        let counts = PhoneSubagents.groupCounts(messages, approvals: approvals, connected: !frozen && state.connected)
        let activeRunning = counts.contains { $0.status == "running" }
        let open = choice ?? (activeRunning || counts.contains { $0.status == "waiting" })
        VStack(alignment: .leading, spacing: 0) {
            Button {
                let next = !open
                scrollStabilizer?.noteDisclosure(expanding: next)
                withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { choice = next }
            } label: {
                HStack(spacing: 8) {
                    Group {
                        if activeRunning {
                            ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                        } else {
                            Image(systemName: "person.2").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
                        }
                    }.dynamicTypeSize(...DynamicTypeSize.xxxLarge).frame(width: 18).accessibilityHidden(true)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) {
                            Text("\(messages.count) 个子 Agent").scaledFont(14, weight: .semibold)
                            ForEach(counts, id: \.status) { item in
                                let color: Color? = item.status == "waiting" ? PhoneTheme.amber
                                    : item.status == "failed" ? PhoneTheme.red
                                    : item.status == "running" ? PhoneTheme.accentText : nil
                                Text("\(item.count) \(item.words)")
                                    .phoneMark(color)
                            }
                        }.fixedSize()
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(messages.count) 个子 Agent").scaledFont(14, weight: .semibold)
                            Text(counts.map { "\($0.count) \($0.words)" }.joined(separator: " · "))
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 6)
                    }
                    .foregroundStyle(PhoneTheme.ink)
                    Spacer(minLength: 4)
                    Image(systemName: open ? "chevron.down" : "chevron.forward")
                        .scaledFont(10, weight: .semibold, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.faint)
                        .frame(width: 12)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "已展开" : "已收起")
            if open {
                Divider().overlay(PhoneTheme.line)
                VStack(alignment: .leading, spacing: 0) {
                    let keyed = PhoneConversation.keyed(messages, key: { $0["id"].string ?? "" })
                    ForEach(Array(keyed.enumerated()), id: \.element.id) { index, entry in
                        SubagentRowView(message: entry.element, inGroup: true)
                        if index + 1 < keyed.count {
                            Divider().overlay(PhoneTheme.line).padding(.leading, 38)
                        }
                    }
                }
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .padding(.vertical, 4)
    }
}

/** A subagent on the turn's rail: its name, live ticker, 停止 where its Harness can stop it alone, and a sheet for full inspection. */
struct SubagentRowView: View {
    @Environment(\.phoneSubagents) private var state
    @Environment(\.phoneModel) private var phone
    let message: NativeJSON
    var inGroup = false
    @Environment(\.subagentPageSelection) private var selection
    @Environment(\.phoneContentWindow) private var window
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("subagent")
        #endif
        let rowID = message["id"].string
        let approval = rowID.flatMap { id in state.approvals.first { $0["subagentId"].string == id } }
        if let row = PhoneSubagents.row(message, requested: rowID.map { state.stops.contains($0) } ?? false,
            canStop: state.canStop, approval: approval) {
            let live = row.rawStatus == "running" && state.connected && !row.stopping
            let content = VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Button {
                        if let session = window.session { selection?.wrappedValue = SubagentDestination(session: session, path: [row.id]) }
                    } label: {
                        HStack(spacing: 8) {
                            SubagentLeadingMark(rawStatus: row.rawStatus, waiting: row.waiting, stopping: row.stopping, connected: state.connected)
                            Text(PhoneConversation.visible(PhoneSubagents.displayTitle(row.title, inGroup: inGroup)))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                                .scaledFont(14, weight: .medium)
                            if let role = row.role {
                                Text(PhoneConversation.visible(role))
                                    .phoneMark()
                            }
                            if let ws = row.workspaceMode {
                                Text(ws)
                                    .phoneMark()
                            }
                            Spacer(minLength: 4)
                            if let ms = row.durationMs, let duration = PhoneSubagents.formatDuration(seconds: Double(ms) / 1000) {
                                Text(duration).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                            } else if live, let startedAt = row.startedAt {
                                SubagentElapsedText(since: startedAt, clockOffset: phone.model?.hostClockOffset ?? 0)
                            }
                            if let status = row.status {
                                SubagentStatusBadge(status: status, rawStatus: row.rawStatus, waiting: row.waiting, stopping: row.stopping, connected: state.connected, compact: true)
                            }
                            Image(systemName: "chevron.forward").scaledFont(9, weight: .semibold, relativeTo: .caption2).foregroundStyle(PhoneTheme.faint)
                        }
                        .frame(minHeight: 38)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if row.canStop {
                        Button {
                            Task { await phone.model?.stopSubagent(row.id) }
                        } label: { Text("停止") }
                        .buttonStyle(PhoneChipStyle())
                        .accessibilityLabel("停止子 Agent " + row.title)
                    }
                }
                if let ticker = row.ticker {
                    Text(PhoneConversation.visible(ticker))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                        .padding(.leading, 26)
                        .padding(.bottom, 4)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            if inGroup {
                content
            } else {
                content
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
                    .padding(.vertical, 4)
            }
        }
    }
}

/** Under a settled turn: 复制, 重试 and 从这里分叉, with the web's confirmation before a retry that may repeat something. */
struct TurnActionBar: View {
    // Non-observing environment box so settled turns never re-evaluate on unrelated PhoneModel publishes.
    @Environment(\.phoneModel) private var phone
    let actions: PhoneTurnActions
    let index: Int
    let turn: PhoneTurn
    var showsCopy = true
    var retryBlocked = false
    var canHandOffBase = false
    var canCopyTranscript = false
    @State private var confirming = false
    @State private var copied = false
    /** Where 复制到这里为止的记录 ends; none while only a long session's newest messages are here to copy. */
    private var end: String? {
        guard canCopyTranscript else { return nil }
        return (turn.replies.last ?? turn.user)?["id"].string.flatMap { $0.hasPrefix("live:") ? nil : $0 }
    }
    private var canHandOff: Bool {
        canHandOffBase && !PhoneHandoffs.materials(turn).isEmpty
    }
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("actions")
        #endif
        HStack(spacing: 0) {
            if showsCopy, let text = actions.copy {
                icon(copied ? "checkmark" : "doc.on.doc", label: copied ? "已复制回复" : "复制回复") {
                    LocalClipboard.copy(text); copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                }
            }
            if let retry = actions.retry {
                icon("arrow.counterclockwise", label: "重试这一轮") { if retry.warning != nil { confirming = true } else { resend(retry) } }
                    .disabled(retryBlocked)
            }
            if let end = actions.forkFrom {
                icon("arrow.triangle.branch", label: "从这里分叉") {
                    guard let model = phone.model else { return }
                    let resolved = model.transcriptTurns.turns.firstIndex(where: { $0.id == turn.id }) ?? index
                    model.beginFork(turn: resolved, upTo: end)
                }
            }
            if canHandOff || end != nil {
                Menu {
                    if canHandOff {
                        Button("交给代码会话…", systemImage: "arrow.turn.down.right") {
                            guard let model = phone.model, let id = model.sessionId else { return }
                            model.handoffDraft = PhoneHandoffDraft(sourceSessionId: id, materials: PhoneHandoffs.materials(turn))
                        }
                    }
                    if let end {
                        Button("复制到这里为止的记录", systemImage: "doc.on.doc") {
                            guard let model = phone.model else { return }
                            LocalClipboard.copy(PhoneMarkdown.transcript(model.freshestDetail, harness: model.engineName(model.runningEngine(model.currentSummary)), upTo: end))
                        }
                    }
                } label: {
                    PhoneActionLabel("更多回复操作", systemImage: "ellipsis", iconOnly: true)
                        .font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
                }.buttonStyle(.plain)
            }
        }
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
        .confirmationDialog("重试", isPresented: $confirming, titleVisibility: .hidden) {
            if let retry = actions.retry { Button("重试") { resend(retry) } }
            Button("取消", role: .cancel) {}
        } message: { Text(actions.retry?.warning ?? "") }
    }
    private func resend(_ retry: PhoneRetry) {
        guard let model = phone.model else { return }
        Task { await model.send(text: retry.prompt) }
    }
    private func icon(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            PhoneActionLabel(label, systemImage: symbol, iconOnly: true)
                .font(PhoneIcon.action).foregroundStyle(PhoneTheme.ink2)
        }.buttonStyle(PhonePressStyle())
    }
}

/** The ways on from a turn that went wrong (`PhoneNextSteps`), beside its reason. */
struct NextStepsView: View {
    // Non-observing, as `TurnActionBar`.
    @Environment(\.phoneModel) private var phone
    @Environment(\.dynamicTypeSize) private var typeSize
    let steps: [PhoneNextSteps.Step]
    let turn: Int
    let blocked: Bool
    @State private var confirming: (retry: PhoneRetry, at: String?)?
    var body: some View {
        if !steps.isEmpty, let model = phone.model {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(FlowChips(spacing: 8, lineSpacing: 0))
            layout {
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    Button(PhoneNextSteps.words(step, now: model.hostNow())) { take(step, model) }
                        .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                        .disabled(blocked && step != .newSession)
                }
            }
            .confirmationDialog("重试", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), titleVisibility: .hidden, presenting: confirming) { held in
                Button("重试") { send(held.retry, at: held.at, model) }
                Button("取消", role: .cancel) {}
            } message: { Text($0.retry.warning ?? "") }
        }
    }
    private func take(_ step: PhoneNextSteps.Step, _ model: PhoneModel) {
        switch step {
        case .model: model.choosingModel = model.sessionId
        case .newSession:
            if let last = model.transcriptTurns.turns.last, let end = (last.replies.last ?? last.user)?["id"].string { model.beginFork(turn: turn, upTo: end) }
        case let .send(_, retry, at): if retry.warning != nil { confirming = (retry, at) } else { send(retry, at: at, model) }
        }
    }
    /** An ordinary message of the person's: their draft and 清空上下文 wait for what they type. */
    private func send(_ retry: PhoneRetry, at: String?, _ model: PhoneModel) {
        Task { await model.send(text: retry.prompt, keepsClearing: true, sendAt: at) }
    }
}

/** The same actions held down on any settled turn. */
struct TurnActionsMenu: View {
    @EnvironmentObject private var model: PhoneModel
    let actions: PhoneTurnActions
    let index: Int
    var body: some View {
        if let text = actions.copy { Button("复制", systemImage: "doc.on.doc") { LocalClipboard.copy(text) } }
        if let end = actions.forkFrom { Button("从这里分叉", systemImage: "arrow.triangle.branch") { model.beginFork(turn: index, upTo: end) } }
    }
}

/** The one session menu's buttons, for a Menu, a held row or a swipe. */
struct SessionMenuButtons: View {
    @EnvironmentObject private var model: PhoneModel
    let task: NativeJSON
    var open = false
    var body: some View {
        let clear = open ? (offered: model.detail["clearContext"].bool && model.detail["summary"]["id"].string == task["id"].string,
            clearing: task["id"].string.map { model.clearing.contains($0) } ?? false) : nil
        // A long session read on its newest messages would copy only those.
        let copy = open && model.detail["summary"]["id"].string == task["id"].string && !model.detail["messages"].array.isEmpty
            && PhoneConversation.messageWindow(model.detail) == nil
        let taskId = task["id"].string
        let inFlight = taskId.flatMap { model.sessionActionsInFlight[$0] }
        let transportReason = !model.transportReady
            ? PhoneReconnectCopy.menuUnavailableReason(restoring: model.restoringTransport, offline: model.offline)
            : nil
        ForEach(Array(PhoneSessionMenu.sections(task, canRun: model.canRun, clear: clear, copy: copy, retained: PhoneAgentChat.isCurrent(model.snapshot, task: task)).enumerated()), id: \.offset) { _, section in
            Section {
                ForEach(section) { item in
                    let isLocal = item.action == .copy || item.action == .clear
                    let reason = item.disabledReason ?? (isLocal ? nil : (inFlight?.inFlightLabel ?? transportReason))
                    Button(role: item.action == .delete ? .destructive : nil) { Task { await model.choose(item.action, task: task) } } label: {
                        if let reason { Label { Text(item.label); Text(reason) } icon: { Image(systemName: item.symbol) } }
                        else { Label(item.label, systemImage: item.symbol) }
                    }.disabled(reason != nil || (!isLocal && model.busy))
                }
            }
        }
        let wtCounts = PhoneWorktreeSlots.counts(task)
        if wtCounts.active > 0
            && model.canRun
            && model.snapshot["catalog"]["features"]["worktreeLifecycle"].bool
            && model.snapshot["device"]["dataScope"].string != "work" {
            Section {
                Button {
                    model.releasingWorktreeTask = task
                } label: {
                    Label(wtCounts.total > 1 ? "释放工作树（\(wtCounts.active) 仓）…" : "移除工作树…", systemImage: "folder.badge.minus")
                }
                .disabled(transportReason != nil || model.busy)
            }
        }
    }
}

/** 重命名, 释放工作树 and 删除, asked once for the list and the conversation alike. */
struct SessionDialogs: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    private var plainDeleting: Bool {
        guard let task = model.deleting else { return false }
        return PhoneWorktreeSlots.counts(task).active == 0
    }
    private var worktreeDeleting: Bool {
        guard let task = model.deleting else { return false }
        return PhoneWorktreeSlots.counts(task).active > 0
    }
    func body(content: Content) -> some View {
        content
            .alert("重命名会话", isPresented: Binding(get: { model.renaming != nil }, set: { if !$0 { model.renaming = nil } })) {
                TextField("会话名称", text: $model.renameDraft)
                Button("取消", role: .cancel) { model.renaming = nil }
                Button("保存") {
                    if let task = model.renaming { let title = model.renameDraft; Task { _ = await model.rename(task, title: title) } }
                    model.renaming = nil
                }.disabled((try? PhoneSessionWrite.rename("x", title: model.renameDraft)) == nil)
            }
            // Plain sessions without active worktrees keep the lightweight native alert.
            .alert("删除会话", isPresented: Binding(get: { plainDeleting }, set: { if !$0 { model.deleting = nil } })) {
                Button("删除", role: .destructive) {
                    if let task = model.deleting { Task { await model.delete(task) } }
                    model.deleting = nil
                }
                Button("取消", role: .cancel) { model.deleting = nil }
            } message: { Text(model.deleting.map(PhoneSessionMenu.deleteQuestion) ?? "") }
            // Sessions with active worktrees open a dedicated user-controlled disposition sheet.
            .sheet(isPresented: Binding(get: { worktreeDeleting }, set: { if !$0 { model.deleting = nil } })) {
                if let task = model.deleting {
                    let defaultClean = model.snapshot["catalog"]["worktreeCleanup"]["autoCleanPristineOnDelete"] != .bool(false)
                    SessionDeleteWorktreeSheet(task: task, defaultClean: defaultClean) {
                        model.deleting = nil
                    }
                }
            }
            .sheet(isPresented: Binding(get: { model.releasingWorktreeTask != nil }, set: { if !$0 { model.releasingWorktreeTask = nil } })) {
                if let task = model.releasingWorktreeTask, let sid = task["id"].string {
                    SessionWorktreeReleaseSheet(sessionId: sid, title: task["title"].string ?? "未命名会话")
                }
            }
    }
}

/** Interactive multi-repo / single-repo worktree release sheet on iOS. */
struct SessionWorktreeReleaseSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let sessionId: String
    let title: String

    @State private var loading = true
    @State private var bundle: PhoneWorktreeBundle?
    @State private var selected = Set<String>()
    @State private var discardConfirmed = Set<String>()
    @State private var deleteBranches = Set<String>()
    @State private var busy = false
    @State private var error: String?

    private var activeSlots: [PhoneWorktreeBundleSlot] { bundle?.activeSlots ?? [] }
    private var cleanCount: Int { activeSlots.filter(\.isClean).count }
    private var selectableCount: Int { activeSlots.filter { !$0.blocked && $0.busy == nil }.count }
    private var ready: Bool {
        guard !selected.isEmpty else { return false }
        for slot in activeSlots where selected.contains(slot.folderId) {
            if slot.blocked || slot.busy != nil { return false }
            if slot.needsDirtyDiscard && !discardConfirmed.contains(slot.folderId) { return false }
        }
        return true
    }

    var body: some View {
        NavigationStack {
            List {
                if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在检查工作树状态…").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                } else if let bundle, !bundle.slots.isEmpty {
                    if bundle.slots.count > 1 && selectableCount > 0 {
                        Section {
                            HStack(spacing: 8) {
                                if cleanCount > 0 {
                                    Button("仅选空白/已合并 (\(cleanCount))") {
                                        selected = Set(activeSlots.filter(\.isClean).map(\.folderId))
                                    }
                                    .font(.caption.weight(.medium))
                                    .buttonStyle(.bordered)
                                }
                                Button(selected.count == selectableCount ? "取消全选" : "全选可释放") {
                                    if selected.count == selectableCount { selected.removeAll() }
                                    else { selected = Set(activeSlots.filter { !$0.blocked && $0.busy == nil }.map(\.folderId)) }
                                }
                                .font(.caption.weight(.medium))
                                .buttonStyle(.bordered)
                            }
                        }
                    }

                    Section("仓库工作树（活跃 \(activeSlots.count)/\(bundle.slots.count)）") {
                        ForEach(bundle.slots) { slot in
                            let isPicked = selected.contains(slot.folderId)
                            let disabled = slot.removed || slot.blocked || slot.busy != nil
                            let badge = PhoneWorktreeSlots.tierBadge(slot.tier)
                            VStack(alignment: .leading, spacing: 6) {
                                Button {
                                    guard !disabled else { return }
                                    if isPicked { selected.remove(slot.folderId) } else { selected.insert(slot.folderId) }
                                } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: slot.removed ? "checkmark.circle" : (isPicked ? "checkmark.square.fill" : "square"))
                                            .foregroundStyle(disabled ? PhoneTheme.faint : (isPicked ? PhoneTheme.accent : PhoneTheme.muted))
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(PhoneConversation.visible(slot.folderName))
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(disabled ? PhoneTheme.muted : PhoneTheme.ink)
                                            if !slot.branch.isEmpty {
                                                Text(PhoneConversation.visible(slot.branch))
                                                    .font(.caption.monospaced())
                                                    .foregroundStyle(PhoneTheme.muted)
                                            }
                                        }
                                        Spacer(minLength: 4)
                                        Text(slot.removed ? "已释放" : badge.label)
                                            .phoneMark(slot.removed ? nil : wtTierColor(badge.tone))
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(busy || disabled)

                                if isPicked && !disabled {
                                    if slot.ownBranch && slot.merged != nil {
                                        Toggle("同时删除已合并/空白分支", isOn: Binding(
                                            get: { deleteBranches.contains(slot.folderId) },
                                            set: { if $0 { deleteBranches.insert(slot.folderId) } else { deleteBranches.remove(slot.folderId) } }
                                        ))
                                        .font(.caption)
                                        .disabled(busy)
                                    }
                                    if slot.needsDirtyDiscard {
                                        let label = slot.files > 0 && slot.effectiveIgnored > 0
                                            ? "确认丢弃 \(slot.files) 个未提交与 \(slot.effectiveIgnored) 个被忽略文件"
                                            : slot.files > 0
                                                ? "确认丢弃 \(slot.files) 个未提交文件"
                                                : "确认丢弃 \(slot.effectiveIgnored) 个被忽略文件"
                                        Toggle(label, isOn: Binding(
                                            get: { discardConfirmed.contains(slot.folderId) },
                                            set: { if $0 { discardConfirmed.insert(slot.folderId) } else { discardConfirmed.remove(slot.folderId) } }
                                        ))
                                        .font(.caption)
                                        .tint(PhoneTheme.red)
                                        .disabled(busy)
                                    }
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } else {
                    Section {
                        Text("没有可释放的活动工作树。").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                    }
                }

                if let error {
                    Section { Text(error).font(.footnote).foregroundStyle(PhoneTheme.red) }
                }
            }
            .navigationTitle("释放工作树")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .destructive) {
                        Task { await release() }
                    } label: {
                        if busy { ProgressView().controlSize(.small) }
                        else {
                            Text("释放 (\(selected.count))")
                                .fontWeight(.semibold)
                                .foregroundStyle(ready ? PhoneTheme.red : PhoneTheme.muted)
                        }
                    }
                    .disabled(busy || !ready)
                }
            }
            .task(id: sessionId) {
                loading = true
                let loaded = await model.fetchSessionWorktrees(sessionId)
                bundle = loaded
                if let loaded {
                    var initSel = Set<String>()
                    var initBr = Set<String>()
                    for slot in loaded.activeSlots {
                        if slot.isClean || loaded.activeSlots.count == 1 { initSel.insert(slot.folderId) }
                        if slot.ownBranch && slot.merged != nil { initBr.insert(slot.folderId) }
                    }
                    selected = initSel
                    deleteBranches = initBr
                }
                loading = false
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func release() async {
        guard !busy, ready, let bundle else { return }
        busy = true
        error = nil
        do {
            let slots: [[String: NativeJSON]] = bundle.activeSlots.filter { selected.contains($0.folderId) }.map { slot in
                var obj: [String: NativeJSON] = [
                    "folderId": .string(slot.folderId),
                    "deleteBranch": .bool(slot.ownBranch && slot.merged != nil && deleteBranches.contains(slot.folderId)),
                ]
                let totalDiscard = slot.files + slot.ignored
                if totalDiscard > 0 {
                    obj["discard"] = .number(Double(totalDiscard))
                    obj["digest"] = .string(slot.digest)
                }
                return obj
            }
            let res = try await model.removeSessionWorktrees(sessionId: sessionId, slots: slots)
            if res.failed == 0 {
                let words = res.branches > 0
                    ? "已释放 \(res.removed) 个工作树并删除 \(res.branches) 个分支"
                    : "已释放 \(res.removed) 个工作树"
                model.notify(words)
                dismiss()
            } else {
                error = "已释放 \(res.removed) 个，另有 \(res.failed) 个未能释放，请重试。"
                self.bundle = await model.fetchSessionWorktrees(sessionId)
                busy = false
            }
        } catch {
            self.error = error.localizedDescription
            busy = false
        }
    }
}

/** User-controlled worktree disposition sheet presented when deleting a session that owns active worktrees. */
private struct SessionDeleteWorktreeSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let task: NativeJSON
    let defaultClean: Bool
    let onDone: () -> Void

    @State private var loading = true
    @State private var bundle: PhoneWorktreeBundle?
    @State private var mode = "clean"
    @State private var selected = Set<String>()
    @State private var discardConfirmed = Set<String>()
    @State private var deleteBranches = Set<String>()
    @State private var busy = false

    private var sessionId: String { task["id"].string ?? "" }
    private var activeSlots: [PhoneWorktreeBundleSlot] { bundle?.activeSlots ?? [] }
    private var cleanCount: Int { activeSlots.filter(\.isClean).count }
    private var keptCount: Int { max(0, activeSlots.count - cleanCount) }
    private var ready: Bool {
        guard mode == "selected" else { return true }
        for slot in activeSlots where selected.contains(slot.folderId) {
            if slot.blocked || slot.busy != nil { return false }
            if slot.needsDirtyDiscard && !discardConfirmed.contains(slot.folderId) { return false }
        }
        return true
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(PhoneSessionMenu.deleteQuestion(task))
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.ink2)
                }

                if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在检查会话工作树…").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                } else if !activeSlots.isEmpty {
                    Section(activeSlots.count > 1 ? "会话工作树处置（\(activeSlots.count) 仓）" : "会话工作树处置") {
                        if cleanCount > 0 {
                            optionRow("clean", "同时释放空白/已合并工作树（推荐）",
                                      keptCount > 0
                                          ? "释放 \(cleanCount) 个干净工作树，其余 \(keptCount) 个保留在项目残留中。"
                                          : "释放 \(cleanCount) 个干净工作树，不留磁盘残留。")
                        }
                        optionRow("keep", "保留工作树", "仅删除会话记录，工作树移至项目残留项供后续沿用或移除。")
                        optionRow("selected", "自主选择释放项", "按仓库勾选要释放或丢弃的工作树。")
                    }

                    if mode == "selected" {
                        Section("按仓库选择") {
                            ForEach(activeSlots) { slot in
                                let picked = selected.contains(slot.folderId)
                                let disabled = slot.blocked || slot.busy != nil
                                let badge = PhoneWorktreeSlots.tierBadge(slot.tier)
                                VStack(alignment: .leading, spacing: 6) {
                                    Button {
                                        guard !disabled else { return }
                                        if picked { selected.remove(slot.folderId) } else { selected.insert(slot.folderId) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            Image(systemName: picked ? "checkmark.square.fill" : "square")
                                                .foregroundStyle(disabled ? PhoneTheme.faint : (picked ? PhoneTheme.accent : PhoneTheme.muted))
                                            Text(PhoneConversation.visible(slot.folderName))
                                                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                            Spacer(minLength: 4)
                                            Text(badge.label)
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(wtTierColor(badge.tone) ?? PhoneTheme.muted)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(busy || disabled)

                                    if picked && !disabled {
                                        if slot.ownBranch && slot.merged != nil {
                                            Toggle("删已合并/空白分支", isOn: Binding(
                                                get: { deleteBranches.contains(slot.folderId) },
                                                set: { if $0 { deleteBranches.insert(slot.folderId) } else { deleteBranches.remove(slot.folderId) } }
                                            ))
                                            .font(.caption)
                                        }
                                        if slot.needsDirtyDiscard {
                                            Toggle("确认丢弃未提交/被忽略文件", isOn: Binding(
                                                get: { discardConfirmed.contains(slot.folderId) },
                                                set: { if $0 { discardConfirmed.insert(slot.folderId) } else { discardConfirmed.remove(slot.folderId) } }
                                            ))
                                            .font(.caption)
                                            .tint(PhoneTheme.red)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("删除会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { onDone(); dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .destructive) {
                        Task { await confirm() }
                    } label: {
                        if busy { ProgressView().controlSize(.small) }
                        else { Text(mode == "keep" ? "删除" : "删除并清理").fontWeight(.semibold).foregroundStyle(PhoneTheme.red) }
                    }
                    .disabled(busy || !ready)
                }
            }
            .task(id: sessionId) {
                loading = true
                mode = defaultClean ? "clean" : "keep"
                let loaded = await model.fetchSessionWorktrees(sessionId)
                bundle = loaded
                if let loaded {
                    selected = Set(loaded.activeSlots.filter(\.isClean).map(\.folderId))
                    deleteBranches = Set(loaded.activeSlots.filter { $0.ownBranch && $0.merged != nil }.map(\.folderId))
                    if loaded.activeSlots.filter(\.isClean).isEmpty { mode = "keep" }
                }
                loading = false
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func optionRow(_ id: String, _ title: String, _ detail: String) -> some View {
        Button { mode = id } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: mode == id ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(mode == id ? PhoneTheme.accent : PhoneTheme.faint)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    Text(detail).font(.caption).foregroundStyle(PhoneTheme.muted)
                }
                Spacer(minLength: 0)
            }
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }

    private func confirm() async {
        guard !busy, ready else { return }
        busy = true
        var wtObj: [String: NativeJSON] = [
            "mode": .string(mode),
            "requestId": .string(UUID().uuidString.lowercased()),
        ]
        if mode == "selected" {
            let picks: [NativeJSON] = activeSlots.filter { selected.contains($0.folderId) }.map { slot in
                var item: [String: NativeJSON] = [
                    "folderId": .string(slot.folderId),
                    "deleteBranch": .bool(slot.ownBranch && slot.merged != nil && deleteBranches.contains(slot.folderId)),
                ]
                let totalDiscard = slot.files + slot.ignored
                if totalDiscard > 0 {
                    item["discard"] = .number(Double(totalDiscard))
                    item["digest"] = .string(slot.digest)
                }
                return .object(item)
            }
            wtObj["slots"] = .array(picks)
        }
        await model.delete(task, worktree: .object(wtObj))
        onDone()
        dismiss()
    }
}

private func wtTierColor(_ tone: String) -> Color? {
    switch tone {
    case "ok": PhoneTheme.green
    case "warn": PhoneTheme.amber
    case "err": PhoneTheme.red
    default: nil
    }
}

/** 下一条消息开始新的上下文, with 保留上下文 while this phone chose it and nothing was sent. */
struct ClearingDrawer: View {
    @EnvironmentObject private var model: PhoneModel
    let sessionId: String
    let engine: String
    var body: some View {
        let hostCleared = PhoneConversation.clearedNote(model.detail, engine: engine)
        if model.clearing.contains(sessionId) || hostCleared != nil {
            HStack(alignment: hostCleared == nil ? .center : .top, spacing: 10) {
                Image(systemName: "eraser").foregroundStyle(PhoneTheme.muted).scaledFont(14)
                VStack(alignment: .leading, spacing: 2) {
                    Text("下一条消息开始新的上下文").foregroundStyle(PhoneTheme.ink).scaledFont(14, weight: .medium)
                    if let hostCleared { Text(hostCleared.line).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                }
                Spacer(minLength: 0)
                if hostCleared == nil {
                    Button("保留上下文") { model.toggleClearing(sessionId) }
                        .buttonStyle(PhoneChipStyle())
                }
            }.padding(.horizontal, 16).accessibilityElement(children: .contain)
        }
    }
}

/**
 * The values of a Harness's setting in a menu or a list, under its own headings. `title` heads the values without one, and
 * with `prefixed` it goes before every heading, where another account's values follow in the same menu.
 */
struct OptionSections<Row: Identifiable & Sendable, Content: View>: View {
    private let groups: [PhoneOptionGroup<Row>]
    private let title: String?
    private let prefixed: Bool
    private let content: (Row) -> Content

    init(rows: [Row], title: String?, prefixed: Bool = false, @ViewBuilder content: @escaping (Row) -> Content) where Row == PhoneConfigRow {
        self.init(groups: PhoneOptionGroups.of(rows), title: title, prefixed: prefixed, content: content)
    }
    init(picks: [Row], title: String?, @ViewBuilder content: @escaping (Row) -> Content) where Row == PhoneConfigPick {
        self.init(groups: PhoneOptionGroups.of(picks), title: title, prefixed: false, content: content)
    }
    private init(groups: [PhoneOptionGroup<Row>], title: String?, prefixed: Bool, content: @escaping (Row) -> Content) {
        self.groups = groups; self.title = title; self.prefixed = prefixed; self.content = content
    }
    var body: some View {
        ForEach(groups) { group in
            if let words = words(group.title) { Section(words) { ForEach(group.rows, content: content) } }
            else if groups.count == 1 { ForEach(group.rows, content: content) }
            else { Section { ForEach(group.rows, content: content) } }
        }
    }
    private func words(_ heading: String?) -> String? {
        guard let heading else { return title }
        return prefixed ? [title, heading].compactMap { $0 }.joined(separator: " · ") : heading
    }
}

/** 权限, 模型 and 思考 the Harness reported for this session, each its own menu in the input box. */
struct ConfigChips: View {
    @EnvironmentObject private var model: PhoneModel
    @State private var settingNote: String?
    let controls: [PhoneConfigControl]
    let chip: (AnyView) -> AnyView
    var body: some View {
        // Same-preset accounts of a Harness that switches in a session: the one it runs as first, then each with its own models.
        let accounts = PhoneSessionAccounts.others(model.detail, harnesses: model.snapshot["catalog"]["harnesses"].array)
        let blocked = PhoneSessionAccounts.blocked(model.detail["summary"])
        ForEach(controls) { control in
            Menu {
                let main = control.rows.filter { !$0.more }, more = control.rows.filter(\.more)
                let scoped = control.kind == .model && !accounts.isEmpty
                OptionSections(rows: main, title: scoped ? model.engineName(model.runningEngine(model.detail["summary"])) : control.title,
                    prefixed: scoped) { row in rowButton(control, row) }
                if !more.isEmpty { Menu("更多") { OptionSections(rows: more, title: nil) { row in rowButton(control, row) } } }
                if scoped {
                    ForEach(accounts) { account in
                        OptionSections(rows: account.rows, title: account.name, prefixed: true) { row in
                            Button(row.name) { Task { await model.setAccount(account.account, value: row.value) } }
                                .disabled(blocked != nil)
                                .accessibilityHint(blocked ?? account.storeWords)
                        }
                    }
                    if let blocked { Section { Text(blocked) } }
                }
                if let note = control.note, let detail = control.noteDetail {
                    Section { Button(note, systemImage: "info.circle") { settingNote = detail } }
                }
            } label: {
                chip(AnyView(HStack(spacing: 6) {
                    if control.kind == .permission { Image(systemName: control.amber ? "exclamationmark.shield" : "shield").font(.caption) }
                    if control.kind == .thinking { Image(systemName: "brain").font(.caption) }
                    Text(control.label)
                        .foregroundStyle(control.amber ? PhoneTheme.amber : PhoneTheme.ink2)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: control.kind == .model ? 168 : nil, alignment: .leading)
                    if model.configInFlight == control.configId {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.muted).frame(width: 11, height: 11)
                    } else {
                        Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2)
                    }
                }))
            }
            .buttonStyle(.plain)
            .fixedSize(horizontal: true, vertical: false)
            .transaction { $0.animation = nil }
            .disabled(!model.pending.isEmpty || !model.transportReady)
            .opacity(model.transportReady && model.pending.isEmpty ? 1 : 0.45)
            .accessibilityLabel([control.title, control.label, control.note].compactMap { $0 }.joined(separator: " · "))
        }
        .alert("启动设置", isPresented: Binding(get: { settingNote != nil }, set: { if !$0 { settingNote = nil } })) {
            Button("知道了", role: .cancel) { settingNote = nil }
        } message: { Text(settingNote ?? "") }
    }
    private func rowButton(_ control: PhoneConfigControl, _ row: PhoneConfigRow) -> some View {
        let subtitle = control.kind == .permission ? nil : row.line
        return Button { if !row.current || control.kind == .permission || control.source == .launch { Task { await model.setConfig(control.configId, value: row.value) } } } label: {
            if row.current { Label { Text(row.name); if let line = subtitle { Text(line) } } icon: { Image(systemName: "checkmark") } }
            else { Label { Text(row.name); if let line = subtitle { Text(line) } } icon: { EmptyView() } }
        }.disabled(!model.canChooseConfig(control.configId, value: row.value))
    }
}

/** 内容中包含: the Host's full-text hits under the list's own matches. */
struct ContentSearchSection: View {
    @EnvironmentObject private var model: PhoneModel
    let query: String
    var body: some View {
        let search = model.contentSearch
        Section {
            if model.verifiedUntil == nil {
                Text("查看内容后可以搜索正文").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            } else if !search.hits.isEmpty {
                // Keep prior hits subtly dimmed while debouncing/searching the next keystroke (SWR).
                Group {
                    ForEach(search.hits) { hit in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(hit.title.isEmpty ? "未命名会话" : hit.title).font(.subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                if hit.archived { Text("已归档").font(.caption).foregroundStyle(PhoneTheme.muted) }
                            }
                            (Text(hit.before) + Text(hit.match).foregroundColor(PhoneTheme.ink).bold() + Text(hit.after))
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(2)
                        }.tag(hit.sessionId).accessibilityElement(children: .combine)
                    }
                    if search.truncated { Text("已显示部分结果，请缩小搜索范围。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                }
                .opacity((search.loading || search.query != query) ? 0.55 : 1)
            } else if search.loading || search.query != query {
                Text("正在搜索正文…").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            } else if let error = search.error {
                Text(error).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            } else {
                Text("没有匹配的正文").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        } header: {
            Text("内容中包含").font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.muted).textCase(nil)
        }
        .listRowBackground(Color.clear)
    }
}
