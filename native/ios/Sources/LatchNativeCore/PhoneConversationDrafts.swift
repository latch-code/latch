import Combine
import Foundation

/** Session drafts belong to this unlocked opening. A view can disappear without writing its display back. */
@MainActor public final class PhoneConversationDrafts: ObservableObject {
    @Published private var drafts: [String: String] = [:]
    public struct AddressedDraft {
        public let target: PhoneAgentEntry
        public let message: String
        public let original: String
    }
    private var addressed: [String: AddressedDraft] = [:]
    public func addressedDraft(for owner: String) -> AddressedDraft? { addressed[owner] }
    public func address(_ target: PhoneAgentEntry?, owner: String, message: String, original: String, opening: UUID) {
        guard opening == self.opening else { return }
        addressed[owner] = target.map { AddressedDraft(target: $0, message: message, original: original) }
    }
    public private(set) var opening = UUID()

    public init() {}

    public func text(for id: String?, visible: Bool) -> String {
        guard visible, let id else { return "" }
        return drafts[id] ?? ""
    }

    public func set(_ text: String, for id: String?, opening: UUID, permitted: Bool) {
        guard permitted, self.opening == opening, let id else { return }
        let before = drafts[id], after = text.isEmpty ? nil : text
        if let before, let after, before.utf8.elementsEqual(after.utf8) { return }
        if before == nil && after == nil { return }
        drafts[id] = after
    }

    /** A settled pending message returns to its original session, even after its field has gone off screen. */
    public func restore(_ text: String, for id: String, opening: UUID) {
        guard self.opening == opening else { return }
        drafts[id] = PhonePending.joined(drafts[id] ?? "", text)
    }

    /** The first attempt can return only what it took. A definitive retry refusal has the original prompt in the request. */
    public func restoreRefusedPrompt(_ request: NativePendingWrite, taken: String?, confirmedRetry: Bool, opening: UUID, permitted: Bool) {
        guard permitted, let id = PhoneHistory.promptSession(request.path),
              let text = taken ?? (confirmedRetry ? PhonePending.prompt(request) : nil), !text.isEmpty else { return }
        restore(text, for: id, opening: opening)
    }

    public func take(for id: String, matching text: String? = nil) -> String? {
        guard let draft = drafts[id] else { return nil }
        if let text, !draft.utf8.elementsEqual(text.utf8) { return nil }
        return drafts.removeValue(forKey: id)
    }

    /**
     * 拒绝说明 by approval ID. Kept apart from the drafts and unpublished, so typing one does not redraw the composer; it
     * goes with the opening as the drafts do.
     */
    private var notes: [String: String] = [:]
    /** Saved drafts and notes came back into this opening: an open approval card takes its note again. */
    public let adopted = PassthroughSubject<Void, Never>()

    public func note(for approvalId: String?) -> String? { approvalId.flatMap { notes[$0] } }

    public func setNote(_ text: String, for approvalId: String, opening: UUID) {
        guard self.opening == opening, !approvalId.isEmpty else { return }
        notes[approvalId] = text.isEmpty ? nil : text
    }

    public func clear() {
        opening = UUID(); addressed = [:]; notes = [:]
        if !drafts.isEmpty { drafts = [:] }
    }

    /** Everything unsent, for this computer's vault; nil when there is nothing to keep. */
    public func archive() -> Data? { PhoneDraftArchive(drafts: drafts, notes: notes).encoded() }

    /**
     * What an earlier opening saved comes back where this one has written nothing yet: a draft typed since is never
     * replaced. Malformed or oversized archives give nothing back.
     */
    public func adopt(_ data: Data, opening: UUID) {
        guard self.opening == opening, let saved = PhoneDraftArchive.decode(data) else { return }
        var next = drafts
        for (id, text) in saved.drafts where next[id] == nil { next[id] = text }
        if next != drafts { drafts = next }
        for (id, text) in saved.notes where notes[id] == nil { notes[id] = text }
        adopted.send()
    }
}

/**
 * Unsent drafts and 拒绝说明 as this phone keeps them across a lock: sealed in the computer's own vault like a session
 * body, so only a later live window of that computer (after Face ID when it is on) reads them, and removing the computer
 * removes them. Bounded on both sides, so a damaged copy cannot grow the composer without limit.
 */
public struct PhoneDraftArchive: Equatable, Sendable, Codable {
    /** At most about 4 MB in all, half the vault's 8 MB file limit, so a full archive is still written. */
    public static let maximumEntries = 32
    public static let maximumText = 64 * 1024
    public static let maximumKey = 400
    public var drafts: [String: String]
    public var notes: [String: String]
    public init(drafts: [String: String], notes: [String: String]) {
        self.drafts = Self.bounded(drafts); self.notes = Self.bounded(notes)
    }
    public var isEmpty: Bool { drafts.isEmpty && notes.isEmpty }
    public func encoded() -> Data? {
        guard !isEmpty else { return nil }
        let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(self)
    }
    public static func decode(_ data: Data) -> PhoneDraftArchive? {
        guard data.count <= 2 * maximumEntries * (maximumText + maximumKey) + 64,
              let value = try? JSONDecoder().decode(PhoneDraftArchive.self, from: data) else { return nil }
        return PhoneDraftArchive(drafts: value.drafts, notes: value.notes)
    }
    /** Stored drafts the App has not read back yet stay; what it holds now wins for the same place. */
    public static func merged(stored: Data?, current: Data?) -> Data? {
        let old = stored.flatMap(decode), new = current.flatMap(decode)
        guard let old else { return new?.encoded() }
        guard let new else { return old.encoded() }
        return PhoneDraftArchive(drafts: old.drafts.merging(new.drafts) { _, mine in mine },
            notes: old.notes.merging(new.notes) { _, mine in mine }).encoded()
    }
    private static func bounded(_ values: [String: String]) -> [String: String] {
        let kept = values.filter { !$0.key.isEmpty && $0.key.utf8.count <= maximumKey && !$0.value.isEmpty && $0.value.utf8.count <= maximumText }
        guard kept.count > maximumEntries else { return kept }
        return Dictionary(uniqueKeysWithValues: kept.sorted { $0.key < $1.key }.prefix(maximumEntries).map { ($0.key, $0.value) })
    }
}
