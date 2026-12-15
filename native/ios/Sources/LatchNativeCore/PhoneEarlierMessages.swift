import Foundation

/** One read of the messages just before an index, checked against the session, the Host and the message it joins. */
public struct NativeMessageRange: Sendable, Equatable {
    public let start: Int
    public let total: Int
    public let messages: [NativeJSON]

    public init(_ value: NativeJSON, session: String, instance: String, before: Int, following: String?) throws {
        let window = value["messageWindow"], messages = value["messages"].array
        guard value["bodyFormat"].string == "messages-v1",
              value["sessionId"].string?.utf8.elementsEqual(session.utf8) == true,
              value["sync"]["instanceId"].string?.utf8.elementsEqual(instance.utf8) == true,
              case .array = value["messages"], !messages.isEmpty,
              let start = window["start"].integer, let total = window["total"].integer,
              Int(start) + messages.count == before, before <= total,
              messages.allSatisfy({ $0["id"].string?.isEmpty == false && $0["role"].string != nil && $0["text"].string != nil }) else {
            throw NativeFailure.invalidRecord
        }
        // A history rewound and grown again can reuse the index; the message after the range must be the one held.
        if let following, value["following"].string?.utf8.elementsEqual(following.utf8) != true { throw NativeFailure.changedElsewhere }
        self.start = Int(start); self.total = Int(total); self.messages = messages
    }
}

/** The row above a windowed conversation: ready to load, loading, or failed with a retry. */
public enum PhoneEarlierState: Sendable, Equatable { case idle, loading, failed }

/**
 * Earlier messages a person loaded above a windowed conversation, by absolute index. Memory only: never published,
 * cached or acknowledged. They always end where the held detail's window starts.
 */
public struct PhoneEarlierMessages: Sendable, Equatable {
    public let session: String
    public private(set) var start: Int
    public private(set) var messages: [NativeJSON]

    /** What the next read asks for: the index to end before, and the message there. Nil once the start is reached. */
    public static func next(detail: NativeJSON, held: PhoneEarlierMessages?) -> (before: Int, following: String?)? {
        if let held, held.joins(detail) {
            return held.start > 0 ? (held.start, held.messages.first?["id"].string) : nil
        }
        guard let window = PhoneConversation.messageWindow(detail), window.start > 0 else { return nil }
        return (window.start, detail["messages"].array.first?["id"].string)
    }

    /** The first range read above `detail`'s window, or one more range above what is held. */
    public static func adding(_ range: NativeMessageRange, to held: PhoneEarlierMessages?, detail: NativeJSON) -> PhoneEarlierMessages? {
        guard let session = detail["summary"]["id"].string, let window = PhoneConversation.messageWindow(detail),
              range.total >= window.total else { return nil }
        if let held, held.joins(detail) {
            guard range.start + range.messages.count == held.start else { return nil }
            return PhoneEarlierMessages(session: session, start: range.start, messages: range.messages + held.messages)
        }
        guard range.start + range.messages.count == window.start else { return nil }
        return PhoneEarlierMessages(session: session, start: range.start, messages: range.messages)
    }

    /** Held messages end exactly where `detail`'s window starts, in the same session. */
    public func joins(_ detail: NativeJSON) -> Bool {
        guard detail["summary"]["id"].string?.utf8.elementsEqual(session.utf8) == true,
              let window = PhoneConversation.messageWindow(detail) else { return false }
        return start + messages.count == window.start
    }

    /**
     * A new read of the window: what was held stays, re-keyed by absolute index. The new window may start earlier (the
     * overlap is trimmed) or later (the previous window's messages before it are kept). Nil when they no longer join:
     * the whole session came, the count went down, a gap opened, or a message at the same index changed.
     */
    public func carried(from previous: NativeJSON, into next: NativeJSON) -> PhoneEarlierMessages? {
        guard joins(previous), let old = PhoneConversation.messageWindow(previous),
              next["summary"]["id"].string?.utf8.elementsEqual(session.utf8) == true,
              let new = PhoneConversation.messageWindow(next), new.total >= old.total, new.start > start else { return nil }
        let oldMessages = previous["messages"].array, newMessages = next["messages"].array
        func same(_ a: NativeJSON, _ b: NativeJSON) -> Bool { a["id"].string.map { $0.utf8.elementsEqual((b["id"].string ?? "").utf8) } ?? false }
        if new.start == old.start {
            // A live refresh usually keeps the same join. Reuse the entire history buffer in that case.
            guard let before = oldMessages.first, let after = newMessages.first, same(before, after) else { return nil }
            return self
        }
        if new.start < old.start {
            // The window grew backwards over held messages: they must be the same ones.
            let overlap = old.start - new.start
            guard overlap <= messages.count, overlap <= newMessages.count,
                  zip(messages.suffix(overlap), newMessages.prefix(overlap)).allSatisfy(same) else { return nil }
            return PhoneEarlierMessages(session: session, start: start, messages: Array(messages.dropLast(overlap)))
        }
        // The window moved on: the previous window's messages before the new start stay, and the remaining overlap must match.
        let kept = new.start - old.start
        guard kept < oldMessages.count else { return nil }
        let shared = min(oldMessages.count - kept, newMessages.count)
        guard shared > 0, zip(oldMessages.dropFirst(kept).prefix(shared), newMessages.prefix(shared)).allSatisfy(same) else { return nil }
        return PhoneEarlierMessages(session: session, start: start, messages: messages + oldMessages.prefix(kept))
    }
}
