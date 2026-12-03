import Foundation

/** The OS can retain or redeliver a hint. Only a live Host response and the current decision drawer establish its target. */
public struct PhonePushHint: Equatable, Sendable {
    public let route: String
    public let ticket: String
    public let reject: Bool
    public init?(route: String, ticket: String, reject: Bool = false) {
        guard UUID(uuidString: route) != nil, LinkBytes.matches(ticket, "[0-9a-f]{32}") else { return nil }
        self.route = route; self.ticket = ticket; self.reject = reject
    }
}
public struct PhonePushTarget: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case approval
        case question
        case completed
        case failed
    }
    public let session: String
    public let id: String
    public let kind: Kind
    public var approval: Bool { kind == .approval }
    public var isSettlement: Bool { kind == .completed || kind == .failed }
    public init?(_ value: NativeJSON) {
        guard let session = value["session"].string, let id = value["id"].string,
              let rawKind = value["kind"].string, let kind = Kind(rawValue: rawKind) else { return nil }
        self.init(session: session, id: id, kind: kind)
    }
    init?(session: String, id: String, kind: Kind) {
        guard PhoneComputers.listable(session), !id.isEmpty, id.utf8.count <= 320 else { return nil }
        self.session = session; self.id = id; self.kind = kind
    }
    public func record(in detail: NativeJSON) -> NativeJSON? {
        guard detail["summary"]["id"].string == session else { return nil }
        if isSettlement { return detail["summary"] }
        return detail[approval ? "approvals" : "questions"].array.first {
            $0["id"].string == id && (!approval ? $0["state"].string == "pending" : true)
        }
    }
}
