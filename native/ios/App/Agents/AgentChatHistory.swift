import LatchNativeCore
import SwiftUI

/** A detached reader. Neither the active body stream, its live cursor nor its draft moves when an older page appears. */
struct AgentChatHistory: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let segments: [PhoneAgentChat.RetiredChat]
    let open: (String) -> Void

    var body: some View {
        if model.agentAccess == .ready && model.hasContentWindow {
            AgentHistoryPages(owner: owner, segments: segments, open: open)
                .id([owner, model.generation.uuidString, model.privateSnapshot.epoch.uuidString, model.contentGeneration.uuidString]
                    + segments.flatMap { [$0.id, $0.toHarnessId, $0.toModelLabel ?? ""] })
        }
    }
}

private struct AgentHistoryPages: View {
    private struct Page: Identifiable {
        let session: String
        let messages: [NativeJSON]
        let before: Int
        let following: String?
        let boundary: PhoneAgentChat.RetiredChat?
        var id: String { session + "/" + String(before) }
    }
    @EnvironmentObject private var model: PhoneModel
    @StateObject private var files = SessionFilePreview()
    let owner: String
    let segments: [PhoneAgentChat.RetiredChat]
    let open: (String) -> Void
    @State private var pages: [Page] = []
    @State private var loaded = 0
    @State private var failed = false
    @State private var retry = 0

    var body: some View {
        let returns = PhoneAgentChat.historyReturns(model.snapshot, segments: segments)
        LazyVStack(alignment: .leading, spacing: 18) {
            if loaded < segments.count || (pages.first?.before ?? 0) > 0 {
                Group {
                    if failed {
                        Button("重新加载更早的消息") { failed = false; retry += 1 }.buttonStyle(PhoneActionStyle(.quiet))
                    } else {
                        ProgressView("正在加载更早的消息…").controlSize(.small).font(PhoneTheme.caption)
                    }
                }
                .frame(maxWidth: .infinity)
                .task(id: [pages.count, retry, model.connected ? 1 : 0]) { if !failed { await load() } }
                .onChange(of: model.connected) { _, connected in
                    if connected, failed { failed = false; retry += 1 }
                }
            }
            ForEach(pages) { page in
                ForEach(Array(page.messages.enumerated()), id: \.offset) { _, message in
                    row(message, session: page.session, returns: returns[page.session])
                }
                if let boundary = page.boundary { separator(boundary) }
            }
        }
        .sessionFilePreview(files)
    }

