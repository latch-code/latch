import Foundation
import LatchNativeCore

/**
 * Window-scoped Agent Chat Rooms controller on iOS:
 * - Zero blind polling: incremental `?after=` delta loads fire strictly on SSE snapshot `revision`/`liveRevision` bumps.
 * - Bounded LRU detail cache (max 8 rooms), cleared immediately when the content window closes, locks, or disconnects.
 * - Multi-computer awareness: surfaces live connection status for paired remote/SSH computers and jumps cleanly via `openOther`.
 */
/** Per-snapshot O(1) memoized lookups for Agent Chat Rooms so keystrokes & scrolling never re-scan `snapshot["tasks"]`. */
struct PhoneRoomSnapshotIndex {
    let allAgents: [PhoneAgentEntry]
    let agentById: [String: PhoneAgentEntry]
    let mentionAgents: [(id: String, name: String)]
    let agentHueById: [String: String]
    let roomMentionChips: [PromptMentionChip]
    let taskById: [String: NativeJSON]
    let validTaskIds: Set<String>
    let codeReferenceIds: Set<String>
    let workspaceNameById: [String: String]
    let approvalSessionIds: Set<String>
    let eligibleCodeTasks: [NativeJSON]
}

extension PhoneModel {
    private static let roomCacheLimit = 8

    /** Memoized per-snapshot derived room index (invalidated strictly on `snapshot.didSet` and window lock). */
    func roomSnapshotIndex() -> PhoneRoomSnapshotIndex {
        if let hit = roomSnapshotIndexCache { return hit }
        let agents = PhoneAgents.entries(snapshot)
        var agentById: [String: PhoneAgentEntry] = [:]
        agentById.reserveCapacity(agents.count)
        var mentionAgents: [(id: String, name: String)] = []
        mentionAgents.reserveCapacity(agents.count)
        var agentHueById: [String: String] = [:]
        agentHueById.reserveCapacity(agents.count)
        for entry in agents {
            agentById[entry.id] = entry
            if !entry.name.isEmpty { mentionAgents.append((id: entry.id, name: entry.name)) }
            agentHueById[entry.id] = entry.avatar.hue
        }
        // Pre-sort longest name first once per snapshot so message renderers skip O(A log A) sorting per bubble.
        mentionAgents.sort { $0.name.count > $1.name.count }
        var roomMentionChips: [PromptMentionChip] = []
        roomMentionChips.reserveCapacity(mentionAgents.count + 2)
        for item in mentionAgents {
            if let entry = agentById[item.id] {
                roomMentionChips.append(PromptMentionChip(
                    marker: "@\(item.name)",
                    name: item.name,
                    icon: .agent(entry.avatar, entry.avatar.hue)
                ))
            }
        }
        roomMentionChips.append(PromptMentionChip(marker: "@用户", name: "用户", icon: .user))
        roomMentionChips.append(PromptMentionChip(marker: "@user", name: "user", icon: .user))
        let rawTasks = snapshot["tasks"].array
        var taskById: [String: NativeJSON] = [:]
        taskById.reserveCapacity(rawTasks.count)
        var codeReferenceIds = Set<String>()
        var eligible: [NativeJSON] = []
        for task in rawTasks {
            guard let id = task["id"].string, !id.isEmpty, taskById[id] == nil else { continue }
            taskById[id] = task
            if task["reviewOf"] == .null
                && task["roomOf"] == .null
                && task["personal"] == .null
                && task["agent"] == .null
                && !task["agentPrivate"].bool
                && !task["generalChat"].bool
                && task["automationId"].string == nil
                && task["pluginCreation"] == .null {
                // Archiving removes a Code session from suggestions, but existing references still open it.
                codeReferenceIds.insert(id)
                if !task["archived"].bool { eligible.append(task) }
            }
        }
        var workspaceNameById: [String: String] = [:]
        for ws in snapshot["catalog"]["workspaces"].array {
            if let id = ws["id"].string, let name = ws["name"].string, workspaceNameById[id] == nil {
                workspaceNameById[id] = name
            }
        }
        let approvalSessionIds = Set(snapshot["approvals"].array.compactMap { $0["sessionId"].string })
        let built = PhoneRoomSnapshotIndex(
            allAgents: agents,
            agentById: agentById,
            mentionAgents: mentionAgents,
            agentHueById: agentHueById,
            roomMentionChips: roomMentionChips,
            taskById: taskById,
            validTaskIds: Set(taskById.keys),
            codeReferenceIds: codeReferenceIds,
            workspaceNameById: workspaceNameById,
            approvalSessionIds: approvalSessionIds,
            eligibleCodeTasks: eligible
        )
        roomSnapshotIndexCache = built
        return built
    }

