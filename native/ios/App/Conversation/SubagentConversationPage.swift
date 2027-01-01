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

    /** Sibling subagent destinations in the same turn (or same parent subagent) for 1-tap prev/next inspection. */
    @MainActor func siblings(in model: PhoneModel) -> [SubagentDestination] {
        guard model.hasContentWindow, model.sessionId == session, model.detail["summary"]["id"].string == session,
              let targetId = path.last else { return [] }
        if path.count > 1 {
            let parentPath = Array(path.dropLast())
            guard let parent = SubagentDestination(session: session, path: parentPath).message(in: model) else { return [] }
            var seen = Set<String>()
            return parent["subagent"]["steps"].array.compactMap { step in
                guard case .object = step["subagent"], let id = step["id"].string, seen.insert(id).inserted else { return nil }
                return SubagentDestination(session: session, path: parentPath + [id])
            }
        }
        guard let group = model.history.delegations.first(where: { group in
            group.members.contains { $0["id"].string == targetId }
        }) else { return [] }
        return group.members.compactMap { message in
            message["id"].string.map { SubagentDestination(session: session, path: [$0]) }
        }
    }
}

extension EnvironmentValues {
    @Entry var subagentPageSelection: Binding<SubagentDestination?>?
}

/** Reading a child keeps the parent conversation, draft and stream mounted. Only Host-reported child controls act here. */
struct SubagentConversationPage: View {
    let target: SubagentDestination
    let followUp: (() -> Void)?
    @State private var selection: SubagentDestination?

    // Each navigation level owns its selection. Moving sideways must keep the sheet and parent stack intact.
    var body: some View {
        let current = selection ?? target
        SubagentDetail(target: current, followUp: followUp, onSelect: { selection = $0 })
            .id(current)
    }
}

private struct SubagentDetail: View {
    @EnvironmentObject private var model: PhoneModel
    let target: SubagentDestination
    let followUp: (() -> Void)?
    let onSelect: (SubagentDestination) -> Void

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
        let siblings = target.siblings(in: model)
        let siblingIndex = siblings.firstIndex(of: target)

