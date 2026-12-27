import Foundation
import LatchNativeCore

/** Only identities go on the navigation stack. Each page's content is read again in its own window. */
enum PhoneWorkDestination: Hashable {
    case source(PhoneWorkSource)
    case session(String)
    case reply(post: String, message: String, source: PhoneWorkSource)
    case review(session: String, turn: String?)
    case evidence(session: String)
    case commit(session: String, sha: String)
    case commitFile(session: String, sha: String, path: String)
    case pullRequest(session: String, number: UInt64)
    case checkLog(session: String, number: UInt64, sha: String, job: String)

    var openedSession: String? {
        switch self {
        case let .source(source): source.sessionId
        case let .session(id): id
        default: nil
        }
    }

    var sourceSession: String {
        switch self {
        case let .source(source), let .reply(_, _, source): source.sessionId
        case let .session(id), let .review(id, _), let .evidence(id), let .commit(id, _),
             let .commitFile(id, _, _), let .pullRequest(id, _), let .checkLog(id, _, _, _): id
        }
    }

    var requiresMember: Bool {
        switch self {
        case .evidence, .commit, .commitFile, .pullRequest, .checkLog, .review(_, nil): true
        default: false
        }
    }
}

struct PhoneWorkDecisionContext {
    let itemId: String
    let source: PhoneWorkSource
    let stamp: PhoneWorkReadStamp
    let navigation: UUID

    func decision(in model: PhoneModel) -> PhoneDecisionContext {
        PhoneDecisionContext(sessionId: source.sessionId, runId: source.runId) { model.permitsWorkDecision(self) }
    }
}

/** Window-scoped in-memory cache entry for instant 0ms WorkItem reopen without flashing a spinner. */
struct CachedWorkItemReadout {
    let host: UUID
    let window: UUID
    let detail: PhoneWorkItemDetail
    var posts: [PhoneWorkPost]
    var before: String?
    let threadRevision: UInt64
    var attention: PhoneWorkPost?
}

extension PhoneModel {
    var offersWorkItems: Bool {
        PhoneWorkItems.supported(snapshot) && hasScope("view") && snapshot["device"]["status"].string == "active"
    }
    var offersWorkProposals: Bool {
        offersWorkItems && PhoneWorkItems.supportsProposals(snapshot)
    }
    var mayReadPrivateWork: Bool {
        connected && workTransportReady && hasContentWindow && privateSnapshot.confirmed && snapshot["device"]["dataScope"].string == "all"
    }
    var workWindowOpen: Bool {
        connected && workTransportReady && hasContentWindow && privateSnapshot.confirmed
    }
    /** Nothing to unlock yet: the window is opening, or its connection is coming back. Offline keeps the interruption, not the wait. */
    var workReadPending: Bool {
        verifying || openingWorkWindow || reopeningContent || resumingHold || (connected && restoringTransport)
    }
    private var workTransportReady: Bool {
        #if LATCH_SCREENS
        if staged { return true }
        #endif
        return installedTransport?.valid == true
    }

    /** Per-snapshot memoized Kanban board projection (O(1) across SwiftUI renders and streaming ticks). */
    func boardSnapshot() -> PhoneBoardSnapshot {
        guard offersWorkItems else { return PhoneBoardSnapshot(snapshot: .null, privateAllowed: false, windowOpen: false) }
        let priv = mayReadPrivateWork
        let open = workWindowOpen
        if let hit = boardSnapshotCache, hit.privateAllowed == priv, hit.windowOpen == open {
            return hit.value
        }
        let built = PhoneBoardSnapshot(snapshot: snapshot, privateAllowed: priv, windowOpen: open)
        boardSnapshotCache = (priv, open, built)
        return built
    }

    var workItems: [PhoneWorkItemSummary] {
        guard offersWorkItems else { return [] }
        return boardSnapshot().items
    }

    /** O(1) dictionary lookup via memoized `boardSnapshot`. */
    func workItem(_ id: String) -> PhoneWorkItemSummary? {
        guard offersWorkItems else { return nil }
        return boardSnapshot().itemsById[id]
    }

