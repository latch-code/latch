import LatchNativeCore
import SwiftUI

struct SubagentDestination: Hashable, Identifiable {
    let session: String
    let path: [String]
    var id: Self { self }

    @MainActor func message(in model: PhoneModel) -> NativeJSON? {
        guard model.hasContentWindow, model.sessionId == session, model.detail["summary"]["id"].string == session,
              let first = path.first else { return nil }
        let latest = model.detail["messages"].array
        var member = latest.first { $0["id"].string == first } ?? model.earlier?.messages.first { $0["id"].string == first }
        for id in path.dropFirst() {
            member = member?["subagent"]["steps"].array.first { $0["id"].string == id }
        }
        guard let member, case .object = member["subagent"] else { return nil }
        return member
    }
}

extension EnvironmentValues {
    @Entry var subagentPageSelection: Binding<SubagentDestination?>?
}

/** Reading a child keeps the parent conversation, draft and stream mounted. Only Host-reported child controls act here. */
struct SubagentConversationPage: View {
    @EnvironmentObject private var model: PhoneModel
    let target: SubagentDestination
    let followUp: (() -> Void)?

    var body: some View {
        let message = target.message(in: model)
        let parent = target.path.count > 1
            ? SubagentDestination(session: target.session, path: Array(target.path.dropLast())).message(in: model)?["subagent"]["title"].string
            : nil
        let sender = PhoneConversation.visible(parent ?? "主 Agent")
        let approvals = model.detail["approvals"].array.filter { $0["subagentId"].string == target.path.last }
        let row = message.flatMap {
            PhoneSubagents.row($0, requested: model.subagentStops.contains($0["id"].string ?? ""),
                               canStop: model.connected && model.hasScope("view"), approval: approvals.first)
        }
        ScrollView {
            if let row {
                VStack(alignment: .leading, spacing: 16) {
                    let metadata = [row.role, row.model, row.workspaceMode, row.stepCount > 0 ? "\(row.stepCount) 步" : nil].compactMap { $0 }.map { PhoneConversation.visible($0) }
                    HStack(alignment: .firstTextBaseline) {
                        if !metadata.isEmpty { Text(metadata.joined(separator: " · ")) }
                        Spacer(minLength: 0)
                        if let status = row.status {
                            Text(statusText(status)).foregroundStyle(row.waiting ? PhoneTheme.amber : row.status == "失败" ? PhoneTheme.red : PhoneTheme.muted)
                        }
                    }.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    if let error = row.error, !error.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Label("执行失败", systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                            ConversationText(text: PhoneConversation.visible(error), size: 15)
                        }
                    }
                    if let result = row.result, !result.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            author(row.title + " · 结论")
                            MarkdownView(text: result, size: 16)
                        }
                    }
                    if let prompt = row.prompt, !prompt.isEmpty {
                        instruction(prompt, label: sender + " 委派")
                    } else if let brief = row.description, !brief.isEmpty, brief != row.title {
                        instruction(brief, label: "任务")
                    }
                    ForEach(PhoneConversation.keyed(approvals, key: { $0["id"].string ?? "" })) { entry in
                        ApprovalDrawer(approval: entry.element, total: approvals.count)
                    }
                    let entries = entries(for: row)
                    ForEach(PhoneConversation.keyed(entries, key: { $0.key })) { item in
                        switch item.element {
                        case let .step(step): stepRow(step, title: row.title, sender: sender)
                        case let .tools(steps):
                            DisclosureGroup {
                                ForEach(PhoneConversation.keyed(steps, key: { $0["id"].string ?? "" })) { step in
                                    SubagentToolStep(step: step.element)
                                }
                            } label: {
                                Label(PhoneWorkRuns.words(steps), systemImage: "list.bullet").font(PhoneTheme.caption)
                            }.tint(PhoneTheme.ink2)
                        }
                    }
                    if row.observability == "envelope" {
                        Text("当前 Harness 只报告委派和回报。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    } else if entries.isEmpty && row.result?.isEmpty != false && row.error?.isEmpty != false {
                        Text("尚未收到子 Agent 的工作记录。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    if message?["subagent"]["truncated"].bool == true {
                        Text("仅显示已保留的步骤。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                }
                .frame(maxWidth: 680, alignment: .leading).frame(maxWidth: .infinity)
                .padding(20)
            } else {
                Text("当前无法读取这条子 Agent 记录。").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted).padding(20)
            }
        }
        .foregroundStyle(PhoneTheme.ink)
        .background(PhoneTheme.canvas)
        .navigationTitle(PhoneConversation.visible(row?.title ?? "子 Agent"))
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            if row != nil, let followUp {
                Button("回主对话追问", systemImage: "arrow.uturn.backward", action: followUp)
                    .buttonStyle(PhoneActionStyle(.secondary)).padding(.vertical, 8)
                    .frame(maxWidth: .infinity).background(PhoneTheme.canvas)
            }
        }
        .toolbar {
            if let row, row.canStop {
                ToolbarItem(placement: .primaryAction) {
                    Button("停止", role: .destructive) { Task { await model.stopSubagent(row.id) } }
                }
            }
        }
    }

