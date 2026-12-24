import LatchNativeCore
import SwiftUI

struct ReviewFileKey: Hashable, Sendable {
    let root: String
    let path: String
}

/** Sort once per Host response. A row, line or note lookup must never sort the whole session again. */
private struct ReviewListing: Sendable {
    let value: NativeJSON
    let files: [NativeJSON]
    let keys: [ReviewFileKey]
    let positions: [ReviewFileKey: Int]

    init(_ value: NativeJSON) {
        self.value = value
        files = PhoneReview.files(value)
        keys = files.map { ReviewFileKey(root: $0["root"].string ?? "", path: $0["path"].string ?? "") }
        positions = Dictionary(keys.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    }
}

private struct ReviewDiff: Sendable {
    let detail: NativeJSON
    let lines: [PhoneReviewLine]
    init(_ detail: NativeJSON) {
        self.detail = detail
        lines = PhoneReview.lines(detail)
    }
}

/** The review page's reads: the scope's list, the file shown, and the session's notes. Content: it lives with the window. */
@MainActor final class ReviewStore: ObservableObject {
    @Published private var listing: ReviewListing?
    @Published var listFailure: String?
    @Published var denied = false
    @Published private(set) var current: ReviewFileKey?
    @Published private var displayed: ReviewDiff? { didSet { placeNotes() } }
    private(set) var placed = PhoneReview.place([], old: [], new: [])
    private var sectioned: (selection: PhoneLineSelection?, sections: [PhoneDiffSection])?
    @Published var fileFailure: String?
    @Published var notes: [PhoneReviewNote]?
    @Published var noteList = NativeJSON.null
    @Published var notesFailure: String?
    @Published var error: String?
    private var asked = 0, notesAsked = 0
    private var displayedScope: PhoneReviewScope?
    private var publishedWindow: UUID?
    private var fileCache: [ReviewFileKey: ReviewDiff] = [:]
    private var fileCacheOrder: [ReviewFileKey] = []
    private var fileTask: Task<Void, Never>?
    private var prefetchTask: Task<Void, Never>?
    private var notesByFile: [ReviewFileKey: [PhoneReviewNote]] = [:]

    var list: NativeJSON? { listing?.value }
    var files: [NativeJSON] { listing?.files ?? [] }
    var keys: [ReviewFileKey] { listing?.keys ?? [] }
    var index: Int? { current.flatMap { listing?.positions[$0] } }
    var file: NativeJSON? { index.map { files[$0] } }
    var lines: [PhoneReviewLine]? { displayed?.lines }
    var fileDetail: NativeJSON? { displayed?.detail }
    func notes(for key: ReviewFileKey) -> [PhoneReviewNote] { notesByFile[key] ?? [] }
    var fileNotes: [PhoneReviewNote] { current.map { notes(for: $0) } ?? [] }
    var outsideNotes: [PhoneReviewNote] {
        (notes ?? []).filter { listing?.positions[ReviewFileKey(root: $0.root, path: $0.path)] == nil }
    }

    /** The displayed diff's sections, cut again only when the diff, its notes or the picked lines change. */
    func sections(selection: PhoneLineSelection?) -> [PhoneDiffSection] {
        if let sectioned, sectioned.selection == selection { return sectioned.sections }
        guard let lines else { return [] }
        let placed = placed, notes = fileNotes
        let sections = PhoneReview.sections(lines) { line in placed.noted(line, notes: notes) || selection?.contains(line) == true }
        sectioned = (selection, sections)
        return sections
    }

    private func placeNotes() {
        // Dropped here, not on the next read: the sections hold the diff's lines and go with it.
        sectioned = nil
        let notes = fileNotes
        if !notes.isEmpty, let lines {
            placed = PhoneReview.place(notes, old: PhoneReview.textLines(lines, side: .old), new: PhoneReview.textLines(lines, side: .new))
        } else {
            placed = PhoneReview.place([], old: [], new: [])
        }
    }

    private func rememberFile(_ key: ReviewFileKey, _ diff: ReviewDiff) {
        fileCache[key] = diff
        fileCacheOrder.removeAll { $0 == key }
        fileCacheOrder.append(key)
        while fileCacheOrder.count > 24 || (fileCacheOrder.count > 1 && fileCache.values.reduce(0, { $0 + $1.lines.count }) > 24_000) {
            fileCache.removeValue(forKey: fileCacheOrder.removeFirst())
        }
    }

    private func cancelFiles() {
        fileTask?.cancel(); fileTask = nil
        prefetchTask?.cancel(); prefetchTask = nil
    }

    func cancelReads() {
        asked += 1; notesAsked += 1
        cancelFiles()
    }

    // The first GET may itself open the window. Keep that read alive. reviewRead rejects answers from the old window.
    func useWindow(_ epoch: UUID) {
        if let publishedWindow, publishedWindow != epoch { clearCache() }
        publishedWindow = epoch
    }

    private func clearCache() {
        cancelFiles()
        fileCache.removeAll(); fileCacheOrder.removeAll()
        listing = nil; displayed = nil; current = nil; displayedScope = nil
        listFailure = nil; fileFailure = nil; notesFailure = nil; error = nil
        notes = nil; noteList = .null; notesByFile.removeAll()
    }

