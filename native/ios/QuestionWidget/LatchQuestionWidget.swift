import ActivityKit
import LatchNativeCore
import SwiftUI
import WidgetKit

struct LatchQuestionWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: LatchQuestionAttributes.self) { context in
            lockScreenView(context)
        } dynamicIsland: { context in
            let status = QuestionActivityStatus(stale: context.isStale, approval: context.attributes.approval, companionPhase: context.state.companionPhase)
            let state = context.state
            let preview = status == .approval ? state : .init()
            let details = ApprovalSessionPreview.open(preview.approvalSession, attributes: context.attributes)
            let companionTitle = (status == .running && !state.isMultiRunning) || status == .completed || status == .failed
                ? ApprovalSessionPreview.openCompanionTitle(state.companionSession, attributes: context.attributes)
                : nil
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 5) {
                        brandMark(size: 23).accessibilityHidden(true)
                        Text(expandedLeadingLabel(status: status, state: state))
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                    .padding(.leading, 12)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    expandedTrailing(status: status, state: state, preview: preview)
                        // The island clips content along its top curve.
                        .padding(.trailing, 12)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        if status == .approval {
                            if let details {
                                SessionActivityTitle(title: details.title, agent: preview.approvalAgent, agentName: preview.agentName)
                                    .privacySensitive()
                            } else if state.validApprovalCount > 1 {
                                Text("有 \(state.validApprovalCount) 个审批等你处理")
                                    .font(.headline).lineLimit(1)
                            }
                            approvalLine(preview, fileName: details?.fileName)
                            if state.validRunningCount > 0 {
                                backgroundRunningRow(count: state.validRunningCount)
                            }
                        } else if status == .question {
                            Text(state.validQuestionCount > 1 ? "有 \(state.validQuestionCount) 个问题等你回答" : "Agent 有问题等你回答")
                                .font(.headline).lineLimit(1)
                            if state.validRunningCount > 0 {
                                backgroundRunningRow(count: state.validRunningCount)
                            }
                        } else if status == .running {
                            runningBody(state: state, title: companionTitle, compact: true)
                        } else if status == .completed || status == .failed {
                            terminalBody(status: status, state: state, title: companionTitle)
                        }
                        let hasFile = details?.fileName != nil && preview.approvalOperation.flatMap(FileApprovalAction.init(rawValue:)) != nil
                        let hasDetails = hasFile || preview.technicalTarget != nil || preview.fileSummary != nil
                        actions(status, attributes: context.attributes, state: state, preview: preview, hasDetails: hasDetails)
                            .layoutPriority(1)
                    }
                    .padding(.horizontal, 18)
                }
            } compactLeading: {
                brandMark(size: 22).accessibilityHidden(true)
            } compactTrailing: {
                compactTrailing(status: status, state: state)
            } minimal: {
                minimalView(status: status, state: state)
            }
            .widgetURL(primaryLink(status: status, attributes: context.attributes, state: state))
        }
    }

    // MARK: - Lock Screen

    @ViewBuilder private func lockScreenView(_ context: ActivityViewContext<LatchQuestionAttributes>) -> some View {
        let status = QuestionActivityStatus(stale: context.isStale, approval: context.attributes.approval, companionPhase: context.state.companionPhase)
        let state = context.state
        let preview = status == .approval ? state : .init()
        let details = ApprovalSessionPreview.open(preview.approvalSession, attributes: context.attributes)
        let companionTitle = (status == .running && !state.isMultiRunning) || status == .completed || status == .failed
            ? ApprovalSessionPreview.openCompanionTitle(state.companionSession, attributes: context.attributes)
            : nil
        let hasFile = details?.fileName != nil && preview.approvalOperation.flatMap(FileApprovalAction.init(rawValue:)) != nil
        let hasDetails = hasFile || preview.technicalTarget != nil || preview.fileSummary != nil

        Group {
            if status == .stale {
                HStack(spacing: 12) {
                    brandMark(size: 38).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Latch").font(.caption).foregroundStyle(.secondary)
                        Label { Text(status.title) } icon: { status.icon }
                            .font(.subheadline.weight(.semibold))
                    }.layoutPriority(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.forward").font(.caption.bold()).foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
                .accessibilityElement(children: .combine)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 10) {
                        brandMark(size: 30).accessibilityHidden(true)
                        HStack(spacing: 5) {
                            Text("Latch")
                                .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            if (status == .running && !state.isMultiRunning) || status == .completed || status == .failed, let agentName = state.runningAgentName {
                                Text("·").font(.caption).foregroundStyle(.tertiary)
                                Text(verbatim: agentName)
                                    .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                    .lineLimit(1)
                            } else if status == .approval, let agentName = preview.agentName {
                                Text("·").font(.caption).foregroundStyle(.tertiary)
                                Text(verbatim: agentName)
                                    .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        statusPill(status: status, state: state, preview: preview)
                    }

                    if status == .running {
                        runningBody(state: state, title: companionTitle, compact: false)
                    } else if status == .completed || status == .failed {
                        terminalBody(status: status, state: state, title: companionTitle)
                    } else if status == .approval {
                        VStack(alignment: .leading, spacing: 5) {
                            if let details {
                                SessionActivityTitle(title: details.title, agent: preview.approvalAgent, agentName: preview.agentName)
                                    .privacySensitive()
                            } else {
                                Label {
                                    Text(state.validApprovalCount > 1 ? "有 \(state.validApprovalCount) 个审批等你处理" : status.title)
                                } icon: {
                                    status.icon
                                }
                                .font(.headline)
                            }
                            approvalLine(preview, fileName: details?.fileName)
                            if state.validRunningCount > 0 {
                                backgroundRunningRow(count: state.validRunningCount)
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 5) {
                            Label {
                                Text(state.validQuestionCount > 1 ? "有 \(state.validQuestionCount) 个问题等你回答" : status.title)
                            } icon: {
                                status.icon
                            }
                            .font(.headline)
                            if state.validRunningCount > 0 {
                                backgroundRunningRow(count: state.validRunningCount)
                            }
                        }
                    }

                    actions(status, attributes: context.attributes, state: state, preview: preview, hasDetails: hasDetails, compactHeight: true)
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
            }
        }
        .widgetURL(primaryLink(status: status, attributes: context.attributes, state: state))
    }

    // MARK: - Running Content (Single Progress vs Multi Count)

    @ViewBuilder private func runningBody(state: LatchQuestionAttributes.ContentState, title: String?, compact: Bool) -> some View {
        if state.isMultiRunning {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: "bolt.horizontal.circle.fill")
                        .foregroundStyle(PhoneTheme.accent).accessibilityHidden(true)
                    Text("\(state.validRunningCount) 个会话正在执行")
                        .font(compact ? .subheadline.weight(.semibold) : .headline)
                        .monospacedDigit()
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let startedAt = state.runningStartedAt, !state.hasSilentRunning {
                        liveTimer(since: startedAt, font: .caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                if let breakdown = state.runningBreakdownText {
                    HStack(spacing: 6) {
                        Image(systemName: state.hasSilentRunning ? "clock.badge.exclamationmark" : "waveform.path.ecg")
                            .font(.caption)
                            .foregroundStyle(state.hasSilentRunning ? PhoneTheme.amber : .secondary)
                            .accessibilityHidden(true)
                        Text(breakdown)
                            .font(.subheadline)
                            .foregroundStyle(state.hasSilentRunning ? PhoneTheme.amber : .secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                }
            }
        } else {
            let phase = state.runningPhase
            let plan = state.validPlanProgress
            VStack(alignment: .leading, spacing: 6) {
                if let title {
                    SessionActivityTitle(title: title, agent: state.runningAgent, agentName: state.runningAgentName)
                        .privacySensitive()
                    HStack(spacing: 6) {
                        phaseIcon(phase)
                        Text(phase.headline)
                            .font(.subheadline)
                            .foregroundStyle(phase == .silent ? PhoneTheme.amber : .secondary)
                            .lineLimit(1)
                        if let plan {
                            Text("·").foregroundStyle(.tertiary)
                            Text("已完成 \(plan.done)/\(plan.total) 步")
                                .font(.caption.weight(.medium).monospacedDigit())
                                .foregroundStyle(PhoneTheme.accent)
                                .lineLimit(1)
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        phaseIcon(phase)
                        Text(phase.headline)
                            .font(compact ? .subheadline.weight(.semibold) : .headline)
                            .foregroundStyle(phase == .silent ? PhoneTheme.amber : .primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let plan {
                            Text("\(plan.done)/\(plan.total) 步")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(PhoneTheme.accent)
                        }
                    }
                }

                if let plan {
                    planProgressBar(done: plan.done, total: plan.total)
                } else if let stage = phase.stageIndex {
                    stageProgressBar(activeStage: stage)
                }
            }
        }
    }

    private func planProgressBar(done: Int, total: Int) -> some View {
        let ratio = total > 0 ? min(1, max(0.06, Double(done) / Double(total))) : 0.06
        return GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.12))
                Capsule().fill(PhoneTheme.accent).frame(width: max(8, proxy.size.width * ratio))
            }
        }
        .frame(height: 4)
        .accessibilityLabel("计划进度，已完成 \(done) 步，共 \(total) 步")
    }

    private func stageProgressBar(activeStage: Int) -> some View {
        let stages = ["启动", "思考", "执行"]
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
                ForEach(0..<stages.count, id: \.self) { index in
                    Capsule()
                        .fill(index <= activeStage ? PhoneTheme.accent : Color.primary.opacity(0.12))
                        .opacity(index < activeStage ? 0.55 : 1)
                        .frame(height: 3.5)
                }
            }
            HStack {
                ForEach(Array(stages.enumerated()), id: \.offset) { index, label in
                    Text(label)
                        .font(.system(size: 10, weight: index == activeStage ? .semibold : .regular))
                        .foregroundStyle(index == activeStage ? PhoneTheme.accent : .secondary)
                    if index < stages.count - 1 { Spacer(minLength: 0) }
                }
            }
        }
        .accessibilityHidden(true)
    }

    private func backgroundRunningRow(count: Int) -> some View {
        HStack(spacing: 5) {
            Image(systemName: "bolt.horizontal.circle.fill")
                .font(.caption).foregroundStyle(PhoneTheme.accent).accessibilityHidden(true)
            Text("另有 \(count) 个会话运行中")
                .font(.caption.weight(.medium)).foregroundStyle(.secondary).monospacedDigit()
        }
    }

    @ViewBuilder private func terminalBody(
        status: QuestionActivityStatus,
        state: LatchQuestionAttributes.ContentState,
        title: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let title {
                SessionActivityTitle(title: title, agent: state.runningAgent, agentName: state.runningAgentName)
                    .privacySensitive()
            }
            HStack(spacing: 6) {
                Label {
                    Text(state.terminalHeadline)
                        .font(title == nil ? .headline : .subheadline.weight(.medium))
                        .foregroundStyle(status == .failed ? PhoneTheme.red : .primary)
                        .lineLimit(1)
                } icon: {
                    status.icon
                }
                if let duration = state.terminalDurationLabel {
                    Text("·").foregroundStyle(.tertiary)
                    Text("用时 \(duration)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
    }

    // MARK: - Pills & Dynamic Island Compact/Minimal

    @ViewBuilder private func statusPill(
        status: QuestionActivityStatus,
        state: LatchQuestionAttributes.ContentState,
        preview: LatchQuestionAttributes.ContentState
    ) -> some View {
        switch status {
        case .running where state.isMultiRunning:
            pillBadge(text: "\(state.validRunningCount) 个运行中", symbol: "bolt.horizontal.circle.fill", tint: PhoneTheme.accent)
        case .running:
            if state.runningPhase == .silent {
                pillBadge(text: "无输出", symbol: "clock.badge.exclamationmark", tint: PhoneTheme.amber)
            } else if let startedAt = state.runningStartedAt {
                HStack(spacing: 5) {
                    Circle().fill(PhoneTheme.accent).frame(width: 6, height: 6).accessibilityHidden(true)
                    liveTimer(since: startedAt, font: .caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.primary)
                }
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(PhoneTheme.accent.opacity(0.16), in: Capsule())
            } else {
                pillBadge(text: state.runningPhase.shortLabel, symbol: state.runningPhase.symbol, tint: PhoneTheme.accent)
            }
        case .approval where preview.isElevated:
            pillBadge(text: "高风险", symbol: "exclamationmark.shield.fill", tint: PhoneTheme.red)
        case .approval:
            let label = state.validApprovalCount > 1 ? "\(state.validApprovalCount) 待审批" : "待审批"
            pillBadge(text: label, symbol: "hand.raised.fill", tint: PhoneTheme.amber)
        case .question:
            let label = state.validQuestionCount > 1 ? "\(state.validQuestionCount) 待回答" : "待回答"
            pillBadge(text: label, symbol: "questionmark.bubble.fill", tint: PhoneTheme.amber)
        case .completed:
            pillBadge(text: "已完成", symbol: "checkmark.circle.fill", tint: PhoneTheme.accent)
        case .failed:
            pillBadge(text: "执行失败", symbol: "exclamationmark.circle.fill", tint: PhoneTheme.red)
        case .stale:
            pillBadge(text: "待更新", symbol: "clock", tint: .secondary)
        }
    }

    private func pillBadge(text: String, symbol: String, tint: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol).font(.caption2.weight(.semibold)).foregroundStyle(tint).accessibilityHidden(true)
            Text(text).font(.caption.weight(.semibold).monospacedDigit()).foregroundStyle(tint).lineLimit(1)
        }
        .padding(.horizontal, 9).padding(.vertical, 4)
        .background(tint.opacity(0.15), in: Capsule())
    }

    private func expandedLeadingLabel(status: QuestionActivityStatus, state: LatchQuestionAttributes.ContentState) -> String {
        if status == .running && !state.isMultiRunning, let agent = state.runningAgentName { return agent }
        return "Latch"
    }

    @ViewBuilder private func expandedTrailing(
        status: QuestionActivityStatus,
        state: LatchQuestionAttributes.ContentState,
        preview: LatchQuestionAttributes.ContentState
    ) -> some View {
        if status == .approval && preview.isElevated {
            Label { Text("高风险") } icon: {
                Image(systemName: "exclamationmark.shield.fill").foregroundStyle(PhoneTheme.red).accessibilityHidden(true)
            }.font(.caption.weight(.semibold))
        } else if status == .running && state.isMultiRunning {
            Label {
                Text("\(state.validRunningCount) 个运行中").monospacedDigit()
            } icon: {
                Image(systemName: "bolt.horizontal.circle.fill").foregroundStyle(PhoneTheme.accent).accessibilityHidden(true)
            }.font(.caption.weight(.semibold))
        } else if status == .running, let startedAt = state.runningStartedAt, state.runningPhase != .silent {
            HStack(spacing: 5) {
                Circle().fill(PhoneTheme.accent).frame(width: 6, height: 6).accessibilityHidden(true)
                liveTimer(since: startedAt, font: .caption.weight(.semibold).monospacedDigit())
            }
        } else {
            Label {
                Text(trailingTitle(status: status, state: state))
            } icon: {
                status == .running ? AnyView(phaseIcon(state.runningPhase)) : AnyView(status.icon)
            }.font(.caption.weight(.medium))
        }
    }

    @ViewBuilder private func compactTrailing(status: QuestionActivityStatus, state: LatchQuestionAttributes.ContentState) -> some View {
        switch status {
        case .approval:
            let count = state.validApprovalCount
            HStack(spacing: 3) {
                Image(systemName: "hand.raised.fill").font(.caption2).foregroundStyle(PhoneTheme.amber)
                Text(count > 1 ? "\(count)" : "审批").font(.caption2.weight(.semibold).monospacedDigit())
            }
            .accessibilityLabel(Text(count > 1 ? "Latch，\(count) 个待审批" : "Latch，待审批"))
        case .question:
            let count = state.validQuestionCount
            HStack(spacing: 3) {
                Image(systemName: "questionmark.bubble.fill").font(.caption2).foregroundStyle(PhoneTheme.amber)
                Text(count > 1 ? "\(count)" : "提问").font(.caption2.weight(.semibold).monospacedDigit())
            }
            .accessibilityLabel(Text(count > 1 ? "Latch，\(count) 个待回答" : "Latch，待回答"))
        case .running where state.isMultiRunning:
            HStack(spacing: 3) {
                Image(systemName: "bolt.horizontal.circle.fill").font(.caption2).foregroundStyle(PhoneTheme.accent)
                Text("\(state.validRunningCount) 运行").font(.caption2.weight(.semibold).monospacedDigit()).lineLimit(1)
            }
            .accessibilityLabel(Text("Latch，\(state.validRunningCount) 个会话运行中"))
        case .running:
            let phase = state.runningPhase
            if phase == .silent {
                HStack(spacing: 3) {
                    Image(systemName: phase.symbol).font(.caption2).foregroundStyle(PhoneTheme.amber)
                    Text("无输出").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.amber).lineLimit(1)
                }
                .accessibilityLabel(Text("Latch，长时间无输出"))
            } else if let startedAt = state.runningStartedAt {
                HStack(spacing: 3) {
                    Image(systemName: phase.symbol).font(.caption2).foregroundStyle(PhoneTheme.accent)
                    liveTimer(since: startedAt, font: .caption2.weight(.semibold).monospacedDigit(), compact: true)
                }
                .accessibilityLabel(Text("Latch，\(phase.headline)"))
            } else {
                HStack(spacing: 3) {
                    Image(systemName: phase.symbol).font(.caption2).foregroundStyle(PhoneTheme.accent)
                    Text(phase.shortLabel).font(.caption2.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
                }
                .accessibilityLabel(Text("Latch，\(phase.headline)"))
            }
        case .completed:
            HStack(spacing: 3) {
                Image(systemName: "checkmark.circle.fill").font(.caption2).foregroundStyle(PhoneTheme.accent)
                Text("已完成").font(.caption2.weight(.semibold)).lineLimit(1)
            }
            .accessibilityLabel(Text("Latch，会话已完成"))
        case .failed:
            HStack(spacing: 3) {
                Image(systemName: "exclamationmark.circle.fill").font(.caption2).foregroundStyle(PhoneTheme.red)
                Text("失败").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.red).lineLimit(1)
            }
            .accessibilityLabel(Text("Latch，\(state.terminalHeadline)"))
        case .stale:
            Text(status.shortTitle).font(.caption2).lineLimit(1).minimumScaleFactor(0.8)
                .accessibilityLabel(Text("Latch，\(status.shortTitle)"))
        }
    }

    private func minimalView(status: QuestionActivityStatus, state: LatchQuestionAttributes.ContentState) -> some View {
        let count: Int? = switch status {
        case .running where state.isMultiRunning: state.validRunningCount
        case .approval where state.validApprovalCount > 1: state.validApprovalCount
        case .question where state.validQuestionCount > 1: state.validQuestionCount
        default: nil
        }
        return ZStack(alignment: .bottomTrailing) {
            brandMark(size: 22)
            if let count {
                Text("\(min(count, 99))")
                    .font(.system(size: 9, weight: .bold).monospacedDigit())
                    .foregroundStyle(status == .running ? Color.white : PhoneTheme.canvas)
                    .padding(.horizontal, 3)
                    .background(status == .running ? PhoneTheme.accent : PhoneTheme.amber, in: Capsule())
                    .offset(x: 2, y: 2)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Latch，\(trailingTitle(status: status, state: state))"))
    }

    private func trailingTitle(status: QuestionActivityStatus, state: LatchQuestionAttributes.ContentState) -> String {
        switch status {
        case .approval: state.validApprovalCount > 1 ? "\(state.validApprovalCount) 待审批" : "待审批"
        case .question: state.validQuestionCount > 1 ? "\(state.validQuestionCount) 待回答" : "待回答"
        case .running: state.isMultiRunning ? "\(state.validRunningCount) 个运行中" : state.runningPhase.shortLabel
        case .completed: "已完成"
        case .failed: "异常"
        case .stale: "待更新"
        }
    }

    /** Constrains SwiftUI's greedy `.timer` text width so timer pills stay tightly hugged in WidgetKit. */
    private func liveTimer(since startedAt: Date, font: Font, compact: Bool = false) -> some View {
        let elapsed = Date().timeIntervalSince(startedAt)
        let width: CGFloat = elapsed >= 3600 ? (compact ? 48 : 54) : elapsed >= 600 ? (compact ? 36 : 42) : (compact ? 30 : 35)
        return Text(startedAt, style: .timer)
            .font(font)
            .multilineTextAlignment(.trailing)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .frame(width: width, alignment: .trailing)
    }

    private func phaseIcon(_ phase: PhoneRunningActivity) -> some View {
        Image(systemName: phase.symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(phase == .silent ? PhoneTheme.amber : PhoneTheme.accent)
            .accessibilityHidden(true)
    }

    private func primaryLink(
        status: QuestionActivityStatus,
        attributes: LatchQuestionAttributes,
        state: LatchQuestionAttributes.ContentState
    ) -> URL {
        if attributes.route != nil { return attributes.link() }
        switch status {
        case .running: return state.isMultiRunning ? LatchQuestionAttributes.listLink : LatchQuestionAttributes.runningLink
        case .approval, .question: return LatchQuestionAttributes.decisionLink
        case .completed, .failed: return LatchQuestionAttributes.settledLink
        case .stale: return LatchQuestionAttributes.link
        }
    }

    // MARK: - Helpers & Actions

    @ViewBuilder private func brandMark(size: CGFloat) -> some View {
        if let image = widgetImage("LatchMark", points: size) {
            image.renderingMode(.original).frame(width: size, height: size)
        }
    }

    @ViewBuilder private func approvalLine(_ preview: LatchQuestionAttributes.ContentState, fileName: String?) -> some View {
        if preview.approvalOperation == "runCommand" {
            HStack(spacing: 8) {
                actionGlyph("terminal")
                if let command = preview.technicalTarget {
                    let code = Text(verbatim: command).monospaced()
                    Text("运行 \(code)").lineLimit(1).minimumScaleFactor(0.8)
                } else {
                    Text("运行终端命令").lineLimit(1)
                }
                if preview.approvalOutsideSandbox == true {
                    Label("沙箱外", systemImage: "shield.lefthalf.filled")
                        .font(.caption2.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                        .lineLimit(1).layoutPriority(1)
                        .accessibilityLabel("在 Agent 沙箱外运行")
                }
            }
            .font(.subheadline)
            .accessibilityElement(children: .combine)
        } else if let operation = preview.approvalOperation,
                  let action = FileApprovalAction(rawValue: operation), let title = preview.operation {
            HStack(spacing: 8) {
                actionGlyph(action.icon, hazardous: action == .delete)
                let verb = action == .edit && preview.approvalFileChange == "create" ? "新建" : action.verb
                if let name = fileName ?? preview.technicalTarget {
                    Text("\(verb) \(Text(verbatim: name).monospaced())")
                } else if let scope = preview.fileSummary {
                    Text("\(verb) \(scope)")
                } else {
                    Text(title)
                }
            }
            .font(.subheadline)
            .lineLimit(1).minimumScaleFactor(0.8)
            .accessibilityElement(children: .combine)
            .privacySensitive(fileName != nil)
        } else if let operation = preview.approvalOperation,
                  let kind = ApprovalReviewKind.byOperation[operation], let title = preview.operation {
            HStack(spacing: 8) {
                actionGlyph(kind.icon)
                Text(title).font(.subheadline).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
    }

    private func actionGlyph(_ icon: String, hazardous: Bool = false) -> some View {
        Image(systemName: icon)
            .foregroundStyle(hazardous ? PhoneTheme.red : PhoneTheme.muted)
            .font(.subheadline.weight(.medium)).frame(width: 17)
            .accessibilityHidden(true)
    }

    @ViewBuilder private func actions(
        _ status: QuestionActivityStatus,
        attributes: LatchQuestionAttributes,
        state: LatchQuestionAttributes.ContentState,
        preview: LatchQuestionAttributes.ContentState,
        hasDetails: Bool,
        compactHeight: Bool = false
    ) -> some View {
        switch status {
        case .approval where hasDetails:
            HStack(spacing: 8) {
                activityLink("核对并拒绝", icon: "xmark", destination: attributes.link(.reject), compactHeight: compactHeight)
                    .accessibilityHint("解锁后查看并确认拒绝")
                activityLink("核对并批准", icon: "checkmark", destination: attributes.link(.approve), primary: true, compactHeight: compactHeight)
                    .accessibilityHint("解锁后查看并确认这条审批")
            }
        case .approval:
            let review = preview.approvalOperation.flatMap { ApprovalReviewKind.byOperation[$0] }
            if attributes.route == nil && state.validRunningCount > 0 {
                HStack(spacing: 8) {
                    activityLink("运行中 (\(state.validRunningCount))", icon: "list.bullet", destination: LatchQuestionAttributes.listLink, compactHeight: compactHeight)
                    activityLink(state.validApprovalCount > 1 ? "去处理 (\(state.validApprovalCount))" : "去处理", icon: "hand.raised", destination: LatchQuestionAttributes.decisionLink, primary: true, compactHeight: compactHeight)
                }
            } else {
                activityLink(review?.action ?? (attributes.route == nil ? "查看审批" : "解锁查看审批"),
                             icon: attributes.route == nil ? "hand.raised" : "lock.open",
                             destination: attributes.route == nil ? LatchQuestionAttributes.decisionLink : attributes.link(),
                             primary: attributes.route == nil, compactHeight: compactHeight)
            }
        case .question:
            if attributes.route == nil && state.validRunningCount > 0 {
                HStack(spacing: 8) {
                    activityLink("运行中 (\(state.validRunningCount))", icon: "list.bullet", destination: LatchQuestionAttributes.listLink, compactHeight: compactHeight)
                    activityLink(state.validQuestionCount > 1 ? "去回答 (\(state.validQuestionCount))" : "去回答", icon: "bubble.left", destination: LatchQuestionAttributes.decisionLink, primary: true, compactHeight: compactHeight)
                }
            } else {
                activityLink("查看问题", icon: "bubble.left",
                             destination: attributes.route == nil ? LatchQuestionAttributes.decisionLink : attributes.link(),
                             primary: attributes.route == nil, compactHeight: compactHeight)
            }
        case .running where state.isMultiRunning:
            HStack(spacing: 8) {
                activityLink("打开当前", icon: "arrow.up.forward.app", destination: LatchQuestionAttributes.runningLink, compactHeight: compactHeight)
                activityLink("查看全部", icon: "list.bullet", destination: LatchQuestionAttributes.listLink, primary: true, compactHeight: compactHeight)
            }
        case .running:
            HStack(spacing: 8) {
                activityLink("查看列表", icon: "list.bullet", destination: LatchQuestionAttributes.listLink, compactHeight: compactHeight)
                activityLink("打开会话", icon: "arrow.up.forward.app", destination: LatchQuestionAttributes.runningLink, primary: true, compactHeight: compactHeight)
            }
        case .completed:
            activityLink("查看结果", icon: "checkmark.circle", destination: LatchQuestionAttributes.settledLink, primary: true, compactHeight: compactHeight)
        case .failed:
            activityLink("去查看", icon: "exclamationmark.circle", destination: LatchQuestionAttributes.settledLink, primary: true, compactHeight: compactHeight)
        case .stale:
            activityLink("打开 Latch 查看最新状态", icon: "arrow.up.forward.app", destination: attributes.link(), compactHeight: compactHeight)
        }
    }

    private func activityLink(_ title: String, icon: String, destination: URL, primary: Bool = false, compactHeight: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return Link(destination: destination) {
            Label(title, systemImage: icon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(primary ? PhoneTheme.canvas : PhoneTheme.ink)
                .lineLimit(1).minimumScaleFactor(0.8)
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: compactHeight ? 32 : 34)
                .background(primary ? PhoneTheme.ink : PhoneTheme.bubble, in: shape)
                .overlay { if !primary { shape.strokeBorder(PhoneTheme.lineStrong).allowsHitTesting(false) } }
                .frame(minHeight: compactHeight ? 36 : 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private enum FileApprovalAction: String {
    case read = "readFile", edit = "editFile", move = "moveFile", delete = "deleteFile"

    var icon: String {
        switch self {
        case .read: "doc.text"
        case .edit: "doc"
        case .move: "arrow.right.square"
        case .delete: "trash"
        }
    }

    var verb: String {
        switch self {
        case .read: "读取"
        case .edit: "编辑"
        case .move: "移动"
        case .delete: "删除"
        }
    }
}

private struct SessionActivityTitle: View {
    let title: String
    let agent: String?
    let agentName: String?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 8) {
            if let agentName, let mark = EngineTile.smallImage(agent, scheme: scheme, points: 17) {
                mark.resizable().scaledToFit().frame(width: 17, height: 17)
                    .accessibilityLabel(Text(verbatim: agentName))
            } else {
                Image(systemName: "bubble.left").font(.subheadline)
                    .foregroundStyle(PhoneTheme.muted).frame(width: 17).accessibilityHidden(true)
            }
            Text(verbatim: title)
                .font(.headline)
                .lineLimit(1).truncationMode(.tail).minimumScaleFactor(0.8)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ApprovalReviewKind {
    let icon: String
    let action: String

    static let byOperation = [
        "runCommand": Self(icon: "terminal", action: "查看终端命令"),
        "allowNetwork": Self(icon: "network", action: "查看联网请求"),
        "grantAccess": Self(icon: "key", action: "查看权限范围"),
        "provideInput": Self(icon: "keyboard", action: "查看要输入的内容"),
        "reviewPlan": Self(icon: "list.clipboard", action: "查看执行计划"),
        "search": Self(icon: "magnifyingglass", action: "查看搜索请求"),
        "fetch": Self(icon: "arrow.down.circle", action: "查看网络请求"),
    ]
}

private enum QuestionActivityStatus {
    case approval, question, running, completed, failed, stale

    init(stale: Bool, approval: Bool?, companionPhase: String? = nil) {
        if stale { self = .stale }
        else if companionPhase == "completed" { self = .completed }
        else if companionPhase == "failed" { self = .failed }
        else if companionPhase == "running" { self = .running }
        else if companionPhase == "approval" || approval == true { self = .approval }
        else { self = .question }
    }

    var title: String {
        switch self {
        case .approval: "有审批等你处理"
        case .question: "Agent 有问题等你回答"
        case .running: "会话正在运行"
        case .completed: "会话已完成"
        case .failed: "会话执行失败"
        case .stale: "打开 Latch 查看最新状态"
        }
    }

    var shortTitle: String {
        switch self {
        case .approval: "待审批"
        case .question: "待回答"
        case .running: "运行中"
        case .completed: "已完成"
        case .failed: "异常"
        case .stale: "待更新"
        }
    }

    var icon: some View {
        Image(systemName: symbol)
            .foregroundStyle(
                self == .stale ? Color.secondary
                    : self == .running || self == .completed ? PhoneTheme.accent
                    : self == .failed ? PhoneTheme.red
                    : PhoneTheme.amber
            )
            .accessibilityHidden(true)
    }

    private var symbol: String {
        switch self {
        case .approval: "hand.raised.fill"
        case .question: "questionmark.bubble.fill"
        case .running: "bolt.horizontal.circle.fill"
        case .completed: "checkmark.circle.fill"
        case .failed: "exclamationmark.circle.fill"
        case .stale: "clock"
        }
    }
}
