import Foundation

/**
 * What the latest turn offers once it went wrong, beside the reason and in the web's order (`failureStep`, `RunEndNote` and
 * `canPickUp`): at most one way on of the failure's own, then what sends again.
 */
public struct PhoneNextSteps: Equatable, Sendable {
    public enum Again: String, Sendable { case pickUp = "继续", retry = "重试", generate = "继续生成" }
    public enum Step: Equatable, Sendable {
        /** Opens the session's models, where another account's stand as well. */
        case model(otherAccount: Bool)
        /** Opens the draft of a fork up to the turn's last message. */
        case newSession
        /** Sends `message` as the person's own; `at` (`Message.resetsAt`): the Host sends it then. */
        case send(Again, PhoneRetry, at: String?)
    }
    public let steps: [Step]
    /** The failed note they stand under; nil under the words that say how the run ended. */
    public let note: String?

    public static let pickUpPrompt = "接着做刚才被打断的这一轮。先核对已经做完的部分，再做剩下的，不要重复已经做过的操作。"
    /** `CONTINUATION_PROMPT` in the protocol. */
    public static let generatePrompt = "请紧接上一条输出截断处继续完成，不要重复已经输出的内容。"
    /** The longest wait the Host takes (`PromptQueueItem.sendAt`). */
    private static let longestWait: TimeInterval = 8 * 86_400

    /** The button's words; those of a waiting one begin with its time. */
    public static func words(_ step: Step, now: Date) -> String {
        switch step {
        case let .model(otherAccount): otherAccount ? "换账号" : "换个模型"
        case .newSession: "在新会话中继续"
        case let .send(again, _, at): (PhoneTime.parse(at.map(NativeJSON.string) ?? .null).map { PhoneTime.due($0, now: now) + " " } ?? "") + again.rawValue
        }
    }
    /** What can still be pressed: a waiting one goes once its time has come. */
    public func open(now: Date) -> [Step] {
        steps.filter { step in
            guard case let .send(_, _, at?) = step else { return true }
            return PhoneTime.parse(.string(at)).map { $0 > now } == true
        }
    }

    /** What the offer depends on besides the turn itself. */
    public struct Context: Sendable {
        let detail: NativeJSON, catalog: NativeJSON, end: PhoneRunEnd?, now: Date
        public init(detail: NativeJSON, catalog: NativeJSON, end: PhoneRunEnd?, now: Date) {
            self.detail = detail; self.catalog = catalog; self.end = end; self.now = now
        }
    }

    // `failureAction.ts`. What only the settings of a computer can mend offers 重试 here, as on a device without them.
    private static let otherModel: Set<String> = ["model-unavailable", "model-route-unavailable", "model-route-changed", "model-vision-unsupported",
        "attachments-unsupported", "effort-unavailable", "chat-tools-disabled", "http-404"]
    private static let otherSession: Set<String> = ["context-full", "harness-session-lost", "permission-drift", "project-config-changed", "l3-confirmation-missing"]
    private static let elsewhere: Set<String> = ["workspace-changed", "session-read-only", "agent-deleted"]

    /** Nil for a turn that did not fail. `retry`: what sends the turn again, nil where this phone may not. */
    static func of(_ turn: PhoneTurn, retry: PhoneRetry?, canFork: Bool, in context: Context) -> Self? {
        let detail = context.detail, summary = detail["summary"]
        let pickUp = retry != nil && gotSomewhere(turn, summary) ? Step.send(.pickUp, PhoneRetry(prompt: pickUpPrompt, warning: nil), at: nil) : nil
        let again = [pickUp, retry.map { .send(.retry, $0, at: nil) }].compactMap { $0 }
        let newSession: [Step] = canFork ? [.newSession] : []
        switch context.end?.way {
        case .resend: return Self(steps: again + newSession, note: nil)
        case .signIn: return Self(steps: again.suffix(1), note: nil)
        case .newSession: return Self(steps: newSession, note: nil)
        case nil: break
        }
        guard let failed = turn.replies.last(where: { $0["role"].string == "system" && $0["state"].string == "failed" }) else {
            return outcome(summary) == "failed" ? Self(steps: again, note: nil) : nil
        }
        let code = failed["errorCode"].string ?? "", note = failed["id"].string
        if elsewhere.contains(code) { return Self(steps: [], note: note) }
        if otherSession.contains(code), canFork { return Self(steps: newSession, note: note) }
        if otherModel.contains(code), retry != nil, choosesModel(detail, catalog: context.catalog) { return Self(steps: [.model(otherAccount: false)], note: note) }
        if code == "model-incomplete", retry != nil {
            return Self(steps: [.send(.generate, PhoneRetry(prompt: generatePrompt, warning: nil), at: nil)], note: note)
        }
        guard code == "usage-limited", let first = again.first, case let .send(kind, message, _) = first else { return Self(steps: again, note: note) }
        let choice: Step? = choosesModel(detail, catalog: context.catalog)
            ? .model(otherAccount: !PhoneSessionAccounts.others(detail, harnesses: context.catalog["harnesses"].array).isEmpty) : nil
        let waits = context.catalog["features"]["sendLater"].bool && !detail["queue"].array.contains { $0["sendAt"] != .null }
        let later = failed["resetsAt"].string.flatMap { at -> Step? in
            guard waits, let time = PhoneTime.parse(.string(at)), time > context.now, time <= context.now.addingTimeInterval(longestWait) else { return nil }
            return .send(kind, message, at: at)
        }
        // Another account or model goes on now; beside it one way to send again is enough.
        return Self(steps: [choice, later].compactMap { $0 } + (choice == nil ? again : [first]), note: note)
    }

    private static func outcome(_ summary: NativeJSON) -> String? { summary["runOutcome"].string ?? summary["status"].string }
    /** A turn that was cut off after it got somewhere. `retry` already rules out a turn nobody wrote. */
    private static func gotSomewhere(_ turn: PhoneTurn, _ summary: NativeJSON) -> Bool {
        (summary["runEnd"] != .null || ["failed", "interrupted"].contains(outcome(summary)))
            && turn.replies.contains { $0["role"].string == "tool" || PhoneConversation.hasAnswerText($0) }
    }
    private static func choosesModel(_ detail: NativeJSON, catalog: NativeJSON) -> Bool {
        let harness = PhoneStart.harness(catalog, detail["summary"]["harnessId"].string)
        return PhoneStart.usesServices(harness) ? !PhoneStart.models(catalog).isEmpty
            : PhoneSessionConfig.controls(detail, harness: harness).contains { $0.kind == .model }
    }
}