        Group {
            if let row {
                let settled = !row.stopping && !["running", "waiting"].contains(row.rawStatus ?? "")
                let live = row.rawStatus == "running" && model.connected && !row.stopping
                let entries = entries(for: row)
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        headerCard(row: row, parent: parent)
                        if let error = row.error, !error.isEmpty {
                            errorCard(error)
                        }
                        ForEach(PhoneConversation.keyed(approvals, key: { $0["id"].string ?? "" })) { entry in
                            ApprovalDrawer(approval: entry.element, total: approvals.count)
                        }
                        // Settled subagents surface their final conclusion right under the header (matching PC SubagentInspector).
                        if settled, let result = row.result, !result.isEmpty {
                            resultCard(title: row.title, result: result)
                        }
                        if let prompt = row.prompt, !prompt.isEmpty {
                            DelegationCard(label: sender + " 委派", words: prompt, defaultCollapsed: settled && row.result?.isEmpty == false)
                        } else if let brief = row.description, !brief.isEmpty, brief != row.title {
                            DelegationCard(label: "任务目标", words: brief, defaultCollapsed: settled && row.result?.isEmpty == false)
                        }
                        if !entries.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                ForEach(PhoneConversation.keyed(entries, key: { $0.key })) { item in
                                    switch item.element {
                                    case let .step(step): stepRow(step, title: row.title, sender: sender)
                                    case let .tools(steps):
                                        DisclosureGroup {
                                            VStack(alignment: .leading, spacing: 8) {
                                                ForEach(PhoneConversation.keyed(steps, key: { $0["id"].string ?? "" })) { step in
                                                    SubagentToolStep(step: step.element)
                                                }
                                            }
                                            .padding(.top, 8)
                                        } label: {
                                            HStack(spacing: 6) {
                                                Image(systemName: "list.bullet")
                                                    .font(.caption.weight(.medium))
                                                    .foregroundStyle(PhoneTheme.muted)
                                                Text(PhoneWorkRuns.words(steps))
                                                    .font(PhoneTheme.caption.weight(.medium))
                                                    .foregroundStyle(PhoneTheme.ink2)
                                                    .multilineTextAlignment(.leading)
                                            }
                                        }
                                        .tint(PhoneTheme.ink2)
                                        .padding(.horizontal, 12).padding(.vertical, 10)
                                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
                                    }
                                }
                            }
                        }
                        if !settled, let result = row.result, !result.isEmpty {
                            resultCard(title: row.title, result: result)
                        }
                        if row.observability == "envelope" {
                            infoBanner("当前 Harness 只报告委派和回报，暂不提供过程步骤。")
                        } else if entries.isEmpty && row.result?.isEmpty != false && row.error?.isEmpty != false {
                            infoBanner(live ? "子 Agent 正在启动，尚未收到工作步骤。" : "尚未收到子 Agent 的工作记录。", active: live)
                        } else if live && row.result?.isEmpty != false && approvals.isEmpty {
                            infoBanner("子 Agent 正在执行，新步骤会实时更新。", active: true)
                        }
                        if row.truncated {
                            infoBanner("记录较长，已保留关键摘要与近期步骤。")
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
            } else {
                PhoneStateView(
                    title: "暂未读取到这条子 Agent 记录",
                    detail: "如果会话刚刚更新或记录较长，可以重新读取后再查看。",
                    symbol: "person.2.slash",
                    action: model.connected ? ("重新读取", { Task { _ = await model.refresh() } }) : nil
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(PhoneTheme.ink)
        .background(PhoneTheme.canvas)
        .navigationTitle(PhoneConversation.visible(row?.title ?? "子 Agent"))
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            if row != nil, let followUp {
                VStack(spacing: 0) {
                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                    Button(action: followUp) {
                        HStack(spacing: 7) {
                            Image(systemName: "arrow.uturn.backward")
                            Text("回主对话追问")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PhoneActionStyle(.secondary))
                    .frame(maxWidth: 680)
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, 12)
                    .frame(maxWidth: .infinity)
                }
                .background(PhoneTheme.canvas)
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let siblingIndex, siblings.count > 1 {
                    HStack(spacing: 2) {
                        Button {
                            if siblingIndex > 0 { onSelect(siblings[siblingIndex - 1]) }
                        } label: {
                            Image(systemName: "chevron.backward").font(.caption.weight(.semibold))
                                .frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(siblingIndex > 0 ? PhoneTheme.ink : PhoneTheme.faint)
                        .disabled(siblingIndex <= 0)
                        .accessibilityLabel("上一个子 Agent")

                        Text("\(siblingIndex + 1)/\(siblings.count)")
                            .font(.caption.weight(.medium).monospacedDigit())
                            .foregroundStyle(PhoneTheme.ink2)

                        Button {
                            if siblingIndex + 1 < siblings.count { onSelect(siblings[siblingIndex + 1]) }
                        } label: {
                            Image(systemName: "chevron.forward").font(.caption.weight(.semibold))
                                .frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(siblingIndex + 1 < siblings.count ? PhoneTheme.ink : PhoneTheme.faint)
                        .disabled(siblingIndex + 1 >= siblings.count)
                        .accessibilityLabel("下一个子 Agent")
                    }
                }
                if let row, row.canStop {
                    Button("停止", role: .destructive) { Task { await model.stopSubagent(row.id) } }
                }
            }
        }
    }

    private func headerCard(row: PhoneSubagentRow, parent: String?) -> some View {
        let live = row.rawStatus == "running" && model.connected && !row.stopping
        let tags = [row.role, row.workspaceMode, row.model].compactMap { $0 }.map { PhoneConversation.visible($0) }
        let borderColor: Color = row.waiting ? PhoneTheme.amber.opacity(0.38)
            : row.rawStatus == "failed" ? PhoneTheme.red.opacity(0.35)
            : live ? PhoneTheme.accent.opacity(0.30) : PhoneTheme.line
        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .center, spacing: 9) {
                SubagentLeadingMark(rawStatus: row.rawStatus, waiting: row.waiting, stopping: row.stopping, connected: model.connected)
                VStack(alignment: .leading, spacing: 2) {
                    if let parent {
                        Text("来自 " + PhoneConversation.visible(parent))
                            .font(.caption2)
                            .foregroundStyle(PhoneTheme.muted)
                            .multilineTextAlignment(.leading)
                    }
                    Text(PhoneConversation.visible(row.title))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)
                if let status = row.status {
                    SubagentStatusBadge(
                        status: status,
                        rawStatus: row.rawStatus,
                        waiting: row.waiting,
                        stopping: row.stopping,
                        connected: model.connected
                    )
                }
            }
            if !tags.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(tags.enumerated()), id: \.offset) { _, tag in
                            Text(tag)
                                .phoneMark()
                        }
                    }
                }
            }
            let childCount = row.steps.filter { if case .object = $0["subagent"] { return true }; return false }.count
            let hasStats = childCount > 0 || row.durationMs != nil || (live && row.startedAt != nil) || (row.tokens ?? 0) > 0
            if hasStats {
                HStack(spacing: 12) {
                    if childCount > 0 {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.triangle.branch").font(PhoneIcon.mark).accessibilityHidden(true)
                            Text("\(childCount) 个子 Agent").monospacedDigit()
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    if let ms = row.durationMs, let duration = PhoneSubagents.formatDuration(seconds: Double(ms) / 1000) {
                        HStack(spacing: 4) {
                            Image(systemName: "clock").font(PhoneIcon.mark).accessibilityHidden(true)
                            Text(duration).monospacedDigit()
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                    } else if live, let startedAt = row.startedAt {
                        HStack(spacing: 4) {
                            Image(systemName: "clock").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                            SubagentElapsedText(since: startedAt, clockOffset: model.hostClockOffset)
                        }
                    }
                    if let tokens = row.tokens, let formatted = PhoneSubagents.formatTokens(tokens) {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles").font(PhoneIcon.mark).accessibilityHidden(true)
                            Text(formatted + " tokens").monospacedDigit()
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 13).padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(borderColor, lineWidth: PhoneSurface.border))
    }

    private func errorCard(_ error: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label("错误信息", systemImage: "exclamationmark.circle.fill")
                .font(PhoneTheme.caption.weight(.semibold))
                .foregroundStyle(PhoneTheme.red)
            ConversationText(text: PhoneConversation.visible(error), size: 14)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.red.opacity(0.08), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.red.opacity(0.35), lineWidth: PhoneSurface.border))
    }

    private func resultCard(title: String, result: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(PhoneConversation.visible(title) + " · 结论", systemImage: "checkmark.bubble")
                .font(PhoneTheme.caption.weight(.semibold))
                .foregroundStyle(PhoneTheme.ink)
            MarkdownView(text: result, size: 15)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }

    private func infoBanner(_ text: String, active: Bool = false) -> some View {
        HStack(spacing: 8) {
            if active {
                ProgressView().controlSize(.mini).tint(PhoneTheme.accent).accessibilityHidden(true)
            } else {
                Image(systemName: "info.circle").font(.caption).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
            }
            Text(text)
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
                .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }

    private func author(_ title: String) -> some View {
        Label(PhoneConversation.visible(title), systemImage: "person.2").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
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
            let approval = model.detail["approvals"].array.first { $0["subagentId"].string == id }
            let nested = PhoneSubagents.row(step, requested: model.subagentStops.contains(id), canStop: false, approval: approval)
            NavigationLink(value: SubagentDestination(session: target.session, path: target.path + [id])) {
                PhoneNavigationLabel {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            SubagentLeadingMark(rawStatus: nested?.rawStatus, waiting: nested?.waiting == true, stopping: nested?.stopping == true, connected: model.connected)
                            Text(PhoneConversation.visible(step["subagent"]["title"].string ?? "子 Agent"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if let ms = nested?.durationMs, let duration = PhoneSubagents.formatDuration(seconds: Double(ms) / 1000) {
                                Text(duration).font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                            } else if nested?.rawStatus == "running" && model.connected && nested?.stopping != true, let startedAt = nested?.startedAt {
                                SubagentElapsedText(since: startedAt, clockOffset: model.hostClockOffset)
                            }
                            if let nested, let status = nested.status {
                                SubagentStatusBadge(status: status, rawStatus: nested.rawStatus, waiting: nested.waiting, stopping: nested.stopping, connected: model.connected, compact: true)
                            }
                        }
                        if let detail = nested?.ticker, !detail.isEmpty {
                            Text(PhoneConversation.visible(detail))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                                .padding(.leading, 22)
                        }
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            }.buttonStyle(.plain)
        } else if step["role"].string == "tool" {
            SubagentToolStep(step: step)
        } else if let words = step["text"].string, !words.isEmpty {
            if step["role"].string == "user" {
                DelegationCard(label: sender + " 追加", words: words, defaultCollapsed: false)
                if step["state"].string == "failed" { Text("发送失败").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
            } else if step["role"].string == "assistant" {
                VStack(alignment: .leading, spacing: 6) { author(title); MarkdownView(text: words, size: 15) }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
            } else {
                Text(PhoneConversation.visible(words)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
    }
}

/** Clean collapsible delegation/task card with single preview + explicit toggle (never duplicates lines like DisclosureGroup). */
private struct DelegationCard: View {
    let label: String
    let words: String
    let defaultCollapsed: Bool
    @State private var expanded: Bool?

    private var collapsible: Bool { words.count > 220 || defaultCollapsed }
    private var isOpen: Bool { expanded ?? !collapsible }

    var body: some View {
        let visible = PhoneConversation.visible(words)
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(label).scaledFont(14, weight: .regular, relativeTo: .footnote).foregroundStyle(PhoneTheme.muted)
                Spacer(minLength: 4)
                if collapsible {
                    Button(isOpen ? "收起" : "展开") { expanded = !isOpen }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                        .buttonStyle(.plain)
                }
            }
            if isOpen {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(PhoneConversation.plainTextChunks(visible).enumerated()), id: \.offset) { part in
                        ConversationText(text: part.element, size: 15)
                    }
                }
            } else {
                Text(visible)
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.ink2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
    }
}

private struct SubagentToolStep: View {
    let step: NativeJSON
    @State private var expanded = false

    private static let statuses = [
        "failed": "失败", "awaiting-approval": "等你处理", "cancelled": "已停止", "queued": "排队中",
        "running": "执行中", "unknown": "结果未知", "interrupted": "已中断", "rejected": "已拒绝",
        "expired": "已过期", "blocked": "已拦下",
    ]

    private var symbol: String {
        switch PhoneConversation.toolKind(step) {
        case "read": "doc.text"
        case "edit": "square.and.pencil"
        case "delete": "trash"
        case "move": "arrow.right.doc.on.clipboard"
        case "search": "magnifyingglass"
        case "execute": "terminal"
        case "fetch": "globe"
        default: "wrench"
        }
    }

    var body: some View {
        let tool = step["tool"]
        let label = PhoneConversation.toolLabel(step)
        let diffs = tool["diffs"].array
        let stat = PhoneConversation.diffStat(tool)
        let output = tool["output"].string ?? step["text"].string ?? ""
        let kind = PhoneConversation.toolKind(step)
        let isExecute = kind == "execute"
        let heading = [label.verb, label.object].compactMap { $0 }.joined(separator: " ")
        let displayTitle = PhoneConversation.visible(isExecute ? "$ " + label.object : heading)
        let state = PhoneWorkRuns.shownState(step)
        let isRunning = state == "running"
        let hasBody = !output.isEmpty || !diffs.isEmpty
        // Long commands remain expandable even before output streams back so a running bash step is never permanently clipped.
        let isLongCommand = displayTitle.count > 44
        let expandable = hasBody || isLongCommand
        let borderColor: Color = state == "failed" ? PhoneTheme.red.opacity(0.34)
            : state == "awaiting-approval" ? PhoneTheme.amber.opacity(0.38)
            : isRunning ? PhoneTheme.accent.opacity(0.32) : PhoneTheme.line

        VStack(alignment: .leading, spacing: 0) {
            let header = HStack(alignment: .top, spacing: 9) {
                Group {
                    if isRunning {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                    } else {
                        Image(systemName: symbol)
                            .font(PhoneIcon.leading)
                            .foregroundStyle(state == "failed" ? PhoneTheme.red : PhoneTheme.muted)
                    }
                }
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .frame(width: 18, height: 18)
                .padding(.top, 1)
                .accessibilityHidden(true)

                Text(displayTitle)
                    .font(label.mono || isExecute ? PhoneTheme.caption.monospaced() : PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.ink)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .lineLimit(expanded ? nil : (isRunning ? 3 : 2))
                    .truncationMode(.tail)

                HStack(spacing: 6) {
                    if let stat { DiffStatText(add: stat.add, del: stat.del) }
                    if let status = Self.statuses[state] {
                        Text(status)
                            .phoneMark(state == "failed" ? PhoneTheme.red
                                : state == "awaiting-approval" ? PhoneTheme.amber
                                : state == "running" ? PhoneTheme.accentText : nil)
                            .fixedSize()
                    }
                    if expandable {
                        Image(systemName: expanded ? "chevron.down" : "chevron.forward")
                            .scaledFont(9, weight: .semibold, relativeTo: .caption2)
                            .foregroundStyle(PhoneTheme.faint)
                            .frame(width: 12, height: 18)
                    }
                }
                .padding(.top, 1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())

            if expandable {
                Button { expanded.toggle() } label: { header }
                    .buttonStyle(.plain)
                    .accessibilityValue(expanded ? "已展开" : "已收起")
            } else {
                header
            }

            if expanded && expandable {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                VStack(alignment: .leading, spacing: 8) {
                    if isExecute && !label.object.isEmpty && !hasBody {
                        ConversationText(text: PhoneConversation.visible("$ " + label.object), monospaced: true, size: 12.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                    }
                    if !output.isEmpty {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(PhoneConversation.plainTextChunks(PhoneConversation.visible(output)).enumerated()), id: \.offset) { part in
                                    ConversationText(text: part.element, monospaced: true, size: 12.5)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                        }
                        .frame(maxHeight: 220)
                        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                    }
                    ForEach(Array(diffs.enumerated()), id: \.offset) { _, diff in DiffPreview(diff: diff) }
                }
                .padding(10)
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(borderColor, lineWidth: PhoneSurface.border))
    }
}
