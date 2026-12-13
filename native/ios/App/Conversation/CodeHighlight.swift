import LatchNativeCore
import SwiftUI
import UIKit

/**
 * Code, shell and ANSI syntax highlighting in the web's --syn-* and --ansi-* palette, backed by a bounded LRU cache so
 * scrolling and streaming redraws stay O(1) on the main thread.
 */
enum CodeHighlight {
    private final class CacheEntry: NSObject {
        let code: String
        let language: String
        let size: CGFloat
        let rich: NSAttributedString
        init(code: String, language: String, size: CGFloat, rich: NSAttributedString) {
            self.code = code; self.language = language; self.size = size; self.rich = rich
        }
    }
    private nonisolated(unsafe) static let cache: NSCache<NSString, CacheEntry> = {
        let store = NSCache<NSString, CacheEntry>()
        store.countLimit = 256
        return store
    }()

    static func clearCache() { cache.removeAllObjects() }

    private struct Family {
        var line: [String] = []
        var block: [(String, String)] = []
        var quotes: Set<Character> = ["\"", "'"]
        var keywords: Set<String> = []
        var calls = true
        var caseless = false
        var types = false
        var attributes = false
        var jsonKeys = false
        var kvKeys = false
    }
    private static let cLike: Set<String> = ["if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "return", "func", "function",
        "let", "var", "const", "class", "struct", "enum", "interface", "type", "extends", "implements", "import", "export", "from", "as", "new", "this", "self",
        "super", "try", "catch", "finally", "throw", "throws", "async", "await", "public", "private", "protected", "static", "final", "void", "true", "false",
        "null", "nil", "undefined", "in", "of", "is", "guard", "defer", "where", "extension", "protocol", "package", "go", "fn", "impl", "mut", "pub", "use",
        "mod", "match", "trait", "yield", "typeof", "instanceof", "int", "string", "bool", "float", "double", "char", "long", "override", "init", "deinit",
        "inout", "some", "any", "readonly", "namespace", "declare", "module", "require", "lazy", "weak", "unsafe", "chan", "select", "range", "map", "val",
        "object", "when", "data", "sealed", "open", "internal", "abstract", "virtual", "using", "include", "define", "auto", "constexpr", "template", "typename",
        "actor", "nonisolated", "isolated", "sending", "consuming", "borrowing", "keyof", "infer", "satisfies", "never", "unknown"]
    private static let script: Set<String> = ["if", "elif", "else", "fi", "then", "for", "while", "do", "done", "case", "esac", "in", "def", "class", "return",
        "import", "from", "as", "with", "try", "except", "finally", "raise", "lambda", "yield", "pass", "break", "continue", "and", "or", "not", "is", "None",
        "True", "False", "global", "nonlocal", "async", "await", "function", "local", "export", "echo", "end", "module", "require", "unless", "until",
        "begin", "rescue", "ensure", "nil", "true", "false", "self", "puts", "elsif", "set", "unset", "source", "alias", "readonly", "declare"]
    private static let query: Set<String> = ["select", "from", "where", "and", "or", "not", "insert", "into", "values", "update", "set", "delete", "create",
        "table", "drop", "alter", "index", "join", "left", "right", "inner", "outer", "on", "group", "by", "order", "limit", "as", "distinct", "having",
        "union", "null", "is", "in", "like", "primary", "key", "references", "default", "local", "function", "end", "then", "if", "else", "return",
        "true", "false", "nil", "for", "do", "while", "let", "where", "case", "of", "data", "module", "import"]

    private static let shellLangs: Set<String> = ["sh", "bash", "zsh", "shell", "console", "fish", "terminal", "cmd"]

