import LatchNativeCore
import SwiftUI

/** The index is fetched only when opened. Expanding a member is the only operation that reads its outputs. */
struct AgentRoomFilesSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @StateObject private var files = SessionFilePreview()
    let roomId: String
    let locate: (String) async -> Bool

    @State private var loading = true
    @State private var failed = false
    @State private var attachments: [PhoneRoomFiles.Attachment] = []
    @State private var sources: [PhoneRoomFiles.Source] = []
    @State private var cursor: String?
    @State private var request = 0
    @State private var refreshed = 0
    @State private var locating: String?
    @State private var locateFailed = false

    private var available: Bool {
        model.agentAccess == .ready && model.hasContentWindow && model.selectedRoomId == roomId
            && model.agentRoomSummary(roomId) != nil
    }

    var body: some View {
        NavigationStack {
            Group {
                if !available {
                    ClosedAgents()
                } else if attachments.isEmpty && sources.isEmpty && !loading {
                    if failed {
                        PhoneStateView(title: "读不到群文件", symbol: "exclamationmark.triangle",
                            action: ("重新读取", { reload() }), tone: .failure)
                    } else {
                        PhoneStateView(title: "还没有群文件", detail: "群里的附件和成员生成的文件会显示在这里。", symbol: "folder")
                    }
                } else {
                    contents
                }
            }
            .navigationTitle("群文件")
            .navigationBarTitleDisplayMode(.inline)
            .background(PhoneTheme.canvas)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                if locating != nil {
                    ProgressView("正在定位原消息…").padding(12)
                } else if locateFailed {
                    Text("暂时找不到原消息，请重新读取群文件。").font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.amber).padding(12)
                }
            }
            .task(id: request) { await readIndex() }
            .task(id: locating) {
                guard let locating, available else { return }
                let found = await locate(locating)
                guard !Task.isCancelled, available else { return }
                self.locating = nil
                locateFailed = !found
                if found { dismiss() }
            }
            .sessionFilePreview(files)
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in dismiss() }
        .onChange(of: available) { _, next in if !next { dismiss() } }
    }

    private var contents: some View {
        List {
            if !sources.isEmpty {
                Section("Agent 生成文件") {
                    ForEach(sources) { source in
                        RoomGeneratedFiles(roomId: roomId, source: source, refreshed: refreshed, files: files, showMessage: { locating = $0 })
                    }
                }
            }
            Section("群附件") {
                ForEach(attachments) { item in
                    let chip = item.chip
                    let time = item.at.map { PhoneAgentRooms.formatTimeDivider(date: $0, now: model.hostNow()) }
                    let subtitle = [chip.size, time, chip.opens ? nil : "手机暂不支持预览"].compactMap { $0 }.joined(separator: " · ")
                    RoomFileRow(name: chip.name, subtitle: subtitle, symbol: chip.icon.symbol, enabled: chip.opens,
                        open: { files.open(model, reference: chip.id, root: PreviewFiles.attachmentRoot, session: roomId) },
                        showMessage: { locating = item.messageId })
                }
                if loading {
                    PhoneInlineLoadingRow(title: "正在读取群文件…")
                } else if failed {
                    Button("列表可能已变化，重新读取群文件") { reload() }
                } else if cursor != nil {
                    Button("加载更早的附件") { request += 1 }
                } else if attachments.isEmpty {
                    Text("没有群附件").foregroundStyle(PhoneTheme.muted)
                }
            }
        }
        .disclosureGroupStyle(.automatic)
        .disabled(locating != nil)
        .scrollContentBackground(.hidden)
        .refreshable { reload() }
    }

    private func reload() {
        loading = true
        cursor = nil
        locateFailed = false
        request += 1
    }

    private func readIndex() async {
        guard available, let path = PhoneRoomFiles.path(room: roomId, before: cursor) else { return }
        let window = model.privateSnapshot.epoch
        loading = true
        let response = await model.readAgentPart(path)
        guard !Task.isCancelled, available, model.privateSnapshot.accepts(window) else { return }
        loading = false
        guard case let .ready(raw) = response, let next = PhoneRoomFiles(raw),
              cursor == nil || cursor != next.nextBefore else {
            failed = true
            return
        }
        if cursor == nil {
            refreshed += 1
            attachments = next.attachments
        } else {
            let ids = Set(attachments.map(\.id))
            attachments.append(contentsOf: next.attachments.filter { !ids.contains($0.id) })
        }
        cursor = next.nextBefore
        sources = next.sources
        failed = false
    }
}

private struct RoomGeneratedFiles: View {
    @EnvironmentObject private var model: PhoneModel
    let roomId: String
    let source: PhoneRoomFiles.Source
    let refreshed: Int
    let files: SessionFilePreview
    let showMessage: (String) -> Void
    @State private var expanded = false
    @State private var outputs: [PhoneRoomFiles.Output]?
    @State private var loadedRevision: Int?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            if let outputs, loadedRevision == refreshed {
                if outputs.isEmpty {
                    Text("没有可列出的生成文件").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
                ForEach(outputs) { output in
                    RoomFileRow(name: PhoneConversation.visible(output.path), subtitle: output.exists
                        ? (output.changedSince ? "生成后已修改 · 预览当前版本" : "预览当前版本") : "文件已删除或无法读取",
                        symbol: "doc", enabled: output.exists,
                        open: { files.open(model, reference: output.path, root: output.root, session: source.id) },
                        showMessage: output.messageId.map { messageId in { showMessage(messageId) } })
                }
            } else if failed {
                Button("读不到生成文件，重新读取") { attempt += 1 }
            } else {
                PhoneInlineLoadingRow(title: "正在读取生成文件…")
            }
        } label: {
            HStack {
                Label(PhoneConversation.visible(source.name), systemImage: "folder")
                Spacer()
                if let date = source.lastActivity {
                    Text(PhoneTime.relative(date, now: model.hostNow())).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
            .frame(minHeight: 44)
        }
        .tint(PhoneTheme.ink)
        .task(id: [String(expanded), String(attempt), String(refreshed), source.id]) {
            guard expanded, loadedRevision != refreshed, model.selectedRoomId == roomId, model.agentAccess == .ready else { return }
            let window = model.privateSnapshot.epoch
            failed = false
            let response = await model.readAgentPart(source.path)
            guard !Task.isCancelled, model.selectedRoomId == roomId, model.privateSnapshot.accepts(window) else { return }
            if case let .ready(raw) = response, let next = source.outputs(raw) {
                outputs = next
                loadedRevision = refreshed
            } else {
                failed = true
            }
        }
    }
}

private struct RoomFileRow: View {
    let name: String
    let subtitle: String
    let symbol: String
    let enabled: Bool
    let open: () -> Void
    let showMessage: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            Button(action: open) {
                HStack(spacing: 12) {
                    Image(systemName: symbol).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: name).font(PhoneTheme.row).lineLimit(2).truncationMode(.middle)
                        Text(subtitle).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(!enabled)
            .accessibilityHint(enabled ? "预览文件" : "")
            if let showMessage {
                Button(action: showMessage) {
                    Image(systemName: "text.bubble").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("定位「\(name)」的原消息")
            }
        }
        .buttonStyle(.plain)
    }
}