    func showWorkItems(_ show: Bool) {
        guard show != workItemsShown, !show || offersWorkItems else { return }
        if show {
            if sessionId != nil { closeSession() }
            reviewTarget = nil
        } else {
            selectWorkItem(nil)
            selectBoardSession(nil)
        }
        workItemsShown = show
        if show, connected, workTransportReady, (!hasContentWindow || !privateSnapshot.confirmed), !PhoneFaceID.isOn, !openingWorkWindow {
            openingWorkWindow = true
            Task { await openWorkWindow(prearmed: true) }
        }
    }

    func selectWorkItem(_ id: String?) {
        guard id == nil || (offersWorkItems && id.flatMap(workItem) != nil) else { return }
        if id != nil && boardSessionId != nil { selectBoardSession(nil) }
        guard id != workItemId else { return }
        setWorkPath([])
        workSelection = UUID()
        workItemId = id
    }

    /** Opens or closes a standalone session card directly inside the Kanban board stack. */
    func selectBoardSession(_ id: String?) {
        if let id {
            guard offersWorkItems, PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: id) else { return }
            if workItemId != nil {
                setWorkPath([])
                workItemId = nil
                workSelection = UUID()
            }
            guard id != boardSessionId else { return }
            boardSessionId = id
            sessionId = id
            detailFailed = nil
            contentGeneration = UUID()
            PreviewFiles.clear()
            if transportReady, projectListConfirmed, hasContentWindow, let hit = cachedSessionBody(id) {
                applyCachedDetail(hit)
            } else {
                detail = .null
            }
            Task { await openSession(id) }
        } else {
            guard boardSessionId != nil else { return }
            let previous = boardSessionId
            boardSessionId = nil
            if let previous, sessionId == previous { closeSession() }
        }
    }

    func setWorkPath(_ next: [PhoneWorkDestination]) {
        let previous = workPath.reversed().compactMap(\.openedSession).first
        workPath = next
        if let previous, sessionId == previous, !next.contains(where: { $0.openedSession == previous }) { closeSession() }
    }

    func withdrawWorkSessionBody() -> Bool {
        guard let sessionId,
              workPath.contains(where: { $0.openedSession == sessionId }) || boardSessionId == sessionId else { return false }
        detail = .null; detailFailed = nil; contentGeneration = UUID()
        cancelPreview(); PreviewFiles.clear()
        return true
    }

    func clearWorkContent() {
        clearWorkItemCache()
        workBoardFilter.clearAll()
        workBoardFocusedGroup = nil
        workBoardFocusInitialized = false
        if withdrawWorkSessionBody() { sessionId = nil }
        workPath = []
    }

    func clearWorkItemCache() {
        workItemPrefetchTask?.cancel()
        workItemPrefetchTask = nil
        for (_, inflight) in inflightWorkItemLoads { inflight.task.cancel() }
        inflightWorkItemLoads.removeAll()
        workItemReadCache.removeAll()
        workItemReadOrder.removeAll()
    }

    func cachedWorkItem(_ itemId: String, stamp: PhoneWorkReadStamp) -> CachedWorkItemReadout? {
        guard let hit = workItemReadCache[itemId],
              hit.host == stamp.host, hit.window == stamp.window,
              !hit.detail.item.isPrivate || mayReadPrivateWork else { return nil }
        return hit
    }

    func storeCachedWorkItem(
        _ itemId: String,
        stamp: PhoneWorkReadStamp,
        detail: PhoneWorkItemDetail,
        posts: [PhoneWorkPost],
        before: String?,
        threadRevision: UInt64,
        attention: PhoneWorkPost?
    ) {
        guard hasContentWindow, privateSnapshot.confirmed, stamp.window == privateSnapshot.epoch, stamp.host == generation else { return }
        workItemReadCache[itemId] = CachedWorkItemReadout(
            host: stamp.host, window: stamp.window, detail: detail, posts: posts,
            before: before, threadRevision: threadRevision, attention: attention
        )
        workItemReadOrder.removeAll { $0 == itemId }
        workItemReadOrder.append(itemId)
        while workItemReadOrder.count > 16 {
            let evicted = workItemReadOrder.removeFirst()
            workItemReadCache.removeValue(forKey: evicted)
        }
    }

    /** Singleflights initial WorkItem + posts fetches across predictive board prefetch and explicit user taps. */
    func fetchWorkItemAndPosts(_ itemId: String, stamp: PhoneWorkReadStamp, forItemView: Bool) async throws -> (PhoneWorkItemDetail, PhoneWorkPostPage) {
        if let existing = inflightWorkItemLoads[itemId], existing.stamp == stamp {
            return try await existing.task.value
        }
        let task = Task<(PhoneWorkItemDetail, PhoneWorkPostPage), Error> { @MainActor in
            defer {
                if self.inflightWorkItemLoads[itemId]?.stamp == stamp {
                    self.inflightWorkItemLoads.removeValue(forKey: itemId)
                }
            }
            if forItemView {
                async let itemJSON = self.readWork(.item(itemId), itemId: itemId, stamp: stamp)
                async let postsJSON = self.readWork(.posts(itemId, before: nil), itemId: itemId, stamp: stamp)
                let (rawItem, rawPosts) = try await (itemJSON, postsJSON)
                let detail = try PhoneWorkItemDetail(rawItem, itemId: itemId, privateAllowed: self.mayReadPrivateWork)
                let page = try PhoneWorkPostPage(rawPosts)
                return (detail, page)
            } else {
                guard let workspace = self.workspace, let transport = stamp.transport, transport.valid else {
                    throw NativeFailure.unavailable
                }
                async let itemJSON = workspace.readWork(.item(itemId), on: transport)
                async let postsJSON = workspace.readWork(.posts(itemId, before: nil), on: transport)
                let (rawItem, rawPosts) = try await (itemJSON, postsJSON)
                guard !Task.isCancelled, self.boardListStamp == stamp else { throw CancellationError() }
                let detail = try PhoneWorkItemDetail(rawItem, itemId: itemId, privateAllowed: self.mayReadPrivateWork)
                let page = try PhoneWorkPostPage(rawPosts)
                return (detail, page)
            }
        }
        inflightWorkItemLoads[itemId] = (stamp, task)
        return try await task.value
    }

    /** Opportunistically pre-warms top visible WorkItems in the current verified window so tapping opens in 0ms. */
    func prefetchWorkItems(_ itemIds: [String]) {
        #if LATCH_SCREENS
        if staged { return }
        #endif
        guard tab == .code, workItemsShown, workWindowOpen, !busy, !verifying,
              installedTransport?.valid == true,
              let stamp = boardListStamp else { return }
        let candidates = Array(itemIds.prefix(3)).filter { id in
            guard let summary = workItem(id) else { return false }
            if let hit = cachedWorkItem(id, stamp: stamp),
               hit.detail.item.revision >= summary.revision,
               hit.threadRevision >= (summary.threadRevision ?? 0) {
                return false
            }
            return true
        }
        guard !candidates.isEmpty else { return }
        workItemPrefetchTask?.cancel()
        workItemPrefetchTask = Task { [weak self] in
            // Let animations & list layout settle before spending radio/CPU.
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled, let self, self.boardListStamp == stamp else { return }
            for id in candidates {
                guard !Task.isCancelled, self.boardListStamp == stamp, !self.busy else { return }
                do {
                    let (detail, page) = try await self.fetchWorkItemAndPosts(id, stamp: stamp, forItemView: false)
                    guard !Task.isCancelled, self.boardListStamp == stamp else { return }
                    let posts = page.posts.map { $0.projectingSource(self.snapshot) }
                    self.storeCachedWorkItem(
                        id, stamp: stamp, detail: detail, posts: posts,
                        before: page.before, threadRevision: page.revision, attention: nil
                    )
                } catch {
                    if Task.isCancelled { return }
                }
            }
        }
    }

    func withdrawDisconnectedWork() {
        // An unchanged network interface and a still-valid lease are not a fresh WorkItem projection.
        workConnection = UUID()
        boardSnapshotCache = nil
        clearWorkContent()
        let offline = PhoneSessions.withoutTeams(snapshot)
        snapshot = PhoneWorkItems.supported(offline) ? PhoneWorkItems.withoutBody(offline) : offline
    }

    func workSourceVisibility(_ id: String) -> PhoneWorkSourceVisibility {
        PhoneWorkItems.sourceVisibility(snapshot, sessionId: id)
    }

    func workDestinationAllowed(_ destination: PhoneWorkDestination, itemId: String) -> Bool {
        guard let item = workItem(itemId), workSourceVisibility(destination.sourceSession) == .readable else { return false }
        return !destination.requiresMember || item.sessionIds.contains(destination.sourceSession)
    }

    func reconcileWorkSources(_ previous: [NativeJSON]) {
        guard workItemsShown else { return }
        let visible = Set(snapshot["tasks"].array.compactMap { $0["id"].string })
        if let boardSessionId, !visible.contains(boardSessionId) {
            selectBoardSession(nil)
        }
        guard let itemId = workItemId else { return }
        // Withdraw candidates even if a subsequent checkpoint restores the source before SwiftUI next draws.
        let gone = Set(previous.compactMap { $0["id"].string }).subtracting(visible)
        if !gone.isEmpty, workSources(itemId).map({ !$0.isDisjoint(with: gone) }) ?? true { workSelection = UUID() }
        let kept = Array(workPath.prefix { workDestinationAllowed($0, itemId: itemId) })
        if kept != workPath { setWorkPath(kept) }
    }

    /** Every session the open item draws from: its members, the pages over it, and what its last reading showed. Nil before one. */
    private func workSources(_ itemId: String) -> Set<String>? {
        guard let read = workItemReadCache[itemId], read.host == generation, read.window == privateSnapshot.epoch else { return nil }
        var sources = Set(read.detail.item.sessionIds)
        sources.formUnion(workItem(itemId)?.sessionIds ?? [])
        sources.formUnion(workPath.map(\.sourceSession))
        sources.formUnion(read.posts.compactMap(\.sourceSessionId))
        if let origin = read.detail.origin { sources.insert(origin.sessionId) }
        if let session = read.attention?.sourceSessionId { sources.insert(session) }
        return sources
    }

    func resetWorkItems() {
        clearWorkContent()
        boardSnapshotCache = nil
        boardSessionId = nil
        workItemId = nil; workItemsShown = false; workSelection = UUID()
    }

    /** Opening the window is a separate intent. Content reads never sign or reopen it. */
    func openWorkWindow(prearmed: Bool = false) async {
        guard tab == .code, workItemsShown, offersWorkItems, connected, workTransportReady,
              prearmed || !verifying else {
            if prearmed { openingWorkWindow = false }
            return
        }
        #if LATCH_SCREENS
        if staged {
            if prearmed { openingWorkWindow = false }
            ScreensStage.openWorkWindow(self)
            return
        }
        #endif
        let host = generation, selection = workSelection, connection = workConnection, transport = installedTransport
        func current() -> Bool {
            !Task.isCancelled && host == generation && selection == workSelection && connection == workConnection
                && installedTransport === transport && workTransportReady && connected && tab == .code && workItemsShown
        }
        openingWorkWindow = true
        defer { if host == generation { openingWorkWindow = false } }
        do {
            if let opening = teamListOpening, opening.transport === installedTransport {
                try? await opening.task.value
            }
            guard current() else { return }
            try await ensureVerified()
            guard current() else { return }
            if !privateSnapshot.confirmed || sessionId != nil {
                await refresh(includeSelectedBody: sessionId != nil)
            }
        } catch {
            guard current() else { return }
            if (error as? NativeFailure) != .declined, !wentAway(error) { report(error, retry: { @MainActor [weak self] in await self?.openWorkWindow() }) }
        }
    }

    func workStamp(_ itemId: String) -> PhoneWorkReadStamp? {
        guard workItemId == itemId, workItem(itemId) != nil else { return nil }
        return workListStamp
    }

    /** Stamp usable for board-level reads/writes (proposals, starting/editing items directly on the Kanban board). */
    var boardListStamp: PhoneWorkReadStamp? { workListStamp }

    var offersWorkCreation: Bool {
        tab == .code && workItemsShown && workTransportReady && offersWorkItems && canRun && PhoneWorkItems.supportsCreation(snapshot)
    }

    var workCreationStamp: PhoneWorkReadStamp? { offersWorkCreation ? workListStamp : nil }

    /**
     * The creation form holds only what the person typed, so it stays through a network or connection change and closes
     * with the computer, the content window or the selection. Sheets with text read from the Host need the exact stamp.
     */
    func keepsWorkCreation(_ opened: PhoneWorkReadStamp) -> Bool {
        tab == .code && workItemsShown && offersWorkItems && hasScope("run") && PhoneWorkItems.supportsCreation(snapshot)
            && opened.host == generation && opened.instance == snapshot["instanceId"].string
            && hasContentWindow && opened.window == privateSnapshot.epoch && opened.selection == workSelection
    }

    func prepareWorkCreation() async -> PhoneWorkReadStamp? {
        guard offersWorkCreation, !busy, !verifying, pending.isEmpty else { return nil }
        if let stamp = workCreationStamp { return stamp }
        let host = generation, connection = workConnection, selection = workSelection
        await openWorkWindow()
        guard host == generation, connection == workConnection, selection == workSelection else { return nil }
        return workCreationStamp
    }

    func prepareBoardStamp() async -> PhoneWorkReadStamp? {
        guard tab == .code, workItemsShown, offersWorkItems, connected, workTransportReady, !verifying else { return nil }
        if let stamp = boardListStamp { return stamp }
        let host = generation, connection = workConnection, selection = workSelection
        await openWorkWindow()
        guard host == generation, connection == workConnection, selection == workSelection else { return nil }
        return boardListStamp
    }

    private var workListStamp: PhoneWorkReadStamp? {
        guard tab == .code, workItemsShown, workTransportReady else { return nil }
        return workReadStamp
    }

    func boardStamp(in project: PhoneProjectRoute?) -> PhoneWorkReadStamp? {
        guard let project else { return boardListStamp }
        guard project.current(self) != nil, workWindowOpen, offersWorkProposals else { return nil }
        return workReadStamp
    }

    private var workReadStamp: PhoneWorkReadStamp? {
        PhoneWorkReadStamp(connected: connected, host: generation, connection: workConnection, transport: installedTransport,
            network: networkGeneration, window: hasContentWindow ? privateSnapshot.epoch : nil, selection: workSelection, instance: snapshot["instanceId"].string)
    }

    @discardableResult func publishWork(_ stamp: PhoneWorkReadStamp, itemId: String, _ apply: () -> Void) -> Bool {
        func publish() -> Bool {
            guard !Task.isCancelled, stamp == workStamp(itemId) else { return false }
            apply()
            return true
        }
        if let transport = stamp.transport { return transport.whileCurrent(publish) == true }
        #if LATCH_SCREENS
        if staged { return publish() }
        #endif
        return false
    }

    func readWork(_ read: PhoneWorkRead, itemId: String, stamp: PhoneWorkReadStamp, destination: PhoneWorkDestination? = nil) async throws -> NativeJSON {
        let navigation = workPathGeneration
        func current() -> Bool {
            guard !Task.isCancelled, stamp == workStamp(itemId),
                  read.sessionIds.allSatisfy({ workSourceVisibility($0) == .readable }) else { return false }
            if let destination {
                return navigation == workPathGeneration && workPath.last == destination && workDestinationAllowed(destination, itemId: itemId)
            }
            return true
        }
        guard current() else { throw CancellationError() }
        #if LATCH_SCREENS
        if staged { return try ScreensStage.workRead(read) }
        #endif
        guard let workspace, let transport = stamp.transport else { throw NativeFailure.unavailable }
        do {
            let value = try await workspace.readWork(read, on: transport)
            guard current() else { throw CancellationError() }
            return value
        } catch {
            guard current() else { throw CancellationError() }
            if (error as? NativeFailure) == .expired { report(error) }
            else if (error as? NativeReadFailure) == .bodyAccessChanged || (error as? NativeFailure) == .forbidden {
                // A newer access checkpoint or refusal must withdraw already painted content too.
                withdrawWorkContent()
            } else if (error as? PhoneWorkReadFailure) == .itemMissing {
                selectWorkItem(nil)
                withdrawWorkContent()
            } else { _ = wentAway(error) }
            throw error
        }
    }

    /** Board-level read (e.g., loading a WorkItem's prompt before starting, or a Proposal's full entries for review). */
    func readBoardResource(_ read: PhoneWorkRead, stamp: PhoneWorkReadStamp, project: PhoneProjectRoute? = nil) async throws -> NativeJSON {
        if let project {
            guard case let .proposal(id) = read,
                  boardSnapshot().todoProposals.contains(where: { $0.id == id && $0.scoped(to: project.id) != nil }) else {
                throw NativeFailure.changedElsewhere
            }
        }
        func current() -> Bool {
            !Task.isCancelled && stamp == boardStamp(in: project)
        }
        guard current() else { throw CancellationError() }
        #if LATCH_SCREENS
        if staged { return try ScreensStage.workRead(read) }
        #endif
        guard let workspace, let transport = stamp.transport else { throw NativeFailure.unavailable }
        do {
            let value = try await workspace.readWork(read, on: transport)
            guard current() else { throw CancellationError() }
            return value
        } catch {
            guard current() else { throw CancellationError() }
            if (error as? NativeFailure) == .expired { report(error) }
            else if (error as? NativeReadFailure) == .bodyAccessChanged || (error as? NativeFailure) == .forbidden {
                withdrawWorkContent()
            } else { _ = wentAway(error) }
            throw error
        }
    }

    func openWorkSession(_ id: String, itemId: String, destination: PhoneWorkDestination, again: Bool = false) async {
        guard workStamp(itemId) != nil, workPath.last == destination, destination.openedSession == id,
              workDestinationAllowed(destination, itemId: itemId) else { return }
        guard again || sessionId != id || detail["summary"]["id"].string != id else { return }
        #if LATCH_SCREENS
        if staged { ScreensStage.openWorkSession(id, model: self); return }
        #endif
        await openSession(id)
    }

    /** An exact decision can become stale while a sheet closes or a queued control waits. */
    func permitsWorkDecision(_ context: PhoneWorkDecisionContext) -> Bool {
        return connected && !detailCached && sessionId == context.source.sessionId && workStamp(context.itemId) == context.stamp
            && workPathGeneration == context.navigation && workPath.last == .source(context.source)
            && workDestinationAllowed(.source(context.source), itemId: context.itemId) && context.source.currentDecision(detail: detail, summary: currentSummary) != nil
    }
}

