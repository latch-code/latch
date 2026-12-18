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
            ScrollViewReader { scrollProxy in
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
                            QuotaTab { id in
                                scrollProxy.scrollTo(id, anchor: .center)
                            }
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

private func leadingWindow(of block: PhoneQuotaBlock) -> PhoneQuotaWindow? {
    block.windows.enumerated().max { a, b in
        (a.element.state, a.element.percent ?? -1, -a.offset) < (b.element.state, b.element.percent ?? -1, -b.offset)
    }?.element
}

private struct QuotaTab: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let onFocus: (String) -> Void
    @State private var selectedId: String?

    var body: some View {
        // A window past its reset goes within the minute, without asking the Host.
        TimelineView(.periodic(from: .now, by: 60)) { _ in
            let page = PhoneUsage.quotaPage(model.snapshot["catalog"], now: model.hostNow())
            let skylineBlocks = page.blocks.filter { !$0.windows.isEmpty || $0.accountLimited }
            VStack(alignment: .leading, spacing: 12) {
                if model.snapshot == .null && !model.offline {
                    PhoneStateView.loading("正在读取额度", fill: false)
                } else if page.blocks.isEmpty && page.silent.isEmpty {
                    Text("没有用自己登录的 Harness").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).padding(.vertical, 12).padding(.horizontal, 4)
                }
                if !skylineBlocks.isEmpty {
                    QuotaSkylineCard(blocks: skylineBlocks, selectedId: selectedId) { id in
                        let next = selectedId == id ? nil : id
                        selectedId = next
                        if let next {
                            if reduceMotion { onFocus(next) }
                            else { withAnimation(.easeInOut(duration: 0.22)) { onFocus(next) } }
                        }
                    }
                }
                ForEach(page.blocks) { block in
                    QuotaBlockCard(block: block, selected: selectedId == block.id)
                        .id(block.id)
                }
                if !page.silent.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("不报告额度").foregroundStyle(PhoneTheme.muted)
                        Text(page.silent.joined(separator: "、")).foregroundStyle(PhoneTheme.ink2)
                    }
                    .font(PhoneTheme.caption).padding(.horizontal, 4).padding(.top, 4)
                }
            }
        }
    }
}

/** 液位柱阵: all subscribed Harnesses side by side on one 0–100% axis with an 80% amber warning line. */
private struct QuotaSkylineCard: View {
    let blocks: [PhoneQuotaBlock]
    let selectedId: String?
    let onSelect: (String) -> Void

    private static let tubeHeight: CGFloat = 82
    private static let headerHeight: CGFloat = 15
    private static let topGap: CGFloat = 6
    private static let columnVerticalPadding: CGFloat = 4

    private var hasNumeric: Bool {
        blocks.contains { block in block.windows.contains { $0.percent != nil } }
    }

    var body: some View {
        let content = ZStack(alignment: .top) {
            if hasNumeric {
                // Exact 80% line across all vertical tubes: column pad-top + header + gap + 20% of tube height.
                DashedThresholdLine()
                    .stroke(PhoneTheme.amberIcon.opacity(0.45), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                    .frame(height: 1)
                    .padding(.top, Self.columnVerticalPadding + Self.headerHeight + Self.topGap + Self.tubeHeight * 0.2)
                    .allowsHitTesting(false)
            }
            HStack(alignment: .top, spacing: 4) {
                ForEach(blocks) { block in
                    QuotaSkylineColumn(block: block, selected: selectedId == block.id, tubeHeight: Self.tubeHeight, headerHeight: Self.headerHeight, topGap: Self.topGap) {
                        onSelect(block.id)
                    }
                    .frame(maxWidth: blocks.count <= 6 ? .infinity : nil)
                    .frame(width: blocks.count > 6 ? 54 : nil)
                }
            }
        }
        Group {
            if blocks.count > 6 {
                ScrollView(.horizontal, showsIndicators: false) { content.padding(.horizontal, 10).padding(.vertical, 12) }
            } else {
                content.padding(.horizontal, 10).padding(.vertical, 12)
            }
        }
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
    }
}

private struct DashedThresholdLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

private struct QuotaSkylineColumn: View {
    let block: PhoneQuotaBlock
    let selected: Bool
    let tubeHeight: CGFloat
    let headerHeight: CGFloat
    let topGap: CGFloat
    let action: () -> Void

