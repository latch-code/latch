import Foundation
import LatchNativeCore

/** The session diff to open and where to return after reading it. */
struct PhoneReviewTarget: Hashable {
    let sessionId: String
    var fromConversation = false
    var scope: PhoneReviewScope = .turn
    /** A file to land on, from 提交's list. */
    var file: String?
    var turnId: String?
    var work: PhoneWorkReadStamp?
    var taskReview: Bool { work != nil }
}

/** 交给代码任务… from one turn: the messages it can carry. */
struct PhoneHandoffDraft: Identifiable {
    let sourceSessionId: String
    let materials: [PhoneHandoffMessage]
    let id = UUID()
}

/** How a write the page waits on ended. */
enum PhoneWriteOutcome {
    case done(NativeJSON)
    /** The Host said no, in its own words. */
    case refused(NativeHostRefusal)
    /** No answer: kept with its request ID until the same request is sent again. A retry the Host refused without settling
     * it carries that refusal, shown under the row. */
    case unknown(NativeHostRefusal?)
    case failed(Error)
}

extension PhoneModel {
    func resetReview() {
        turnBatchTask?.cancel(); turnBatchTask = nil; turnBatchQueue.removeAll()
        reviewTarget = nil; reviewShortcuts = [:]; turnRecords = [:]; turnReads = []; seenState = nil; hostNotice = nil; lostSessions = []; historyCloser = PhoneHistoryCloser()
        sessionHandoffs = nil; handoffSignature = ""; handoffDraft = nil; editPaths = [:]
    }

