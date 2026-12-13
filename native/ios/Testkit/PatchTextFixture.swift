import Foundation
import LatchNativeCore

/** Each case's text read as a patch (`PhonePatchText`): its files with lines as `@@ …`, ` x`, `+x`, `-x`, `\x`, or null. */
func phonePatchTextFixture(_ input: Data) throws -> [String: Any] {
    let value = try NativeJSON.decode(input)
    func line(_ line: PhonePatchFile.Line) -> String {
        switch line.kind {
        case .hunk, .note: line.text
        case .context: " " + line.text
        case .add: "+" + line.text
        case .remove: "-" + line.text
        }
    }
    let cases = value["cases"].array.map { entry -> Any in
        guard let patch = PhonePatchText.parse(entry["text"].string ?? "", paths: entry["paths"].array.compactMap(\.string)) else { return NSNull() }
        return [
            "files": patch.files.map { file -> [String: Any] in
                ["path": file.path, "whole": file.whole, "lines": file.lines.map(line)]
            },
            "truncated": patch.truncated,
            "rest": patch.rest as Any? ?? NSNull(),
        ] as [String: Any]
    }
    let languages = value["languages"].array.map { PhonePatchText.language($0.string ?? "") as Any? ?? NSNull() }
    return ["cases": cases, "languages": languages]
}