    var offersAgentRooms: Bool {
        agentAccess == .ready && PhoneAgentRooms.supported(snapshot)
    }

    /** Per-snapshot memoized list of open chat rooms (O(1) across SwiftUI renders). */
    func agentRooms() -> [PhoneRoomSummary] {
        guard offersAgentRooms else { return [] }
        if let hit = agentRoomsSummaryCache { return hit }
        let built = PhoneAgentRooms.summaries(from: snapshot)
        agentRoomsSummaryCache = built
        return built
    }

    func agentRoomSummary(_ roomId: String) -> PhoneRoomSummary? {
        agentRooms().first { $0.id == roomId }
    }

    /** Consume every backing-session link, including stale ones, before a generic transcript can mount. */
    func openRoomMember(_ task: NativeJSON, focus: (PhonePushTarget, PhonePushHint.Intent)? = nil) -> Bool {
        guard task["roomOf"] != .null else { return false }
        let roomId = task["roomOf"]["roomId"].string
        let roomAvailable: Bool = {
            guard let roomId else { return false }
            if agentRoomSummary(roomId) != nil { return true }
            // During notification navigation right after unlock/reconnect, `agentAccess` may still be transitioning
            // (`openingAgentsFor` / `reopeningContent`) even though the confirmed private snapshot already lists the room.
            guard hasContentWindow, privateSnapshot.confirmed, PhoneAgentRooms.supported(snapshot) else { return false }
            return PhoneAgentRooms.summaries(from: snapshot).contains { $0.id == roomId }
        }()
        guard let roomId, roomAvailable, hasContentWindow, !task["archived"].bool else {
            notify("聊天室已不可用，请在「我的 Agent」查看。")
            return true
        }
        selectAgentRoom(roomId)
        if let focus, !focus.0.isSettlement, focus.0.session == task["id"].string {
            decisionFocus = focus
        }
        return true
    }

    /** Opens an Agent Chat Room directly from a room-level notification target (`room_...`). */
    func openNotifiedRoom(_ roomId: String) -> Bool {
        guard PhoneAgentRooms.validRoomId(roomId) else { return false }
        let roomAvailable: Bool = {
            if agentRoomSummary(roomId) != nil { return true }
            guard hasContentWindow, privateSnapshot.confirmed, PhoneAgentRooms.supported(snapshot) else { return false }
            return PhoneAgentRooms.summaries(from: snapshot).contains { $0.id == roomId }
        }()
        guard roomAvailable, hasContentWindow else {
            notify("聊天室已不可用，请在「我的 Agent」查看。")
            return true
        }
        selectAgentRoom(roomId)
        return true
    }

    func selectAgentRoom(_ roomId: String?) {
        if let roomId {
            guard PhoneAgentRooms.validRoomId(roomId) else { return }
            // Yield all background Relay bandwidth immediately so the opened room gets first-byte priority,
            // while preserving an already-in-flight prefetch for this exact room so `loadAgentRoom` joins it.
            cancelInboxPrefetch()
            cancelRoomPrefetch(except: roomId)
            if !agentPath.isEmpty { agentPath = [] }
            if sessionId != nil { closeSession() }
            if tab != .agents { tab = .agents }
            if selectedRoomId != roomId { selectedRoomId = roomId }
        } else if selectedRoomId != nil {
            selectedRoomId = nil
        }
    }

    func cachedAgentRoom(_ roomId: String) -> PhoneRoomDetail? {
        guard hasContentWindow, privateSnapshot.confirmed,
              let hit = agentRoomCache[roomId],
              hit.host == generation,
              hit.window == privateSnapshot.epoch else { return nil }
        return hit.detail
    }

    func storeAgentRoom(_ detail: PhoneRoomDetail) {
        guard hasContentWindow, privateSnapshot.confirmed else { return }
        let id = detail.room.id
        agentRoomCache[id] = (host: generation, window: privateSnapshot.epoch, detail: detail)
        agentRoomCacheOrder.removeAll { $0 == id }
        agentRoomCacheOrder.append(id)
        while agentRoomCacheOrder.count > Self.roomCacheLimit {
            let evicted = agentRoomCacheOrder.removeFirst()
            agentRoomCache.removeValue(forKey: evicted)
        }
    }