    /**
     * A write of the review, the commit page, the editor or a handoff: the same window, receipts and one-at-a-time rule as
     * a message, with the Host's refusal handed back instead of said in an alert, and the Host read again either way.
     */
    func write(_ request: NativePendingWrite, timeout: Int64 = 15, retryAnswered: (@Sendable (NativeHostRefusal) -> Bool)? = nil,
        refresh again: Bool = true, on transport: NativeTransportEpoch? = nil, mustBePending: Bool = false, permitted: () -> Bool = { true }) async -> PhoneWriteOutcome {
        guard let workspace else { return .failed(NativeFailure.unavailable) }
        let current = generation
        let window = privateSnapshot.epoch, originalLease = transport == nil ? nil : bodyLease
        func sameWorkWindow() -> Bool {
            guard let transport else { return true }
            guard let originalLease, originalLease.valid, bodyLease?.sameWindow(as: originalLease) == true else { return false }
            return generation == current && installedTransport === transport && transport.valid && privateSnapshot.accepts(window)
        }
        guard transportReady else { return .failed(CancellationError()) }
        // Busy from the first moment, so 放弃这次结果 cannot drop a write this is about to send.
        guard !busy else { return .failed(NativeFailure.resultUnknown) }
        busy = true; defer { if generation == current { busy = false } }
        do {
            guard canRun else { throw NativeFailure.forbidden }
            if let transport {
                guard installedTransport === transport, sameWorkWindow(), permitted() else { throw NativeFailure.expired }
                let saved = try await workspace.pendingWrites()
                guard sameWorkWindow(), !Task.isCancelled,
                      privateSnapshot.mayRestorePending(saved, captured: window, permitted: permitted(), retry: mustBePending ? request : nil)
                else { throw CancellationError() }
                pending = saved
            } else { try await ensureVerified() }
            guard current == generation, transportReady else { throw CancellationError() }
            // An earlier write without an answer goes first: the core keeps one unconfirmed write at a time.
            guard pending.allSatisfy({ $0.requestId == request.requestId }) else { return .failed(NativeFailure.resultUnknown) }
        } catch { return .failed(error) }
        if !pending.contains(where: { $0.requestId == request.requestId }) { pending.append(request) }
        do {
            let value = try await workspace.submit(request, timeoutSeconds: timeout, explain: true, retryAnswered: retryAnswered,
                on: transport, expectedLease: originalLease, mustBePending: mustBePending)
            guard generation == current else { return .failed(NativeFailure.unavailable) }
            pending.removeAll { $0.requestId == request.requestId }
            guard sameWorkWindow() else { return .failed(CancellationError()) }
            if again { busy = false; await refresh() }
            guard sameWorkWindow() else { return .failed(CancellationError()) }
            return .done(value)
        } catch let unsettled as NativeUnsettledRefusal {
            guard sameWorkWindow() else { return .unknown(nil) }
            return .unknown(unsettled.refusal)
        } catch let refusal as NativeHostRefusal {
            guard generation == current else { return .failed(NativeFailure.unavailable) }
            pending.removeAll { $0.requestId == request.requestId }
            guard sameWorkWindow() else { return .failed(CancellationError()) }
            if again { busy = false; await refresh() }
            guard sameWorkWindow() else { return .failed(CancellationError()) }
            return .refused(refusal)
        } catch {
            guard generation == current else { return .failed(error) }
            if (error as? NativeFailure) == .resultUnknown || (mustBePending && PhoneSessionFollows.recognizes(request)) { return .unknown(nil) }
            pending.removeAll { $0.requestId == request.requestId }
            if (error as? NativeFailure) == .expired { report(error) }
            return .failed(error)
        }
    }
    /** 重试这次提交: the same request; a Git, file or handoff write waits as long as the Host gives it and reads its receipt. */
    func retryPending(_ request: NativePendingWrite) async {
        if PhoneSessionFollows.recognizes(request) {
            if let words = await updateSessionFollow(request, retry: true) { error = words }
            return
        }
        if PhoneWorkChange(request) != nil {
            if let words = await retryWorkChange(request) { error = words }
            return
        }
        if PhoneHistory.isImport(request) {
            let current = historySelection()
            let (outcome, retry) = await importHistory(request)
            guard current() else { return }
            switch outcome {
            case let .done(value): if let taskId = PhoneHistory.importedTask(value) { flushHistoryCloses(); await openImported(taskId) }
            case let .refused(refusal):
                releaseImportPreview(request)
                switch PhoneHistory.outcome(refusal, retry: retry) {
                case let .open(taskId): await openImported(taskId)
                case .notDone: notify(PhoneHistory.notDoneWords)
                case .deletedSince: notify(PhoneHistory.deletedSinceWords)
                default: notify(refusal.message.isEmpty ? "没有接入" : refusal.message)
                }
            case let .failed(failure): releaseImportPreview(request); report(failure)
            case let .unknown(refusal): if let refusal, !refusal.message.isEmpty { error = "结果未确认 · " + refusal.message }
            }
            return
        }
        if PhoneAgentWrites.handles(request) || PhoneHelperCreate.isCreation(request) {
            switch await writeAgent(request) {
            case let .refused(words): notify(words)
            case .changed: notify("已在别处修改")
            case .done, .unknown: break
            }
            return
        }
        let special = PhoneDelivery.pendingWords(request) ?? PhoneFileEdit.pendingWords(request) ?? PhoneHandoffs.pendingWords(request) ?? PhoneReview.pendingWords(request)
        guard special != nil else { await submit(request); return }
        switch await write(request, timeout: PhoneDelivery.timeout(request), retryAnswered: PhoneDelivery.retryAnswered(request)) {
        case let .refused(refusal): notify(refusal.message.isEmpty ? "没有完成" : refusal.message)
        case let .failed(failure): report(failure)
        case .done, .unknown: break
        }
    }
    /** A pending write the Host now holds and answers itself; this device's copy is dropped, never sent again. */
    func settle(_ request: NativePendingWrite) async {
        guard !busy else { return }
        _ = await drop(request)
    }
    /** This device's copy gone, or false when the core kept it (a write of it is under way). */
    private func drop(_ request: NativePendingWrite) async -> Bool {
        guard let workspace else { return false }
        do { try await workspace.settlePending(request.requestId) } catch { return false }
        pending.removeAll { $0.requestId == request.requestId }
        editPaths.removeValue(forKey: request.requestId)
        return true
    }
    /**
     * The words for what is there now, once the write is dropped; nil when it was not (busy, the Mac away, a check that
     * could not finish), so the write and its retry stay. Busy for the whole check, so no retry starts meanwhile.
     */
    func checkAndDrop(_ request: NativePendingWrite) async -> String? {
        guard pending.contains(where: { $0.requestId == request.requestId }), !busy else { return nil }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        if PhoneDelivery.isStage(request) { return await drop(request) ? "已按电脑上现在的暂存状态显示" : nil }
        guard let save = PhoneFileEdit.pendingSave(request), let workspace, let sessionId = request.path.split(separator: "/").dropFirst(3).first.map(String.init),
              let path = editPaths[request.requestId] else {
            // The editor that sent it is gone with its file's name: nothing left to compare it with.
            return await drop(request) ? PhoneFileEdit.uncheckable : nil
        }
        do {
            try await ensureVerified()
            let resolved: NativeJSON
            do { resolved = try await workspace.resolveFile(sessionId: sessionId, reference: path.reference, rootId: path.root) }
            catch NativeFailure.unsupported, NativeFailure.forbidden { resolved = .null }
            let meta = resolved["files"].array.first?["file"] ?? .null
            // Deleted, renamed, refused or past 1 MiB: nothing can be compared, and the write must not block every other.
            guard resolved["files"].array.first?["status"].string == "ok", let handle = meta["handle"].string, let etag = meta["etag"].string,
                  let size = meta["size"].integer, size <= UInt64(PhoneFileEdit.limit) else {
                return await drop(request) ? PhoneFileEdit.uncheckable : nil
            }
            let bytes = size == 0 ? Data() : try await workspace.fileBytes(handle: handle, etag: etag, offset: 0, count: Int(size))
            guard generation == current, await drop(request) else { return nil }
            return PhoneFileEdit.checkWords(saved: PhoneFileEdit.settled(content: save.content, current: bytes))
        } catch { return nil }
    }
    /** A read of the review's routes inside the window; errors are the caller's to show. */
    func reviewRead(_ path: String, work: PhoneWorkReadStamp? = nil) async throws -> NativeJSON {
        try await reviewRead(path, work: work, prepare: { $0 })
    }