    private static func family(_ language: String) -> Family? {
        switch language.lowercased() {
        case "swift", "js", "javascript", "jsx", "mjs", "cjs", "ts", "typescript", "tsx", "java", "kotlin", "kt", "go", "golang", "rust", "rs", "c", "h",
             "cpp", "c++", "cc", "cxx", "hpp", "cs", "csharp", "objc", "objective-c", "m", "php", "dart", "scala", "groovy", "gradle", "zig", "proto":
            return Family(line: ["//"], block: [("/*", "*/")], quotes: ["\"", "'", "`"], keywords: cLike, types: true, attributes: true)
        case "python", "py", "ruby", "rb", "perl", "pl", "r", "elixir", "ex", "nim", "cmake", "powershell", "ps1":
            return Family(line: ["#"], quotes: ["\"", "'"], keywords: script, types: true, attributes: true)
        case "yaml", "yml", "toml", "ini", "conf", "env", "properties", "dockerfile", "docker", "makefile", "make", "nginx":
            return Family(line: ["#"], quotes: ["\"", "'"], keywords: ["true", "false", "null", "yes", "no", "FROM", "RUN", "COPY", "ADD", "ENV", "WORKDIR", "CMD", "ENTRYPOINT", "EXPOSE"], calls: false, kvKeys: true)
        case "sql", "lua", "haskell", "hs", "elm", "ada":
            return Family(line: ["--"], block: [("/*", "*/"), ("{-", "-}"), ("--[[", "]]")], quotes: ["\"", "'"], keywords: query, caseless: true)
        case "json", "jsonc", "json5":
            return Family(line: ["//"], block: [("/*", "*/")], quotes: ["\""], keywords: ["true", "false", "null"], calls: false, jsonKeys: true)
        case "css", "scss", "sass", "less":
            return Family(line: ["//"], block: [("/*", "*/")], quotes: ["\"", "'"], keywords: ["important", "media", "import", "keyframes", "from", "to", "layer", "supports"], calls: false, attributes: true, kvKeys: true)
        case "html", "xml", "svg", "vue", "svelte", "xhtml", "plist":
            return Family(block: [("<!--", "-->")], quotes: ["\"", "'"], keywords: [], calls: false)
        default: return nil
        }
    }

