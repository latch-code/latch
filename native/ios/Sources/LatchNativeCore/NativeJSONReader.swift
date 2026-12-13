import Foundation

/**
 * One pass over wire JSON into `NativeJSON`, under the bounds `NativeJSON.init(from:)` applies. Input it cannot vouch
 * for returns nil, and the caller decodes it with `JSONDecoder` instead: a bound reached, a duplicate key, an unpaired
 * surrogate escape, invalid UTF-8, a number at or past the limits, or anything outside plain JSON. Every value it
 * returns is therefore the one `JSONDecoder` would, and every rejection is still `JSONDecoder`'s.
 */
struct NativeJSONReader {
    private let bytes: UnsafeRawBufferPointer
    private var index = 0
    /** How many bytes `stored()` can add over the input: only a fraction or exponent spelling can come back longer. */
    private var growth = 0

    private init(_ bytes: UnsafeRawBufferPointer) { self.bytes = bytes }

    /** The value and an upper bound on the size of its `stored()` spelling, or nil to decode with `JSONDecoder`. */
    static func read(_ data: Data) -> (value: NativeJSON, storedBound: Int)? {
        data.withUnsafeBytes { buffer -> (value: NativeJSON, storedBound: Int)? in
            var reader = NativeJSONReader(buffer)
            guard let value = reader.value(depth: 0) else { return nil }
            reader.skipSpace()
            guard reader.index == buffer.count else { return nil }
            return (value, buffer.count + reader.growth)
        }
    }

    private static let quote = UInt8(ascii: "\""), backslash = UInt8(ascii: "\\"), comma = UInt8(ascii: ",")
    private static let maximumDepth = 48, maximumArray = 10_000, maximumKeyBytes = 256
    /** `JSONEncoder` spells a finite Double in at most 24 bytes, e.g. -2.2250738585072014e-308. */
    private static let longestNumber = 24

    private mutating func skipSpace() {
        while index < bytes.count {
            switch bytes[index] {
            case 0x20, 0x09, 0x0A, 0x0D: index += 1
            default: return
            }
        }
    }

    private mutating func value(depth: Int) -> NativeJSON? {
        guard depth <= Self.maximumDepth else { return nil }
        skipSpace()
        guard index < bytes.count else { return nil }
        switch bytes[index] {
        case UInt8(ascii: "{"): return object(depth: depth)
        case UInt8(ascii: "["): return array(depth: depth)
        case Self.quote: return string().map(NativeJSON.string)
        case UInt8(ascii: "t"): return literal("true", .bool(true))
        case UInt8(ascii: "f"): return literal("false", .bool(false))
        case UInt8(ascii: "n"): return literal("null", .null)
        default: return number()
        }
    }

    private mutating func literal(_ word: StaticString, _ result: NativeJSON) -> NativeJSON? {
        let count = word.utf8CodeUnitCount
        guard bytes.count - index >= count else { return nil }
        for offset in 0..<count where bytes[index + offset] != word.utf8Start[offset] { return nil }
        index += count
        return result
    }

    /** True after `,` (more follows), false after `close`, nil on anything else. */
    private mutating func separator(_ close: UInt8) -> Bool? {
        skipSpace()
        guard index < bytes.count else { return nil }
        let byte = bytes[index]
        guard byte == Self.comma || byte == close else { return nil }
        index += 1
        return byte == Self.comma
    }

    private mutating func object(depth: Int) -> NativeJSON? {
        index += 1
        var fields: [String: NativeJSON] = [:]
        skipSpace()
        if index < bytes.count, bytes[index] == UInt8(ascii: "}") { index += 1; return .object(fields) }
        while true {
            skipSpace()
            guard index < bytes.count, bytes[index] == Self.quote, let key = string(), key.utf8.count <= Self.maximumKeyBytes else { return nil }
            skipSpace()
            guard index < bytes.count, bytes[index] == UInt8(ascii: ":") else { return nil }
            index += 1
            // A repeated key, canonically equal ones included, is left to JSONDecoder's own choice of value.
            guard let item = value(depth: depth + 1), fields.updateValue(item, forKey: key) == nil,
                  fields.count <= NativeJSON.maximumKeys, let more = separator(UInt8(ascii: "}")) else { return nil }
            if !more { return .object(fields) }
        }
    }

