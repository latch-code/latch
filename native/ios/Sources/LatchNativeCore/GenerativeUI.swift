import Foundation

public enum LatchUIStateValue: Equatable, Hashable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)

    public var asDouble: Double? {
        switch self {
        case let .number(n): return n.isFinite ? n : nil
        case let .bool(b): return b ? 1 : 0
        case .string: return nil
        }
    }

    public var asBool: Bool {
        switch self {
        case let .bool(b): return b
        case let .number(n): return n != 0 && !n.isNaN
        case let .string(s): return !s.isEmpty
        }
    }

    public var displayString: String {
        switch self {
        case let .string(s): return s
        case let .bool(b): return b ? "true" : "false"
        case let .number(n): return Self.numberText(n)
        }
    }

    /** Whole numbers without a fraction, others with `decimals` digits. Any `Double` is safe, as formulas reach past `Int`. */
    public static func numberText(_ n: Double, decimals: Int = 2) -> String {
        guard n.isFinite else { return "0" }
        if n.rounded() == n, abs(n) < 1e15 {
            return String(Int64(n))
        }
        return String(format: "%.\(decimals)f", n)
    }
}

/**
 * Bounds and step a SwiftUI `Slider` accepts, or nil when the range has no usable span. Models write any numbers, and a
 * streaming prefix cuts them short (`"min":50,"max":2`), while `Slider` traps on an inverted range or a step past its span.
 */
public struct LatchUISliderDomain: Equatable, Sendable {
    /** Far more positions than a track has pixels; `Slider` hangs or traps when it counts vastly more. */
    static let maxSteps = 1_000_000.0
    public let bounds: ClosedRange<Double>
    public let step: Double

    public init?(min: Double?, max: Double?, step: Double?) {
        let lo = min ?? 0, hi = max ?? 100, span = hi - lo
        guard lo.isFinite, hi.isFinite, span.isFinite, span > 0 else { return nil }
        let wanted = step.flatMap { $0.isFinite && $0 > 0 ? $0 : nil } ?? 1
        bounds = lo...hi
        self.step = Swift.min(span, Swift.max(wanted, span / Self.maxSteps))
    }

    /** The value a slider shows: the lower bound when nothing usable is held yet. */
    public func clamp(_ value: Double?) -> Double {
        guard let value, !value.isNaN else { return bounds.lowerBound }
        return Swift.min(bounds.upperBound, Swift.max(bounds.lowerBound, value))
    }
}

public enum LatchUITone: String, Equatable, Sendable {
    case neutral, ok, warn, error
}

public enum LatchUITrend: String, Equatable, Sendable {
    case up, down, neutral
}

public struct LatchUIMetricItem: Equatable, Sendable {
    public let label: String
    public let value: String
    public let delta: String?
    public let trend: LatchUITrend?
    public let detail: String?
}

public struct LatchUIFactItem: Equatable, Sendable {
    public let label: String
    public let value: String
    public let mono: Bool
    public let tone: LatchUITone?
}

public struct LatchUISelectOption: Equatable, Sendable {
    public let value: String
    public let label: String
}

public enum LatchUIControlItem: Equatable, Sendable {
    case slider(bind: String, label: String, min: Double, max: Double, step: Double, unit: String?)
    case toggle(bind: String, label: String, description: String?)
    case segmented(bind: String, label: String, options: [LatchUISelectOption])
    case select(bind: String, label: String, options: [LatchUISelectOption])
}

public struct LatchUITableColumn: Equatable, Sendable {
    public let key: String
    public let label: String
    public let align: String?
    public let numeric: Bool
}

public enum LatchUITableCell: Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case empty

    public var sortText: String {
        switch self {
        case let .string(s): return s
        case let .number(n): return String(n)
        case let .bool(b): return b ? "true" : "false"
        case .empty: return ""
        }
    }

    public var numericValue: Double? {
        if case let .number(n) = self { return n }
        if case let .string(s) = self { return Double(s) }
        return nil
    }
}

public struct LatchUIBarColumn: Equatable, Sendable {
    public let key: String?
    public let label: String
    public let title: String?
    public let values: [Double]
    public let valuesExpr: [String]?
}

public struct LatchUIBarRow: Equatable, Sendable {
    public let label: String
    public let value: Double
    public let valueExpr: String?
    public let detail: String?
}

public struct LatchUILinePoint: Equatable, Sendable {
    public let label: String
    public let title: String?
    public let values: [Double]
    public let valuesExpr: [String]?
}

public struct LatchUISharePart: Equatable, Sendable {
    public let label: String
    public let value: Double
    public let valueExpr: String?
}

public struct LatchUIHeatRow: Equatable, Sendable {
    public let label: String
    public let cells: [Double]
    public let cellsExpr: [String]?
}

public enum LatchUIChartBlock: Equatable, Sendable {
    case bar(title: String?, unit: String?, series: [String], columns: [LatchUIBarColumn], height: Double?)
    case barRows(title: String?, unit: String?, rows: [LatchUIBarRow])
    case line(title: String?, unit: String?, series: [String], points: [LatchUILinePoint], height: Double?)
    case share(title: String?, unit: String?, parts: [LatchUISharePart])
    case heat(title: String?, unit: String?, columns: [String], rows: [LatchUIHeatRow])
}

public struct LatchUIProgressItem: Equatable, Sendable {
    public let label: String
    public let value: Double
    public let valueExpr: String?
    public let max: Double
    public let detail: String?
    public let tone: LatchUITone?
}

public struct LatchUIListItem: Equatable, Sendable {
    public let title: String
    public let detail: String?
    public let badge: String?
    public let tone: LatchUITone?
}

public struct LatchUITabItem: Equatable, Sendable {
    public let id: String
    public let label: String
    public let blocks: [LatchUIBlock]
}

public enum LatchUIAction: Equatable, Sendable {
    case fillPrompt(String)
    case sendPrompt(String)
    case copy(String)
    case openFile(String)
    case openUrl(String)
}

public struct LatchUIActionItem: Equatable, Sendable {
    public let id: String
    public let label: String
    public let variant: String
    public let action: LatchUIAction
}

public enum LatchUIFormFieldKind: String, Equatable, Sendable {
    case text, textarea, number, range, boolean, select, multiselect
}

