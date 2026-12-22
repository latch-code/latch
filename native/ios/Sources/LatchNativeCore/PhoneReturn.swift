import Foundation

/**
 * The body follows the verification window, not the foreground. Going to the background draws the privacy cover only;
 * a valid window on an unlocked device keeps the read body, earlier pages, parse caches and the window token in memory.
 * Lock, revocation, expiry, another computer and sign-out still withdraw at once. Pure, so fixtures can check every case.
 */
public enum PhoneReturnRetention {
    public enum Verdict: Equatable, Sendable { case keep, withdraw }

    /** Leaving the foreground keeps content only with a valid window on an unlocked device. */
    public static func onBackground(protectedData: Bool, windowValid: Bool) -> Verdict {
        protectedData && windowValid ? .keep : .withdraw
    }
    /** Back in the foreground: the window is checked locally first, before anything is drawn without the cover. */
    public static func onReturn(protectedData: Bool, windowValid: Bool) -> Verdict {
        protectedData && windowValid ? .keep : .withdraw
    }
    /**
     * Face ID on: the person asked to be checked before content, so the kept body lasts only as long as the kept
     * connection. Past the hold, or when the connection dies first, everything is taken down and the return asks again.
     * Face ID off keeps the body for the window: whoever holds the unlocked phone could reopen it without a check anyway.
     */
    public static func locksAfterAway(faceID: Bool, away: Duration, limit: Duration = NativeBackgroundHold.limit) -> Bool {
        faceID && away >= limit
    }
    /** After an expiry: Face ID off reopens by itself in the foreground; Face ID on waits for a tap, and never in the background. */
    public static func reopensAfterExpiry(faceID: Bool, foreground: Bool) -> Bool {
        foreground && PhoneUnlock.reopensAtExpiry(faceID: faceID)
    }
}

/**
 * A short background keeps the connection; past `NativeBackgroundHold.limit` only the connection goes. A return on a kept
 * connection probes it with the window recheck. Unanswered after `probe`, a replacement dial starts beside it; the first
 * verified answer wins and the other is cancelled. The Workspace holds one connection, so two can never be installed.
 */
public enum NativeReturnRace {
    public static let probe: Duration = .milliseconds(300)
    /** Relay foreground rechecks traverse mobile edge hops and adaptive idle tiers; give the kept connection time before spawning a duplicate dial. */
    public static let relayProbe: Duration = .milliseconds(2500)
    public static func probeDuration(for path: NativePathCandidate.Kind?) -> Duration {
        path == .relay ? relayProbe : probe
    }
    public enum Outcome: Equatable, Sendable {
        /** The kept connection answered: whether the Host still holds the window. */
        case kept(Bool)
        /** A replacement connection was installed (its qualify resumed the window). */
        case replaced
        case failed
    }
    private enum Arrival: Sendable { case probe(Bool?), replacement(Bool), deadline }

    @MainActor public static func run(
        recheck: @escaping @Sendable () async throws -> Bool,
        replace: @escaping @MainActor () async throws -> Void,
        replacing: @MainActor () -> Void = {},
        probe: Duration = NativeReturnRace.probe
    ) async -> Outcome {
        let (arrivals, sink) = AsyncStream<Arrival>.makeStream()
        let probing = Task {
            let answer = try? await recheck()
            sink.yield(.probe(answer))
        }
        let timer = Task {
            do { try await Task.sleep(for: probe) } catch { return }
            sink.yield(.deadline)
        }
        var replacement: Task<Void, Never>?
        var probeDone = false, replacementDone = false
        defer { timer.cancel(); sink.finish() }
        func startReplacement() {
            guard replacement == nil else { return }
            replacing()
            replacement = Task { @MainActor in
                do { try await replace(); sink.yield(.replacement(true)) } catch { sink.yield(.replacement(false)) }
            }
        }
        for await arrival in arrivals {
            switch arrival {
            case .deadline:
                if !probeDone { startReplacement() }
            case let .probe(answer):
                probeDone = true
                if let answer {
                    replacement?.cancel()
                    return .kept(answer)
                }
                // The kept connection failed outright: no reason to wait for the deadline.
                startReplacement()
                if replacementDone { return .failed }
            case let .replacement(installed):
                replacementDone = true
                if installed { probing.cancel(); return .replaced }
                if probeDone { return .failed }
            }
        }
        return .failed
    }
}

/** Quiet return: nothing is said before `updatingDelay` passes without a confirmed connection. */
public enum PhoneReturnPresentation {
    public static let updatingDelay: Duration = .milliseconds(500)
}

/**
 * Where new content begins after time away: the last message on screen when the person left. The first message after it
 * in a newer body is the one the 「新」 divider goes above.
 */
public struct PhoneAwayMark: Equatable, Sendable {
    public let session: String
    public let lastMessageId: String?

    public init(session: String, lastMessageId: String?) {
        self.session = session; self.lastMessageId = lastMessageId
    }
    /** What a conversation shows when the person leaves it; nil when its body is not on screen. */
    public init?(session: String, detail: NativeJSON) {
        guard detail["summary"]["id"].string == session else { return nil }
        self.init(session: session, lastMessageId: detail["messages"].array.last?["id"].string)
    }
    /**
     * The turn the divider goes above: the one that begins with the first new message. New replies that continue the turn
     * the person left on get none, since that turn was already on screen.
     */
    public static func dividerTurn(firstNew: String, in turns: [PhoneTurn]) -> String? {
        turns.first { ($0.user?["id"].string ?? $0.replies.first?["id"].string) == firstNew }?.id
    }
    /** The first message that arrived after leaving, or nil when nothing did or the old last message is not in view. */
    public func firstNew(in detail: NativeJSON) -> String? {
        guard detail["summary"]["id"].string == session else { return nil }
        let messages = detail["messages"].array
        guard let lastMessageId else { return messages.first?["id"].string }
        guard let index = messages.firstIndex(where: { $0["id"].string == lastMessageId }), index + 1 < messages.count else { return nil }
        return messages[index + 1]["id"].string
    }
}
