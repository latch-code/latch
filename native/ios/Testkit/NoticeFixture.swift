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

/**
 * 标为已读 and 标为未读 on this device's record, each step's unread answer in order; and what VoiceOver says for each
 * `[from, to]` status move (`none` is the first state seen).
 */
func phoneListUndoFixture(_ input: Data) throws -> [String: Any] {
    let value = try NativeJSON.decode(input)
    var steps: [Any] = []
    for task in value["tasks"].array {
        guard let id = task["id"].string, let updated = task["updatedAt"].string else { continue }
        var seen = PhoneSeen(baseline: value["baseline"].string ?? "")
        var trace: [Any] = [seen.unread(task)]
        for step in ["read", "unread", "unread", "read", "read", "unread"] {
            let next = step == "read" ? seen.marking(id, updatedAt: updated) : seen.unmarking(id, updatedAt: updated)
            if let next { seen = next }
            trace.append([step, next != nil, seen.unread(task)])
        }
        let kept = (try? JSONEncoder().encode(seen)).flatMap(PhoneSeen.decode) == seen
        steps.append(["id": id, "trace": trace, "kept": kept])
    }
    func status(_ name: String) -> PhoneRowStatus? {
        switch name {
        case "running": .running
        case "silent": .silent
        case "waiting": .waiting
        case "stopping": .stopping
        case "failed": .failed
        case "unknown": .unknown
        case "frozen": .frozen
        case "ended": .ended(word: "已停止", unknown: 0)
        case "read": .read
        default: nil
        }
    }
    let speech: [Any] = value["moves"].array.map { move in
        let parts = move.array.compactMap(\.string)
        guard parts.count == 2, let to = status(parts[1]) else { return NSNull() }
        return PhoneStatusSpeech.words(from: status(parts[0]), to: to) ?? NSNull()
    }
    return ["seen": steps, "speech": speech]
}

/**
 * The APNs environment read from each profile (base64; padding stands for the CMS wrapper), and each background push
 * the phone would act on as a withdraw: `[route, sorted tickets, badge]`, or null when it is refused.
 */
func phonePushWithdrawFixture(_ input: Data) throws -> [String: Any] {
    let value = try NativeJSON.decode(input)
    let environments: [Any] = value["profiles"].array.map { profile in
        let bytes = profile.string.flatMap { Data(base64Encoded: $0) } ?? Data()
        return PhonePushEnvironment.profile(bytes)?.rawValue ?? NSNull()
    }
    let object = try JSONSerialization.jsonObject(with: input) as? [String: Any] ?? [:]
    let routes = Set(value["routes"].array.compactMap(\.string))
    let pushes: [Any] = (object["pushes"] as? [[String: Any]] ?? []).map { push in
        guard let withdraw = PhonePushWithdraw(push, routes: routes) else { return NSNull() }
        return [withdraw.route, withdraw.tickets.sorted(), withdraw.badgeCount ?? NSNull()] as [Any]
    }
    return ["environments": environments, "pushes": pushes]
}