    private func statusText(_ status: String) -> String {
        !model.connected && ["运行中", "等你处理", "正在停止…"].contains(status) ? "上次状态 · " + status : status
    }

    private func author(_ title: String) -> some View {
        Label(PhoneConversation.visible(title), systemImage: "person.2").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
    }

    @ViewBuilder private func instruction(_ words: String, label: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            if words.count > 240 {
                DisclosureGroup {
                    ConversationText(text: PhoneConversation.visible(words), size: 15)
                } label: {
                    Text(PhoneConversation.visible(words)).lineLimit(2).font(PhoneTheme.body)
                }.tint(PhoneTheme.ink2)
            } else {
                ConversationText(text: PhoneConversation.visible(words), size: 15)
            }
        }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 14))
    }

    private enum Entry {
        case step(NativeJSON), tools([NativeJSON])
        var key: String {
            switch self {
            case let .step(message): return "step:" + (message["id"].string ?? "")
            case let .tools(messages): return "tools:" + (messages.first?["id"].string ?? "")
            }
        }
    }

    private func entries(for row: PhoneSubagentRow) -> [Entry] {
        var entries: [Entry] = [], ordinary: [NativeJSON] = []
        let lastReply = row.steps.lastIndex { ["assistant", "user"].contains($0["role"].string ?? "") && $0["text"].string?.isEmpty == false }
        let live = ["运行中", "等你处理"].contains(row.status ?? "")
        func flush() {
            if !ordinary.isEmpty { entries.append(.tools(ordinary)); ordinary.removeAll() }
        }
        for (index, step) in row.steps.enumerated() {
            if index == lastReply, step["role"].string == "assistant", let result = row.result, !result.isEmpty,
               step["text"].string?.trimmingCharacters(in: .whitespacesAndNewlines) == result { continue }
            if !(live && index == row.steps.count - 1) && step["role"].string == "tool" && PhoneWorkRuns.canGroupStep(step) { ordinary.append(step) }
            else { flush(); entries.append(.step(step)) }
        }
        flush()
        return entries
    }

    @ViewBuilder private func stepRow(_ step: NativeJSON, title: String, sender: String) -> some View {
        if case .object = step["subagent"], let id = step["id"].string {
            NavigationLink(value: SubagentDestination(session: target.session, path: target.path + [id])) {
                PhoneNavigationLabel {
                    HStack(spacing: 8) {
                        Label(PhoneConversation.visible(step["subagent"]["title"].string ?? "子 Agent"), systemImage: "person.2")
                            .font(.subheadline.weight(.medium))
                        Spacer(minLength: 4)
                        let approval = model.detail["approvals"].array.first { $0["subagentId"].string == id }
                        if let nested = PhoneSubagents.row(step, requested: model.subagentStops.contains(id), canStop: false, approval: approval),
                           let status = nested.status {
                            Text(statusText(status)).font(PhoneTheme.caption)
                                .foregroundStyle(nested.waiting ? PhoneTheme.amber : status == "失败" ? PhoneTheme.red : PhoneTheme.muted)
                        }
                    }
                }
            }.buttonStyle(.plain)
        } else if step["role"].string == "tool" {
            SubagentToolStep(step: step)
        } else if let words = step["text"].string, !words.isEmpty {
            if step["role"].string == "user" {
                instruction(words, label: sender + " 追加")
                if step["state"].string == "failed" { Text("发送失败").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
            } else if step["role"].string == "assistant" {
                VStack(alignment: .leading, spacing: 6) { author(title); MarkdownView(text: words, size: 16) }
            } else {
                Text(PhoneConversation.visible(words)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
    }
}

private struct SubagentToolStep: View {
    let step: NativeJSON
    var body: some View {
        let tool = step["tool"]
        let label = PhoneConversation.toolLabel(step)
        let diffs = tool["diffs"].array
        let output = tool["output"].string ?? step["text"].string ?? ""
        let heading = [label.verb, label.object].compactMap { $0 }.joined(separator: " ")
        let state = PhoneWorkRuns.shownState(step)
        let statuses = ["failed": "失败", "awaiting-approval": "等你处理", "cancelled": "已停止", "queued": "排队中",
                        "running": "执行中", "unknown": "结果未知", "interrupted": "已中断", "rejected": "已拒绝",
                        "expired": "已过期", "blocked": "已拦下"]
        let words = HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(PhoneConversation.visible(heading)).font(label.mono ? PhoneTheme.caption.monospaced() : PhoneTheme.caption)
            if let status = statuses[state] {
                Text(status).font(PhoneTheme.caption).foregroundStyle(state == "failed" ? PhoneTheme.red : state == "awaiting-approval" ? PhoneTheme.amber : PhoneTheme.muted)
            }
        }
        if output.isEmpty && diffs.isEmpty {
            words
        } else {
            DisclosureGroup {
                VStack(alignment: .leading, spacing: 6) {
                    if !output.isEmpty { ConversationText(text: PhoneConversation.visible(output), size: 13) }
                    ForEach(Array(diffs.enumerated()), id: \.offset) { _, diff in DiffPreview(diff: diff) }
                }
            } label: { words }.tint(PhoneTheme.ink2)
        }
    }
}
