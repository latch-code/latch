import Foundation

/** The OS can retain or redeliver a hint. Only a live Host response and the current decision drawer establish its target. */
public struct PhonePushHint: Equatable, Sendable {
    /**
     * What the person did on the notification or the Live Activity: tapped it (`view`), or chose 核对并批准 or 核对并拒绝.
     * Only a choice marks that button on the approval; none of them decides anything.
     */
    public enum Intent: String, Equatable, Sendable {
        case view, approve, reject
        /** The last part of a `latch://pending/<route>/<ticket>/…` link. `review` is also what an older Live Activity sent for 核对并批准. */
        public var pathComponent: String {
            switch self {
            case .view: "review"
            case .approve: "approve"
            case .reject: "reject"
            }
        }
        public init?(pathComponent: String) {
            switch pathComponent {
            case "review": self = .view
            case "approve": self = .approve
            case "reject": self = .reject
            default: return nil
            }
        }
        /** A notification's own action, by the identifiers the App registers; the body's default action is a plain view. */
        public init(notificationAction identifier: String) {
            switch identifier {
            case Self.approveAction: self = .approve
            case Self.rejectAction: self = .reject
            default: self = .view
            }
        }
        public static let approveAction = "latch.review-approval"
        public static let rejectAction = "latch.review-rejection"
    }
    public let route: String
    public let ticket: String
    public let intent: Intent
    public var reject: Bool { intent == .reject }
    public init?(route: String, ticket: String, intent: Intent = .view) {
        guard UUID(uuidString: route) != nil, LinkBytes.matches(ticket, "[0-9a-f]{32}") else { return nil }
        self.route = route; self.ticket = ticket; self.intent = intent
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

/**
 * Foreground presentation policy for `UNUserNotificationCenterDelegate.willPresent`.
 * In-app notices stay silent (system sound is reserved for background and Lock Screen alerts):
 * - APNs alerts for the currently active computer are suppressed only while its live transport is ready AND its content
 *   window is open with a confirmed private snapshot (so locked private sessions or reconnecting windows never miss alerts).
 * - Local notices (other-computer foreground alerts, or 30 s background-grace alerts delivered as the App returns to front)
 *   and APNs for other/offline/locked computers show visually as a silent banner/list entry.
 */
public enum PhoneForegroundNoticePresentation: Equatable, Sendable {
    case suppress
    case silentBanner

    public static func decide(
        isRemotePush: Bool,
        pushRoute: String?,
        activeForegroundRoute: String?,
        transportReady: Bool,
        privateContentVisible: Bool
    ) -> Self {
        if isRemotePush,
           transportReady,
           privateContentVisible,
           let pushRoute,
           let activeForegroundRoute,
           pushRoute == activeForegroundRoute {
            return .suppress
        }
        return .silentBanner
    }
}
