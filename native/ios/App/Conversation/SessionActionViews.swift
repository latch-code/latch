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

    private var tint: Color {
        if stale { return PhoneTheme.muted }
        if waiting { return PhoneTheme.amber }
        if rawStatus == "failed" { return PhoneTheme.red }
        if !stopping && rawStatus == "running" && connected { return PhoneTheme.accent }
        return PhoneTheme.muted
    }

    private var surface: Color {
        if stale { return PhoneTheme.sunken }
        if waiting { return PhoneTheme.amber.opacity(0.14) }
        if rawStatus == "failed" { return PhoneTheme.red.opacity(0.14) }
        if !stopping && rawStatus == "running" && connected { return PhoneTheme.accent.opacity(0.14) }
        return PhoneTheme.sunken
    }

    var body: some View {
        Text(stale ? "状态未知" : status)
            .font(compact ? .caption2.weight(.medium) : .caption.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, compact ? 6 : 8)
            .padding(.vertical, compact ? 2 : 3)
            .background(surface, in: Capsule())
            .lineLimit(1)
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
                Image(systemName: "exclamationmark.circle.fill").font(.system(size: 13)).foregroundStyle(PhoneTheme.amber)
            } else if rawStatus == "failed" {
                Image(systemName: "xmark.circle.fill").font(.system(size: 13)).foregroundStyle(PhoneTheme.red)
            } else if rawStatus == "done" {
                Image(systemName: "checkmark.circle.fill").font(.system(size: 13)).foregroundStyle(PhoneTheme.muted)
            } else if rawStatus == "cancelled" {
                Image(systemName: "stop.circle").font(.system(size: 13)).foregroundStyle(PhoneTheme.muted)
            } else {
                Image(systemName: "person.2").font(.system(size: 12)).foregroundStyle(PhoneTheme.muted)
            }
        }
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
                            Image(systemName: "person.2").font(.system(size: 12, weight: .medium)).foregroundStyle(PhoneTheme.muted)
                        }
                    }.frame(width: 18).accessibilityHidden(true)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) {
                            Text("\(messages.count) 个子 Agent").scaledFont(14, weight: .semibold)
                            ForEach(counts, id: \.status) { item in
                                let color = item.status == "waiting" ? PhoneTheme.amber
                                    : item.status == "failed" ? PhoneTheme.red
                                    : item.status == "running" ? PhoneTheme.accent : PhoneTheme.muted
                                Text("\(item.count) \(item.words)")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(color)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(color.opacity(0.12), in: Capsule())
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
                    Image(systemName: open ? "chevron.down" : "chevron.right")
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
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(PhoneTheme.line))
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
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                    .lineLimit(1)
                            }
                            if let ws = row.workspaceMode {
                                Text(ws)
                                    .font(.caption2)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .padding(.horizontal, 5).padding(.vertical, 2)
                                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            if row.stepCount > 0 {
                                Text("\(row.stepCount) 步").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                            }
                            if let ms = row.durationMs, let duration = PhoneSubagents.formatDuration(seconds: Double(ms) / 1000) {
                                Text(duration).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                            } else if live, let startedAt = row.startedAt {
                                SubagentElapsedText(since: startedAt, clockOffset: phone.model?.hostClockOffset ?? 0)
                            }
                            if let status = row.status {
                                SubagentStatusBadge(status: status, rawStatus: row.rawStatus, waiting: row.waiting, stopping: row.stopping, connected: state.connected, compact: true)
                            }
                            Image(systemName: "chevron.right").scaledFont(9, weight: .semibold, relativeTo: .caption2).foregroundStyle(PhoneTheme.faint)
                        }
                        .frame(minHeight: 38)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if row.canStop {
                        Button {
                            Task { await phone.model?.stopSubagent(row.id) }
                        } label: {
                            Text("停止")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .padding(.horizontal, 10)
                                .frame(height: 28)
                                .background(PhoneTheme.canvas, in: Capsule())
                                .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong))
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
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
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(PhoneTheme.line))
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
                        .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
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
                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
        }.buttonStyle(PhonePressStyle())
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
    }
}

/** 重命名 and 删除, asked once for the list and the conversation alike. */
struct SessionDialogs: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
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
            // A dialog, as the web's: an action sheet has no place to anchor beside an iPad's list.
            .alert("删除会话", isPresented: Binding(get: { model.deleting != nil }, set: { if !$0 { model.deleting = nil } })) {
                Button("删除", role: .destructive) {
                    if let task = model.deleting { Task { await model.delete(task) } }
                    model.deleting = nil
                }
                Button("取消", role: .cancel) { model.deleting = nil }
            } message: { Text(model.deleting.map(PhoneSessionMenu.deleteQuestion) ?? "") }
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
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "eraser").foregroundStyle(PhoneTheme.muted).scaledFont(14)
                VStack(alignment: .leading, spacing: 2) {
                    Text("下一条消息开始新的上下文").foregroundStyle(PhoneTheme.ink).scaledFont(14, weight: .medium)
                    if let hostCleared { Text(hostCleared.line).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                }
                Spacer(minLength: 0)
                if hostCleared == nil {
                    Button("保留上下文") { model.toggleClearing(sessionId) }
                        .buttonStyle(PhoneActionStyle(.secondary))
                }
            }.padding(.horizontal, 16).accessibilityElement(children: .contain)
        }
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
                Section(scoped ? model.engineName(model.runningEngine(model.detail["summary"])) : control.title) { ForEach(main) { row in rowButton(control, row) } }
                if !more.isEmpty { Menu("更多") { ForEach(more) { row in rowButton(control, row) } } }
                if scoped {
                    ForEach(accounts) { account in
                        Section(account.name) {
                            ForEach(account.rows) { row in
                                Button(row.name) { Task { await model.setAccount(account.account, value: row.value) } }
                                    .disabled(blocked != nil)
                                    .accessibilityHint(blocked ?? account.storeWords)
                            }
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
