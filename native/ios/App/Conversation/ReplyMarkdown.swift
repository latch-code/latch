import LatchNativeCore
import SwiftUI

/** Session/window-scoped memo of resolved code-path links so repeated replies never re-POST identical paths. */
@MainActor enum ReplyFileCache {
    private static let maxScopes = 8
    private static var entries: [String: [Data: Bool]] = [:]
    private static var order: [String] = []

    static func clear() {
        entries.removeAll()
        order.removeAll()
    }

    private static func touch(_ key: String) {
        if let idx = order.firstIndex(of: key) {
            if idx != order.count - 1 {
                order.remove(at: idx)
                order.append(key)
            }
        } else {
            order.append(key)
            while order.count > maxScopes {
                let evicted = order.removeFirst()
                entries.removeValue(forKey: evicted)
            }
        }
    }

    static func scopeKey(session: String, window: UUID, dataScope: String?) -> String {
        "\(session)|\(window.uuidString)|\(dataScope ?? "")"
    }

    /** Returns resolved known files synchronously when every candidate is already memoized for this scope. */
    static func knownIfComplete(candidates: [String], scope: String) -> Set<Data>? {
        guard let results = entries[scope] else { return nil }
        var known = Set<Data>()
        for path in candidates {
            let bytes = Data(path.utf8)
            guard let hit = results[bytes] else { return nil }
            if hit { known.insert(bytes) }
        }
        return known
    }

    static func split(candidates: [String], scope: String) -> (known: Set<Data>, missing: [String]) {
        touch(scope)
        let results = entries[scope] ?? [:]
        var known = Set<Data>()
        var missing: [String] = []
        for path in candidates {
            let bytes = Data(path.utf8)
            if let hit = results[bytes] {
                if hit { known.insert(bytes) }
            } else {
                missing.append(path)
            }
        }
        return (known, missing)
    }

    static func record(batch: [String], confirmed: Set<Data>, scope: String) {
        touch(scope)
        var results = entries[scope] ?? [:]
        if results.count > 2048 { results.removeAll() }
        for path in batch {
            let bytes = Data(path.utf8)
            results[bytes] = confirmed.contains(bytes)
        }
        entries[scope] = results
    }
}

/**
 * Visible, settled replies can turn an inline code path into a file the current Host recognizes. The window comes from
 * `replyFileScope`, not from observing the model: a reply redraws when its window changes, not on every streamed word.
 */
struct ReplyMarkdown: View {
    @Environment(\.replyFileScope) private var scope
    @Environment(\.phoneModel) private var phone
    let session: String
    let initialText: String
    let streaming: Bool
    let liveMessageId: String?
    let open: (String, String?) -> Void
    @State private var resolved: (lookup: Lookup, names: Set<Data>)?

    /** Only the active reply observes body-only deltas. Historical rows read their own committed text. */
    private var displayedText: String {
        guard let liveMessageId, let stream = phone.model?.liveStream,
              stream.sessionId == session, stream.messageId == liveMessageId, !stream.text.isEmpty else { return initialText }
        return stream.text
    }

