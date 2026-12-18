import Charts
import LatchNativeCore
import SwiftUI

enum UsageTab: Hashable, Identifiable {
    case quota, usage
    var id: Self { self }
}

/** The toolbar's way into 额度与用量: a gauge, amber or red by the worst limit that still holds, plain otherwise. */
struct UsageToolbarButton: View {
    @EnvironmentObject private var model: PhoneModel
    @State private var showing = false
    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            let worst = PhoneUsage.worst(model.snapshot["catalog"], now: model.hostNow())
            Button { showing = true } label: {
                switch worst {
                case .limited: Image(systemName: "gauge.with.dots.needle.67percent").foregroundStyle(PhoneTheme.red)
                case .near: Image(systemName: "gauge.with.dots.needle.67percent").foregroundStyle(PhoneTheme.amberIcon)
                case .ok: Image(systemName: "gauge.with.dots.needle.33percent")
                }
            }
            .accessibilityLabel("额度与用量")
            .accessibilityValue(worst == .limited ? "额度已用尽" : worst == .near ? "额度将用尽" : "")
        }
        .sheet(isPresented: $showing) { UsageSheet().environmentObject(model) }
    }
}

/** 额度与用量: each Harness's subscription limits, and what Latch ran over a period. */
struct UsageSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @State private var tab: UsageTab
    @State private var reload = 0
    init(tab: UsageTab = .quota) { _tab = State(initialValue: tab) }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if model.usageOffered {
                        Picker("视图", selection: $tab) {
                            Text("额度").tag(UsageTab.quota)
                            Text("用量").tag(UsageTab.usage)
                        }
                        .pickerStyle(.segmented).padding(.bottom, 14)
                    }
                    if tab == .quota || !model.usageOffered {
                        QuotaTab()
                    } else {
                        SpendTab(reload: reload)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
            }
            .refreshable {
                if tab == .quota || !model.usageOffered { await model.refreshQuota() }
                else { reload += 1 }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("额度与用量").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭")
                }
            }
        }
        // Looking is what asks: on opening, and when a window opens while the sheet is up.
        .task(id: model.hasContentWindow) { await model.refreshQuota() }
    }
}

// MARK: 额度

private func quotaTone(_ state: PhoneQuotaState?) -> Color {
    switch state {
    case .limited: PhoneTheme.red
    case .near: PhoneTheme.amberIcon
    default: PhoneTheme.ink2
    }
}

private func quotaTextTone(_ state: PhoneQuotaState?) -> Color {
    switch state {
    case .limited: PhoneTheme.red
    case .near: PhoneTheme.amber
    default: PhoneTheme.ink
    }
}

private enum QuotaDeckRow: Identifiable {
    case full(PhoneQuotaBlock)
    case pair(PhoneQuotaBlock, PhoneQuotaBlock)

    var id: String {
        switch self {
        case let .full(block): block.id
        case let .pair(left, right): "\(left.id)+\(right.id)"
        }
    }
}

private func isPairableBlock(_ block: PhoneQuotaBlock) -> Bool {
    guard !block.accountLimited, !block.retryable else { return false }
    if block.windows.isEmpty { return true }
    return block.windows.count == 1 && block.balance == nil && block.windows[0].pace == nil
}

private func groupDeckRows(_ blocks: [PhoneQuotaBlock]) -> [QuotaDeckRow] {
    var rows: [QuotaDeckRow] = []
    var index = 0
    while index < blocks.count {
        let current = blocks[index]
        if isPairableBlock(current), index + 1 < blocks.count, isPairableBlock(blocks[index + 1]) {
            rows.append(.pair(current, blocks[index + 1]))
            index += 2
        } else {
            rows.append(.full(current))
            index += 1
        }
    }
    return rows
}

private struct QuotaTab: View {
    @EnvironmentObject private var model: PhoneModel

    var body: some View {
        // A window past its reset goes within the minute, without asking the Host.
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            let page = PhoneUsage.quotaPage(model.snapshot["catalog"], now: model.hostNow())
            let rows = groupDeckRows(page.blocks)
            VStack(alignment: .leading, spacing: 12) {
                if model.snapshot == .null && !model.offline {
                    PhoneStateView.loading("正在读取额度", fill: false)
                } else if page.blocks.isEmpty && page.silent.isEmpty {
                    Text("没有用自己登录的 Harness").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.vertical, 12).padding(.horizontal, 4)
                }
                ForEach(rows) { row in
                    switch row {
                    case let .full(block):
                        QuotaRingCard(block: block, compact: false)
                    case let .pair(left, right):
                        HStack(alignment: .top, spacing: 10) {
                            QuotaRingCard(block: left, compact: true)
                            QuotaRingCard(block: right, compact: true)
                        }
                    }
                }
                if !page.silent.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("不报告额度").foregroundStyle(PhoneTheme.ink2)
                        Text(page.silent.joined(separator: "、")).foregroundStyle(PhoneTheme.muted)
                    }
                    .font(PhoneTheme.caption)
                    .padding(.top, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .top) { Rectangle().fill(PhoneTheme.line).frame(height: 0.5) }
                }
            }
        }
    }
}

