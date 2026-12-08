import Foundation
import LatchNativeCore

/** `LinkBytes.matches` against a regular-expression search of the whole string, for each pattern and value given. */
func linkMatchesFixture(_ input: Data) throws -> [String: Any] {
    let request = try NativeJSON.decode(input)
    let patterns = request["patterns"].array.compactMap(\.string), values = request["values"].array.compactMap(\.string)
    var checked = 0, matched = 0, mismatches: [String] = []
    for _ in 0..<2 {
        for pattern in patterns {
            for value in values {
                let expected = value.utf8.allSatisfy { $0 < 128 }
                    && value.range(of: pattern, options: .regularExpression) == value.startIndex..<value.endIndex
                let actual = LinkBytes.matches(value, pattern)
                if actual != expected { mismatches.append("\(pattern) \(value.debugDescription)") }
                checked += 1; matched += actual ? 1 : 0
            }
        }
    }
    return ["checked": checked, "matched": matched, "mismatches": Array(mismatches.prefix(10))]
}
