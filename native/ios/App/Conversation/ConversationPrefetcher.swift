import LatchNativeCore
import UIKit

/**
 * Directional scroll lookahead and session warm-up coordinator.
 *
 * Pre-parses upcoming replies' Markdown (eliminating the >12 KB plain-text flash), pre-warms LCS diffs off MainActor,
 * batch-resolves local Markdown images and inline code-path links, prefetches attachment & project thumbnails at low
 * priority (always yielding to visible tiles), and pre-renders nearby Mermaid diagrams.
 *
 * Never opens a content window, never triggers Face ID, and cancels immediately on session switch, lock, or window close.
 */
@MainActor final class ConversationPrefetcher {
    private var activeSession: String?
    private var lastVisibleIndex: Int?
    /** -1 while scrolling up toward older turns (default on open); +1 while scrolling down. */
    private var direction = -1
    private var warmedTurnIds: Set<String> = []
    private var preparedImageSessions: Set<String> = []
    private var scrollDebounce: Task<Void, Never>?
    private var activeTasks: [Task<Void, Never>] = []
    private var mermaidInFlight: Set<String> = []

    func cancelAll() {
        scrollDebounce?.cancel()
        scrollDebounce = nil
        for task in activeTasks { task.cancel() }
        activeTasks.removeAll()
        activeSession = nil
        lastVisibleIndex = nil
        direction = -1
        warmedTurnIds.removeAll()
        preparedImageSessions.removeAll()
        mermaidInFlight.removeAll()
    }