    @ViewBuilder private func row(_ message: NativeJSON, session: String, returns: Set<String>?) -> some View {
        let source = PhoneAgentChat.historySource(message, returns: returns)
        if message["role"].string == "user", source == nil {
            UserBubble(message: message, delivery: nil, personal: true) { path, root in
                files.open(model, reference: path, root: root, session: session)
            }
        } else {
            if let source {
                let text = PhoneConversation.visible(message["text"].string ?? "")
                if source == .codeReturn {
                    DisclosureGroup(source.rawValue) {
                        PagedConversationText(text: text, initial: .first)
                    }
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                    .accessibilityHint("查看自动交回的原文")
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(source.rawValue).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        if !text.isEmpty { ConversationText(text: text) }
                    }
                }
            } else if let text = message["text"].string, !text.isEmpty {
                MarkdownView(text: PhoneConversation.visible(text), size: 15, inert: true)
            }
            ForEach(PhoneAttachments.chips(message)) { chip in
                SentAttachmentChip(chip: chip) {
                    files.open(model, reference: chip.id, root: PreviewFiles.attachmentRoot, session: session)
                }
            }
        }
    }

    /** The original session remains available for full fields, files and tool activity. */
    private func separator(_ segment: PhoneAgentChat.RetiredChat) -> some View {
        let from = model.engineName(segment.fromHarnessId), to = model.engineName(segment.toHarnessId)
        let suffix = segment.toModelLabel.map { " · " + $0 } ?? ""
        let words = segment.reason == "home-moved" ? "工作位置已更换" : "已从 \(from) 切换至 \(to)" + suffix
        return Button { open(segment.id) } label: {
            HStack(spacing: 8) {
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
                Text(PhoneConversation.visible(words)).multilineTextAlignment(.center).layoutPriority(1)
                Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).buttonStyle(.plain)
        .accessibilityHint("查看切换前的完整记录")
    }

    private func load() async {
        guard let workspace = model.workspace, model.connected, model.hasContentWindow else { failed = true; return }
        let generation = model.generation, epoch = model.privateSnapshot.epoch, content = model.contentGeneration
        let count = pages.count
        func current() -> Bool {
            !Task.isCancelled && generation == model.generation && model.privateSnapshot.accepts(epoch) && content == model.contentGeneration
                && model.agentAccess == .ready && model.hasContentWindow && count == pages.count
                && PhoneAgentChat.history(model.snapshot, owner: owner) == segments
        }
        guard current() else { return }
        do {
            let session: String
            let before: Int
            let rows: [NativeJSON]
            let boundary: PhoneAgentChat.RetiredChat?
            if let first = pages.first, first.before > 0, let following = first.following, loaded > 0 {
                session = first.session
                let page = try await workspace.earlierAgentChat(owner: owner, session: session, before: first.before, following: following)
                before = page.start
                rows = page.messages
                boundary = nil
            } else {
                guard loaded < segments.count else { return }
                let segment = segments[segments.count - 1 - loaded]
                session = segment.id
                let detail = try await workspace.detail(session)
                guard PhoneAgentChat.owner(detail["summary"]) == owner else { throw NativeFailure.forbidden }
                before = PhoneConversation.messageWindow(detail)?.start ?? 0
                rows = detail["messages"].array
                boundary = segment
            }
            guard current() else { return }
            let messages = rows.filter { row in
                row["role"].string == "user" || (row["role"].string == "assistant"
                    && (!(row["text"].string ?? "").isEmpty || !row["attachments"].array.isEmpty))
            }
            failed = false
            if boundary != nil { loaded += 1 }
            pages.insert(Page(session: session, messages: messages, before: before,
                              following: rows.first?["id"].string, boundary: boundary), at: 0)
        } catch { if current() { failed = true } }
    }
}

/** Clearing only drops the Host-selected excerpt for the next message. The retired sessions remain readable. */
struct AgentCarryControl: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    @State private var confirm = false
    @State private var outcome: PhoneAgentWrite?
    private var held: NativePendingWrite? {
        model.pending.first {
            PhonePending.kind($0) == .agent(id: owner) && (try? NativeJSON.decode($0.body))?["clearCarryContext"].bool == true
        }
    }
    var body: some View {
        if let held {
            WriteNotice(state: .unknown, retry: { clear(held) }, held: held)
        } else if let source = PhoneAgentChat.slot(model.snapshot, owner: owner)["carryContextFrom"].string,
                  source == PhoneAgentChat.history(model.snapshot, owner: owner).last?.id {
            HStack(spacing: 8) {
                Text("下一条消息会带上近期对话的脱敏摘录。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                Spacer(minLength: 0)
                Button("清空上下文") { confirm = true }
                    .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.transportReady || !model.pending.isEmpty)
                    .confirmationDialog("新对话不带入近期消息？", isPresented: $confirm, titleVisibility: .visible) {
                        Button("清空上下文") {
                            if let write = try? PhoneAgentChat.clearCarry(model.snapshot, owner: owner) { clear(write) }
                            else { outcome = .changed }
                        }
                        Button("取消", role: .cancel) {}
                    } message: { Text("聊天记录和 Agent 的长期记忆会保留。") }
            }
            if let outcome { WriteNotice(state: outcome, reload: { self.outcome = nil; Task { await model.refresh() } }) }
        }
    }
    private func clear(_ write: NativePendingWrite) {
        let host = model.generation, window = model.privateSnapshot.epoch
        Task {
            let result = await model.writeAgent(write)
            guard model.generation == host, model.privateSnapshot.accepts(window) else { return }
            outcome = result == .unknown ? nil : result
        }
    }
}