public struct LatchUIFormField: Equatable, Sendable {
    public let id: String
    public let label: String
    public let kind: LatchUIFormFieldKind
    public let placeholder: String?
    public let description: String?
    public let required: Bool
    public let defaultString: String?
    public let defaultNumber: Double?
    public let defaultBool: Bool?
    public let defaultList: [String]?
    public let min: Double?
    public let max: Double?
    public let step: Double?
    public let options: [LatchUISelectOption]
}

public struct LatchUIFormBlock: Equatable, Sendable {
    public let title: String?
    public let submitLabel: String?
    public let submitMode: String
    public let promptPrefix: String?
    public let fields: [LatchUIFormField]
}

public indirect enum LatchUIBlock: Equatable, Sendable {
    case text(text: String, when: String?)
    case callout(title: String?, text: String, tone: LatchUITone, when: String?)
    case metrics(items: [LatchUIMetricItem], when: String?)
    case facts(items: [LatchUIFactItem], when: String?)
    case controls(items: [LatchUIControlItem], when: String?)
    case table(
        caption: String?,
        columns: [LatchUITableColumn],
        rows: [[String: LatchUITableCell]],
        sortable: Bool,
        searchable: Bool,
        selectBind: String?,
        selectKey: String?,
        when: String?
    )
    case chart(chart: LatchUIChartBlock, when: String?)
    case progress(items: [LatchUIProgressItem], when: String?)
    case list(items: [LatchUIListItem], when: String?)
    case code(language: String?, text: String, when: String?)
    case diff(path: String?, oldText: String?, newText: String, when: String?)
    case tabs(items: [LatchUITabItem], when: String?)
    case collapse(title: String, defaultOpen: Bool, blocks: [LatchUIBlock], when: String?)
    case actions(items: [LatchUIActionItem], when: String?)
    case form(form: LatchUIFormBlock, when: String?)

    public var when: String? {
        switch self {
        case let .text(_, w): return w
        case let .callout(_, _, _, w): return w
        case let .metrics(_, w): return w
        case let .facts(_, w): return w
        case let .controls(_, w): return w
        case let .table(_, _, _, _, _, _, _, w): return w
        case let .chart(_, w): return w
        case let .progress(_, w): return w
        case let .list(_, w): return w
        case let .code(_, _, w): return w
        case let .diff(_, _, _, w): return w
        case let .tabs(_, w): return w
        case let .collapse(_, _, _, w): return w
        case let .actions(_, w): return w
        case let .form(_, w): return w
        }
    }
}

public struct LatchUIDeclarativeDocument: Equatable, Sendable {
    public let id: String?
    public let title: String?
    public let subtitle: String?
    public let state: [String: LatchUIStateValue]
    public let blocks: [LatchUIBlock]
}

public struct LatchUIWidgetDocument: Equatable, Sendable {
    public let id: String?
    public let title: String
    public let summary: String
    public let html: String
    public let height: Double?
}

public enum LatchUIDocument: Equatable, Sendable {
    case declarative(LatchUIDeclarativeDocument)
    case widget(LatchUIWidgetDocument)

    public var title: String? {
        switch self {
        case let .declarative(doc): return doc.title
        case let .widget(doc): return doc.title
        }
    }
}

public struct LatchUIMcpApp: Equatable, Sendable {
    public let serverId: String
    public let serverName: String
    public let toolName: String
    public let resourceUri: String
    public let title: String?
}

public struct LatchUIStreamResult: Equatable, Sendable {
    public let document: LatchUIDocument?
    public let title: String?
}

/**
 * Pure zero-`eval` parser, validator, streaming partial JSON closer, and reactive expression evaluator matching
 * `packages/protocol/src/generative-ui.ts`.
 */
public enum LatchUIParser {
    public static let maxDeclarativeBytes = 128 * 1024
    public static let maxWidgetBytes = 256 * 1024
    public static let maxBlocks = 48
    public static let maxDepth = 4
    public static let maxStateKeys = 32
    public static let maxTableRows = 200
    public static let maxTableColumns = 16

    private static let forbiddenKeys: Set<String> = ["__proto__", "prototype", "constructor"]

    public static func isFenceLanguage(_ language: String?) -> Bool {
        guard let lowered = language?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else { return false }
        return lowered == "latch-ui" || lowered == "latch-widget"
    }

    public static func containsSecret(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        let patterns = [
            "sk-[A-Za-z0-9_-]{16,}",
            "gh[pousr]_[A-Za-z0-9]{20,}",
            "glpat-[A-Za-z0-9_-]{16,}",
            "xox[baprs]-[A-Za-z0-9-]{16,}",
            "AIza[0-9A-Za-z_-]{20,}",
            "AKIA[0-9A-Z]{16}",
            "lmg1\\.[A-Za-z0-9_-]{12,}",
            "lbt1\\.[A-Za-z0-9_-]{12,}",
            "lst1\\.[A-Za-z0-9_-]{12,}",
            "-----BEGIN [A-Z ]*PRIVATE KEY-----",
        ]
        for pattern in patterns {
            if text.range(of: pattern, options: .regularExpression) != nil {
                return true
            }
        }
        return false
    }

