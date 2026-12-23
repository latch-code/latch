import LatchNativeCore
import SwiftUI

/** Shared section heading across 我的 Agent, Agent 主页, 全部聊天 and 定时任务, matching Code's ShelfHeader rhythm. */
struct AgentsSectionHeader<Trailing: View>: View {
    let title: String
    var count: Int? = nil
    var symbol: String? = nil
    var symbolTint: Color = PhoneTheme.muted
    @ViewBuilder var trailing: () -> Trailing

    init(
        title: String,
        count: Int? = nil,
        symbol: String? = nil,
        symbolTint: Color = PhoneTheme.muted,
        @ViewBuilder trailing: @escaping () -> Trailing = { EmptyView() }
    ) {
        self.title = title
        self.count = count
        self.symbol = symbol
        self.symbolTint = symbolTint
        self.trailing = trailing
    }

    var body: some View {
        HStack(spacing: 7) {
            if let symbol {
                Image(systemName: symbol)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(symbolTint)
                    .accessibilityHidden(true)
            }
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PhoneTheme.ink)
                .lineLimit(2)
            if let count, count > 0 {
                Text(count, format: .number)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PhoneTheme.faint)
            }
            Spacer(minLength: 4)
            trailing()
        }
        .textCase(nil)
        .frame(minHeight: 36)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isHeader)
    }
}

/** Reusable schedule row with inline switch and revision-checked write feedback, shared by 资料页, Agent 主页 and 定时任务. */
struct AgentAutomationControlRow: View {
    @EnvironmentObject private var model: PhoneModel
    let item: NativeJSON
    let agent: NativeJSON
    let readOnly: Bool
    let openTopic: (String) -> Void
    @State private var writeState: PhoneAgentWrite?
    @State private var working = false

    var body: some View {
        let automationId = item.id
        let held = PhoneScheduleWrite.held(model.pending, automationId: automationId)
        let block = PhoneScheduleWrite.blocker(agent: agent, connected: model.connected, canRun: model.canRun && !readOnly)
        let on = item["enabled"].bool
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                NavigationLink {
                    AutomationRuns(id: automationId, name: item["name"].string ?? "定时任务", openTopic: openTopic)
                } label: {
                    ScheduleRow(item: item)
                }
                .buttonStyle(.plain)
                if working { ProgressView().controlSize(.small) }
                if !readOnly {
                    Toggle(
                        item["name"].string.map { $0 + " 开启" } ?? "开启",
                        isOn: Binding(get: { on }, set: { flip(item, to: $0) })
                    )
                    .labelsHidden()
                    .tint(PhoneTheme.accent)
                    .disabled(
                        working || held != nil || model.busy || !model.connected || !model.canRun
                            || (!model.pending.isEmpty && held == nil) || (!on && block != nil)
                    )
                }
            }
            if !readOnly, !on, let block, model.connected, model.canRun {
                Text(block).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(2)
            }
            if let held, !working {
                WriteNotice(state: .unknown, retry: { send(held) }, held: held)
            } else if let writeState {
                WriteNotice(state: writeState, reload: { self.writeState = nil; Task { await model.refresh() } })
            }
        }
    }

    private func flip(_ item: NativeJSON, to on: Bool) {
        guard let write = try? PhoneScheduleWrite.enabled(item, on: on) else { return }
        send(write)
    }

    private func send(_ write: NativePendingWrite) {
        working = true
        writeState = nil
        Task {
            let outcome = await model.writeAgent(write)
            working = false
            if outcome != .done && outcome != .unknown { writeState = outcome }
        }
    }
}

/**
 * Per-Agent Home workbench (`AgentWorkbench.tsx` parity):
 * Gathers Need-you decisions, proposals, external messages, running & waiting-return handoffs, and schedules in one scroll,
 * while keeping the active conversation mounted underneath in `AgentChat`.
 */
