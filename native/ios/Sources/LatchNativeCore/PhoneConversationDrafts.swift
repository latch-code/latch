import Combine
import Foundation

/** Session drafts belong to this unlocked opening. A view can disappear without writing its display back. */
@MainActor public final class PhoneConversationDrafts: ObservableObject {
    @Published private var drafts: [String: String] = [:]
    public private(set) var startDestination: PhoneStart.Destination?
    private var reservations: [String: (owner: UUID, text: String, followUp: PhoneFollowUp?)] = [:]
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

    public func set(_ text: String, for id: String?, opening: UUID, permitted: Bool, destination: PhoneStart.Destination? = nil) {
        guard permitted, self.opening == opening, let id else { return }
        let before = drafts[id], after = text.isEmpty ? nil : text
        if id == PhoneAttachments.newSessionKey { startDestination = after == nil ? nil : destination ?? startDestination }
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
        if id == PhoneAttachments.newSessionKey { startDestination = nil }
        return drafts.removeValue(forKey: id)
    }

    /** A send owns the exact draft at the tap, even when the next draft has the same bytes. */
    public func reserve(for id: String, owner: UUID, matching text: String, followUp: PhoneFollowUp? = nil) -> Bool {
        guard reservations[id] == nil, (drafts[id] ?? "").utf8.elementsEqual(text.utf8) else { return false }
        reservations[id] = (owner, text, followUp)
        drafts[id] = nil
        return true
    }

    /** Before verification finishes, show the same row as the subsequent write, without a retryable receipt. */
    public func preparingPrompt(for id: String, requestId: String?) -> PhoneSubmittingPrompt? {
        guard let requestId, let held = reservations[id], let followUp = held.followUp, held.owner.uuidString == requestId else { return nil }
        return PhoneSubmittingPrompt(requestId: requestId, text: held.text, followUp: followUp)
    }

    public func reserved(for id: String, owner: UUID) -> String? {
        guard let held = reservations[id], held.owner == owner else { return nil }
        return held.text
    }

    /** Hand off to the pending write exactly once. Its receipt now controls recovery. */
    public func claim(for id: String, owner: UUID) -> String? {
        guard reservations[id]?.owner == owner else { return nil }
        return reservations.removeValue(forKey: id)?.text
    }

    private func unsent(_ original: String, for id: String) -> String {
        guard let next = drafts[id] else { return original }
        return original + "\n\n" + next
    }

    public func restoreReservation(for id: String, owner: UUID) {
        guard let original = claim(for: id, owner: owner), !original.isEmpty else { return }
        drafts[id] = unsent(original, for: id)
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
        opening = UUID(); addressed = [:]; notes = [:]; reservations = [:]; startDestination = nil
        if !drafts.isEmpty { drafts = [:] }
    }

    /** Everything unsent, for this computer's vault; nil when there is nothing to keep. */
    public func archive() -> Data? {
        var pending = drafts
        for (id, held) in reservations where !held.text.isEmpty { pending[id] = unsent(held.text, for: id) }
        return PhoneDraftArchive(drafts: pending, notes: notes, startDestination: startDestination).encoded()
    }

    /**
     * What an earlier opening saved comes back where this one has written nothing yet: a draft typed since is never
     * replaced. Malformed or oversized archives give nothing back.
     */
    public func adopt(_ data: Data, opening: UUID) {
        guard self.opening == opening, let saved = PhoneDraftArchive.decode(data) else { return }
        var next = drafts
        for (id, text) in saved.drafts where next[id] == nil && reservations[id] == nil {
            if id == PhoneAttachments.newSessionKey { startDestination = saved.startDestination }
            next[id] = text
        }
        if next != drafts { drafts = next }
        for (id, text) in saved.notes where notes[id] == nil { notes[id] = text }
        adopted.send()
    }
}

/**
 * Unsent drafts and 拒绝说明 as this phone keeps them across a lock: sealed in the computer's own vault like a session
 * body, so only a later live window of that computer (after Face ID when it is on) reads them, and removing the computer
 * removes them. Bounded on both sides, so a damaged copy cannot grow the composer without limit. Each copy names the Host
 * instance and the device's access it was written under: a draft can quote a file this device could read then, so a
 * later window takes it back only from the same instance with nothing narrowed since.
 */