extension PhoneModel {
    func workChange(_ change: PhoneWorkChange, stamp: PhoneWorkReadStamp, requestId: String = UUID().uuidString.lowercased()) async -> PhoneWriteOutcome {
        guard canRun, let id = change.itemId, workStamp(id) == stamp, workPath.isEmpty, let transport = stamp.transport,
              let item = workItem(id) else { return .failed(NativeFailure.forbidden) }
        switch change {
        case let .completion(_, base, _), let .edit(_, base, _), let .delete(_, base), let .start(_, base, _):
            if base != item.revision { return .failed(NativeFailure.changedElsewhere) }
        default: break
        }
        func recipientAvailable() -> Bool {
            guard case let .post(_, _, target?) = change else { return true }
            guard let latest = self.workItem(id), self.privateSnapshot.confirmed else { return false }
            return PhoneWorkPostChoice.choices(snapshot: self.snapshot, item: latest).contains { $0.id == target && $0.disabled == nil }
        }
        guard recipientAvailable() else { return .failed(NativeFailure.changedElsewhere) }
        let navigation = workPathGeneration
        let timeout: Int64 = if case .start = change { 60 } else { 15 }
        do {
            return await write(try change.request(requestId: requestId), timeout: timeout, refresh: false, on: transport) {
                stamp == self.workStamp(id) && self.workPathGeneration == navigation && self.canRun && recipientAvailable()
            }
        } catch { return .failed(error) }
    }

