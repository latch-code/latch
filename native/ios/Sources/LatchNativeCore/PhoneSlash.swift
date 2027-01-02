import Foundation

public struct PhoneSlashMatch: Sendable, Equatable {
    public let score: Int
    /** UTF-16 offsets, as in the web editor and UITextView's selectedRange. */
    public let positions: [Int]
}
public struct PhoneSlashToken: Sendable {
    public let query: String
    public let start: Int
    public let end: Int
    public let initial: Bool
}
public enum PhoneSlashAction: String, CaseIterable, Sendable {
    case clear, btw, fork, new, model, think, permissions, changes
    public var label: String {
        switch self {
        case .clear: "清空上下文"
        case .btw: "旁支提问"
        case .fork: "从最新一轮分叉"
        case .new: "新会话"
        case .model: "选择模型"
        case .think: "选择思考深度"
        case .permissions: "选择权限"
        case .changes: "打开改动"
        }
    }
    public var inputHint: String? {
        switch self {
        case .btw: "问题"
        case .fork, .new: "第一句（可选）"
        case .model: "筛选（可选）"
        default: nil
        }
    }
}

/** UI facts only, never an authorization grant. The App supplies only handlers its current page already owns. */
public struct PhoneSlashContext: Equatable, Sendable {
    public var bodyOpen: Bool
    public var canRun: Bool
    public var pending = false
    public var running = false
    public var firstTurn = false
    public var session = false
    public var readingCommands = false
    public var commandSource: String?
    public var skills: [NativeJSON] = []
    public var projectId: String?
    public var harnessId: String?
    public var actions: Set<PhoneSlashAction> = []
    public var actionReasons: [PhoneSlashAction: String] = [:]
    public var supportsCommands: Bool { !unsupportedCommands }
    fileprivate let unsupportedCommands: Bool
    fileprivate let hasActions: Bool
    public init(bodyOpen: Bool, canRun: Bool, harness: NativeJSON = .null) {
        self.bodyOpen = bodyOpen; self.canRun = canRun
        hasActions = PhoneSlash.hasActions(harness)
        if case let .array(reports) = harness["extensionSupport"]["reports"] {
            unsupportedCommands = !reports.contains(.string("commands"))
        } else { unsupportedCommands = hasActions }
    }
    fileprivate var blocked: String? { pending ? "先核对待确认的提交" : !canRun ? "这台设备不能开始会话" : nil }
}

public struct PhoneSlashOption: Sendable, Identifiable {
    public enum Kind: Int, Sendable { case command, skill, template, action }
    /** Where a command comes from when it is not the Harness's own. */
    public enum Scope: String, Sendable {
        case project, user, plugin, mcp, system, admin, temporary
        public var label: String {
            switch self {
            case .project: "项目"
            case .user: "个人"
            case .plugin: "插件"
            case .mcp: "MCP"
            case .system: "系统"
            case .admin: "管理"
            case .temporary: "临时"
            }
        }
    }
    public let id: String
    public let kind: Kind
    public let label: String
    public let description: String
    public let inputHint: String?
    public let unavailable: String?
    public let score: Int
    public let positions: [Int]
    public let scope: Scope?
    /** The other name of the command that the query found, when its own name did not match as well. */
    public let alias: String?
    /**
     * Read only as the message's first word: chosen after other words it goes to the start, and they follow it. False for
     * what the Harness carries out wherever it stands (a command's `inline`, a `$name` skill) and for a template's text.
     */
    public let head: Bool
    fileprivate let text: String
}
public struct PhoneSlashMenu: Sendable {
    public let token: PhoneSlashToken
    public let options: [PhoneSlashOption]
    public let commandNotice: String?
    /** The query is exactly one of Latch's actions, none of which this page can open. */
    public let namesAction: Bool
    fileprivate let draft: String
    fileprivate let caret: Int
    public var sections: [PhoneSlashOption.Kind] {
        guard token.query.isEmpty else { return [] }
        return [PhoneSlashOption.Kind.command, .skill, .template, .action].filter { kind in options.contains { $0.kind == kind } }
    }
    /** After other words a slash is often a path: only a name that was begun is chosen there, its initials included. */
    public var initialSelection: Int? {
        guard !token.query.isEmpty, let best = options.firstIndex(where: { $0.unavailable == nil }),
              token.initial || options[best].score <= 3 else { return nil }
        return best
    }
    /** Whether Return opens this action at once. Words written before `/model` are no filter for it, so they stay in the input. */
    public func opensOnReturn(_ option: PhoneSlashOption) -> Bool {
        option.kind == .action && (token.initial || option.text != "/model ")
    }
    public func moved(from current: Int?, down: Bool) -> Int? {
        let usable = options.indices.filter { options[$0].unavailable == nil }
        guard !usable.isEmpty else { return nil }
        guard let current, let index = usable.firstIndex(of: current) else { return down ? usable.first : usable.last }
        return usable[(index + (down ? 1 : usable.count - 1)) % usable.count]
    }
}
public struct PhoneSlashEdit: Sendable {
    public let text: String
    public let selectionStart: Int
    public let selectionEnd: Int
    /**
     * Set when the text went to the start: the draft with only the slash word removed. Written first, it keeps each change
     * local, so the quotes between the two places are not taken for replaced text (`PhoneInputReferences.restore`).
     */
    public var between: String? = nil
}
public enum PhoneSlashActionResult: Sendable {
    case text, open(PhoneSlashAction, argument: String), unavailable(String)
    public var isText: Bool { if case .text = self { true } else { false } }
}