    /** In-flight attend dedup so rapid `liveRevision` ticks never duplicate `POST /attend`. */
    @MainActor private static var attendingRoomKeys: Set<String> = []

    /** Every Host response that carries a room is stored here, so a late one never rolls back what a newer one showed. */
    private func adoptAgentRoom(_ incoming: PhoneRoomDetail, over fallback: PhoneRoomDetail? = nil) -> PhoneRoomDetail {
        let merged = PhoneAgentRooms.merge(current: cachedAgentRoom(incoming.room.id) ?? fallback, incoming: incoming)
        storeAgentRoom(merged)
        return merged
    }

    /** Resolves exact display markdown strings (matching `AgentRoomMessageRowView`) so `MarkdownCache` gets 100% Frame-1 hits. */
    private func roomDisplayMarkdowns(_ detail: PhoneRoomDetail) -> [String] {
        let index = roomSnapshotIndex()
        return detail.messages.suffix(12).compactMap { msg -> String? in
            guard case .agent = msg.author, msg.status != "running", !msg.text.isEmpty else { return nil }
            let refIds = PhoneAgentRooms.extractReferencedSessionIds(
                in: msg.text,
                explicit: msg.sessionRefs,
                validIds: index.codeReferenceIds
            )
            if refIds.isEmpty { return msg.text }
            var titles: [String: String] = [:]
            for sid in refIds {
                titles[sid] = index.taskById[sid]?["title"].string ?? sid
            }
            return titles.isEmpty ? msg.text : PhoneAgentRooms.formatAgentSessionRefs(msg.text, titlesById: titles)
        }
    }

    /** Pre-warms `MarkdownCache` off-main-thread; awaits the last 4 visible replies before paint, warms older ones in background. */
    private func prewarmRoomMarkdown(_ detail: PhoneRoomDetail, awaitTail: Bool) async {
        let texts = roomDisplayMarkdowns(detail)
        let uncached = texts.filter { MarkdownCache.cached($0) == nil }
        guard !uncached.isEmpty else { return }
        let current = generation, window = privateSnapshot.epoch
        let tailCount = min(4, uncached.count)
        let tail = Array(uncached.suffix(tailCount))
        let earlier = Array(uncached.dropLast(tailCount))

        if awaitTail, !tail.isEmpty {
            let parsed = await Task.detached(priority: .userInitiated) { () -> [(String, [PhoneRichBlock]?)] in
                tail.map { ($0, PhoneRichText.blocks($0)) }
            }.value
            if generation == current, privateSnapshot.accepts(window), hasContentWindow {
                for (text, blocks) in parsed {
                    MarkdownCache.store(MarkdownCache.Parse(text: text, blocks: blocks))
                }
            }
        }
        let backgroundBatch = awaitTail ? earlier : uncached
        guard !backgroundBatch.isEmpty else { return }
        Task { [weak self] in
            let parsed = await Task.detached(priority: .utility) { () -> [(String, [PhoneRichBlock]?)] in
                backgroundBatch.map { ($0, PhoneRichText.blocks($0)) }
            }.value
            guard let self, self.generation == current, self.privateSnapshot.accepts(window), self.hasContentWindow else { return }
            for (text, blocks) in parsed {
                MarkdownCache.store(MarkdownCache.Parse(text: text, blocks: blocks))
            }
        }
    }

    /** Hydrates an Agent Chat Room from the active window's encrypted `Vault` cache (sub-10ms cold open before delta sync). */
    func hydrateCachedAgentRoom(_ roomId: String) async -> PhoneRoomDetail? {
        if let mem = cachedAgentRoom(roomId) { return mem }
        guard let workspace, hasContentWindow, privateSnapshot.confirmed, PhoneAgentRooms.validRoomId(roomId) else { return nil }
        let current = generation, window = privateSnapshot.epoch
        guard let raw = try? await workspace.cachedAgentRoom(roomId),
              current == generation, privateSnapshot.accepts(window), hasContentWindow,
              let parsed = PhoneAgentRooms.parseDetail(raw) else { return nil }
        // A Host response may have landed while the vault was read; it outranks the copy.
        if let mem = cachedAgentRoom(roomId) { return mem }
        storeAgentRoom(parsed)
        await prewarmRoomMarkdown(parsed, awaitTail: true)
        return parsed
    }