    func load(_ model: PhoneModel, target: PhoneReviewTarget, force: Bool = false) async {
        guard !Task.isCancelled else { return }
        asked += 1; let mine = asked
        let scopeChanged = displayedScope != target.scope
        prefetchTask?.cancel()
        if scopeChanged {
            cancelFiles()
            listFailure = nil; listing = nil; displayed = nil
            fileCache.removeAll(); fileCacheOrder.removeAll()
            displayedScope = target.scope
        }
        do {
            let next = try await model.reviewRead(try PhoneReview.listPath(target.sessionId, scope: target.scope, turnId: target.turnId),
                work: target.work, prepare: ReviewListing.init)
            guard mine == asked, !Task.isCancelled else { return }
            if let turn = target.turnId, !turn.utf8.elementsEqual((next.value["turnId"].string ?? "").utf8) {
                throw PhoneWorkReadFailure.versionChanged
            }
            guard model.publishReview(target.work, {
                useWindow(model.privateSnapshot.epoch)
                displayedScope = target.scope
                let sameTurn = list?["turnId"].string == next.value["turnId"].string
                // Only the visible file survives a refresh, while its replacement is in flight.
                fileCache.removeAll(); fileCacheOrder.removeAll()
                listing = next; listFailure = nil; denied = false
                let wanted = force ? nil : target.file.flatMap { path in next.keys.first { $0.path == path } }
                let retained = current.flatMap { next.positions[$0] == nil ? nil : $0 }
                show(wanted ?? retained ?? next.keys.first, model: model, target: target, refreshing: sameTurn && !scopeChanged)
            }) else { return }
            await fileTask?.value
        } catch {
            guard mine == asked, !Task.isCancelled else { return }
            if (error as? PhoneWorkReadFailure) == .versionChanged {
                clearCache(); listFailure = "这轮没有可读取的改动记录"
                return
            }
            if (error as? NativeFailure) == .forbidden { clearCache(); denied = true }
            else if list == nil { listFailure = (error as? NativeFailure)?.errorDescription ?? "暂时无法完成，请稍后重试。" }
            else { listFailure = "没有刷新成功 · 这是上次的列表" }
        }
    }

    private func fetchDiff(_ model: PhoneModel, target: PhoneReviewTarget, turnId: String?, key: ReviewFileKey) async throws -> ReviewDiff {
        do {
            return try await model.reviewRead(
                try PhoneReview.filePath(target.sessionId, scope: target.scope, turnId: turnId, root: key.root, path: key.path),
                work: target.work, prepare: ReviewDiff.init)
        } catch NativeFailure.invalidRecord {
            try Task.checkCancellation()
            return try await model.reviewRead(
                try PhoneReview.filePath(target.sessionId, scope: target.scope, turnId: turnId, root: key.root, path: key.path, context: 8),
                work: target.work, prepare: ReviewDiff.init)
        }
    }

    func select(_ key: ReviewFileKey, model: PhoneModel, target: PhoneReviewTarget) {
        guard key != current, displayedScope == target.scope, listing?.positions[key] != nil else { return }
        show(key, model: model, target: target, refreshing: false)
    }

    func retryFile(_ model: PhoneModel, target: PhoneReviewTarget) {
        guard fileFailure != nil, displayedScope == target.scope else { return }
        show(current, model: model, target: target, refreshing: false)
    }

    /** One owner for both the initial read and pager navigation. Changing current never starts a second GET. */
    private func show(_ key: ReviewFileKey?, model: PhoneModel, target: PhoneReviewTarget, refreshing: Bool) {
        cancelFiles()
        if !refreshing || key != current { displayed = nil }
        current = key; fileFailure = nil
        guard let key, let file, !PhoneReview.contentHidden(file) else {
            displayed = nil
            return
        }
        let turnId = list?["turnId"].string
        if let cached = fileCache[key] {
            displayed = cached
            prefetch(model, target: target, turnId: turnId)
            return
        }
        fileTask = Task {
            guard !Task.isCancelled else { return }
            do {
                let diff = try await fetchDiff(model, target: target, turnId: turnId, key: key)
                guard !Task.isCancelled, current == key else { return }
                guard model.publishReview(target.work, {
                    rememberFile(key, diff)
                    displayed = diff
                }) else { return }
                prefetch(model, target: target, turnId: turnId)
            } catch {
                guard !Task.isCancelled, current == key else { return }
                if displayed == nil {
                    fileFailure = (error as? NativeFailure) == .invalidRecord ? "文件太大，到 Mac 上看" : "读不到这个文件"
                }
            }
        }
    }

    private func prefetch(_ model: PhoneModel, target: PhoneReviewTarget, turnId: String?) {
        // Session and working-tree reads walk the live directory. Reserve those reads for the selected file.
        guard target.scope == .turn, let index else { return }
        let candidates = [index + 1, index - 1].compactMap { i -> ReviewFileKey? in
            guard files.indices.contains(i), !PhoneReview.contentHidden(files[i]), fileCache[keys[i]] == nil else { return nil }
            return keys[i]
        }
        guard !candidates.isEmpty else { return }
        prefetchTask = Task(priority: .utility) { [weak self, weak model] in
            do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            for key in candidates {
                guard !Task.isCancelled, let self, let model, model.connected, model.hasContentWindow else { return }
                guard let diff = try? await self.fetchDiff(model, target: target, turnId: turnId, key: key), !Task.isCancelled else { continue }
                model.publishReview(target.work) { self.rememberFile(key, diff) }
            }
        }
    }