/** Precision circular ring gauge with an etched 80% amber notch, or a dashed warning ring when no figure is reported. */
private struct QuotaRing: View {
    let percent: Int?
    let state: PhoneQuotaState
    let size: CGFloat
    var strokeWidth: CGFloat = 5
    var fontSize: CGFloat = 13

    var body: some View {
        let radius = (size - strokeWidth) / 2
        ZStack {
            if let percent {
                Circle()
                    .stroke(PhoneTheme.line, lineWidth: strokeWidth)
                    .padding(strokeWidth / 2)
                if percent > 0 {
                    Circle()
                        .trim(from: 0, to: CGFloat(min(100, max(0, percent))) / 100)
                        .stroke(quotaTone(state), style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(strokeWidth / 2)
                }
                // Calibrated 80% amber threshold tick (288° clockwise from 12 o'clock).
                Capsule()
                    .fill(PhoneTheme.amberIcon.opacity(0.65))
                    .frame(width: 1.5, height: strokeWidth + 2.5)
                    .offset(y: -radius)
                    .rotationEffect(.degrees(288))
                Text("\(percent)%")
                    .scaledFont(fontSize, weight: .semibold, relativeTo: .footnote)
                    .monospacedDigit()
                    .foregroundStyle(quotaTextTone(state))
                    .lineLimit(1)
                    .minimumScaleFactor(0.72)
                    .padding(.horizontal, strokeWidth + 3)
            } else {
                let accent = quotaTone(state)
                let isAlert = state == .limited || state == .near
                Circle()
                    .stroke(
                        isAlert ? accent.opacity(0.52) : PhoneTheme.lineStrong,
                        style: StrokeStyle(lineWidth: strokeWidth * 0.72, lineCap: .round, dash: [3.5, 3.5])
                    )
                    .padding(strokeWidth / 2)
                Image(systemName: state == .limited ? "exclamationmark.octagon.fill" : "exclamationmark")
                    .font(.system(size: max(12, size * 0.25), weight: .bold))
                    .foregroundStyle(isAlert ? quotaTextTone(state) : PhoneTheme.muted)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct QuotaRingCard: View {
    @EnvironmentObject private var model: PhoneModel
    let block: PhoneQuotaBlock
    let compact: Bool

    private var inlineGroups: Bool {
        let groups = block.windows.compactMap(\.group)
        guard !groups.isEmpty, block.windows.count <= 3 else { return false }
        return Set(groups).count == block.windows.count
    }

    private var windowSections: [(group: String?, windows: [PhoneQuotaWindow])] {
        if inlineGroups || block.windows.allSatisfy({ $0.group == nil }) {
            return [(nil, block.windows)]
        }
        var result: [(group: String?, windows: [PhoneQuotaWindow])] = []
        for window in block.windows {
            if let last = result.last, last.group == window.group {
                result[result.count - 1].windows.append(window)
            } else {
                result.append((window.group, [window]))
            }
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 7) {
                EngineTile(mark: block.mark, size: 18)
                Text(block.name)
                    .font(PhoneTheme.row)
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                    .layoutPriority(1)
                if block.reading { ProgressView().controlSize(.mini).accessibilityLabel("正在读取额度") }
                Spacer(minLength: 6)
                if !compact, !block.facts.isEmpty {
                    Text(block.facts.joined(separator: " · "))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            if block.accountLimited {
                Text("额度已用尽").font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.red)
            }
            if !block.windows.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(windowSections.enumerated()), id: \.offset) { sectionIndex, section in
                        if let group = section.group {
                            Text(group)
                                .font(PhoneTheme.caption.weight(.medium))
                                .foregroundStyle(PhoneTheme.muted)
                                .padding(.top, sectionIndex > 0 ? 2 : 0)
                        }
                        QuotaWindowStrip(windows: section.windows, inlineGroup: inlineGroups, compactCard: compact)
                    }
                }
                let paces = block.windows.compactMap(\.pace)
                if !paces.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(paces, id: \.self) { pace in
                            Text(pace).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                        }
                    }
                }
            }
            if let balance = block.balance {
                Text(balance)
                    .scaledFont(compact ? 17 : 15, weight: .semibold, relativeTo: .headline)
                    .foregroundStyle(PhoneTheme.ink)
                    .monospacedDigit()
            }
            if let note = block.note {
                HStack(spacing: 6) {
                    Text(note).foregroundStyle(PhoneTheme.muted).lineLimit(2)
                    if block.retryable, model.canRun, model.hasContentWindow {
                        Button("重试") { Task { await model.refreshQuota(retry: true) } }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                }
                .font(PhoneTheme.caption)
            }
            if let observed = block.observed {
                Text(observed)
                    .scaledFont(11, relativeTo: .caption)
                    .foregroundStyle(PhoneTheme.faint)
            }
        }
        .padding(compact ? 12 : 14)
        .frame(maxWidth: .infinity, maxHeight: compact ? .infinity : nil, alignment: .topLeading)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
    }
}

/** Renders 1, 2, or 3+ windows of a Harness as radial rings with hairline dividers and zero nested boxes. */
private struct QuotaWindowStrip: View {
    let windows: [PhoneQuotaWindow]
    let inlineGroup: Bool
    let compactCard: Bool