    private mutating func array(depth: Int) -> NativeJSON? {
        index += 1
        var items: [NativeJSON] = []
        skipSpace()
        if index < bytes.count, bytes[index] == UInt8(ascii: "]") { index += 1; return .array(items) }
        while true {
            guard let item = value(depth: depth + 1) else { return nil }
            items.append(item)
            guard items.count <= Self.maximumArray, let more = separator(UInt8(ascii: "]")) else { return nil }
            if !more { return .array(items) }
        }
    }

    private mutating func string() -> String? {
        index += 1
        let start = index
        while index < bytes.count {
            let byte = bytes[index]
            if byte == Self.quote {
                index += 1
                return Self.text(UnsafeRawBufferPointer(rebasing: bytes[start..<(index - 1)]))
            }
            if byte == Self.backslash { return escaped(from: start) }
            guard byte >= 0x20 else { return nil }
            index += 1
        }
        return nil
    }

    private mutating func escaped(from start: Int) -> String? {
        var scratch = [UInt8](UnsafeRawBufferPointer(rebasing: bytes[start..<index]))
        while index < bytes.count {
            let byte = bytes[index]
            if byte == Self.quote {
                index += 1
                return scratch.withUnsafeBytes { Self.text($0) }
            }
            guard byte >= 0x20 else { return nil }
            guard byte == Self.backslash else { scratch.append(byte); index += 1; continue }
            guard index + 1 < bytes.count else { return nil }
            index += 2
            switch bytes[index - 1] {
            case Self.quote: scratch.append(0x22)
            case Self.backslash: scratch.append(0x5C)
            case UInt8(ascii: "/"): scratch.append(0x2F)
            case UInt8(ascii: "b"): scratch.append(0x08)
            case UInt8(ascii: "f"): scratch.append(0x0C)
            case UInt8(ascii: "n"): scratch.append(0x0A)
            case UInt8(ascii: "r"): scratch.append(0x0D)
            case UInt8(ascii: "t"): scratch.append(0x09)
            case UInt8(ascii: "u"):
                guard var scalar = hex() else { return nil }
                if (0xD800...0xDBFF).contains(scalar) {
                    guard bytes.count - index >= 6, bytes[index] == Self.backslash, bytes[index + 1] == UInt8(ascii: "u") else { return nil }
                    index += 2
                    guard let low = hex(), (0xDC00...0xDFFF).contains(low) else { return nil }
                    scalar = 0x10000 + ((scalar - 0xD800) << 10) + (low - 0xDC00)
                } else if (0xDC00...0xDFFF).contains(scalar) { return nil }
                Self.append(scalar, to: &scratch)
            default: return nil
            }
        }
        return nil
    }

    private mutating func hex() -> UInt32? {
        guard bytes.count - index >= 4 else { return nil }
        var result: UInt32 = 0
        for _ in 0..<4 {
            let byte = bytes[index]
            let digit: UInt8
            switch byte {
            case 0x30...0x39: digit = byte - 0x30
            case 0x41...0x46: digit = byte - 0x37
            case 0x61...0x66: digit = byte - 0x57
            default: return nil
            }
            result = result << 4 | UInt32(digit); index += 1
        }
        return result
    }

