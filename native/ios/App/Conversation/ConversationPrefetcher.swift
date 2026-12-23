import LatchNativeCore
import UIKit

/**
 * Directional scroll lookahead and session warm-up coordinator.
 *
 * Pre-parses upcoming replies' Markdown (blocks + grouped `MarkdownPiece`s + inline file candidates), pre-warms
 * `MarkdownStyle` prose attributed strings and Markdown table column layouts, pre-warms syntax highlighting, LCS diffs,
 * and decoded tool payloads off MainActor, incrementally warms `MarkdownTextViewPool`, batch-resolves local Markdown
 * images and inline code-path links, prefetches attachment & project thumbnails at low priority (always yielding to
 * visible tiles), and pre-renders nearby Mermaid diagrams.
 *
 * Never opens a content window, never triggers Face ID, and cancels immediately on session switch, lock, or window close.
 */
@MainActor final class ConversationPrefetcher {
    private var activeSession: String?
    private var lastVisibleIndex: Int?
    /** -1 while scrolling up toward older turns (default on open); +1 while scrolling down. */
    private var direction = -1
    private var localWarmedTurnIds: Set<String> = []
    private var networkWarmedTurnIds: Set<String> = []
    private var preparedImageSessions: Set<String> = []
    private var networkDebounce: Task<Void, Never>?
    private var activeTasks: [Task<Void, Never>] = []
    private var mermaidInFlight: Set<String> = []
    private var lastDark = false

    func cancelAll() {
        networkDebounce?.cancel()
        networkDebounce = nil
        for task in activeTasks { task.cancel() }
        activeTasks.removeAll()
        activeSession = nil
        lastVisibleIndex = nil
        direction = -1
        localWarmedTurnIds.removeAll()
        networkWarmedTurnIds.removeAll()
        preparedImageSessions.removeAll()
        mermaidInFlight.removeAll()
    }

    /** Called when a session opens, updates, or prepends earlier turns. */
    func warmSession(session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, model.sessionId == session else { return }
        lastDark = dark
        if activeSession != session {
            cancelAll()
            activeSession = session
            direction = -1
        }
        guard !turns.isEmpty else { return }
        MarkdownTextViewPool.warm(target: 32)
        MarkdownTablePool.warm(target: 4)

        let anchor = min(max(0, lastVisibleIndex ?? (turns.count - 1)), turns.count - 1)
        // Wave 1 (immediate, high priority): warm closest turns around viewport so initial scroll-up hits 100% warm caches.
        scheduleLocalWindowWarm(around: anchor, aheadCount: 12, behindCount: 4, priority: .userInitiated,
                                session: session, turns: turns, model: model, dark: dark)
        // Wave 2 (background): progressively warm remaining loaded turns outward from anchor before they scroll into view.
        scheduleBackgroundSweep(around: anchor, session: session, turns: turns, model: model, dark: dark)
        // Network/vault lookahead requires an active verified body lease.
        scheduleNetworkWindowWarm(around: anchor, session: session, turns: turns, model: model, dark: dark)

        // Once per session per window: hydrate encrypted session image index and batch-resolve local Markdown images.
        if let lease = model.bodyLease, lease.valid, !preparedImageSessions.contains(session) {
            preparedImageSessions.insert(session)
            let snapshotTurns = turns
            let anchorIndex = anchor
            let task = Task { [weak self, weak model] in
                let refs = await Task.detached(priority: .utility) {
                    Self.collectLocalMarkdownImages(in: snapshotTurns, around: anchorIndex, limit: 64)
                }.value
                guard let self, let model, !Task.isCancelled, self.activeSession == session,
                      model.hasContentWindow, model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                await model.prepareMarkdownImages(refs, session: session)
            }
            track(task)
        }
    }

