import Foundation
import LatchNativeCore

/**
 * Window-scoped Agent Chat Rooms controller on iOS:
 * - Zero blind polling: incremental `?after=` delta loads fire strictly on SSE snapshot `revision`/`liveRevision` bumps.
 * - Bounded LRU detail cache (max 8 rooms), cleared immediately when the content window closes, locks, or disconnects.
 * - Multi-computer awareness: surfaces live connection status for paired remote/SSH computers and jumps cleanly via `openOther`.
 */
extension PhoneModel {
    private static let roomCacheLimit = 8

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

    func selectAgentRoom(_ roomId: String?) {
        if let roomId {
            guard PhoneAgentRooms.validRoomId(roomId) else { return }
            if !agentPath.isEmpty { agentPath = [] }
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

    /** Loads initial room page (`?limit=60`) or O(k) incremental delta (`?after=<lastSettledId>`) inside the content window. */
    func loadAgentRoom(_ roomId: String, incremental: Bool = true) async -> Result<PhoneRoomDetail, Error> {
        guard let workspace, connected else { return .failure(NativeFailure.unavailable) }
        let current = generation, content = privateSnapshot.epoch
        let existing = incremental ? cachedAgentRoom(roomId) : nil
        let after = existing.flatMap { PhoneAgentRooms.lastSettledMessageId($0.messages) }
        guard let path = PhoneAgentRooms.detailPath(roomId: roomId, limit: after == nil ? 60 : nil, after: after) else {
            return .failure(NativeFailure.invalidRecord)
        }
        guard let lease = await workspace.lease(), lease.valid else { return .failure(NativeFailure.expired) }
        do {
            let raw = try await workspace.read(path, body: true)
            guard current == generation, privateSnapshot.accepts(content), lease.valid else {
                return .failure(CancellationError())
            }
            guard let parsed = PhoneAgentRooms.parseDetail(raw) else { return .failure(NativeFailure.invalidRecord) }
            let merged = PhoneAgentRooms.mergeDelta(previous: existing, incoming: parsed)
            storeAgentRoom(merged)
            return .success(merged)
        } catch {
            if PhoneAgents.readFailure(error) == .offline { wentAway(error) }
            return .failure(error)
        }
    }

    /** Backward pagination via `?before=<oldestMessageId>&limit=50`. */
    func loadOlderRoomMessages(_ roomId: String) async -> Result<PhoneRoomDetail, Error> {
        guard let workspace, connected,
              let existing = cachedAgentRoom(roomId),
              existing.hasOlder,
              let oldest = existing.messages.first?.id,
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
            let combined = PhoneAgentRooms.prependOlder(current: existing, older: older)
            storeAgentRoom(combined)
            return .success(combined)
        } catch {
            return .failure(error)
        }
    }

    func createAgentRoom(title: String, workspaceId: String?, worktree: Bool, memberIds: [String]) async throws -> PhoneRoomDetail {
        guard let workspace, connected, canRun else { throw NativeFailure.unavailable }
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
        storeAgentRoom(detail)
        Task { _ = await self.refresh() }
        return detail
    }

    func postAgentRoomMessage(roomId: String, text: String, replyToId: String? = nil) async throws -> PhoneRoomDetail {
        guard let workspace, connected, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        var fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "text": .string(text),
        ]
        if let replyToId, PhoneAgentRooms.validMessageId(replyToId) {
            fields["replyToId"] = .string(replyToId)
        }
        let raw = try await workspace.agentRoomAction(
            method: .post,
            path: "/link/api/agent-rooms/\(roomId)/messages",
            fields: fields,
            timeoutSeconds: 45
        )
        guard let detail = PhoneAgentRooms.parseDetail(raw["room"]) else { throw NativeFailure.invalidRecord }
        storeAgentRoom(detail)
        Task { _ = await self.refresh() }
        return detail
    }

    func controlAgentRoom(roomId: String, action: String, agentId: String? = nil, messageId: String? = nil) async throws -> PhoneRoomDetail {
        guard let workspace, connected, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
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
        guard let detail = PhoneAgentRooms.parseDetail(raw) else { throw NativeFailure.invalidRecord }
        storeAgentRoom(detail)
        Task { _ = await self.refresh() }
        return detail
    }

    func patchAgentRoom(roomId: String, baseRevision: Int, fields extra: [String: NativeJSON]) async throws -> PhoneRoomDetail {
        guard let workspace, connected, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        var fields = extra
        fields["requestId"] = .string(UUID().uuidString.lowercased())
        fields["baseRevision"] = .number(Double(baseRevision))
        let raw = try await workspace.agentRoomAction(method: .patch, path: "/link/api/agent-rooms/\(roomId)", fields: fields)
        guard let detail = PhoneAgentRooms.parseDetail(raw) else { throw NativeFailure.invalidRecord }
        storeAgentRoom(detail)
        Task { _ = await self.refresh() }
        return detail
    }

    func steerAgentRoom(roomId: String, sessionId: String, text: String) async throws {
        guard let workspace, connected, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        let fields: [String: NativeJSON] = [
            "requestId": .string(UUID().uuidString.lowercased()),
            "sessionId": .string(sessionId),
            "text": .string(text),
        ]
        _ = try await workspace.agentRoomAction(method: .post, path: "/link/api/agent-rooms/\(roomId)/steer", fields: fields)
        Task { _ = await self.refresh() }
    }

    func deleteAgentRoom(_ roomId: String) async throws {
        guard let workspace, connected, canRun, PhoneAgentRooms.validRoomId(roomId) else { throw NativeFailure.unavailable }
        _ = try await workspace.agentRoomAction(method: .delete, path: "/link/api/agent-rooms/\(roomId)")
        agentRoomCache.removeValue(forKey: roomId)
        agentRoomCacheOrder.removeAll { $0 == roomId }
        if selectedRoomId == roomId { selectedRoomId = nil }
        Task { _ = await self.refresh() }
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