    /** Sort the listing and decode file lines off the main actor, before the final window and navigation checks. */
    nonisolated private static func prepareReview<Value: Sendable>(_ value: NativeJSON,
        with prepare: @Sendable (NativeJSON) -> Value) async throws -> Value {
        try Task.checkCancellation()
        return prepare(value)
    }

    func reviewRead<Value: Sendable>(_ path: String, work: PhoneWorkReadStamp?,
        prepare: @Sendable (NativeJSON) -> Value) async throws -> Value {
        #if LATCH_SCREENS
        if staged { return try await Self.prepareReview(ScreensStage.review(path, model: self), with: prepare) }
        #endif
        guard let workspace else { throw NativeFailure.unavailable }
        if work == nil { try await ensureVerified() }
        guard hasContentWindow else { throw NativeFailure.expired }
        let host = generation, network = networkGeneration, window = privateSnapshot.epoch
        let route = workPath.last, navigation = workPathGeneration
        func currentWork() -> Bool {
            guard let work else { return true }
            guard let itemId = workItemId, let route, case .review = route,
                  work == workStamp(itemId), navigation == workPathGeneration else { return false }
            return workDestinationAllowed(route, itemId: itemId)
        }
        guard currentWork() else { throw CancellationError() }
        let raw = try await workspace.read(path, body: true, on: work?.transport)
        let value = try await Self.prepareReview(raw, with: prepare)
        guard !Task.isCancelled, host == generation, network == networkGeneration,
              privateSnapshot.accepts(window), hasContentWindow, currentWork() else { throw CancellationError() }
        return value
    }

    @discardableResult func publishReview(_ work: PhoneWorkReadStamp?, _ apply: () -> Void) -> Bool {
        if let work {
            guard let itemId = workItemId, let route = workPath.last, case .review = route,
                  workDestinationAllowed(route, itemId: itemId) else { return false }
            return publishWork(work, itemId: itemId, apply)
        }
        guard !Task.isCancelled else { return false }
        apply(); return true
    }

    // MARK: seen, and the list's shortcut

