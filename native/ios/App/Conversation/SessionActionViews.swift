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

/** Several consecutive subagents gathered into one block, open while any runs or waits. */
struct SubagentGroupView: View {
    @Environment(\.phoneSubagents) private var state
    let messages: [NativeJSON]
    let frozen: Bool
    @State private var choice: Bool?
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("subagent")
        #endif
        let approvals = state.approvals
        let busy = !frozen && messages.contains { message in
            let id = message["id"].string
            let hasApproval = id != nil && approvals.contains { $0["subagentId"].string == id }
            return hasApproval || ["running", "waiting"].contains(message["subagent"]["status"].string ?? "")
        }
        let open = choice ?? busy
        let counts = PhoneSubagents.groupCounts(messages, approvals: approvals)
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.easeOut(duration: 0.15)) { choice = !open } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "person.2").font(.system(size: 12)).foregroundStyle(PhoneTheme.muted).frame(width: 18)
                    Text("\(messages.count) 个子 Agent").foregroundStyle(PhoneTheme.ink).scaledFont(14, weight: .medium)
                    if counts.isEmpty {
                        Text("还没开始").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    } else {
                        HStack(spacing: 8) {
                            ForEach(counts, id: \.status) { item in
                                Text("\(item.count) \(item.words)").font(PhoneTheme.caption)
                                    .foregroundStyle(item.status == "waiting" ? PhoneTheme.amber : item.status == "failed" ? PhoneTheme.red : PhoneTheme.muted)
                            }
                        }
                    }
                    Spacer(minLength: 4)
                    Image(systemName: open ? "chevron.down" : "chevron.right").scaledFont(9, weight: .semibold, relativeTo: .caption2).foregroundStyle(PhoneTheme.faint)
                }.frame(minHeight: 36).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(open ? "已展开" : "已收起")
            if open {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(messages.enumerated()), id: \.offset) { _, message in
                        SubagentRowView(message: message, inGroup: true)
                    }
                }
                .padding(.leading, 14)
                .overlay(alignment: .leading) { Rectangle().fill(PhoneTheme.line).frame(width: 1).padding(.leading, 8) }
            }
        }
    }
}

/** A subagent on the turn's rail: its name, live ticker, 停止 where its Harness can stop it alone, and a sheet for full inspection. */
struct SubagentRowView: View {
    @Environment(\.phoneSubagents) private var state
    @Environment(\.phoneModel) private var phone
    let message: NativeJSON
    var inGroup = false
    @State private var inspecting = false
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("subagent")
        #endif
        let rowID = message["id"].string
        let approval = rowID.flatMap { id in state.approvals.first { $0["subagentId"].string == id } }
        if let row = PhoneSubagents.row(message, requested: rowID.map { state.stops.contains($0) } ?? false,
            canStop: state.canStop, approval: approval) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    Button { inspecting = true } label: {
                        HStack(spacing: 8) {
                            Group {
                                if row.stopping || (message["subagent"]["status"].string == "running" && state.connected) {
                                    ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                                } else {
                                    Image(systemName: "person.2").font(.system(size: 12)).foregroundStyle(PhoneTheme.muted)
                                }
                            }.frame(width: 18)
                            (inGroup ? Text(PhoneConversation.visible(row.title)) : Text("子 Agent ") + Text(PhoneConversation.visible(row.title)))
                                .foregroundStyle(PhoneTheme.ink2).lineLimit(1).scaledFont(14, weight: inGroup ? .medium : .regular)
                            if let role = row.role {
                                Text(PhoneConversation.visible(role)).font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 4)).lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            if row.stepCount > 0 {
                                Text("\(row.stepCount) 步").font(PhoneTheme.caption).monospacedDigit().foregroundStyle(PhoneTheme.faint)
                            }
                            if let status = row.status {
                                Text(status).font(PhoneTheme.caption)
                                    .foregroundStyle(row.waiting ? PhoneTheme.amber : row.status == "失败" ? PhoneTheme.red : PhoneTheme.muted).lineLimit(1)
                            }
                            Image(systemName: "chevron.right").scaledFont(9, weight: .semibold, relativeTo: .caption2).foregroundStyle(PhoneTheme.faint)
                        }.frame(minHeight: 36).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if row.canStop {
                        Button("停止") { Task { await phone.model?.stopSubagent(row.id) } }
                            .buttonStyle(PhoneActionStyle(.secondary))
                            .accessibilityLabel("停止子 Agent " + row.title)
                    }
                }
                if let ticker = row.ticker {
                    Text(PhoneConversation.visible(ticker)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1).padding(.leading, 26)
                        .padding(.top, -6).padding(.bottom, 6)
                }
            }
            .sheet(isPresented: $inspecting) {
                SubagentDetailSheet(messageId: row.id, fallback: message)
            }
        }
    }
}

