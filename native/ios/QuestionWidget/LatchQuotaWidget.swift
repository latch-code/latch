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

private struct WidgetThresholdLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

/** Vertical pill meter for Medium and Large widgets; renders an honest dashed outline when no numeric figure exists. */
private struct WidgetSkylineTube: View {
    let percent: Int?
    let state: PhoneQuotaState?
    let stale: Bool
    let secondary: Bool
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        if let percent {
            ZStack(alignment: .bottom) {
                Capsule().fill(PhoneTheme.line)
                if percent > 0 {
                    Capsule()
                        .fill(secondary && !stale && state == .ok ? PhoneTheme.ink2.opacity(0.52) : tone(state, stale: stale))
                        .frame(height: max(4, height * CGFloat(min(100, max(0, percent))) / 100))
                }
            }
            .frame(width: width, height: height)
            .accessibilityHidden(true)
        } else {
            let stroke = tone(state, stale: stale)
            ZStack {
                if !stale, state == .limited || state == .near {
                    Capsule().fill((state == .limited ? PhoneTheme.red : PhoneTheme.amberIcon).opacity(0.10))
                }
                Capsule().stroke(stroke.opacity(0.6), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                Circle().fill(stroke).frame(width: 4.5, height: 4.5)
            }
            .frame(width: width, height: height)
            .accessibilityHidden(true)
        }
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

    // MARK: Medium: up to six vertical meter columns

    @ViewBuilder private var medium: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            let staleCaption = PhoneQuotaWidget.staleCaption(shown)
            let hasNumeric = shown.contains { $0.leading?.percent != nil }
            let tubeHeight: CGFloat = 60
            let pctHeight: CGFloat = 13
            let tubeGap: CGFloat = 4
            let tubeWidth: CGFloat = shown.count <= 3 ? 18 : 14
            VStack(alignment: .leading, spacing: 6) {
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
                ZStack(alignment: .top) {
                    if hasNumeric {
                        WidgetThresholdLine()
                            .stroke(PhoneTheme.amberIcon.opacity(0.42), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                            .frame(height: 1)
                            .padding(.top, pctHeight + tubeGap + tubeHeight * 0.2)
                    }
                    HStack(alignment: .top, spacing: 4) {
                        ForEach(shown) { harness in
                            MediumSkylineColumn(harness: harness, tubeWidth: tubeWidth, tubeHeight: tubeHeight, pctHeight: pctHeight, tubeGap: tubeGap)
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    // MARK: Large: six-column twin-tube skyline + three priority rows

    @ViewBuilder private var large: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            let staleCaption = PhoneQuotaWidget.staleCaption(shown)
            let hasNumeric = shown.contains { harness in harness.windows.contains { $0.percent != nil } }
            let urgent = Array(PhoneQuotaWidget.urgentOrder(entry.harnesses).prefix(3))
            let tubeHeight: CGFloat = 88
            let pctHeight: CGFloat = 13
            let tubeGap: CGFloat = 5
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
                ZStack(alignment: .top) {
                    if hasNumeric {
                        WidgetThresholdLine()
                            .stroke(PhoneTheme.amberIcon.opacity(0.42), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
                            .frame(height: 1)
                            .padding(.top, pctHeight + tubeGap + tubeHeight * 0.2)
                    }
                    HStack(alignment: .top, spacing: 4) {
                        ForEach(shown) { harness in
                            LargeSkylineColumn(harness: harness, tubeHeight: tubeHeight, pctHeight: pctHeight, tubeGap: tubeGap)
                        }
                    }
                }
                .padding(.horizontal, 8).padding(.vertical, 10)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                VStack(spacing: 6) {
                    ForEach(urgent) { harness in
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

private struct MediumSkylineColumn: View {
    let harness: PhoneQuotaWidgetHarness
    let tubeWidth: CGFloat
    let tubeHeight: CGFloat
    let pctHeight: CGFloat
    let tubeGap: CGFloat

    var body: some View {
        let state = widgetColumnState(harness)
        VStack(spacing: 0) {
            Text(widgetColumnFigure(harness))
                .font(.system(size: 11, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
                .lineLimit(1).minimumScaleFactor(0.72)
                .frame(height: pctHeight)
            WidgetSkylineTube(percent: harness.leading?.percent, state: state, stale: harness.stale, secondary: false, width: tubeWidth, height: tubeHeight)
                .padding(.top, tubeGap)
            QuotaMark(mark: harness.mark, size: 15).padding(.top, 5)
            Text(harness.leading?.briefReset ?? harness.name)
                .font(.system(size: 9.5)).monospacedDigit()
                .foregroundStyle(PhoneTheme.muted)
                .lineLimit(1).minimumScaleFactor(0.75)
                .padding(.top, 2)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

private struct LargeSkylineColumn: View {
    let harness: PhoneQuotaWidgetHarness
    let tubeHeight: CGFloat
    let pctHeight: CGFloat
    let tubeGap: CGFloat

    var body: some View {
        let state = widgetColumnState(harness)
        let shownWindows = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
        let twin = shownWindows.count > 1
        VStack(spacing: 0) {
            Text(widgetColumnFigure(harness))
                .font(.system(size: 11, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
                .lineLimit(1).minimumScaleFactor(0.72)
                .frame(height: pctHeight)
            HStack(alignment: .bottom, spacing: 2.5) {
                if shownWindows.isEmpty {
                    WidgetSkylineTube(percent: nil, state: state, stale: harness.stale, secondary: false, width: 14, height: tubeHeight)
                } else {
                    ForEach(Array(shownWindows.enumerated()), id: \.element.id) { index, window in
                        WidgetSkylineTube(percent: window.percent, state: window.state, stale: harness.stale, secondary: index > 0,
                            width: twin ? 9 : 14, height: tubeHeight)
                    }
                }
            }
            .padding(.top, tubeGap)
            QuotaMark(mark: harness.mark, size: 15).padding(.top, 6)
            Text(harness.name)
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(PhoneTheme.muted)
                .lineLimit(1).minimumScaleFactor(0.75)
                .padding(.top, 2)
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
        let pillBg: Color = {
            if harness.stale { return PhoneTheme.line }
            switch state {
            case .limited: return PhoneTheme.red.opacity(0.12)
            case .near: return PhoneTheme.amberIcon.opacity(0.12)
            default: return PhoneTheme.line
            }
        }()
        HStack(spacing: 8) {
            QuotaMark(mark: harness.mark, size: 16)
            VStack(alignment: .leading, spacing: 1) {
                Text(harness.name).font(.system(size: 12, weight: .semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Text(subtitle).font(.system(size: 10)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
            }
            Spacer(minLength: 4)
            Text(widgetColumnFigure(harness))
                .font(.system(size: 11, weight: .semibold)).monospacedDigit()
                .foregroundStyle(textTone(state, stale: harness.stale))
                .padding(.horizontal, 7).padding(.vertical, 3)
                .background(pillBg, in: Capsule())
        }
        .padding(.horizontal, 9).padding(.vertical, 7)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}