    /** Lightweight visibility hook from TurnView.onAppear (zero @Published mutations, zero debounce starvation). */
    func noteVisible(index: Int, session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, model.sessionId == session else { return }
        lastDark = dark
        if activeSession != session {
            cancelAll()
            activeSession = session
            direction = -1
        }
        if let previous = lastVisibleIndex, previous != index {
            direction = index < previous ? -1 : 1
        }
        lastVisibleIndex = index

        // Local CPU-only lookahead dispatches immediately without cancelling prior in-flight batches so continuous
        // scrolling never starves pre-warming.
        scheduleLocalWindowWarm(around: index, aheadCount: 12, behindCount: 4, priority: .userInitiated,
                                session: session, turns: turns, model: model, dark: dark)

        // Network/vault prefetch stays politely debounced so fast flings do not burst HTTP/2 streams.
        networkDebounce?.cancel()
        networkDebounce = Task { [weak self, weak model] in
            do { try await Task.sleep(for: .milliseconds(45)) } catch { return }
            guard let self, let model, !Task.isCancelled, self.activeSession == session,
                  model.sessionId == session, model.hasContentWindow else { return }
            let currentTurns = model.transcriptTurns.turns
            guard !currentTurns.isEmpty else { return }
            let clamped = min(max(0, index), currentTurns.count - 1)
            self.scheduleNetworkWindowWarm(around: clamped, session: session, turns: currentTurns, model: model, dark: dark)
        }
    }