    static func attributed(_ code: String, language: String?, size: CGFloat, cached: Bool = true) -> NSAttributedString {
        let lang = (language ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        // Code still arriving is new every frame: it is neither looked up nor kept.
        let key = cached ? cacheKey(code: code, language: lang, size: size) : nil
        if let key, let hit = cache.object(forKey: key), hit.size == size, hit.language == lang, hit.code.utf8.elementsEqual(code.utf8) {
            return hit.rich
        }
        let font = UIFont.monospacedSystemFont(ofSize: size, weight: .regular)
        let style = NSMutableParagraphStyle(); style.minimumLineHeight = size * 1.48; style.maximumLineHeight = size * 1.48
        let result = NSMutableAttributedString(string: code, attributes: [.font: font, .foregroundColor: PhoneTheme.syntax(.plain), .paragraphStyle: style])
        guard !lang.isEmpty, code.utf16.count <= 120_000 else { return result }
        if ["diff", "patch"].contains(lang) {
            diff(result, code)
        } else if shellLangs.contains(lang) {
            let highlighted = shellLine(code, size: size, cached: cached)
            if let key { store(key: key, code: code, language: lang, size: size, rich: highlighted) }
            return highlighted
        } else if ["md", "markdown"].contains(lang) {
            markdownSource(result, code)
        } else if let family = family(lang) {
            scanFamily(result, code, family: family)
        }
        if let key { store(key: key, code: code, language: lang, size: size, rich: result) }
        return result
    }

    /** Shell command highlighting matching web's `ShellLine` (`shellTokens`). */
    static func shellLine(_ command: String, size: CGFloat, boldProgram: Bool = true, cached: Bool = true) -> NSAttributedString {
        let lang = boldProgram ? "__shell_bold" : "__shell"
        let key = cached ? cacheKey(code: command, language: lang, size: size) : nil
        if let key, let hit = cache.object(forKey: key), hit.size == size, hit.language == lang, hit.code.utf8.elementsEqual(command.utf8) {
            return hit.rich
        }
        let font = UIFont.monospacedSystemFont(ofSize: size, weight: .regular)
        let boldFont = UIFont.monospacedSystemFont(ofSize: size, weight: .semibold)
        let style = NSMutableParagraphStyle(); style.minimumLineHeight = size * 1.45; style.maximumLineHeight = size * 1.45
        let result = NSMutableAttributedString()
        guard command.utf16.count <= 65_536 else {
            return NSAttributedString(string: command, attributes: [.font: font, .foregroundColor: PhoneTheme.syntax(.plain), .paragraphStyle: style])
        }
        for token in PhoneShellTokens.tokenize(command) {
            let role: PhoneTheme.Syntax
            var tokenFont = font
            switch token.role {
            case .command: role = .function; if boldProgram { tokenFont = boldFont }
            case .flag: role = .flag
            case .string: role = .string
            case .path: role = .path
            case .variable: role = .variable
            case .operator: role = .operator
            case .comment: role = .comment
            case .plain: role = .plain
            }
            result.append(NSAttributedString(string: token.text, attributes: [
                .font: tokenFont,
                .foregroundColor: PhoneTheme.syntax(role),
                .paragraphStyle: style,
            ]))
        }
        if let key { store(key: key, code: command, language: lang, size: size, rich: result) }
        return result
    }

    /** Terminal output with ANSI SGR colours, bold, dim and escape stripping matching web's `AnsiText`. */
    static func ansi(_ output: String, size: CGFloat) -> NSAttributedString {
        let key = cacheKey(code: output, language: "__ansi", size: size)
        if let hit = cache.object(forKey: key), hit.size == size, hit.language == "__ansi", hit.code.utf8.elementsEqual(output.utf8) {
            return hit.rich
        }
        let font = UIFont.monospacedSystemFont(ofSize: size, weight: .regular)
        let boldFont = UIFont.monospacedSystemFont(ofSize: size, weight: .semibold)
        let style = NSMutableParagraphStyle(); style.minimumLineHeight = size * 1.45; style.maximumLineHeight = size * 1.45
        let result = NSMutableAttributedString()
        let segments = PhoneAnsi.parse(output)
        for segment in segments {
            let baseColor = segment.color.map { Self.ansiColor($0) } ?? PhoneTheme.syntax(.plain)
            let fg = segment.dim ? baseColor.withAlphaComponent(0.65) : baseColor
            result.append(NSAttributedString(string: PhoneConversation.visible(segment.text), attributes: [
                .font: segment.bold ? boldFont : font,
                .foregroundColor: fg,
                .paragraphStyle: style,
            ]))
        }
        store(key: key, code: output, language: "__ansi", size: size, rich: result)
        return result
    }

    private static func ansiColor(_ color: PhoneAnsiColor) -> UIColor {
        switch color {
        case .red: PhoneTheme.ansi(.red)
        case .green: PhoneTheme.ansi(.green)
        case .yellow: PhoneTheme.ansi(.yellow)
        case .blue: PhoneTheme.ansi(.blue)
        case .magenta: PhoneTheme.ansi(.magenta)
        case .cyan: PhoneTheme.ansi(.cyan)
        case .grey: PhoneTheme.ansi(.grey)
        }
    }

    private static func cacheKey(code: String, language: String, size: CGFloat) -> NSString {
        var hasher = Hasher()
        hasher.combine(language); hasher.combine(Int((size * 10).rounded())); hasher.combine(code.utf8.count); hasher.combine(code)
        return "\(language):\(code.utf8.count):\(hasher.finalize())" as NSString
    }

    private static func store(key: NSString, code: String, language: String, size: CGFloat, rich: NSAttributedString) {
        if code.utf8.count <= 65_536 { cache.setObject(CacheEntry(code: code, language: language, size: size, rich: rich), forKey: key) }
    }

    private static func scanFamily(_ result: NSMutableAttributedString, _ code: String, family: Family) {
        let text = code as NSString, length = text.length
        func paint(_ range: NSRange, _ role: PhoneTheme.Syntax) { result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(role), range: range) }
        func starts(_ token: String, at index: Int) -> Bool {
            let count = (token as NSString).length
            return index + count <= length && text.substring(with: NSRange(location: index, length: count)) == token
        }
        var index = 0
        scan: while index < length {
            if let token = family.line.first(where: { starts($0, at: index) }), token != "#" || index == 0 || !isWord(text.character(at: index - 1)) {
                let end = text.range(of: "\n", options: [], range: NSRange(location: index, length: length - index)).location
                let stop = end == NSNotFound ? length : end
                paint(NSRange(location: index, length: stop - index), .comment); index = stop; continue
            }
            for (open, close) in family.block where starts(open, at: index) {
                let found = text.range(of: close, options: [], range: NSRange(location: index + (open as NSString).length, length: length - index - (open as NSString).length))
                let stop = found.location == NSNotFound ? length : found.location + found.length
                paint(NSRange(location: index, length: stop - index), .comment); index = stop; continue scan
            }
            let unit = text.character(at: index)
            if family.attributes, (unit == 64 || (unit == 35 && (index == 0 || text.character(at: index - 1) == 10 || text.character(at: index - 1) == 32))) {
                var cursor = index + 1
                while cursor < length, isWord(text.character(at: cursor)) || text.character(at: cursor) == 45 { cursor += 1 }
                if cursor > index + 1 {
                    paint(NSRange(location: index, length: cursor - index), .attribute)
                    index = cursor; continue
                }
            }
            if let scalar = Unicode.Scalar(unit), family.quotes.contains(Character(scalar)) {
                var cursor = index + 1
                while cursor < length {
                    let next = text.character(at: cursor)
                    if next == 92 { cursor += 2; continue }
                    if next == unit { cursor += 1; break }
                    if next == 10 && unit != 96 { break }
                    cursor += 1
                }
                let stop = min(cursor, length)
                var role: PhoneTheme.Syntax = .string
                if family.jsonKeys {
                    var look = stop
                    while look < length, text.character(at: look) == 32 || text.character(at: look) == 9 { look += 1 }
                    if look < length, text.character(at: look) == 58 { role = .property }
                }
                paint(NSRange(location: index, length: stop - index), role); index = stop; continue
            }
            if isDigit(unit), index == 0 || !isWord(text.character(at: index - 1)) {
                var cursor = index + 1
                while cursor < length, isWord(text.character(at: cursor)) || text.character(at: cursor) == 46 { cursor += 1 }
                paint(NSRange(location: index, length: cursor - index), .number); index = cursor; continue
            }
            if isWord(unit) {
                var cursor = index + 1
                while cursor < length, isWord(text.character(at: cursor)) || (family.kvKeys && text.character(at: cursor) == 45) { cursor += 1 }
                let word = text.substring(with: NSRange(location: index, length: cursor - index))
                if family.kvKeys {
                    var look = cursor
                    while look < length, text.character(at: look) == 32 || text.character(at: look) == 9 { look += 1 }
                    if look < length, (text.character(at: look) == 58 || text.character(at: look) == 61) {
                        paint(NSRange(location: index, length: cursor - index), .property)
                        index = cursor; continue
                    }
                }
                if family.keywords.contains(family.caseless ? word.lowercased() : word) {
                    paint(NSRange(location: index, length: cursor - index), .keyword)
                } else if family.calls, cursor < length, text.character(at: cursor) == 40 {
                    paint(NSRange(location: index, length: cursor - index), .function)
                } else if family.types, unit >= 65 && unit <= 90, word.count > 1, word.contains(where: { $0.isLowercase }) {
                    paint(NSRange(location: index, length: cursor - index), .type)
                }
                index = cursor; continue
            }
            if family.keywords.isEmpty, unit == 60 {
                var cursor = index + 1
                if cursor < length, text.character(at: cursor) == 47 { cursor += 1 }
                let start = cursor
                while cursor < length, isWord(text.character(at: cursor)) || text.character(at: cursor) == 45 { cursor += 1 }
                if cursor > start { paint(NSRange(location: start, length: cursor - start), .keyword) }
                index = max(cursor, index + 1); continue
            }
            index += 1
        }
    }

