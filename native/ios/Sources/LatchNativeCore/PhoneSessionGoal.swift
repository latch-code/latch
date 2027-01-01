import Foundation

/** The goal a Harness keeps for the session, as the Host last reported it. Changing it is sending the Harness's own command. */
public struct PhoneSessionGoal: Equatable, Sendable {
    public enum Status: String, Sendable { case active, paused, blocked, limited, complete }
    public enum Kind: String, Sendable { case pause, resume, clear }
    public struct Action: Equatable, Sendable, Identifiable {
        public let kind: Kind
        /** The exact words the person's press sends. */
        public let command: String
        public var id: Kind { kind }
    }

    public let objective: String
    public let status: Status
    public let reason: String?
    public let actions: [Action]
    /** The objective on one line. */
    public var line: String { objective.split(whereSeparator: \.isWhitespace).joined(separator: " ") }

    public init?(_ goal: NativeJSON) {
        guard let objective = goal["objective"].string?.trimmingCharacters(in: .whitespacesAndNewlines), !objective.isEmpty,
              let status = goal["status"].string.flatMap(Status.init(rawValue:)) else { return nil }
        self.objective = objective
        self.status = status
        let reason = goal["reason"].string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.reason = reason.isEmpty ? nil : reason
        let offered: [Kind] = switch status {
        case .active: [.pause, .clear]
        case .paused, .blocked, .limited: [.resume, .clear]
        case .complete: [.clear]
        }
        actions = offered.compactMap { kind in
            // Only a slash command goes out under the person's name, whatever the Harness put there.
            guard let command = goal["commands"][kind.rawValue].string, command.hasPrefix("/"), command.count <= 200,
                  !command.contains(where: \.isNewline) else { return nil }
            return Action(kind: kind, command: command)
        }
    }

    /** The one way it goes out: into the run when there is one, where the Host queues what has to wait. */
    public static func followUp(_ summary: NativeJSON) -> PhoneFollowUp { PhoneSessionMenu.active(summary) ? .steer : .send }
}
