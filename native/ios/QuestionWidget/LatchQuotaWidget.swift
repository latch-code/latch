import AppIntents
import LatchNativeCore
import SwiftUI
import WidgetKit

// MARK: Settings

/** A Harness the widget's settings offer: those the App last wrote figures for. */
struct QuotaHarnessEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Harness"
    static let defaultQuery = QuotaHarnessQuery()
    let id: String
    let name: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct QuotaHarnessQuery: EntityQuery {
    private func all() -> [QuotaHarnessEntity] {
        guard case let .shelf(shelf) = QuotaShelfFile.read() else { return [] }
        return shelf["harnesses"].array.compactMap { harness in
            harness["id"].string.map { QuotaHarnessEntity(id: $0, name: PhoneStart.engineName(harness)) }
        }
    }
    func entities(for identifiers: [String]) async throws -> [QuotaHarnessEntity] {
        let matching = Set(identifiers + identifiers.map(PhoneQuotaWidget.anonymousId))
        return all().filter { matching.contains($0.id) }
    }
    func suggestedEntities() async throws -> [QuotaHarnessEntity] { all() }
}

struct QuotaWidgetIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "额度"
    @Parameter(title: "Harness") var harness: QuotaHarnessEntity?
}

// MARK: Timeline

struct QuotaEntry: TimelineEntry {
    let date: Date
    /** The chosen Harness first; empty when the App has written nothing yet. */
    let harnesses: [PhoneQuotaWidgetHarness]
}

struct QuotaProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> QuotaEntry { QuotaEntry(date: Date(), harnesses: [PhoneQuotaWidget.placeholder]) }
    private func entry(_ shelf: NativeJSON?, at date: Date, chosen: String?) -> QuotaEntry {
        QuotaEntry(date: date, harnesses: shelf.map { PhoneQuotaWidget.ordered(PhoneQuotaWidget.harnesses($0, now: date), chosen: chosen) } ?? [])
    }
    func snapshot(for configuration: QuotaWidgetIntent, in context: Context) async -> QuotaEntry {
        guard case let .shelf(shelf) = QuotaShelfFile.read() else { return entry(nil, at: Date(), chosen: nil) }
        return entry(shelf, at: Date(), chosen: configuration.harness?.id)
    }
    /**
     * Redrawn as reset and age words change; the App asks for a new timeline whenever it writes the file. A file the data
     * protection keeps shut before the first unlock is asked for again a quarter of an hour on, rather than drawn as gone.
     */
    func timeline(for configuration: QuotaWidgetIntent, in context: Context) async -> Timeline<QuotaEntry> {
        let now = Date()
        switch QuotaShelfFile.read() {
        case .missing: return Timeline(entries: [entry(nil, at: now, chosen: nil)], policy: .never)
        case .unreadable: return Timeline(entries: [entry(nil, at: now, chosen: nil)], policy: .after(now.addingTimeInterval(PhoneQuotaWidget.staleAfter)))
        case let .shelf(shelf):
            let entries = PhoneQuotaWidget.refreshDates(shelf, now: now).map { entry(shelf, at: $0, chosen: configuration.harness?.id) }
            return Timeline(entries: entries, policy: .atEnd)
        }
    }
}

// MARK: Widget

struct LatchQuotaWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: PhoneQuotaWidget.kind, intent: QuotaWidgetIntent.self, provider: QuotaProvider()) { entry in
            QuotaWidgetView(entry: entry)
        }
        .configurationDisplayName("额度")
        .description("Harness 的用量与重置时间")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryCircular])
    }
}

private extension PhoneQuotaWindow {
    /** 「68%」, or the state's words where the Harness gave no figure. */
    var figure: String { percent.map { "\($0)%" } ?? status ?? "" }
}

private func tone(_ state: PhoneQuotaState?, stale: Bool) -> Color {
    if stale { return state == .limited ? PhoneTheme.red.opacity(0.45) : PhoneTheme.faint }
    switch state {
    case .limited: return PhoneTheme.red
    case .near: return PhoneTheme.amberIcon
    default: return PhoneTheme.ink2
    }
}