    private static func append(_ scalar: UInt32, to output: inout [UInt8]) {
        switch scalar {
        case 0..<0x80: output.append(UInt8(scalar))
        case 0x80..<0x800: output.append(contentsOf: [UInt8(0xC0 | scalar >> 6), UInt8(0x80 | scalar & 0x3F)])
        case 0x800..<0x10000:
            output.append(contentsOf: [UInt8(0xE0 | scalar >> 12), UInt8(0x80 | scalar >> 6 & 0x3F), UInt8(0x80 | scalar & 0x3F)])
        default:
            output.append(contentsOf: [UInt8(0xF0 | scalar >> 18), UInt8(0x80 | scalar >> 12 & 0x3F),
                UInt8(0x80 | scalar >> 6 & 0x3F), UInt8(0x80 | scalar & 0x3F)])
        }
    }

    /** UTF-8 exactly as sent: decoding repairs invalid input, so anything repaired fails the byte comparison. */
    private static func text(_ raw: UnsafeRawBufferPointer) -> String? {
        guard raw.count <= NativeJSON.maximumStringBytes else { return nil }
        guard let base = raw.baseAddress, !raw.isEmpty else { return "" }
        var ascii = true
        for byte in raw where byte >= 0x80 { ascii = false; break }
        let text = String(decoding: raw, as: UTF8.self)
        if ascii { return text }
        guard text.utf8.count == raw.count else { return nil }
        let same = text.utf8.withContiguousStorageIfAvailable { memcmp($0.baseAddress!, base, raw.count) == 0 }
            ?? text.utf8.elementsEqual(raw)
        return same ? text : nil
    }

    private mutating func digits() -> Bool {
        let start = index
        while index < bytes.count, (0x30...0x39).contains(bytes[index]) { index += 1 }
        return index > start
    }

    private mutating func number() -> NativeJSON? {
        let start = index
        let negative = bytes[index] == UInt8(ascii: "-")
        if negative { index += 1 }
        guard index < bytes.count else { return nil }
        let integerStart = index
        if bytes[index] == UInt8(ascii: "0") { index += 1 }
        else if (0x31...0x39).contains(bytes[index]) { _ = digits() }
        else { return nil }
        let integerEnd = index
        var integral = true, nonzero = false
        for offset in integerStart..<integerEnd where bytes[offset] != 0x30 { nonzero = true; break }
        if index < bytes.count, bytes[index] == UInt8(ascii: ".") {
            integral = false; index += 1
            let fraction = index
            guard digits() else { return nil }
            if !nonzero { for offset in fraction..<index where bytes[offset] != 0x30 { nonzero = true; break } }
        }
        if index < bytes.count, bytes[index] | 0x20 == UInt8(ascii: "e") {
            // JSONDecoder refuses some exponents on a zero (0e5 and -0.0e1, but not 0e+5 or 0.0e1): those are its to judge.
            guard nonzero else { return nil }
            integral = false; index += 1
            if index < bytes.count, bytes[index] == UInt8(ascii: "+") || bytes[index] == UInt8(ascii: "-") { index += 1 }
            guard digits() else { return nil }
        }
        if integral {
            // At most 16 digits: 2^53 - 1 has 16, and anything longer is past the bound JSONDecoder's reading enforces.
            guard integerEnd - integerStart <= 16 else { return nil }
            var magnitude: UInt64 = 0
            for offset in integerStart..<integerEnd { magnitude = magnitude * 10 + UInt64(bytes[offset] - 0x30) }
            guard magnitude <= LinkBytes.maximumInteger else { return nil }
            return .number(negative ? -Double(magnitude) : Double(magnitude))
        }
        let spelling = String(decoding: UnsafeRawBufferPointer(rebasing: bytes[start..<index]), as: UTF8.self)
        // Overflow, and a nonzero spelling that reads as zero or subnormal, are left to JSONDecoder.
        guard let parsed = Double(spelling), parsed.isFinite, abs(parsed) <= Double(LinkBytes.maximumInteger),
              parsed.isNormal || (parsed == 0 && !nonzero) else { return nil }
        growth += max(0, Self.longestNumber - (index - start))
        return .number(parsed)
    }
}