public struct PhoneDraftArchive: Equatable, Sendable, Codable {
    /** At most about 4 MB in all, half the vault's 8 MB file limit, so a full archive is still written. */
    public static let maximumEntries = 32
    public static let maximumText = 64 * 1024
    public static let maximumKey = 400
    /** The Host instance and the device's status, scopes and `dataScope` as the list snapshot reports them. */
    public struct Access: Equatable, Sendable, Codable {
        /** Narrowest first, as the protocol's `DATA_SCOPES`. */
        public static let dataScopes = ["work", "files", "all"]
        public var instance: String
        public var status: String
        public var scopes: [String]
        public var dataScope: String
        public init(instance: String, status: String, scopes: [String], dataScope: String) {
            self.instance = instance; self.status = status; self.scopes = Array(Set(scopes)).sorted(); self.dataScope = dataScope
        }
        /** Nil when the snapshot does not say all of it: such a copy is never taken back. */
        public init?(snapshot: NativeJSON) {
            let device = snapshot["device"]
            guard let instance = snapshot["instanceId"].string, !instance.isEmpty, let status = device["status"].string,
                  let dataScope = device["dataScope"].string else { return nil }
            self.init(instance: instance, status: status, scopes: device["scopes"].array.compactMap(\.string), dataScope: dataScope)
        }
        /** Same Host instance, still active, and every scope and the data scope the copy was written under still held. */
        public func admits(_ saved: Access?) -> Bool {
            guard let saved, saved.instance == instance, status == "active", saved.status == status,
                  let then = Self.dataScopes.firstIndex(of: saved.dataScope), let now = Self.dataScopes.firstIndex(of: dataScope),
                  now >= then else { return false }
            return Set(saved.scopes).isSubset(of: Set(scopes))
        }
    }
    public var drafts: [String: String]
    public var notes: [String: String]
    /** What the copy was written under; nil only before the vault stamps it, and a nil copy is never taken back. */
    public var access: Access?
    /** Missing on older entries. A stored chat destination is different from having no record. */
    public let startDestination: PhoneStart.Destination?
    public init(drafts: [String: String], notes: [String: String], access: Access? = nil, startDestination: PhoneStart.Destination? = nil) {
        self.drafts = Self.bounded(drafts); self.notes = Self.bounded(notes); self.access = access
        self.startDestination = self.drafts[PhoneAttachments.newSessionKey] == nil ? nil : startDestination
    }
    public var isEmpty: Bool { drafts.isEmpty && notes.isEmpty }
    public func encoded() -> Data? {
        guard !isEmpty else { return nil }
        let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(self)
    }
    public static func decode(_ data: Data) -> PhoneDraftArchive? {
        guard data.count <= 2 * maximumEntries * (maximumText + maximumKey) + 1024,
              let value = try? JSONDecoder().decode(PhoneDraftArchive.self, from: data),
              value.startDestination?.valid != false else { return nil }
        return PhoneDraftArchive(drafts: value.drafts, notes: value.notes, access: value.access, startDestination: value.startDestination)
    }
    /**
     * What goes into the vault, stamped with the access it is written under. Stored drafts the App has not read back yet
     * stay only when that access admits them; what it holds now wins for the same place.
     */
    public static func merged(stored: Data?, current: Data?, access: Access?) -> Data? {
        let old = stored.flatMap(decode).flatMap { access?.admits($0.access) == true ? $0 : nil }, new = current.flatMap(decode)
        let drafts = (old?.drafts ?? [:]).merging(new?.drafts ?? [:]) { _, mine in mine }
        let notes = (old?.notes ?? [:]).merging(new?.notes ?? [:]) { _, mine in mine }
        let target = new?.drafts[PhoneAttachments.newSessionKey] == nil ? old?.startDestination : new?.startDestination
        return PhoneDraftArchive(drafts: drafts, notes: notes, access: access, startDestination: target).encoded()
    }
    /** What a later window may take back: nil when the copy is damaged, unstamped, or from another instance or wider access. */
    public static func restorable(_ data: Data, under access: Access?) -> Data? {
        guard let saved = decode(data), let access, access.admits(saved.access) else { return nil }
        return saved.encoded()
    }
    private static func bounded(_ values: [String: String]) -> [String: String] {
        let kept = values.filter { !$0.key.isEmpty && $0.key.utf8.count <= maximumKey && !$0.value.isEmpty && $0.value.utf8.count <= maximumText }
        guard kept.count > maximumEntries else { return kept }
        return Dictionary(uniqueKeysWithValues: kept.sorted { $0.key < $1.key }.prefix(maximumEntries).map { ($0.key, $0.value) })
    }
}