private func textTone(_ state: PhoneQuotaState?, stale: Bool) -> Color {
    if stale { return PhoneTheme.muted }
    switch state {
    case .limited: return PhoneTheme.red
    case .near: return PhoneTheme.amber
    default: return PhoneTheme.ink2
    }
}

private func widgetStatusSummary(_ harnesses: [PhoneQuotaWidgetHarness]) -> String? {
    let limited = harnesses.filter { $0.accountLimited || $0.state == .limited }.count
    let near = harnesses.filter { !$0.accountLimited && $0.state == .near }.count
    var parts: [String] = []
    if limited > 0 { parts.append("\(limited) 已用尽") }
    if near > 0 { parts.append("\(near) 将用尽") }
    if !parts.isEmpty { return parts.joined(separator: " · ") }
    return harnesses.count >= 2 ? "\(harnesses.count) 个订阅" : nil
}

/** Single radial ring (Apple Batteries style) with the Harness brand mark centered inside. */
private struct WidgetRing: View {
    let mark: String?
    let percent: Int?
    let state: PhoneQuotaState?
    let stale: Bool
    let size: CGFloat
    let strokeWidth: CGFloat
    let iconSize: CGFloat

    var body: some View {
        ZStack {
            if let percent {
                Circle()
                    .stroke(PhoneTheme.line, lineWidth: strokeWidth)
                    .padding(strokeWidth / 2)
                if percent > 0 {
                    Circle()
                        .trim(from: 0, to: CGFloat(min(100, max(0, percent))) / 100)
                        .stroke(tone(state, stale: stale), style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(strokeWidth / 2)
                }
            } else {
                Circle()
                    .stroke(
                        tone(state, stale: stale).opacity(stale ? 0.45 : 0.65),
                        style: StrokeStyle(lineWidth: strokeWidth * 0.72, lineCap: .round, dash: [3, 3])
                    )
                    .padding(strokeWidth / 2)
            }
            QuotaMark(mark: mark, size: iconSize)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/** Dual concentric rings for multi-window Harnesses (outer = tightest window, inner = secondary window). */
private struct WidgetConcentricRing: View {
    let harness: PhoneQuotaWidgetHarness
    let size: CGFloat

    var body: some View {
        let shown = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
        let outerWindow = harness.leading ?? shown.first
        let innerWindow = outerWindow.flatMap { lead in shown.first(where: { $0.id != lead.id }) }
        let outerState = widgetColumnState(harness)
        if let innerWindow {
            let outerStroke: CGFloat = 4.5
            let innerStroke: CGFloat = 4
            let innerSize = size - outerStroke * 2 - 4
            ZStack {
                ringLayer(percent: outerWindow?.percent, state: outerState, secondary: false, diameter: size, stroke: outerStroke)
                ringLayer(percent: innerWindow.percent, state: innerWindow.state, secondary: true, diameter: innerSize, stroke: innerStroke)
                QuotaMark(mark: harness.mark, size: 15)
            }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
        } else {
            WidgetRing(
                mark: harness.mark,
                percent: outerWindow?.percent,
                state: outerState,
                stale: harness.stale,
                size: size,
                strokeWidth: 4.5,
                iconSize: 16
            )
        }
    }

    @ViewBuilder
    private func ringLayer(percent: Int?, state: PhoneQuotaState?, secondary: Bool, diameter: CGFloat, stroke: CGFloat) -> some View {
        let fillColor = secondary && !harness.stale && state == .ok ? PhoneTheme.ink2.opacity(0.55) : tone(state, stale: harness.stale)
        ZStack {
            if let percent {
                Circle()
                    .stroke(PhoneTheme.line, lineWidth: stroke)
                    .padding(stroke / 2)
                if percent > 0 {
                    Circle()
                        .trim(from: 0, to: CGFloat(min(100, max(0, percent))) / 100)
                        .stroke(fillColor, style: StrokeStyle(lineWidth: stroke, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(stroke / 2)
                }
            } else {
                Circle()
                    .stroke(fillColor.opacity(0.6), style: StrokeStyle(lineWidth: stroke * 0.72, lineCap: .round, dash: [3, 3]))
                    .padding(stroke / 2)
            }
        }
        .frame(width: diameter, height: diameter)
    }
}

/** The app's 6pt bar: neutral, amber from 80%, red at the limit; faint once the figures are out of date. */
private struct QuotaBar: View {
    let window: PhoneQuotaWindow
    let stale: Bool
    var height: CGFloat = 6
    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(PhoneTheme.line)
                if let percent = window.percent, percent > 0 {
                    Capsule().fill(tone(window.state, stale: stale)).frame(width: max(height, proxy.size.width * CGFloat(percent) / 100))
                } else if window.percent == nil, window.state != .ok {
                    Capsule().fill(tone(window.state, stale: stale))
                }
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

private struct QuotaMark: View {
    let mark: String?
    var size: CGFloat = 16
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        Group {
            if let image = EngineTile.smallImage(mark, scheme: scheme, points: size) {
                image.resizable().interpolation(.high).foregroundStyle(PhoneTheme.ink)
            } else {
                Image(systemName: "cpu").resizable().scaledToFit().foregroundStyle(PhoneTheme.muted)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/** 「更新于 20 分钟前」 behind a clock, shown only once the figures are out of date. */
private struct StaleLine: View {
    let harness: PhoneQuotaWidgetHarness
    var body: some View {
        if harness.stale, let observed = harness.observed {
            Label { Text(observed) } icon: { Image(systemName: "clock") }
                .labelStyle(.titleAndIcon).font(.system(size: 11)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
        }
    }
}

private func spoken(_ harness: PhoneQuotaWidgetHarness) -> String {
    var parts = [harness.name]
    if let leading = harness.leading { parts += [leading.name, leading.used] + [leading.reset].compactMap { $0 } }
    else if harness.accountLimited { parts.append("额度已用尽") }
    else { parts.append("打开 Latch 更新") }
    if harness.stale, let observed = harness.observed { parts.append(observed) }
    return parts.joined(separator: "，")
}

struct QuotaWidgetView: View {
    let entry: QuotaEntry
    @Environment(\.widgetFamily) private var family
    var body: some View {
        content
            .widgetURL(LatchLink.quota)
            .containerBackground(for: .widget) {
                switch family {
                case .accessoryCircular: AccessoryWidgetBackground()
                case .accessoryRectangular: Color.clear
                default: PhoneTheme.canvas
                }
            }
    }
    @ViewBuilder private var content: some View {
        switch family {
        case .systemMedium: medium
        case .systemLarge: large
        case .accessoryRectangular: rectangular
        case .accessoryCircular: circular
        default: small
        }
    }

    private var empty: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("额度").font(.system(size: 13, weight: .medium)).foregroundStyle(PhoneTheme.ink)
            Spacer(minLength: 0)
            Text("打开 Latch 读取").font(.system(size: 12)).foregroundStyle(PhoneTheme.muted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    // MARK: Small: one Harness

    @ViewBuilder private var small: some View {
        if let harness = entry.harnesses.first {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    QuotaMark(mark: harness.mark)
                    Text(harness.name).font(.system(size: 13, weight: .medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                }
                Spacer(minLength: 4)
                if let leading = harness.leading {
                    Text(leading.name).font(.system(size: 12)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    Text(leading.figure).font(.system(size: 30, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(harness.stale ? PhoneTheme.muted : leading.state == .ok ? PhoneTheme.ink : textTone(leading.state, stale: false))
                        .lineLimit(1).minimumScaleFactor(0.6)
                    QuotaBar(window: leading, stale: harness.stale).padding(.top, 6).padding(.bottom, 8)
                    if let reset = leading.reset { Text(reset).font(.system(size: 11)).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
                } else {
                    Text(harness.accountLimited ? "额度已用尽" : "打开 Latch 更新").font(.system(size: 12))
                        .foregroundStyle(harness.accountLimited ? PhoneTheme.red : PhoneTheme.muted)
                }
                StaleLine(harness: harness).padding(.top, 2)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken(harness))
        } else { empty }
    }

    // MARK: Medium: Apple Batteries style radial ring grid (up to 6 Harnesses)

    @ViewBuilder private var medium: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            let staleCaption = PhoneQuotaWidget.staleCaption(shown)
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Text("额度").font(.system(size: 11, weight: .semibold)).foregroundStyle(PhoneTheme.ink2)
                    Spacer(minLength: 4)
                    if let staleCaption {
                        Label(staleCaption, systemImage: "clock")
                            .labelStyle(.titleAndIcon).font(.system(size: 10)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    } else if let summary = widgetStatusSummary(shown) {
                        Text(summary).font(.system(size: 10)).foregroundStyle(PhoneTheme.faint).lineLimit(1)
                    }
                }
                if shown.count <= 3 {
                    HStack(spacing: 8) {
                        ForEach(shown) { harness in
                            MediumSpaciousRingTile(harness: harness)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    let topRow = Array(shown.prefix(3))
                    let bottomRow = Array(shown.dropFirst(3))
                    VStack(spacing: 7) {
                        HStack(spacing: 7) {
                            ForEach(topRow) { harness in
                                MediumCompactRingTile(harness: harness)
                            }
                        }
                        HStack(spacing: 7) {
                            ForEach(bottomRow) { harness in
                                MediumCompactRingTile(harness: harness)
                            }
                            if bottomRow.count < 3 {
                                ForEach(0..<(3 - bottomRow.count), id: \.self) { _ in
                                    Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    // MARK: Large: 3×2 concentric dual-ring bay + 3 hairline-divided priority rows

    @ViewBuilder private var large: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            let staleCaption = PhoneQuotaWidget.staleCaption(shown)
            let urgent = Array(PhoneQuotaWidget.urgentOrder(entry.harnesses).prefix(3))
            let rows = stride(from: 0, to: shown.count, by: 3).map { Array(shown[$0..<min($0 + 3, shown.count)]) }
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Text("额度全景").font(.system(size: 13, weight: .semibold)).foregroundStyle(PhoneTheme.ink)
                    Spacer(minLength: 6)
                    if let staleCaption {
                        Label(staleCaption, systemImage: "clock")
                            .labelStyle(.titleAndIcon).font(.system(size: 10.5)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    } else if let summary = widgetStatusSummary(shown) {
                        Text(summary).font(.system(size: 10.5)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    }
                }
                VStack(spacing: 10) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        HStack(spacing: 8) {
                            ForEach(row) { harness in
                                LargeRingCell(harness: harness)
                            }
                            if rows.count > 1 && row.count < 3 {
                                ForEach(0..<(3 - row.count), id: \.self) { _ in
                                    Color.clear.frame(maxWidth: .infinity)
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 10)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
                VStack(spacing: 0) {
                    ForEach(Array(urgent.enumerated()), id: \.element.id) { index, harness in
                        if index > 0 {
                            Rectangle().fill(PhoneTheme.line).frame(height: 0.5)
                        }
                        LargePriorityRow(harness: harness)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    // MARK: Lock Screen: the chosen Harness's worst window

    @ViewBuilder private var rectangular: some View {
        if let harness = entry.harnesses.first {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(harness.name).font(.headline).lineLimit(1)
                    Spacer(minLength: 4)
                    if let leading = harness.leading { Text(leading.figure).font(.headline).monospacedDigit() }
                }
                if let leading = harness.leading {
                    Gauge(value: Double(leading.percent ?? (leading.state == .ok ? 0 : 100)), in: 0...100) { EmptyView() }
                        .gaugeStyle(.accessoryLinearCapacity)
                    if harness.stale, let observed = harness.observed { Label(observed, systemImage: "clock").font(.caption).lineLimit(1) }
                    else { Text(leading.reset ?? leading.name).font(.caption).lineLimit(1) }
                } else {
                    Text(harness.accountLimited ? "额度已用尽" : "打开 Latch 更新").font(.caption)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken(harness))
        } else {
            VStack(alignment: .leading, spacing: 2) {
                Text("额度").font(.headline)
                Text("打开 Latch 读取").font(.caption)
            }
        }
    }

    @ViewBuilder private var circular: some View {
        if let harness = entry.harnesses.first, let leading = harness.leading {
            Gauge(value: Double(leading.percent ?? (leading.state == .ok ? 0 : 100)), in: 0...100) {
                EmptyView()
            } currentValueLabel: {
                VStack(spacing: 0) {
                    if let percent = leading.percent { Text("\(percent)").monospacedDigit() } else { Image(systemName: "exclamationmark") }
                    if harness.stale { Image(systemName: "clock").font(.system(size: 8)) }
                }
            }
            .gaugeStyle(.accessoryCircularCapacity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken(harness))
        } else {
            Gauge(value: 0, in: 0...100) { EmptyView() } currentValueLabel: { Text("–") }
                .gaugeStyle(.accessoryCircularCapacity)
                .accessibilityLabel(entry.harnesses.first.map(spoken) ?? "额度，打开 Latch 读取")
        }
    }
}

private func widgetColumnFigure(_ harness: PhoneQuotaWidgetHarness) -> String {
    if let leading = harness.leading, !leading.figure.isEmpty { return leading.figure }
    return harness.accountLimited ? "已用尽" : "—"
}

private func widgetColumnState(_ harness: PhoneQuotaWidgetHarness) -> PhoneQuotaState? {
    harness.accountLimited ? .limited : (harness.leading?.state ?? harness.state)
}

private struct MediumSpaciousRingTile: View {
    let harness: PhoneQuotaWidgetHarness

    var body: some View {
        let state = widgetColumnState(harness)
        VStack(spacing: 0) {
            WidgetRing(
                mark: harness.mark,
                percent: harness.leading?.percent,
                state: state,
                stale: harness.stale,
                size: 48,
                strokeWidth: 4.5,
                iconSize: 18
            )
            Text(widgetColumnFigure(harness))
                .font(.system(size: 15, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
                .lineLimit(1).minimumScaleFactor(0.75)
                .padding(.top, 7)
            Text(harness.name)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(PhoneTheme.ink2)
                .lineLimit(1)
                .padding(.top, 2)
            if let reset = harness.leading?.briefReset {
                Text(reset)
                    .font(.system(size: 9.5)).monospacedDigit()
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(1)
                    .padding(.top, 1)
            }
        }
        .padding(.vertical, 8).padding(.horizontal, 6)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

private struct MediumCompactRingTile: View {
    let harness: PhoneQuotaWidgetHarness

    var body: some View {
        let state = widgetColumnState(harness)
        HStack(spacing: 7) {
            WidgetRing(
                mark: harness.mark,
                percent: harness.leading?.percent,
                state: state,
                stale: harness.stale,
                size: 38,
                strokeWidth: 3.8,
                iconSize: 16
            )
            VStack(alignment: .leading, spacing: 2) {
                Text(widgetColumnFigure(harness))
                    .font(.system(size: 13.5, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(textTone(state, stale: harness.stale))
                    .lineLimit(1).minimumScaleFactor(0.72)
                Text(harness.leading?.briefReset ?? harness.name)
                    .font(.system(size: 9.5)).monospacedDigit()
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(1).minimumScaleFactor(0.75)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 7).padding(.vertical, 6)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(PhoneTheme.line, lineWidth: 0.5))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

private struct LargeRingCell: View {
    let harness: PhoneQuotaWidgetHarness

    var body: some View {
        let state = widgetColumnState(harness)
        VStack(spacing: 3) {
            WidgetConcentricRing(harness: harness, size: 48)
            Text(widgetColumnFigure(harness))
                .font(.system(size: 11.5, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
                .lineLimit(1).minimumScaleFactor(0.75)
            Text(harness.name)
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(PhoneTheme.muted)
                .lineLimit(1).minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

private struct LargePriorityRow: View {
    let harness: PhoneQuotaWidgetHarness

    private var subtitle: String {
        guard let leading = harness.leading else { return harness.accountLimited ? "额度已用尽" : "打开 Latch 更新" }
        var parts = [leading.name]
        if let reset = leading.reset { parts.append(reset) }
        if let other = harness.windows.first(where: { $0.id != leading.id }) {
            let otherText = other.percent.map { "\(other.shortName) \($0)%" } ?? other.status
            if let otherText { parts.append(otherText) }
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        let state = widgetColumnState(harness)
        HStack(spacing: 8) {
            QuotaMark(mark: harness.mark, size: 15)
            VStack(alignment: .leading, spacing: 1) {
                Text(harness.name).font(.system(size: 12, weight: .semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Text(subtitle).font(.system(size: 10)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
            }
            Spacer(minLength: 4)
            Text(widgetColumnFigure(harness))
                .font(.system(size: 13, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}
