import Foundation
import LatchNativeCore

/** The web's session actions, each through the Host's own route and the workspace's receipts. */
extension PhoneModel {
    func resetSessionActions() {
        clearing = []; subagentStops = PhoneSubagentStops(); forcedStop = PhoneForcedStop(); sessionWarmth = PhoneSessionWarmth(); forkDraft = nil; choosingModel = nil; renaming = nil; deleting = nil
        sessionActionsInFlight = [:]; configInFlight = nil; contentSearch = PhoneContentSearch(); showArchived = false
    }
    var canFork: Bool { canRun && snapshot["catalog"]["features"]["fork"].bool }
    var canSearchContent: Bool { snapshot["catalog"]["features"]["search"].bool && hasScope("view") }
    var openClearing: Bool { sessionId.map { clearing.contains($0) } ?? false }
    func summary(of id: String) -> NativeJSON { snapshot["tasks"].array.first { $0["id"].string == id } ?? (detail["summary"]["id"].string == id ? detail["summary"] : .null) }

    /** Any write built in the core: the same gates and receipts as a message. */
    @discardableResult func perform(_ make: () throws -> NativePendingWrite, blockedAction: String = "执行操作") async -> Bool {
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: blockedAction, restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        let current = generation, reading = contentGeneration
        do {
            guard canRun else { throw NativeFailure.forbidden }
            try await ensureVerified()
            guard current == generation, contentGeneration == reading else { return false }
            guard pending.isEmpty else { throw NativeFailure.resultUnknown }
            return await submit(try make())
        } catch { report(error); return false }
    }

