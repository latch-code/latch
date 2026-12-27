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

/** Returns once `task` ends or the caller is cancelled. A task group cannot: it waits for a child stuck on `task.value`. */
private func settledOrCancelled(_ task: Task<Void, Never>?) async {
    guard let task else { return }
    let (ended, end) = AsyncStream<Void>.makeStream()
    Task { await task.value; end.finish() }
    for await _ in ended {}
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
    func attachPreparingCount(_ key: String) -> Int { attachPreparing[key] ?? 0 }
    func attachmentCount(_ key: String) -> Int { tray(key).items.count + attachPreparingCount(key) }
    func hasAttachments(_ key: String) -> Bool { attachmentCount(key) > 0 }
    /** Only a registered picker job can account for a row that is not staged yet. */
    func canBeginAttachmentSend(_ key: String) -> Bool {
        guard !attachLocked(key) else { return false }
        if attachPreparingCount(key) == 0 { return true }
        return attachPrepJobs[key]?.isEmpty == false && attachmentCount(key) <= PhoneAttachments.perMessage && tray(key).note == nil
    }
    func canSubmitAttachments(_ key: String) -> Bool { attachPreparingCount(key) == 0 && !attachLocked(key) }
    /** While its message is being sent or is unconfirmed, a place's attachments stay as they are. */
    func attachLocked(_ key: String) -> Bool { PhoneAttachments.locked(key: key, pending: pending, sending: attachSending[key] != nil) }
    func attachState(_ key: String) -> PhoneAttachState { attachStates[key] ?? PhoneAttachState() }
    func attachCacheKey(selection: NativeJSON?, harness: NativeJSON) -> String? {
        guard let selection else { return nil }
        let selected = (try? selection.encoded()).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        guard !selected.isEmpty else { return nil }
        return selected + "|" + PhoneAttachments.revision(harness)
    }
    /**
     * Immediate capabilities for the ＋ menu: returns verified caps first, then the cross-session cache for this
     * exact Harness/model selection, and while the first Host read is still in flight offers optimistic image+file
     * entry so the person never hits a double-tap "添加附件" probe. Host verification still runs before upload.
     */
    func effectiveAttachCaps(_ key: String, selection: NativeJSON?, harness: NativeJSON) -> PhoneAttachCaps? {
        let state = attachState(key)
        if let caps = state.caps { return caps }
        if let cacheKey = attachCacheKey(selection: selection, harness: harness), let cached = attachCapsCache[cacheKey] {
            return cached
        }
        guard canRun, transportReady, !state.failed else { return nil }
        return PhoneAttachCaps(images: true, text: true, textBytes: 512 * 1024, files: true)
    }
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
        pick: PhoneAttachPick, picked: [PhonePicked], preparation: UUID? = nil) -> Bool {
        let sameTarget = key.map { acceptsAttachmentIntake($0, selection: selection, host: host, reading: reading) } == true
        guard let files = PhoneAttachments.takePicked(picked, window: window, currentWindow: privateSnapshot.epoch, sameTarget: sameTarget), let key else { return false }
        addAttachments(key, pick: pick, picked: files, selection: selection, preparation: preparation)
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
        if let cached = attachCapsCache[wanted], !asked {
            state.caps = cached
            state.revision = wanted
            state.failed = false
            if attachStates[key] != state { attachStates[key] = state }
            return
        }
        if state.caps == nil, let cached = attachCapsCache[wanted] {
            state.caps = cached
        }
        guard state.revision != wanted || (state.caps == nil && (asked || !state.failed)) else {
            if attachStates[key] != state { attachStates[key] = state }
            return
        }
        // A new selection starts from cache (if known); the same one read again keeps what it knew until the answer comes.
        if !state.revision.hasPrefix(selected + "|") { state.caps = attachCapsCache[wanted] }
        state.revision = wanted; state.failed = false; attachStates[key] = state
        let current = generation, reading = contentGeneration
        do {
            let caps = try await workspace.attachmentCapabilities(selection: selection, sessionId: sessionOf(key))
            guard generation == current, contentGeneration == reading, attachStates[key]?.revision == wanted else { return }
            attachCapsCache[wanted] = caps
            attachStates[key]?.caps = caps
        } catch {
            guard generation == current, contentGeneration == reading, attachStates[key]?.revision == wanted else { return }
            attachStates[key]?.failed = true
            if [NativeFailure.expired, .forbidden, .contextChanged].contains(error as? NativeFailure) { report(error) }
        }
    }

    /**
     * A picker can dismiss before its files are ready. Reserve the rows until each pick reaches the upload queue
     * or reports a refusal, retaining the order of the selection.
     */
    func beginAttachmentPrep(
        key: String?,
        selection: NativeJSON?,
        harness: NativeJSON,
        host: UUID,
        reading: UUID,
        window: UUID,
        count: Int,
        work: @escaping @Sendable (@escaping @MainActor @Sendable (PhonePicked) -> Void) async -> Void
    ) {
        guard let key, count > 0 else { return }
        guard !attachLocked(key) else {
            // A dismissed document picker can still own temporary copies. Let its cancellation clean them up.
            let discarded = Task { await work { PhoneAttachStage.remove($0.file) } }
            discarded.cancel()
            return
        }
        let jobId = UUID()
        if attachPreparingCount(key) == 0, attachTrays[key]?.note != nil { attachTrays[key]?.note = nil }
        attachPreparing[key, default: 0] += count
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            var remaining = count
            defer {
                // A dismissed picker must not decrement a newer job that reused the tray.
                if self.attachPrepJobs[key]?.removeValue(forKey: jobId) != nil, remaining > 0, let cur = self.attachPreparing[key] {
                    let next = max(0, cur - remaining)
                    self.attachPreparing[key] = next > 0 ? next : nil
                }
                if self.attachPrepJobs[key]?.isEmpty == true { self.attachPrepJobs[key] = nil }
            }
            if self.attachState(key).caps == nil, let selection {
                await self.loadAttachCaps(key, selection: selection, harness: harness, asked: true)
            }
            await work { [weak self] picked in
                guard let self, self.attachPrepJobs[key]?[jobId] != nil, !Task.isCancelled else {
                    PhoneAttachStage.remove(picked.file)
                    return
                }
                let accepted = self.finishAttachmentIntake(
                    key,
                    selection: selection,
                    host: host,
                    reading: reading,
                    window: window,
                    pick: .files(1),
                    picked: [picked],
                    preparation: jobId
                )
                if !accepted, self.generation == host, self.hasContentWindow, self.privateSnapshot.accepts(window) {
                    self.attachTrays[key, default: PhoneAttachTray()].note = "附件未能添加，请检查连接和当前模型后重新选择。"
                }
                if remaining > 0, let current = self.attachPreparing[key] {
                    remaining -= 1
                    self.attachPreparing[key] = current > 1 ? current - 1 : nil
                }
            }
        }
        attachPrepJobs[key, default: [:]][jobId] = task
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
    private func addAttachments(_ key: String, pick: PhoneAttachPick, picked: [PhonePicked], selection: NativeJSON?, preparation: UUID?) {
        var tray = tray(key)
        let drop = { for item in picked { PhoneAttachStage.remove(item.file) } }
        let registered = preparation.flatMap { attachPrepJobs[key]?[$0] } != nil
        guard registered || !attachLocked(key) else { drop(); tray.note = PhoneAttachments.lockedWords; attachTrays[key] = tray; return }
        // A later successful item must not hide an earlier refusal from the same picker.
        let note = PhoneAttachments.pickNote(pick)
        if note != nil || attachPreparingCount(key) == 0 { tray.note = note }
        // Nothing to add is said, never silent; a selection the Host cannot check against is said too.
        guard note == nil, !picked.isEmpty else { drop(); attachTrays[key] = tray; return }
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
        for id in added { startUpload(key, id: id, selection: selection, preparation: preparation) }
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
    func startUpload(_ key: String, id: UUID, selection: NativeJSON, acknowledge: Bool = false, preparation: UUID? = nil) {
        guard let workspace, !attachLocked(key) || preparation.flatMap({ attachPrepJobs[key]?[$0] }) != nil else { return }
        if acknowledge { attachTrays[key]?.acknowledge(id) }
        attachTrays[key]?.set(id, .uploading(0))
        let current = generation, previous = uploadTail, sessionId = sessionOf(key)
        let job = Task { @MainActor in
            // Waiting behind the upload before it, yet a cancel of this row answers at once.
            await settledOrCancelled(previous)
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
        // A row cancelled in the queue ends before the upload ahead of it: the next one still waits for both.
        uploadTail = Task { await previous?.value; await job.value }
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
    /** First-message editors have local fields. Freeze that exact value before the first suspension. */
    func beginFirstAttachments(_ key: String, owner: UUID, prompt: String, destination: PhoneStart.Destination? = nil) -> Bool {
        guard hasContentWindow, canRun, canBeginAttachmentSend(key) else { return false }
        heldDrafts.set(prompt, for: key, opening: heldDrafts.opening, permitted: true, destination: destination)
        return beginAttachmentSend(key, owner: owner, prompt: prompt)
    }

    /** Reserve both halves at the tap. The user can start another draft before any upload finishes. */
    func beginAttachmentSend(_ key: String, owner: UUID, prompt: String) -> Bool {
        guard canBeginAttachmentSend(key), hasAttachments(key), hasContentWindow else { return false }
        if case let .failure(.reason(words)) = tray(key).sendable(attachState(key).caps) {
            attachTrays[key]?.note = words
            return false
        }
        guard heldDrafts.reserve(for: key, owner: owner, matching: prompt) else { return false }
        attachSending[key] = owner
        return true
    }
    func uploadingPrompt(for key: String) -> (requestId: String, text: String)? {
        guard hasContentWindow, let owner = attachSending[key], let text = heldDrafts.reserved(for: key, owner: owner) else { return nil }
        return (owner.uuidString, text)
    }
    /** Wait for the original rows, without moving them or changing the upload jobs' identities. */
    func attachmentsToSend(_ key: String, target: String?, owner: UUID, expected: Int? = nil) async -> Result<[String], PhoneAttachBlock> {
        if let expected {
            guard attachSending[key] == owner, expected > 0 else { return .failure(.waiting) }
            // No new picker can join once reserved. A skipped, refused or missing row cancels the whole send.
            if let jobs = attachPrepJobs[key] {
                for job in jobs.values { await job.value }
            }
            guard attachSending[key] == owner else { return .failure(.reason(PhoneAttachSend.movedWords)) }
            guard tray(key).items.count == expected, attachPreparingCount(key) == 0 else {
                let words = tray(key).note ?? "有附件未能添加，消息未发送。请检查附件后重试。"
                attachTrays[key, default: PhoneAttachTray()].note = words
                return .failure(.reason(words))
            }
        } else {
            guard canSubmitAttachments(key) else { return .failure(.waiting) }
            attachSending[key] = owner
        }
        let host = generation, window = privateSnapshot.epoch
        let plan = PhoneAttachSend(target: target, tray: tray(key))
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
    func endAttachmentSend(_ key: String, owner: UUID) {
        // A write that reached pending has already claimed its draft, including a lost receipt.
        heldDrafts.restoreReservation(for: key, owner: owner)
        PhoneAttachments.releaseSend(key, owner: owner, locks: &attachSending)
    }
    /** A place's composer went away: its uploads stop, and the Host's unsent drafts are dropped. */
    func dropAttachments(_ key: String) {
        if let jobs = attachPrepJobs.removeValue(forKey: key) {
            for job in jobs.values { job.cancel() }
        }
        attachPreparing[key] = nil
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
    func attachmentsSent(_ key: String) {
        if let jobs = attachPrepJobs.removeValue(forKey: key) {
            for job in jobs.values { job.cancel() }
        }
        attachPreparing[key] = nil
        attachTrays[key]?.clear()
        attachTrays[key] = nil
    }
    /** Staged files go with the window, the computer or the lock; the Host's drafts expire there on their own. */
    func clearAttachments() {
        for jobs in attachPrepJobs.values {
            for job in jobs.values { job.cancel() }
        }
        attachPrepJobs = [:]
        attachPreparing = [:]
        for job in uploadJobs.values { job.cancel() }
        for (key, owner) in attachSending { heldDrafts.restoreReservation(for: key, owner: owner) }
        uploadJobs = [:]; uploadTail = nil; attachTrays = [:]; attachStates = [:]; attachCapsCache = [:]; attachSending = [:]
        PhoneAttachStage.purge(); PhonePictures.clear()
    }
}
