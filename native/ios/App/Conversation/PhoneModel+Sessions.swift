import Foundation
import LatchNativeCore

struct PhoneDecisionContext {
    let sessionId: String
    let runId: String?
    let isCurrent: @MainActor () -> Bool
}

struct PhoneQuestionDraft {
    let asyncSession: String?
    var page = 0
    var choices: [String: Set<String>] = [:]
    var other: [String: String] = [:]
    var writing = false
    var collapsed = false
}

extension PhoneModel {
    var canQueueAttachments: Bool { canQueueCurrent && snapshot["catalog"]["features"]["queueAttachments"].bool }
    var canQueueCurrent: Bool { snapshot["catalog"]["features"]["queue"].bool }
    /** Whether the open session is stopping: this phone asked and has no answer yet, or the Host says so, whoever asked. */
    var stoppingCurrent: Bool {
        guard let sessionId else { return false }
        return controlsInFlight.contains(Self.cancelPath(sessionId)) || PhoneSessions.rowStatus(currentSummary) == .stopping
    }
    static func cancelPath(_ id: String) -> String { "/link/api/tasks/\(id)/cancel" }
    static func approvalPath(_ id: String) -> String { "/link/api/approvals/" + id }
    /** true once the Host answered, false when it refused or failed, nil when nothing was sent or the result is unknown. */
    @discardableResult private func performControl(path: String, fields: [String: NativeJSON], context: PhoneDecisionContext? = nil) async -> Bool? {
        guard context?.isCurrent() != false else { return nil }
        #if LATCH_SCREENS
        if staged, ScreensStage.finishConsultationApproval(path, fields: fields, model: self) { return true }
        #endif
        guard let workspace, transportReady, !path.hasSuffix("/cancel") || !controlsInFlight.contains(path) else { return nil }
        let current = generation, previous = controlTail
        controlsInFlight.insert(path)
        let turn = Task { @MainActor () -> Bool? in
            await previous?.value
            guard generation == current, transportReady else { return nil }
            do {
                var body = fields
                if let saved = try await workspace.pendingControl() {
                    var earlier = saved["fields"].object, requested = fields
                    earlier.removeValue(forKey: "requestId"); requested.removeValue(forKey: "requestId")
                    guard saved["path"].string == path, earlier == requested else {
                        // This one was never sent: the earlier control must be confirmed first.
                        await refreshControlPending(); report(NativeFailure.resultUnknown); return nil
                    }
                    body = saved["fields"].object
                }
                guard generation == current, transportReady, context?.isCurrent() != false else { return nil }
                _ = try await workspace.freeAction(path: path, fields: body)
                guard generation == current else { return nil }
                await refreshControlPending(); _ = await refresh()
                return true
            } catch {
                guard generation == current else { return nil }
                await refreshControlPending()
                let failure = error as? NativeFailure
                if (failure == .unavailable || failure == .resultUnknown), installedTransport != nil, transportReady, !restoringTransport {
                    Task { @MainActor [weak self] in
                        guard let self, self.generation == current, self.transportReady, !self.restoringTransport else { return }
                        _ = await self.refresh(includeSelectedBody: false)
                    }
                }
                // The pending bar already says it and offers the same request again.
                if failure == .resultUnknown || error is CancellationError { return nil }
                // Turning an approval down is a decision: its failure stays an alert; a stop's is a notice.
                report(error, blocking: path.hasPrefix("/link/api/approvals/"))
                return false
            }
        }
        controlTail = Task { _ = await turn.value }
        let outcome = await turn.value
        if generation == current { controlsInFlight.remove(path) }
        return outcome
    }
    /**
     * Content opens without asking. With Face ID turned on in 设置, its sheet appears by itself the first time content is
     * opened; declining it is not an error: the conversation offers the one way back, and nothing else nags.
     * `continuing`: the content generation of a tap that already selected this session, reused so one tap resets it once.
     */
    func openSession(_ id: String, resuming retained: BodyLease? = nil, fromInbox: Bool = false, continuing tapped: UUID? = nil) async {
        if let row = snapshot["tasks"].array.first(where: { $0["id"].string == id }), openRoomMember(row) { return }
        cancelInboxPrefetch(except: id)
        #if LATCH_SCREENS
        // A staged page has no stream to be live on, so it asks to open what it already shows.
        if staged, sessionId == id, detail["summary"]["id"].string == id { return }
        #endif
        guard let workspace else { sessionId = id; detail = .null; return }
        let current = generation
        let goesOn = continues(tapped, session: id)
        let reading = goesOn ? contentGeneration : UUID(), selectedTab = tab, selectedPath = agentPath
        let reusingSame = sessionId == id && detail["summary"]["id"].string == id
        select(id)
        if !reusingSame {
            if transportReady, projectListConfirmed, hasContentWindow, let hit = cachedSessionBody(id) {
                applyCachedDetail(hit)
            } else if detail != .null {
                detail = .null
            }
        }
        if detailFailed != nil { detailFailed = nil }
        if !goesOn { contentGeneration = reading; PreviewFiles.clear() }
        openingSessionId = id
        defer {
            if openingSessionId == id && contentGeneration == reading {
                openingSessionId = nil
                flushPostOpenBackgroundWork()
            }
        }
        func stillReading() -> Bool {
            !Task.isCancelled && current == generation && sessionId == id && contentGeneration == reading
                && ((!fromInbox && retained == nil) || (selectedTab == tab && selectedPath == agentPath))
                && retained?.valid != false && (!fromInbox || (!workItemsShown && PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: id)))
        }
        var checkedCache: BodyLease?
        func showCachedBodyIfNeeded() async {
            guard detail == .null, stillReading(), transportReady, projectListConfirmed,
                  let transport = installedTransport, let lease = bodyLease, lease.valid,
                  checkedCache?.sameWindow(as: lease) != true else { return }
            let cached = try? await workspace.cachedDetail(id)
            // A concurrent live read may have already won while the vault was opening.
            guard detail == .null, stillReading(), installedTransport === transport, transport.valid,
                  bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
            checkedCache = lease
            guard let cached, PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: id) else { return }
            cacheSessionBody(cached, for: id)
            applyCachedDetail(cached)
        }
        if hasContentWindow { await showCachedBodyIfNeeded() }
        guard stillReading() else { return }
        do {
            do {
                // A transient failure of the shelf's shared verification has the same retry budget as our own.
                if let opening = teamListOpening, opening.transport === installedTransport { try await opening.task.value }
                try await ensureVerified(resuming: retained, whileCurrent: stillReading)
            } catch {
                // If an upgrade or concurrent binding swapped the transport mid-verify while we are already connected, retry once cleanly.
                let transient = error is CancellationError || wentAway(error)
                guard transient, retained == nil, stillReading(), connected, transportReady, !restoringTransport else { throw error }
                try await Task.sleep(for: .milliseconds(150))
                guard stillReading() else { return }
                try await ensureVerified(resuming: nil, whileCurrent: stillReading)
            }
        }
        catch {
            guard stillReading() else { return }
            if error is CancellationError || wentAway(error) {
                // Transient transport recovery / Relay blip: preserve intent so reconnect resumes opening automatically
                // instead of stranding the user on "内容已锁定".
                if restoringTransport || !connected {
                    resumeAfterListing = visibleSessionIntent(requiresRetainedLease: false)
                } else if detail == .null {
                    detailFailed = id
                }
                return
            }
            if (error as? NativeFailure) != .declined { report(error, retry: { @MainActor [weak self] in await self?.openSession(id) }) }
            return
        }
        guard var lease = await workspace.lease(), stillReading(), retained?.sameWindow(as: lease) != false else { return }
        await showCachedBodyIfNeeded()
        do {
            // Complete the initial body read BEFORE starting the SSE stream so Relay doesn't contend with parallel
            // duplicate reads or overflow the 8-slot pre-body event queue.
            for attempt in 0..<2 {
                guard stillReading() else { return }
                do {
                    _ = try await readSelectedBody(id, workspace: workspace)
                    guard stillReading() else { return }
                    guard !detailCached, detail["summary"]["id"].string == id else { throw NativeReadFailure.failed }
                    break
                } catch {
                    guard attempt == 0, stillReading(), connected, !restoringTransport else { throw error }
                    let retryable = wentAway(error)
                        || (error as? NativeReadFailure) == .failed
                        || (error as? NativeFailure) == .eventOverflow
                        || (error is CancellationError && transportReady)
                    let staleLease = (error as? NativeFailure) == .expired && retained == nil && !PhoneFaceID.isOn && transportReady
                    guard retryable || staleLease else { throw error }
                    try? await Task.sleep(for: .milliseconds(220))
                    guard stillReading(), connected, !restoringTransport else { throw error }
                    if staleLease {
                        try await ensureVerified(resuming: nil, whileCurrent: stillReading)
                        if let freshLease = await workspace.lease() { lease = freshLease }
                    }
                }
            }
            guard stillReading() else { return }
            try lease.requireValid()
            startEvents()
            let summary = detail["summary"]
            let status = summary["status"].string
            let runOutcome = summary["runOutcome"].string
            let failed = status == "failed" || (status == "idle" && runOutcome == "failed")
            let abnormalReasons: Set<String> = ["process-exited", "login-required", "turn-ended", "host-stopped"]
            let abnormalInterrupted = (status == "interrupted" || (status == "idle" && runOutcome == "interrupted"))
                && summary["runEnd"]["reason"].string.map { abnormalReasons.contains($0) } == true
            let completed = status == "idle" && (runOutcome == nil || runOutcome == "completed")
            if failed || abnormalInterrupted || completed {
                let openedSummary = PhoneNotificationLedger.shared.summary(
                    computer: selectedHost?.id,
                    snapshot: snapshot,
                    privateConfirmed: notifiesPrivate
                )
                if !PhoneNotificationLedger.shared.markSessionRead(id, in: openedSummary).isEmpty {
                    reconcileIconBadgeAfterUserRead()
                }
                PhonePush.shared.retractDelivered(forSession: id, computer: selectedHost?.id)
                if let settle = summary["board"]["settle"].string, !settle.isEmpty {
                    Task { await workspace.attendOpened(sessionId: id, settle: settle) }
                }
            }
        } catch {
            guard stillReading() else { return }
            if error is CancellationError || wentAway(error) || (error as? NativeReadFailure) == .failed {
                if restoringTransport || !connected {
                    resumeAfterListing = visibleSessionIntent(requiresRetainedLease: false)
                    return
                }
                // Keep any cached copy already on screen; if none exists, offer retry instead of spinning forever.
                await showCachedBodyIfNeeded()
                guard stillReading() else { return }
                if detail == .null { detailFailed = id }
                else { startEvents() }
            } else if [NativeFailure.expired, .forbidden, .contextChanged].contains(error as? NativeFailure) { report(error) }
            else { detailFailed = id }
        }
    }
    /** Keeps unsent text out of sight with the window it was written beside. */
    func holdDraft(_ text: String, for id: String?, destination: PhoneStart.Destination? = nil) {
        guard store != nil, let id else { return }
        heldDrafts.set(text, for: id, opening: heldDrafts.opening, permitted: true, destination: destination)
    }
    func takeDraft(for id: String?) -> String? {
        guard verifiedUntil != nil, let id else { return nil }
        return heldDrafts.take(for: id)
    }
    func clearHeldDraft(for id: String?) {
        guard let id else { return }
        _ = heldDrafts.take(for: id)
    }
    /** Back to the list; the window stays open for the next conversation. */
    func closeSession() {
        flushDeferredSummaryProjectionIfNeeded()
        if sessionId != nil { sessionId = nil }
        if detail != .null { detail = .null }
        if startingSessionPreview != nil { startingSessionPreview = nil }
        contentGeneration = UUID()
        PreviewFiles.clear()
        startEvents()
    }
    func findMentionFiles(_ query: String, in scope: PhoneMentionScope) async throws -> PhoneFileMatches {
        let host = generation, selection = contentGeneration, window = privateSnapshot.epoch
        func current() -> Bool {
            guard host == generation, selection == contentGeneration, window == privateSnapshot.epoch,
                  connected, hasContentWindow, scope.offered(in: snapshot) else { return false }
            if case let .session(id) = scope { return id == sessionId }
            return true
        }
        guard current() else { throw NativeFailure.contextChanged }
        #if LATCH_SCREENS
        if staged { return try ScreensStage.fileMatches(query) }
        #endif
        guard let workspace, let access = currentFileAccess else { throw NativeFailure.expired }
        let matches = try await workspace.findMentionFiles(query, in: scope, access: access)
        try Task.checkCancellation()
        guard current(), currentFileAccess?.transport === access.transport, currentFileAccess?.lease.sameWindow(as: access.lease) == true else {
            throw NativeFailure.contextChanged
        }
        return matches
    }
    func attachStartFiles(_ files: [PhoneFileMatches.Hit], to fields: inout [String: NativeJSON]) throws {
        guard !files.isEmpty else { return }
        guard fields["mode"]?.string == "agent", let project = fields["workspaceId"]?.string, let harness = fields["harnessId"]?.string else {
            throw NativeFailure.forbidden
        }
        try PhoneMentionScope.project(workspace: project, harness: harness).attach(files, to: &fields, snapshot: snapshot)
    }
    func start(_ choice: PhoneStartChoice, prompt: String, attachments: [String] = [], fileRefs: [PhoneFileMatches.Hit] = [], autoTeam: Bool = false, autoTeamEdits: Bool = false) async -> Bool {
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: "新建会话", restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        let current = generation
        do {
            guard canRun, PhoneConversation.promptLengthIssue(prompt) == nil, attachments.count <= PhoneAttachments.perMessage else { throw NativeFailure.forbidden }
            sessionId = nil; detail = .null; contentGeneration = UUID()
            try await ensureVerified()
            guard current == generation else { return false }
            guard pending.isEmpty else { throw NativeFailure.resultUnknown }
            var fields = PhoneStart.newSessionFields(snapshot["catalog"], choice: choice, prompt: prompt)
            if autoTeam {
                guard PhoneAutoTeam.supports(snapshot, harnessId: fields["harnessId"]?.string, mode: fields["mode"]?.string),
                      PhoneAutoTeam.supportsProject(snapshot, workspaceId: fields["workspaceId"]?.string),
                      attachments.isEmpty, fileRefs.isEmpty else { throw NativeFailure.forbidden }
                fields["autoTeam"] = .bool(true)
            }
            try PhoneAutoTeam.addEdits(autoTeamEdits, to: &fields, snapshot: snapshot)
            try attachStartFiles(fileRefs, to: &fields)
            if !attachments.isEmpty { fields["attachmentIds"] = .array(attachments.map { .string($0) }) }
            let done = await submit(try NativePendingWrite(method: .post, path: "/link/api/tasks", fields: fields))
            if done, let active = sessionId, !hasLiveBodyStream(for: active) { startEvents() }
            return done
        } catch { report(error); return false }
    }
    /** Attachments keep the session and, for an immediate steer, the turn selected before the upload. */
    @discardableResult func send(text: String, followUp: PhoneFollowUp = .send, steerRun: String? = nil, nextModel: PhoneModelChoice? = nil,
        attachments: [String] = [], fileRefs: [PhoneFileMatches.Hit] = [], target: String?? = nil, draftOwner: UUID? = nil,
        autoTeam: Bool = false, autoTeamAgents: [String] = [], autoTeamEdits: Bool = false, keepsClearing: Bool = false, sendAt: String? = nil) async -> Bool {
        let queue = followUp == .queue, steer = followUp == .steer
        awayFirstNew = nil
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: steer ? "引导本轮" : queue ? "加入队列" : "发送消息",
                restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        if let target, target != sessionId { if let key = target { attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachSend.movedWords }; return false }
        guard followUp != .none, !phonePromptTrim(text).isEmpty || !attachments.isEmpty, PhoneConversation.promptLengthIssue(text) == nil,
              attachments.count <= PhoneAttachments.perMessage else { return false }
        let current = generation, selected = sessionId, reading = contentGeneration
        // Recheck after verification, before submit claims the reservation.
        func draftCurrent() -> Bool {
            guard generation == current, sessionId == selected, contentGeneration == reading else { return false }
            if let draftOwner {
                guard let selected, heldDrafts.reserved(for: selected, owner: draftOwner) != nil,
                      attachments.isEmpty || attachSending[selected] == draftOwner else { return false }
            }
            guard !attachments.isEmpty, let selected else { return true }
            if busy || !pending.isEmpty {
                attachTrays[selected]?.note = "草稿已保留，请等上一项操作完成后再发送。"
                return false
            }
            if let issue = followUp.attachmentIssue(steerRun: detailCached ? nil : steerRun, summary: currentSummary,
                detail: detail, stopping: stoppingCurrent, queueAttachments: canQueueAttachments) {
                attachTrays[selected]?.note = issue
                return false
            }
            return true
        }
        do {
            guard canRun else { throw NativeFailure.forbidden }
            #if LATCH_SCREENS
            if staged, ScreensStage.scene == "prompt-inflight", let selected, let draftOwner, let proof = ScreensStage.composerProbe {
                return await ScreensStage.acceptPrompt(self, session: selected, owner: draftOwner, text: text, proof: proof)
            }
            #endif
            try await ensureVerified()
            guard draftCurrent() else { return false }
            guard pending.isEmpty else { throw NativeFailure.resultUnknown }
            let path = selected.map { "/link/api/tasks/" + $0 + "/prompt" } ?? "/link/api/tasks"
            var fields: [String: NativeJSON] = ["prompt": .string(text)]
            if autoTeam {
                guard !queue, !steer, attachments.isEmpty, fileRefs.isEmpty,
                      PhoneAutoTeam.supportsTurn(snapshot, detail: detail, session: selected) else { throw NativeFailure.forbidden }
                let owner = PhoneAgentChat.owner(detail["summary"])
                let privateLead = owner != nil || detail["summary"]["agentPrivate"].bool
                try PhoneAutoTeam.addSpecialists(autoTeamAgents, to: &fields,
                    available: PhoneAutoTeam.specialists(snapshot, privateLead: privateLead, owner: owner))
                fields["autoTeam"] = .bool(true)
            }
            try PhoneAutoTeam.addEdits(autoTeamEdits, to: &fields, snapshot: snapshot)
            if let nextModel, sessionId != nil { fields["model"] = .object(["providerId": .string(nextModel.providerId), "model": .string(nextModel.model)]) }
            if steer { fields["steer"] = .bool(true) }
            else if queue { fields["queue"] = .bool(true) }
            // The Host sends it then: one a session, listed with what waits.
            else if let sendAt { fields["queue"] = .bool(true); fields["sendAt"] = .string(sendAt) }
            else if sessionId == nil { fields["mode"] = .string("agent") }
            let fresh = sessionId.map { clearing.contains($0) && !queue && !steer && !keepsClearing } ?? false
            if fresh { fields["freshContext"] = .bool(true) }
            if !fileRefs.isEmpty {
                guard let selected else { throw NativeFailure.forbidden }
                try PhoneMentionScope.session(selected).attach(fileRefs, to: &fields, snapshot: snapshot)
            }
            if !attachments.isEmpty { fields["attachmentIds"] = .array(attachments.map { .string($0) }) }
            let request = try NativePendingWrite(method: .post, path: path, fields: fields, requestId: (draftOwner ?? UUID()).uuidString)
            let sent = await submit(request, draftOwner: draftOwner, whileCurrent: draftCurrent)
            if sent, fresh, pending.isEmpty, let selected { clearing.remove(selected) }
            return sent
        } catch { noteWriteFailure(error); report(error); return false }
    }
    /** A press on the goal strip: the Harness's own command as the person's message. Their draft and 清空上下文 wait for what they type. */
    func runGoalCommand(_ command: String, session: String) async {
        guard sessionId == session, detail["summary"]["id"].string == session, pending.isEmpty, !busy else { return }
        await send(text: command, followUp: PhoneSessionGoal.followUp(currentSummary != .null ? currentSummary : detail["summary"]), keepsClearing: true)
    }
    func sendTeamRound(_ round: PhoneMemberMentions.Round, draft: String, session: String, hasMaterials: Bool) async -> Bool {
        guard round.reason == nil, sessionId == session, detail["summary"]["id"].string == session, pending.isEmpty,
              PhoneMemberMentions(snapshot: snapshot, session: session)?.round(in: draft, hasMaterials: hasMaterials) == round else { return false }
        do {
            let receipt = try PhoneTeamRoundReceipt(session: session, team: round.teamId, opening: heldDrafts.opening, draft: draft)
            let request = try receipt.write(itemIds: round.itemIds, prompt: round.prompt)
            let reading = contentGeneration
            guard canRun, hasContentWindow, privateSnapshot.confirmed, let transport = installedTransport else { return false }
            let outcome = await write(request, on: transport) {
                self.sessionId == session && self.contentGeneration == reading
                    && PhoneMemberMentions(snapshot: self.snapshot, session: session)?.round(in: draft, hasMaterials: hasMaterials) == round
            }
            switch outcome {
            case .done: receipt.clearSentDraft(in: heldDrafts); return true
            case let .refused(refusal): notify(refusal.message.isEmpty ? "未能派给团队成员" : refusal.message)
            case let .unknown(refusal): if let refusal, !refusal.message.isEmpty { error = "结果未确认 · " + refusal.message }
            case let .failed(problem): if !(problem is CancellationError) { report(problem) }
            }
            return false
        } catch { report(error); return false }
    }
    @discardableResult func performTeamControl(_ make: () throws -> NativePendingWrite) async -> Bool {
        guard let session = sessionId, detail["summary"]["id"].string == session, pending.isEmpty,
              canRun, hasContentWindow, privateSnapshot.confirmed, let transport = installedTransport else { return false }
        let reading = contentGeneration
        do {
            let request = try make()
            let outcome = await write(request, on: transport) {
                self.sessionId == session && self.contentGeneration == reading
            }
            switch outcome {
            case .done: return true
            case let .refused(refusal): notify(refusal.message.isEmpty ? "暂时无法完成操作" : refusal.message)
            case let .unknown(refusal): if let refusal, !refusal.message.isEmpty { error = "结果未确认 · " + refusal.message }
            case let .failed(problem): if !(problem is CancellationError) { report(problem) }
            }
            return false
        } catch { report(error); return false }
    }
    /** A queue action still on the wire has no retry or abandon action until its outcome is known. */
    func beginSubmission(_ request: NativePendingWrite, promptSession: String?, control: PhoneQueueControl?, retry: Bool) {
        if (promptSession != nil || control != nil) && submittingRequestId != request.requestId { submittingRequestId = request.requestId }
        if !retry { pending.append(request) }
    }

    @discardableResult func submit(_ request: NativePendingWrite, draftOwner: UUID? = nil,
        whileCurrent: () -> Bool = { true }, queueIssue: ((_ message: String, _ code: String) -> Void)? = nil) async -> Bool {
        if request.teamRound != nil { return false }
        guard let workspace, transportReady, !busy else { return false }
        let current = generation, initialReading = contentGeneration
        do { try await ensureVerified(whileCurrent: whileCurrent) } catch { report(error); return false }
        guard current == generation, initialReading == contentGeneration, transportReady, !busy, whileCurrent() else { return false }
        // Older pending writes belong to this Host and may already have succeeded. Only their original request may settle them.
        if !pending.contains(where: { $0.requestId == request.requestId }) {
            let owner = PhonePending.topicOwner(request) ?? PhoneHistory.promptSession(request.path).flatMap { PhoneAgentChat.owner(summary(of: $0)) }
            if let reason = agentDestination(owner).localBlocker { notify(reason); return false }
        }
        let selected = sessionId, reading = contentGeneration
        busy = true; defer { if generation == current { busy = false } }
        // A message with attachments hears the Host's own refusal: `attachment-released` proves it was not delivered, even on a retry.
        let attached = PhoneAttachments.count(request) > 0, retried = pending.contains { $0.requestId == request.requestId }
        let promptSession = PhoneHistory.promptSession(request.path)
        let control = PhoneQueueControl(request)
        // Only a visible queue control initiates a new change. A late retry cannot recreate a settled write.
        if control != nil {
            guard canRun, retried ? pending.count == 1 : (queueIssue != nil && pending.isEmpty) else { return false }
        }
        let opening = heldDrafts.opening, window = privateSnapshot.epoch
        let attachmentKey = attached ? Self.trayKey(request) : nil
        var taken: String?
        if let draftOwner {
            guard !retried, let promptSession, draftOwner.uuidString == request.requestId,
                  let held = heldDrafts.claim(for: promptSession, owner: draftOwner) else { return false }
            taken = held
        } else if !retried, let key = attachmentKey, let owner = attachSending[key] {
            taken = heldDrafts.claim(for: key, owner: owner)
        }
        defer { if generation == current, submittingRequestId == request.requestId { submittingRequestId = nil } }
        var mayReturnPrompt: Bool {
            guard let promptSession, hasContentWindow, privateSnapshot.accepts(window), canRun else { return false }
            return PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: promptSession)
        }
        func discardRefusedWrite(confirmedRetry: Bool = false, mayRestore: Bool = true) {
            pending.removeAll { $0.requestId == request.requestId }
            if promptSession == nil, let key = attachmentKey, let taken, !taken.isEmpty, mayRestore,
               hasContentWindow, privateSnapshot.accepts(window), canRun {
                heldDrafts.restore(taken, for: key, opening: opening)
            }
            heldDrafts.restoreRefusedPrompt(request, taken: taken, confirmedRetry: confirmedRetry, opening: opening, permitted: mayRestore && mayReturnPrompt)
        }
        do {
            beginSubmission(request, promptSession: promptSession, control: control, retry: retried)
            let asyncAnswer = PhonePending.questionAnswerTarget(request) != nil && (try? NativeJSON.decode(request.body))?["asyncReply"].string != nil
            let value = try await workspace.submit(request, timeoutSeconds: control == .interrupt ? 60 : 15, explain: attached || control != nil || asyncAnswer || PhoneDispatchReview.isAnswer(request),
                retryAnswered: { (attached && $0.code == "attachment-released") ||
                    (asyncAnswer && $0.status == 409 && ["question-target-changed", "question-answering", "question-answered", "question-closed"].contains($0.code)) },
                mustBePending: retried && (control != nil || asyncAnswer))
            guard generation == current else { return false }
            // Keep the submitting row until the refreshed transcript can take its place.
            if promptSession == nil { pending.removeAll { $0.requestId == request.requestId } }
            defer { if promptSession != nil, generation == current { pending.removeAll { $0.requestId == request.requestId } } }
            if let key = attachmentKey { attachmentsSent(key) }
            guard contentGeneration == reading else { return false }
            if request.method == "POST", let target = selected, sessionId == target, hasContentWindow, canRun,
               privateSnapshot.accepts(window), request.path == "/link/api/tasks/\(target)/conversation-references", whileCurrent(),
               let id = value["reference"].string.flatMap(UUID.init(uuidString:)) {
                let fields = try? JSONDecoder().decode(NativeJSON.self, from: request.body)
                let name = fields?["source"].string.flatMap { summary(of: $0)["title"].string } ?? "会话"
                let currentDraft = heldDrafts.text(for: target, visible: true)
                heldDrafts.set(PhoneInputReferences.insertingGrant(id, title: name, in: currentDraft),
                    for: target, opening: opening, permitted: true)
            }
            func moveNextDraft() {
                guard let key = attachmentKey, let id = value["sessionId"].string,
                      generation == current, hasContentWindow, privateSnapshot.accepts(window), heldDrafts.opening == opening,
                      let next = heldDrafts.take(for: key) else { return }
                heldDrafts.restore(next, for: id, opening: opening)
            }
            if request.method == "POST", request.path == "/link/api/tasks", PhonePending.topicOwner(request) == nil {
                // Clear any held new-session draft and mentions as soon as the Host accepts the start,
                // before `sessionId` unmounts the new-session view or after a retry from the list bar.
                if attached { moveNextDraft() }
                else { clearHeldDraft(for: Self.newSessionTray) }
                clearHeldMentions(for: Self.newSessionTray)
                returnedText[Self.newSessionTray] = nil
            }
            if sessionId == selected, contentGeneration == reading, let id = value["sessionId"].string {
                if startingSessionPreview != nil { startingSessionPreview?.sessionId = id }
                sessionId = id
            }
            if request.method == "DELETE", value["removed"].bool, value["deliveryUnknown"].bool {
                error = "排队项已移除。先前的发送结果仍待确认，请核对会话记录。"
            }
            noteWriteReceipt()
            if let target = PhonePending.reseedTarget(request) { lostSessions.remove(target) }
            if let target = PhonePending.questionAnswerTarget(request) {
                questionDrafts.removeValue(forKey: target.questionId)
            }
            if let promptSession, sessionId == promptSession, hasLiveBodyStream(for: promptSession) {
                // Live body SSE delivers the accepted prompt delta directly; avoid blocking `busy` & composer on 2 Relay RTTs.
                pending.removeAll { $0.requestId == request.requestId }
                Task { @MainActor [weak self] in
                    guard let self, self.generation == current else { return }
                    _ = await self.refresh(includeSelectedBody: false)
                }
            } else {
                await refresh()
                if let active = sessionId, connected, hasContentWindow, !hasLiveBodyStream(for: active) {
                    startEvents()
                }
            }
            // A new topic keeps its original editor mounted until finishTopic returns.
            if attached, PhonePending.topicOwner(request) != nil { moveNextDraft() }
            return true
        } catch let unsettled as NativeUnsettledRefusal {
            // Still unknown: the pending row stays, with the Host's words.
            guard generation == current, contentGeneration == reading else { return false }
            error = unsettled.refusal.message.isEmpty ? NativeFailure.resultUnknown.errorDescription : unsettled.refusal.message
            return false
        } catch let refusal as NativeHostRefusal {
            guard generation == current else { return false }
            let update = control.flatMap { _ in Self.queueUpdate(refusal) }
            if update == nil { noteWriteFailure() }
            discardRefusedWrite(confirmedRetry: retried)
            // A released attachment still belongs to the original session's tray after navigating away.
            guard hasContentWindow, privateSnapshot.accepts(window),
                  contentGeneration == reading || (refusal.code == "attachment-released" && mayReturnPrompt) else { return false }
            if let update, let queueIssue {
                guard selected == sessionId, contentGeneration == reading else { return false }
                queueIssue(update, refusal.code)
                await refresh()
                return false
            }
            if let target = PhonePending.questionAnswerTarget(request), refusal.status == 409 {
                switch refusal.code {
                case "question-target-changed": notify("执行状态已变化，请核对后重新提交回答。")
                case "question-answering": notify("另一份回答正在提交，请等候确认。")
                case "question-answered", "question-closed":
                    questionDrafts.removeValue(forKey: target.questionId)
                    notify("这组提问已结束，请查看会话。")
                default: attachmentRefused(request, refusal: refusal, retried: retried); return false
                }
                await refresh()
                return false
            }
            attachmentRefused(request, refusal: refusal, retried: retried)
            return false
        } catch {
            guard generation == current else { return false }
            noteWriteFailure(error)
            let failure = error as? NativeFailure
            // A local retry failure says nothing about delivery of the first request.
            if failure != .resultUnknown && !(retried && (promptSession != nil || control != nil)) {
                discardRefusedWrite(mayRestore: failure != .expired && failure != .revoked && failure != .forbidden && failure != .contextChanged)
            }
            guard contentGeneration == reading else { return false }
            if (error as? NativeFailure) == .sessionLost, let id = PhoneHistory.promptSession(request.path) {
                let shown = detail["summary"]["id"].string == id
                if PhoneHistory.stopsAsLost(shown ? detail["summary"] : summary(of: id))
                    || (shown && PhoneSessionAccounts.canRecoverText(detail, harnesses: snapshot["catalog"]["harnesses"].array)) {
                    lostSessions.insert(id)
                    return false
                }
            }
            // Probe connection liveness & reconcile Host evidence immediately if a write dropped on a silently dead socket.
            if (failure == .unavailable || failure == .resultUnknown), installedTransport != nil, transportReady, !restoringTransport {
                let probeBody = failure == .resultUnknown && sessionId != nil
                Task { @MainActor [weak self] in
                    guard let self, self.generation == current, self.transportReady, !self.restoringTransport else { return }
                    _ = await self.refresh(includeSelectedBody: probeBody)
                }
            }
            report(error)
            return failure == .resultUnknown
        }
    }
    /** Ordinary concurrency conflicts belong beside the queue. Access denials and unknown writes keep their own paths. */
    static func queueUpdate(_ refusal: NativeHostRefusal) -> String? {
        guard refusal.status == 409 || (refusal.status == 404 && refusal.code == "queue-not-found") else { return nil }
        switch refusal.code {
        case "queue-order": return "队列顺序已变化，请按最新顺序操作。"
        case "queue-content-changed": return "消息刚刚更新，请重试。"
        case "queue-run-changed": return "当前轮次已变化，请重新查看队列后再确认。"
        case "queue-run-unsettled": return "这一轮没有正常结束，这条消息没有发出。请核对后再发送。"
        case "queue-settled", "queue-not-found": return "这条消息已处理，请查看最新队列。"
        case "queue-steer-unavailable", "steer-unavailable": return "未能引导本轮，请查看这条消息的排队状态。"
        case "task-running": return "本轮还在进行，结束后可从队首发送。"
        case "queue-paused", "queue-context-changed":
            return refusal.message.isEmpty ? "队列已暂停，消息仍保留。" : PhoneConversation.visible(refusal.message)
        default: return nil
        }
    }
    /** The composer a message's attachments came from. */
    static func trayKey(_ request: NativePendingWrite) -> String? { PhoneAttachments.key(of: request) }
    /**
     * A message with attachments the Host refused for certain. Released uploads mark their rows (only 移除 is left) and a
     * retried message's text goes back into its input, as the web's does; anything else is said in the Host's words.
     */
    private func attachmentRefused(_ request: NativePendingWrite, refusal: NativeHostRefusal, retried: Bool) {
        let key = Self.trayKey(request)
        if refusal.code == "attachment-released", let key {
            attachTrays[key, default: PhoneAttachTray()].markReleased()
            attachTrays[key]?.note = PhoneAttachments.releasedWords
            // Sessions use heldDrafts; the new-session sheet and a new topic have their own fields.
            if retried, key.hasPrefix("\u{0}"), let text = PhonePending.prompt(request), !text.isEmpty { returnedText[key] = text }
            return
        }
        notify(refusal.message.isEmpty ? "暂时无法完成，请稍后重试。" : refusal.message)
    }
    /** User-confirmed release of a non-prompt pending write on this device; the Host keeps its own state. */
    func abandonUnknownWrite(_ request: NativePendingWrite) async {
        guard let workspace, !busy, hasContentWindow,
              pending.contains(where: { $0.requestId == request.requestId }) else { return }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        do {
            var recorded = false
            if PhoneSessionFollows.recognizes(request) {
                let window = privateSnapshot.epoch
                recorded = try await workspace.followRecorded(request)
                guard current == generation, privateSnapshot.accepts(window), hasContentWindow, transportReady else { return }
            }
            try await workspace.settlePending(request.requestId)
            guard generation == current else { return }
            pending.removeAll { $0.requestId == request.requestId }
            if recorded { notify("电脑已确认这次跟进操作。") }
            if let target = PhonePending.questionAnswerTarget(request) {
                questionDrafts.removeValue(forKey: target.questionId)
            }
            if transportReady { await refresh() }
        } catch { if current == generation { report(error) } }
    }
    /** A person releases this phone's pending queue change, team round or team control write. The Host keeps its delivery record. */
    func abandonSessionWrite(_ request: NativePendingWrite) async {
        guard let workspace, !busy, hasContentWindow,
              request.teamRound != nil || PhoneQueueControl(request) != nil || PhoneTeamControl(request) != nil,
              pending.contains(where: { $0.requestId == request.requestId }) else { return }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        do {
            try await workspace.settlePending(request.requestId)
            guard generation == current else { return }
            pending.removeAll { $0.requestId == request.requestId }
            await refresh()
        } catch { if current == generation { report(error) } }
    }
    /**
     * 放弃这次提交: this phone stops waiting for a message's answer. When the open session already lists it by its
     * requestId it was delivered (`.delivered`); otherwise its text comes back (`.text`), to send again as a new message.
     * Nil while another write runs, so a retry in flight is never dropped.
     */
    func abandonPrompt(_ request: NativePendingWrite) async -> PhoneAbandoned? {
        guard let workspace, !busy, let text = PhonePending.prompt(request), pending.contains(where: { $0.requestId == request.requestId }) else { return nil }
        let current = generation
        busy = true; defer { if generation == current { busy = false } }
        // The session read afresh; the copy on screen only when that read fails.
        var seen = NativeJSON.null
        if case let .session(id) = PhonePending.kind(request) {
            if let fresh = try? await workspace.detail(id) { seen = fresh }
            else if detail["summary"]["id"].string == id { seen = detail }
            guard generation == current else { return nil }
        }
        let twin = PhonePending.queuedTwin(request, detail: seen)
        let delivered = PhonePending.delivered(request, detail: seen)
        do { try await workspace.settlePending(request.requestId) } catch { report(error); return nil }
        guard generation == current else { return nil }
        pending.removeAll { $0.requestId == request.requestId }
        // Its uploads stay held for that request on the Host (设置 › 设备 releases them); they cannot go with another.
        if PhoneAttachments.count(request) > 0, let key = Self.trayKey(request) {
            attachTrays[key]?.clear(); attachTrays[key] = nil
            if !delivered { attachTrays[key, default: PhoneAttachTray()].note = "附件随这次提交放下了，需要时重新添加" }
        }
        // Delivered, it took its 清空上下文 with it, as an answered send does.
        if delivered, case let .session(id) = PhonePending.kind(request) { clearing.remove(id) }
        return delivered ? .delivered : .text(text, queuedTwin: twin != nil)
    }
    @discardableResult func mutate(_ method: NativeHTTPMethod, path: String, fields: [String: NativeJSON], context: PhoneDecisionContext? = nil) async -> Bool {
        let whileCurrent: @MainActor () -> Bool = { context?.isCurrent() != false }
        guard whileCurrent() else { return false }
        #if LATCH_SCREENS
        if staged, method == .post, ScreensStage.finishConsultationApproval(path, fields: fields, model: self) { return true }
        if staged, ScreensStage.scene == "question-reminder", method == .post,
           path == "/link/api/tasks/ses_review/questions/question-work/answer" {
            return ScreensStage.answerFixtureQuestion(fields, model: self)
        }
        #endif
        let current = generation, reading = contentGeneration
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: path.hasPrefix("/link/api/approvals/") ? "提交审批" : "提交操作",
                restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return false
        }
        do {
            // Turning a request down reduces what runs, so the Host asks only that the device can see it.
            let declining = fields["decision"] == .string("reject") && connected && snapshot["device"]["status"].string == "active"
            guard declining || (path.hasPrefix("/link/api/approvals/") ? canApproveStandard || canApproveElevated || canRun : canRun) else { throw NativeFailure.forbidden }
            try await ensureVerified(whileCurrent: whileCurrent)
            guard current == generation, contentGeneration == reading, whileCurrent() else { return false }
            guard pending.isEmpty else { throw NativeFailure.resultUnknown }
            return await submit(try NativePendingWrite(method: method, path: path, fields: fields), whileCurrent: whileCurrent)
        }
        // A decision on an approval is consent: its failure stays an alert.
        catch { noteWriteFailure(error); report(error, blocking: path.hasPrefix("/link/api/approvals/")); return false }
    }
    /** Captures the run the stop button was drawn for, including a newer body than the session list. */
    var currentStopContext: PhoneDecisionContext? {
        guard let id = sessionId, Self.canStop(currentSummary) else { return nil }
        let host = generation, run = Self.stopRun(currentSummary)
        return PhoneDecisionContext(sessionId: id, runId: run) { [weak self] in
            guard let self, generation == host, sessionId == id else { return false }
            let summary = currentSummary
            return Self.canStop(summary) && Self.stopRun(summary) == run
        }
    }
    private static func stopRun(_ summary: NativeJSON) -> String? {
        summary["runId"].string ?? summary["live"]["runId"].string
    }
    private static func canStop(_ summary: NativeJSON) -> Bool {
        ["running", "waiting-approval"].contains(summary["status"].string ?? "") && summary["live"]["activity"].string != "cancelling"
    }
    func stop(context: PhoneDecisionContext) async {
        guard context.isCurrent() else { return }
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: "停止运行", restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return
        }
        let id = context.sessionId
        var fields: [String: NativeJSON] = ["requestId": .string(UUID().uuidString)]
        let summary = id == sessionId ? currentSummary : (snapshot["tasks"].array.first { $0["id"].string == id } ?? .null)
        if let run = context.runId ?? Self.stopRun(summary) { fields["runId"] = .string(run) }
        if await performControl(path: Self.cancelPath(id), fields: fields, context: context) == false { feel(.error) }
    }
    /** The run 立即结束 is offered for once its stop has been waited for (`PhoneForcedStop`). */
    var forceableRun: String? { PhoneForcedStop.offered(currentSummary, catalog: snapshot["catalog"], stopping: stoppingCurrent) }
    /** Goes beside the stop that is still waited for, never in its place. */
    func forceStop(_ run: String) async {
        guard let id = sessionId, run == forceableRun, transportReady, let workspace, let request = forcedStop.begin(run) else { return }
        let current = generation
        do {
            try await workspace.forceStop(sessionId: id, runId: run, requestId: request)
            guard generation == current else { return }
            forcedStop.end(unknown: false)
        } catch {
            guard generation == current else { return }
            let unknown = error as? NativeFailure == .resultUnknown
            forcedStop.end(unknown: unknown)
            if !unknown { report(error) }
            feel(.error)
        }
        await refresh()
    }
    /** The person began to write in the empty input. */
    func warmSession() {
        guard let id = sessionId, canRun, transportReady, hasContentWindow, let workspace,
              sessionWarmth.begin(currentSummary, catalog: snapshot["catalog"], now: Date()) else { return }
        Task { await workspace.warmSession(id) }
    }
    func reject(_ id: String, context: PhoneDecisionContext? = nil) async {
        guard transportReady else {
            notifyTransportBlocked(PhoneReconnectCopy.actionBlocked(
                action: "拒绝请求", restoring: restoringTransport, offline: offline, computer: currentComputerName
            ))
            feel(.error)
            return
        }
        switch await performControl(path: Self.approvalPath(id), fields: ["decision": .string("reject"), "requestId": .string(UUID().uuidString)], context: context) {
        case true?: feel(.warning)
        case false?: feel(.error)
        case nil: break
        }
    }
    /**
     * 拒绝 with the note written for it on the approval. A note is input to the model, so it goes as a write, checked as
     * typing is; never as the free control a plain 拒绝 is.
     */
    func reject(_ id: String, note: String, context: PhoneDecisionContext? = nil) async {
        await decision(allows: false, path: Self.approvalPath(id), fields: ["decision": .string("reject"), "note": .string(note)], context: context)
    }
    func allow(_ id: String, option: String?, context: PhoneDecisionContext? = nil) async {
        var fields: [String: NativeJSON] = ["decision": .string("allow")]
        if let option { fields["optionId"] = .string(option) }
        await decision(allows: true, path: Self.approvalPath(id), fields: fields, context: context)
    }
    /** One of 更多's choices: the option the Host named, kept with its requestId until it is answered. */
    func decide(_ id: String, option: String, allows: Bool, context: PhoneDecisionContext? = nil) async {
        await decision(allows: allows, path: Self.approvalPath(id), fields: ["decision": .string(allows ? "allow" : "reject"), "optionId": .string(option)], context: context)
    }
    /**
     * Syncs `POST /tasks/:id/attend { opened: true }` to the Host when acknowledging or dismissing settled notifications
     * (completed, failed, or abnormally interrupted including `host-stopped`) so badges clear consistently across iPhone,
     * Mac Dock, Web and APNs. Queues targets when temporarily disconnected or before the content window opens.
     */
    func attendNotifications(entries: [PhoneNotificationEntry]) {
        guard !entries.isEmpty else { return }
        let abnormalReasons: Set<String> = ["process-exited", "login-required", "turn-ended", "host-stopped"]
        var tasksById: [String: NativeJSON] = [:]
        for task in snapshot["tasks"].array {
            if let id = task["id"].string { tasksById[id] = task }
        }
        var seen = Set<String>()
        var targets: [(String, String)] = []
        var roomTargets = Set<String>()
        for entry in entries where !entry.isActionRequired {
            let id = entry.sessionId
            if PhoneAgentRooms.validRoomId(id) {
                roomTargets.insert(id)
                continue
            }
            guard let task = tasksById[id] else { continue }
            guard !task["archived"].bool, task["reviewOf"] == .null, task["roomOf"] == .null,
                  task["teamOf"] == .null, task["personal"] == .null else { continue }
            let status = task["status"].string ?? ""
            guard status != "running" && status != "waiting-approval" else { continue }
            guard let settle = task["board"]["settle"].string ?? entry.settle, !settle.isEmpty else { continue }
            let runOutcome = task["runOutcome"].string
            let isFailed = status == "failed" || (status == "idle" && runOutcome == "failed")
                || (entry.category == .problem && entry.kind == "failed")
            let isAbnormalInterrupted = (status == "interrupted" || (status == "idle" && runOutcome == "interrupted"))
                && task["runEnd"]["reason"].string.map { abnormalReasons.contains($0) } == true
            let isCompleted = (status == "idle" && (runOutcome == nil || runOutcome == "completed"))
                || entry.category == .ready
            if (isFailed || isAbnormalInterrupted || isCompleted), seen.insert("\(id)\n\(settle)").inserted {
                targets.append((id, settle))
            }
        }
        guard !targets.isEmpty || !roomTargets.isEmpty else { return }
        guard transportReady, hasContentWindow, let workspace else {
            for target in targets where !pendingAttendTargets.contains(where: { $0.sessionId == target.0 && $0.settle == target.1 }) {
                pendingAttendTargets.append((sessionId: target.0, settle: target.1))
            }
            for roomId in roomTargets where !pendingAttendTargets.contains(where: { $0.sessionId == roomId }) {
                pendingAttendTargets.append((sessionId: roomId, settle: "__room_opened__"))
            }
            if pendingAttendTargets.count > 64 { pendingAttendTargets.removeFirst(pendingAttendTargets.count - 64) }
            return
        }
        let current = generation
        Task { @MainActor [weak self] in
            for (id, settle) in targets {
                await workspace.attendOpened(sessionId: id, settle: settle)
            }
            if let self {
                for roomId in roomTargets {
                    await self.attendAgentRoom(roomId, opened: true)
                }
            }
            guard let self, self.generation == current, self.transportReady else { return }
            _ = await self.refresh(includeSelectedBody: false)
        }
    }

    /** Backwards-compatible helper for acknowledging failed notifications by session ID. */
    func attendFailedNotifications(sessionIds: [String]) {
        guard connected, hasContentWindow, let workspace, !sessionIds.isEmpty else { return }
        let wanted = Set(sessionIds)
        let abnormalReasons: Set<String> = ["process-exited", "login-required", "turn-ended", "host-stopped"]
        var targets: [(String, String)] = []
        for task in snapshot["tasks"].array {
            guard let id = task["id"].string, wanted.contains(id) else { continue }
            guard !task["archived"].bool, task["reviewOf"] == .null, task["roomOf"] == .null,
                  task["teamOf"] == .null, task["personal"] == .null else { continue }
            let status = task["status"].string ?? ""
            guard status != "running" && status != "waiting-approval" else { continue }
            guard let settle = task["board"]["settle"].string, !settle.isEmpty else { continue }
            let runOutcome = task["runOutcome"].string
            let isFailed = (status == "failed" || (status == "idle" && runOutcome == "failed"))
                && task["board"]["group"].string == "attention"
            let isAbnormalInterrupted = (status == "interrupted" || (status == "idle" && runOutcome == "interrupted"))
                && task["runEnd"]["reason"].string.map { abnormalReasons.contains($0) } == true
            if isFailed || isAbnormalInterrupted {
                targets.append((id, settle))
            }
        }
        guard !targets.isEmpty else { return }
        Task {
            for (id, settle) in targets {
                await workspace.attendOpened(sessionId: id, settle: settle)
            }
        }
    }

    /** Felt only once the Host has the decision: success for allowing, warning for turning down, error when it failed. */
    private func decision(allows: Bool, path: String, fields: [String: NativeJSON], context: PhoneDecisionContext?) async {
        let failures = writeFailures, receipts = writeReceipts
        let sent = await mutate(.post, path: path, fields: fields, context: context)
        if sent, writeReceipts != receipts { feel(allows ? .success : .warning) }
        else if !sent, writeFailures != failures { feel(.error) }
    }
}

/** What 放弃这次提交 left: the message was already in its session, or its text to put back into the input. */
enum PhoneAbandoned: Equatable {
    case delivered
    /** `queuedTwin`: the session's queue holds an item with the same text, perhaps another device's; it stays there. */
    case text(String, queuedTwin: Bool)
}

extension PhoneAbandoned {
    static let queuedTwinWords = "队列里同样文字的一条还在，在队列里发送或移除"
}