    func loadNotes(_ model: PhoneModel, sessionId: String, work: PhoneWorkReadStamp? = nil) async {
        guard model.snapshot["catalog"]["features"]["reviewNotes"].bool, model.snapshot["device"]["dataScope"].string == "all" else { return }
        notesAsked += 1; let mine = notesAsked
        do {
            let value = try await model.reviewRead(try PhoneReview.notesPath(sessionId), work: work)
            guard mine == notesAsked, !Task.isCancelled else { return }
            let next = PhoneReview.notes(value)
            guard model.publishReview(work, {
                useWindow(model.privateSnapshot.epoch)
                noteList = value; notes = next; notesFailure = nil
                notesByFile = Dictionary(grouping: next) { ReviewFileKey(root: $0.root, path: $0.path) }
                placeNotes()
            }) else { return }
            // A send this device has no answer for, now held open (or done) on the Host: the Host answers it from here on.
            for write in model.pending where PhoneReview.heldByHost(write, list: value, sessionId: sessionId) { await model.settle(write) }
        } catch { if mine == notesAsked && !Task.isCancelled && !(error is CancellationError) { notesFailure = (error as? NativeFailure)?.errorDescription ?? "读不到反馈" } }
    }
}

struct ReviewReturnButton: View {
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "chevron.backward")
                Text(label).lineLimit(1)
            }
        }.accessibilityLabel("返回" + label)
    }
}