    /** Board-level write usable directly from the Kanban board (start, edit, complete, delete, join, leave, accept/dismiss proposal). */
    func boardWorkChange(_ change: PhoneWorkChange, stamp: PhoneWorkReadStamp, requestId: String = UUID().uuidString.lowercased(),
                         project: PhoneProjectRoute? = nil) async -> PhoneWriteOutcome {
        guard canRun, project?.id == change.expectedProject, boardStamp(in: project) == stamp,
              let transport = stamp.transport, !busy, pending.isEmpty else {
            return .failed(NativeFailure.forbidden)
        }
        if let id = change.itemId {
            guard let item = workItem(id) else { return .failed(NativeFailure.changedElsewhere) }
            switch change {
            case let .completion(_, base, _), let .edit(_, base, _), let .delete(_, base), let .start(_, base, _):
                if base != item.revision { return .failed(NativeFailure.changedElsewhere) }
            default: break
            }
        }
        if change.isProposalWrite && !offersWorkProposals { return .failed(NativeFailure.unsupported) }
        let timeout: Int64 = if case .start = change { 60 } else { 15 }
        do {
            let outcome = await write(try change.request(requestId: requestId), timeout: timeout, refresh: false, on: transport) {
                stamp == self.boardStamp(in: project) && self.canRun
            }
            if case .done = outcome, boardStamp(in: project) == stamp {
                if case let .delete(deletedId, _) = change {
                    workItemReadCache.removeValue(forKey: deletedId)
                    if workItemId == deletedId { selectWorkItem(nil) }
                }
                await refresh(includeSelectedBody: false)
            }
            return outcome
        } catch { return .failed(error) }
    }