    private static func markdownSource(_ result: NSMutableAttributedString, _ code: String) {
        var location = 0
        for line in code.components(separatedBy: "\n") {
            let length = (line as NSString).length, range = NSRange(location: location, length: length)
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("#") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.keyword), range: range)
            } else if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.comment), range: range)
            } else if trimmed.hasPrefix(">") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.comment), range: range)
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.function), range: NSRange(location: location, length: min(2, length)))
            }
            location += length + 1
        }
    }

    private static func diff(_ result: NSMutableAttributedString, _ code: String) {
        var location = 0
        for line in code.components(separatedBy: "\n") {
            let length = (line as NSString).length, range = NSRange(location: location, length: length)
            if line.hasPrefix("+"), !line.hasPrefix("+++") {
                result.addAttributes([.foregroundColor: UIColor(PhoneTheme.green), .backgroundColor: PhoneTheme.diffAddBg], range: range)
            } else if line.hasPrefix("-"), !line.hasPrefix("---") {
                result.addAttributes([.foregroundColor: UIColor(PhoneTheme.red), .backgroundColor: PhoneTheme.diffRemoveBg], range: range)
            } else if line.hasPrefix("@@") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.function), range: range)
            } else if line.hasPrefix("diff ") || line.hasPrefix("+++") || line.hasPrefix("---") {
                result.addAttribute(.foregroundColor, value: PhoneTheme.syntax(.comment), range: range)
            }
            location += length + 1
        }
    }
    private static func isDigit(_ unit: unichar) -> Bool { unit >= 48 && unit <= 57 }
    private static func isWord(_ unit: unichar) -> Bool { isDigit(unit) || (unit >= 65 && unit <= 90) || (unit >= 97 && unit <= 122) || unit == 95 || unit == 36 }
}