struct AgentWorkbenchView: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let frame: AgentFrame
    let switchToChat: (String?) -> Void
    let openProfilePart: (AgentProfileSheet.Part) -> Void
    let fillDraftAndChat: (String) -> Void

    @State private var replyTarget: PhoneSourceReply.Target?
    @State private var acceptingAllMemories = false
    @State private var showAllReturned = false
    @Environment(\.larkInbox) private var larkInbox
    @Environment(\.retryLarkInbox) private var retryLarkInbox
    @State private var showAllLark = false

    private var dashboard: PhoneAgentsDashboard { model.agentsDashboard() }
    private var slice: PhoneAgentWorkbenchSlice? { dashboard.workbenches[owner] }
    private var agentRecord: NativeJSON { PhoneAgents.record(model.snapshot, id: owner) }
    private var pendingProposals: [PhoneProposal] {
        (model.proposals[owner] ?? []).filter { $0.state == .pending && !$0.refused }
    }
    private var memoryProposals: [PhoneProposal] {
        pendingProposals.filter { $0.schedule == nil }
    }
    var body: some View {
        let incomingLark = larkInbox.filter { $0.latest.owner == owner }
        let retryLark = retryLarkInbox
        ScrollView {
            if let slice {
                VStack(alignment: .leading, spacing: 20) {
                    heroCard(slice)
                    if let retryLark { LarkInboxFailure(retry: retryLark) }
                    if !incomingLark.isEmpty {
                        larkSection(incomingLark)
                    }
                    if hasNeedsYou(slice) {
                        needsYouSection(slice)
                    }
                    if !slice.runningTopics.isEmpty || !slice.runningHandoffs.isEmpty {
                        runningSection(slice)
                    }
                    if !slice.waitingReturn.isEmpty {
                        waitingReturnSection(slice)
                    }
                    if !hasAnyWork(slice) && incomingLark.isEmpty && retryLark == nil {
                        emptyStepSection(slice)
                    }
                    if model.snapshot["catalog"]["features"]["automations"].bool && !slice.schedules.isEmpty {
                        schedulesSection(slice)
                    }
                    if !slice.otherTopics.isEmpty {
                        let incomingIds = Set(incomingLark.flatMap { $0.topics.map(\.id) })
                        let remaining = slice.otherTopics.filter { !incomingIds.contains($0.id) }
                        if !remaining.isEmpty {
                            otherTopicsSection(remaining)
                        }
                    }
                    if !slice.returnedHandoffs.isEmpty || !slice.recentRuns.isEmpty {
                        completedSection(slice)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 28)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
            } else {
                PhoneStateView(
                    title: "找不到这个 Agent",
                    symbol: "person.crop.circle.badge.questionmark",
                    action: ("回到列表", { model.agentPath = [] })
                )
            }
        }
        .background(PhoneTheme.canvas)
        .refreshable {
            await model.refreshInbox()
            if let retryLark { await retryLark() }
        }
        .sheet(item: $replyTarget) { SourceReplySheet(target: $0) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            replyTarget = nil
            showAllLark = false
            showAllReturned = false
        }
    }

    private func hasNeedsYou(_ slice: PhoneAgentWorkbenchSlice) -> Bool {
        !slice.attentionTopics.isEmpty || !slice.delegatedAttention.isEmpty || !slice.handoffAttention.isEmpty
            || !slice.readyDeliveries.isEmpty || !slice.replyAttention.isEmpty
            || !pendingProposals.isEmpty || slice.pendingProposals > 0
    }

    private func hasAnyWork(_ slice: PhoneAgentWorkbenchSlice) -> Bool {
        hasNeedsYou(slice) || !slice.runningTopics.isEmpty || !slice.runningHandoffs.isEmpty
            || !slice.waitingReturn.isEmpty || !slice.otherTopics.isEmpty || !slice.schedules.isEmpty
            || !slice.returnedHandoffs.isEmpty || !slice.recentRuns.isEmpty
    }

    private func heroCard(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        let entry = slice.entry
        return VStack(alignment: .leading, spacing: 12) {
            if !entry.duty.isEmpty {
                Text(PhoneConversation.visible(entry.duty))
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.ink2)
            }
            FlowChips {
                if let place = locationWords(entry) {
                    capabilityChip(icon: place.icon, text: PhoneConversation.visible(place.name))
                }
                if let harness = slice.harnessLabel {
                    let posture = entry.available ? (slice.canAutomate ? " · 后台可触发" : " · 后台仅限内置") : ""
                    let warn = entry.available && !slice.canAutomate
                    capabilityChip(
                        icon: nil,
                        text: PhoneConversation.visible(harness) + posture,
                        amber: warn
                    )
                }
                if slice.capabilities.isEmpty {
                    capabilityChip(icon: nil, text: "未开启扩展能力", muted: true)
                } else {
                    ForEach(slice.capabilities, id: \.self) { cap in
                        capabilityChip(icon: nil, text: cap)
                    }
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { heroButtons(slice) }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Button { switchToChat(slice.personalSessionId) } label: {
                            Label("去对话", systemImage: "bubble.left")
                        }
                        .buttonStyle(PhoneActionStyle(slice.needsYouCount == 0 ? .primary : .secondary, capsule: true))
                        Button { openProfilePart(.memory) } label: {
                            Label("记忆", systemImage: "bookmark")
                        }
                        .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                    }
                    HStack(spacing: 8) {
                        Button { openProfilePart(.library) } label: {
                            Label("资料库", systemImage: "folder")
                        }
                        .buttonStyle(PhoneActionStyle(.quiet, capsule: true))
                        Button { openProfilePart(.runSettings) } label: {
                            Label("设置", systemImage: "gearshape")
                        }
                        .buttonStyle(PhoneActionStyle(.quiet, capsule: true))
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(PhoneTheme.line))
    }

    @ViewBuilder private func heroButtons(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        Button { switchToChat(slice.personalSessionId) } label: {
            Label("去对话", systemImage: "bubble.left")
        }
        .buttonStyle(PhoneActionStyle(slice.needsYouCount == 0 ? .primary : .secondary, capsule: true))
        Button { openProfilePart(.memory) } label: {
            Label("记忆", systemImage: "bookmark")
        }
        .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
        Button { openProfilePart(.library) } label: {
            Label("资料库", systemImage: "folder")
        }
        .buttonStyle(PhoneActionStyle(.quiet, capsule: true))
        Button { openProfilePart(.runSettings) } label: {
            Label("设置", systemImage: "gearshape")
        }
        .buttonStyle(PhoneActionStyle(.quiet, capsule: true))
        Spacer(minLength: 0)
    }

    private func capabilityChip(icon: String?, text: String, amber: Bool = false, muted: Bool = false) -> some View {
        HStack(spacing: 4) {
            if let icon {
                Image(systemName: icon).font(.caption2).accessibilityHidden(true)
            }
            Text(text).lineLimit(1)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(amber ? PhoneTheme.amber : muted ? PhoneTheme.muted : PhoneTheme.ink2)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(PhoneTheme.bubble, in: Capsule())
    }

    private func locationWords(_ entry: PhoneAgentEntry) -> (icon: String, name: String)? {
        if case let .remote(hostId, _) = entry.destination {
            let host = model.hosts.first { $0.device.hostId == hostId }
            return ("desktopcomputer", host.map(model.computerName) ?? "工作电脑 · " + String(hostId.prefix(8)))
        }
        return entry.place.map { ("folder", $0) }
    }

    private func needsYouSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        let total = slice.attentionTopics.count + slice.delegatedAttention.count + slice.handoffAttention.count
            + slice.readyDeliveries.count + slice.replyAttention.count + pendingProposals.count
        return VStack(alignment: .leading, spacing: 10) {
            AgentsSectionHeader(title: "需要你", count: total, symbol: "flag", symbolTint: PhoneTheme.amberIcon)
            VStack(spacing: 8) {
                ForEach(slice.attentionTopics) { topic in
                    workbenchCardButton {
                        switchToChat(topic.id)
                    } content: {
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.circle")
                                .font(.subheadline)
                                .foregroundStyle(topic.tone == .failed ? PhoneTheme.red : PhoneTheme.amberIcon)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(PhoneConversation.visible(topic.title))
                                    .font(PhoneTheme.row)
                                    .foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(2)
                                HStack(spacing: 6) {
                                    Text(topic.kind.words)
                                    if let at = topic.updatedAt {
                                        Text("·").accessibilityHidden(true)
                                        Text(PhoneTime.relative(at, now: model.hostNow())).monospacedDigit()
                                    }
                                }
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer(minLength: 6)
                            if let words = topic.statusWords {
                                ToneWord(word: words, tone: topic.tone)
                            }
                        }
                    }
                }
                ForEach(slice.replyAttention) { item in
                    workbenchCardButton {
                        replyTarget = item.target
                    } content: {
                        HStack(spacing: 10) {
                            Image(systemName: "arrowshape.turn.up.left")
                                .font(.subheadline)
                                .foregroundStyle(PhoneTheme.amberIcon)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text("审阅外部消息回复")
                                    .font(PhoneTheme.row)
                                    .foregroundStyle(PhoneTheme.ink)
                                let topicTitle = model.snapshot["tasks"].array
                                    .first { $0["id"].string == item.target.session }?["title"].string ?? "外部对话"
                                Text(PhoneConversation.visible(topicTitle))
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 6)
                            ToneWord(word: "待审批", tone: .warn)
                        }
                    }
                }
                ForEach(slice.delegatedAttention) { delegated in
                    DelegatedTaskRow(task: delegated)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(PhoneTheme.line))
                }
                ForEach(slice.handoffAttention + slice.readyDeliveries) { handoff in
                    handoffRow(handoff, deliver: handoff.bucket == .delivery)
                }
            }
            if !pendingProposals.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    if memoryProposals.count >= 2 && model.canRun && model.connected {
                        HStack {
                            Text("待你确认的提议").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            Spacer()
                            Button {
                                Task { await acceptAllMemories() }
                            } label: {
                                HStack(spacing: 6) {
                                    if acceptingAllMemories { ProgressView().controlSize(.mini) }
                                    Text("全部记住（\(memoryProposals.count)）")
                                }
                            }
                            .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                            .disabled(acceptingAllMemories || model.busy || !model.pending.isEmpty)
                        }
                    }
                    let effect = PhoneProposals.effectWords(model.engineInfo(slice.entry.harnessId))
                    ForEach(pendingProposals) { proposal in
                        if proposal.schedule != nil {
                            ScheduleProposalRow(owner: owner, proposal: proposal)
                        } else {
                            ProposalRow(owner: owner, proposal: proposal, effect: effect, compact: true)
                        }
                    }
                }
            }
        }
    }

    private func larkSection(_ topics: [PhoneSourceReply.ConversationGroup]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(title: "飞书对话", count: topics.count, symbol: "message")
            VStack(spacing: 8) {
                ForEach(topics.prefix(showAllLark ? topics.count : 5)) { group in
                    let topic = group.latest
                    let target = model.larkDestination(group)
                    workbenchCardButton {
                        guard model.hasContentWindow, model.agentAccess == .ready,
                              PhoneSourceReply.visibleSession(model.snapshot, session: target.id) else { return }
                        switchToChat(target.id)
                    } content: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                if model.unreadLarkTopic(target) {
                                    Circle().fill(PhoneTheme.ink).frame(width: 6, height: 6).accessibilityLabel("有未读消息")
                                }
                                Text(verbatim: PhoneConversation.visible(topic.title))
                                    .font(PhoneTheme.row)
                                    .foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 6)
                                Text(PhoneTime.relative(topic.received, now: model.hostNow()))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                            Text(verbatim: PhoneConversation.visible(topic.preview))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.ink2)
                                .lineLimit(2)
                            HStack(spacing: 6) {
                                if let kind = topic.kindWords, kind != topic.title {
                                    Text(kind)
                                }
                                LarkGroupStatus(group: group)
                            }
                            .font(PhoneTheme.caption)
                            .foregroundStyle(PhoneTheme.muted)
                        }
                    }
                }
                if topics.count > 5 {
                    Button(showAllLark ? "收起" : "查看其余 \(topics.count - 5) 个对话") {
                        showAllLark.toggle()
                    }
                    .font(PhoneTheme.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
                    .frame(minHeight: 44)
                }
            }
        }
    }

    private func runningSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(
                title: "进行中",
                count: slice.runningTopics.count + slice.runningHandoffs.count,
                symbol: "arrow.triangle.2.circlepath"
            )
            VStack(spacing: 8) {
                ForEach(slice.runningTopics) { topic in
                    workbenchTopicRow(topic)
                }
                ForEach(slice.runningHandoffs) { handoff in
                    handoffRow(handoff, deliver: false)
                }
            }
        }
    }

    private func waitingReturnSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(title: "在等交回", count: slice.waitingReturn.count, symbol: "chevron.left.forwardslash.chevron.right")
            VStack(spacing: 8) {
                ForEach(slice.waitingReturn) { handoff in
                    handoffRow(handoff, deliver: false)
                }
            }
        }
    }

    private func schedulesSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(title: "定时任务", count: slice.schedules.count, symbol: "alarm")
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(slice.schedules.enumerated()), id: \.element.id) { index, item in
                    if index > 0 { Divider().overlay(PhoneTheme.line) }
                    AgentAutomationControlRow(
                        item: item,
                        agent: slice.entry.general ? .null : agentRecord,
                        readOnly: false,
                        openTopic: { frame.openTopic($0) }
                    )
                    .padding(.vertical, 4)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(PhoneTheme.line))
        }
    }

    private func otherTopicsSection(_ topics: [PhoneAgentTopicItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(title: "其他话题", count: topics.count, symbol: "bubble.left.and.bubble.right")
            VStack(spacing: 8) {
                ForEach(topics.prefix(8)) { topic in
                    workbenchTopicRow(topic)
                }
            }
        }
    }

    private func completedSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        let handoffs = showAllReturned ? slice.returnedHandoffs : Array(slice.returnedHandoffs.prefix(5))
        return VStack(alignment: .leading, spacing: 8) {
            AgentsSectionHeader(
                title: "最近完成与交回",
                count: slice.returnedHandoffs.count + slice.recentRuns.count,
                symbol: "checkmark.circle"
            )
            VStack(spacing: 8) {
                ForEach(handoffs) { handoff in
                    handoffRow(handoff, deliver: false)
                }
                ForEach(slice.recentRuns.prefix(5)) { run in
                    workbenchCardButton(disabled: run.sessionId == nil) {
                        if let sid = run.sessionId { frame.openTopic(sid) }
                    } content: {
                        HStack(spacing: 10) {
                            Image(systemName: "alarm").font(.footnote).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(PhoneConversation.visible(run.name))
                                    .font(PhoneTheme.row)
                                    .foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(1)
                                if let at = run.at {
                                    Text(PhoneTime.relative(at, now: model.hostNow())).monospacedDigit()
                                        .font(PhoneTheme.caption)
                                        .foregroundStyle(PhoneTheme.muted)
                                }
                            }
                            Spacer(minLength: 6)
                            ToneWord(word: run.stateWords, tone: run.tone)
                        }
                    }
                }
            }
            if slice.returnedHandoffs.count > 5 {
                Button(showAllReturned ? "收起" : "查看其余 \(slice.returnedHandoffs.count - 5) 项") {
                    showAllReturned.toggle()
                }
                .buttonStyle(PhoneActionStyle(.quiet))
            }
        }
    }

    private func emptyStepSection(_ slice: PhoneAgentWorkbenchSlice) -> some View {
        let starters = slice.entry.destination == .local && slice.entry.available && model.canRun
            ? PhoneAgentOpening.starters(snapshot: model.snapshot, owner: owner)
            : []
        return VStack(alignment: .leading, spacing: 12) {
            // Still while the conversation covers 主页: a mounted face keeps the shared clock running.
            AgentFace(avatar: slice.entry.avatar, size: 42, face: slice.entry.face, still: frame.viewMode != .home)
            Text("还没开始工作")
                .font(.headline)
                .foregroundStyle(PhoneTheme.ink)
            Text("点一个任务直接带入输入框，或打开对话说出你的目标。")
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.muted)
            if !starters.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(starters) { starter in
                        Button {
                            fillDraftAndChat(starter.text)
                        } label: {
                            HStack(spacing: 8) {
                                Text(starter.label)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                    .multilineTextAlignment(.leading)
                                Spacer(minLength: 4)
                                Image(systemName: "arrow.up.left")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .accessibilityHidden(true)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .frame(minHeight: 44)
                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(PhoneTheme.line))
    }

    private func workbenchTopicRow(_ topic: PhoneAgentTopicItem) -> some View {
        workbenchCardButton {
            switchToChat(topic.id)
        } content: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(PhoneConversation.visible(topic.title))
                        .font(PhoneTheme.row)
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Text(topic.kind.words)
                        if let at = topic.updatedAt {
                            Text("·").accessibilityHidden(true)
                            Text(PhoneTime.relative(at, now: model.hostNow())).monospacedDigit()
                        }
                    }
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
                }
                Spacer(minLength: 6)
                if let words = topic.statusWords {
                    ToneWord(word: words, tone: topic.tone)
                }
            }
        }
    }

    private func handoffRow(_ handoff: PhoneAgentHandoffItem, deliver: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            workbenchCardButton {
                if deliver {
                    frame.openTopic(handoff.sourceSessionId)
                } else if let tid = handoff.targetSessionId,
                          PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: tid) {
                    Task {
                        model.tab = .code
                        await model.openSession(tid, fromInbox: true)
                    }
                } else {
                    frame.openTopic(handoff.sourceSessionId)
                }
            } content: {
                HStack(spacing: 10) {
                    Image(systemName: deliver ? "arrow.turn.down.right" : "chevron.left.forwardslash.chevron.right")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(PhoneConversation.visible(handoff.title))
                            .font(PhoneTheme.row)
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            if let branch = handoff.branch, !branch.isEmpty {
                                Text(PhoneConversation.visible(branch))
                                    .font(.caption.monospaced())
                                    .lineLimit(1)
                            }
                            if let at = handoff.updatedAt {
                                Text(PhoneAgentsDashboard.whenWords(at, now: model.hostNow())).monospacedDigit()
                            }
                            if let why = handoff.deliveryReason {
                                Text("·").accessibilityHidden(true)
                                Text(why).lineLimit(1)
                            }
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 6)
                    ToneWord(word: handoff.statusWords, tone: handoff.tone)
                }
            }
            if handoff.canHandNow && model.connected && model.canRun {
                HStack {
                    Spacer()
                    Button("现在交给 Agent") {
                        fillDraftAndChat("看看刚交回的代码会话结果。")
                    }
                    .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                }
                .padding(.trailing, 4)
            }
        }
    }

    private func workbenchCardButton<Content: View>(
        disabled: Bool = false,
        action: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) -> some View {
        Button(action: action) {
            Group {
                if disabled {
                    content().frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                } else {
                    PhoneNavigationLabel { content() }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(PhoneTheme.line))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }

    private func acceptAllMemories() async {
        guard !acceptingAllMemories, model.canRun, model.connected, memoryProposals.count >= 2 else { return }
        let host = model.generation, window = model.privateSnapshot.epoch
        acceptingAllMemories = true
        defer { acceptingAllMemories = false }
        let items = memoryProposals
        var failedCount = 0
        for proposal in items {
            guard model.generation == host, model.privateSnapshot.accepts(window), model.connected else { break }
            guard let write = try? PhoneProposals.save(owner: owner, proposalId: proposal.id) else { continue }
            let outcome = await model.writeAgent(write)
            guard model.generation == host, model.privateSnapshot.accepts(window) else { return }
            if outcome == .unknown {
                model.notify("部分记忆保存结果未知，请确认后重试。")
                break
            } else if outcome != .done {
                failedCount += 1
            }
        }
        guard model.generation == host, model.privateSnapshot.accepts(window) else { return }
        await model.loadProposals(owner)
        if failedCount > 0 {
            model.notify("\(failedCount) 条记忆未能保存，请重试。")
        }
    }
}

/** Simple horizontal wrapping layout for capability chips on narrow and wide screens alike. */
struct FlowChips: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var lineHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            usedWidth = max(usedWidth, min(maxWidth, x + size.width))
            lineHeight = max(lineHeight, size.height)
            x += size.width + spacing
        }
        return CGSize(width: usedWidth, height: subviews.isEmpty ? 0 : y + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            let constrainedWidth = min(size.width, bounds.width)
            subview.place(
                at: CGPoint(x: x, y: y),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: constrainedWidth, height: size.height)
            )
            lineHeight = max(lineHeight, size.height)
            x += constrainedWidth + spacing
        }
    }
}

