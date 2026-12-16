import LatchNativeCore
import SwiftUI

/** The subagents spawned in one conversation, using the same approval card as the turn. Team members are Latch sessions, listed elsewhere. */
struct CodexTeamView: View {
    @EnvironmentObject private var model: PhoneModel
    let sessionId: String
    let focusComposer: (() -> Void)?
    @State private var returnToDraft = false
    @State private var open = false
    @State private var selected: String?

    private struct Delegation: Identifiable {
        let id: String
        let userMessageId: String?
        var members: [NativeJSON] = []
    }

    /** Earlier turns sent from the team panel began with this request; it is left out where such a turn is quoted. */
    private static let request = "请启动 Codex 的子 Agent 并行处理下列任务。分工后等待各成员结果，再汇总给我。"
    private var ownsContent: Bool {
        model.sessionId == sessionId && model.detail["summary"]["id"].string == sessionId && model.verifiedUntil.map { $0 > Date() } == true
    }
    private var messages: [NativeJSON] {
        guard ownsContent else { return [] }
        guard let earlier = model.earlier?.messages, !earlier.isEmpty else { return model.detail["messages"].array }
        var seen = Set<String>()
        var combined: [NativeJSON] = []
        combined.reserveCapacity(earlier.count + model.detail["messages"].array.count)
        for message in earlier + model.detail["messages"].array {
            if let id = message["id"].string {
                guard seen.insert(id).inserted else { continue }
            }
            combined.append(message)
        }
        return combined
    }
    private var approvals: [NativeJSON] { ownsContent ? model.detail["approvals"].array : [] }
    private var availability: String? { ownsContent ? model.detail["codexTeam"].string : nil }

    private var delegations: [Delegation] {
        var ordered: [String] = []
        var groups: [String: Delegation] = [:]
        var currentTurnUser: String?
        for message in messages {
            if message["role"].string == "user", !message["steered"].bool {
                currentTurnUser = message["id"].string
                continue
            }
            guard case .object = message["subagent"] else { continue }
            let team = message["subagent"]["team"]
            let id = team["id"].string ?? currentTurnUser ?? "lead"
            if groups[id] == nil {
                ordered.append(id)
                groups[id] = Delegation(id: id, userMessageId: team["userMessageId"].string ?? currentTurnUser)
            }
            groups[id]?.members.append(message)
        }
        return ordered.reversed().compactMap { groups[$0] }
    }

