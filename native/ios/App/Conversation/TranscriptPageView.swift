import LatchNativeCore
import SwiftUI

/**
 * One recorded message at a time, read from the Host page by page: the earlier messages of a long session (in a sheet
 * over the live conversation) and, only when the session cannot be shown as a conversation at all, its newest message in
 * place. Replies and prompts are drawn as Markdown; 详情 shows the rest of the record as it was stored.
 */
struct TranscriptReader: View {
    let page: NativeTranscriptPage
    /** The last message this reader steps to; later ones are in the conversation itself. */
    var last: Int? = nil
    var loading = false
    let open: (_ index: Int?, _ details: Bool, _ part: Int, _ version: String?) -> Void
    @State private var jumping = false
    @State private var target = ""

    private var end: Int { min(last ?? page.count - 1, page.count - 1) }
    private var position: String { page.index < 0 ? "会话状态" : "第 \(page.index + 1) / \(page.count) 条" }
    private var role: String {
        switch page.role {
        case "user": "你"
        case "assistant": "助手"
        case "tool": "工具"
        case "system": "系统"
        case "state": "会话状态"
        default: page.role
        }
    }
    private var markdown: Bool { !page.details && page.index >= 0 && ["user", "assistant"].contains(page.role) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Button { open(page.index - 1, false, 0, nil) } label: { PhoneActionLabel("上一条", systemImage: "chevron.left", iconOnly: true) }
                    .disabled(page.index <= 0)
                Spacer(minLength: PhoneSpace.s)
                Menu {
                    if page.count > 0 {
                        Button("最早一条", systemImage: "arrow.up.to.line") { open(0, false, 0, nil) }
                        Button(last == nil ? "最新一条" : "最近的一条", systemImage: "arrow.down.to.line") { open(end, false, 0, nil) }
                        Button("跳到第几条…", systemImage: "number") { target = ""; jumping = true }
                    }
                    if last == nil { Button("会话状态", systemImage: "info.circle") { open(-1, false, 0, nil) } }
                } label: {
                    HStack(spacing: PhoneSpace.xs) {
                        Text(position).font(.subheadline.weight(.semibold)).monospacedDigit()
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                    }.foregroundStyle(PhoneTheme.ink).frame(minHeight: 44).contentShape(Rectangle())
                }.accessibilityLabel("跳到消息，\(position)")
                Spacer(minLength: PhoneSpace.s)
                Button { open(page.index + 1, false, 0, nil) } label: { PhoneActionLabel("下一条", systemImage: "chevron.right", iconOnly: true) }
                    .disabled(page.index < 0 || page.index + 1 > end)
            }
            .buttonStyle(.plain).foregroundStyle(PhoneTheme.ink).padding(.horizontal, PhoneSpace.s)
            HStack(spacing: PhoneSpace.s) {
                Text(role).font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                if page.escaped {
                    Text("含无效字符 · 按转义显示").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                Spacer()
                if page.index >= 0 {
                    Picker("显示", selection: Binding(get: { page.details }, set: { open(page.index, $0, 0, nil) })) {
                        Text("正文").tag(false)
                        Text("详情").tag(true)
                    }.pickerStyle(.segmented).fixedSize()
                }
            }
            .padding(.horizontal, PhoneSpace.page).padding(.bottom, PhoneSpace.s)
            Divider().overlay(PhoneTheme.line)
            ScrollView {
                Group {
                    if page.text.isEmpty {
                        Text("这条消息没有正文").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
                    } else if markdown {
                        MarkdownView(text: page.text)
                    } else {
                        ConversationText(text: page.text, monospaced: true, size: 14)
                    }
                }
                .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, PhoneSpace.page).padding(.vertical, PhoneSpace.page)
            }
            .id([page.index, page.part, page.details ? 1 : 0])
            .overlay(alignment: .top) { if loading { ProgressView().controlSize(.small).padding(.top, PhoneSpace.m) } }
            if page.parts > 1 {
                Divider().overlay(PhoneTheme.line)
                HStack {
                    Button { open(page.index, page.details, page.part - 1, page.version) } label: { PhoneActionLabel("上一段", systemImage: "chevron.up", iconOnly: true) }
                        .disabled(page.part == 0)
                    Spacer()
                    Text("第 \(page.part + 1) / \(page.parts) 段").font(PhoneTheme.caption).monospacedDigit().foregroundStyle(PhoneTheme.muted)
                    Spacer()
                    Button { open(page.index, page.details, page.part + 1, page.version) } label: { PhoneActionLabel("下一段", systemImage: "chevron.down", iconOnly: true) }
                        .disabled(page.part + 1 == page.parts)
                }.buttonStyle(.plain).foregroundStyle(PhoneTheme.ink).padding(.horizontal, PhoneSpace.s)
            }
        }
        .disabled(loading)
        .alert("跳到第几条", isPresented: $jumping) {
            TextField("1–\(end + 1)", text: $target).keyboardType(.numberPad)
            Button("取消", role: .cancel) {}
            Button("打开") { if let n = Int(target), n > 0, n <= end + 1 { open(n - 1, false, 0, nil) } }
                .disabled(Int(target).map { $0 <= 0 || $0 > end + 1 } ?? true)
        }
    }
}