    func loadSeen() async {
        guard seenState == nil, let workspace else { return }
        let current = generation
        if let value = try? await workspace.seen(), current == generation {
            seenState = value
            if let pruned = value.pruned(snapshot["tasks"].array), !snapshot["tasks"].array.isEmpty { seenState = pruned; try? await workspace.storeSeen(pruned) }
            refreshReviewShortcuts()
        }
    }
    @discardableResult func markSeen(_ id: String) -> Bool {
        guard let workspace, let updated = summary(of: id)["updatedAt"].string, let next = seenState?.marking(id, updatedAt: updated) else { return false }
        seenState = next
        Task { try? await workspace.storeSeen(next) }
        refreshReviewShortcuts()
        return true
    }
    /** 标为未读: only this device's record moves; the Host keeps no read state. */
    @discardableResult func markUnread(_ id: String) -> Bool {
        guard let workspace, let updated = summary(of: id)["updatedAt"].string, let next = seenState?.unmarking(id, updatedAt: updated) else { return false }
        seenState = next
        Task { try? await workspace.storeSeen(next) }
        refreshReviewShortcuts()
        return true
    }
    /** 标为已读 or 标为未读 from the list, synchronized with Notification Center, icon badge, and Host `attend` (with 5 s 撤销). */
    func toggleSeen(_ id: String) {
        let task = summary(of: id)
        if unread(task) {
            if markSeen(id) {
                let ledger = PhoneNotificationLedger.shared
                let current = ledger.summary(computer: selectedHost?.id, snapshot: snapshot, privateConfirmed: notifiesPrivate)
                let newlyRead = ledger.markSessionRead(id, in: current)
                PhonePush.shared.retractDelivered(forSession: id, computer: selectedHost?.id)
                if !newlyRead.isEmpty { attendNotifications(entries: newlyRead) }
                reconcileIconBadgeAfterUserRead()
                let markedIds = newlyRead.map(\.id)
                offerUndo("已标为已读") { [weak self] in
                    guard let self else { return }
                    _ = self.markUnread(id)
                    if !markedIds.isEmpty {
                        PhoneNotificationLedger.shared.unmarkRead(markedIds)
                        self.reconcileIconBadgeAfterUserRead()
                    }
                }
            }
        } else if markUnread(id) {
            offerUndo("已标为未读") { [weak self] in _ = self?.markSeen(id) }
        }
    }
    /** Immediately synchronizes SpringBoard's icon badge and Lock Screen retraction right after an explicit user read action. */
    func reconcileIconBadgeAfterUserRead() {
        #if LATCH_SCREENS
        if staged { return }
        #endif
        let push = PhonePush.shared
        guard hasLiveSnapshot else {
            push.invalidateBadgeMemo()
            return
        }
        let summary = PhoneNotificationLedger.shared.summary(
            computer: selectedHost?.id,
            snapshot: snapshot,
            privateConfirmed: notifiesPrivate
        )
        let otherUrgent = otherComputerGroups.reduce(0) { $0 + $1.items.count }
        let badge = PhoneBadgePolicy.iconBadge(mode: push.badgeMode, summary: summary, otherComputerUrgentCount: otherUrgent)
        push.syncBadge(count: badge, force: true)
        push.retractDeliveredIfNeeded(activeCount: summary.urgentBadgeCount, badgeCount: badge, host: selectedHost, force: badge == 0)
    }
    func unread(_ task: NativeJSON) -> Bool { seenState?.unread(task) ?? false }
    /**
     * 「复核 N 处改动」 for the list's rows: each candidate's turn records are read once per `updatedAt`, only where this
     * device may read them; the others go by the snapshot's note counts. Until its records come a row offers nothing.
     */
    func refreshReviewShortcuts() {
        guard seenState != nil else { Task { await loadSeen() }; return }
        let candidates = PhoneReview.candidates(snapshot) { unread($0) }
        let reads = PhoneReview.readsTurns(snapshot) && verifiedUntil != nil
        var next: [String: String] = [:]
        var missing: [(id: String, key: String)] = []
        for task in candidates {
            guard let id = task["id"].string else { continue }
            let key = id + "\n" + (task["updatedAt"].string ?? "")
            if reads, turnRecords[key] == nil {
                if turnReads.insert(key).inserted { missing.append((id, key)) }
                continue
            }
            if let label = PhoneReview.shortcut(task, unread: unread(task), turns: reads ? turnRecords[key] ?? nil : nil, counts: PhoneReview.counts(snapshot, id)) {
                next[id] = label
            }
        }
        if next != reviewShortcuts { reviewShortcuts = next }
        if !missing.isEmpty { enqueueTurnReads(missing) }
    }
    private func enqueueTurnReads(_ items: [(id: String, key: String)]) {
        turnBatchQueue.append(contentsOf: items)
        guard turnBatchTask == nil, let workspace else { return }
        let current = generation
        turnBatchTask = Task { [weak self] in
            defer { if self?.generation == current { self?.turnBatchTask = nil } }
            while let self, !Task.isCancelled, self.generation == current, !self.turnBatchQueue.isEmpty {
                let batch = Array(self.turnBatchQueue.prefix(4))
                self.turnBatchQueue.removeFirst(batch.count)
                var settledAny = false
                for item in batch {
                    guard !Task.isCancelled, self.generation == current else { return }
                    let settled = await self.fetchSingleTurnRecord(item.id, key: item.key, workspace: workspace, current: current)
                    if settled { settledAny = true }
                }
                if settledAny, self.generation == current, !Task.isCancelled {
                    self.refreshReviewShortcuts()
                }
            }
        }
    }
    private func fetchSingleTurnRecord(_ id: String, key: String, workspace: NativeWorkspace, current: UUID, attempt: Int = 0) async -> Bool {
        await BackgroundStreamGate.shared.acquire()
        let result: Result<[NativeJSON]?, Error>
        do {
            let value = try await workspace.read(try PhoneReview.turnsPath(id), body: true)
            await BackgroundStreamGate.shared.release()
            let turns = Array(value["turns"].array.prefix(64))
            result = .success(turns)
        } catch {
            await BackgroundStreamGate.shared.release()
            result = .failure(error)
        }
        guard current == generation, !Task.isCancelled else { return false }
        switch result {
        case let .success(turns):
            if turns?.last?["state"].string == "running", attempt < 20 {
                Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(1500))
                    guard let self, self.generation == current, !Task.isCancelled else { return }
                    if await self.fetchSingleTurnRecord(id, key: key, workspace: workspace, current: current, attempt: attempt + 1) {
                        self.refreshReviewShortcuts()
                    }
                }
                return false
            }
            turnRecords[key] = .some(turns)
            return true
        case .failure:
            turnRecords[key] = .some(nil)
            return true
        }
    }
    func openReview(_ id: String, fromConversation: Bool = false) {
        reviewTarget = PhoneReviewTarget(sessionId: id, fromConversation: fromConversation)
        markSeen(id)
    }

    // MARK: handoffs

    /** The open session's handoffs, read when the snapshot's summaries for it change. */
    func loadHandoffs(_ id: String) async {
        let signature = PhoneHandoffs.involved(snapshot, sessionId: id)
        guard snapshot["catalog"]["features"]["handoffs"].bool || !signature.isEmpty, verifiedUntil != nil else { return }
        if signature.isEmpty { sessionHandoffs = (id, []); handoffSignature = id; return }
        guard handoffSignature != id + signature || sessionHandoffs?.sessionId != id, let workspace else { return }
        let current = generation, reading = contentGeneration
        await yieldWhileOpeningPrimaryBody()
        guard !Task.isCancelled, current == generation, reading == contentGeneration, sessionId == id else { return }
        do {
            let value = try await workspace.read(try PhoneHandoffs.listPath(id), body: true)
            guard current == generation, reading == contentGeneration, sessionId == id else { return }
            sessionHandoffs = (id, Array(value["handoffs"].array.prefix(256))); handoffSignature = id + signature
        } catch {}
    }
    var openHandoffs: [NativeJSON] { sessionHandoffs?.sessionId == sessionId ? sessionHandoffs?.list ?? [] : [] }

    /** Text into a session's composer draft, never sent: the hook output, or a returned result as a quote. */
    func addToDraft(_ text: String, session id: String) {
        draftInserts[id] = (draftInserts[id].map { $0 + "\n\n" } ?? "") + text
    }
    /** What was put into this session's draft from elsewhere, once, inside a window. */
    func takeInsert(for id: String?) -> String? {
        guard verifiedUntil != nil, let id else { return nil }
        return draftInserts.removeValue(forKey: id)
    }
}