    var body: some View {
        if windows.count == 1, let window = windows.first {
            SideRingWindow(
                window: window,
                inlineGroup: inlineGroup,
                ringSize: compactCard ? 48 : 62,
                strokeWidth: compactCard ? 4.5 : 5,
                fontSize: compactCard ? 12 : 14,
                spacious: !compactCard
            )
        } else if windows.count == 2 {
            HStack(alignment: .center, spacing: 0) {
                SideRingWindow(window: windows[0], inlineGroup: inlineGroup, ringSize: 52, strokeWidth: 4.5, fontSize: 12, spacious: false)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, 8)
                Rectangle().fill(PhoneTheme.line).frame(width: 0.5, height: 48)
                SideRingWindow(window: windows[1], inlineGroup: inlineGroup, ringSize: 52, strokeWidth: 4.5, fontSize: 12, spacious: false)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 10)
            }
        } else {
            let chunkSize = 3
            let rows = stride(from: 0, to: windows.count, by: chunkSize).map { Array(windows[$0..<min($0 + chunkSize, windows.count)]) }
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.element.id) { index, window in
                            if index > 0 {
                                Rectangle().fill(PhoneTheme.line).frame(width: 0.5).padding(.vertical, 6)
                            }
                            StackedRingWindow(window: window, inlineGroup: inlineGroup)
                                .frame(maxWidth: .infinity)
                                .padding(.horizontal, 4)
                        }
                    }
                }
            }
        }
    }
}

private struct SideRingWindow: View {
    let window: PhoneQuotaWindow
    let inlineGroup: Bool
    let ringSize: CGFloat
    let strokeWidth: CGFloat
    let fontSize: CGFloat
    let spacious: Bool

    private var primaryTitle: String {
        if inlineGroup, let group = window.group { return group.replacingOccurrences(of: " 模型", with: "") }
        return window.name
    }
    private var resetLabel: String? {
        if spacious { return window.reset }
        return window.shortReset.map { $0 + "后重置" } ?? window.reset
    }