/** Bottom sheet inspecting a subagent's full task brief, execution steps, nested subagents, and final result. */
struct SubagentDetailSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let messageId: String
    let fallback: NativeJSON
    @State private var nestedTarget: IdentifiableSubagent?

    private struct IdentifiableSubagent: Identifiable {
        let id: String
        let message: NativeJSON
    }

    private func findMessage(_ id: String, in rows: [NativeJSON]) -> NativeJSON? {
        for item in rows {
            if item["id"].string == id, item["subagent"] != .null { return item }
            if item["subagent"] != .null, let found = findMessage(id, in: item["subagent"]["steps"].array) { return found }
        }
        return nil
    }

    var body: some View {
        let current = findMessage(messageId, in: model.detail["messages"].array) ?? fallback
        let approval = model.detail["approvals"].array.first { $0["subagentId"].string == messageId }
        let row = PhoneSubagents.row(current, requested: model.subagentStops.contains(messageId),
            canStop: model.connected && model.hasScope("view") && model.verifiedUntil != nil, approval: approval)
        NavigationStack {
            ScrollView {
                if let row {
                    VStack(alignment: .leading, spacing: 16) {
                        HStack(spacing: 8) {
                            if let role = row.role { badge(PhoneConversation.visible(role)) }
                            if let ws = row.workspaceMode { badge(ws) }
                            if let modelName = row.model { badge(PhoneConversation.visible(modelName)) }
                            if row.stepCount > 0 { Text("\(row.stepCount) 步").font(PhoneTheme.caption).monospacedDigit().foregroundStyle(PhoneTheme.muted) }
                            Spacer(minLength: 4)
                            if let status = row.status {
                                Text(status).font(PhoneTheme.caption)
                                    .foregroundStyle(row.waiting ? PhoneTheme.amber : row.status == "失败" ? PhoneTheme.red : PhoneTheme.muted)
                            }
                        }
                        if let description = row.description, description != row.prompt, description != row.title {
                            Text(PhoneConversation.visible(description)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        }
                        if let prompt = row.prompt, !prompt.isEmpty {
                            section("委托指令") {
                                ConversationText(text: PhoneConversation.visible(prompt), size: 14)
                            }
                        }
                        section("执行步骤") {
                            if row.steps.isEmpty && row.result == nil && row.error == nil {
                                let note = row.observability == "envelope"
                                    ? (["运行中", "等你处理"].contains(row.status ?? "") ? "正在后台执行，完成后展示结论回报" : "当前 Harness 未公开内部工具步骤")
                                    : "还没有说做了什么"
                                Text(note).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            } else {
                                VStack(alignment: .leading, spacing: 8) {
                                    ForEach(Array(row.steps.enumerated()), id: \.offset) { _, step in
                                        stepRow(step, finalResult: row.result)
                                    }
                                }
                            }
                        }
                        if let error = row.error, !error.isEmpty {
                            section("执行失败") {
                                Text(PhoneConversation.visible(error)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
                            }
                        }
                        if let result = row.result, !result.isEmpty {
                            section("结论回报") {
                                MarkdownView(text: result, size: 14)
                            }
                        }
                        if let approval {
                            ApprovalDrawer(approval: approval, total: 1)
                        }
                    }
                    .padding(20)
                }
            }
            .foregroundStyle(PhoneTheme.ink)
            .background(PhoneTheme.canvas)
            .navigationTitle(PhoneConversation.visible(row?.title ?? "子 Agent"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                if let row, row.canStop {
                    ToolbarItem(placement: .primaryAction) {
                        Button("停止", role: .destructive) { Task { await model.stopSubagent(row.id) } }
                    }
                }
            }
            .sheet(item: $nestedTarget) { nested in
                SubagentDetailSheet(messageId: nested.id, fallback: nested.message)
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func badge(_ text: String) -> some View {
        Text(text).font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.muted)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 4))
    }

    @ViewBuilder private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider()
            Text(title).font(PhoneTheme.caption).fontWeight(.medium).foregroundStyle(PhoneTheme.muted)
            content()
        }
    }

    @ViewBuilder private func stepRow(_ step: NativeJSON, finalResult: String?) -> some View {
        if step["subagent"] != .null, let id = step["id"].string {
            Button {
                nestedTarget = IdentifiableSubagent(id: id, message: step)
            } label: {
                PhoneNavigationLabel {
                    Label(PhoneConversation.visible(step["subagent"]["title"].string ?? "子 Agent"), systemImage: "person.2")
                        .font(.subheadline.weight(.medium))
                }
            }.buttonStyle(.plain)
        } else if step["role"].string == "tool" {
            let label = PhoneConversation.toolLabel(step)
            let diffs = step["tool"]["diffs"].array
            VStack(alignment: .leading, spacing: 4) {
                Text([label.verb, label.object].compactMap { $0 }.joined(separator: " ")).font(.footnote).foregroundStyle(PhoneTheme.ink2)
                ForEach(Array(diffs.enumerated()), id: \.offset) { _, diff in DiffPreview(diff: diff) }
            }
        } else if step["role"].string == "user" {
            VStack(alignment: .leading, spacing: 2) {
                Text("追加指令").font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                Text(PhoneConversation.visible(step["text"].string ?? "")).font(.footnote).foregroundStyle(PhoneTheme.ink2)
            }
        } else {
            let text = (step["text"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty && text != finalResult {
                MarkdownView(text: text, size: 13)
            }
        }
    }
}

/** Under a settled turn: 复制, 重试 and 从这里分叉, with the web's confirmation before a retry that may repeat something. */
struct TurnActionBar: View {
    @EnvironmentObject private var model: PhoneModel
    let actions: PhoneTurnActions
    let index: Int
    let turn: PhoneTurn
    @State private var confirming = false
    @State private var copied = false
    /** Where 复制到这里为止的记录 ends; none while only a long session's newest messages are here to copy. */
    private var end: String? {
        guard PhoneConversation.messageWindow(model.detail) == nil else { return nil }
        return (turn.replies.last ?? turn.user)?["id"].string.flatMap { $0.hasPrefix("live:") ? nil : $0 }
    }
    private var canHandOff: Bool {
        model.canRun && model.connected && model.snapshot["catalog"]["features"]["handoffs"].bool && model.currentSummary["personal"] == .null
            && !PhoneHandoffs.materials(turn).isEmpty
    }
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("actions")
        #endif
        HStack(spacing: 0) {
            if let text = actions.copy {
                icon(copied ? "checkmark" : "doc.on.doc", label: copied ? "已复制回复" : "复制回复") {
                    LocalClipboard.copy(text); copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                }
            }
            if let retry = actions.retry {
                icon("arrow.counterclockwise", label: "重试这一轮") { if retry.warning != nil { confirming = true } else { resend(retry) } }
                    .disabled(model.busy || !model.pending.isEmpty)
            }
            if let end = actions.forkFrom {
                icon("arrow.triangle.branch", label: "从这里分叉") {
                    let resolved = model.transcriptTurns.turns.firstIndex(where: { $0.id == turn.id }) ?? index
                    model.beginFork(turn: resolved, upTo: end)
                }
            }
            if canHandOff || end != nil {
                Menu {
                    if canHandOff, let id = model.sessionId {
                        Button("交给代码任务…", systemImage: "arrow.turn.down.right") { model.handoffDraft = PhoneHandoffDraft(sourceSessionId: id, materials: PhoneHandoffs.materials(turn)) }
                    }
                    if let end {
                        Button("复制到这里为止的记录", systemImage: "doc.on.doc") {
                            LocalClipboard.copy(PhoneMarkdown.transcript(model.freshestDetail, harness: model.engineName(model.runningEngine(model.currentSummary)), upTo: end))
                        }
                    }
                } label: {
                    PhoneActionLabel("更多回复操作", systemImage: "ellipsis", iconOnly: true)
                        .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                }.buttonStyle(.plain)
            }
        }
        .confirmationDialog("重试", isPresented: $confirming, titleVisibility: .hidden) {
            if let retry = actions.retry { Button("重试") { resend(retry) } }
            Button("取消", role: .cancel) {}
        } message: { Text(actions.retry?.warning ?? "") }
    }
    private func resend(_ retry: PhoneRetry) { Task { await model.send(text: retry.prompt) } }
    private func icon(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            PhoneActionLabel(label, systemImage: symbol, iconOnly: true)
                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
        }.buttonStyle(.plain)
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
        ForEach(Array(PhoneSessionMenu.sections(task, canRun: model.canRun, clear: clear, copy: copy, retained: PhoneAgentChat.isCurrent(model.snapshot, task: task)).enumerated()), id: \.offset) { _, section in
            Section {
                ForEach(section) { item in
                    Button(role: item.action == .delete ? .destructive : nil) { Task { await model.choose(item.action, task: task) } } label: {
                        if let reason = item.disabledReason { Label { Text(item.label); Text(reason) } icon: { Image(systemName: item.symbol) } }
                        else { Label(item.label, systemImage: item.symbol) }
                    }.disabled(item.disabledReason != nil || model.busy || !model.connected)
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
                    Text(control.label).foregroundStyle(control.amber ? PhoneTheme.amber : PhoneTheme.ink2)
                    Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2)
                }))
            }
            .disabled(model.busy || !model.pending.isEmpty || !model.connected)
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
