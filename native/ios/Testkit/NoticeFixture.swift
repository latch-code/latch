import Foundation
import LatchNativeCore

/**
 * How each failure is told (`PhoneFailures.shown`), asked once for a call that can safely ask again and once for one that
 * cannot. A name that is not a `NativeFailure` stands for any other error.
 */
func phoneFailuresFixture(_ input: Data) throws -> [String: Any] {
    struct Other: Error {}
    func told(_ shown: PhoneFailureShown) -> String {
        switch shown {
        case .alert: "alert"
        case let .notice(retry): retry ? "retry" : "notice"
        }
    }
    var shown: [String: [String]] = [:]
    for name in try NativeJSON.decode(input)["failures"].array.compactMap(\.string) {
        let failure: Error = NativeFailure(rawValue: name) ?? Other()
        shown[name] = [told(PhoneFailures.shown(failure, retryable: true)), told(PhoneFailures.shown(failure, retryable: false))]
    }
    return ["shown": shown]
}