/** The phone's review of a session, pushed from a row's 「复核 N 处改动」: one file at a time, line notes, and 提交 over it. */
struct ReviewView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.codeSideQuestions) private var side
    @StateObject private var store = ReviewStore()
    @State var target: PhoneReviewTarget
    var returnLabel: String?
    var leaveReview: (() -> Void)?
    /** A task review's reading as it is now. `target` holds the one last read on, and follows this one. */
    var liveWork: PhoneWorkReadStamp?
    @State private var selection: PhoneLineSelection?
    @State private var writing = false
    @State private var noteText = ""
    @State private var delivering = false
    @State private var expanded: Set<Range<Int>> = []
    @State private var askClear = false
    @State private var showFiles = false
    @State private var hideFiles = false
    @State private var wideToolbar = false
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var summary: NativeJSON { model.summary(of: target.sessionId) }
    private var filesPermitted: Bool { model.hasScope("view") && PhoneWorkItems.canReadFiles(model.snapshot) }
    private var canRead: Bool {
        guard filesPermitted else { return false }
        guard target.taskReview else { return true }
        guard let itemId = model.workItemId, let work = liveWork ?? target.work, model.workStamp(itemId) == work else { return false }
        return model.workDestinationAllowed(.review(session: target.sessionId, turn: target.turnId), itemId: itemId)
    }
    private var running: Bool { ["running", "waiting-approval"].contains(summary["status"].string ?? "") }
    private var canWrite: Bool { model.canRun && model.connected && summary["personal"] == .null && model.snapshot["catalog"]["features"]["reviewNotes"].bool && canRead && model.snapshot["device"]["dataScope"].string == "all" }
    private var file: NativeJSON? { store.file }
    private var index: Int { store.index ?? 0 }
    private var notes: [PhoneReviewNote] { store.notes ?? [] }
    private var fileNotes: [PhoneReviewNote] { store.fileNotes }
    private var revision: UInt64 { PhoneReview.counts(model.snapshot, target.sessionId)["revision"].integer ?? 0 }
    private var showsToolbarTotals: Bool { wideToolbar && !textSize.isAccessibilitySize }
    private var totals: NativeJSON? {
        guard canRead, let list = store.list, list["unavailable"] == .null, !store.files.isEmpty else { return nil }
        return list["totals"]
    }

    var body: some View {
        GeometryReader { area in
            let column = PhoneReview.fileColumnWidth(detail: Double(area.size.width), accessibility: textSize.isAccessibilitySize).map { CGFloat($0) }
            reviewLayout(fileColumn: column)
        }
        .onGeometryChange(for: Bool.self) { $0.size.width >= 480 } action: { wideToolbar = $0 }
        .background(PhoneTheme.canvas)
        .navigationTitle(target.turnId != nil ? "本轮改动" : "改动").navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(returnLabel != nil)
        .toolbar {
            if let returnLabel, let leaveReview {
                ToolbarItem(placement: .topBarLeading) {
                    ReviewReturnButton(label: returnLabel, action: leaveReview)
                }
            }
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(target.turnId != nil ? "本轮改动" : "改动").font(.headline)
                    Text(PhoneConversation.visible(summary["title"].string ?? "未命名会话"))
                        .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                }
            }
            if showsToolbarTotals, let totals {
                ToolbarItem(placement: .topBarTrailing) { reviewTotals(totals) }
            }
        }
        .syncTabBar(hidden: true)
        .safeAreaInset(edge: .bottom, spacing: 0) { if !target.taskReview || canRead { foot } }
        .navigationDestination(isPresented: $delivering) {
            DeliveryView(sessionId: target.sessionId, returnLabel: returnLabel ?? "会话", leaveReview: leaveReview) { path in
                let sameScope = target.scope == .uncommitted
                target.file = path; target.scope = .uncommitted; delivering = false
                if sameScope { Task { await store.load(model, target: target) } }
            }
        }
        .sheet(isPresented: Binding(get: { writing && selection != nil && canRead }, set: { if !$0 { writing = false } })) {
            if canRead { noteSheet }
        }
        .sheet(isPresented: Binding(get: { showFiles && canRead }, set: { showFiles = $0 })) {
            if canRead {
                NavigationStack {
                    fileList { showFiles = false }
                        .navigationTitle("改动文件").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { showFiles = false } } }
                }.presentationDetents([.medium, .large])
            }
        }
        .confirmationDialog("清空待发反馈", isPresented: $askClear, titleVisibility: .visible) {
            Button("清空", role: .destructive) { Task { for id in PhoneReview.tally(notes).ready { await making(try PhoneReview.remove(sessionId: target.sessionId, noteId: id)) } } }
            Button("取消", role: .cancel) {}
        } message: { Text("这些反馈还没有发出，清空后不能恢复。") }
        .task(id: target.scope) {
            selection = nil; expanded = []; await store.load(model, target: target)
            #if LATCH_SCREENS
            if model.staged {
                try? await Task.sleep(for: .milliseconds(300))
                selection = ScreensStage.reviewSelection; delivering = ScreensStage.delivering
            }
            #endif
        }
        #if LATCH_SCREENS
        .task { if model.staged { await ScreensStage.measureReview(scope: $target.scope, step: step) } }
        .task(id: canSelectForQuestion && selection != nil) {
            if model.staged, ScreensStage.scene == "code-side-question-diff-inline", let side, let anchor = selectedQuestionAnchor {
                side.ask(anchor, nil)
            }
        }
        #endif
        .task(id: revision) { await store.loadNotes(model, sessionId: target.sessionId, work: target.work) }
        .task(id: running && model.connected && canRead) {
            #if LATCH_SCREENS
            if model.staged { return }
            #endif
            guard running, model.connected, canRead else { return }
            while !Task.isCancelled, running, model.connected, canRead {
                do { try await Task.sleep(for: .seconds(8)) } catch { return }
                guard !Task.isCancelled, running, model.connected, canRead else { return }
                await store.load(model, target: target, force: true)
            }
        }
        .onChange(of: running) { _, isRunning in
            if !isRunning {
                Task {
                    await store.load(model, target: target, force: true)
                    await store.loadNotes(model, sessionId: target.sessionId, work: target.work)
                }
            }
        }
        .onChange(of: liveWork) { _, work in
            // The same window on another connection: the page keeps its file and place, and reads again on that one.
            guard target.taskReview, let work, target.work != work else { return }
            var next = target
            next.work = work
            target = next
            Task {
                await store.load(model, target: next, force: true)
                await store.loadNotes(model, sessionId: next.sessionId, work: work)
            }
        }
        .onChange(of: store.current) { _, _ in selection = nil; expanded = [] }
        .onChange(of: store.fileDetail?["revision"].string) { previous, _ in
            if previous != nil { selection = nil; expanded = []; writing = false }
        }
        .onChange(of: store.list?["turnId"].string) { _, _ in selection = nil; expanded = [] }
        .onDisappear { store.cancelReads() }
        .onAppear { model.markSeen(target.sessionId) }
        .onChange(of: model.summary(of: target.sessionId)["updatedAt"].string) { _, _ in model.markSeen(target.sessionId) }
        .onChange(of: model.privateSnapshot.epoch) { _, epoch in
            showFiles = false; writing = false; noteText = ""; selection = nil; expanded = []
            store.useWindow(epoch)
        }
    }

    private func reviewLayout(fileColumn: CGFloat?) -> some View {
        VStack(spacing: 0) {
            if canRead && target.turnId == nil {
                Group {
                    if textSize.isAccessibilitySize { scopePicker.pickerStyle(.menu) }
                    else { scopePicker.pickerStyle(.segmented) }
                }.padding(.horizontal, 16).padding(.vertical, 8)
            }
            HStack(spacing: 0) {
                if let fileColumn, canRead && !hideFiles && !store.files.isEmpty {
                    fileList {}.frame(width: fileColumn)
                    Rectangle().fill(PhoneTheme.line).frame(width: 1)
                }
                VStack(spacing: 0) {
                    if canRead, file != nil { pager(canTile: fileColumn != nil) }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            if canRead, let file { fileHeading(file) }
                            content.padding(.horizontal, 12).padding(.bottom, 16)
                        }
                    }.background(PhoneTheme.canvas)
                        .id(store.current)
                        .refreshable { await store.load(model, target: target, force: true) }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private var scopePicker: some View {
        Picker("改动范围", selection: $target.scope) {
            ForEach(PhoneReviewScope.allCases, id: \.self) { Text($0.label).tag($0) }
        }
    }
    private func fileList(_ chosen: @escaping () -> Void) -> some View {
        ScrollViewReader { reader in
            List {
                ForEach(Array(store.keys.enumerated()), id: \.element) { idx, key in
                    let path = key.path
                    Button { store.select(key, model: model, target: target); chosen() } label: {
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(PhoneConversation.visible(path.split(separator: "/").last.map(String.init) ?? path))
                                    .font(.subheadline.weight(key == store.current ? .semibold : .regular))
                                if let slash = path.lastIndex(of: "/") {
                                    Text(PhoneConversation.visible(String(path[..<slash]))).font(.caption).foregroundStyle(PhoneTheme.muted)
                                }
                            }
                            Spacer(minLength: 4)
                            let count = store.notes(for: key).count
                            if count > 0 {
                                Label("\(count)", systemImage: "text.bubble").labelStyle(TightLabel()).font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }.foregroundStyle(PhoneTheme.ink).frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).accessibilityAddTraits(key == store.current ? .isSelected : [])
                    .listRowBackground(key == store.current ? PhoneTheme.line.opacity(0.65) : Color.clear)
                    .listRowSeparator(.hidden, edges: .top)
                    .listRowSeparator(idx == store.keys.count - 1 ? .hidden : .visible, edges: .bottom)
                    .listRowSeparatorTint(PhoneTheme.line)
                }
            }.listStyle(.plain).listSectionSeparator(.hidden).scrollContentBackground(.hidden).background(PhoneTheme.sunken)
            .onChange(of: store.current, initial: true) { _, key in
                if let key { reader.scrollTo(key) }
            }
        }
    }

    private func pager(canTile: Bool) -> some View {
        HStack(spacing: 4) {
            Button { step(-1) } label: { PhoneActionLabel("上一个文件", systemImage: "chevron.backward", iconOnly: true) }
                .disabled(index == 0)
            Text("\(index + 1) / \(store.files.count)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
            Button { step(1) } label: { PhoneActionLabel("下一个文件", systemImage: "chevron.forward", iconOnly: true) }
                .disabled(index >= store.files.count - 1)
            Spacer(minLength: 0)
            if !showsToolbarTotals, let totals { reviewTotals(totals) }
            Button {
                if canTile { hideFiles.toggle() }
                else { showFiles = true }
            } label: {
                PhoneActionLabel(canTile ? (hideFiles ? "显示文件栏" : "隐藏文件栏") : "选改动文件", systemImage: "list.bullet", iconOnly: true)
            }
        }.buttonStyle(.plain).padding(.horizontal, 8).foregroundStyle(PhoneTheme.ink).background(PhoneTheme.sunken)
    }

    private func reviewTotals(_ totals: NativeJSON) -> some View {
        let added = totals["add"].integer ?? 0, removed = totals["del"].integer ?? 0
        let additions = Text("+\(added)").foregroundStyle(PhoneTheme.green)
        let deletions = Text("−\(removed)").foregroundStyle(PhoneTheme.red)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) { additions; deletions }.fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .trailing, spacing: 2) { additions; deletions }.minimumScaleFactor(0.5)
        }
        .font(.caption.monospacedDigit()).lineLimit(1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("当前范围新增 \(added) 行，删除 \(removed) 行")
    }

    private func fileHeading(_ file: NativeJSON) -> some View {
        let path = file["path"].string ?? ""
        let folder = path.lastIndex(of: "/").map { String(path[..<$0]) } ?? ""
        let stale = store.placed.stale.count
        return VStack(alignment: .leading, spacing: 4) {
            Text(PhoneConversation.visible(path.split(separator: "/").last.map(String.init) ?? path)).font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
            if !folder.isEmpty {
                Text(PhoneConversation.visible(folder)).font(.caption).foregroundStyle(PhoneTheme.muted)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { fileFacts(file) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 4) { fileFacts(file) }
            }.font(.caption).foregroundStyle(PhoneTheme.muted)
            if stale > 0 { staleWarning }
        }.padding(.horizontal, 16).padding(.bottom, 10).frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneTheme.sunken)
    }

    @ViewBuilder private func fileFacts(_ file: NativeJSON) -> some View {
        if let note = PhoneReview.fileNote(file) { Text(note) }
        if let add = file["add"].integer, add > 0 { Text("+\(add)").foregroundStyle(PhoneTheme.green) }
        if let del = file["del"].integer, del > 0 { Text("−\(del)").foregroundStyle(PhoneTheme.red) }
        if !fileNotes.isEmpty { Label("\(fileNotes.count)", systemImage: "text.bubble").labelStyle(TightLabel()) }
    }
    private func step(_ by: Int) {
        guard let next = PhoneReview.step(index, count: store.files.count, by: by) else { return }
        store.select(store.keys[next], model: model, target: target)
    }

    @ViewBuilder private var content: some View {
        if !filesPermitted || store.denied {
            PhoneStateView(title: "这台设备看不到会话文件夹里的文件", detail: "在 \(model.currentComputerName) 上开启「可以看项目文件」",
                symbol: "lock", fill: false).padding(.top, 16)
        } else if !canRead {
            PhoneStateView.loading("正在同步改动", fill: false).padding(.top, 16)
        } else if let failure = store.listFailure, store.list == nil {
            PhoneStateView(title: "读不到改动", detail: failure, action: ("重试", { Task { await store.load(model, target: target, force: true) } }), fill: false)
                .padding(.top, 16)
        } else if let list = store.list {
            LazyVStack(alignment: .leading, spacing: 8) {
                if list["running"].bool { Label("运行中 · 下拉刷新", systemImage: "circle.dotted").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                if list["partial"].bool { Label(PhoneReview.partialWords, systemImage: "exclamationmark.triangle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                if let failure = store.listFailure { Label(failure, systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                if let empty = PhoneReview.empty(list), store.files.isEmpty || empty.title.hasPrefix("这个文件夹") {
                    PhoneStateView(title: empty.title, detail: empty.detail, symbol: "doc.text.magnifyingglass", fill: false)
                } else if let file {
                    if PhoneReview.contentHidden(file) {
                        PhoneStateView(title: PhoneReview.fileNote(file) ?? "没有可以显示的内容", symbol: "eye.slash", fill: false)
                    } else if let failure = store.fileFailure, store.lines == nil {
                        PhoneStateView(title: failure, symbol: "exclamationmark.triangle",
                            action: ("重试", { store.retryFile(model, target: target) }), fill: false, tone: .failure)
                    } else if store.lines != nil {
                        diff
                    } else { PhoneStateView.loading("正在读取差异", fill: false) }
                    sideQuestionCards(file)
                }
                let apart = store.outsideNotes
                if !apart.isEmpty {
                    Text("不在这个范围的反馈").scaledFont(13, weight: .medium, relativeTo: .footnote).foregroundStyle(PhoneTheme.muted).padding(.top, 12)
                    ForEach(apart) { NoteCard(note: $0, where: $0.path, quote: true, sessionId: target.sessionId, canWrite: canWrite, write: write) }
                }
                if let failure = store.notesFailure, store.notes == nil { Label("读不到反馈 · " + failure, systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            }
            .padding(.top, 8)
        } else { PhoneStateView.loading("正在读取改动", fill: false).padding(.top, 16) }
    }

    @ViewBuilder private func sideQuestionCards(_ file: NativeJSON) -> some View {
        if let side, side.session == target.sessionId, let root = file["root"].string, let path = file["path"].string {
            let turn = target.scope == .turn ? store.list?["turnId"].string : nil
            CodeSideQuestionTurns(rows: side.rows.filter {
                let anchor = $0["anchor"]
                return anchor["kind"].string == "diff" && anchor["scope"].string == target.scope.rawValue
                    && anchor["turnId"].string == turn && anchor["root"].string == root && anchor["path"].string == path
            }, session: target.sessionId)
        }
    }

    private var canSelectForQuestion: Bool {
        canRead && side?.canAsk == true && side?.targets.isEmpty == false && side?.session == target.sessionId
            && store.fileDetail?["revision"].string != nil && store.listFailure == nil
    }

    private var selectedQuestionAnchor: NativeJSON? {
        guard canSelectForQuestion, let selection, let file, let detail = store.fileDetail,
              let root = file["root"].string, let path = file["path"].string else { return nil }
        return PhoneSideQuestions.diffAnchor(detail, scope: target.scope.rawValue, turn: detail["turnId"].string,
            root: root, path: path, selection: selection)
    }

    @ViewBuilder private var askAboutSelection: some View {
        if canSelectForQuestion, let side, selection != nil {
            if let anchor = selectedQuestionAnchor {
                Button(side.askLabel, systemImage: "bubble.left") { side.ask(anchor, nil) }.buttonStyle(PhoneActionStyle(.secondary))
            } else {
                Text("请在同一段差异里选择连续的行。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
        }
    }

    /** The diff in runs: lines in view (each run a TextKit 2 view), folded unchanged lines, and the cards under their last line. */
    private var diff: some View {
        let placed = store.placed, fileNotes = store.fileNotes
        return LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(placed.stale) { NoteCard(note: $0, where: nil, quote: true, stale: true, sessionId: target.sessionId, canWrite: canWrite, write: write) }
            ForEach(store.sections(selection: selection)) { section in
                switch section.segment {
                case let .gap(folded):
                    if section.opened(expanded) { runs(folded, placed: placed, fileNotes: fileNotes) }
                    else {
                        Button { expanded.insert(section.range) } label: {
                            Text("\(folded.count) 行未改动").font(.caption).foregroundStyle(PhoneTheme.muted)
                                .frame(maxWidth: .infinity, minHeight: 44).background(PhoneTheme.sunken).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                case let .lines(shown): runs(shown, placed: placed, fileNotes: fileNotes)
                }
            }
        }.background(PhoneTheme.raised).clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
    /** Lines up to each one a card sits under, then the card. */
    @ViewBuilder private func runs(_ lines: [PhoneReviewLine], placed: PhonePlacedNotes, fileNotes: [PhoneReviewNote]) -> some View {
        let parts: [(lines: [PhoneReviewLine], cards: [PhoneReviewNote])] = {
            var out: [(lines: [PhoneReviewLine], cards: [PhoneReviewNote])] = [], run: [PhoneReviewLine] = []
            // TextKit measures a whole non-scrolling view, including offscreen lines. Give the lazy stack bounded runs.
            var bytes = 0
            for line in lines {
                run.append(line)
                bytes += line.text.utf8.count
                let cards = fileNotes.isEmpty ? [] : placed.notes(under: line)
                if !cards.isEmpty || run.count >= 64 || bytes >= 8192 {
                    out.append((run, cards)); run = []; bytes = 0
                }
            }
            if !run.isEmpty { out.append((run, [])) }
            return out
        }()
        ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
            DiffTextView(lines: part.lines, selection: selection, noted: Set(part.lines.indices.filter { placed.noted(part.lines[$0], notes: fileNotes) }),
                onTap: (canWrite && !model.busy && store.listFailure == nil || canSelectForQuestion)
                    ? { line in selection = PhoneReview.tap(selection, line) } : nil)
            ForEach(part.cards) { NoteCard(note: $0, where: nil, quote: false, sessionId: target.sessionId, canWrite: canWrite, write: write).padding(8) }
        }
    }

    // MARK: the bottom bar

    private var reviewPending: NativePendingWrite? { model.pending.first { $0.path.hasPrefix("/link/api/tasks/\(target.sessionId)/review-notes") } }
    @ViewBuilder private var foot: some View {
        if side?.editor?.form.anchor["kind"].string == "diff" {
            CodeSideQuestionInline { $0["kind"].string == "diff" }
                .padding(.horizontal, 12).padding(.vertical, 6).background(PhoneTheme.canvas)
        } else { reviewFoot }
    }

    @ViewBuilder private var reviewFoot: some View {
        let tally = PhoneReview.tally(notes)
        let open = PhoneReview.openSend(store.noteList)
        let action = PhoneReview.foot(tally: tally, selection: selection, running: running, canQueue: model.snapshot["catalog"]["features"]["queue"].bool,
            offline: !model.connected, unknownSend: open != nil && !model.busy, canWrite: canWrite, canDeliver: !target.taskReview && model.snapshot["catalog"]["features"]["gitDelivery"].bool)
        // The question sits beside 取消 and 写反馈 where the row has room for it; otherwise, and at large text, it keeps its own row.
        let inlineAsk: Bool = { if case .note = action, canSelectForQuestion, side != nil, selectedQuestionAnchor != nil { return !textSize.isAccessibilitySize }; return false }()
        VStack(spacing: 6) {
            if !inlineAsk { askAboutSelection }
            if canSelectForQuestion, !canWrite, selection != nil {
                Button("取消选行") { selection = nil }.buttonStyle(PhoneActionStyle(.quiet))
            }
            if !model.connected {
                Text(model.offline ? "\(model.currentComputerName) 不在线，反馈留在待发" : "正在连接 \(model.currentComputerName)…")
                    .font(PhoneTheme.caption).foregroundStyle(model.offline ? PhoneTheme.amber : PhoneTheme.muted)
            }
            else if let error = store.error { Text(error).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
            if let pending = reviewPending {
                let row = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
                row {
                    Label(PhoneReview.pendingWords(pending) ?? "结果待确认", systemImage: "questionmark.circle").foregroundStyle(PhoneTheme.amber)
                    if !textSize.isAccessibilitySize { Spacer() }
                    Button("重试同一请求") { Task { await write(pending) } }.buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.connected)
                }.font(PhoneTheme.caption)
            }
            let row = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 4)) : AnyLayout(HStackLayout(spacing: 10))
            row {
                switch action {
                case let .note(label):
                    if inlineAsk, let side, let anchor = selectedQuestionAnchor {
                        let ask = Button(side.askLabel) { side.ask(anchor, nil) }.buttonStyle(PhoneActionStyle(.secondary))
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 10) {
                                Text(label).font(.subheadline.monospacedDigit()).lineLimit(1).fixedSize(); Spacer(minLength: 0)
                                Button("取消") { selection = nil }.buttonStyle(PhoneActionStyle(.quiet)).fixedSize()
                                ask.fixedSize()
                                primary("写反馈") { writing = true }.fixedSize()
                            }
                            VStack(alignment: .trailing, spacing: 6) {
                                ask
                                HStack(spacing: 10) {
                                    Text(label).font(.subheadline.monospacedDigit()).lineLimit(1); Spacer(minLength: 0)
                                    Button("取消") { selection = nil }.buttonStyle(PhoneActionStyle(.quiet))
                                    primary("写反馈") { writing = true }
                                }
                            }
                        }
                    } else {
                        Text(label).font(.subheadline.monospacedDigit()); if !textSize.isAccessibilitySize { Spacer() }
                        Button("取消") { selection = nil }.buttonStyle(PhoneActionStyle(.quiet))
                        primary("写反馈") { writing = true }
                    }
                case .unknown:
                    Label("发送结果未知", systemImage: "questionmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber); if !textSize.isAccessibilitySize { Spacer() }
                    Button("放弃这次发送") { if let open { Task { await making(try PhoneReview.abandonSend(sessionId: target.sessionId, sendId: open.id)) } } }
                        .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                    Button("重试同一请求") { if let open { Task { await making(try PhoneReview.retrySend(sessionId: target.sessionId, sendId: open.id)) } } }
                        .buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.connected)
                case let .send(label, _, disabled):
                    Button("清空反馈") { askClear = true }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy)
                    if !textSize.isAccessibilitySize { Spacer() }
                    primary(model.busy ? "发送中…" : label) {
                        Task { await making(try PhoneReview.send(sessionId: target.sessionId, noteIds: tally.ready, queue: running && model.snapshot["catalog"]["features"]["queue"].bool)) }
                    }.disabled(disabled || model.busy || reviewPending != nil)
                case let .deliver(status, busy):
                    statusText(status, busy); if !textSize.isAccessibilitySize { Spacer() }
                    if model.canRun && summary["personal"] == .null { primary("去提交") { delivering = true } }
                    else { Button("查看提交") { delivering = true }.buttonStyle(PhoneActionStyle(.secondary)) }
                case let .none(status, busy): statusText(status, busy); if !textSize.isAccessibilitySize { Spacer() }
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10).background(.bar)
        // A withdrawn review takes its rows down at once.
        .animation(store.list == nil ? nil : PhoneMotion.moving(.panel, reduce: reduceMotion), value: footRows)
    }
    /** The rows that come and go over the bar's one action, in order. */
    private var footRows: [Bool] {
        let asking = canSelectForQuestion && selection != nil
        return [asking, asking && !canWrite, !model.connected || store.error != nil, reviewPending != nil]
    }
    @ViewBuilder private func statusText(_ text: String?, _ busy: Bool) -> some View {
        if let text {
            HStack(spacing: 6) { if busy { ProgressView().controlSize(.mini).tint(PhoneTheme.accent) }; Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2) }
        }
    }
    private func primary(_ label: String, action: @escaping () -> Void) -> some View {
        Button(label, action: action).buttonStyle(PhoneActionStyle(.primary))
    }

    private var noteSheet: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                if let selection, let lines = store.lines {
                    ScrollView {
                        Text(PhoneConversation.visible(PhoneReview.snippet(PhoneReview.textLines(lines, side: selection.side), selection).joined(separator: "\n")))
                            .scaledFont(12, design: .monospaced, relativeTo: .caption).foregroundStyle(PhoneTheme.ink2).frame(maxWidth: .infinity, alignment: .leading).padding(10)
                    }.frame(maxHeight: 120).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control)).accessibilityLabel("选中的代码")
                }
                TextField("写给 Agent 的反馈…", text: $noteText, axis: .vertical).lineLimit(3...8).phoneField()
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle(selection?.label ?? "反馈").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { writing = false } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.busy ? "加入中…" : "加入待发") { Task { await addNote() } }
                        .disabled(noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy).keyboardShortcut(.return, modifiers: .command)
                }
            }
        }.presentationDetents([.medium, .large])
    }
    private func addNote() async {
        guard let selection, let file, let lines = store.lines, let root = file["root"].string, let path = file["path"].string else { return }
        let snippet = PhoneReview.snippet(PhoneReview.textLines(lines, side: selection.side), selection)
        let done = await making(try PhoneReview.create(sessionId: target.sessionId, root: root, path: path, selection: selection, scope: target.scope,
            turnId: store.list?["turnId"].string, lines: snippet, text: noteText))
        if done { writing = false; self.selection = nil; noteText = "" }
    }
    /** One review write; the notes are read again whatever the answer. */
    @discardableResult private func making(_ make: @autoclosure () throws -> NativePendingWrite) async -> Bool {
        guard let request = try? make() else { return false }
        return await write(request)
    }
    @discardableResult private func write(_ request: NativePendingWrite) async -> Bool {
        store.error = nil
        let outcome = await model.write(request, refresh: false)
        await store.loadNotes(model, sessionId: target.sessionId, work: target.work)
        switch outcome {
        case .done: return true
        case let .refused(refusal): store.error = refusal.message.isEmpty ? "没有完成" : refusal.message
        // The bar above offers 重试同一请求 for it: the same request, never a second write.
        case .unknown: store.error = nil
        case let .failed(error): store.error = (error as? NativeFailure)?.errorDescription ?? "暂时无法完成，请稍后重试。"
        }
        return false
    }
}

