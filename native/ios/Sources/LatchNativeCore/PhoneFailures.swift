import Foundation

/**
 * How a failed action is told. Trust, identity, storage and results not yet known stop the person with an alert: each
 * needs a decision or a step on the Mac. Everything else is a passing notice; one the caller can safely ask again (a read,
 * or a request that sets a value) offers 重试 when the failure was the connection or a busy Host, never for a write
 * whose result is unknown.
 */
public enum PhoneFailureShown: Equatable, Sendable {
    case alert
    case notice(retry: Bool)
}

public enum PhoneFailures {
    public static func shown(_ failure: Error, retryable: Bool) -> PhoneFailureShown {
        guard let known = failure as? NativeFailure else { return .notice(retry: retryable) }
        switch known {
        case .invalidRecord, .identityMismatch, .revoked, .storageUnavailable, .forbidden, .contextChanged, .notVerified,
             .resultUnknown, .sessionLost, .terminalOpen:
            return .alert
        // Pending approvals answered on the Mac make room again, so a read is worth retrying.
        case .unavailable, .busy, .eventOverflow, .tooLarge:
            return .notice(retry: retryable)
        case .unsupported, .changedElsewhere, .notStoppable, .declined, .expired:
            return .notice(retry: false)
        }
    }

    public static func words(_ failure: Error) -> String {
        (failure as? NativeFailure)?.errorDescription ?? "暂时无法完成，请稍后重试。"
    }
}