    var body: some View {
        let groups = delegations
        let chosen = groups.first { $0.id == selected } ?? groups.first
        if let chosen {
            let counts = PhoneSubagents.groupCounts(chosen.members, approvals: approvals)
            let runningCount = counts.first { $0.status == "running" }?.count ?? 0
            let waitingCount = counts.first { $0.status == "waiting" }?.count ?? 0
            let failedCount = counts.first { $0.status == "failed" }?.count ?? 0
            let summarySuffix: String = {
                if waitingCount > 0 { return "\(waitingCount) 等你处理" }
                if runningCount > 0 && model.connected { return "\(runningCount) 运行中" }
                if failedCount > 0 { return "\(failedCount) 失败" }
                return "已完成"
            }()
            Button {
                open = true
            } label: {
                HStack(spacing: 6) {
                    if waitingCount > 0 {
                        Image(systemName: "exclamationmark.circle.fill").font(.caption).foregroundStyle(PhoneTheme.amber)
                    } else if runningCount > 0 && model.connected {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                    } else {
                        Image(systemName: "person.2").font(.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    Text("\(chosen.members.count) 个子 Agent")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                    Text("·")
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.faint)
                    Text(summarySuffix)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(waitingCount > 0 ? PhoneTheme.amber
                            : failedCount > 0 ? PhoneTheme.red
                            : runningCount > 0 && model.connected ? PhoneTheme.accent : PhoneTheme.muted)
                    Image(systemName: "chevron.right")
                        .scaledFont(9, weight: .semibold, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.faint)
                }
                .padding(.horizontal, 12)
                .frame(height: 32)
                .background(PhoneTheme.raised, in: Capsule())
                .overlay(Capsule().strokeBorder(waitingCount > 0 ? PhoneTheme.amber.opacity(0.45) : PhoneTheme.line))
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .transaction { $0.animation = nil }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .accessibilityIdentifier("conversation.subagents-pill")
            .sheet(isPresented: $open, onDismiss: {
                if returnToDraft && ownsContent { focusComposer?() }
                returnToDraft = false
            }) {
                if ownsContent {
                    NavigationStack {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 14) {
                                members(chosen, groups: groups)
                                if availability == "disabled" { note("当前 Codex 会话的原生协作已关闭。") }
                                if model.detail["summary"]["modelRoute"] != .null { note("成员走当前会话的模型服务，调用量合计在此会话。") }
                                if model.connected, model.hasScope("view"), model.detail["activity"] != .null,
                                   ["running", "waiting-approval"].contains(model.currentSummary["status"].string ?? "") {
                                    let context = model.currentStopContext
                                    Button(role: .destructive) {
                                        Task { if let context { await model.stop(context: context) } }
                                    } label: {
                                        Label(model.stoppingCurrent ? "正在停止本轮…" : "停止本轮", systemImage: "stop")
                                    }.buttonStyle(PhoneActionStyle(.secondary)).disabled(context == nil || model.stoppingCurrent)
                                }
                            }
                            .frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
                            .padding(16)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .foregroundStyle(PhoneTheme.ink)
                        .background(PhoneTheme.canvas)
                        .navigationDestination(for: SubagentDestination.self) { target in
                            SubagentConversationPage(target: target, followUp: focusComposer == nil ? nil : { returnToDraft = true; open = false })
                        }
                        .navigationTitle("子 Agent")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { open = false } } }
                    }
                    .presentationBackground(PhoneTheme.canvas)
                }
            }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in open = false }
            .onChange(of: model.sessionId) { _, _ in open = false }
        }
    }

    @ViewBuilder private func members(_ chosen: Delegation, groups: [Delegation]) -> some View {
        if groups.count > 1 {
            Menu {
                ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                    let title = "第 \(groups.count - index) 次委派（\(group.members.count) 个）"
                    Button { selected = group.id } label: {
                        if group.id == chosen.id { Label(title, systemImage: "checkmark") }
                        else { Text(title) }
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    PhoneActionLabel("委派记录", systemImage: "clock.arrow.circlepath")
                    Image(systemName: "chevron.down").font(.caption.weight(.semibold)).accessibilityHidden(true)
                }
                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                .padding(.horizontal, 12)
                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(PhoneTheme.lineStrong).allowsHitTesting(false) }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        if let requestID = chosen.userMessageId, let request = messages.first(where: { $0["id"].string == requestID })?["text"].string {
            let words = request.replacingOccurrences(of: Self.request, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
            Text(PhoneConversation.visible(words.isEmpty ? request : words))
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.ink2)
                .lineLimit(3)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        VStack(alignment: .leading, spacing: 8) {
            ForEach(PhoneConversation.keyed(chosen.members, key: { $0["id"].string ?? "" })) { entry in
                member(entry.element)
            }
        }
    }

    private func member(_ message: NativeJSON) -> some View {
        let rowID = message["id"].string
        let approval = rowID.flatMap { id in approvals.first { $0["subagentId"].string == id } }
        let row = PhoneSubagents.row(message, requested: rowID.map { model.subagentStops.contains($0) } ?? false, canStop: false, approval: approval)
        return Group {
            if let rowID, let row {
                NavigationLink(value: SubagentDestination(session: sessionId, path: [rowID])) {
                    PhoneNavigationLabel {
                        HStack(alignment: .top, spacing: 10) {
                            SubagentLeadingMark(rawStatus: row.rawStatus, waiting: row.waiting, stopping: row.stopping, connected: model.connected)
                                .padding(.top, 2)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(PhoneConversation.visible(row.title))
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PhoneTheme.ink)
                                        .lineLimit(1)
                                    if let role = row.role {
                                        Text(PhoneConversation.visible(role))
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(PhoneTheme.muted)
                                            .padding(.horizontal, 6).padding(.vertical, 1)
                                            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 4))
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                    if row.stepCount > 0 {
                                        Text("\(row.stepCount) 步").font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                                    }
                                    if let status = row.status {
                                        SubagentStatusBadge(
                                            status: !model.connected && ["运行中", "等你处理"].contains(status) ? "状态未知" : status,
                                            rawStatus: row.rawStatus,
                                            waiting: row.waiting,
                                            stopping: row.stopping,
                                            connected: model.connected,
                                            compact: true
                                        )
                                    }
                                }
                                if let detail = row.ticker ?? row.description ?? row.prompt {
                                    note(PhoneConversation.visible(detail)).lineLimit(2)
                                }
                            }
                        }
                    }
                    .padding(12)
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(PhoneTheme.line))
                }.buttonStyle(.plain)
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(PhoneTheme.caption)
            .foregroundStyle(PhoneTheme.muted)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
