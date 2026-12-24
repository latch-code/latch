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

    private typealias Delegation = PhoneSubagents.Delegation

    /** Earlier turns sent from the team panel began with this request; it is left out where such a turn is quoted. */
    private static let request = "请启动 Codex 的子 Agent 并行处理下列任务。分工后等待各成员结果，再汇总给我。"
    private var ownsContent: Bool {
        model.sessionId == sessionId && model.detail["summary"]["id"].string == sessionId && model.verifiedUntil.map { $0 > Date() } == true
    }
    private var approvals: [NativeJSON] { ownsContent ? model.detail["approvals"].array : [] }
    private var availability: String? { ownsContent ? model.detail["codexTeam"].string : nil }

    var body: some View {
        let groups = ownsContent ? model.history.delegations : []
        if let latest = groups.first {
            let counts = PhoneSubagents.groupCounts(latest.members, approvals: approvals, connected: model.connected && !model.detailCached)
            let primary = counts.first { $0.status == "waiting" } ?? counts.first
            let status = primary?.status ?? "unknown"
            let summary = primary.map { $0.count == latest.members.count ? $0.words : "\($0.count) \($0.words)" } ?? "状态未知"
            Button {
                selected = latest.id
                open = true
            } label: {
                HStack(spacing: 6) {
                    if status == "waiting" {
                        Image(systemName: "exclamationmark.circle.fill").font(.caption).foregroundStyle(PhoneTheme.amber)
                    } else if status == "running" {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.accent)
                    } else {
                        Image(systemName: "person.2").font(.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    Text("\(latest.members.count) 个子 Agent")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                    Text("·")
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.faint)
                    Text(summary)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(status == "waiting" ? PhoneTheme.amber
                            : status == "failed" ? PhoneTheme.red
                            : status == "running" ? PhoneTheme.accent : PhoneTheme.muted)
                    Image(systemName: "chevron.forward")
                        .scaledFont(9, weight: .semibold, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.faint)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 32)
                .background(PhoneTheme.raised, in: Capsule())
                .overlay(Capsule().strokeBorder(status == "waiting" ? PhoneTheme.amber.opacity(0.45) : PhoneTheme.line, lineWidth: PhoneSurface.border))
                .frame(minHeight: 44)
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
                                members(groups.first { $0.id == selected } ?? latest, groups: groups)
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
                    Image(systemName: "chevron.down").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                }
                .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                .padding(.horizontal, 12)
                .overlay { Capsule().strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border).allowsHitTesting(false) }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        if let requestID = chosen.userMessageId, let request = model.transcriptTurns.turns.first(where: { $0.user?["id"].string == requestID })?.user?["text"].string {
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
                                            status: status,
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
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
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
