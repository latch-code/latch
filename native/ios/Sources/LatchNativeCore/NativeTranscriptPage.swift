import Foundation

/** One page of one field of a message from the caller's projected session. No page is a complete task or an applied cursor. */
public struct NativeTranscriptPage: Sendable {
    /** What a page reads: the message text, one of its long strings, or the rest of the record as stored. */
    public enum Field: String, Sendable, CaseIterable { case text, reasoning, input, output, details }
    /** UTF-16 units the phone asks for per page: the Host's largest page (`pageUnits`), so a long field takes few reads. */
    public static let pageUnits = 96_000
    /** A page ends on a scalar boundary, one unit past its size at most; its escaped form writes each unit as `\uXXXX`. */
    static let textUnits = pageUnits + 1, escapedUnits = textUnits * 6 + 2
    public let sessionId: String
    public let revision: UInt64
    public let index: Int
    public let count: Int
    public let messageId: String
    public let field: Field
    public let part: Int
    public let parts: Int
    public let version: String?
    public let role: String
    public let escaped: Bool
    public let text: String

    public init(_ value: NativeJSON, session: String, instance: String) throws {
        guard value["bodyFormat"].string == "transcript-v1",
              value["sessionId"].string?.utf8.elementsEqual(session.utf8) == true,
              value["instanceId"].string?.utf8.elementsEqual(instance.utf8) == true,
              let revision = value["revision"].integer, let count = value["count"].integer,
              let index = value["index"].integer, index < count,
              let messageId = value["messageId"].string, !messageId.isEmpty, messageId.utf16.count <= 1_024,
              let part = value["part"].integer, let parts = value["parts"].integer, part < parts,
              let role = value["role"].string, role.utf8.count <= 64, role != "state",
              let field = value["fields"].string.flatMap(Field.init(rawValue:)),
              let text = value["text"].string else { throw NativeFailure.invalidRecord }
        let escaped = value["encoding"].string == "json-string"
        guard escaped || value["encoding"] == .null, text.utf16.count <= (escaped ? Self.escapedUnits : Self.textUnits) else { throw NativeFailure.invalidRecord }
        let version = value["version"].string
        guard parts > 1 ? LinkBytes.matches(version ?? "", "[a-f0-9]{64}") : value["version"] == .null else { throw NativeFailure.invalidRecord }
        self.sessionId = session; self.revision = revision; self.count = Int(count); self.index = Int(index)
        self.messageId = messageId; self.part = Int(part); self.parts = Int(parts); self.version = version
        self.field = field; self.role = role; self.text = text; self.escaped = escaped
    }

    /** The fields a clipped message offers in full, in reading order. */
    public static func fields(of message: NativeJSON) -> [Field] {
        let clipped = Set(message["clipped"].array.compactMap { $0.string })
        return Field.allCases.filter { clipped.contains($0.rawValue) }
    }
}
