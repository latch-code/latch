import Foundation

/** One read-only page from the caller's projected session. No page is a complete task or an applied cursor. */
public struct NativeTranscriptPage: Sendable {
    /** Why the latest message is shown on its own: the session's live state is too large, or its detail cannot be read. */
    public enum Reason: Sendable { case large, unreadable }
    public let reason: Reason
    public let sessionId: String
    public let revision: UInt64
    public let index: Int
    public let count: Int
    public let details: Bool
    public let part: Int
    public let parts: Int
    public let version: String?
    public let role: String
    public let escaped: Bool
    public let text: String

    public init(_ value: NativeJSON, session: String, instance: String, reason: Reason = .large) throws {
        guard value["bodyFormat"].string == "transcript-v1",
              value["sessionId"].string?.utf8.elementsEqual(session.utf8) == true,
              value["instanceId"].string?.utf8.elementsEqual(instance.utf8) == true,
              let revision = value["revision"].integer, let count = value["count"].integer,
              let part = value["part"].integer, let parts = value["parts"].integer, part < parts,
              let role = value["role"].string, role.utf8.count <= 64,
              let field = value["fields"].string, ["text", "details"].contains(field),
              let text = value["text"].string else { throw NativeFailure.invalidRecord }
        let escaped = value["encoding"].string == "json-string"
        guard escaped || value["encoding"] == .null, text.utf16.count <= (escaped ? 72_008 : 12_001) else { throw NativeFailure.invalidRecord }
        let index: Int
        if value["index"] == .number(-1), role == "state" { index = -1 }
        else if let i = value["index"].integer, i < count, role != "state" { index = Int(i) }
        else { throw NativeFailure.invalidRecord }
        let version = value["version"].string
        guard parts > 1 ? LinkBytes.matches(version ?? "", "[a-f0-9]{64}") : value["version"] == .null else { throw NativeFailure.invalidRecord }
        self.reason = reason; self.sessionId = session; self.revision = revision; self.count = Int(count); self.index = index
        self.part = Int(part); self.parts = Int(parts); self.version = version
        self.details = field == "details"; self.role = role; self.text = text; self.escaped = escaped
    }
}