private var staleWarning: some View {
    Label("位置可能过期", systemImage: "exclamationmark.circle").labelStyle(TightLabel())
        .font(.caption).foregroundStyle(PhoneTheme.amber).fixedSize(horizontal: false, vertical: true)
}

/** One kept note: where it is, its state, its words, and what the person can set next. */
struct NoteCard: View {
    @EnvironmentObject private var model: PhoneModel
    let note: PhoneReviewNote
    let `where`: String?
    let quote: Bool
    var stale = false
    let sessionId: String
    let canWrite: Bool
    let write: (NativePendingWrite) async -> Bool
    @State private var editing = false
    @State private var text = ""
    @Environment(\.dynamicTypeSize) private var textSize
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let place = `where` {
                Text(PhoneConversation.visible(place)).font(.caption.monospaced()).foregroundStyle(PhoneTheme.muted)
            }
            HStack(spacing: 6) {
                Text(PhoneReview.linesLabel(start: note.start, end: note.end)).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                Spacer(minLength: 4)
                Text(note.word).font(.caption).foregroundStyle(note.status == .sent || note.status == .reviewed ? PhoneTheme.green : PhoneTheme.muted)
                if canWrite && !note.sending {
                    Button {
                        Task {
                            do { _ = await write(try PhoneReview.remove(sessionId: sessionId, noteId: note.id)) }
                            catch { model.report(error) }
                        }
                    } label: {
                        PhoneActionLabel("删除反馈", systemImage: "trash", iconOnly: true)
                    }.buttonStyle(.plain).foregroundStyle(PhoneTheme.muted).disabled(model.busy)
                }
            }
            if stale { staleWarning }
            if stale || quote {
                Text(PhoneConversation.visible(note.lines.joined(separator: "\n"))).scaledFont(12, design: .monospaced, relativeTo: .caption).foregroundStyle(PhoneTheme.ink2)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(8).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control)).accessibilityLabel("原来的代码")
            }
            if editing {
                TextField("反馈", text: $text, axis: .vertical).lineLimit(2...6).phoneField()
                HStack {
                    Spacer()
                    Button("取消") { editing = false }.buttonStyle(PhoneActionStyle(.quiet))
                    Button("保存") {
                        Task {
                            do {
                                if await write(try PhoneReview.edit(sessionId: sessionId, noteId: note.id, text: text)) { editing = false }
                            } catch { model.report(error) }
                        }
                    }
                        .buttonStyle(PhoneActionStyle(.primary)).disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy)
                }
            } else {
                Text(PhoneConversation.visible(note.text)).scaledFont(14, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink).textSelection(.disabled)
            }
            if canWrite && !editing && (note.canEdit || note.status == .sent || note.status == .claimed) {
                let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    if !textSize.isAccessibilitySize { Spacer() }
                    if note.canEdit {
                        Button { text = note.text; editing = true } label: { PhoneActionLabel("编辑反馈", systemImage: "pencil", iconOnly: true) }
                            .buttonStyle(.plain)
                    }
                    if note.status == .sent {
                        Button("Agent 称已修") {
                            Task {
                                do { _ = await write(try PhoneReview.status(sessionId: sessionId, noteId: note.id, status: .claimed)) }
                                catch { model.report(error) }
                            }
                        }
                            .buttonStyle(PhoneActionStyle(.quiet))
                    }
                    if note.status == .sent || note.status == .claimed {
                        Button {
                            Task {
                                do { _ = await write(try PhoneReview.status(sessionId: sessionId, noteId: note.id, status: .reviewed)) }
                                catch { model.report(error) }
                            }
                        } label: { Label("标为已复核", systemImage: "checkmark") }
                            .buttonStyle(PhoneActionStyle(.secondary))
                    }
                }.font(PhoneTheme.caption).disabled(model.busy)
            }
        }
        .padding(10).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .accessibilityElement(children: .contain)
    }
}