    /** Loads initial room page (`?limit=20`) or O(k) incremental delta (`?after=<lastSettledId>`) with Vault cache, ETag 304, and inflight join. */
    func loadAgentRoom(_ roomId: String, incremental: Bool = true, isPrefetch: Bool = false) async -> Result<PhoneRoomDetail, Error> {
        #if LATCH_SCREENS
        if staged, let hit = cachedAgentRoom(roomId) { return .success(hit) }
        #endif
        guard let workspace, transportReady else { return .failure(NativeFailure.unavailable) }
        let current = generation, content = privateSnapshot.epoch
        // Join an already-running fetch for this exact room (e.g. tapping a room mid-prefetch) instead of duplicating HTTP I/O.
        if !isPrefetch, let existingFlight = inflightRoomReads[roomId],
           existingFlight.host == current, existingFlight.window == content {
            let joined = await existingFlight.task.value
            if case let .success(hit) = joined {
                let liveFloor = max(agentRoomSummary(roomId)?.liveRevision ?? 0, roomLive.revision(for: roomId))
                if hit.room.liveRevision >= liveFloor,
                   (agentRoomSummary(roomId)?.revision ?? 0) <= hit.room.revision {
                    await prewarmRoomMarkdown(hit, awaitTail: true)
                    return .success(hit)
                }
            }
        }
        var beforeExisting = incremental ? cachedAgentRoom(roomId) : nil
        if beforeExisting == nil, incremental, !isPrefetch {
            beforeExisting = await hydrateCachedAgentRoom(roomId)
        }
        // Zero-RTT warm open: when cached detail already covers both snapshot `syncStamp` and latest SSE `roomLive`, skip network I/O.
        let sseLiveRev = roomLive.revision(for: roomId)
        if let beforeExisting, let summary = agentRoomSummary(roomId),
           beforeExisting.room.syncStamp == summary.syncStamp,
           beforeExisting.room.liveRevision >= sseLiveRev {
            await prewarmRoomMarkdown(beforeExisting, awaitTail: !isPrefetch)
            return .success(beforeExisting)
        }
        let after = beforeExisting.flatMap { PhoneAgentRooms.lastSettledMessageId($0.messages) }
        guard let path = PhoneAgentRooms.detailPath(roomId: roomId, limit: after == nil ? 20 : nil, after: after) else {
            return .failure(NativeFailure.invalidRecord)
        }
        guard let lease = await workspace.lease(), lease.valid else { return .failure(NativeFailure.expired) }
        let cachedTag: String? = {
            guard let entry = agentRoomEtags[roomId],
                  entry.host == current, entry.window == content, entry.path == path else { return nil }
            return entry.etag
        }()
        let task = Task<Result<PhoneRoomDetail, Error>, Never> { [weak self] in
            do {
                let response = try await workspace.readAgentRoom(path, etag: cachedTag)
                guard let self, current == self.generation, self.privateSnapshot.accepts(content), lease.valid else {
                    return .failure(CancellationError())
                }
                if let tag = response.etag {
                    self.agentRoomEtags[roomId] = (host: current, window: content, path: path, etag: tag)
                }
                guard let raw = response.value else {
                    // HTTP 304 Not Modified: zero bytes decoded, return cached detail cleanly.
                    if let hit = self.cachedAgentRoom(roomId) ?? beforeExisting {
                        await self.prewarmRoomMarkdown(hit, awaitTail: !isPrefetch)
                        return .success(hit)
                    }
                    // Fallback unconditional read if cache was evicted mid-flight.
                    let full = try await workspace.readAgentRoom(path, etag: nil)
                    guard current == self.generation, self.privateSnapshot.accepts(content), lease.valid else {
                        return .failure(CancellationError())
                    }
                    guard let fullRaw = full.value, let fullParsed = PhoneAgentRooms.parseDetail(fullRaw) else {
                        return .failure(NativeFailure.invalidRecord)
                    }
                    if let tag = full.etag {
                        self.agentRoomEtags[roomId] = (host: current, window: content, path: path, etag: tag)
                    }
                    let merged = self.adoptAgentRoom(fullParsed, over: beforeExisting)
                    if !fullParsed.delta, !PhoneAgentRooms.isOlder(fullParsed.room, than: merged.room) {
                        await workspace.storeCachedAgentRoom(roomId, detail: fullRaw)
                    }
                    await self.prewarmRoomMarkdown(merged, awaitTail: !isPrefetch)
                    return .success(merged)
                }
                guard let parsed = PhoneAgentRooms.parseDetail(raw) else { return .failure(NativeFailure.invalidRecord) }
                let merged = self.adoptAgentRoom(parsed, over: beforeExisting)
                if PhoneAgentRooms.isOlder(parsed.room, than: merged.room) { return .success(merged) }
                if !parsed.delta {
                    await workspace.storeCachedAgentRoom(roomId, detail: raw)
                }
                await self.prewarmRoomMarkdown(merged, awaitTail: !isPrefetch)
                if !isPrefetch, merged.room.attention?.kind == .failed {
                    let attendKey = "\(roomId):\(merged.room.attention?.messageId ?? ""):\(merged.room.revision)"
                    if Self.attendingRoomKeys.insert(attendKey).inserted {
                        Task { [weak self] in
                            defer { Self.attendingRoomKeys.remove(attendKey) }
                            await self?.attendAgentRoom(roomId)
                        }
                    }
                }
                return .success(merged)
            } catch {
                if let self, PhoneAgents.readFailure(error) == .offline { self.wentAway(error) }
                return .failure(error)
            }
        }
        inflightRoomReads[roomId] = (host: current, window: content, task: task)
        let result = await task.value
        if inflightRoomReads[roomId]?.task == task {
            inflightRoomReads.removeValue(forKey: roomId)
        }
        return result
    }

