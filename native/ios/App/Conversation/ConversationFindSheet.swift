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
        let _ = model.liveStream.revision
        let detail = model.freshestDetail
        if let revision = detail["sync"]["revision"].integer { return .revision(revision) }
        return .snapshot(messages: detail["messages"], live: detail["liveText"], id: detail["liveMessageId"])
    }

    var body: some View {
        NavigationStack {
            Group {
                if available {
                    // Field, results and keyboard are one surface: the field sits on the sheet's own ground, the list
                    // below it is plain, and the states take the space the list would.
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
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PhoneTheme.canvas)
            .toolbarBackground(PhoneTheme.canvas, for: .navigationBar)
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
        .padding(.leading, PhoneSpace.m).padding(.trailing, PhoneSpace.xs).frame(minHeight: 44)
        .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, PhoneSpace.page).padding(.top, PhoneSpace.xs).padding(.bottom, PhoneSpace.s)
        .onChange(of: term) { _, _ in result = nil }
    }

    @ViewBuilder private func questions(_ turns: [PhoneTurn]) -> some View {
        if !turns.contains(where: { $0.user != nil }) {
            PhoneStateView(title: "还没有提问", symbol: "text.bubble")
        } else {
            let userTurns = turns.enumerated().compactMap { index, turn in turn.user.map { (round: index + 1, turn: turn, user: $0) } }
            results {
                Section {
                    ForEach(Array(userTurns.enumerated()), id: \.element.turn.id) { pos, item in
                        let prompt = PhoneHistory.fold(item.user)?.rest ?? item.user["text"].string ?? ""
                        row(numbered ? "第 \(item.round) 轮" : "提问", Text(prompt.isEmpty ? "查看这一轮" : PhoneConversation.visible(String(prompt.prefix(120)))),
                            turn: item.turn.id, lines: 2, showSeparator: pos < userTurns.count - 1)
                    }
                } header: {
                    Text("提问").font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted).textCase(nil)
                }
            }
        }
    }

    /** The plain list every state of this sheet shares, on the sheet's ground. */
    private func results<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        List { content() }
            .listStyle(.plain).listSectionSeparator(.hidden).scrollContentBackground(.hidden).background(PhoneTheme.canvas)
            .environment(\.defaultMinListRowHeight, 44)
            .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder private func matches(_ term: String) -> some View {
        if let result, result.query == term {
            if result.hits.isEmpty {
                PhoneStateView(title: "没有匹配", detail: "「" + PhoneConversation.visible(String(term.prefix(40))) + "」", symbol: "magnifyingglass")
            } else {
                results {
                    ForEach(Array(result.hits.enumerated()), id: \.element.id) { index, hit in
                        let passage = Text("\(Text(verbatim: hit.before))\(Text(verbatim: hit.match).bold())\(Text(verbatim: hit.after))")
                        row((hit.prompt ? "提问" : "回复") + (numbered ? " · 第 \(hit.turnNumber) 轮" : ""), passage, turn: hit.turnId, lines: 4, showSeparator: index < result.hits.count - 1)
                    }
                }
            }
        } else {
            PhoneStateView.loading("正在查找")
        }
    }

    private func row(_ label: String, _ passage: Text, turn: String, lines: Int, showSeparator: Bool) -> some View {
        Button {
            guard available else { return }
            select(turn)
        } label: {
            PhoneNavigationLabel {
                VStack(alignment: .leading, spacing: PhoneSpace.xs) {
                    Text(label).font(.caption).foregroundStyle(PhoneTheme.muted)
                    passage.foregroundStyle(PhoneTheme.ink).lineLimit(typeSize.isAccessibilitySize ? nil : lines)
                }.padding(.vertical, PhoneSpace.s)
            }
        }.buttonStyle(.plain).accessibilityHint("跳到这一轮")
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden, edges: .top)
            .listRowSeparator(showSeparator ? .visible : .hidden, edges: .bottom)
            .listRowSeparatorTint(PhoneTheme.line)
            .listRowInsets(EdgeInsets(top: 0, leading: PhoneSpace.page, bottom: 0, trailing: PhoneSpace.page))
    }

    private enum TranscriptVersion: Equatable {
        case closed, revision(UInt64), snapshot(messages: NativeJSON, live: NativeJSON, id: NativeJSON)
    }

    private actor Worker {
        private var finder = PhoneConversationFinder()
        func search(_ term: String, turns: [PhoneTurn]) -> [PhoneConversationMatch] { finder.find(term, in: turns, includeWork: true) }
    }

    private func search(_ term: String) async {
        // The latest published transcript can wait for one search. A busy stream cannot cancel every pass over the history.
        let (updates, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        changes = signal
        defer { signal.finish() }
        signal.yield(())
        for await _ in updates {
            guard !Task.isCancelled, available, term == self.term else { return }
            let turns = model.freshestTurns
            let hits = await worker.search(term, turns: turns)
            guard !Task.isCancelled, available, term == self.term else { return }
            result = (term, hits)
        }
    }
}
