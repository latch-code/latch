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
        return all().filter { matching.contains($0.id) || matching.contains(PhoneQuotaWidget.anonymousId($0.id)) }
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

    /** Concise window title for Large widget cells: strips leading 「每 」 so 「5 小时 · 1时」 stays crisp. */
    var cellTitle: String {
        name.hasPrefix("每 ") ? String(name.dropFirst(2)) : name
    }
}

private func tone(_ state: PhoneQuotaState?, stale: Bool) -> Color {
    if stale { return state == .limited ? PhoneTheme.red.opacity(0.45) : PhoneTheme.faint }
    switch state {
    case .limited: return PhoneTheme.red
    case .near: return PhoneTheme.amberIcon
    default: return PhoneTheme.ink2
    }
}

private func fillGradient(_ state: PhoneQuotaState?, stale: Bool) -> LinearGradient {
    let end = tone(state, stale: stale)
    let start = stale ? end.opacity(0.7) : end.opacity(0.76)
    return LinearGradient(colors: [start, end], startPoint: .leading, endPoint: .trailing)
}

private func textTone(_ state: PhoneQuotaState?, stale: Bool) -> Color {
    if stale { return PhoneTheme.muted }
    switch state {
    case .limited: return PhoneTheme.red
    case .near: return PhoneTheme.amber
    default: return PhoneTheme.ink
    }
}

/** Pure matte precision linear bar with subtle gradient finish and optional 80% cutout tick. */
private struct MinimalWidgetBar: View {
    let percent: Int?
    let state: PhoneQuotaState?
    let stale: Bool
    var height: CGFloat = 4.5
    var showTick: Bool = false

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                if let percent {
                    Capsule().fill(PhoneTheme.line)
                    if percent > 0 {
                        Capsule()
                            .fill(fillGradient(state, stale: stale))
                            .frame(width: max(height, proxy.size.width * CGFloat(min(100, percent)) / 100))
                    }
                    if showTick {
                        Rectangle()
                            .fill(PhoneTheme.canvas.opacity(0.72))
                            .frame(width: 1)
                            .offset(x: proxy.size.width * 0.8)
                    }
                } else if state == .limited || state == .near {
                    let accent = tone(state, stale: stale)
                    Capsule()
                        .fill(accent.opacity(stale ? 0.16 : 0.22))
                        .overlay(Capsule().stroke(accent.opacity(0.32), lineWidth: 0.5))
                } else {
                    Capsule().fill(PhoneTheme.line)
                }
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

private struct QuotaMark: View {
    let mark: String?
    var size: CGFloat = 15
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

/** Quiet header status summary: stale clock once out of date, else matte semantic counts without pill clutter. */
private struct WidgetHeader: View {
    let title: String
    let harnesses: [PhoneQuotaWidgetHarness]
    let showCountFallback: Bool