/** 全部聊天 (`AgentTopics.tsx` parity): every open or archived topic of 我的 Agent grouped by its Agent, with search and session actions. */
struct AgentTopicsSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @State var showArchived: Bool
    let openTopic: (String, String) -> Void
    @State private var query = ""

    @Environment(\.larkInbox) private var larkInbox
    @Environment(\.retryLarkInbox) private var retryLarkInbox
    private var dashboard: PhoneAgentsDashboard { model.agentsDashboard() }

    private func groups(sources: [String: PhoneSourceReply.ConversationGroup]) -> [PhoneAgentTopicGroup] {
        let base = showArchived ? dashboard.archivedTopicGroups : dashboard.openTopicGroups
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let childIds = Set(larkInbox.flatMap { $0.topics.dropFirst().map(\.id) })
        return base.compactMap { group in
            let whole = trimmed.isEmpty || group.name.lowercased().contains(trimmed)
            let filtered = group.topics.filter { topic in
                if !showArchived && childIds.contains(topic.id) { return false }
                return whole || topic.title.lowercased().contains(trimmed) || topic.kind.words.lowercased().contains(trimmed)
                    || sources[topic.id]?.matchingTopic(trimmed) != nil
            }
            guard !filtered.isEmpty else { return nil }
            return PhoneAgentTopicGroup(id: group.id, name: group.name, avatar: group.avatar, gone: group.gone, topics: filtered)
        }
    }

    var body: some View {
        let sources = Dictionary(larkInbox.map { ($0.latest.id, $0) }, uniquingKeysWith: { first, _ in first })
        let groups = groups(sources: sources)
        let groupedCount = larkInbox.reduce(0) { $0 + $1.topics.count - 1 }
        let openCount = max(0, dashboard.openTopicCount - groupedCount)
        let retryLark = showArchived ? nil : retryLarkInbox
        let byId = Dictionary(dashboard.openTopicGroups.flatMap { $0.topics.map { ($0.id, $0) } }, uniquingKeysWith: { first, _ in first })
        NavigationStack {
            List {
                if dashboard.openTopicCount + dashboard.archivedTopicCount >= 4 || !query.isEmpty {
                    InboxSearchField(
                        query: $query,
                        prompt: showArchived ? "搜索已归档的聊天" : "搜索聊天或 Agent",
                        identifier: "agents.topics.search"
                    )
                    .plainAgentRow()
                }
                if dashboard.archivedTopicCount > 0 || showArchived {
                    Picker("聊天范围", selection: $showArchived) {
                        Text("当前（\(openCount)）").tag(false)
                        Text("已归档（\(dashboard.archivedTopicCount)）").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .plainAgentRow()
                }
                if let retryLark { LarkInboxFailure(retry: retryLark).plainAgentRow() }
                if groups.isEmpty {
                    PhoneStateView(
                        title: !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? "没有符合的聊天"
                            : (showArchived ? "没有已归档的聊天" : "还没有聊天"),
                        fill: false
                    )
                    .plainAgentRow()
                } else {
                    ForEach(groups) { group in
                        Section {
                            HStack(spacing: 8) {
                                AgentFace(avatar: group.avatar, size: 22, still: true)
                                Text(PhoneConversation.visible(group.name))
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(group.gone ? PhoneTheme.muted : PhoneTheme.ink)
                                    .lineLimit(1)
                                Text(group.topics.count, format: .number)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                                Spacer(minLength: 0)
                            }
                            .listRowInsets(EdgeInsets(top: 12, leading: 20, bottom: 4, trailing: 20))
                            .listRowSeparator(.hidden)
                            .listRowBackground(PhoneTheme.canvas)
                            .accessibilityAddTraits(.isHeader)

                            ForEach(Array(group.topics.enumerated()), id: \.element.id) { index, topic in
                                Group {
                                    if let source = sources[topic.id], source.topics.count > 1 {
                                        DisclosureGroup {
                                            ForEach(source.topics) { row in
                                                if let item = byId[row.id] {
                                                    topicButton(item, title: row.preview, kind: row.kindWords)
                                                }
                                            }
                                        } label: {
                                            VStack(alignment: .leading, spacing: 4) {
                                                Text(verbatim: PhoneConversation.visible(source.latest.title)).font(PhoneTheme.row)
                                                HStack(spacing: 6) {
                                                    Text(source.latest.kindWords ?? "飞书")
                                                    LarkGroupStatus(group: source)
                                                }
                                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                            }
                                            .frame(minHeight: 44)
                                        }
                                        .tint(PhoneTheme.ink)
                                    } else {
                                        topicButton(topic, title: sources[topic.id]?.latest.title, kind: sources[topic.id]?.latest.kindWords)
                                    }
                                }
                                .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 20))
                                .listRowBackground(PhoneTheme.canvas)
                                .listRowSeparator(.hidden, edges: .top)
                                .listRowSeparator(index == group.topics.count - 1 ? .hidden : .visible, edges: .bottom)
                                .listRowSeparatorTint(PhoneTheme.line)
                            }
                        }
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSeparator(.hidden)
            .scrollContentBackground(.hidden)
            .background(PhoneTheme.canvas)
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await model.refreshInbox()
                if let retryLark { await retryLark() }
            }
            .navigationTitle("全部聊天")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .modifier(SessionDialogs())
        .presentationDetents([.large])
        .presentationCornerRadius(28)
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { query = ""; dismiss() } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in query = ""; dismiss() }
    }

    private func topicButton(_ topic: PhoneAgentTopicItem, title: String?, kind: String?) -> some View {
        Button {
            openTopic(topic.owner, topic.id)
            dismiss()
        } label: {
            PhoneNavigationLabel {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            if model.unread(topic.task) {
                                Circle().fill(PhoneTheme.ink2).frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                            }
                            Text(PhoneConversation.visible(title ?? topic.title))
                                .font(PhoneTheme.row)
                                .foregroundStyle(PhoneTheme.ink)
                                .lineLimit(1)
                        }
                        HStack(spacing: 6) {
                            Text(kind ?? topic.kind.words)
                            if let at = topic.updatedAt {
                                Text("·").accessibilityHidden(true)
                                Text(PhoneTime.relative(at, now: model.hostNow()))
                                    .monospacedDigit()
                            }
                        }
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                    }
                    Spacer(minLength: 6)
                    if let words = topic.statusWords {
                        ToneWord(word: words, tone: topic.tone)
                    }
                }
                .padding(.vertical, 4)
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button(model.unread(topic.task) ? "标为已读" : "标为未读",
                   systemImage: model.unread(topic.task) ? "checkmark.circle" : "app.badge") {
                model.toggleSeen(topic.id)
            }
            if !PhoneSessionMenu.sections(topic.task, canRun: model.canRun).isEmpty {
                SessionMenuButtons(task: topic.task)
            }
        }
    }
}

