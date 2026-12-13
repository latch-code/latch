import Foundation

/** One file of a patch a Harness reported only as text: its hunks, or a whole file's content when it has none. */
public struct PhonePatchFile: Equatable, Sendable {
    public enum Kind: String, Sendable { case hunk, context, add, remove, note }
    public struct Line: Equatable, Sendable {
        public let kind: Kind
        public let text: String
    }
    public let path: String
    public let lines: [Line]
    /** No hunk: Codex reports an added or deleted file as its content under the path, with nothing saying which. */
    public var whole: Bool { !lines.contains { $0.kind == .hunk } }
}

extension PhoneFileScope {
    /** A path as the session's folders show it: relative inside one of them, else as reported. */
    public func display(_ path: String) -> String { reference(path: path, root: nil).path }
}

public struct PhonePatch: Equatable, Sendable {
    public let files: [PhonePatchFile]
    /** The Host clipped the text; the last file may stop mid-hunk. */
    public let truncated: Bool
    /** Text after the patch that belongs to no hunk, such as a closing note. */
    public let rest: String?
}

/**
 * Reads an edit step's text output as a patch, for display only: `path` then hunks (Codex), or `diff --git` and
 * `---`/`+++` headers. Text that is not clearly a patch gives nil and stays plain. Never feeds approvals or hashes.
 */
public enum PhonePatchText {
    static let clipped = "\n…（内容过长，已截断）"

    /** `paths`: the step's reported locations; a section under one of them may be a whole file with no hunk. */
    public static func parse(_ text: String, paths: [String] = []) -> PhonePatch? {
        let truncated = text.hasSuffix(clipped)
        let body = truncated ? String(text.dropLast(clipped.count)) : text
        let lines = body.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        let known = Set(paths.filter { !$0.isEmpty })
        var files: [PhonePatchFile] = []
        var path: String?, current: [PhonePatchFile.Line] = [], named = false
        var old = 0, new = 0, rest: String?
        func close() {
            guard let open = path else { return }
            if !current.contains(where: { $0.kind == .hunk }) {
                while current.last?.text.trimmingCharacters(in: .whitespaces).isEmpty == true { current.removeLast() }
                // Some reports sign an added file's every line with `+`.
                if !current.isEmpty, current.allSatisfy({ $0.text.hasPrefix("+") }) {
                    current = current.map { .init(kind: .add, text: String($0.text.dropFirst())) }
                }
            }
            files.append(PhonePatchFile(path: open, lines: current))
            path = nil; current = []; named = false
        }
        func start(_ name: String, whole: Bool) { close(); path = name; named = whole }
        var index = 0
        while index < lines.count {
            let line = lines[index]
            defer { index += 1 }
            if old > 0 || new > 0 {
                if line.hasPrefix("\\") { current.append(.init(kind: .note, text: line)); continue }
                if line.isEmpty || line.hasPrefix(" ") {
                    current.append(.init(kind: .context, text: String(line.dropFirst()))); old -= 1; new -= 1; continue
                }
                if line.hasPrefix("-") { current.append(.init(kind: .remove, text: String(line.dropFirst()))); old -= 1; continue }
                if line.hasPrefix("+") { current.append(.init(kind: .add, text: String(line.dropFirst()))); new -= 1; continue }
                old = 0; new = 0
            }
            // `\ No newline at end of file` follows a hunk's last line.
            if line.hasPrefix("\\"), current.last.map({ $0.kind != .note }) == true, current.contains(where: { $0.kind == .hunk }) {
                current.append(.init(kind: .note, text: line)); continue
            }
            let next = index + 1 < lines.count ? lines[index + 1] : ""
            if line.hasPrefix("diff --git ") {
                start(gitPath(line) ?? "", whole: false); continue
            }
            if line.hasPrefix("--- "), next.hasPrefix("+++ ") {
                let target = header(next) ?? header(line) ?? ""
                if path == nil || !current.isEmpty || named { start(target, whole: false) } else if !target.isEmpty { path = target }
                index += 1; continue
            }
            if let counts = hunk(line) {
                if path == nil {
                    // A bare hunk belongs to the step's one reported file, or this is no patch we can place.
                    guard known.count == 1, let only = known.first, files.isEmpty else { return nil }
                    start(only, whole: false)
                }
                if named, current.contains(where: { $0.kind != .hunk }) { return nil }
                named = false
                current.append(.init(kind: .hunk, text: line)); old = counts.old; new = counts.new; continue
            }
            if known.contains(line) || (next.hasPrefix("@@ ") && pathLike(line)) {
                start(line, whole: !next.hasPrefix("@@ ")); continue
            }
            if path != nil, named { current.append(.init(kind: .context, text: line)); continue }
            if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            if path != nil, current.isEmpty, metadata(line) { continue }
            if path == nil, files.isEmpty { return nil }
            rest = lines[index...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            break
        }
        close()
        guard !files.isEmpty, files.contains(where: { !$0.whole }) || files.allSatisfy({ known.contains($0.path) }) else { return nil }
        return PhonePatch(files: files, truncated: truncated, rest: rest?.isEmpty == false ? rest : nil)
    }

    /** The highlighter's language for a path: its extension, or the name of a file known without one. */
    public static func language(_ path: String) -> String? {
        let name = (path as NSString).lastPathComponent.lowercased()
        if ["dockerfile", "makefile"].contains(name) { return name }
        let ext = (name as NSString).pathExtension
        return ext.isEmpty ? nil : ext
    }

    private static func hunk(_ line: String) -> (old: Int, new: Int)? {
        guard line.hasPrefix("@@ -") else { return nil }
        let parts = line.dropFirst(3).split(separator: " ", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[2].hasPrefix("@@"), parts[0].hasPrefix("-"), parts[1].hasPrefix("+") else { return nil }
        func count(_ range: Substring) -> Int? {
            let numbers = range.dropFirst().split(separator: ",", omittingEmptySubsequences: false)
            guard (1...2).contains(numbers.count), numbers.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) else { return nil }
            return numbers.count == 2 ? Int(numbers[1]) : 1
        }
        guard let old = count(parts[0]), let new = count(parts[1]) else { return nil }
        return (old, new)
    }

    /** `--- a/x` or `+++ b/x`: the path without its side prefix; nil for /dev/null. */
    private static func header(_ line: String) -> String? {
        var name = String(line.dropFirst(4))
        if let tab = name.firstIndex(of: "\t") { name = String(name[..<tab]) }
        if name == "/dev/null" || name.isEmpty { return nil }
        return strip(name)
    }

    private static func gitPath(_ line: String) -> String? {
        let rest = line.dropFirst("diff --git ".count)
        guard let range = rest.range(of: " b/", options: .backwards) else { return nil }
        return String(rest[range.upperBound...])
    }

    private static func strip(_ name: String) -> String {
        name.hasPrefix("a/") || name.hasPrefix("b/") ? String(name.dropFirst(2)) : name
    }

    private static func pathLike(_ line: String) -> Bool {
        !line.isEmpty && !line.hasPrefix(" ") && !line.hasPrefix("+") && !line.hasPrefix("-") && !line.contains("  ")
            && (line.contains("/") || line.contains("."))
    }

    private static func metadata(_ line: String) -> Bool {
        ["index ", "new file mode", "deleted file mode", "old mode", "new mode", "similarity index", "dissimilarity index",
         "rename from", "rename to", "copy from", "copy to", "Binary files"].contains { line.hasPrefix($0) }
    }
}