    var body: some View {
        HStack(alignment: .center, spacing: spacious ? 12 : 9) {
            QuotaRing(percent: window.percent, state: window.state, size: ringSize, strokeWidth: strokeWidth, fontSize: fontSize)
            VStack(alignment: .leading, spacing: 2) {
                if window.percent == nil {
                    Text(primaryTitle)
                        .scaledFont(12, weight: .medium, relativeTo: .caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                    if let status = window.status {
                        Text(status)
                            .scaledFont(spacious ? 18 : 15, weight: .semibold, relativeTo: .headline)
                            .foregroundStyle(quotaTextTone(window.state))
                            .lineLimit(1)
                    }
                } else {
                    Text(primaryTitle)
                        .scaledFont(spacious ? 14 : 13, weight: .medium, relativeTo: .subheadline)
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                    if inlineGroup, window.group != nil {
                        Text(window.name)
                            .scaledFont(11, relativeTo: .caption2)
                            .foregroundStyle(PhoneTheme.faint)
                            .lineLimit(1)
                    }
                }
                if let reset = resetLabel {
                    Text(reset)
                        .scaledFont(11, relativeTo: .caption2)
                        .foregroundStyle(PhoneTheme.muted)
                        .monospacedDigit()
                        .lineLimit(2)
                        .minimumScaleFactor(0.82)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(window.group.map { "\($0)，\(window.name)" } ?? window.name)
        .accessibilityValue([window.used, window.reset, window.pace].compactMap { $0 }.joined(separator: "，"))
    }
}

private struct StackedRingWindow: View {
    let window: PhoneQuotaWindow
    let inlineGroup: Bool

    private var captionName: String {
        if inlineGroup, let group = window.group { return group.replacingOccurrences(of: " 模型", with: "") }
        return window.name
    }
    private var resetLabel: String? { window.shortReset.map { $0 + "后重置" } ?? window.reset }

    var body: some View {
        VStack(spacing: 0) {
            QuotaRing(percent: window.percent, state: window.state, size: 58, strokeWidth: 5, fontSize: 13)
            if window.percent == nil, let status = window.status {
                Text(status)
                    .scaledFont(13, weight: .semibold, relativeTo: .footnote)
                    .foregroundStyle(quotaTextTone(window.state))
                    .lineLimit(1)
                    .padding(.top, 6)
            }
            Text(captionName)
                .scaledFont(12, weight: .medium, relativeTo: .caption)
                .foregroundStyle(PhoneTheme.ink2)
                .lineLimit(1)
                .minimumScaleFactor(0.78)
                .padding(.top, window.percent == nil ? 2 : 7)
            if let reset = resetLabel {
                Text(reset)
                    .scaledFont(10.5, relativeTo: .caption2)
                    .foregroundStyle(PhoneTheme.muted)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .padding(.top, 2)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(window.group.map { "\($0)，\(window.name)" } ?? window.name)
        .accessibilityValue([window.used, window.reset, window.pace].compactMap { $0 }.joined(separator: "，"))
    }
}

// MARK: 用量

private struct SpendTab: View {
    @EnvironmentObject private var model: PhoneModel
    let reload: Int
    @State private var period = "30"
    @State private var group = "harness"
    @State private var shown: (key: String, summary: PhoneUsageSummary)?
    @State private var cache: [String: PhoneUsageSummary] = [:]
    @State private var lastReload = 0
    @State private var failed: String?
    @State private var attempt = 0
    @State private var opening = false
    private var key: String { "\(period):\(group)" }
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if !model.hasContentWindow {
                if !model.connected && !model.offline {
                    PhoneStateView.loading("正在连接", fill: false)
                } else {
                    Button {
                        opening = true
                        Task { await model.openUsageWindow(); opening = false }
                    } label: {
                        HStack(spacing: 8) {
                            if opening { ProgressView().controlSize(.small) }
                            Text("查看用量")
                        }
                    }
                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(opening || !model.connected).padding(.top, 24)
                }
            } else {
                Picker("统计期间", selection: $period) {
                    Text("24 小时").tag("1"); Text("7 天").tag("7"); Text("30 天").tag("30"); Text("90 天").tag("90")
                }
                .pickerStyle(.segmented)
                if let failed {
                    HStack(spacing: 8) {
                        Text(failed).foregroundStyle(PhoneTheme.red)
                        Button("重试") { attempt += 1 }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                    .font(PhoneTheme.caption)
                }
                if let summary = cache[key] ?? model.cachedUsage(period: period, group: group) ?? shown?.summary {
                    let hasExact = cache[key] != nil || model.cachedUsage(period: period, group: group) != nil
                    let activeKey = hasExact ? key : (shown?.key ?? key)
                    SpendSummary(summary: summary, period: activeKey.split(separator: ":").first.map(String.init) ?? period, group: $group)
                        .opacity(activeKey == key ? 1 : 0.55)
                } else if failed == nil {
                    PhoneStateView.loading("正在读取用量", fill: false)
                }
            }
        }
        .task(id: "\(key):\(model.hasContentWindow):\(model.connected):\(attempt):\(reload)") { await load() }
        // A closed window takes what it read with it.
        .onChange(of: model.verifiedUntil) { _, value in if value == nil { shown = nil; cache = [:]; failed = nil } }
    }
    private func load() async {
        guard model.hasContentWindow else { shown = nil; cache = [:]; return }
        let forceReload = reload != lastReload
        if forceReload {
            lastReload = reload
            cache = [:]
        }
        let asked = key
        if !forceReload, attempt == 0, let cached = cache[asked] ?? model.cachedUsage(period: period, group: group) {
            cache[asked] = cached
            shown = (asked, cached); failed = nil
            return
        }
        do {
            let summary = try await model.readUsage(period: period, group: group)
            guard !Task.isCancelled, asked == key else { return }
            cache[asked] = summary
            shown = (asked, summary); failed = nil
        } catch {
            guard !Task.isCancelled, asked == key, !(error is CancellationError) else { return }
            if (error as? NativeFailure) == .expired { model.report(error); return }
            if model.wentAway(error) {
                if shown == nil { failed = "暂时无法连接 Mac" }
                return
            }
            failed = "用量读取失败"
        }
    }
}

private struct SpendSummary: View {
    @EnvironmentObject private var model: PhoneModel
    let summary: PhoneUsageSummary
    let period: String
    @Binding var group: String
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(summary.tokensText).monospacedDigit().scaledFont(34, weight: .semibold, relativeTo: .largeTitle).foregroundStyle(PhoneTheme.ink)
                    Text("tokens").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                if !summary.facts.isEmpty {
                    Text(summary.facts.joined(separator: " · ")).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).monospacedDigit()
                }
                if !summary.costs.isEmpty {
                    HStack(spacing: 6) {
                        if summary.estimated {
                            Text("估算").scaledFont(11, weight: .medium, relativeTo: .caption2).foregroundStyle(PhoneTheme.muted)
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .overlay(RoundedRectangle(cornerRadius: 4).stroke(PhoneTheme.lineStrong, lineWidth: 0.5))
                        }
                        Text(summary.costs.joined(separator: " + ")).monospacedDigit().scaledFont(15, weight: .medium, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink2)
                    }
                }
                if summary.truncated { Text("记录太多，只算了读到的部分").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
            }
            if summary.empty {
                Text("这个期间没有 Latch 运行的用量").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.vertical, 8)
            } else {
                TokenChart(buckets: summary.buckets, hourly: period == "1")
                Picker("分组", selection: $group) {
                    Text("按 Harness").tag("harness"); Text("按模型").tag("model"); Text("按项目").tag("project")
                }
                .pickerStyle(.segmented)
                VStack(spacing: 0) {
                    ForEach(Array(summary.rows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 { Rectangle().fill(PhoneTheme.line).frame(height: 0.5) }
                        SpendRow(row: row)
                    }
                }
            }
        }
    }
}

private struct TokenChart: View {
    let buckets: [PhoneUsageBucket]
    let hourly: Bool
    /** About five labels whatever the period. */
    private var step: Int { max(1, Int((Double(buckets.count) / 5).rounded(.up))) }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(hourly ? "每小时 tokens" : "每日 tokens").font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
            Chart(buckets) { bucket in
                BarMark(x: .value("时段", String(bucket.id)), y: .value("tokens", bucket.tokens), width: .ratio(0.7))
                    .foregroundStyle(PhoneTheme.ink2.opacity(0.75))
                    .cornerRadius(1.5)
            }
            .chartXAxis {
                // A category axis labels every bar unless told otherwise: about five, the rest left blank.
                AxisMarks { value in
                    AxisValueLabel(collisionResolution: .disabled) {
                        if let index = value.as(String.self).flatMap({ Int($0) }), buckets.indices.contains(index), index % step == 0 {
                            Text(buckets[index].label).scaledFont(10, relativeTo: .caption2).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                }
            }
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { value in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5)).foregroundStyle(PhoneTheme.line)
                    AxisValueLabel {
                        if let tokens = value.as(Int.self) { Text(PhoneUsage.tokens(tokens)).scaledFont(10, relativeTo: .caption2).foregroundStyle(PhoneTheme.muted) }
                    }
                }
            }
            .frame(height: 160)
            .accessibilityLabel(hourly ? "每小时 tokens" : "每日 tokens")
        }
    }
}

private struct SpendRow: View {
    @EnvironmentObject private var model: PhoneModel
    let row: PhoneUsageRow
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let harness = row.harnessId { EngineTile(mark: model.engineMark(harness), size: 16).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 3 } }
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.name).scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(1).truncationMode(.middle)
                    if let detail = row.detail { Text(detail).scaledFont(12, relativeTo: .caption).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    Text(row.tokensText).monospacedDigit().scaledFont(15, weight: .medium, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink)
                    if let cost = row.cost { Text(cost).monospacedDigit().scaledFont(12, relativeTo: .caption).foregroundStyle(PhoneTheme.muted) }
                }
            }
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(PhoneTheme.line)
                    Capsule().fill(PhoneTheme.ink2.opacity(0.75)).frame(width: row.share > 0 ? max(3, proxy.size.width * row.share) : 0)
                }
            }
            .frame(height: 3)
            .accessibilityHidden(true)
        }
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
        .accessibilityValue("\(Int((row.share * 100).rounded()))%")
    }
}