    func saveWorkItem(_ change: PhoneWorkChange, requestId: String, stamp: PhoneWorkReadStamp) async -> PhoneWriteOutcome {
        guard case let .creation(_, _, project, _, _) = change else { return .failed(NativeFailure.invalidRecord) }
        guard workCreationStamp == stamp, let transport = stamp.transport, !busy, pending.isEmpty else { return .failed(NativeFailure.forbidden) }
        if let project, !PhoneStart.projects(snapshot["catalog"]).contains(where: { $0.id == project }) { return .failed(NativeFailure.changedElsewhere) }
        do {
            let request = try change.request(requestId: requestId)
            let result = await write(request, refresh: false, on: transport) {
                self.workCreationStamp == stamp && (project == nil || PhoneStart.projects(self.snapshot["catalog"]).contains { $0.id == project })
            }
            if case let .done(answer) = result, workCreationStamp == stamp {
                await refresh(includeSelectedBody: false)
                if workCreationStamp == stamp, let id = answer["item"]["id"].string { selectWorkItem(id) }
            }
            return result
        } catch { return .failed(error) }
    }

    /** Starts a WorkItem via `POST /link/api/work/items/:id/start`, honoring baseRevision and idempotent requestId receipts. */
    func startWorkItem(
        item: PhoneWorkItemSummary,
        baseRevision: UInt64? = nil,
        choice: PhoneStartChoice,
        prompt: String,
        worktreeNew: Bool,
        stamp: PhoneWorkReadStamp
    ) async -> (outcome: PhoneWriteOutcome, sessionId: String?, outside: String?) {
        guard canRun, boardListStamp == stamp, !busy, pending.isEmpty else {
            return (.failed(NativeFailure.forbidden), nil, nil)
        }
        var fields = PhoneStart.newSessionFields(snapshot["catalog"], choice: choice, prompt: prompt)
        // `POST /work/items/:id/start` uses a strict schema that excludes `startMode`.
        fields.removeValue(forKey: "startMode")
        if worktreeNew && choice.workspaceId != nil {
            fields["worktree"] = .bool(true)
        } else if item.worktree == "new" {
            fields["worktree"] = .bool(false)
        }
        let change = PhoneWorkChange.start(item: item.id, revision: baseRevision ?? item.revision, fields: fields)
        let outcome = await boardWorkChange(change, stamp: stamp)
        if case let .done(answer) = outcome {
            let sid = answer["sessionId"].string
            let outside = answer["outside"].string
            return (outcome, sid, outside)
        }
        return (outcome, nil, nil)
    }