    /** 停止 on one subagent's row, as the web's: 正在停止… until the Host says otherwise, gone on any failure or unknown answer. */
    func stopSubagent(_ id: String) async {
        await touchPart(id, action: "停止子 Agent") { _ = try await $0.stopSubagent(sessionId: $1, subagentId: id) }
    }
    /** 停止 on one piece of background work, by the same rules. */
    func stopBackground(_ id: String) async {
        await touchPart(PhoneBackgroundWork.stopKey(id), action: "停止后台工作") { _ = try await $0.stopBackground(sessionId: $1, workId: id) }
    }
    /** 命令转到后台 on a message that waits for a command. The turn goes on. */
    func moveToBackground(_ messageId: String) async {
        await touchPart(messageId, action: "把命令转到后台") { _ = try await $0.moveToBackground(sessionId: $1, messageId: messageId) }
    }
    private func touchPart(_ key: String, action: String, send: (NativeWorkspace, String) async throws -> Void) async {
        guard let session = sessionId else { return }
        guard transportReady, let workspace else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: action, restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return
        }
        let current = generation
        let outcome = await PhoneSubagentStops.run(key, get: { subagentStops }, set: { subagentStops = $0 }, current: { generation == current }) {
            try await ensureVerified()
            try await send(workspace, session)
        }
        guard let outcome, generation == current else { return }
        if case let .failure(error) = outcome {
            if wentAway(error) {
                notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                    action: action, restoring: restoringTransport, offline: offline, computer: currentComputerName
                ))
            } else {
                report(error)
            }
            feel(.error)
        }
        await refresh()
    }

    /** 从这里分叉: a new session's draft that keeps the source up to this turn. */
    func beginFork(turn index: Int, upTo messageId: String) {
        guard canFork, let id = sessionId else { return }
        let title = currentSummary["title"].string ?? detail["summary"]["title"].string ?? ""
        // A windowed session's turns count from the window, not from the start, so the draft names no number.
        let counted = PhoneConversation.messageWindow(detail) == nil
        forkDraft = PhoneForkDraft(taskId: id, upToMessageId: messageId, title: title, turn: counted ? index + 1 : 0)
    }
    func startFork(_ draft: PhoneForkDraft, plan: PhoneForkPlan, prompt: String, fileRefs: [PhoneFileMatches.Hit] = []) async -> Bool {
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: "分叉会话", restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        let current = generation
        do {
            guard canFork, PhoneConversation.promptLengthIssue(prompt) == nil else { throw NativeFailure.forbidden }
            try await ensureVerified()
            guard current == generation else { return false }
            guard pending.isEmpty else { throw NativeFailure.resultUnknown }
            var fields = draft.fields(snapshot["catalog"], plan: plan, prompt: prompt)
            try attachStartFiles(fileRefs, to: &fields)
            sessionId = nil; detail = .null; contentGeneration = UUID()
            let done = await submit(try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: fields))
            if done, sessionId != nil { startEvents() }
            return done
        } catch { report(error); return false }
    }

    func canChooseBuiltinMode(_ mode: String) -> Bool {
        canRun && PhoneSessionConfig.allowsBuiltinMode(mode, standard: canApproveStandard, elevated: canApproveElevated)
    }

    func canChooseBuiltinDefault(_ draft: PhoneHelperDraft) -> Bool {
        guard draft.harnessId == "standard", let mode = PhoneHelperCreate.selectedPermission(draft.engineOptions, harnessId: draft.harnessId) else { return true }
        return canChooseBuiltinMode(mode)
    }

    func canChooseConfig(_ configId: String, value: String) -> Bool {
        configId != "mode" || detail["summary"]["harnessId"].string != "standard" || canChooseBuiltinMode(value)
    }

    /** 权限, 模型 or 思考: the Harness's own setting; the session shows the new value only once the Host reads it back. */
    func setConfig(_ configId: String, value: String) async {
        guard let id = sessionId, canChooseConfig(configId, value: value) else { return }
        let detail = self.detail, current = generation
        configInFlight = configId
        defer { if generation == current, configInFlight == configId { configInFlight = nil } }
        await perform({ try PhoneSessionConfig.write(sessionId: id, configId: configId, value: value, detail: detail) }, blockedAction: "修改会话设置")
    }

    /** A model of another account of the session's preset: the session moves there before the next message. */
    func setAccount(_ account: String, value: String) async {
        guard let id = sessionId else { return }
        let detail = self.detail, harnesses = snapshot["catalog"]["harnesses"].array, current = generation
        configInFlight = "model"
        defer { if generation == current, configInFlight == "model" { configInFlight = nil } }
        await perform({ try PhoneSessionAccounts.write(sessionId: id, account: account, value: value, detail: detail, harnesses: harnesses) }, blockedAction: "切换模型")
    }
    /** The agent lost or refused its own session. Carry the text record with the person's next message. */
    func reseedSession() async {
        guard let id = sessionId else { return }
        let detail = self.detail, harnesses = snapshot["catalog"]["harnesses"].array
        await perform({ try PhoneSessionAccounts.reseed(sessionId: id, detail: detail, harnesses: harnesses) }, blockedAction: "重新开始会话")
    }

    /** 清空上下文 marks the next message; 保留上下文 takes it back. Nothing goes to the Host until that message is sent. */
    func toggleClearing(_ id: String) {
        if clearing.contains(id) { clearing.remove(id) } else if !PhoneSessionMenu.active(summary(of: id)) { clearing.insert(id) }
    }

    func choose(_ action: PhoneMenuItem.Action, task: NativeJSON) async {
        guard let id = task["id"].string else { return }
        switch action {
        case .rename:
            guard !isSessionActionInFlight(id) else { inform("正在处理这条会话，请稍候。"); return }
            guard transportReady else {
                notifyTransportBlocked(PhoneSessionActionKind.rename.blockedWords(
                    restoring: restoringTransport, offline: offline, computer: currentComputerName
                ))
                feel(.error)
                return
            }
            renaming = task
        case .pin:
            let pinning = !task["pinned"].bool
            let kind: PhoneSessionActionKind = .pin(pinning)
            guard await sessionAction(id: id, kind: kind, { try PhoneSessionWrite.pin(id, pinned: pinning) }) else { return }
            offerUndo(pinning ? "已置顶" : "已取消置顶") { [weak self] in
                _ = await self?.sessionAction(id: id, kind: .pin(!pinning)) { try PhoneSessionWrite.pin(id, pinned: !pinning) }
            }
        case .clear: toggleClearing(id)
        case .archive:
            let archiving = !task["archived"].bool
            let kind: PhoneSessionActionKind = .archive(archiving)
            guard await sessionAction(id: id, kind: kind, { try PhoneSessionWrite.archive(id, archived: archiving) }) else { return }
            if archiving, sessionId == id { closeSession() }
            // The Host forgets a PR it was following when a session is archived; 撤销 brings back the session, not that.
            offerUndo(archiving ? "已归档" : "已取消归档") { [weak self] in
                _ = await self?.sessionAction(id: id, kind: .archive(!archiving)) { try PhoneSessionWrite.archive(id, archived: !archiving) }
            }
        case .delete:
            guard !isSessionActionInFlight(id) else { inform("正在处理这条会话，请稍候。"); return }
            guard transportReady else {
                notifyTransportBlocked(PhoneSessionActionKind.delete.blockedWords(
                    restoring: restoringTransport, offline: offline, computer: currentComputerName
                ))
                feel(.error)
                return
            }
            deleting = task
        case .copy:
            guard detail["summary"]["id"].string == id else { return }
            let latest = freshestDetail
            LocalClipboard.copy(PhoneMarkdown.transcript(latest, harness: engineName(runningEngine(latest["summary"]))))
        }
    }
    @discardableResult func rename(_ task: NativeJSON, title: String) async -> Bool {
        guard let id = task["id"].string else { return false }
        return await sessionAction(id: id, kind: .rename) { try PhoneSessionWrite.rename(id, title: title) }
    }
    func delete(_ task: NativeJSON, worktree: NativeJSON? = nil) async {
        guard let id = task["id"].string else { return }
        guard !isSessionActionInFlight(id) else {
            inform("正在删除这条会话，请稍候。")
            return
        }
        guard transportReady else {
            notifyTransportBlocked(PhoneSessionActionKind.delete.blockedWords(
                restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return
        }
        // Off the session first: a read of what is being deleted would only fail.
        if sessionId == id { closeSession() }
        let ok = await sessionAction(id: id, kind: .delete) {
            if let worktree { return try PhoneSessionWrite.remove(id, worktree: worktree) }
            return try PhoneSessionWrite.remove(id)
        }
        if ok {
            clearing.remove(id); _ = heldDrafts.take(for: id)
        }
    }
    /**
     * Rename, pin, archive and delete as the web does them: one plain request, no receipt kept. Each target row shows
     * in-flight progress and blocks duplicate taps until settled; transport interruptions or unknown answers are surfaced
     * clearly with safe reconciliation rather than silently dropped.
     */
    @discardableResult func sessionAction(
        id: String,
        kind: PhoneSessionActionKind,
        _ make: @escaping @Sendable () throws -> PhoneSessionRequest
    ) async -> Bool {
        guard !isSessionActionInFlight(id) else {
            inform("正在处理这条会话，请稍候。")
            return false
        }
        guard transportReady, let workspace else {
            notifyTransportBlocked(kind.blockedWords(
                restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        let current = generation
        sessionActionsInFlight[id] = kind
        defer { if generation == current { sessionActionsInFlight.removeValue(forKey: id) } }
        do {
            guard canRun else { throw NativeFailure.forbidden }
            let request = try make()
            try await ensureVerified()
            guard current == generation else { return false }
            _ = try await workspace.sessionAction(request)
            guard current == generation else { return false }
            let synced = await refresh()
            if !synced, current == generation, kind == .delete {
                inform("已删除会话，正在同步列表…")
            }
            return true
        } catch {
            guard current == generation else { return false }
            feel(.error)
            let failure = error as? NativeFailure
            if failure == .resultUnknown {
                // Connection dropped or timed out mid-flight: never auto-resend; tell the user clearly and offer reconciliation.
                notifyWarning(kind.unknownResultWords(computer: currentComputerName), actionTitle: "立即核对") { [weak self] in
                    guard let self, self.generation == current else { return }
                    if self.transportReady { _ = await self.refresh() }
                    else { self.retryConnection() }
                }
                if transportReady { _ = await refresh() }
            } else if failure == .unavailable {
                let words = kind.unavailableWords(computer: currentComputerName)
                if kind.setsValue {
                    notify(words, retry: { @MainActor [weak self] in
                        guard let self, self.generation == current else { return }
                        if !self.transportReady { self.retryConnection(); return }
                        _ = await self.sessionAction(id: id, kind: kind, make)
                    })
                } else {
                    notifyTransportBlocked(words)
                }
                if transportReady { _ = await refresh() }
            } else {
                var again: (@MainActor () async -> Void)?
                if kind.setsValue {
                    again = { @MainActor [weak self] in _ = await self?.sessionAction(id: id, kind: kind, make) }
                }
                report(error, retry: again)
                if transportReady { _ = await refresh() }
            }
            return false
        }
    }

    /**
     * 内容中包含: one search at a time, for the query it was asked for, inside the open window. The Host answers one search
     * at a time; a 429 keeps what was found and asks again after the same pause.
     */
    func searchContent(_ query: String) async {
        guard let q = PhoneSearch.query(query), canSearchContent, let workspace, verifiedUntil != nil else {
            contentSearch = PhoneContentSearch(query: query); return
        }
        let current = generation, reading = contentGeneration, window = privateSnapshot.epoch
        do {
            try await PhoneSearchRun.run(query, previous: contentSearch, search: { try await workspace.search(q) },
                pause: { try? await Task.sleep(for: .milliseconds(300)) }) { state in
                // A later query, another connection or a closed window drops what this one finds.
                guard !Task.isCancelled, current == generation, reading == contentGeneration, privateSnapshot.accepts(window),
                      canSearchContent, contentSearch.query == query || state.loading else { return false }
                contentSearch = state
                return true
            }
        } catch {
            if !Task.isCancelled, current == generation, privateSnapshot.accepts(window) {
                report(error, retry: { @MainActor [weak self] in await self?.searchContent(query) })
            }
        }
    }
}