/** 定时任务 (`AgentSchedules.tsx` parity): every Agent's schedules grouped in one view, with inline switches and run logs. */
struct AgentSchedulesSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let openRunSession: (String, String) -> Void

    private var dashboard: PhoneAgentsDashboard { model.agentsDashboard() }

    var body: some View {
        NavigationStack {
            List {
                let groups = dashboard.scheduleGroups.filter { !$0.automations.isEmpty }
                if groups.isEmpty {
                    PhoneStateView(title: "还没有定时任务", detail: "在和 Agent 的聊天里可以让它提议定时任务。", symbol: "alarm", fill: false)
                        .plainAgentRow()
                } else {
                    ForEach(groups) { group in
                        Section {
                            HStack(spacing: 8) {
                                AgentFace(avatar: group.avatar, size: 22, still: true)
                                Text(PhoneConversation.visible(group.name))
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(group.gone ? PhoneTheme.muted : PhoneTheme.ink)
                                    .lineLimit(1)
                                Text(group.automations.count, format: .number)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                                Spacer(minLength: 0)
                            }
                            .listRowInsets(EdgeInsets(top: 12, leading: 20, bottom: 4, trailing: 20))
                            .listRowSeparator(.hidden)
                            .listRowBackground(PhoneTheme.canvas)
                            .accessibilityAddTraits(.isHeader)

                            ForEach(Array(group.automations.enumerated()), id: \.element.id) { index, item in
                                AgentAutomationControlRow(
                                    item: item,
                                    agent: group.agentRecord,
                                    readOnly: group.gone,
                                    openTopic: { sessionId in
                                        openRunSession(group.id, sessionId)
                                        dismiss()
                                    }
                                )
                                .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 20))
                                .listRowBackground(PhoneTheme.canvas)
                                .listRowSeparator(.hidden, edges: .top)
                                .listRowSeparator(index == group.automations.count - 1 ? .hidden : .visible, edges: .bottom)
                                .listRowSeparatorTint(PhoneTheme.line)
                            }
                        }
                    }
                    NotYet(text: "修改与手动新建定时任务")
                        .listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 16, trailing: 20))
                        .listRowSeparator(.hidden)
                        .listRowBackground(PhoneTheme.canvas)
                }
            }
            .listStyle(.plain)
            .listSectionSeparator(.hidden)
            .scrollContentBackground(.hidden)
            .background(PhoneTheme.canvas)
            .refreshable { await model.refreshInbox() }
            .navigationTitle("定时任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .presentationDetents([.large])
        .presentationCornerRadius(28)
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { dismiss() } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in dismiss() }
    }
}