    /** Session-card metadata writes (priority, tags, note, attend) directly from the Kanban board. */
    @discardableResult func setSessionBoardPriority(_ task: NativeJSON, _ priority: PhoneWorkPriority) async -> Bool {
        guard let id = task["id"].string else { return false }
        return await sessionAction(id: id, kind: .updateMetadata) { try PhoneSessionWrite.priority(id, priority) }
    }

    @discardableResult func setSessionBoardTags(_ task: NativeJSON, _ tags: [String]?) async -> Bool {
        guard let id = task["id"].string else { return false }
        return await sessionAction(id: id, kind: .updateMetadata) { try PhoneSessionWrite.tags(id, tags) }
    }

    @discardableResult func setSessionBoardNote(_ task: NativeJSON, _ note: String?) async -> Bool {
        guard let id = task["id"].string else { return false }
        return await sessionAction(id: id, kind: .updateMetadata) { try PhoneSessionWrite.note(id, note) }
    }

    func attendSessionChecked(_ card: PhoneBoardSessionCard) async {
        guard let settle = card.settle else { return }
        await attendUnknownChecked(sessionId: card.id, settle: settle)
    }

    /** Records an audited `task.unknown.checked` conclusion for a session's unknown-outcome settlement. */
    func attendUnknownChecked(sessionId: String, settle: String) async {
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: "标记已核对", restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return
        }
        guard canRun, let workspace else { return }
        let host = generation
        do {
            try await ensureVerified()
            guard host == generation else { return }
            try await workspace.attendChecked(sessionId: sessionId, settle: settle)
            guard host == generation else { return }
            PhonePush.shared.retractDelivered(forSession: sessionId, computer: selectedHost?.id)
            await refresh(includeSelectedBody: false)
            reconcileIconBadgeAfterUserRead()
        } catch {
            if host == generation && !wentAway(error) { report(error) }
        }
    }

    func attendSessionOpened(_ card: PhoneBoardSessionCard) async {
        guard let settle = card.settle else { return }
        let ledger = PhoneNotificationLedger.shared
        let current = ledger.summary(computer: selectedHost?.id, snapshot: snapshot, privateConfirmed: notifiesPrivate)
        _ = ledger.markSessionRead(card.id, in: current)
        _ = markSeen(card.id)
        PhonePush.shared.retractDelivered(forSession: card.id, computer: selectedHost?.id)
        reconcileIconBadgeAfterUserRead()
        guard connected, let workspace else { return }
        let host = generation
        await workspace.attendOpened(sessionId: card.id, settle: settle)
        if host == generation { await refresh(includeSelectedBody: false) }
    }

    private func ownsPendingWork(_ request: NativePendingWrite) -> Bool {
        PhoneWorkChange(request) != nil && pending.contains { $0.requestId == request.requestId && $0.method == request.method && $0.path == request.path && $0.body == request.body }
    }

    /** The original host, revision and post recipient survive a retry from outside the item page. */
    func retryWorkChange(_ request: NativePendingWrite) async -> String? {
        guard !busy, canRun, hasContentWindow, ownsPendingWork(request), let change = PhoneWorkChange(request),
              let workspace, let transport = installedTransport, transport.valid else { return nil }
        let host = generation, window = privateSnapshot.epoch
        func authorized() -> Bool {
            host == generation && installedTransport === transport && transport.valid && privateSnapshot.accepts(window) && hasContentWindow && canRun
        }
        if case .creation = change, !PhoneWorkItems.supportsCreation(snapshot) {
            return "这台电脑暂不支持核对创建回执，保存结果仍待确认"
        }
        if change.isProposalWrite && !offersWorkProposals {
            return "这台电脑暂不支持提议操作"
        }
        // Check current item state before retrying non-idempotent PATCH/DELETE/session membership writes.
        switch change {
        case let .completion(id, _, _), let .edit(id, _, _), let .joinSession(id, _), let .leaveSession(id, _):
            do {
                let current = try await workspace.readWork(.item(id), on: transport)
                guard authorized(), ownsPendingWork(request), !busy else { return nil }
                if change.confirmed(by: current, requestId: request.requestId) {
                    await abandonWorkChange(request)
                    if authorized() { await refresh(includeSelectedBody: false) }
                    return nil
                }
            } catch {
                guard authorized() else { return nil }
                return "待办状态仍未确认，可以稍后重试"
            }
        case let .delete(id, _):
            do {
                _ = try await workspace.readWork(.item(id), on: transport)
            } catch PhoneWorkReadFailure.itemMissing {
                guard authorized(), ownsPendingWork(request), !busy else { return nil }
                await abandonWorkChange(request)
                if authorized() { await refresh(includeSelectedBody: false) }
                return nil
            } catch {
                guard authorized() else { return nil }
                return "待办状态仍未确认，可以稍后重试"
            }
        default: break
        }
        let timeout: Int64 = if case .start = change { 60 } else { 15 }
        let outcome = await write(request, timeout: timeout, refresh: false, on: transport, mustBePending: true) { authorized() && self.ownsPendingWork(request) }
        guard authorized() else { return nil }
        await refresh(includeSelectedBody: false)
        guard authorized() else { return nil }
        return workChangeFailure(outcome)
    }

    func abandonWorkChange(_ request: NativePendingWrite) async {
        guard !busy, ownsPendingWork(request), let workspace else { return }
        let host = generation
        do {
            try await workspace.settlePending(request.requestId)
            if host == generation { pending.removeAll { $0.requestId == request.requestId } }
        } catch { if host == generation { report(error) } }
    }
}

func workChangeFailure(_ outcome: PhoneWriteOutcome) -> String? {
    switch outcome {
    case .done: nil
    case let .refused(no): no.message.isEmpty ? "电脑未接受这次操作" : no.message
    case let .unknown(no): no.flatMap { $0.message.isEmpty ? nil : "结果待确认 · " + $0.message } ?? "结果待确认，可重试原操作"
    case let .failed(error): error.localizedDescription
    }
}