    /** Reads a room member's backing session detail inside the content window so `AgentRoomDrawerSheet` shows real tool steps. */
    func readRoomSessionDetail(_ sessionId: String) async -> NativeJSON? {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { return nil }
        if case let .ready(json) = await readAgentPart("/link/api/tasks/\(sessionId)") {
            return json
        }
        return nil
    }

    /** Marks viewed failed room turns (and optionally settled `@` / ready notifications) opened on Host so badges clear across devices. */
    func attendAgentRoom(_ roomId: String, opened: Bool = false) async {
        guard let workspace, transportReady, hasContentWindow, PhoneAgentRooms.validRoomId(roomId) else { return }
        _ = try? await workspace.agentRoomAction(
            method: .post,
            path: "/link/api/agent-rooms/\(roomId)/attend",
            fields: opened ? ["opened": .bool(true)] : [:]
        )
    }

    /** Backward pagination via `?before=<oldestMessageId>&limit=50`. */
    func loadOlderRoomMessages(_ roomId: String) async -> Result<PhoneRoomDetail, Error> {
        guard let workspace, transportReady,
              let initial = cachedAgentRoom(roomId),
              initial.hasOlder,
              let oldest = initial.messages.first?.id,
              let path = PhoneAgentRooms.detailPath(roomId: roomId, limit: 50, before: oldest) else {
            return .failure(NativeFailure.unavailable)
        }
        let current = generation, content = privateSnapshot.epoch
        guard let lease = await workspace.lease(), lease.valid else { return .failure(NativeFailure.expired) }
        do {
            let raw = try await workspace.read(path, body: true)
            guard current == generation, privateSnapshot.accepts(content), lease.valid else {
                return .failure(CancellationError())
            }
            guard let older = PhoneAgentRooms.parseDetail(raw) else { return .failure(NativeFailure.invalidRecord) }
            // Merge onto the freshest cached detail so any streaming/new messages that arrived during `await` are preserved.
            let latest = cachedAgentRoom(roomId) ?? initial
            let combined = PhoneAgentRooms.prependOlder(current: latest, older: older)
            storeAgentRoom(combined)
            return .success(combined)
        } catch {
            return .failure(error)
        }
    }

