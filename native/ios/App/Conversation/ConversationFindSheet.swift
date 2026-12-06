import LatchNativeCore
import SwiftUI

struct ConversationFindSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var focused: Bool
    @State private var query = ""
    @State private var worker = Worker()
    @State private var changes: AsyncStream<Void>.Continuation?
    @State private var result: (query: String, hits: [PhoneConversationMatch])?
    let session: String
    let contentEpoch: UUID
    let mode: ConversationFindMode
    let select: (String) -> Void

    private var available: Bool {
        phase != .background && model.hasContentWindow && model.privateSnapshot.accepts(contentEpoch)
            && model.sessionId == session && model.detail["summary"]["id"].string == session
    }
    private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    /** A long session read on its newest messages has no count of the turns before them, so its rows go unnumbered. */
    private var numbered: Bool { PhoneConversation.messageWindow(model.detail) == nil }
    private var transcriptVersion: TranscriptVersion {
        guard available, !term.isEmpty else { return .closed }
        let detail = model.detail
        if let revision = detail["sync"]["revision"].integer { return .revision(revision) }
        return .snapshot(messages: detail["messages"], live: detail["liveText"], id: detail["liveMessageId"])
    }

    var body: some View {
        NavigationStack {
            Group {
                if available {
                    VStack(spacing: 0) {
                        searchField
                        if term.isEmpty { questions(model.transcriptTurns.turns) }
                        else {
                            let term = self.term
                            matches(term).task(id: term) { await search(term) }
                        }
                    }
                } else { Color.clear }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle(mode == .search ? "在会话中查找" : "定位提问").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        }
        .onAppear {
            #if LATCH_SCREENS
            if model.staged, let staged = ScreensStage.conversationFindQuery { query = staged; return }
            #endif
            focused = mode == .search
        }
        .onChange(of: transcriptVersion) { _, _ in changes?.yield(()) }
        .onChange(of: available, initial: true) { _, current in
            if !current {
                changes?.finish(); changes = nil
                query = ""; result = nil; worker = Worker(); focused = false; dismiss()
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
            TextField("查找提问或回复", text: $query).font(.body)
                .focused($focused).autocorrectionDisabled().textInputAutocapitalization(.never)
                .submitLabel(.search).onSubmit { focused = false }
            if !query.isEmpty {
                Button { query = "" } label: {
                    PhoneActionLabel("清除查找词", systemImage: "xmark.circle.fill", iconOnly: true)
                        .foregroundStyle(PhoneTheme.muted)
                }.buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12).frame(minHeight: 44)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 16).padding(.top, 8)
        .onChange(of: term) { _, _ in result = nil }
    }

    private func questions(_ turns: [PhoneTurn]) -> some View {
        List {
            if !turns.contains(where: { $0.user != nil }) { Text("还没有提问").foregroundStyle(PhoneTheme.muted) }
            ForEach(Array(turns.enumerated()), id: \.element.id) { index, turn in
                if let user = turn.user {
                    let prompt = PhoneHistory.fold(user)?.rest ?? user["text"].string ?? ""
                    row(numbered ? "第 \(index + 1) 轮" : "提问", Text(prompt.isEmpty ? "查看这一轮" : PhoneConversation.visible(String(prompt.prefix(120)))),
                        turn: turn.id, lines: 2)
                }
            }
        }.scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private func matches(_ term: String) -> some View {
        if let result, result.query == term {
            List {
                if result.hits.isEmpty { Text("没有匹配的提问或回复").foregroundStyle(PhoneTheme.muted) }
                ForEach(result.hits) { hit in
                    let passage = Text("\(Text(verbatim: hit.before))\(Text(verbatim: hit.match).bold())\(Text(verbatim: hit.after))")
                    row((hit.prompt ? "提问" : "回复") + (numbered ? " · 第 \(hit.turnNumber) 轮" : ""), passage, turn: hit.turnId, lines: 4)
                }
            }.scrollDismissesKeyboard(.interactively)
        } else {
            ProgressView("正在查找…").font(.subheadline).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func row(_ label: String, _ passage: Text, turn: String, lines: Int) -> some View {
        Button {
            guard available else { return }
            select(turn)
        } label: {
            PhoneNavigationLabel {
                VStack(alignment: .leading, spacing: 4) {
                    Text(label).font(.caption).foregroundStyle(PhoneTheme.muted)
                    passage.foregroundStyle(PhoneTheme.ink).lineLimit(typeSize.isAccessibilitySize ? nil : lines)
                }
            }
        }.buttonStyle(.plain).accessibilityHint("跳到这一轮")
    }

    private enum TranscriptVersion: Equatable {
        case closed, revision(UInt64), snapshot(messages: NativeJSON, live: NativeJSON, id: NativeJSON)
    }

    private actor Worker {
        private var finder = PhoneConversationFinder()
        func search(_ term: String, turns: [PhoneTurn]) -> [PhoneConversationMatch] { finder.find(term, in: turns) }
    }

    private func search(_ term: String) async {
        // The latest published transcript can wait for one search. A busy stream cannot cancel every pass over the history.
        let (updates, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        changes = signal
        defer { signal.finish() }
        signal.yield(())
        for await _ in updates {
            guard !Task.isCancelled, available, term == self.term else { return }
            let turns = model.transcriptTurns.turns
            let hits = await worker.search(term, turns: turns)
            guard !Task.isCancelled, available, term == self.term else { return }
            result = (term, hits)
        }
    }
}