    public static func isSafeExternalURL(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048 else { return false }
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https") else {
            return false
        }
        guard let host = url.host, !host.isEmpty else { return false }
        return url.user == nil && url.password == nil
    }

    public static func isSafeRelativePath(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 512 else { return false }
        if trimmed.hasPrefix("/") || trimmed.hasPrefix("~") || trimmed.contains("\\") || trimmed.contains("\0") {
            return false
        }
        let segments = trimmed.split(separator: "/")
        return !segments.contains("..")
    }

    public static func peekTitle(language: String, source: String) -> String? {
        if let range = source.range(of: "\"title\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"", options: .regularExpression) {
            let match = String(source[range])
            if let colon = match.firstIndex(of: ":") {
                let tail = match[match.index(after: colon)...].trimmingCharacters(in: .whitespacesAndNewlines)
                if let data = tail.data(using: .utf8),
                   let decoded = try? JSONDecoder().decode(String.self, from: data),
                   !decoded.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return decoded
                }
            }
        }
        if language.lowercased() == "latch-widget",
           let range = source.range(of: "<title[^>]*>([^<]{1,120})</title>", options: [.regularExpression, .caseInsensitive]) {
            let inner = String(source[range])
            if let gt = inner.firstIndex(of: ">"), let lt = inner.lastIndex(of: "<"), gt < lt {
                let title = String(inner[inner.index(after: gt)..<lt]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !title.isEmpty { return title }
            }
        }
        return nil
    }

    /** O(n) partial JSON closer matching `autoClosePartialJson` in `@latch-code/protocol`. */
    public static func autoClosePartialJSON(_ input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.first == "{" else { return nil }
        var stack: [Character] = []
        var inString = false
        var escaped = false
        for ch in trimmed {
            if inString {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inString = false
                }
                continue
            }
            if ch == "\"" {
                inString = true
            } else if ch == "{" {
                stack.append("}")
            } else if ch == "[" {
                stack.append("]")
            } else if ch == "}" || ch == "]" {
                guard stack.last == ch else { return nil }
                stack.removeLast()
            }
        }
        var out = trimmed
        if inString {
            if escaped { out.removeLast() }
            out.append("\"")
        }
        while let last = out.last, last == "," || last == ":" || last.isWhitespace {
            out.removeLast()
        }
        if out.hasSuffix("\"") && stack.last == "}" {
            // Strip a dangling object key with no colon/value (e.g. `{"title":"x","blocks"`).
            var idx = out.index(before: out.endIndex)
            var prev = idx
            var inKey = true
            while idx > out.startIndex {
                idx = out.index(before: idx)
                if out[idx] == "\"" {
                    var slashes = 0
                    var s = idx
                    while s > out.startIndex {
                        s = out.index(before: s)
                        if out[s] == "\\" { slashes += 1 } else { break }
                    }
                    if slashes % 2 == 0 {
                        prev = idx
                        inKey = false
                        break
                    }
                }
            }
            if !inKey {
                var beforeKey = prev
                while beforeKey > out.startIndex {
                    let b = out.index(before: beforeKey)
                    if out[b].isWhitespace { beforeKey = b } else { break }
                }
                if beforeKey > out.startIndex {
                    let sep = out[out.index(before: beforeKey)]
                    if sep == "," || sep == "{" {
                        out = String(out[..<beforeKey])
                        while let last = out.last, last == "," || last.isWhitespace { out.removeLast() }
                    }
                }
            }
        }
        for closer in stack.reversed() {
            out.append(closer)
        }
        return out
    }

    public static func parseFence(language: String, source: String) -> LatchUIDocument? {
        let lower = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if lower == "latch-widget" {
            guard source.utf8.count <= maxWidgetBytes else { return nil }
            if trimmed.first == "{", let data = trimmed.data(using: .utf8), let json = try? NativeJSON.decode(data) {
                return decodeDocument(from: json, defaultKind: "widget")
            }
            let title = peekTitle(language: lower, source: trimmed) ?? "交互画布"
            return .widget(LatchUIWidgetDocument(id: nil, title: title, summary: title, html: trimmed, height: nil))
        }
        guard lower == "latch-ui", source.utf8.count <= maxDeclarativeBytes else { return nil }
        guard let data = trimmed.data(using: .utf8), let json = try? NativeJSON.decode(data) else { return nil }
        return decodeDocument(from: json, defaultKind: "declarative")
    }

    public static func parseStreaming(language: String, partialSource: String) -> LatchUIStreamResult {
        let lower = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let title = peekTitle(language: lower, source: partialSource)
        if lower == "latch-widget" {
            return LatchUIStreamResult(document: nil, title: title)
        }
        guard lower == "latch-ui", partialSource.utf8.count <= maxDeclarativeBytes else {
            return LatchUIStreamResult(document: nil, title: title)
        }
        guard let closed = autoClosePartialJSON(partialSource),
              let data = closed.data(using: .utf8),
              let json = try? NativeJSON.decode(data) else {
            return LatchUIStreamResult(document: nil, title: title)
        }
        if let doc = decodeDocument(from: json, defaultKind: "declarative", tolerateInvalidTailBlocks: true) {
            return LatchUIStreamResult(document: doc, title: doc.title)
        }
        return LatchUIStreamResult(document: nil, title: title)
    }

    public static func decodeMcpApp(from json: NativeJSON) -> LatchUIMcpApp? {
        guard case let .object(obj) = json,
              let serverId = obj["serverId"]?.string, !serverId.isEmpty,
              let serverName = obj["serverName"]?.string, !serverName.isEmpty,
              let toolName = obj["toolName"]?.string, !toolName.isEmpty,
              let resourceUri = obj["resourceUri"]?.string, resourceUri.hasPrefix("ui://") else {
            return nil
        }
        return LatchUIMcpApp(
            serverId: serverId,
            serverName: serverName,
            toolName: toolName,
            resourceUri: resourceUri,
            title: obj["title"]?.string
        )
    }

    public static func decodeDocument(
        from json: NativeJSON,
        defaultKind: String = "declarative",
        tolerateInvalidTailBlocks: Bool = false
    ) -> LatchUIDocument? {
        guard case let .object(obj) = json else { return nil }
        let kind = obj["kind"]?.string ?? defaultKind
        if let version = obj["version"], version != .null {
            if case let .number(n) = version, n != 1 { return nil }
        }
        let id = obj["id"]?.string
        if kind == "widget" {
            guard let title = nonEmpty(obj["title"]?.string),
                  let html = nonEmpty(obj["html"]?.string),
                  html.utf8.count <= maxWidgetBytes else { return nil }
            let summary = nonEmpty(obj["summary"]?.string) ?? title
            let height = numberOf(obj["height"]).map { min(720, max(120, $0)) }
            return .widget(LatchUIWidgetDocument(id: id, title: title, summary: summary, html: html, height: height))
        }
        guard kind == "declarative",
              case let .array(rawBlocks) = obj["blocks"] ?? .null else { return nil }
        let title = nonEmpty(obj["title"]?.string)
        let subtitle = nonEmpty(obj["subtitle"]?.string)
        var state: [String: LatchUIStateValue] = [:]
        if case let .object(rawState) = obj["state"] ?? .null {
            guard rawState.count <= maxStateKeys else { return nil }
            for (k, v) in rawState {
                guard !forbiddenKeys.contains(k), k.count <= 64 else { return nil }
                switch v {
                case let .string(s): state[k] = .string(s)
                case let .number(n) where n.isFinite: state[k] = .number(n)
                case let .bool(b): state[k] = .bool(b)
                default:
                    if !tolerateInvalidTailBlocks { return nil }
                }
            }
        }
        var totalBlocks = 0
        guard let blocks = decodeBlocks(rawBlocks, depth: 0, total: &totalBlocks, tolerateInvalidTail: tolerateInvalidTailBlocks),
              !blocks.isEmpty else { return nil }
        return .declarative(LatchUIDeclarativeDocument(id: id, title: title, subtitle: subtitle, state: state, blocks: blocks))
    }

    private static func decodeBlocks(
        _ raw: [NativeJSON],
        depth: Int,
        total: inout Int,
        tolerateInvalidTail: Bool
    ) -> [LatchUIBlock]? {
        guard depth <= maxDepth else { return nil }
        var out: [LatchUIBlock] = []
        for (idx, item) in raw.enumerated() {
            total += 1
            guard total <= maxBlocks else { return nil }
            if let decoded = decodeBlock(item, depth: depth, total: &total) {
                if tolerateInvalidTail && idx == raw.count - 1,
                   case let .table(caption, cols, rows, sortable, searchable, selectBind, selectKey, when) = decoded,
                   rows.count >= 2,
                   rows.last?.values.allSatisfy({ $0 == .empty }) == true {
                    out.append(.table(
                        caption: caption,
                        columns: cols,
                        rows: Array(rows.dropLast()),
                        sortable: sortable,
                        searchable: searchable,
                        selectBind: selectBind,
                        selectKey: selectKey,
                        when: when
                    ))
                } else {
                    out.append(decoded)
                }
            } else if tolerateInvalidTail && idx == raw.count - 1 {
                if let salvaged = salvageTailBlock(item, depth: depth, total: &total) {
                    out.append(salvaged)
                }
                break
            } else {
                return nil
            }
        }
        return out
    }

    /** Salvages completed leading rows/items/points inside a still-streaming tail block. */
    private static func salvageTailBlock(_ json: NativeJSON, depth: Int, total: inout Int) -> LatchUIBlock? {
        guard case let .object(obj) = json, let type = obj["type"]?.string else { return nil }
        let listKeys: [String]
        switch type {
        case "table": listKeys = ["rows"]
        case "metrics", "facts", "list", "progress", "controls", "actions": listKeys = ["items"]
        case "chart": listKeys = ["columns", "rows", "points", "parts"]
        default: return nil
        }
        for key in listKeys {
            guard case let .array(arr) = obj[key] ?? .null, arr.count >= 2 else { continue }
            var copy = obj
            copy[key] = .array(Array(arr.dropLast()))
            var probeTotal = total
            if let decoded = decodeBlock(.object(copy), depth: depth, total: &probeTotal) {
                total = probeTotal
                return decoded
            }
        }
        return nil
    }

    private static func decodeBlock(_ json: NativeJSON, depth: Int, total: inout Int) -> LatchUIBlock? {
        guard case let .object(obj) = json, let type = obj["type"]?.string else { return nil }
        let when = nonEmpty(obj["when"]?.string)
        switch type {
        case "text":
            guard let text = obj["text"]?.string else { return nil }
            return .text(text: text, when: when)
        case "callout":
            guard let text = obj["text"]?.string else { return nil }
            let tone = obj["tone"]?.string.flatMap(LatchUITone.init(rawValue:)) ?? .neutral
            return .callout(title: nonEmpty(obj["title"]?.string), text: text, tone: tone, when: when)
        case "metrics":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 12 else { return nil }
            var items: [LatchUIMetricItem] = []
            for el in rawItems {
                guard let label = nonEmpty(el["label"].string), let value = nonEmpty(el["value"].string) else { return nil }
                items.append(LatchUIMetricItem(
                    label: label,
                    value: value,
                    delta: nonEmpty(el["delta"].string),
                    trend: el["trend"].string.flatMap(LatchUITrend.init(rawValue:)),
                    detail: nonEmpty(el["detail"].string)
                ))
            }
            return .metrics(items: items, when: when)
        case "facts":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 32 else { return nil }
            var items: [LatchUIFactItem] = []
            for el in rawItems {
                guard let label = nonEmpty(el["label"].string), let value = el["value"].string else { return nil }
                items.append(LatchUIFactItem(
                    label: label,
                    value: value,
                    mono: el["mono"].bool,
                    tone: el["tone"].string.flatMap(LatchUITone.init(rawValue:))
                ))
            }
            return .facts(items: items, when: when)
        case "controls":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 12 else { return nil }
            var items: [LatchUIControlItem] = []
            for el in rawItems {
                guard let ctype = el["type"].string,
                      let bind = nonEmpty(el["bind"].string), !forbiddenKeys.contains(bind),
                      let label = nonEmpty(el["label"].string) else { return nil }
                switch ctype {
                case "slider":
                    guard let minV = numberOf(el["min"]), let maxV = numberOf(el["max"]), maxV > minV else { return nil }
                    let step = max(0.0001, numberOf(el["step"]) ?? 1)
                    items.append(.slider(bind: bind, label: label, min: minV, max: maxV, step: step, unit: nonEmpty(el["unit"].string)))
                case "switch":
                    items.append(.toggle(bind: bind, label: label, description: nonEmpty(el["description"].string)))
                case "segmented":
                    guard let opts = decodeOptions(el["options"].array), opts.count >= 2 else { return nil }
                    items.append(.segmented(bind: bind, label: label, options: opts))
                case "select":
                    guard let opts = decodeOptions(el["options"].array), !opts.isEmpty else { return nil }
                    items.append(.select(bind: bind, label: label, options: opts))
                default:
                    return nil
                }
            }
            return .controls(items: items, when: when)
        case "table":
            let rawCols = obj["columns"]?.array ?? []
            let rawRows = obj["rows"]?.array ?? []
            guard !rawCols.isEmpty, rawCols.count <= maxTableColumns, rawRows.count <= maxTableRows else { return nil }
            var cols: [LatchUITableColumn] = []
            for el in rawCols {
                guard let key = nonEmpty(el["key"].string), let label = nonEmpty(el["label"].string) else { return nil }
                cols.append(LatchUITableColumn(key: key, label: label, align: el["align"].string, numeric: el["numeric"].bool))
            }
            var rows: [[String: LatchUITableCell]] = []
            for rowEl in rawRows {
                guard case let .object(rowObj) = rowEl else { return nil }
                var dict: [String: LatchUITableCell] = [:]
                for col in cols {
                    let v = rowObj[col.key] ?? .null
                    switch v {
                    case let .string(s): dict[col.key] = .string(s)
                    case let .number(n): dict[col.key] = .number(n)
                    case let .bool(b): dict[col.key] = .bool(b)
                    default: dict[col.key] = .empty
                    }
                }
                rows.append(dict)
            }
            let sortable = obj["sortable"] == nil ? true : obj["sortable"]!.bool
            let searchable = obj["searchable"]?.bool ?? false
            let selectBind = nonEmpty(obj["selectBind"]?.string).flatMap { forbiddenKeys.contains($0) ? nil : $0 }
            let selectKey = nonEmpty(obj["selectKey"]?.string)
            return .table(
                caption: nonEmpty(obj["caption"]?.string),
                columns: cols,
                rows: rows,
                sortable: sortable,
                searchable: searchable,
                selectBind: selectBind,
                selectKey: selectKey,
                when: when
            )
        case "chart":
            guard let chart = decodeChart(obj) else { return nil }
            return .chart(chart: chart, when: when)
        case "progress":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 16 else { return nil }
            var items: [LatchUIProgressItem] = []
            for el in rawItems {
                guard let label = nonEmpty(el["label"].string), let val = numberOf(el["value"]) else { return nil }
                let maxV = max(0.0001, numberOf(el["max"]) ?? 100)
                items.append(LatchUIProgressItem(
                    label: label,
                    value: val,
                    valueExpr: nonEmpty(el["valueExpr"].string),
                    max: maxV,
                    detail: nonEmpty(el["detail"].string),
                    tone: el["tone"].string.flatMap(LatchUITone.init(rawValue:))
                ))
            }
            return .progress(items: items, when: when)
        case "list":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 64 else { return nil }
            var items: [LatchUIListItem] = []
            for el in rawItems {
                guard let title = nonEmpty(el["title"].string) else { return nil }
                items.append(LatchUIListItem(
                    title: title,
                    detail: nonEmpty(el["detail"].string),
                    badge: nonEmpty(el["badge"].string),
                    tone: el["tone"].string.flatMap(LatchUITone.init(rawValue:))
                ))
            }
            return .list(items: items, when: when)
        case "code":
            guard let text = obj["text"]?.string else { return nil }
            return .code(language: nonEmpty(obj["language"]?.string), text: text, when: when)
        case "diff":
            guard let newText = obj["newText"]?.string else { return nil }
            let path = nonEmpty(obj["path"]?.string)
            if let path, !isSafeRelativePath(path) { return nil }
            return .diff(path: path, oldText: obj["oldText"]?.string, newText: newText, when: when)
        case "tabs":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 8 else { return nil }
            var items: [LatchUITabItem] = []
            for (idx, el) in rawItems.enumerated() {
                guard let label = nonEmpty(el["label"].string),
                      let sub = decodeBlocks(el["blocks"].array, depth: depth + 1, total: &total, tolerateInvalidTail: false) else {
                    return nil
                }
                let id = nonEmpty(el["id"].string) ?? "tab-\(idx)"
                items.append(LatchUITabItem(id: id, label: label, blocks: sub))
            }
            return .tabs(items: items, when: when)
        case "collapse":
            guard let title = nonEmpty(obj["title"]?.string),
                  let sub = decodeBlocks(obj["blocks"]?.array ?? [], depth: depth + 1, total: &total, tolerateInvalidTail: false) else {
                return nil
            }
            return .collapse(title: title, defaultOpen: obj["defaultOpen"]?.bool ?? false, blocks: sub, when: when)
        case "actions":
            let rawItems = obj["items"]?.array ?? []
            guard !rawItems.isEmpty, rawItems.count <= 8 else { return nil }
            var items: [LatchUIActionItem] = []
            var primaries = 0
            for (idx, el) in rawItems.enumerated() {
                guard let label = nonEmpty(el["label"].string),
                      let action = decodeAction(el["action"]) else { return nil }
                let variant = el["variant"].string ?? "secondary"
                if variant == "primary" { primaries += 1 }
                guard primaries <= 1 else { return nil }
                items.append(LatchUIActionItem(id: nonEmpty(el["id"].string) ?? "act-\(idx)", label: label, variant: variant, action: action))
            }
            return .actions(items: items, when: when)
        case "form":
            let rawFields = obj["fields"]?.array ?? []
            guard !rawFields.isEmpty, rawFields.count <= 16 else { return nil }
            var fields: [LatchUIFormField] = []
            for (idx, el) in rawFields.enumerated() {
                guard let label = nonEmpty(el["label"].string),
                      let kind = el["type"].string.flatMap(LatchUIFormFieldKind.init(rawValue:)) else { return nil }
                let opts = decodeOptions(el["options"].array) ?? []
                if (kind == .select || kind == .multiselect) && opts.isEmpty { return nil }
                let def = el["defaultValue"]
                let defList: [String]? = {
                    if case let .array(arr) = def { return arr.compactMap(\.string) }
                    return nil
                }()
                fields.append(LatchUIFormField(
                    id: nonEmpty(el["id"].string) ?? "field-\(idx)",
                    label: label,
                    kind: kind,
                    placeholder: nonEmpty(el["placeholder"].string),
                    description: nonEmpty(el["description"].string),
                    required: el["required"].bool,
                    defaultString: def.string,
                    defaultNumber: numberOf(def),
                    defaultBool: { if case let .bool(b) = def { return b }; return nil }(),
                    defaultList: defList,
                    min: numberOf(el["min"]),
                    max: numberOf(el["max"]),
                    step: numberOf(el["step"]),
                    options: opts
                ))
            }
            let submitMode = obj["submitMode"]?.string ?? "fill-prompt"
            return .form(form: LatchUIFormBlock(
                title: nonEmpty(obj["title"]?.string),
                submitLabel: nonEmpty(obj["submitLabel"]?.string),
                submitMode: submitMode,
                promptPrefix: nonEmpty(obj["promptPrefix"]?.string),
                fields: fields
            ), when: when)
        default:
            return nil
        }
    }

    private static func decodeAction(_ json: NativeJSON) -> LatchUIAction? {
        guard let type = json["type"].string else { return nil }
        switch type {
        case "fill-prompt":
            guard let prompt = nonEmpty(json["prompt"].string) else { return nil }
            return .fillPrompt(prompt)
        case "send-prompt":
            guard let prompt = nonEmpty(json["prompt"].string) else { return nil }
            return .sendPrompt(prompt)
        case "copy":
            guard let text = json["text"].string else { return nil }
            return .copy(text)
        case "open-file":
            guard let path = json["path"].string, isSafeRelativePath(path) else { return nil }
            return .openFile(path)
        case "open-url":
            guard let url = json["url"].string, isSafeExternalURL(url) else { return nil }
            return .openUrl(url)
        default:
            return nil
        }
    }

    private static func decodeOptions(_ raw: [NativeJSON]) -> [LatchUISelectOption]? {
        var opts: [LatchUISelectOption] = []
        for el in raw {
            if let s = el.string, !s.isEmpty {
                opts.append(LatchUISelectOption(value: s, label: s))
            } else if let v = nonEmpty(el["value"].string), let l = nonEmpty(el["label"].string) {
                opts.append(LatchUISelectOption(value: v, label: l))
            } else {
                return nil
            }
        }
        return opts
    }

    private static func decodeChart(_ obj: [String: NativeJSON]) -> LatchUIChartBlock? {
        guard let variant = obj["variant"]?.string else { return nil }
        let title = nonEmpty(obj["title"]?.string)
        let unit = nonEmpty(obj["unit"]?.string)
        let height = numberOf(obj["height"])
        switch variant {
        case "bar":
            let series = (obj["series"]?.array ?? []).compactMap(\.string)
            let rawCols = obj["columns"]?.array ?? []
            guard !series.isEmpty, !rawCols.isEmpty, rawCols.count <= 60 else { return nil }
            var cols: [LatchUIBarColumn] = []
            for el in rawCols {
                guard let label = nonEmpty(el["label"].string) else { return nil }
                let exprs = decodeExprArray(el["valuesExpr"], expectedCount: series.count)
                let rawVals = el["values"].array.compactMap(numberOf)
                let vals: [Double]
                if rawVals.count == series.count {
                    vals = rawVals
                } else if exprs != nil {
                    vals = Array(repeating: 0, count: series.count)
                } else {
                    return nil
                }
                cols.append(LatchUIBarColumn(key: el["key"].string, label: label, title: el["title"].string, values: vals, valuesExpr: exprs))
            }
            return .bar(title: title, unit: unit, series: series, columns: cols, height: height)
        case "bar-rows":
            let rawRows = obj["rows"]?.array ?? []
            guard !rawRows.isEmpty, rawRows.count <= 40 else { return nil }
            var rows: [LatchUIBarRow] = []
            for el in rawRows {
                guard let label = nonEmpty(el["label"].string) else { return nil }
                let expr = nonEmpty(el["valueExpr"].string)
                let val = numberOf(el["value"]) ?? (expr != nil ? 0 : nil)
                guard let resolved = val else { return nil }
                rows.append(LatchUIBarRow(label: label, value: resolved, valueExpr: expr, detail: nonEmpty(el["detail"].string)))
            }
            return .barRows(title: title, unit: unit, rows: rows)
        case "line":
            let series = (obj["series"]?.array ?? []).compactMap(\.string)
            let rawPts = obj["points"]?.array ?? []
            guard !series.isEmpty, !rawPts.isEmpty, rawPts.count <= 120 else { return nil }
            var pts: [LatchUILinePoint] = []
            for el in rawPts {
                guard let label = nonEmpty(el["label"].string) else { return nil }
                let exprs = decodeExprArray(el["valuesExpr"], expectedCount: series.count)
                let rawVals = el["values"].array.compactMap(numberOf)
                let vals: [Double]
                if rawVals.count == series.count {
                    vals = rawVals
                } else if exprs != nil {
                    vals = Array(repeating: 0, count: series.count)
                } else {
                    return nil
                }
                pts.append(LatchUILinePoint(label: label, title: el["title"].string, values: vals, valuesExpr: exprs))
            }
            return .line(title: title, unit: unit, series: series, points: pts, height: height)
        case "share":
            let rawParts = obj["parts"]?.array ?? []
            guard !rawParts.isEmpty, rawParts.count <= 24 else { return nil }
            var parts: [LatchUISharePart] = []
            for el in rawParts {
                guard let label = nonEmpty(el["label"].string) else { return nil }
                let expr = nonEmpty(el["valueExpr"].string)
                let val = numberOf(el["value"]) ?? (expr != nil ? 0 : nil)
                guard let resolved = val, resolved >= 0 else { return nil }
                parts.append(LatchUISharePart(label: label, value: resolved, valueExpr: expr))
            }
            return .share(title: title, unit: unit, parts: parts)
        case "heat":
            let cols = (obj["columns"]?.array ?? []).compactMap(\.string)
            let rawRows = obj["rows"]?.array ?? []
            guard !cols.isEmpty, cols.count <= 24, !rawRows.isEmpty, rawRows.count <= 24 else { return nil }
            var rows: [LatchUIHeatRow] = []
            for el in rawRows {
                guard let label = nonEmpty(el["label"].string) else { return nil }
                let exprs = decodeExprArray(el["cellsExpr"], expectedCount: cols.count)
                let rawCells = el["cells"].array.compactMap(numberOf)
                let cells: [Double]
                if rawCells.count == cols.count {
                    cells = rawCells
                } else if exprs != nil {
                    cells = Array(repeating: 0, count: cols.count)
                } else {
                    return nil
                }
                rows.append(LatchUIHeatRow(label: label, cells: cells, cellsExpr: exprs))
            }
            return .heat(title: title, unit: unit, columns: cols, rows: rows)
        default:
            return nil
        }
    }

    private static func decodeExprArray(_ json: NativeJSON, expectedCount: Int) -> [String]? {
        guard case let .array(arr) = json, arr.count == expectedCount else { return nil }
        var out: [String] = []
        for item in arr {
            guard let s = nonEmpty(item.string) else { return nil }
            out.append(s)
        }
        return out
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let v = value?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty else { return nil }
        return v
    }

    private static func numberOf(_ json: NativeJSON?) -> Double? {
        guard case let .number(n) = json ?? .null, n.isFinite else { return nil }
        return n
    }
}