    private struct Lookup: Equatable {
        let context: SessionFilesContext
        let dataScope: String?
        let text: String
        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.context == rhs.context && lhs.dataScope == rhs.dataScope && lhs.text.utf8.elementsEqual(rhs.text.utf8)
        }
    }

    private static func lookup(_ scope: ReplyFileScope?, session: String, text: String, streaming: Bool) -> Lookup? {
        guard !streaming, let scope, scope.session == session, text.utf8.contains(0x60) else { return nil }
        return Lookup(context: scope.context, dataScope: scope.dataScope, text: text)
    }

    private static func syncKnown(for key: Lookup?, session: String) -> Set<Data>? {
        guard let key else { return nil }
        guard let parse = MarkdownCache.lookup(key.text), let blocks = parse.blocks else { return nil }
        let candidates = Self.candidates(in: blocks)
        if candidates.isEmpty { return [] }
        let cacheScope = ReplyFileCache.scopeKey(session: session, window: key.context.window, dataScope: key.dataScope)
        return ReplyFileCache.knownIfComplete(candidates: candidates, scope: cacheScope)
    }

    var body: some View {
        let text = displayedText
        #if LATCH_SCREENS
        let _ = RenderProbe.note(streaming ? "reply.live" : "reply.settled")
        let _ = StreamBench.observeReply(session: session, message: liveMessageId, bytes: text.utf8.count)
        #endif
        let key = Self.lookup(scope, session: session, text: text, streaming: streaming)
        let known = resolved?.lookup == key ? resolved?.names ?? [] : (Self.syncKnown(for: key, session: session) ?? [])
        MarkdownView(text: text, streaming: streaming, open: open, knownFiles: known, paced: true, equatableScope: session)
            .task(id: key) {
                #if LATCH_SCREENS
                WindowProbe.reply(looking: key != nil)
                #endif
                guard let key, let model = phone.model, let workspace = model.workspace, let access = model.currentFileAccess else { resolved = nil; return }
                let parse: MarkdownCache.Parse
                if let cached = MarkdownCache.lookup(text) { parse = cached } else { parse = await MarkdownCache.parse(text) }
                guard !Task.isCancelled, let blocks = parse.blocks else { return }
                let candidates = Self.candidates(in: blocks)
                let cacheScope = ReplyFileCache.scopeKey(session: session, window: key.context.window, dataScope: key.dataScope)
                let split = ReplyFileCache.split(candidates: candidates, scope: cacheScope)
                var names = split.known
                if split.missing.isEmpty {
                    if resolved?.lookup != key || resolved?.names != names { resolved = (key, names) }
                    return
                }
                do {
                    for start in stride(from: 0, to: split.missing.count, by: 64) {
                        try Task.checkCancellation()
                        let batch = Array(split.missing[start..<min(start + 64, split.missing.count)])
                        await BackgroundStreamGate.shared.acquire()
                        let confirmed: [String]
                        do {
                            confirmed = try await workspace.knownFileReferences(sessionId: session, references: batch, access: access)
                            await BackgroundStreamGate.shared.release()
                        } catch {
                            await BackgroundStreamGate.shared.release()
                            throw error
                        }
                        let confirmedBytes = Set(confirmed.map { Data($0.utf8) })
                        ReplyFileCache.record(batch: batch, confirmed: confirmedBytes, scope: cacheScope)
                        names.formUnion(confirmedBytes)
                    }
                    try Task.checkCancellation()
                    // The window as it is now, read from the model: this view may not have redrawn since.
                    let activeScope = model.sessionId == session ? ReplyFileScope.current(model) : ReplyFileScope.forSession(model, session: session)
                    guard Self.lookup(activeScope, session: session, text: text, streaming: streaming) == key,
                          model.currentFileAccess?.lease.sameWindow(as: access.lease) == true else { return }
                    resolved = (key, names)
                } catch {
                    let activeScope = model.sessionId == session ? ReplyFileScope.current(model) : ReplyFileScope.forSession(model, session: session)
                    if !Task.isCancelled, Self.lookup(activeScope, session: session, text: text, streaming: streaming) == key { resolved = nil }
                }
            }
    }

    nonisolated static func candidates(in blocks: [PhoneRichBlock]) -> [String] {
        var paths: [String] = [], seen = Set<Data>()
        func collect(_ value: AttributedString) {
            for run in value.runs {
                guard paths.count < 512 else { return }
                guard run.link == nil, run.imageURL == nil, run.inlinePresentationIntent?.contains(.code) == true,
                      let path = PhoneRichText.codeFileCandidate(String(value[run.range].characters)),
                      seen.insert(Data(path.utf8)).inserted else { continue }
                paths.append(path)
            }
        }
        for block in blocks {
            if paths.count == 512 { break }
            switch block {
            case let .text(line): collect(line.content)
            case let .table(table):
                for cell in table.header { collect(cell) }
                for row in table.rows { for cell in row { collect(cell) } }
            default: break
            }
        }
        return paths
    }
}

/** Bounds low-priority background reads (turn counts, inline file-ref checks) so Host's 8 HTTP/2 streams stay open for user taps. */
actor BackgroundStreamGate {
    static let shared = BackgroundStreamGate(limit: 2)
    private let limit: Int
    private var active = 0
    private var waiters: [CheckedContinuation<Void, Never>] = []
    init(limit: Int) { self.limit = limit }
    func acquire() async {
        if active < limit { active += 1; return }
        await withCheckedContinuation { waiters.append($0) }
    }
    func release() {
        if !waiters.isEmpty { waiters.removeFirst().resume() }
        else { active = max(0, active - 1) }
    }
}
