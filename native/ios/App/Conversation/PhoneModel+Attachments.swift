import Foundation
import LatchNativeCore

/** Coalesces 64 KiB chunk callbacks so 50 MB video uploads do not publish hundreds of SwiftUI invalidations per second. */
private final class UploadProgressThrottle: @unchecked Sendable {
    private let lock = NSLock()
    private var lastRatio: Double = -1
    private var lastTime: ContinuousClock.Instant?
    func take(done: Int, total: Int) -> Double? {
        let ratio = min(1, max(0, Double(done) / Double(max(1, total))))
        let now = ContinuousClock.now
        lock.lock()
        defer { lock.unlock() }
        let finished = done >= total
        let enoughDelta = abs(ratio - lastRatio) >= 0.01
        let enoughTime = lastTime.map { $0.duration(to: now) >= .milliseconds(60) } ?? true
        guard finished || (enoughDelta && enoughTime) || (lastRatio < 0) else { return nil }
        lastRatio = ratio
        lastTime = now
        return ratio
    }
}

/** What the composer of one place may attach: the Host's answer for one selection, or that it could not be read. */
struct PhoneAttachState: Equatable {
    var revision = ""
    var caps: PhoneAttachCaps?
    var failed = false
}

extension PhoneModel {
    /** The new-session sheet's place; a new topic's is by its owner; a session's is its ID. */
    static let newSessionTray = PhoneAttachments.newSessionKey
    static func topicTray(_ owner: String) -> String { PhoneAttachments.topicKey(owner) }
    func tray(_ key: String) -> PhoneAttachTray { attachTrays[key] ?? PhoneAttachTray() }
    /** While its message is being sent or is unconfirmed, a place's attachments stay as they are. */
    func attachLocked(_ key: String) -> Bool { PhoneAttachments.locked(key: key, pending: pending, sending: attachSending[key] != nil) }
    func attachState(_ key: String) -> PhoneAttachState { attachStates[key] ?? PhoneAttachState() }
    /** The selection an upload in a session is checked against: that session's own Harness and project. */
    func attachSelection(_ key: String) -> NativeJSON? {
        guard sessionOf(key) != nil else { return nil }
        let summary = summary(of: key)
        guard let harnessId = summary["harnessId"].string ?? (detail["summary"]["id"].string == key ? detail["summary"]["harnessId"].string : nil) else { return nil }
        return PhoneAttachments.selection(harnessId: harnessId, workspaceId: summary["workspaceId"].string,
            model: PhoneAgentChat.model(snapshot, task: summary))
    }
    /** A picker or Paste can return after switching sessions; keep it if host, content window and target selection still match. */
    func acceptsAttachmentIntake(_ key: String, selection: NativeJSON?, host: UUID, reading: UUID) -> Bool {
        generation == host && hasContentWindow && canRun && transportReady &&
            (sessionOf(key) == nil || selection == attachSelection(key))
    }
    @discardableResult func finishAttachmentIntake(_ key: String?, selection: NativeJSON?, host: UUID, reading: UUID, window: UUID,
        pick: PhoneAttachPick, picked: [PhonePicked], active: Bool = true) -> Bool {
        let sameTarget = active && key.map { acceptsAttachmentIntake($0, selection: selection, host: host, reading: reading) } == true
        guard let files = PhoneAttachments.takePicked(picked, window: window, currentWindow: privateSnapshot.epoch, sameTarget: sameTarget), let key else { return false }
        addAttachments(key, pick: pick, picked: files, selection: selection)
        return true
    }
    /** Places that start a session (the sheet, a new topic) have no session ID yet. */
    private func sessionOf(_ key: String) -> String? { key.hasPrefix("\u{0}") ? nil : key }
    /** Reads what this place may attach again when the selection or the Harness's state changes; the same answer is kept meanwhile. */
    func loadAttachCaps(_ key: String, selection: NativeJSON?, harness: NativeJSON, asked: Bool = false) async {
        guard let workspace, let selection, canRun else { return }
        if verifiedUntil == nil {
            // The answer is read inside a window; with Face ID on, only a press of ＋ asks for one.
            guard asked || !PhoneFaceID.isOn else { return }
            do { try await ensureVerified() } catch { if asked, (error as? NativeFailure) != .declined { report(error) }; return }
        }
        let selected = (try? selection.encoded()).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        let wanted = selected + "|" + PhoneAttachments.revision(harness)
        var state = attachState(key)
        guard state.revision != wanted || (state.caps == nil && (asked || !state.failed)) else { return }
        // A new selection starts unknown; the same one read again keeps what it knew until the answer comes.
        if !state.revision.hasPrefix(selected + "|") { state.caps = nil }
        state.revision = wanted; state.failed = false; attachStates[key] = state
        let current = generation, reading = contentGeneration
        do {
            let caps = try await workspace.attachmentCapabilities(selection: selection, sessionId: sessionOf(key))
            guard generation == current, contentGeneration == reading, attachStates[key]?.revision == wanted else { return }
            attachStates[key]?.caps = caps
        } catch {
            guard generation == current, contentGeneration == reading, attachStates[key]?.revision == wanted else { return }
            attachStates[key]?.failed = true
            if [NativeFailure.expired, .forbidden, .contextChanged].contains(error as? NativeFailure) { report(error) }
        }
    }
    /** ＋ when nothing can be attached: the reason, next to the input. */
    func explainAttach(_ key: String, harness: NativeJSON, selection: NativeJSON?) {
        attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachments.unavailable(caps: attachState(key).caps, harness: harness, failed: attachState(key).failed)
        guard attachState(key).caps == nil else { return }
        // Not read yet, or the read failed: read now, and say what the Host answers.
        Task {
            await loadAttachCaps(key, selection: selection, harness: harness, asked: true)
            if attachTrays[key]?.note != nil, let caps = attachState(key).caps { attachTrays[key]?.note = caps.any ? nil : PhoneAttachments.unavailable(caps: caps, harness: harness, failed: false) }
        }
    }
    /**
     * Checks each pick against the limits before any upload, then uploads the ones that fit, one at a time. A pick that
     * is not added has its staged file removed at once.
     */
    func addAttachments(_ key: String, pick: PhoneAttachPick, picked: [PhonePicked], selection: NativeJSON?) {
        var tray = tray(key)
        let drop = { for item in picked { PhoneAttachStage.remove(item.file) } }
        guard !attachLocked(key) else { drop(); tray.note = PhoneAttachments.lockedWords; attachTrays[key] = tray; return }
        tray.note = PhoneAttachments.pickNote(pick)
        // Nothing to add is said, never silent; a selection the Host cannot check against is said too.
        guard tray.note == nil, !picked.isEmpty else { drop(); attachTrays[key] = tray; return }
        guard let selection else { drop(); tray.note = PhoneAttachments.unavailable(caps: nil, harness: .null, failed: true); attachTrays[key] = tray; return }
        let caps = attachState(key).caps
        var added: [UUID] = []
        for item in picked {
            if let words = refusal(item, key: key, tray: tray, caps: caps) { tray.note = words; PhoneAttachStage.remove(item.file); continue }
            guard let file = item.file, let kind = item.kind else { PhoneAttachStage.remove(item.file); continue }
            let draft = PhoneAttachDraft(name: item.name, kind: kind, file: file, thumbnail: item.thumbnail)
            if tray.add(draft) { added.append(draft.id) } else { PhoneAttachStage.remove(file) }
        }
        attachTrays[key] = tray
        for id in added { startUpload(key, id: id, selection: selection) }
    }
    /** Why this pick is not added; nil when it is. Every composer's staged bytes count, this tray's as it is now. */
    private func refusal(_ item: PhonePicked, key: String, tray: PhoneAttachTray, caps: PhoneAttachCaps?) -> String? {
        if let words = PhoneAttachments.admit(kind: item.kind, name: item.name, size: item.size, count: tray.items.count, caps: caps) { return words }
        if let failure = item.failure { return failure }
        guard let file = item.file, let kind = item.kind, let caps else { return nil }
        if let words = PhoneAttachments.admitSize(kind: kind, name: item.name, size: file.size, caps: caps) { return words }
        let staged = attachTrays.filter { $0.key != key }.values.reduce(tray.stagedBytes) { $0 + $1.stagedBytes }
        return PhoneAttachments.admitStaged(staged: staged, adding: file.size)
    }
    /** Uploads queue behind each other, as the workspace sends one at a time. */
    func startUpload(_ key: String, id: UUID, selection: NativeJSON, acknowledge: Bool = false) {
        guard let workspace, !attachLocked(key) else { return }
        if acknowledge { attachTrays[key]?.acknowledge(id) }
        attachTrays[key]?.set(id, .uploading(0))
        let current = generation, previous = uploadTail, sessionId = sessionOf(key)
        let job = Task { @MainActor in
            // Waiting behind the upload before it, yet a cancel of this row answers at once.
            await withTaskGroup(of: Void.self) { group in
                group.addTask { await previous?.value }
                group.addTask { while !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) } }
                await group.next(); group.cancelAll()
            }
            defer { if uploadJobs[id] != nil, generation == current { uploadJobs[id] = nil } }
            guard generation == current, let draft = attachTrays[key]?.items.first(where: { $0.id == id }) else { return }
            if Task.isCancelled { attachTrays[key]?.failed(id, refusal: nil, cancelled: true); return }
            do {
                let throttle = UploadProgressThrottle()
                let ref = try await workspace.uploadAttachment(draft, selection: selection, sessionId: sessionId, progress: { [weak self] done, total in
                    guard let ratio = throttle.take(done: done, total: total) else { return }
                    Task { @MainActor [weak self] in
                        guard let self, self.generation == current, case .uploading = self.attachTrays[key]?.items.first(where: { $0.id == id })?.status else { return }
                        self.attachTrays[key]?.set(id, .uploading(ratio))
                    }
                }, started: { [weak self] upload in
                    Task { @MainActor [weak self] in
                        guard let self, self.generation == current else { return }
                        // The row went meanwhile: what the Host began for it goes too.
                        if self.attachTrays[key]?.items.contains(where: { $0.id == id }) == true { self.attachTrays[key]?.started(id, upload: upload) }
                        else { await workspace.abortAttachmentUpload(upload) }
                    }
                })
                guard generation == current else { return }
                // Removed meanwhile: the Host's copy goes too.
                if attachTrays[key]?.ready(id, ref: ref) != true, let gone = ref["id"].string { Task { try? await workspace.removeAttachment(gone) } }
            } catch {
                guard generation == current else { return }
                let cancelled = error is CancellationError
                attachTrays[key]?.failed(id, refusal: error as? NativeHostRefusal, unknown: (error as? NativeFailure) == .resultUnknown, cancelled: cancelled)
                if let failure = error as? NativeFailure, failure != .resultUnknown {
                    if [.expired, .forbidden, .contextChanged].contains(failure) { report(failure) }
                    else { attachTrays[key]?.set(id, .failed(failure.errorDescription ?? "附件没有上传，可以重试。")) }
                }
            }
        }
        uploadJobs[id] = job
        uploadTail = job
    }
    /** Cancel closes this upload's stream and waits for it; the row can be tried again with the same request. */
    func cancelUpload(_ id: UUID) async {
        guard let job = uploadJobs[id] else { return }
        job.cancel(); await job.value
    }
    func removeAttachment(_ key: String, id: UUID) {
        guard !attachLocked(key) else { attachTrays[key]?.note = PhoneAttachments.lockedWords; return }
        uploadJobs[id]?.cancel(); uploadJobs[id] = nil
        // After 结果未知, a secret to confirm or a failure the Host may still hold parts: they are aborted there.
        guard let removed = attachTrays[key]?.removeRow(id), let workspace else { return }
        Task {
            if let attachment = removed.attachment { try? await workspace.removeAttachment(attachment) }
            if let upload = removed.upload { await workspace.abortAttachmentUpload(upload) }
        }
    }
    /**
     * Begins a send with attachments: the target and the rows are fixed now, the place is locked, and its uploads are
     * waited for. Afterwards the IDs go only to that same place with every one of those rows; otherwise the reason is said.
     * The caller ends it with `endAttachmentSend` whatever happens.
     */
    func attachmentsToSend(_ key: String, target: String?, owner: UUID) async -> Result<[String], PhoneAttachBlock> {
        let plan = PhoneAttachSend(target: target, tray: tray(key)), host = generation, window = privateSnapshot.epoch
        attachSending[key] = owner
        for job in plan.rows.compactMap({ uploadJobs[$0] }) { await job.value }
        guard generation == host, attachSending[key] == owner else { return .failure(.reason(PhoneAttachSend.movedWords)) }
        if !privateSnapshot.accepts(window) {
            let words = "验证窗口已更新，请重新发送。"
            if hasContentWindow, attachTrays[key] != nil { attachTrays[key]?.note = words }
            return .failure(.reason(words))
        }
        let current = key.hasPrefix("\u{0}") ? nil : sessionId
        let result = plan.finish(current: current, tray: tray(key), caps: attachState(key).caps)
        if case let .failure(.reason(words)) = result { attachTrays[key, default: PhoneAttachTray()].note = words }
        return result
    }
    func endAttachmentSend(_ key: String, owner: UUID) { PhoneAttachments.releaseSend(key, owner: owner, locks: &attachSending) }
    /** A place's composer went away: its uploads stop, and the Host's unsent drafts are dropped. */
    func dropAttachments(_ key: String) {
        guard let tray = attachTrays[key] else { return }
        for item in tray.items { uploadJobs[item.id]?.cancel(); uploadJobs[item.id] = nil }
        let uploads = tray.unfinishedUploads
        let ids = attachTrays[key]?.clear() ?? []
        attachTrays[key] = nil
        if let workspace {
            Task {
                for id in ids { try? await workspace.removeAttachment(id) }
                for upload in uploads { await workspace.abortAttachmentUpload(upload) }
            }
        }
    }
    /** The message went: its attachments now belong to the session, and nothing of them stays staged here. */
    func attachmentsSent(_ key: String) { attachTrays[key]?.clear(); attachTrays[key] = nil }
    /** Staged files go with the window, the computer or the lock; the Host's drafts expire there on their own. */
    func clearAttachments() {
        for job in uploadJobs.values { job.cancel() }
        uploadJobs = [:]; uploadTail = nil; attachTrays = [:]; attachStates = [:]; attachSending = [:]
        PhoneAttachStage.purge(); PhonePictures.clear()
    }
}