    private var lead: PhoneQuotaWindow? { leadingWindow(of: block) }
    private var state: PhoneQuotaState { block.accountLimited ? .limited : (lead?.state ?? block.state ?? .ok) }
    private var figure: String {
        if let percent = lead?.percent { return "\(percent)%" }
        if let status = lead?.status { return status }
        return block.accountLimited ? "已用尽" : "—"
    }

    var body: some View {
        let shownWindows = PhoneUsage.skylineWindows(block.windows, leading: lead, limit: 3)
        let tubeWidth: CGFloat = shownWindows.count >= 3 ? 8 : shownWindows.count == 2 ? 10 : 16
        Button(action: action) {
            VStack(spacing: 0) {
                Text(figure)
                    .font(.system(size: 11, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(quotaTextTone(state))
                    .lineLimit(1).minimumScaleFactor(0.75)
                    .frame(height: headerHeight)
                HStack(alignment: .bottom, spacing: 2.5) {
                    if shownWindows.isEmpty {
                        SkylineTube(percent: nil, state: state, secondary: false, width: 16, height: tubeHeight)
                    } else {
                        ForEach(Array(shownWindows.enumerated()), id: \.element.id) { index, window in
                            SkylineTube(percent: window.percent, state: window.state, secondary: index > 0 && window.state == .ok,
                                width: tubeWidth, height: tubeHeight)
                        }
                    }
                }
                .padding(.top, topGap)
                EngineTile(mark: block.mark, size: 16).padding(.top, 7)
                Text(lead?.briefReset ?? block.name)
                    .font(.system(size: 10)).monospacedDigit()
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(1).minimumScaleFactor(0.8)
                    .padding(.top, 3)
            }
            .padding(.vertical, 4).padding(.horizontal, 2)
            .frame(maxWidth: .infinity)
            .background(selected ? PhoneTheme.canvas : Color.clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(selected ? PhoneTheme.lineStrong : Color.clear, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(block.name)
        .accessibilityValue([lead?.name, lead?.used ?? (block.accountLimited ? "额度已用尽" : nil), lead?.reset].compactMap { $0 }.joined(separator: "，"))
    }
}

private struct SkylineTube: View {
    let percent: Int?
    let state: PhoneQuotaState
    let secondary: Bool
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        if let percent {
            ZStack(alignment: .bottom) {
                Capsule().fill(PhoneTheme.line)
                if percent > 0 {
                    Capsule()
                        .fill(secondary ? PhoneTheme.ink2.opacity(0.55) : quotaTone(state))
                        .frame(height: max(5, height * CGFloat(min(100, max(0, percent))) / 100))
                }
            }
            .frame(width: width, height: height)
            .accessibilityHidden(true)
        } else {
            ZStack {
                Capsule()
                    .fill(state == .limited ? PhoneTheme.red.opacity(0.10) : state == .near ? PhoneTheme.amberIcon.opacity(0.10) : Color.clear)
                Capsule()
                    .stroke(quotaTone(state).opacity(0.55), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                Circle().fill(quotaTone(state)).frame(width: 5, height: 5)
            }
            .frame(width: width, height: height)
            .accessibilityHidden(true)
        }
    }
}

private struct QuotaBlockCard: View {
    @EnvironmentObject private var model: PhoneModel
    let block: PhoneQuotaBlock
    let selected: Bool

    private var showStatusPill: Bool {
        !block.accountLimited && !block.windows.isEmpty && block.windows.allSatisfy { $0.percent != nil }
            && (block.state == .limited || block.state == .near)
    }

    private var useTwoColumnGrid: Bool {
        guard block.windows.count >= 2, block.windows.allSatisfy({ $0.percent != nil }) else { return false }
        let groups = block.windows.compactMap(\.group)
        if groups.isEmpty { return true }
        // Single-window model groups (e.g. Antigravity Gemini + Claude·GPT) sit cleanly side by side.
        return Set(groups).count == block.windows.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                EngineTile(mark: block.mark, size: 18)
                Text(block.name).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1).layoutPriority(1)
                if showStatusPill, let state = block.state {
                    Text(state == .limited ? "已用尽" : "将用尽")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(state == .limited ? PhoneTheme.red : PhoneTheme.amber)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background((state == .limited ? PhoneTheme.red : PhoneTheme.amberIcon).opacity(0.12), in: Capsule())
                }
                if block.reading { ProgressView().controlSize(.mini).accessibilityLabel("正在读取额度") }
                Spacer(minLength: 8)
                if !block.facts.isEmpty {
                    Text(block.facts.joined(separator: " · ")).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            if block.accountLimited {
                Text("额度已用尽").font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.red)
            }
            if useTwoColumnGrid {
                let columns = [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(block.windows) { window in
                        QuotaWindowTile(window: window, compact: true)
                    }
                }
                ForEach(block.windows.compactMap(\.pace), id: \.self) { pace in
                    Text(pace).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                }
            } else {
                ForEach(Array(block.windows.enumerated()), id: \.element.id) { index, window in
                    if let group = window.group, group != (index > 0 ? block.windows[index - 1].group : nil) {
                        Text(group).font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted).padding(.top, index > 0 ? 2 : 0)
                    }
                    QuotaWindowTile(window: window, compact: false)
                }
            }
            if let balance = block.balance { Text(balance).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).monospacedDigit() }
            if let note = block.note {
                HStack(spacing: 6) {
                    Text(note).foregroundStyle(PhoneTheme.muted)
                    if block.retryable, model.canRun, model.hasContentWindow {
                        Button("重试") { Task { await model.refreshQuota(retry: true) } }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                }
                .font(PhoneTheme.caption)
            }
            if let observed = block.observed { Text(observed).scaledFont(11.5, relativeTo: .caption).foregroundStyle(PhoneTheme.faint) }
        }
        .padding(12)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(selected ? PhoneTheme.lineStrong : PhoneTheme.line, lineWidth: selected ? 1 : 0.5))
        .accessibilityElement(children: .contain)
    }
}

private struct QuotaWindowTile: View {
    let window: PhoneQuotaWindow
    let compact: Bool
    private var tone: Color { quotaTone(window.state) }
    private var titleText: String {
        if compact, let group = window.group { return group.replacingOccurrences(of: " 模型", with: "") }
        return window.name
    }