    /**
     * Pre-warms newly settled tail turns off MainActor when a streaming reply commits or a fresh detail arrives.
     */
    func warmTailIfSettled(turns: [PhoneTurn], session: String, model: PhoneModel) {
        guard model.hasContentWindow, model.sessionId == session, !turns.isEmpty else { return }
        let dark = effectiveDark()
        let tail = Array(turns.suffix(3))
        var target: [PhoneTurn] = []
        for turn in tail where hasUncachedSettledReplies(turn) {
            target.append(turn)
        }
        guard !target.isEmpty else { return }
        let turnsToWarm = target
        let epoch = model.privateSnapshot.epoch
        let bodyFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 16)
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let scale = displayScale()
        let task = Task { [weak model, turnsToWarm] in
            let prepared = await Task.detached(priority: .userInitiated) {
                Self.prepareLocal(turns: turnsToWarm, bodyFontSize: bodyFontSize, codeFontSize: codeFontSize,
                                  dark: dark, displayScale: scale)
            }.value
            guard let model, !Task.isCancelled, model.hasContentWindow,
                  model.privateSnapshot.accepts(epoch), model.sessionId == session else { return }
            Self.installLocal(prepared)
        }
        track(task)
    }

    /**
     * Pre-warms an incoming earlier-messages page off MainActor BEFORE committing `history.transcript.prepend(...)`.
     * Eliminates main-thread Markdown parsing, table cell layout, code highlighting, and tool payload JSON decode
     * hitches during `prepend_while_scrolling` and `prepend_while_idle`.
     */
    func warmMessagesBeforeCommit(_ messages: [NativeJSON], session: String, model: PhoneModel) async {
        guard model.hasContentWindow, model.sessionId == session, !messages.isEmpty else { return }
        let epoch = model.privateSnapshot.epoch
        let dark = effectiveDark()
        let bodyFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 16)
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let scale = displayScale()
        let lease = model.bodyLease
        let workspace = model.workspace

        let prepared = await Task.detached(priority: .userInitiated) {
            let turns = PhoneConversation.turns(messages)
            return Self.prepareLocal(turns: turns, bodyFontSize: bodyFontSize, codeFontSize: codeFontSize,
                                     dark: dark, displayScale: scale)
        }.value
        guard !Task.isCancelled, model.hasContentWindow, model.privateSnapshot.accepts(epoch),
              model.sessionId == session else { return }
        Self.installLocal(prepared)
        for id in prepared.turnIds { localWarmedTurnIds.insert(id) }

        if let lease, lease.valid, let workspace, !prepared.attachments.isEmpty {
            let attachments = Array(prepared.attachments.prefix(8))
            let vaultTask = Task { [weak model] in
                for (id, sha256) in attachments {
                    guard let model, !Task.isCancelled, model.hasContentWindow,
                          model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                    await PhonePictures.warmAttachmentFromVault(id, sha256: sha256, lease: lease, workspace: workspace)
                }
            }
            track(vaultTask)
        }
    }

    /**
     * Local-only warm-up for prefetched Inbox sessions or staged earlier pages:
     * pre-parses Markdown + prose/tables/code/tool payloads, pre-warms diffs, and decodes vault-cached attachment
     * thumbnails with zero network calls.
     */
    func warmMessagesLocalOnly(_ messages: [NativeJSON], session: String, tailLimit: Int?, model: PhoneModel) {
        guard model.hasContentWindow else { return }
        let epoch = model.privateSnapshot.epoch
        let dark = effectiveDark()
        let bodyFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 16)
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let scale = displayScale()
        let lease = model.bodyLease
        let workspace = model.workspace
        let task = Task { [weak model] in
            let (prepared, transcript) = await Task.detached(priority: .utility) { () -> (LocalBatch, PhoneTranscriptTurns) in
                let transcript = PhoneTranscriptTurns(preparing: messages)
                let slice: [PhoneTurn] = tailLimit.map { Array(transcript.turns.suffix($0)) } ?? transcript.turns
                return (Self.prepareLocal(turns: slice, bodyFontSize: bodyFontSize, codeFontSize: codeFontSize,
                                          dark: dark, displayScale: scale), transcript)
            }.value
            guard let model, !Task.isCancelled, model.hasContentWindow,
                  model.privateSnapshot.accepts(epoch) else { return }
            model.keepTranscript(transcript, of: session)
            Self.installLocal(prepared)
            if let lease, lease.valid, let workspace {
                for (id, sha256) in prepared.attachments.prefix(8) {
                    guard !Task.isCancelled, model.hasContentWindow,
                          model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                    await PhonePictures.warmAttachmentFromVault(id, sha256: sha256, lease: lease, workspace: workspace)
                }
            }
        }
        track(task)
    }

    // MARK: - Local CPU Pre-Warming (Markdown, Prose, Tables, Code, Diffs, Tool Payloads)

    private struct PreparedCodeSize: @unchecked Sendable {
        let rich: NSAttributedString
        let size: CGSize
    }

    private struct LocalBatch: Sendable {
        let turnIds: [String]
        let parses: [(text: String, blocks: [PhoneRichBlock]?, pieces: [MarkdownPiece]?, fileCandidates: [String])]
        let codeSizes: [PreparedCodeSize]
        let attachments: [(String, String?)]
    }

    private func effectiveDark() -> Bool {
        if activeSession != nil { return lastDark }
        return UITraitCollection.current.userInterfaceStyle == .dark
    }

    private func displayScale() -> CGFloat {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first?.screen.scale ?? 2
    }

    private func hasUncachedSettledReplies(_ turn: PhoneTurn) -> Bool {
        for reply in turn.replies {
            if reply["role"].string == "assistant", reply["state"].string != "streaming",
               let text = reply["text"].string, !text.isEmpty, text.utf8.count <= PhoneRichText.limit,
               MarkdownCache.cached(text) == nil {
                return true
            }
        }
        return false
    }

    private func scheduleLocalWindowWarm(around anchor: Int, aheadCount: Int, behindCount: Int, priority: TaskPriority,
                                         session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, model.sessionId == session else { return }
        let ahead = direction
        var indices: [Int] = [anchor]
        for step in 1...aheadCount {
            let next = anchor + ahead * step
            if turns.indices.contains(next) { indices.append(next) }
        }
        for step in 1...behindCount {
            let back = anchor - ahead * step
            if turns.indices.contains(back) { indices.append(back) }
        }
        var targetTurns: [PhoneTurn] = []
        for idx in indices {
            let turn = turns[idx]
            if localWarmedTurnIds.insert(turn.id).inserted || hasUncachedSettledReplies(turn) {
                targetTurns.append(turn)
            }
        }
        if localWarmedTurnIds.count > 512 { localWarmedTurnIds.removeAll() }
        guard !targetTurns.isEmpty else { return }

        let epoch = model.privateSnapshot.epoch
        let bodyFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 16)
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let scale = displayScale()
        let turnsToWarm = targetTurns
        let task = Task { [weak self, weak model, turnsToWarm] in
            let prepared = await Task.detached(priority: priority) {
                Self.prepareLocal(turns: turnsToWarm, bodyFontSize: bodyFontSize, codeFontSize: codeFontSize,
                                  dark: dark, displayScale: scale)
            }.value
            guard let self, let model, !Task.isCancelled, self.activeSession == session,
                  model.sessionId == session, model.hasContentWindow,
                  model.privateSnapshot.accepts(epoch) else { return }
            Self.installLocal(prepared)
        }
        track(task)
    }

    /** Progressively pre-warms all remaining turns in the loaded window in small batches so fast scroll-up never hits cold parses. */
    private func scheduleBackgroundSweep(around anchor: Int, session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, model.sessionId == session else { return }
        var ordered: [PhoneTurn] = []
        let limit = min(turns.count, 60)
        ordered.reserveCapacity(limit)
        for offset in 1..<turns.count {
            if ordered.count >= limit { break }
            let up = anchor - offset
            if turns.indices.contains(up) {
                let turn = turns[up]
                if localWarmedTurnIds.insert(turn.id).inserted { ordered.append(turn) }
            }
            let down = anchor + offset
            if ordered.count < limit, turns.indices.contains(down) {
                let turn = turns[down]
                if localWarmedTurnIds.insert(turn.id).inserted { ordered.append(turn) }
            }
        }
        guard !ordered.isEmpty else { return }
        let epoch = model.privateSnapshot.epoch
        let bodyFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 16)
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let scale = displayScale()
        let sweepTurns = ordered
        let task = Task { [weak self, weak model, sweepTurns] in
            for start in stride(from: 0, to: sweepTurns.count, by: 6) {
                guard let self, let model, !Task.isCancelled, self.activeSession == session,
                      model.sessionId == session, model.hasContentWindow,
                      model.privateSnapshot.accepts(epoch) else { return }
                let slice = Array(sweepTurns[start..<min(start + 6, sweepTurns.count)])
                let prepared = await Task.detached(priority: .utility) {
                    Self.prepareLocal(turns: slice, bodyFontSize: bodyFontSize, codeFontSize: codeFontSize,
                                      dark: dark, displayScale: scale)
                }.value
                guard !Task.isCancelled, self.activeSession == session,
                      model.sessionId == session, model.hasContentWindow,
                      model.privateSnapshot.accepts(epoch) else { return }
                Self.installLocal(prepared)
                await Task.yield()
            }
        }
        track(task)
    }

    private static func installLocal(_ prepared: LocalBatch) {
        for item in prepared.parses {
            MarkdownCache.installPrepared(
                text: item.text,
                blocks: item.blocks,
                pieces: item.pieces,
                fileCandidates: item.fileCandidates
            )
        }
        for entry in prepared.codeSizes {
            ConversationTextSizeCache.store(entry.size, rich: entry.rich, width: 0, wraps: false)
        }
    }

    private nonisolated static func prepareLocal(
        turns: [PhoneTurn],
        bodyFontSize: CGFloat,
        codeFontSize: CGFloat,
        dark: Bool,
        displayScale: CGFloat
    ) -> LocalBatch {
        var turnIds: [String] = []
        turnIds.reserveCapacity(turns.count)
        var parses: [(text: String, blocks: [PhoneRichBlock]?, pieces: [MarkdownPiece]?, fileCandidates: [String])] = []
        var codeSizes: [PreparedCodeSize] = []
        var attachments: [(String, String?)] = []
        var seenAtt = Set<String>()

        for turn in turns {
            if Task.isCancelled { break }
            turnIds.append(turn.id)
            PhoneConversation.warmDiffs(for: turn)
            PhoneConversation.warmToolPayloads(for: turn)
            if let user = turn.user {
                for chip in PhoneAttachments.chips(user) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
            }
            for reply in turn.replies {
                if Task.isCancelled { break }
                for chip in PhoneAttachments.chips(reply) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
                if reply["role"].string == "tool", PhoneConversation.toolKind(reply) == "execute",
                   let cmd = PhoneConversation.commandInfo(reply)?.command, cmd.utf16.count <= 8_192 {
                    _ = CodeHighlight.shellLine(PhoneConversation.visible(cmd), size: 13)
                }
                guard reply["role"].string == "assistant",
                      reply["state"].string != "streaming",
                      let text = reply["text"].string, !text.isEmpty,
                      text.utf8.count <= PhoneRichText.limit else { continue }
                let entry = PhoneMarkdownCache.cached(text) ?? PhoneMarkdownCache.parseSync(text, storeResult: true)
                let blocks = entry.blocks
                let pieces = blocks.map { MarkdownPiece.group($0) }
                parses.append((text, blocks, pieces, entry.fileCandidates))
                if let pieces {
                    MarkdownStyle.warmPieces(pieces, bodySize: bodyFontSize, dark: dark, displayScale: displayScale)
                }
                guard let blocks else { continue }
                for block in blocks {
                    if case let .code(language, code, open, _, _) = block,
                       language?.lowercased() != "mermaid", !open, !code.isEmpty, code.utf8.count <= 65_536 {
                        let preview = firstLines(code, limit: 18)
                        let rich = CodeHighlight.attributed(PhoneConversation.visible(preview), language: language, size: codeFontSize)
                        let measured = rich.boundingRect(
                            with: CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude),
                            options: [.usesLineFragmentOrigin, .usesFontLeading],
                            context: nil
                        ).size
                        let size = CGSize(width: ceil(measured.width) + 2, height: ceil(measured.height))
                        if size.height.isFinite && size.height > 0 {
                            codeSizes.append(PreparedCodeSize(rich: rich, size: size))
                        }
                    }
                }
            }
        }
        return LocalBatch(turnIds: turnIds, parses: parses, codeSizes: codeSizes, attachments: attachments)
    }

    // MARK: - Network & Vault Window Lookahead (Requires Verified BodyLease)

    private struct NetworkBatch: Sendable {
        let attachments: [(String, String?)]
        let localImages: [String]
        let fileCandidates: [String]
        let mermaids: [String]
    }

    private func scheduleNetworkWindowWarm(around anchor: Int, session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, let lease = model.bodyLease, lease.valid, model.sessionId == session else { return }
        let ahead = direction
        var indices: [Int] = [anchor]
        for step in 1...8 {
            let next = anchor + ahead * step
            if turns.indices.contains(next) { indices.append(next) }
        }
        for step in 1...3 {
            let back = anchor - ahead * step
            if turns.indices.contains(back) { indices.append(back) }
        }
        var targetTurns: [PhoneTurn] = []
        for idx in indices {
            let turn = turns[idx]
            if networkWarmedTurnIds.insert(turn.id).inserted {
                targetTurns.append(turn)
            }
        }
        if networkWarmedTurnIds.count > 512 { networkWarmedTurnIds.removeAll() }
        guard !targetTurns.isEmpty else { return }

        let fileScope = ReplyFileScope.current(model)
        let workspace = model.workspace
        let access = model.currentFileAccess
        let turnsToWarm = targetTurns

        let task = Task { [weak self, weak model, turnsToWarm] in
            let batch = await Task.detached(priority: .utility) {
                Self.collectNetworkTargets(turns: turnsToWarm)
            }.value
            guard let self, let model, !Task.isCancelled, self.activeSession == session,
                  model.sessionId == session, model.hasContentWindow,
                  model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }

            // 1. Prefetch drawn attachment thumbnails at low priority (yields to visible loads).
            for (attId, sha256) in batch.attachments.prefix(12) {
                guard !Task.isCancelled, self.activeSession == session, lease.valid else { return }
                if model.cachedPicture(attachment: attId) == nil {
                    let imgTask = Task { [weak model] in
                        _ = await model?.picture(attachment: attId, sha256: sha256, priority: .prefetch)
                    }
                    self.track(imgTask)
                }
            }

            // 2. Batch-resolve & prefetch upcoming local Markdown images.
            if !batch.localImages.isEmpty {
                let images = Array(batch.localImages.prefix(12))
                let mdTask = Task { [weak self, weak model] in
                    guard let model else { return }
                    await model.prepareMarkdownImages(images, session: session)
                    for ref in images {
                        guard let self, !Task.isCancelled, self.activeSession == session,
                              model.sessionId == session, model.hasContentWindow, lease.valid else { return }
                        if model.cachedPicture(file: ref, session: session) == nil {
                            _ = await model.picture(file: ref, session: session, priority: .prefetch)
                        }
                    }
                }
                self.track(mdTask)
            }

            // 3. Batch-resolve inline code-file candidates across all lookahead turns in a single POST (up to 64 paths).
            if let fileScope, fileScope.session == session, let workspace, let access, !batch.fileCandidates.isEmpty {
                let cacheScope = ReplyFileCache.scopeKey(session: session, window: fileScope.context.window, dataScope: fileScope.dataScope)
                let split = ReplyFileCache.split(candidates: batch.fileCandidates, scope: cacheScope)
                if !split.missing.isEmpty {
                    let missing = Array(split.missing.prefix(64))
                    let fileTask = Task { [weak self, weak model] in
                        await BackgroundStreamGate.shared.acquire()
                        defer { Task { await BackgroundStreamGate.shared.release() } }
                        guard let self, let model, !Task.isCancelled, self.activeSession == session,
                              model.sessionId == session, model.currentFileAccess?.lease.sameWindow(as: access.lease) == true,
                              access.lease.valid else { return }
                        if let confirmed = try? await workspace.knownFileReferences(sessionId: session, references: missing, access: access) {
                            guard !Task.isCancelled, self.activeSession == session,
                                  model.currentFileAccess?.lease.sameWindow(as: access.lease) == true, access.lease.valid else { return }
                            ReplyFileCache.record(batch: missing, confirmed: Set(confirmed.map { Data($0.utf8) }), scope: cacheScope)
                        }
                    }
                    self.track(fileTask)
                }
            }

            // 4. Pre-render up to 4 upcoming Mermaid diagrams off MainActor into window-bound cache.
            for source in batch.mermaids.prefix(4) {
                guard !Task.isCancelled, self.activeSession == session, lease.valid else { return }
                let key = "\(dark ? "d" : "l"):\(source.hashValue):\(source.utf8.count)"
                guard model.cachedMermaid(source: source, dark: dark) == nil, self.mermaidInFlight.insert(key).inserted else { continue }
                let mermaidTask = Task { [weak self, weak model] in
                    defer { self?.mermaidInFlight.remove(key) }
                    guard let next = try? await NativeMermaidRenderer.render(source, dark: dark) else { return }
                    guard let self, let model, !Task.isCancelled, self.activeSession == session,
                          model.hasContentWindow, model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
                    model.storeMermaid(next, source: source, dark: dark)
                }
                self.track(mermaidTask)
            }
        }
        track(task)
    }

    private func track(_ task: Task<Void, Never>) {
        activeTasks.removeAll { $0.isCancelled }
        if activeTasks.count > 48 {
            activeTasks.removeFirst(activeTasks.count - 48)
        }
        activeTasks.append(task)
    }

    private nonisolated static func isLocalImagePath(_ source: String) -> Bool {
        guard !source.isEmpty else { return false }
        let lower = source.lowercased()
        return !lower.hasPrefix("http://") && !lower.hasPrefix("https://")
            && !lower.hasPrefix("data:") && !lower.hasPrefix("mailto:")
    }

    private nonisolated static func collectNetworkTargets(turns: [PhoneTurn]) -> NetworkBatch {
        var attachments: [(String, String?)] = []
        var seenAtt = Set<String>()
        var localImages: [String] = []
        var seenImages = Set<String>()
        var fileCandidates: [String] = []
        var seenFiles = Set<Data>()
        var mermaids: [String] = []
        var seenMermaids = Set<String>()

        for turn in turns {
            if Task.isCancelled { break }
            if let user = turn.user {
                for chip in PhoneAttachments.chips(user) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
            }
            for reply in turn.replies {
                for chip in PhoneAttachments.chips(reply) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
                guard reply["role"].string == "assistant",
                      reply["state"].string != "streaming",
                      let text = reply["text"].string, !text.isEmpty,
                      text.utf8.count <= PhoneRichText.limit else { continue }
                let entry = PhoneMarkdownCache.cached(text) ?? PhoneMarkdownCache.parseSync(text, storeResult: true)
                guard let blocks = entry.blocks else { continue }
                for block in blocks {
                    switch block {
                    case let .image(source, _, _, _):
                        if isLocalImagePath(source), seenImages.insert(source).inserted {
                            localImages.append(source)
                        }
                    case let .code(language, code, open, _, _):
                        if language?.lowercased() == "mermaid", !open, !code.isEmpty, seenMermaids.insert(code).inserted {
                            mermaids.append(code)
                        }
                    default: break
                    }
                }
                if !entry.fileCandidates.isEmpty {
                    for candidate in entry.fileCandidates where fileCandidates.count < 128 {
                        if seenFiles.insert(Data(candidate.utf8)).inserted {
                            fileCandidates.append(candidate)
                        }
                    }
                }
            }
        }
        return NetworkBatch(attachments: attachments, localImages: localImages,
                            fileCandidates: fileCandidates, mermaids: mermaids)
    }

    private nonisolated static func firstLines(_ text: String, limit: Int) -> String {
        let utf8 = text.utf8
        var seen = 0
        var idx = utf8.startIndex
        while idx < utf8.endIndex {
            if utf8[idx] == 0x0A {
                seen += 1
                if seen == limit { return String(text[..<idx]) }
            }
            idx = utf8.index(after: idx)
        }
        return text
    }

    /** Fast scan for Markdown `![...](path)` image references across turns, prioritizing turns near `anchor`. */
    private nonisolated static func collectLocalMarkdownImages(in turns: [PhoneTurn], around anchor: Int, limit: Int) -> [String] {
        var ordered: [Int] = []
        ordered.reserveCapacity(turns.count)
        for offset in 0..<turns.count {
            let up = anchor - offset
            if turns.indices.contains(up) { ordered.append(up) }
            if offset > 0 {
                let down = anchor + offset
                if turns.indices.contains(down) { ordered.append(down) }
            }
        }
        var refs: [String] = []
        var seen = Set<String>()
        for idx in ordered {
            if refs.count >= limit || Task.isCancelled { break }
            for reply in turns[idx].replies where reply["role"].string == "assistant" {
                guard let text = reply["text"].string, text.contains("!["), text.utf8.count <= PhoneRichText.limit else { continue }
                let entry = PhoneMarkdownCache.cached(text) ?? PhoneMarkdownCache.parseSync(text, storeResult: true)
                guard let blocks = entry.blocks else { continue }
                for block in blocks {
                    if case let .image(source, _, _, _) = block, isLocalImagePath(source), seen.insert(source).inserted {
                        refs.append(source)
                        if refs.count >= limit { return refs }
                    }
                }
            }
        }
        return refs
    }
}