/** The session could not be shown as a conversation: its newest message in place, why in a few words, and 刷新 to try the conversation again. */
struct TranscriptPageView: View {
    @EnvironmentObject private var model: PhoneModel
    let page: NativeTranscriptPage

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: PhoneSpace.s) {
                Image(systemName: "doc.plaintext").font(.subheadline).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                Text(page.reason == .large ? "内容过长 · 逐条阅读" : "无法按对话显示 · 逐条阅读")
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                Spacer(minLength: PhoneSpace.xs)
                Button { Task { await model.retryConversation() } } label: {
                    PhoneActionLabel("刷新", systemImage: "arrow.clockwise")
                }
                .buttonStyle(.plain).font(PhoneTheme.caption.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                .accessibilityHint("能按对话显示时回到对话")
            }
            .padding(.leading, PhoneSpace.page).padding(.trailing, PhoneSpace.s)
            .background(PhoneTheme.sunken)
            TranscriptReader(page: page, loading: model.transcriptLoading) { index, details, part, version in
                Task { await model.openTranscriptRow(index: index, details: details, part: part, version: version) }
            }
        }
        // A run that ends turns its live output into a message the conversation can show again.
        .onChange(of: model.summary(of: page.sessionId)["status"].string) { previous, next in
            let live = ["running", "waiting-approval"]
            if live.contains(previous ?? ""), !live.contains(next ?? "") { Task { await model.retryConversation() } }
        }
    }
}

/** What the sheet of a windowed session reads: the messages before the first one the conversation shows. */
struct EarlierMessages: Identifiable, Equatable {
    let session: String
    /** How many earlier messages the conversation leaves out; the newest of them is `start - 1`. */
    let start: Int
    var id: String { session + ":" + String(start) }
}

/** The earlier messages of a long session, newest first, over the conversation; 完成 goes back to it as it was. */
struct EarlierMessagesSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let earlier: EarlierMessages
    @State private var page: NativeTranscriptPage?
    @State private var loading = false
    @State private var failed = false
    @State private var request = UUID()

    var body: some View {
        NavigationStack {
            Group {
                if let page {
                    TranscriptReader(page: page, last: earlier.start - 1, loading: loading) { index, details, part, version in
                        load(index ?? earlier.start - 1, details: details, part: part, version: version)
                    }
                } else if failed {
                    PhoneStateView(title: "没能读取这条消息", symbol: "exclamationmark.triangle", action: ("重试", { load(earlier.start - 1) }))
                } else {
                    PhoneStateView.loading()
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("较早的消息").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
        .task { if page == nil { load(earlier.start - 1) } }
    }

    private func load(_ index: Int, details: Bool = false, part: Int = 0, version: String? = nil) {
        let id = UUID(); request = id; loading = true; failed = false
        Task {
            defer { if request == id { loading = false } }
            do {
                let next = try await model.readEarlier(index: index, details: details, part: part, version: version)
                guard request == id else { return }
                if let next { page = next } else { dismiss() }
            } catch {
                guard request == id, !(error is CancellationError) else { return }
                if page == nil { failed = true } else { model.report(error) }
            }
        }
    }
}