    var body: some View {
        Group {
            if let percent = window.percent {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 4) {
                        Text(titleText).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(compact ? "\(percent)%" : window.used)
                            .foregroundStyle(window.state == .ok ? PhoneTheme.ink2 : quotaTextTone(window.state))
                            .fontWeight(.semibold).monospacedDigit()
                    }
                    .scaledFont(compact ? 12.5 : 13.5, relativeTo: .subheadline)
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            Capsule().fill(PhoneTheme.line)
                            Capsule().fill(tone)
                                .frame(width: percent == 0 ? 0 : max(4, proxy.size.width * CGFloat(percent) / 100))
                        }
                    }
                    .frame(height: compact ? 4 : 5)
                    .accessibilityHidden(true)
                    if let reset = compact ? (window.shortReset.map { $0 + "后重置" } ?? window.reset) : window.reset {
                        Text(reset).scaledFont(11, relativeTo: .caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    }
                    if !compact, let pace = window.pace {
                        Text(pace).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(window.group.map { "\($0)，\(window.name)" } ?? window.name)
                .accessibilityValue([window.used, window.reset, window.pace].compactMap { $0 }.joined(separator: "，"))
            } else {
                HStack {
                    Text(window.name).foregroundStyle(PhoneTheme.ink)
                    Spacer()
                    Text([window.status, window.reset].compactMap { $0 }.joined(separator: " · "))
                        .foregroundStyle(window.state == .ok ? PhoneTheme.muted : quotaTextTone(window.state))
                }
                .scaledFont(13.5, relativeTo: .subheadline)
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(PhoneTheme.canvas, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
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
