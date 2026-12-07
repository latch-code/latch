import LatchNativeCore
import SwiftUI

/**
 * Visible, settled replies can turn an inline code path into a file the current Host recognizes. The window comes from
 * `replyFileScope`, not from observing the model: a reply redraws when its window changes, not on every streamed word.
 */
struct ReplyMarkdown: View {
    @Environment(\.replyFileScope) private var scope
    @Environment(\.phoneModel) private var phone
    let session: String
    let text: String
    let streaming: Bool
    let open: (String, String?) -> Void
    @State private var resolved: (lookup: Lookup, names: Set<Data>)?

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

    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note(streaming ? "reply.live" : "reply.settled")
        #endif
        let key = Self.lookup(scope, session: session, text: text, streaming: streaming)
        MarkdownView(text: text, streaming: streaming, open: open, knownFiles: resolved?.lookup == key ? resolved?.names ?? [] : [], paced: true)
            .task(id: key) {
                #if LATCH_SCREENS
                WindowProbe.reply(looking: key != nil)
                #endif
                guard let key, let model = phone.model, let workspace = model.workspace, let access = model.currentFileAccess else { resolved = nil; return }
                let parse: MarkdownCache.Parse
                if let cached = MarkdownCache.lookup(text) { parse = cached } else { parse = await MarkdownCache.parse(text) }
                guard !Task.isCancelled, let blocks = parse.blocks else { return }
                let candidates = Self.candidates(in: blocks)
                var names = Set<Data>()
                do {
                    for start in stride(from: 0, to: candidates.count, by: 64) {
                        try Task.checkCancellation()
                        let batch = Array(candidates[start..<min(start + 64, candidates.count)])
                        await BackgroundStreamGate.shared.acquire()
                        let confirmed: [String]
                        do {
                            confirmed = try await workspace.knownFileReferences(sessionId: session, references: batch, access: access)
                            await BackgroundStreamGate.shared.release()
                        } catch {
                            await BackgroundStreamGate.shared.release()
                            throw error
                        }
                        names.formUnion(confirmed.map { Data($0.utf8) })
                    }
                    try Task.checkCancellation()
                    // The window as it is now, read from the model: this view may not have redrawn since.
                    guard Self.lookup(ReplyFileScope.current(model), session: session, text: text, streaming: streaming) == key,
                          model.currentFileAccess?.lease.sameWindow(as: access.lease) == true else { return }
                    resolved = (key, names)
                } catch {
                    if !Task.isCancelled, Self.lookup(ReplyFileScope.current(model), session: session, text: text, streaming: streaming) == key { resolved = nil }
                }
            }
    }

    private static func candidates(in blocks: [PhoneRichBlock]) -> [String] {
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
