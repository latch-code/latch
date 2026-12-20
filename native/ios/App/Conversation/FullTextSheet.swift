import LatchNativeCore
import SwiftUI

/** A message the window sent clipped, opened whole. */
struct PhoneFullText: Identifiable, Equatable {
    let session: String
    let messageId: String
    let fields: [NativeTranscriptPage.Field]
    var id: String { session + "\n" + messageId }

    init?(session: String, message: NativeJSON) {
        guard let messageId = message["id"].string else { return nil }
        var fields = NativeTranscriptPage.fields(of: message)
        // Subagents open in their dedicated inspector sheet rather than dumping raw JSON details.
        if case .object = message["subagent"] {
            fields.removeAll { $0 == .details }
        }
        guard !fields.isEmpty else { return nil }
        self.session = session; self.messageId = messageId; self.fields = fields
    }
}

/** Under a clipped message: the way to its whole text. */
struct ClippedMessageButton: View {
    @Environment(\.phoneModel) private var phone
    let session: String
    let message: NativeJSON
    var body: some View {
        if let request = PhoneFullText(session: session, message: message) {
            Button { phone.model?.fullText = request } label: {
                Label("显示全文", systemImage: "text.alignleft")
                    .font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
                    .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }
}

/** Under a turn's work rows: one way in per clipped tool call, or reasoning shown without a reply. */
struct ClippedWorkButtons: View {
    let session: String
    let items: [PhoneWorkItem]
    var body: some View {
        let clipped = items.flatMap(Self.messages).filter { $0["clipped"] != .null }
        ForEach(clipped, id: \.id) { ClippedMessageButton(session: session, message: $0) }
    }

    private static func messages(_ item: PhoneWorkItem) -> [NativeJSON] {
        switch item {
        case let .tool(message): [message]
        case let .run(steps): steps.flatMap(messages)
        case let .thinking(message): (message["text"].string ?? "").isEmpty ? [message] : []
        }
    }
}

/** The whole of a clipped message, read from the Host part by part as the person scrolls. Kept in memory only. */
struct FullTextSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let request: PhoneFullText
    @State private var sections: [Section] = []
    @State private var loading = false
    @State private var failed = false
    @State private var escaped = false

    struct Section: Identifiable {
        let field: NativeTranscriptPage.Field
        var pages: [String] = []
        var parts = 1
        var version: String?
        var id: String { field.rawValue }
        var done: Bool { !pages.isEmpty && pages.count >= parts }
    }

    private var more: Bool { sections.count < request.fields.count || sections.last?.done == false }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: PhoneSpace.m) {
                    ForEach(sections) { section in
                        if request.fields.count > 1 {
                            Text(Self.label(section.field)).font(PhoneTheme.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                        }
                        // Parts are cut at a length, not a paragraph: they follow each other without a gap.
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(section.pages.enumerated()), id: \.offset) { _, text in
                                ConversationText(text: text, monospaced: section.field != .text && section.field != .reasoning, size: 15)
                            }
                        }
                    }
                    if escaped { Text("含无效字符 · 按转义显示").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                    if failed {
                        Button("重试") { load() }.buttonStyle(PhoneActionStyle(.secondary))
                    } else if loading || more {
                        // Runs again for each part read while it is in view, so the next part follows without a scroll.
                        PhoneStateView.loading(fill: false)
                            .task(id: "\(sections.count):\(sections.last?.pages.count ?? 0)") { load() }
                    }
                }
                .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity, alignment: .leading)
                .padding(PhoneSpace.page)
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("全文").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
    }

    private static func label(_ field: NativeTranscriptPage.Field) -> String {
        switch field {
        case .text: "正文"
        case .reasoning: "思考"
        case .input: "输入"
        case .output: "输出"
        case .details: "详情"
        }
    }

    /** The next part of the current field, or the first part of the next one. */
    private func load() {
        guard !loading, more else { return }
        let field: NativeTranscriptPage.Field, part: Int, version: String?
        if let last = sections.last, !last.done { (field, part, version) = (last.field, last.pages.count, last.version) }
        else { (field, part, version) = (request.fields[sections.count], 0, nil) }
        loading = true; failed = false
        Task {
            do {
                // The message's place can move as earlier messages load; it is looked up for each read.
                guard model.sessionId == request.session, let index = model.absoluteIndex(of: request.messageId) else { dismiss(); return }
                let page = try await model.readFullText(index: index, messageId: request.messageId, field: field, part: part, version: version)
                // Cleared with the new part in the same update, so the spinner's next run asks for the part after it.
                loading = false
                guard let page else { dismiss(); return }
                escaped = escaped || page.escaped
                if part == 0 { sections.append(Section(field: field, pages: [page.text], parts: page.parts, version: page.version)) }
                else if sections.last?.field == field { sections[sections.count - 1].pages.append(page.text) }
            } catch {
                loading = false
                guard !(error is CancellationError) else { return }
                failed = true
                model.report(error)
            }
        }
    }
}