/**
 * Pure zero-`eval` recursive-descent expression engine matching `evaluateUiExpression` in `@latch-code/protocol`.
 * Bounded in input length and step count so adversarial templates cannot DoS the UI thread.
 */
public enum LatchUIExpression {
    private static let maxLength = 256
    private static let maxSteps = 256
    private static let forbiddenIdents: Set<String> = ["__proto__", "prototype", "constructor"]

    public static func evaluate(_ expression: String, state: [String: LatchUIStateValue]) -> LatchUIStateValue? {
        guard expression.utf16.count <= maxLength else { return nil }
        let trimmed = expression.trimmingCharacters(in: .whitespacesAndNewlines)
        let source = trimmed.hasPrefix("{{") && trimmed.hasSuffix("}}")
            ? String(trimmed.dropFirst(2).dropLast(2)) : trimmed
        guard let tokens = tokenize(source), !tokens.isEmpty else { return nil }
        var parser = ExprParser(tokens: tokens, state: state)
        guard let value = parser.parseTernary(), parser.isAtEnd else { return nil }
        return value
    }

    public static func evaluateCondition(_ condition: String?, state: [String: LatchUIStateValue]) -> Bool {
        guard let condition, !condition.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return true }
        return evaluate(condition, state: state)?.asBool ?? false
    }

    public static func resolveChartNumber(
        fallback: Double,
        expr: String?,
        state: [String: LatchUIStateValue],
        allowNegative: Bool = false
    ) -> Double {
        if let expr, let n = evaluate(expr, state: state)?.asDouble, n.isFinite {
            return allowNegative ? n : max(0, n)
        }
        return allowNegative ? fallback : max(0, fallback)
    }

    public static func resolveChartNumbers(
        fallback: [Double],
        exprs: [String]?,
        state: [String: LatchUIStateValue],
        allowNegative: Bool = false
    ) -> [Double] {
        guard let exprs, !exprs.isEmpty else { return fallback }
        return exprs.enumerated().map { idx, expr in
            let fb = idx < fallback.count ? fallback[idx] : 0
            return resolveChartNumber(fallback: fb, expr: expr, state: state, allowNegative: allowNegative)
        }
    }

    public static func resolveTemplate(_ template: String, state: [String: LatchUIStateValue]) -> String {
        guard template.contains("{{") else { return template }
        var out = ""
        var cursor = template.startIndex
        var count = 0
        while cursor < template.endIndex, count < 32 {
            guard let open = template[cursor...].range(of: "{{") else {
                out.append(contentsOf: template[cursor...])
                return out
            }
            out.append(contentsOf: template[cursor..<open.lowerBound])
            guard let close = template[open.upperBound...].range(of: "}}") else {
                out.append(contentsOf: template[open.lowerBound...])
                return out
            }
            let expr = String(template[open.upperBound..<close.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            if let evaluated = evaluate(expr, state: state) {
                out.append(evaluated.displayString)
            }
            cursor = close.upperBound
            count += 1
        }
        if cursor < template.endIndex {
            out.append(contentsOf: template[cursor...])
        }
        return out
    }

    private enum Token: Equatable {
        case number(Double)
        case string(String)
        case ident(String)
        case op(String)
        case lparen, rparen, comma, question, colon
    }

    private static func tokenize(_ source: String) -> [Token]? {
        var tokens: [Token] = []
        let chars = Array(source)
        var i = 0
        while i < chars.count {
            let c = chars[i]
            if c.isWhitespace { i += 1; continue }
            if c == "(" { tokens.append(.lparen); i += 1; continue }
            if c == ")" { tokens.append(.rparen); i += 1; continue }
            if c == "," { tokens.append(.comma); i += 1; continue }
            if c == "?" { tokens.append(.question); i += 1; continue }
            if c == ":" { tokens.append(.colon); i += 1; continue }
            if c == "\"" || c == "'" {
                let quote = c
                i += 1
                var buf = ""
                var closed = false
                while i < chars.count {
                    if chars[i] == "\\", i + 1 < chars.count {
                        buf.append(chars[i + 1]); i += 2
                    } else if chars[i] == quote {
                        closed = true; i += 1; break
                    } else {
                        buf.append(chars[i]); i += 1
                    }
                }
                guard closed else { return nil }
                tokens.append(.string(buf))
                continue
            }
            if c.isNumber || (c == "." && i + 1 < chars.count && chars[i + 1].isNumber) {
                let start = i
                var hasDot = false
                while i < chars.count && (chars[i].isNumber || (!hasDot && chars[i] == ".")) {
                    if chars[i] == "." { hasDot = true }
                    i += 1
                }
                guard let num = Double(String(chars[start..<i])), num.isFinite else { return nil }
                tokens.append(.number(num))
                continue
            }
            if c.isLetter || c == "_" {
                let start = i
                while i < chars.count && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_") { i += 1 }
                tokens.append(.ident(String(chars[start..<i])))
                continue
            }
            if i + 1 < chars.count {
                let two = String([c, chars[i + 1]])
                if ["==", "!=", "<=", ">=", "&&", "||"].contains(two) {
                    tokens.append(.op(two)); i += 2; continue
                }
            }
            if "+-*/%<>!".contains(c) {
                tokens.append(.op(String(c))); i += 1; continue
            }
            return nil
        }
        return tokens
    }

    private struct ExprParser {
        let tokens: [Token]
        let state: [String: LatchUIStateValue]
        var index = 0
        var steps = 0

        var isAtEnd: Bool { index >= tokens.count }
        private var current: Token? { index < tokens.count ? tokens[index] : nil }

        private mutating func tick() -> Bool {
            steps += 1
            return steps <= maxSteps
        }

        mutating func parseTernary() -> LatchUIStateValue? {
            guard tick(), let cond = parseOr() else { return nil }
            if current == .question {
                index += 1
                guard let whenTrue = parseTernary(), current == .colon else { return nil }
                index += 1
                guard let whenFalse = parseTernary() else { return nil }
                return cond.asBool ? whenTrue : whenFalse
            }
            return cond
        }

        private mutating func parseOr() -> LatchUIStateValue? {
            guard var left = parseAnd() else { return nil }
            while current == .op("||") {
                guard tick() else { return nil }
                index += 1
                guard let right = parseAnd() else { return nil }
                left = .bool(left.asBool || right.asBool)
            }
            return left
        }

        private mutating func parseAnd() -> LatchUIStateValue? {
            guard var left = parseEquality() else { return nil }
            while current == .op("&&") {
                guard tick() else { return nil }
                index += 1
                guard let right = parseEquality() else { return nil }
                left = .bool(left.asBool && right.asBool)
            }
            return left
        }

        private mutating func parseEquality() -> LatchUIStateValue? {
            guard var left = parseCompare() else { return nil }
            while current == .op("==") || current == .op("!=") {
                guard tick() else { return nil }
                let isEq = current == .op("==")
                index += 1
                guard let right = parseCompare() else { return nil }
                let eq = left == right
                left = .bool(isEq ? eq : !eq)
            }
            return left
        }

        private mutating func parseCompare() -> LatchUIStateValue? {
            guard var left = parseAdd() else { return nil }
            while let tok = current, case let .op(op) = tok, ["<", "<=", ">", ">="].contains(op) {
                guard tick() else { return nil }
                index += 1
                guard let right = parseAdd(), let a = left.asDouble, let b = right.asDouble else { return nil }
                switch op {
                case "<": left = .bool(a < b)
                case "<=": left = .bool(a <= b)
                case ">": left = .bool(a > b)
                default: left = .bool(a >= b)
                }
            }
            return left
        }

        private mutating func parseAdd() -> LatchUIStateValue? {
            guard var left = parseMul() else { return nil }
            while current == .op("+") || current == .op("-") {
                guard tick() else { return nil }
                let isAdd = current == .op("+")
                index += 1
                guard let right = parseMul() else { return nil }
                if isAdd, case .string = left {
                    left = .string(left.displayString + right.displayString)
                } else if isAdd, case .string = right {
                    left = .string(left.displayString + right.displayString)
                } else if let a = left.asDouble, let b = right.asDouble {
                    let res = isAdd ? a + b : a - b
                    guard res.isFinite else { return nil }
                    left = .number(res)
                } else {
                    return nil
                }
            }
            return left
        }

        private mutating func parseMul() -> LatchUIStateValue? {
            guard var left = parseUnary() else { return nil }
            while let tok = current, case let .op(op) = tok, ["*", "/", "%"].contains(op) {
                guard tick() else { return nil }
                index += 1
                guard let right = parseUnary(), let a = left.asDouble, let b = right.asDouble else { return nil }
                let res: Double
                switch op {
                case "*": res = a * b
                case "/":
                    guard b != 0 else { return .number(0) }
                    res = a / b
                default:
                    guard b != 0 else { return .number(0) }
                    res = a.truncatingRemainder(dividingBy: b)
                }
                guard res.isFinite else { return nil }
                left = .number(res)
            }
            return left
        }

        private mutating func parseUnary() -> LatchUIStateValue? {
            guard tick() else { return nil }
            if current == .op("!") {
                index += 1
                guard let val = parseUnary() else { return nil }
                return .bool(!val.asBool)
            }
            if current == .op("-") {
                index += 1
                guard let val = parseUnary(), let n = val.asDouble else { return nil }
                return .number(-n)
            }
            if current == .op("+") {
                index += 1
                guard let val = parseUnary(), let n = val.asDouble else { return nil }
                return .number(n)
            }
            return parsePrimary()
        }

        private mutating func parsePrimary() -> LatchUIStateValue? {
            guard tick(), let tok = current else { return nil }
            switch tok {
            case let .number(n):
                index += 1
                return .number(n)
            case let .string(s):
                index += 1
                return .string(s)
            case .lparen:
                index += 1
                guard let inner = parseTernary(), current == .rparen else { return nil }
                index += 1
                return inner
            case let .ident(name):
                index += 1
                if name == "true" { return .bool(true) }
                if name == "false" { return .bool(false) }
                if forbiddenIdents.contains(name) { return nil }
                if current == .lparen {
                    index += 1
                    var args: [LatchUIStateValue] = []
                    if current != .rparen {
                        while true {
                            guard let arg = parseTernary() else { return nil }
                            args.append(arg)
                            if current == .comma { index += 1 } else { break }
                            guard args.count <= 8 else { return nil }
                        }
                    }
                    guard current == .rparen else { return nil }
                    index += 1
                    return callBuiltin(name, args: args)
                }
                return state[name]
            default:
                return nil
            }
        }

        private func callBuiltin(_ name: String, args: [LatchUIStateValue]) -> LatchUIStateValue? {
            let nums = args.compactMap(\.asDouble)
            switch name {
            case "min":
                guard nums.count == args.count, let v = nums.min() else { return nil }
                return .number(v)
            case "max":
                guard nums.count == args.count, let v = nums.max() else { return nil }
                return .number(v)
            case "round":
                guard let v = nums.first else { return nil }
                let digits = nums.count >= 2 ? Int(Swift.max(0, Swift.min(6, nums[1]))) : 0
                let factor = pow(10.0, Double(digits))
                return .number((v * factor).rounded() / factor)
            case "floor":
                guard let v = nums.first else { return nil }
                return .number(floor(v))
            case "ceil":
                guard let v = nums.first else { return nil }
                return .number(ceil(v))
            case "abs":
                guard let v = nums.first else { return nil }
                return .number(abs(v))
            case "clamp":
                guard nums.count == 3 else { return nil }
                return .number(Swift.min(nums[2], Swift.max(nums[1], nums[0])))
            case "pow":
                guard nums.count == 2 else { return nil }
                let res = pow(nums[0], Swift.min(100, Swift.max(-100, nums[1])))
                return res.isFinite ? .number(res) : nil
            case "fmt":
                guard let v = nums.first else { return nil }
                let digits = nums.count >= 2 ? Int(Swift.max(0, Swift.min(4, nums[1]))) : (v.rounded() == v ? 0 : 2)
                let formatter = NumberFormatter()
                formatter.numberStyle = .decimal
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.minimumFractionDigits = digits
                formatter.maximumFractionDigits = digits
                return .string(formatter.string(from: NSNumber(value: v)) ?? String(v))
            default:
                return nil
            }
        }
    }
}