public enum PhoneDraftCatalogueRead: Equatable, Sendable {
    case automatic, requested
}

/** Stateless matching and editable completion. There is no network, storage or send operation here. */
public enum PhoneSlash {
    /** Missing command reports on a saved Harness can be read with the same policy as its model list. */
    public static func draftCatalogueRead(_ harness: NativeJSON, context: PhoneSlashContext,
            commandCacheMiss: Bool, automaticAllowed: Bool = true, menuOpen: @autoclosure () -> Bool) -> PhoneDraftCatalogueRead? {
        let read = harness["catalogueRead"]
        guard context.bodyOpen, context.canRun, !context.pending, harness["status"].string == "ready",
              harness["offer"] == .null, read != .null, read["last"]["ok"] != .bool(false) else { return nil }
        let automatic = automaticAllowed && read["when"].string == "select"
        if automatic, harness["catalogue"] == .null, read["last"] == .null { return .automatic }
        guard !context.firstTurn, context.supportsCommands, commandCacheMiss, harness["commandCatalogue"]["checked"] != .bool(true) else { return nil }
        if automatic { return .automatic }
        return menuOpen() ? .requested : nil
    }

    private static func equal(_ a: String?, _ b: String?) -> Bool {
        guard let a, let b else { return false }; return a.utf8.elementsEqual(b.utf8)
    }
    private static func space(_ unit: UInt16) -> Bool { phonePromptWhitespace(unit) }
    private static func boundary(_ units: [UInt16], _ index: Int) -> Bool {
        index >= 0 && index <= units.count && (index == 0 || index == units.count || !((0xD800...0xDBFF).contains(units[index - 1]) && (0xDC00...0xDFFF).contains(units[index])))
    }
    private static func find(_ value: [UInt16], _ needle: [UInt16], from: Int = 0) -> Int? {
        guard !needle.isEmpty, from >= 0, value.count >= needle.count, from <= value.count - needle.count else { return nil }
        // Read for every name and description of a list on every keystroke.
        return value.withUnsafeBufferPointer { value in
            needle.withUnsafeBufferPointer { needle in
                let last = value.count - needle.count
                var index = from
                while index <= last {
                    var offset = 0
                    while offset < needle.count, value[index + offset] == needle[offset] { offset += 1 }
                    if offset == needle.count { return index }
                    index += 1
                }
                return nil
            }
        }
    }
    public static func pinyinInitials(_ text: String) -> String {
        var result = ""
        for scalar in text.unicodeScalars {
            let letter = String(scalar)
            if letter.range(of: "\\p{Unified_Ideograph}", options: .regularExpression) != nil,
               let latin = letter.applyingTransform(.mandarinToLatin, reverse: false)?.applyingTransform(.stripDiacritics, reverse: false)?.lowercased(),
               let first = latin.utf8.first, (97...122).contains(first) { result += String(UnicodeScalar(first)) }
            else { result += letter.lowercased() }
        }
        return result
    }
    private static let separators: Set<UInt16> = [45, 95, 58, 47, 46]
    public static func match(_ name: String, query: String, description: String = "") -> PhoneSlashMatch? {
        let value = Array(name.lowercased().utf16), needle = Array(query.lowercased().utf16)
        func hit(_ score: Int, _ start: Int = 0, _ count: Int = 0) -> PhoneSlashMatch { PhoneSlashMatch(score: score, positions: Array(start..<(start + count))) }
        if needle.isEmpty { return hit(0) }
        if value == needle { return hit(0, 0, needle.count) }
        if value.starts(with: needle) { return hit(1, 0, needle.count) }
        for index in value.indices where index == 0 || space(value[index - 1]) || separators.contains(value[index - 1]) {
            if !space(value[index]), !separators.contains(value[index]), value[index...].starts(with: needle) { return hit(2, index, needle.count) }
        }
        if needle.allSatisfy({ (97...122).contains($0) }), name.range(of: "\\p{Unified_Ideograph}", options: .regularExpression) != nil,
           Array(pinyinInitials(name).utf16).starts(with: needle) { return hit(3) }
        if let index = find(value, needle) { return hit(4, index, needle.count) }
        var positions: [Int] = [], from = 0
        for scalar in query.lowercased().unicodeScalars {
            let units = Array(String(scalar).utf16)
            guard let index = find(value, units, from: from) else { break }
            positions += index..<(index + units.count); from = index + units.count
        }
        if positions.count == needle.count { return PhoneSlashMatch(score: 5, positions: positions) }
        if find(Array(description.lowercased().utf16), needle) != nil { return hit(6) }
        return nil
    }
    public static func token(_ draft: String, caret: Int? = nil) -> PhoneSlashToken? {
        let units = Array(draft.utf16), end = caret ?? units.count
        guard boundary(units, end), end == units.count || space(units[end]) else { return nil }
        var start = end
        while start > 0, !space(units[start - 1]) { start -= 1 }
        guard start < end, [47, 65295].contains(units[start]), !units[(start + 1)..<end].contains(where: { [47, 65295].contains($0) }) else { return nil }
        return PhoneSlashToken(query: String(decoding: units[(start + 1)..<end], as: UTF16.self).lowercased(), start: start, end: end, initial: start == 0)
    }
    /** Opening suggestions again keeps the current query. An explicit selection is replaced like a normal edit. */
    public static func openSuggestions(_ draft: String, selection: NSRange) -> PhoneSlashEdit? {
        let units = Array(draft.utf16), start = selection.location
        guard boundary(units, start), selection.length >= 0, selection.length <= units.count - start else { return nil }
        let end = start + selection.length
        guard boundary(units, end) else { return nil }
        if selection.length == 0 {
            var wordEnd = start
            while wordEnd < units.count, !space(units[wordEnd]) { wordEnd += 1 }
            if let existing = token(draft, caret: wordEnd), existing.start <= start {
                return PhoneSlashEdit(text: draft, selectionStart: wordEnd, selectionEnd: wordEnd)
            }
        }
        let prefix = (start == 0 || space(units[start - 1])) ? "/" : " /"
        let suffix = end < units.count && !space(units[end]) ? " " : ""
        let next = (draft as NSString).replacingCharacters(in: selection, with: prefix + suffix)
        let caret = start + prefix.utf16.count
        return PhoneSlashEdit(text: next, selectionStart: caret, selectionEnd: caret)
    }
    /**
     * Latch's slash actions exist only in the built-in Harness, the one Latch enforces permissions for. In a session of
     * any other Harness `/` is that Harness's own: nothing is listed, reserved or intercepted, whatever its name.
     */
    fileprivate static func hasActions(_ harness: NativeJSON) -> Bool {
        harness["capabilities"]["permission"]["enforcement"].string == "latch"
    }
    public static func actionOf(_ draft: String, harness: NativeJSON) -> (action: PhoneSlashAction, argument: String)? {
        hasActions(harness) ? named(draft) : nil
    }
    private static func named(_ draft: String) -> (action: PhoneSlashAction, argument: String)? {
        let units = Array(phonePromptTrim(draft).utf16)
        guard let first = units.first, [47, 65295].contains(first) else { return nil }
        let end = units.dropFirst().firstIndex(where: space) ?? units.count
        let name = String(decoding: units[1..<end], as: UTF16.self).lowercased()
        guard let action = PhoneSlashAction(rawValue: name) else { return nil }
        return (action, phonePromptTrim(String(decoding: units[end...], as: UTF16.self)))
    }
    public static func action(_ draft: String, context: PhoneSlashContext) -> PhoneSlashActionResult {
        guard context.hasActions, let requested = named(draft) else { return .text }
        if let reason = unavailable(requested.action, context: context) { return .unavailable(reason) }
        return .open(requested.action, argument: requested.argument)
    }
    private static func unavailable(_ action: PhoneSlashAction, context: PhoneSlashContext) -> String? {
        if !context.bodyOpen { return "查看内容后可以使用命令" }
        if let reason = context.blocked { return reason }
        if context.running, action == .clear || action == .fork { return "这一轮结束后可用" }
        if let reason = context.actionReasons[action] { return reason }
        return context.actions.contains(action) ? nil : "iPhone 尚未实现"
    }
    private struct Skill {
        let name: String
        let invocation: String
        let description: String?
        let scope: PhoneSlashOption.Scope?
    }
    /** Only the public skill shape may reach the menu. Invocation equality, like completion, is byte-exact. */
    private static func skills(_ report: [NativeJSON]) -> [Skill] {
        guard report.count <= 200 else { return [] }
        let fields: Set<String> = ["name", "invocation", "description", "scope"]
        var result: [Skill] = [], seen = Set<Data>()
        for item in report {
            let row = item.object, description = item["description"].string
            guard row.keys.allSatisfy(fields.contains), let name = item["name"].string, (1...100).contains(name.utf16.count),
                  name.utf16.allSatisfy({ !space($0) && $0 >= 32 && $0 != 127 }),
                  let invocation = item["invocation"].string, ["$" + name, "/" + name, "/skill:" + name].contains(where: { equal($0, invocation) }),
                  seen.insert(Data(invocation.utf8)).inserted,
                  row["description"] == nil || description.map({ $0.utf16.count <= 1000 }) == true else { return [] }
            let scope = item["scope"].string.flatMap(PhoneSlashOption.Scope.init(rawValue:))
            guard row["scope"] == nil || (scope != nil && scope != .plugin && scope != .mcp) else { return [] }
            // Skip a name we cannot offer visibly without discarding the rest of a valid report.
            if name.unicodeScalars.contains(where: { [.control, .format].contains($0.properties.generalCategory) }) { continue }
            result.append(Skill(name: name, invocation: invocation, description: description, scope: scope))
        }
        return result
    }
    public static func menu(_ draft: String, caret: Int? = nil, commands report: [NativeJSON]?, templates: [NativeJSON], context: PhoneSlashContext) -> PhoneSlashMenu? {
        let commands = (report ?? []).prefix(500)
        guard context.bodyOpen, let token = token(draft, caret: caret), templates.count <= 200 else { return nil }
        let reserved = context.hasActions
        let skills = skills(context.skills)
        let invocations = Set(skills.map { Data($0.invocation.utf8) })
        var duplicates: [Data: NativeJSON] = [:]
        var options: [PhoneSlashOption] = [], seen = Set<String>()
        func add(_ kind: PhoneSlashOption.Kind, id: String, label: String, description: String, text: String,
            matched: PhoneSlashMatch?, head: Bool, hint: String? = nil, reason: String? = nil, scope: PhoneSlashOption.Scope? = nil, alias: String? = nil) {
            guard let matched else { return }
            let key = "\(kind.rawValue):" + LinkBytes.base64url(Data(id.utf8))
            guard seen.insert(key).inserted else { return }
            let safe = PhoneConversation.visible(label), offset = safe.hasPrefix("/") || safe.hasPrefix("$") ? 1 : 0
            let highlighted = match(offset == 1 ? String(safe.dropFirst()) : safe, query: token.query)?.positions.map { $0 + offset } ?? []
            options.append(PhoneSlashOption(id: key, kind: kind, label: safe,
                description: PhoneConversation.visible(context.blocked ?? reason ?? description), inputHint: hint.map(PhoneConversation.visible),
                unavailable: context.blocked ?? reason, score: matched.score, positions: highlighted, scope: scope,
                alias: alias.map { PhoneConversation.visible($0) }, head: head, text: text))
        }
        for command in commands {
            guard let name = command["name"].string, !name.isEmpty, name.utf16.count <= 100,
                  name.unicodeScalars.allSatisfy({ !space(UInt16(clamping: $0.value)) && ![.control, .format].contains($0.properties.generalCategory) }),
                  !reserved || named("/" + name) == nil else { continue }
            let description = command["description"].string ?? "", hint = command["inputHint"].string
            guard description.utf16.count <= 1000, (hint?.utf16.count ?? 0) <= 500 else { continue }
            if !invocations.isEmpty {
                let key = Data(("/" + name).utf8)
                if invocations.contains(key) {
                    if duplicates[key] == nil { duplicates[key] = command }
                    continue
                }
            }
            var matched = match(name, query: token.query, description: description), alias: String?
            for other in aliases(command) {
                guard let found = match(other, query: token.query), found.score < matched?.score ?? .max else { continue }
                matched = found; alias = other
            }
            add(.command, id: name, label: "/" + name, description: description, text: "/" + name + " ", matched: matched,
                head: command["inline"] != .bool(true), hint: hint,
                reason: context.firstTurn ? "第一条消息之后可用" : nil,
                scope: command["scope"].string.flatMap(PhoneSlashOption.Scope.init(rawValue:)), alias: alias)
        }
        for skill in skills {
            let invocation = skill.invocation
            guard !reserved || named(invocation) == nil else { continue }
            let command = duplicates[Data(invocation.utf8)] ?? .null
            let description = skill.description ?? command["description"].string ?? ""
            var matched = match(skill.name, query: token.query, description: description), alias: String?
            if invocation.hasPrefix("/skill:"), let full = match(String(invocation.dropFirst()), query: token.query),
               full.score < matched?.score ?? .max { matched = full }
            for other in aliases(command) {
                guard let found = match(other, query: token.query), found.score < matched?.score ?? .max else { continue }
                matched = found; alias = other
            }
            add(.skill, id: invocation, label: invocation, description: description, text: invocation + " ", matched: matched,
                head: !invocation.hasPrefix("$") && command["inline"] != .bool(true), hint: command["inputHint"].string, scope: skill.scope, alias: alias)
        }
        for template in templates {
            guard let id = template["id"].string, !id.isEmpty, id.utf16.count <= 128,
                  let name = template["name"].string, !name.isEmpty, name.utf16.count <= 80,
                  let content = template["content"].string, content.utf16.count <= 20_000 else { continue }
            let scope = template["scope"], kind = scope["kind"].string
            guard kind == "all" || kind == "project" && equal(scope["id"].string, context.projectId)
                || kind == "agent" && equal(scope["id"].string, context.harnessId) else { continue }
            let description = content.components(separatedBy: "\n").first { !phonePromptTrim($0).isEmpty } ?? ""
            let random = LinkBytes.matches(id, "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
            let matches = [match(name, query: token.query, description: description), random ? nil : match(id, query: token.query, description: description)].compactMap { $0 }
            add(.template, id: id, label: random ? "/" + name : "/" + id + " · " + name, description: description, text: content,
                matched: matches.min { $0.score < $1.score }, head: false)
        }
        for action in PhoneSlashAction.allCases where reserved {
            if action == .clear && !context.session || action == .changes && context.projectId == nil { continue }
            let reason = unavailable(action, context: context)
            let matched = match(action.rawValue, query: token.query, description: action.label)
                ?? (match(action.label, query: token.query)?.score == 3 ? PhoneSlashMatch(score: 6, positions: []) : nil)
            add(.action, id: action.rawValue, label: "/" + action.rawValue, description: action.label, text: "/" + action.rawValue + " ",
                matched: matched, head: true, hint: action.inputHint, reason: reason)
        }
        if context.session, report != nil, token.query == "compact", !invocations.contains(Data("/compact".utf8)),
           !commands.contains(where: { equal($0["name"].string, "compact") || aliases($0).contains("compact") }) {
            add(.command, id: "compact", label: "/compact", description: "压缩上下文", text: "/compact ",
                matched: match("compact", query: token.query, description: "压缩上下文"), head: true, reason: "这个 Harness 尚不支持")
        }
        let sorted = options.enumerated().sorted { left, right in
            let a = left.element, b = right.element
            if !token.query.isEmpty {
                if (a.unavailable == nil) != (b.unavailable == nil) { return a.unavailable == nil }
                if a.score != b.score { return a.score < b.score }
            }
            if a.kind.rawValue != b.kind.rawValue { return a.kind.rawValue < b.kind.rawValue }
            if (a.unavailable == nil) != (b.unavailable == nil) { return a.unavailable == nil }
            return left.offset < right.offset
        }.map(\.element)
        let notice: String?
        // Latch's own actions are the built-in Harness's commands: nothing is missing beside them.
        if !token.query.isEmpty || reserved || sorted.contains(where: { $0.kind == .command || $0.kind == .skill }) { notice = nil }
        else if context.readingCommands, (report?.isEmpty ?? true) { notice = "正在读取命令列表…" }
        else if let report {
            if !report.isEmpty { notice = "没有可单独列出的 Harness 命令" }
            else if context.commandSource == "previous-session" { notice = "上次会话没有列出命令" }
            else if context.commandSource == "harness" { notice = "当前 Harness 没有列出命令" }
            else { notice = "当前会话没有可用的 Harness 命令" }
        }
        else if context.unsupportedCommands { notice = "当前接入方式不提供 Harness 命令" }
        else if !context.session || context.firstTurn { notice = "发送第一条消息后，可查看 Harness 返回的命令" }
        else { notice = "当前连接尚未提供命令列表" }
        return PhoneSlashMenu(token: token, options: sorted, commandNotice: notice,
            namesAction: reserved && named("/" + token.query) != nil,
            draft: draft, caret: caret ?? draft.utf16.count)
    }
    private static func aliases(_ command: NativeJSON) -> [String] {
        guard case let .array(items) = command["aliases"] else { return [] }
        return items.prefix(16).compactMap { $0.string.flatMap { $0.isEmpty || $0.utf16.count > 100 ? nil : $0 } }
    }
    /** What may follow a command, found by its name or, when no command has that name, by another name of it. */
    public static func inputHint(_ name: String, commands: [NativeJSON]) -> String? {
        let name = name.lowercased(), listed = commands.prefix(500)
        let command = listed.first { equal($0["name"].string?.lowercased(), name) }
            ?? listed.first { aliases($0).contains { equal($0.lowercased(), name) } }
        return command?["inputHint"].string
    }
    /** A tap/Tab only edits visible text. In the built-in Harness the sender separately intercepts the eight reserved names. */
    public static func complete(_ menu: PhoneSlashMenu, optionId: String, draft: String, caret: Int, enabled: Bool) -> PhoneSlashEdit? {
        guard enabled, equal(menu.draft, draft), menu.caret == caret,
              let option = menu.options.first(where: { $0.id == optionId }), option.unavailable == nil else { return nil }
        let units = Array(draft.utf16), token = menu.token
        if option.head, !token.initial {
            let indent = units[..<token.start].prefix(while: space), before = units[indent.count..<token.start]
            var after = units[token.end...]
            // One space stays where the word stood between two.
            if before.last.map(space) ?? true, let first = after.first, first == 32 || first == 9 { after = after.dropFirst() }
            let rest = String(decoding: before + after, as: UTF16.self), caret = option.text.utf16.count + before.count
            return PhoneSlashEdit(text: option.text + rest, selectionStart: caret, selectionEnd: caret,
                between: String(decoding: indent, as: UTF16.self) + rest)
        }
        let text = String(decoding: units[..<token.start], as: UTF16.self) + option.text + String(decoding: units[token.end...], as: UTF16.self)
        let placeholder = option.kind == .template ? find(Array(option.text.utf16), Array("$ARGUMENTS".utf16)) : nil
        let start = token.start + (placeholder ?? option.text.utf16.count)
        return PhoneSlashEdit(text: text, selectionStart: start, selectionEnd: start + (placeholder == nil ? 0 : 10))
    }
}