    func createAgentRoom(title: String, workspaceId: String?, worktree: Bool, memberIds: [String]) async throws -> PhoneRoomDetail {
        guard let workspace, transportReady, canRun else { throw NativeFailure.unavailable }
        var fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "title": .string(title),
            "memberIds": .array(memberIds.map(NativeJSON.string)),
            "autoRelay": .bool(true),
        ]
        if let workspaceId, !workspaceId.isEmpty {
            fields["workspaceId"] = .string(workspaceId)
            fields["worktree"] = .bool(worktree)
        }
        let raw = try await workspace.agentRoomAction(method: .post, path: "/link/api/agent-rooms", fields: fields)
        guard let detail = PhoneAgentRooms.parseDetail(raw["room"]) else { throw NativeFailure.invalidRecord }
        let created = adoptAgentRoom(detail)
        Task { _ = await self.refresh() }
        return created
    }

    /** Attachment draft tray key isolated per Agent Chat Room (starts with NUL so it never collides with session IDs). */
    static func roomTray(_ roomId: String) -> String { "\u{0}room:\(roomId)" }

    func postAgentRoomMessage(
        roomId: String,
        text: String,
        replyToId: String? = nil,
        round: PhoneRoomRound? = nil,
        sessionRefs: [String] = [],
        attachmentIds: [String] = [],
        requestId: String = UUID().uuidString.lowercased()
    ) async throws -> PhoneRoomDetail {
        guard let workspace, transportReady, canRun, hasContentWindow, privateSnapshot.confirmed,
              PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        let current = generation, window = privateSnapshot.epoch
        var fields: [String: NativeJSON] = [
            "requestId": .string(requestId),
            "text": .string(text),
        ]
        if let round {
            guard round.roomId == roomId, sessionRefs.isEmpty, attachmentIds.isEmpty, round.replyTo == replyToId else {
                throw NativeFailure.invalidRecord
            }
            fields["plan"] = round.fields
        }
        if let replyToId, PhoneAgentRooms.validMessageId(replyToId) {
            fields["replyToId"] = .string(replyToId)
        }
        if !sessionRefs.isEmpty {
            fields["sessionRefs"] = .array(sessionRefs.map(NativeJSON.string))
        }
        if !attachmentIds.isEmpty {
            fields["attachmentIds"] = .array(attachmentIds.map(NativeJSON.string))
        }
        let raw = try await workspace.agentRoomAction(
            method: .post,
            path: "/link/api/agent-rooms/\(roomId)/messages",
            fields: fields,
            timeoutSeconds: 45
        )
        guard current == generation, privateSnapshot.accepts(window), hasContentWindow,
              let parsed = PhoneAgentRooms.parseDetail(raw["room"]), parsed.room.id == roomId else { throw NativeFailure.resultUnknown }
        if let round {
            let message = raw["message"]
            guard message["requestId"].string == requestId, message["author"]["kind"].string == "person",
                  message["plan"] == round.fields, message["replyToId"].string == round.replyTo,
                  message["text"].string == text else { throw NativeFailure.resultUnknown }
        }
        let detail = adoptAgentRoom(parsed)
        if !PhoneAgentRooms.isOlder(parsed.room, than: detail.room) {
            await workspace.storeCachedAgentRoom(roomId, detail: raw["room"])
        }
        guard current == generation, privateSnapshot.accepts(window), hasContentWindow else { throw NativeFailure.resultUnknown }
        return detail
    }

    /** Window-scoped ephemeral handoff so bringing a Code session into a Chat Room never leaks across hosts or lock windows. */
    @MainActor private static var pendingRoomRefs: [String: (host: UUID, window: UUID, sessionId: String, title: String)] = [:]

    func bringCodeSessionToRoom(roomId: String, sessionId: String, title: String) {
        guard PhoneAgentRooms.validRoomId(roomId), hasContentWindow else { return }
        Self.pendingRoomRefs[roomId] = (generation, privateSnapshot.epoch, sessionId, title)
        roomHandoffTick &+= 1
        selectAgentRoom(roomId)
    }

    func takePendingRoomSessionRef(roomId: String) -> (id: String, title: String)? {
        guard let item = Self.pendingRoomRefs.removeValue(forKey: roomId) else { return nil }
        guard item.host == generation, item.window == privateSnapshot.epoch, hasContentWindow else { return nil }
        return (item.sessionId, item.title)
    }

    func askAgentAboutCodeSession(owner: String, sessionId: String, title: String, projectName: String?, branch: String?) {
        guard hasContentWindow, canRun else { return }
        let meta = [projectName.map { "项目：\($0)" }, branch.map { "分支：\($0)" }].compactMap { $0 }.joined(separator: "，")
        let draft = "请用 inspect_code_session 查看代码会话「\(title)」（ID: \(sessionId)\(meta.isEmpty ? "" : "，\(meta)")）的最新进展与改动，并帮我总结状态和下一步建议。"
        let personalSession = PhoneAgentChat.session(snapshot, owner: owner)
        addToDraft(draft, session: personalSession ?? Self.topicTray(owner))
        openAgentDraft(owner: owner, session: personalSession)
    }

    func controlAgentRoom(roomId: String, action: String, agentId: String? = nil, messageId: String? = nil) async throws -> PhoneRoomDetail {
        guard let workspace, transportReady, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        var fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "action": .string(action),
        ]
        if let agentId { fields["agentId"] = .string(agentId) }
        if let messageId { fields["messageId"] = .string(messageId) }
        let raw = try await workspace.agentRoomAction(
            method: .post,
            path: "/link/api/agent-rooms/\(roomId)/control",
            fields: fields,
            timeoutSeconds: 45
        )
        guard let parsed = PhoneAgentRooms.parseDetail(raw) else { throw NativeFailure.invalidRecord }
        return adoptAgentRoom(parsed)
    }

    func patchAgentRoom(roomId: String, baseRevision: Int, fields extra: [String: NativeJSON]) async throws -> PhoneRoomDetail {
        guard let workspace, transportReady, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        var fields = extra
        fields["requestId"] = .string(UUID().uuidString.lowercased())
        fields["baseRevision"] = .number(Double(baseRevision))
        let raw = try await workspace.agentRoomAction(method: .patch, path: "/link/api/agent-rooms/\(roomId)", fields: fields)
        guard let parsed = PhoneAgentRooms.parseDetail(raw) else { throw NativeFailure.invalidRecord }
        let detail = adoptAgentRoom(parsed)
        if extra["pinned"] != nil || extra["title"] != nil {
            Task { _ = await self.refresh() }
        }
        return detail
    }

    /** Renames a room, retrying once with the latest revision if a live message bumped revision mid-edit. */
    func renameAgentRoom(roomId: String, baseRevision: Int, title: String) async throws -> PhoneRoomDetail {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw NativeFailure.invalidRecord }
        do {
            return try await patchAgentRoom(roomId: roomId, baseRevision: baseRevision, fields: ["title": .string(trimmed)])
        } catch let refusal as NativeHostRefusal where refusal.status == 409 && refusal.code == "room-conflict" {
            let latest = try await loadAgentRoom(roomId, incremental: false).get()
            return try await patchAgentRoom(roomId: roomId, baseRevision: latest.room.revision, fields: ["title": .string(trimmed)])
        }
    }

    /** Pins or unpins a Chat Room in the unified IM top bar, retrying once on revision conflict. */
    func setRoomPinned(roomId: String, baseRevision: Int, pinned: Bool) async throws {
        do {
            _ = try await patchAgentRoom(roomId: roomId, baseRevision: baseRevision, fields: ["pinned": .bool(pinned)])
        } catch let refusal as NativeHostRefusal where refusal.status == 409 && refusal.code == "room-conflict" {
            let latest = try await loadAgentRoom(roomId, incremental: false).get()
            _ = try await patchAgentRoom(roomId: roomId, baseRevision: latest.room.revision, fields: ["pinned": .bool(pinned)])
        }
    }

    /** Pins or unpins a 1:1 Personal Agent in the unified IM top bar, retrying once if its revision moved. */
    func setAgentPinned(agentId: String, pinned: Bool) async -> Bool {
        let record = PhoneAgents.record(snapshot, id: agentId)
        guard record != .null, let request = try? PhoneHelperCreate.setPinned(agent: record, pinned: pinned) else {
            return false
        }
        let outcome = await writeAgent(request)
        if case .done = outcome { return true }
        if case .changed = outcome {
            let fresh = PhoneAgents.record(snapshot, id: agentId)
            guard fresh != .null, let retryReq = try? PhoneHelperCreate.setPinned(agent: fresh, pinned: pinned) else {
                return false
            }
            if case .done = await writeAgent(retryReq) { return true }
        }
        return false
    }

    func steerAgentRoom(roomId: String, sessionId: String, text: String) async throws {
        guard let workspace, transportReady, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        let fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "sessionId": .string(sessionId),
            "text": .string(text),
        ]
        _ = try await workspace.agentRoomAction(method: .post, path: "/link/api/agent-rooms/\(roomId)/steer", fields: fields)
        Task { _ = await self.refresh() }
    }

    /** Previews every active member worktree in a room for user-controlled release during room deletion. */
    func fetchAgentRoomWorktrees(_ roomId: String) async -> PhoneRoomWorktreesSummary? {
        guard PhoneAgentRooms.validRoomId(roomId) else { return nil }
        if case let .ready(json) = await readAgentPart("/link/api/agent-rooms/\(roomId)/worktrees") {
            return PhoneWorktreeSlots.parseRoomWorktrees(json)
        }
        return nil
    }

    @discardableResult
    func deleteAgentRoom(
        _ roomId: String,
        worktreeRelease: String? = nil,
        slots: [[String: NativeJSON]]? = nil
    ) async throws -> Int {
        guard let workspace, transportReady, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        var fields: [String: NativeJSON]? = nil
        if let worktreeRelease {
            var obj: [String: NativeJSON] = [
                "requestId": .string(UUID().uuidString.lowercased()),
                "worktreeRelease": .string(worktreeRelease),
            ]
            if let slots {
                obj["slots"] = .array(slots.map(NativeJSON.object))
            }
            fields = obj
        }
        let raw = try await workspace.agentRoomAction(
            method: .delete,
            path: "/link/api/agent-rooms/\(roomId)",
            fields: fields,
            timeoutSeconds: 60
        )
        agentRoomCache.removeValue(forKey: roomId)
        agentRoomCacheOrder.removeAll { $0 == roomId }
        agentRoomEtags.removeValue(forKey: roomId)
        roomLive.remove(roomId)
        if selectedRoomId == roomId { selectedRoomId = nil }
        Task { _ = await self.refresh() }
        return Int(raw["worktrees"]["removedCount"].integer ?? 0)
    }

    /** Reads the multi-repo worktree bundle inventory for a session (`GET /link/api/tasks/:id/worktrees`). */
    func fetchSessionWorktrees(_ sessionId: String) async -> PhoneWorktreeBundle? {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { return nil }
        if case let .ready(json) = await readAgentPart("/link/api/tasks/\(sessionId)/worktrees") {
            return PhoneWorktreeSlots.parseBundle(json)
        }
        return nil
    }

    /** Releases user-selected worktree slots for a session (`POST /link/api/tasks/:id/worktrees/remove`). */
    func removeSessionWorktrees(
        sessionId: String,
        slots: [[String: NativeJSON]]
    ) async throws -> (removed: Int, branches: Int, failed: Int) {
        guard let workspace, connected, canRun,
              LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { throw NativeFailure.unavailable }
        let fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "slots": .array(slots.map(NativeJSON.object)),
        ]
        let raw = try await workspace.worktreeAction(
            path: "/link/api/tasks/\(sessionId)/worktrees/remove",
            fields: fields
        )
        let removed = Int(raw["removedCount"].integer ?? 0)
        let branches = Int(raw["branchesDeleted"].integer ?? 0)
        let failed = raw["results"].array.filter { !$0["removed"].bool }.count
        Task { _ = await self.refresh() }
        return (removed, branches, failed)
    }

    /** Reads uncommitted/session file changes for a local room member's backing session inside the content window. */
    func readRoomSessionChanges(_ sessionId: String) async -> NativeJSON? {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { return nil }
        if case let .ready(json) = await readAgentPart("/link/api/tasks/\(sessionId)/changes?scope=uncommitted") {
            if !json["files"].array.isEmpty || json["notGit"].array.isEmpty { return json }
            if case let .ready(sessionJson) = await readAgentPart("/link/api/tasks/\(sessionId)/changes?scope=session") {
                return sessionJson
            }
            return json
        }
        return nil
    }

    /** Reads structured diff lines for one changed file to render natively in `DiffTextView`. */
    func readRoomSessionFileDiff(sessionId: String, scope: String, root: String, path: String) async -> [PhoneReviewLine] {
        guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}") else { return [] }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#")
        guard let escScope = scope.addingPercentEncoding(withAllowedCharacters: allowed),
              let escRoot = root.addingPercentEncoding(withAllowedCharacters: allowed),
              let escPath = path.addingPercentEncoding(withAllowedCharacters: allowed) else { return [] }
        let url = "/link/api/tasks/\(sessionId)/changes/file?scope=\(escScope)&root=\(escRoot)&path=\(escPath)&context=3"
        guard case let .ready(json) = await readAgentPart(url) else { return [] }
        var lines: [PhoneReviewLine] = []
        for hunk in json["hunks"].array.prefix(6) {
            for row in hunk["lines"].array.prefix(120) {
                if let parsed = PhoneReviewLine(row) { lines.append(parsed) }
            }
        }
        return lines
    }

    /** Resolves a paired remote/SSH computer's display name and live reachability from `PhoneModel+Computers`. */
    func roomRemoteComputerInfo(hostId: String) -> (host: RegisteredHost?, name: String, online: Bool) {
        if let host = otherHosts.first(where: { $0.device.hostId == hostId }) {
            let reading = computerReadings[host.id]
            return (host, computerName(host), reading?.state == .online)
        }
        return (nil, "工作电脑 · " + String(hostId.prefix(6)), false)
    }

    /** Switches directly to a paired remote computer (and its session when known) from a chat room card. */
    func openRemoteRoomComputer(hostId: String, sessionId: String?) async {
        guard let host = otherHosts.first(where: { $0.device.hostId == hostId }) else { return }
        await openOther(computer: host.id, session: sessionId)
    }
}