    /** Called when a session opens, updates, or prepends earlier turns. */
    func warmSession(session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, let lease = model.bodyLease, lease.valid, model.sessionId == session else { return }
        if activeSession != session {
            cancelAll()
            activeSession = session
            direction = -1
        }
        guard !turns.isEmpty else { return }
        let anchor = min(max(0, lastVisibleIndex ?? (turns.count - 1)), turns.count - 1)
        scheduleWindowWarm(around: anchor, session: session, turns: turns, model: model, dark: dark)

        // Once per session per window: hydrate encrypted session image index and batch-resolve local Markdown images.
        if !preparedImageSessions.contains(session) {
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

    /** Lightweight visibility hook from TurnView.onAppear (zero @Published mutations). */
    func noteVisible(index: Int, session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
        guard model.hasContentWindow, model.sessionId == session else { return }
        if activeSession != session {
            cancelAll()
            activeSession = session
            direction = -1
        }
        if let previous = lastVisibleIndex, previous != index {
            direction = index < previous ? -1 : 1
        }
        lastVisibleIndex = index
        scrollDebounce?.cancel()
        scrollDebounce = Task { [weak self, weak model] in
            do { try await Task.sleep(for: .milliseconds(45)) } catch { return }
            guard let self, let model, !Task.isCancelled, self.activeSession == session,
                  model.sessionId == session, model.hasContentWindow else { return }
            let currentTurns = model.transcriptTurns.turns
            guard !currentTurns.isEmpty else { return }
            let clamped = min(max(0, index), currentTurns.count - 1)
            self.scheduleWindowWarm(around: clamped, session: session, turns: currentTurns, model: model, dark: dark)
        }
    }

    /**
     * Local-only warm-up for prefetched Inbox sessions or staged earlier pages:
     * pre-parses Markdown, pre-warms diffs, and decodes vault-cached attachment thumbnails with zero network calls.
     */
    func warmMessagesLocalOnly(_ messages: [NativeJSON], session: String, tailLimit: Int?, model: PhoneModel) {
        guard model.hasContentWindow, let lease = model.bodyLease, lease.valid, let workspace = model.workspace else { return }
        let task = Task { [weak model] in
            let prepared = await Task.detached(priority: .utility) { () -> (parses: [(String, [PhoneRichBlock]?)], attachments: [(String, String?)]) in
                let allTurns = PhoneConversation.turns(messages)
                let slice: ArraySlice<PhoneTurn> = tailLimit.map { allTurns.suffix($0) } ?? allTurns[...]
                var parses: [(String, [PhoneRichBlock]?)] = []
                var attachments: [(String, String?)] = []
                var seenAtt = Set<String>()
                for turn in slice {
                    if Task.isCancelled { return ([], []) }
                    PhoneConversation.warmDiffs(for: turn)
                    if let user = turn.user {
                        for chip in PhoneAttachments.chips(user) where chip.drawn && seenAtt.insert(chip.id).inserted {
                            attachments.append((chip.id, chip.sha256))
                        }
                    }
                    for reply in turn.replies {
                        for chip in PhoneAttachments.chips(reply) where chip.drawn && seenAtt.insert(chip.id).inserted {
                            attachments.append((chip.id, chip.sha256))
                        }
                        if reply["role"].string == "assistant", let text = reply["text"].string, !text.isEmpty, text.utf8.count <= PhoneRichText.limit {
                            parses.append((text, PhoneRichText.blocks(text)))
                        }
                    }
                }
                return (parses, attachments)
            }.value
            guard let model, !Task.isCancelled, model.hasContentWindow,
                  model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
            for (text, blocks) in prepared.parses where MarkdownCache.cached(text) == nil {
                MarkdownCache.store(MarkdownCache.Parse(text: text, blocks: blocks))
            }
            for (id, sha256) in prepared.attachments.prefix(8) {
                guard !Task.isCancelled, model.hasContentWindow, lease.valid else { return }
                await PhonePictures.warmAttachmentFromVault(id, sha256: sha256, lease: lease, workspace: workspace)
            }
        }
        track(task)
    }

    // MARK: - Window Lookahead Implementation

    private struct PreparedTurnBatch: Sendable {
        let parses: [(String, [PhoneRichBlock]?)]
        let attachments: [(String, String?)]
        let localImages: [String]
        let fileCandidates: [String]
        let mermaids: [String]
    }

    private func scheduleWindowWarm(around anchor: Int, session: String, turns: [PhoneTurn], model: PhoneModel, dark: Bool) {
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
            if warmedTurnIds.insert(turn.id).inserted {
                targetTurns.append(turn)
            }
        }
        if warmedTurnIds.count > 512 { warmedTurnIds.removeAll() }
        guard !targetTurns.isEmpty else { return }

        let fileScope = ReplyFileScope.current(model)
        let workspace = model.workspace
        let access = model.currentFileAccess

        let turnsToWarm = targetTurns
        let codeFontSize = UIFontMetrics(forTextStyle: .body).scaledValue(for: 13)
        let task = Task { [weak self, weak model, turnsToWarm] in
            let batch = await Task.detached(priority: .utility) {
                Self.prepare(turns: turnsToWarm, codeFontSize: codeFontSize)
            }.value
            guard let self, let model, !Task.isCancelled, self.activeSession == session,
                  model.sessionId == session, model.hasContentWindow,
                  model.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }

            // 1. Install parsed Markdown blocks into MarkdownCache so Frame 0 never falls back to plain text.
            for (text, blocks) in batch.parses where MarkdownCache.cached(text) == nil {
                MarkdownCache.store(MarkdownCache.Parse(text: text, blocks: blocks))
            }

            // 2. Prefetch drawn attachment thumbnails at low priority (yields to visible loads).
            for (attId, sha256) in batch.attachments.prefix(12) {
                guard !Task.isCancelled, self.activeSession == session, lease.valid else { return }
                if model.cachedPicture(attachment: attId) == nil {
                    let imgTask = Task { [weak model] in
                        _ = await model?.picture(attachment: attId, sha256: sha256, priority: .prefetch)
                    }
                    self.track(imgTask)
                }
            }

            // 3. Batch-resolve & prefetch upcoming local Markdown images.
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

            // 4. Batch-resolve inline code-file candidates across all lookahead turns in a single POST (up to 64 paths).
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

            // 5. Pre-render up to 4 upcoming Mermaid diagrams off MainActor into window-bound cache.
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

    private nonisolated static func prepare(turns: [PhoneTurn], codeFontSize: CGFloat) -> PreparedTurnBatch {
        var parses: [(String, [PhoneRichBlock]?)] = []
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
            PhoneConversation.warmDiffs(for: turn)
            if let user = turn.user {
                for chip in PhoneAttachments.chips(user) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
            }
            for reply in turn.replies {
                for chip in PhoneAttachments.chips(reply) where chip.drawn && seenAtt.insert(chip.id).inserted {
                    attachments.append((chip.id, chip.sha256))
                }
                if reply["role"].string == "tool", PhoneConversation.toolKind(reply) == "execute",
                   let cmd = PhoneConversation.commandInfo(reply)?.command, cmd.utf16.count <= 8_192 {
                    _ = CodeHighlight.shellLine(PhoneConversation.visible(cmd), size: 13)
                }
                guard reply["role"].string == "assistant", let text = reply["text"].string, !text.isEmpty,
                      text.utf8.count <= PhoneRichText.limit else { continue }
                let blocks = PhoneRichText.blocks(text)
                parses.append((text, blocks))
                guard let blocks else { continue }
                for block in blocks {
                    switch block {
                    case let .image(source, _, _, _):
                        if isLocalImagePath(source), seenImages.insert(source).inserted {
                            localImages.append(source)
                        }
                    case let .code(language, code, open, _, _):
                        if language?.lowercased() == "mermaid", !open, !code.isEmpty, seenMermaids.insert(code).inserted {
                            mermaids.append(code)
                        } else if !open, !code.isEmpty, code.utf8.count <= 65_536 {
                            let preview = firstLines(code, limit: 18)
                            _ = CodeHighlight.attributed(PhoneConversation.visible(preview), language: language, size: codeFontSize)
                        }
                    default: break
                    }
                }
                if text.utf8.contains(0x60) {
                    for candidate in ReplyMarkdown.candidates(in: blocks) where fileCandidates.count < 128 {
                        if seenFiles.insert(Data(candidate.utf8)).inserted {
                            fileCandidates.append(candidate)
                        }
                    }
                }
            }
        }
        return PreparedTurnBatch(parses: parses, attachments: attachments, localImages: localImages,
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
                guard let text = reply["text"].string, text.contains("!["), text.utf8.count <= PhoneRichText.limit,
                      let blocks = PhoneRichText.blocks(text) else { continue }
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
