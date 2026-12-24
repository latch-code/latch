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

private func quotaFillGradient(_ state: PhoneQuotaState?) -> LinearGradient {
    let end = quotaTone(state)
    let start: Color = switch state {
    case .limited: PhoneTheme.red.opacity(0.8)
    case .near: PhoneTheme.amberIcon.opacity(0.8)
    default: PhoneTheme.ink2.opacity(0.72)
    }
    return LinearGradient(colors: [start, end], startPoint: .leading, endPoint: .trailing)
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

private func isBalanceOnlyBlock(_ block: PhoneQuotaBlock) -> Bool {
    block.windows.isEmpty && !block.accountLimited && block.balance != nil && block.note == nil && !block.retryable
}

private func isPairableStatusBlock(_ block: PhoneQuotaBlock) -> Bool {
    block.windows.isEmpty && !block.accountLimited && !block.retryable && block.balance == nil
}

private func groupDeckRows(_ blocks: [PhoneQuotaBlock]) -> [QuotaDeckRow] {
    var rows: [QuotaDeckRow] = []
    var index = 0
    while index < blocks.count {
        let current = blocks[index]
        if isPairableStatusBlock(current), index + 1 < blocks.count, isPairableStatusBlock(blocks[index + 1]) {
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
            let dockedBalances = page.blocks.filter(isBalanceOnlyBlock)
            let showBalanceDock = !dockedBalances.isEmpty && dockedBalances.count < page.blocks.count
            let mainBlocks = showBalanceDock ? page.blocks.filter { !isBalanceOnlyBlock($0) } : page.blocks
            let rows = groupDeckRows(mainBlocks)
            VStack(alignment: .leading, spacing: 10) {
                if model.snapshot == .null && !model.offline {
                    PhoneStateView.loading("正在读取额度", fill: false)
                } else if page.blocks.isEmpty && page.silent.isEmpty {
                    Text("没有用自己登录的 Harness").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.vertical, 12).padding(.horizontal, 4)
                }
                if showBalanceDock {
                    ForEach(dockedBalances) { block in
                        QuotaBalanceRow(block: block)
                    }
                }
                ForEach(rows) { row in
                    switch row {
                    case let .full(block):
                        QuotaCard(block: block, compact: false)
                    case let .pair(left, right):
                        HStack(alignment: .top, spacing: 10) {
                            QuotaCard(block: left, compact: true)
                            QuotaCard(block: right, compact: true)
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
                    .overlay(alignment: .top) { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                }
            }
        }
    }
}

/** Slim single-line grouped row for prepaid balance-only Harnesses (e.g. DeepSeek), avoiding empty cards. */
private struct QuotaBalanceRow: View {
    let block: PhoneQuotaBlock
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 8) {
            EngineTile(mark: block.mark, size: 16)
            Text(block.name)
                .font(PhoneTheme.row)
                .foregroundStyle(PhoneTheme.ink)
                .lineLimit(1)
            if block.reading { ProgressView().controlSize(.mini).accessibilityLabel("正在读取额度") }
            Spacer(minLength: 8)
            if let balance = block.balance {
                Text(balance)
                    .scaledFont(13.5, weight: .semibold, relativeTo: .subheadline)
                    .foregroundStyle(PhoneTheme.ink)
                    .monospacedDigit()
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .background(scheme == .dark ? PhoneTheme.raised : PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .accessibilityElement(children: .combine)
    }
}

/** Pure 5pt matte precision linear bar with an optional subtle 80% hairline cutout, or a calm translucent status rail. */
private struct MinimalQuotaBar: View {
    let percent: Int?
    let state: PhoneQuotaState
    var showThreshold: Bool = true
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let surface = scheme == .dark ? PhoneTheme.raised : PhoneTheme.sunken
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                if let percent {
                    Capsule().fill(PhoneTheme.line)
                    if percent > 0 {
                        Capsule()
                            .fill(quotaFillGradient(state))
                            .frame(width: max(4, proxy.size.width * CGFloat(min(100, percent)) / 100))
                    }
                    if showThreshold {
                        Rectangle()
                            .fill(surface.opacity(0.75))
                            .frame(width: 1)
                            .offset(x: proxy.size.width * 0.8)
                    }
                } else {
                    let accent = quotaTone(state)
                    let isAlert = state == .limited || state == .near
                    Capsule()
                        .fill(isAlert ? accent.opacity(0.22) : PhoneTheme.line)
                        .overlay(Capsule().stroke(isAlert ? accent.opacity(0.32) : Color.clear, lineWidth: 0.5))
                }
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

private struct QuotaCard: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var scheme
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
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                EngineTile(mark: block.mark, size: 16)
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
                        if sectionIndex > 0 {
                            Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                        }
                        VStack(alignment: .leading, spacing: 7) {
                            if let group = section.group {
                                Text(group)
                                    .scaledFont(11, weight: .medium, relativeTo: .caption)
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                            QuotaWindowGrid(windows: section.windows, inlineGroup: inlineGroups)
                        }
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
                    .scaledFont(15, weight: .semibold, relativeTo: .headline)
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
        .background(scheme == .dark ? PhoneTheme.raised : PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .accessibilityElement(children: .contain)
    }
}

/** Arranges 1 window full-width, 2 windows side-by-side, and 3+ windows in clean pairs with any trailing window full-width. */
private struct QuotaWindowGrid: View {
    let windows: [PhoneQuotaWindow]
    let inlineGroup: Bool

    var body: some View {
        if windows.count == 1, let only = windows.first {
            WideLimitRow(window: only, inlineGroup: inlineGroup)
        } else {
            let pairCount = windows.count / 2
            let hasTrailing = windows.count % 2 == 1
            VStack(alignment: .leading, spacing: 10) {
                ForEach(0..<pairCount, id: \.self) { pairIndex in
                    if pairIndex > 0 {
                        Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                    }
                    HStack(alignment: .top, spacing: 14) {
                        CompactLimitColumn(window: windows[pairIndex * 2], inlineGroup: inlineGroup)
                        CompactLimitColumn(window: windows[pairIndex * 2 + 1], inlineGroup: inlineGroup)
                    }
                }
                if hasTrailing, let trailing = windows.last {
                    Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                    WideLimitRow(window: trailing, inlineGroup: inlineGroup)
                }
            }
        }
    }
}

private struct WideLimitRow: View {
    let window: PhoneQuotaWindow
    let inlineGroup: Bool

    private var title: String {
        if inlineGroup, let group = window.group { return group.replacingOccurrences(of: " 模型", with: "") }
        return window.name
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(title)
                    .scaledFont(13, weight: .medium, relativeTo: .subheadline)
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                if let reset = window.reset {
                    Text(reset)
                        .scaledFont(11.5, relativeTo: .caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .monospacedDigit()
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: 6)
                if let percent = window.percent {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        Text("已用")
                            .scaledFont(10.5, relativeTo: .caption2)
                            .foregroundStyle(PhoneTheme.faint)
                        Text("\(percent)%")
                            .scaledFont(14.5, weight: .semibold, relativeTo: .subheadline)
                            .monospacedDigit()
                            .foregroundStyle(quotaTextTone(window.state))
                    }
                    .lineLimit(1)
                } else if let status = window.status {
                    Text(status)
                        .scaledFont(13.5, weight: .semibold, relativeTo: .subheadline)
                        .foregroundStyle(quotaTextTone(window.state))
                        .lineLimit(1)
                }
            }
            MinimalQuotaBar(percent: window.percent, state: window.state)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(window.group.map { "\($0)，\(window.name)" } ?? window.name)
        .accessibilityValue([window.used, window.reset, window.pace].compactMap { $0 }.joined(separator: "，"))
    }
}

private struct CompactLimitColumn: View {
    let window: PhoneQuotaWindow
    let inlineGroup: Bool

    private var title: String {
        if inlineGroup, let group = window.group { return group.replacingOccurrences(of: " 模型", with: "") }
        return window.name
    }
    private var resetLabel: String? { window.shortReset.map { $0 + "后重置" } ?? window.reset }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(title)
                    .scaledFont(12.5, weight: .medium, relativeTo: .footnote)
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                Spacer(minLength: 4)
                if let percent = window.percent {
                    Text("\(percent)%")
                        .scaledFont(14, weight: .semibold, relativeTo: .subheadline)
                        .monospacedDigit()
                        .foregroundStyle(quotaTextTone(window.state))
                        .lineLimit(1)
                } else if let status = window.status {
                    Text(status)
                        .scaledFont(13, weight: .semibold, relativeTo: .footnote)
                        .foregroundStyle(quotaTextTone(window.state))
                        .lineLimit(1)
                }
            }
            MinimalQuotaBar(percent: window.percent, state: window.state)
            if let reset = resetLabel {
                Text(reset)
                    .scaledFont(10.5, relativeTo: .caption2)
                    .foregroundStyle(PhoneTheme.faint)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.82)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
                                .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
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
                        if index > 0 { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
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