    var body: some View {
        let staleCaption = PhoneQuotaWidget.staleCaption(harnesses)
        let limited = harnesses.filter { $0.accountLimited || $0.state == .limited }.count
        let near = harnesses.filter { !$0.accountLimited && $0.state == .near }.count
        HStack(spacing: 5) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(PhoneTheme.ink)
            Spacer(minLength: 4)
            if let staleCaption {
                Label(staleCaption, systemImage: "clock")
                    .labelStyle(.titleAndIcon)
                    .font(.system(size: 10))
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(1)
            } else {
                HStack(spacing: 4) {
                    if limited > 0 {
                        Text("\(limited) 已用尽")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(PhoneTheme.red)
                    }
                    if limited > 0 && near > 0 {
                        Text("·").font(.system(size: 10)).foregroundStyle(PhoneTheme.faint)
                    }
                    if near > 0 {
                        Text("\(near) 将用尽")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(PhoneTheme.amber)
                    }
                    if showCountFallback && (limited == 0 || near == 0) {
                        if limited > 0 || near > 0 {
                            Text("·").font(.system(size: 10)).foregroundStyle(PhoneTheme.faint)
                        }
                        Text("\(harnesses.count) 项")
                            .font(.system(size: 10.5))
                            .foregroundStyle(PhoneTheme.muted)
                    }
                }
                .lineLimit(1)
            }
        }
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
    let shown = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
    if !shown.isEmpty {
        for window in shown {
            parts += [window.name, window.used] + [window.reset].compactMap { $0 }
        }
    } else if harness.accountLimited {
        parts.append("额度已用尽")
    } else {
        parts.append("打开 Latch 更新")
    }
    if harness.stale, let observed = harness.observed { parts.append(observed) }
    return parts.joined(separator: "，")
}

private func widgetState(_ harness: PhoneQuotaWidgetHarness) -> PhoneQuotaState? {
    harness.accountLimited ? .limited : (harness.leading?.state ?? harness.state)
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

    // MARK: Small (2×2): one Harness

    @ViewBuilder private var small: some View {
        if let harness = entry.harnesses.first {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    QuotaMark(mark: harness.mark, size: 15)
                    Text(harness.name)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.78)
                }
                Spacer(minLength: 4)
                if let leading = harness.leading {
                    Text(leading.name).font(.system(size: 11.5)).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                    Text(leading.figure).font(.system(size: 28, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(textTone(leading.state, stale: harness.stale))
                        .lineLimit(1).minimumScaleFactor(0.6)
                    MinimalWidgetBar(percent: leading.percent, state: leading.state, stale: harness.stale, height: 5, showTick: true)
                        .padding(.top, 6).padding(.bottom, 8)
                    if let reset = leading.reset { Text(reset).font(.system(size: 10.5)).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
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

    // MARK: Medium (4×2): hairline 3-column (1–3) or borderless hairline 2×3 grid (4–6), both 5h + weekly visible

    @ViewBuilder private var medium: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            VStack(alignment: .leading, spacing: 9) {
                WidgetHeader(title: "额度", harnesses: shown, showCountFallback: shown.count <= 3)
                if shown.count <= 3 {
                    MediumThreeColumnGrid(harnesses: shown)
                } else {
                    MediumSixHairlineGrid(harnesses: shown)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    // MARK: Large (4×4): borderless Swiss hairline 2×3 grid (up to 6 Harnesses, dual windows + reset countdowns)

    @ViewBuilder private var large: some View {
        if entry.harnesses.isEmpty { empty } else {
            let shown = Array(entry.harnesses.prefix(6))
            VStack(alignment: .leading, spacing: 10) {
                WidgetHeader(title: "额度全景", harnesses: shown, showCountFallback: false)
                LargeSixHairlineGrid(harnesses: shown)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    // MARK: Lock Screen: the chosen Harness's worst window

    @ViewBuilder private var rectangular: some View {
        if let harness = entry.harnesses.first {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(harness.name).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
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

// MARK: Medium (1–3 Harnesses): three hairline-separated columns

private struct MediumThreeColumnGrid: View {
    let harnesses: [PhoneQuotaWidgetHarness]

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(harnesses.enumerated()), id: \.element.id) { index, harness in
                if index > 0 {
                    Rectangle().fill(PhoneTheme.line).frame(width: 0.5)
                }
                MediumColumnCell(harness: harness)
                    .padding(.leading, index == 0 ? 0 : 10)
                    .padding(.trailing, index == harnesses.count - 1 ? 0 : 10)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct MediumColumnCell: View {
    let harness: PhoneQuotaWidgetHarness

    var body: some View {
        let shown = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 5) {
                QuotaMark(mark: harness.mark, size: 13.5)
                Text(harness.name)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.78)
            }
            Spacer(minLength: 6)
            if shown.count >= 2 {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(shown) { window in
                        VStack(alignment: .leading, spacing: 3.5) {
                            HStack(alignment: .firstTextBaseline, spacing: 2) {
                                Text(window.briefReset.map { "\(window.shortName) · \($0)" } ?? window.shortName)
                                    .font(.system(size: 9.5))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)
                                Spacer(minLength: 2)
                                Text(window.figure)
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(textTone(window.state, stale: harness.stale))
                                    .lineLimit(1)
                            }
                            MinimalWidgetBar(percent: window.percent, state: window.state, stale: harness.stale, height: 4.5)
                        }
                    }
                }
            } else if let only = shown.first {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        if let percent = only.percent {
                            HStack(alignment: .firstTextBaseline, spacing: 1) {
                                Text("\(percent)")
                                    .font(.system(size: 21, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(textTone(only.state, stale: harness.stale))
                                Text("%")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                        } else {
                            Text(only.figure)
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(textTone(only.state, stale: harness.stale))
                        }
                        Spacer(minLength: 2)
                        Text(only.shortName)
                            .font(.system(size: 9.5))
                            .foregroundStyle(PhoneTheme.faint)
                            .lineLimit(1)
                    }
                    MinimalWidgetBar(percent: only.percent, state: only.state, stale: harness.stale, height: 4.5)
                    if let reset = only.shortReset.map({ $0 + "后重置" }) ?? only.reset {
                        Text(reset)
                            .font(.system(size: 9.5))
                            .monospacedDigit()
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                }
            } else {
                Text(harness.accountLimited ? "额度已用尽" : "打开 Latch")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(harness.accountLimited ? PhoneTheme.red : PhoneTheme.muted)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

// MARK: Medium (4–6 Harnesses): borderless hairline 2×3 grid

private struct MediumSixHairlineGrid: View {
    let harnesses: [PhoneQuotaWidgetHarness]

    var body: some View {
        let rows = stride(from: 0, to: harnesses.count, by: 2).map { Array(harnesses[$0..<min($0 + 2, harnesses.count)]) }
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                if rowIndex > 0 {
                    Rectangle().fill(PhoneTheme.line).frame(height: 0.5)
                }
                HStack(spacing: 0) {
                    MediumCompactCell(harness: row[0])
                        .padding(.trailing, 7.5)
                    Rectangle().fill(PhoneTheme.line).frame(width: 0.5)
                    if row.count > 1 {
                        MediumCompactCell(harness: row[1])
                            .padding(.leading, 7.5)
                    } else {
                        Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                            .padding(.leading, 7.5)
                    }
                }
                .frame(maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct MediumCompactCell: View {
    let harness: PhoneQuotaWidgetHarness

    var body: some View {
        let shown = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
        HStack(spacing: 5) {
            HStack(spacing: 4) {
                QuotaMark(mark: harness.mark, size: 12)
                Text(harness.name)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(2)
                    .minimumScaleFactor(0.76)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 76, alignment: .leading)
            if shown.count >= 2 {
                VStack(spacing: 3.5) {
                    ForEach(shown) { window in
                        HStack(spacing: 3) {
                            Text(window.shortName)
                                .font(.system(size: 8))
                                .foregroundStyle(PhoneTheme.faint)
                                .lineLimit(1)
                                .frame(width: 12.5, alignment: .leading)
                            MinimalWidgetBar(percent: window.percent, state: window.state, stale: harness.stale, height: 3.5)
                            Text(window.figure)
                                .font(.system(size: 9, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(textTone(window.state, stale: harness.stale))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(width: 24, alignment: .trailing)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
            } else if let only = shown.first {
                VStack(alignment: .leading, spacing: 3.5) {
                    HStack(alignment: .firstTextBaseline, spacing: 2) {
                        Text(only.briefReset.map { "\(only.shortName)·\($0)" } ?? only.shortName)
                            .font(.system(size: 8.5))
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Spacer(minLength: 2)
                        Text(only.figure)
                            .font(.system(size: 10, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(textTone(only.state, stale: harness.stale))
                            .lineLimit(1)
                    }
                    MinimalWidgetBar(percent: only.percent, state: only.state, stale: harness.stale, height: 3.5)
                }
                .frame(maxWidth: .infinity)
            } else {
                Text(harness.accountLimited ? "已用尽" : "—")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(harness.accountLimited ? PhoneTheme.red : PhoneTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}

// MARK: Large (4×4): borderless Swiss hairline 2×3 grid

private struct LargeSixHairlineGrid: View {
    let harnesses: [PhoneQuotaWidgetHarness]

    var body: some View {
        let rows = stride(from: 0, to: harnesses.count, by: 2).map { Array(harnesses[$0..<min($0 + 2, harnesses.count)]) }
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                if rowIndex > 0 {
                    Rectangle().fill(PhoneTheme.line).frame(height: 0.5)
                }
                HStack(spacing: 0) {
                    LargeGridCell(harness: row[0])
                        .padding(.trailing, 12)
                        .padding(.top, rowIndex == 0 ? 2 : 10)
                        .padding(.bottom, rowIndex == rows.count - 1 ? 2 : 10)
                    Rectangle().fill(PhoneTheme.line).frame(width: 0.5)
                    if row.count > 1 {
                        LargeGridCell(harness: row[1])
                            .padding(.leading, 12)
                            .padding(.top, rowIndex == 0 ? 2 : 10)
                            .padding(.bottom, rowIndex == rows.count - 1 ? 2 : 10)
                    } else {
                        Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
                            .padding(.leading, 12)
                    }
                }
                .frame(maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct LargeGridCell: View {
    let harness: PhoneQuotaWidgetHarness

    private var statusTag: (text: String, color: Color)? {
        let state = widgetState(harness)
        if state == .limited { return ("已用尽", harness.stale ? PhoneTheme.muted : PhoneTheme.red) }
        if state == .near { return ("将用尽", harness.stale ? PhoneTheme.muted : PhoneTheme.amber) }
        return nil
    }

    var body: some View {
        let shown = PhoneUsage.skylineWindows(harness.windows, leading: harness.leading, limit: 2)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 5) {
                QuotaMark(mark: harness.mark, size: 14)
                Text(harness.name)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(PhoneTheme.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 4)
                if let tag = statusTag {
                    Text(tag.text)
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(tag.color)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            if shown.count >= 2 {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(shown) { window in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(alignment: .firstTextBaseline, spacing: 3) {
                                Text(window.briefReset.map { "\(window.cellTitle) · \($0)" } ?? window.cellTitle)
                                    .font(.system(size: 10))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)
                                Spacer(minLength: 3)
                                Text(window.figure)
                                    .font(.system(size: 12, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(textTone(window.state, stale: harness.stale))
                                    .lineLimit(1)
                            }
                            MinimalWidgetBar(percent: window.percent, state: window.state, stale: harness.stale, height: 4.5, showTick: true)
                        }
                    }
                }
            } else if let only = shown.first {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        if let percent = only.percent {
                            HStack(alignment: .firstTextBaseline, spacing: 1) {
                                Text("\(percent)")
                                    .font(.system(size: 22, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(textTone(only.state, stale: harness.stale))
                                Text("%")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                        } else {
                            Text(only.figure)
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(textTone(only.state, stale: harness.stale))
                        }
                        Spacer(minLength: 4)
                        Text("\(only.cellTitle)已用")
                            .font(.system(size: 9.5))
                            .foregroundStyle(PhoneTheme.faint)
                            .lineLimit(1)
                    }
                    MinimalWidgetBar(percent: only.percent, state: only.state, stale: harness.stale, height: 4.5, showTick: true)
                    if let reset = only.reset {
                        Text(reset)
                            .font(.system(size: 9.5))
                            .monospacedDigit()
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                            .minimumScaleFactor(0.82)
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    Text(harness.accountLimited ? "额度已用尽" : "打开 Latch 更新")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(harness.accountLimited ? PhoneTheme.red : PhoneTheme.muted)
                    MinimalWidgetBar(percent: nil, state: widgetState(harness), stale: harness.stale, height: 4.5)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(harness))
    }
}
