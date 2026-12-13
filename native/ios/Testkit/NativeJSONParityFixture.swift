import Foundation
@testable import LatchNativeCore

/**
 * The single-pass reader against `JSONDecoder` with `NativeJSON.init(from:)`: on bounds, edge spellings, generated
 * documents and corrupted copies of them, it returns that decoder's value or hands the input over, and its size bound
 * holds for `stored()`.
 */
func nativeJSONParityFixture() throws -> [String: Any] {
    var random = ParityRandom(seed: 0x5EED_1A7C)
    var named: [(String, Data)] = []
    func add(_ name: String, _ text: String) { named.append((name, Data(text.utf8))) }
    func nest(_ depth: Int, open: String, close: String, leaf: String = "1") -> String {
        String(repeating: open, count: depth) + leaf + String(repeating: close, count: depth)
    }
    func object(_ count: Int, key: (Int) -> String = { "k\($0)" }) -> String {
        "{" + (0..<count).map { "\"\(key($0))\":\($0)" }.joined(separator: ",") + "}"
    }
    add("depth48Array", nest(48, open: "[", close: "]"))
    add("depth49Array", nest(49, open: "[", close: "]"))
    add("depth48Object", nest(48, open: "{\"a\":", close: "}"))
    add("depth49Object", nest(49, open: "{\"a\":", close: "}"))
    add("keys512", object(512))
    add("keys513", object(513))
    add("key256", "{\"" + String(repeating: "é", count: 128) + "\":1}")
    add("key257", "{\"" + String(repeating: "é", count: 128) + "a\":1}")
    add("array10000", "[" + Array(repeating: "0", count: 10_000).joined(separator: ",") + "]")
    add("array10001", "[" + Array(repeating: "0", count: 10_001).joined(separator: ",") + "]")
    add("maxInteger", "[9007199254740991,-9007199254740991]")
    add("pastInteger", "[9007199254740992]")
    add("pastIntegerFraction", "[9007199254740991.5]")
    add("overflow", "[1e400]")
    add("underflow", "[1e-400]")
    add("subnormal", "[5e-324]")
    add("zeros", "[0,-0,0.0,-0.0,0e5,0E-5]")
    add("spellings", "[1E2,1e+2,1e-2,0.5,-0.25,123.456e1,1e05]")
    add("badNumbers", "[01]")
    add("plusNumber", "[+1]")
    add("barePoint", "[1.]")
    add("boolAndNumber", "[true,false,1,0,null]")
    add("escapes", #"["\"\\\/\b\f\n\r\tAé中\u0000"]"#)
    add("surrogatePair", #"["😀"]"#)
    add("loneHigh", #"["\ud83d"]"#)
    add("loneLow", #"["\ude00"]"#)
    add("highThenLetter", #"["\ud83dA"]"#)
    add("rawControl", "[\"a\u{1}b\"]")
    add("duplicateKeys", #"{"a":1,"a":2}"#)
    add("equivalentKeys", "{\"\u{e9}\":1,\"e\u{301}\":2}")
    add("topScalar", "\"just text\"")
    add("trailing", "[1] x")
    add("whitespace", " \t\n\r[ 1 , {\"a\" : [ ] } ]\r\n")
    add("formFeedSpace", "\u{c}[1]")
    add("empty", "")
    named.append(("bom", Data([0xEF, 0xBB, 0xBF]) + Data("[1]".utf8)))
    named.append(("invalidUTF8", Data([0x5B, 0x22, 0xFF, 0x22, 0x5D])))
    named.append(("surrogateUTF8", Data([0x5B, 0x22, 0xED, 0xA0, 0x80, 0x22, 0x5D])))
    named.append(("utf16", Data("[1]".utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] })))
    let longString = "\"" + String(repeating: "a", count: NativeJSON.maximumBytes - 2) + "\""
    add("stringAtLimit", longString)
    add("overLimit", "[" + longString + "]")

    let documents = 4000
    var generated: [Data] = []
    for _ in 0..<documents {
        var text = ""
        random.document(&text, depth: 0)
        generated.append(Data(text.utf8))
    }
    for _ in 0..<documents {
        var bytes = [UInt8](generated[random.below(generated.count)])
        for _ in 0...random.below(3) where !bytes.isEmpty {
            let at = random.below(bytes.count)
            switch random.below(3) {
            case 0: bytes[at] = UInt8(random.below(256))
            case 1: bytes.remove(at: at)
            default:
                let marks = Array("\"\\{}[],:-.eE0u".utf8)
                bytes.insert(marks[random.below(marks.count)], at: at)
            }
        }
        generated.append(Data(bytes))
    }

    // Every short number-like token, every byte after a backslash, and every \u escape alone or after a high surrogate.
    var exhaustive: [(String, Data)] = []
    let alphabet = Array("019-+.eE".utf8)
    func tokens(_ length: Int, _ prefix: [UInt8]) {
        guard prefix.count < length else { exhaustive.append(("token " + String(decoding: prefix, as: UTF8.self), Data([0x5B] + prefix + [0x5D]))); return }
        for byte in alphabet { tokens(length, prefix + [byte]) }
    }
    for length in 1...6 { tokens(length, []) }
    for byte in 0...255 { exhaustive.append(("escape \(byte)", Data([0x5B, 0x22, 0x5C, UInt8(byte), 0x22, 0x5D]))) }
    for unit in 0...0xFFFF {
        exhaustive.append(("unit \(unit)", Data(String(format: "[\"\\u%04x\"]", unit).utf8)))
        if unit % 97 == 0 || (0xDC00...0xDC03).contains(unit) || unit == 0xDFFF {
            exhaustive.append(("pair \(unit)", Data(String(format: "[\"\\ud83d\\u%04X\"]", unit).utf8)))
        }
    }

    var fast = 0, handedOver = 0, mismatches: [String] = [], boundViolations: [String] = []
    var outcomes: [String: String] = [:]
    func check(_ name: String, _ data: Data, record: Bool = true) {
        let oracle = data.count <= NativeJSON.maximumBytes ? try? JSONDecoder().decode(NativeJSON.self, from: data) : nil
        let decoded = try? NativeJSON.decode(data)
        let read = data.count <= NativeJSON.maximumBytes ? NativeJSONReader.read(data) : nil
        if let read {
            fast += 1
            if !parityEqual(read.value, oracle) { mismatches.append(name) }
            if let stored = try? read.value.stored(), stored.count > read.storedBound { boundViolations.append(name) }
        } else { handedOver += 1 }
        if !parityEqual(decoded, oracle) { mismatches.append(name + " (decode)") }
        if record { outcomes[name] = (read != nil ? "read" : "decoder") + "/" + (oracle != nil ? "accepted" : "rejected") }
    }
    for (name, data) in named { check(name, data) }
    for (index, data) in generated.enumerated() { check("generated-\(index)", data) }
    for (name, data) in exhaustive { check(name, data, record: false) }
    let namedOutcomes = Dictionary(uniqueKeysWithValues: named.map { ($0.0, outcomes[$0.0] ?? "") })
    let validGenerated = generated.prefix(documents).indices.filter { outcomes["generated-\($0)"]?.hasSuffix("accepted") == true }
    let readGenerated = validGenerated.filter { outcomes["generated-\($0)"]?.hasPrefix("read") == true }
    return ["named": namedOutcomes, "mismatches": Array(mismatches.prefix(10)), "boundViolations": Array(boundViolations.prefix(10)),
        "cases": named.count + generated.count + exhaustive.count, "read": fast, "handedOver": handedOver,
        "validGenerated": validGenerated.count, "readGenerated": readGenerated.count]
}

/** Equal values with byte-equal sorted spellings: Swift's String equality alone would equate canonically equal text and -0 with 0. */
private func parityEqual(_ left: NativeJSON?, _ right: NativeJSON?) -> Bool {
    guard let left, let right else { return left == nil && right == nil }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return left == right && (try? encoder.encode(left)) == (try? encoder.encode(right))
}

/** Deterministic documents in the spellings a Host or another encoder may send. */
private struct ParityRandom {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state ^= state << 13; state ^= state >> 7; state ^= state << 17; return state
    }
    mutating func below(_ bound: Int) -> Int { Int(next() % UInt64(bound)) }
    mutating func space(_ text: inout String) {
        if below(4) == 0 { text += [" ", "\t", "\n", "\r", "  "][below(5)] }
    }
    mutating func document(_ text: inout String, depth: Int) {
        space(&text)
        switch depth > 5 ? below(4) : below(7) {
        case 0: text += ["true", "false", "null"][below(3)]
        case 1, 2: number(&text)
        case 3: string(&text)
        case 4, 5:
            text += "{"
            for index in 0..<below(6) {
                if index > 0 { text += "," }
                space(&text); string(&text); space(&text); text += ":"; document(&text, depth: depth + 1)
            }
            space(&text); text += "}"
        default:
            text += "["
            for index in 0..<below(6) {
                if index > 0 { text += "," }
                document(&text, depth: depth + 1)
            }
            space(&text); text += "]"
        }
        space(&text)
    }
    mutating func number(_ text: inout String) {
        if below(3) == 0 { text += "-" }
        switch below(5) {
        case 0: text += String(next() % 10_000_000_000_000_000)
        case 1: text += String(below(1000))
        case 2:
            let value = Double(bitPattern: next())
            text += value.isFinite ? String(abs(value)) : "0"
        default:
            text += below(4) == 0 ? "0" : String(1 + below(999_999))
            if below(2) == 0 { text += "." + String(below(1_000_000_000)) }
            if below(2) == 0 { text += ["e", "E"][below(2)] + ["", "+", "-"][below(3)] + String(below(40)) }
        }
    }
    mutating func string(_ text: inout String) {
        let pool: [String] = ["a", "Z", "0", " ", "/", "\"", "\\", "\u{7f}", "é", "中", "😀", "e\u{301}", "\u{2028}", "\u{1}", "\n", "\t"]
        text += "\""
        for _ in 0..<below(12) {
            let character = pool[below(pool.count)]
            if below(5) == 0 {
                for unit in character.utf16 { text += "\\u" + String(format: below(2) == 0 ? "%04x" : "%04X", UInt32(unit)) }
                continue
            }
            switch character {
            case "\"": text += "\\\""
            case "\\": text += "\\\\"
            case "/": text += below(2) == 0 ? "\\/" : "/"
            case "\n": text += "\\n"
            case "\t": text += "\\t"
            case "\u{1}": text += "\\u0001"
            default: text += character
            }
        }
        text += "\""
    }
}
