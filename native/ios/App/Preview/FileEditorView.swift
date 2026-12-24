import LatchNativeCore
import SwiftUI

/**
 * Plain-text editing of a small session file, full screen: 取消, the name and 保存. The save names the version that was
 * read (`baseHash`); when the file changed elsewhere nothing is written, and the person loads the latest or copies their
 * text. A save without an answer keeps its request for 重试保存.
 */
struct FileEditorView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss
    let name: String
    @State var edit: PreviewEdit
    let original: String
    let done: (PreviewItem?) -> Void
    @State private var text = ""
    @State private var base = ""
    @State private var conflict = false
    @State private var request: NativePendingWrite?
    @State private var unknown = false
    @State private var failure: String?
    @State private var askDiscard = false
    @State private var loading = false
    var body: some View {
        let notices = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
        NavigationStack {
            VStack(spacing: 0) {
                if conflict {
                    notices {
                        Label("文件已在别处修改", systemImage: "exclamationmark.triangle").foregroundStyle(PhoneTheme.amber)
                        if !typeSize.isAccessibilitySize { Spacer() }
                        Button("复制我的修改") { LocalClipboard.copy(text) }.buttonStyle(PhoneActionStyle(.quiet))
                        Button(loading ? "读取中…" : "载入最新") { Task { await loadLatest() } }
                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(loading)
                    }.font(.caption).padding(.horizontal, 16).padding(.vertical, 8).background(PhoneTheme.sunken)
                } else if unknown {
                    notices {
                        Label("保存结果未知", systemImage: "questionmark.circle").foregroundStyle(PhoneTheme.amber)
                        if !typeSize.isAccessibilitySize { Spacer() }
                        Button("核对并放下") { Task { await checkAndDrop() } }.buttonStyle(PhoneActionStyle(.quiet))
                            .disabled(model.busy || !model.connected)
                        Button("重试保存") { Task { await save() } }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                    }.font(.caption).padding(.horizontal, 16).padding(.vertical, 8).background(PhoneTheme.sunken)
                } else if let failure {
                    Text(failure).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).padding(.vertical, 8)
                }
                TextEditor(text: $text)
                    .scaledFont(13, design: .monospaced, relativeTo: .footnote).autocorrectionDisabled().textInputAutocapitalization(.never)
                    .scrollContentBackground(.hidden).padding(.horizontal, 8).disabled(unknown)
            }
            .background(PhoneTheme.canvas)
            .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { if text != base && !unknown { askDiscard = true } else { close(nil) } } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.busy ? "保存中…" : "保存") { Task { await save() } }
                        .disabled(model.busy || conflict || unknown || text == base || !model.connected).keyboardShortcut("s", modifiers: .command)
                }
            }
            .confirmationDialog("放弃你的修改？", isPresented: $askDiscard, titleVisibility: .visible) {
                Button("放弃", role: .destructive) { close(nil) }
                Button("继续编辑", role: .cancel) {}
            }
        }
        .onAppear { text = original; base = original }
        .onChange(of: model.verifiedUntil) { _, value in if value == nil { close(nil) } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            text = ""; base = ""; request = nil; unknown = false; failure = nil; conflict = false
            close(nil)
        }
        .interactiveDismissDisabled(text != base)
    }
    private func close(_ next: PreviewItem?) { done(next); dismiss() }
    private func save() async {
        let content = model.privateSnapshot.epoch
        if request == nil { request = try? PhoneFileEdit.save(sessionId: edit.sessionId, handle: edit.handle, baseHash: edit.baseHash, content: text) }
        guard let request else { failure = "这段内容不能保存"; return }
        failure = nil
        model.editPaths[request.requestId] = (edit.reference, edit.root)
        let outcome = await model.write(request, retryAnswered: PhoneFileEdit.retryAnswered(request), refresh: false)
        guard model.privateSnapshot.accepts(content) else { return }
        switch outcome {
        case .done:
            model.editPaths.removeValue(forKey: request.requestId)
            self.request = nil; unknown = false
            let next = try? await model.preview(reference: edit.reference, root: edit.root, session: edit.sessionId)
            guard model.privateSnapshot.accepts(content) else { if let next { PreviewFiles.discard(next) }; return }
            close(next)
        case let .refused(refusal):
            model.editPaths.removeValue(forKey: request.requestId)
            self.request = nil; unknown = false
            if PhoneFileEdit.conflicted(refusal) { conflict = true } else { failure = PhoneFileEdit.refusalWords(refusal) }
        case .unknown: unknown = true
        case let .failed(error): model.editPaths.removeValue(forKey: request.requestId); self.request = nil; failure = (error as? NativeFailure)?.errorDescription ?? "没有保存"
        }
    }
    /** The handle may have expired: read the file again and say whether it holds this text, then let the save go. */
    private func checkAndDrop() async {
        guard let request else { return }
        let content = model.privateSnapshot.epoch
        // Not dropped: the request and its 重试保存 stay.
        let result = await model.checkAndDrop(request)
        guard model.privateSnapshot.accepts(content) else { return }
        guard let words = result else { failure = "没能核对，稍后再试"; return }
        self.request = nil; unknown = false; failure = words
    }
    /** The file as it is now, as the new base; what the person wrote is gone unless they copied it first. */
    private func loadLatest() async {
        let content = model.privateSnapshot.epoch
        loading = true; defer { loading = false }
        do {
            let item = try await model.preview(reference: edit.reference, root: edit.root, session: edit.sessionId)
            guard model.privateSnapshot.accepts(content) else { PreviewFiles.discard(item); return }
            guard let next = item.edit, let latest = item.text else { failure = "这个文件现在不能编辑"; conflict = false; return }
            edit = next; text = latest; base = latest; conflict = false
        } catch { if model.privateSnapshot.accepts(content) { failure = "读不到这个文件" } }
    }
}
