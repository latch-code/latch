import LatchNativeCore
import SwiftUI

/** 我的 Agent: the list is the root; choosing an Agent opens the conversation with it, pushed on a phone and beside the list on an iPad. */
struct AgentsTabView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @State private var column = NavigationSplitViewColumn.sidebar
    @State private var selectionCoordinator = PhoneCompactListSelectionCoordinator()
    private var selection: Binding<String?> {
        Binding(
            get: { model.agentPath.first },
            set: { next in
                if next != nil { selectionCoordinator.noteSelectionActivated() }
                else { selectionCoordinator.reset() }
                model.agentPath = next.map { [$0] } ?? []
            }
        )
    }
    private struct ActiveComputerKey: Equatable {
        let host: UUID
        let transport: NativeTransportEpoch?
    }
    private var activeComputer: ActiveComputerKey? {
        guard model.tab == .agents, model.connected, model.transportReady,
              model.snapshot["catalog"]["features"]["customAgents"].bool else { return nil }
        return ActiveComputerKey(host: model.generation, transport: model.installedTransport)
    }
    var body: some View {
        NavigationSplitView(preferredCompactColumn: $column) {
            AgentList(selection: selection, selectionCoordinator: selectionCoordinator)
                .syncTabBar(hidden: false)
                .background(
                    PhoneCompactSidebarAppearanceBridge(coordinator: selectionCoordinator)
                        .frame(width: 0, height: 0)
                        .allowsHitTesting(false)
                )
        } detail: {
            if let id = model.agentPath.first {
                NavigationStack { AgentChat(id: id) }.id([model.generation.uuidString, id])
            }
            // Only a list with Agents in it asks for a choice; a list showing its own state leaves the detail empty.
            else if model.agentAccess == .ready && !PhoneAgents.entries(model.snapshot, windowOpen: model.verifiedUntil != nil).isEmpty {
                PhoneStateView(title: "选择 Agent", symbol: "person.crop.circle").background(PhoneTheme.canvas)
            } else {
                PhoneTheme.canvas.ignoresSafeArea()
            }
        }
        .onChange(of: width) { _, _ in selectionCoordinator.reset() }
        .onChange(of: model.agentPath.first, initial: true) { _, id in
            if id == nil { selectionCoordinator.reset() }
            else { selectionCoordinator.noteSelectionActivated() }
            column = id == nil ? .sidebar : .detail
        }
        .onChange(of: activeComputer, initial: true) { _, current in
            guard let current else { return }
            Task {
                guard activeComputer == current, model.agentAccess == .closed else { return }
                await model.openAgents()
            }
        }
    }
}

/** A detail a person may need, behind ⓘ. */
struct HintButton: View {
    let label: String
    let text: String
    @State private var shown = false
    var body: some View {
        Button { shown = true } label: { PhoneActionLabel(label, systemImage: "info.circle", iconOnly: true) }
            .buttonStyle(.plain).foregroundStyle(PhoneTheme.muted)
            .popover(isPresented: $shown) {
                Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).padding(14).frame(idealWidth: 280)
                    .fixedSize(horizontal: false, vertical: true).presentationCompactAdaptation(.popover)
            }
    }
}

/** A smaller data scope: what is locked, with the fine print behind ⓘ. Never an empty list. */
struct LockedAgents: View {
    var body: some View {
        PhoneStateView(title: "这台设备看不到 Agent", symbol: "lock",
            hint: "Agent 的指令、记忆和会话只对能读取全部数据的设备开放。在这台 Mac 的 设置 › 设备 里为这台设备打开「可以看项目文件」后可见。")
    }
}

/** The Host confirms an earlier write and leaves Agents out until it knows. */
struct ConfirmingAgents: View {
    var body: some View {
        PhoneStateView(title: "正在确认上一项修改", symbol: "clock", hint: "结果确认前不能读取或修改 Agent，Mac 会自己重试。")
    }
}

/** Whether a session can start on the Agent now, shown only when it cannot. */
struct Unavailable: View {
    let reason: String?
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "exclamationmark.triangle").font(.caption).imageScale(.small).foregroundStyle(PhoneTheme.amberIcon).accessibilityHidden(true)
            Text("不可用").font(.caption).foregroundStyle(PhoneTheme.amber)
            if let reason { HintButton(label: "为什么不可用", text: reason) }
        }
    }
}

private struct AgentList: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var selection: String?
    let selectionCoordinator: PhoneCompactListSelectionCoordinator
    @State private var creating = false
    @State private var reply: PhoneSourceReply.Target?
    @State private var larkInbox: (host: UUID, window: UUID, response: NativeJSON)?
    var body: some View {
        let access = model.agentAccess
        let entries = PhoneAgents.entries(model.snapshot, windowOpen: model.verifiedUntil != nil)
        let readsInbox = access == .ready && model.tab == .agents && model.connected && model.hasContentWindow
            && model.snapshot["catalog"]["features"]["larkConversations"].bool && !model.snapshot["pluginTopics"].array.isEmpty
        let inboxKeys = readsInbox ? model.snapshot["pluginTopics"].array.flatMap { [$0["sessionId"].string ?? "", $0["receivedAt"].string ?? ""] } : []
        let delegated = access == .ready ? model.delegatedAttention() : []
        let replies = access == .ready ? PhoneSourceReply.attention(model.snapshot) : []
        // A list with nothing in it draws its state in the middle of the page, not as a row under the title.
        let bare = access != .ready || (entries.isEmpty && delegated.isEmpty && model.createdHelper == nil)
        List(selection: $selection) {
            if (!model.connected && (model.hostNotice != nil || (model.offline && !bare))) || model.showsReconnectingBanner { CodeConnectionRow() }
            switch access {
            case .loading, .locked, .confirming, .closed, .hidden: EmptyView()
            case .ready:
                if let receipt = model.createdHelper {
                    if entries.contains(where: { $0.id == receipt.id }) {
                        Button { selection = receipt.id; model.createdHelper = nil } label: {
                            PhoneNavigationLabel { Text("打开新建的 Agent") }
                        }.buttonStyle(.plain).foregroundStyle(PhoneTheme.ink).plainAgentRow()
                    } else {
                        HStack {
                            Text("已创建 · 列表暂未更新").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            Spacer()
                            Button { Task { await model.refresh() } } label: { PhoneActionLabel("刷新列表", systemImage: "arrow.clockwise", iconOnly: true) }
                                .buttonStyle(.plain).foregroundStyle(PhoneTheme.ink)
                        }.plainAgentRow()
                    }
                }
                if !delegated.isEmpty || !replies.isEmpty {
                    Section {
                        ForEach(replies) { item in
                            Button { reply = item.target } label: {
                                PhoneNavigationLabel { Text("审阅回复 · " + PhoneConversation.visible(PhoneAgents.record(model.snapshot, id: item.owner)["name"].string ?? "Agent")) }
                            }.buttonStyle(.plain).plainAgentRow()
                        }
                        ForEach(delegated) { DelegatedTaskRow(task: $0).plainAgentRow() }
                    } header: {
                        Text("等你处理").font(.headline).foregroundStyle(PhoneTheme.ink).textCase(nil)
                    }.listSectionSeparator(.hidden)
                }
                let shownLarkInbox: NativeJSON? = {
                    if let larkInbox, larkInbox.host == model.generation, larkInbox.window == model.privateSnapshot.epoch {
                        return larkInbox.response
                    }
                    return model.cachedAgentPart("/link/api/lark-conversations")
                }()
                if readsInbox, let shownLarkInbox {
                    LarkConversationList(topics: PhoneSourceReply.conversations(shownLarkInbox, snapshot: model.snapshot))
                }
                if entries.isEmpty && !bare { NoAgents(creating: $creating, fill: false).plainAgentRow() }
                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                    let isSelected = entry.id == selection
                    let nextSelected = index + 1 < entries.count && entries[index + 1].id == selection
                    let hideSeparator = (isSelected || nextSelected) && selectionCoordinator.isClearingCompactSelection == false
                    AgentRow(entry: entry).tag(entry.id)
                        .tint(PhoneTheme.ink)
                        .listRowInsets(EdgeInsets(top: 14, leading: 20, bottom: 14, trailing: 20))
                        .listRowBackground(
                            PhoneListRowBackground(
                                rowIdentity: entry.id,
                                isSelected: isSelected,
                                coordinator: selectionCoordinator,
                                insets: UIEdgeInsets(top: 3, left: 8, bottom: 3, right: 8),
                                cornerRadius: 14
                            )
                        )
                        .listRowSeparator(hideSeparator ? .hidden : .visible)
                        .listRowSeparatorTint(PhoneTheme.line)
                }
            }
        }
        .listStyle(.plain)
        .tint(PhoneTheme.canvas)
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
        .overlay {
            if bare {
                switch access {
                case .loading: LoadingAgents()
                case .locked: LockedAgents()
                case .confirming: ConfirmingAgents()
                case .closed: ClosedAgents()
                case .hidden: if !model.connected { AgentsAway() }
                case .ready: NoAgents(creating: $creating, fill: true)
                }
            }
        }
        .navigationTitle("我的 Agent")
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            if access == .ready {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("新建 Agent", systemImage: "plus") { creating = true }.labelStyle(.iconOnly).disabled(!model.canRun)
                }
            }
        }
        .sheet(isPresented: $creating) {
            HelperCreateSheet { id in creating = false; selection = id; model.createdHelper = nil }.presentationCornerRadius(28)
        }
        #if LATCH_SCREENS
        .onAppear {
            if ScreensStage.scene == "agent-create" { creating = true }
            if ScreensStage.scene == "agent-source-reply" { reply = replies.first?.target }
        }
        #endif
        .sheet(item: $reply) { SourceReplySheet(target: $0) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in creating = false; reply = nil; larkInbox = nil }
        .task(id: [String(readsInbox), model.generation.uuidString, model.privateSnapshot.epoch.uuidString,
                   model.snapshot["sourceReplyRevision"].string ?? ""] + inboxKeys) {
            guard readsInbox else { larkInbox = nil; return }
            let generation = model.generation, window = model.privateSnapshot.epoch
            if larkInbox == nil, let cached = model.cachedAgentPart("/link/api/lark-conversations") {
                larkInbox = (generation, window, cached)
            }
            let next = await model.readAgentPart("/link/api/lark-conversations")
            guard !Task.isCancelled, generation == model.generation, model.privateSnapshot.accepts(window) else { return }
            if case let .ready(value) = next { larkInbox = (generation, window, value) } else if larkInbox == nil { larkInbox = nil }
        }
        .refreshable {
            if model.agentAccess == .closed && model.connected { await model.openAgents() }
            else { await model.refreshInbox() }
        }
    }
}

/** Previews are fetched only while the private Agent list is open. */
private struct LarkConversationList: View {
    @EnvironmentObject private var model: PhoneModel
    let topics: [PhoneSourceReply.Conversation]
    @State private var expanded = false
    var body: some View {
        if !topics.isEmpty {
            Section("飞书对话") {
                ForEach(expanded ? topics : Array(topics.prefix(5))) { topic in
                    Button {
                        guard model.hasContentWindow, model.agentAccess == .ready,
                              PhoneSourceReply.visibleSession(model.snapshot, session: topic.id) else { return }
                        model.agentPath = [topic.owner]
                        model.agentTopicToOpen = topic.id
                    } label: {
                        PhoneNavigationLabel {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: PhoneConversation.visible(topic.title)).lineLimit(1)
                                Text(verbatim: PhoneConversation.visible(topic.preview)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                                if topic.status != .available && topic.status != .sent {
                                    Text(topic.status.words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                                }
                            }
                        }
                    }.buttonStyle(.plain).plainAgentRow()
                }
                if topics.count > 5 {
                    Button(expanded ? "收起" : "查看其余 \(topics.count - 5) 个对话") { expanded.toggle() }.plainAgentRow()
                }
            }
        }
    }
}

struct LoadingAgents: View {
    var body: some View { PhoneStateView.loading("正在读取 Agent") }
}

/** None is built in: people make their own, here when this device may run sessions, otherwise on the Mac. */
private struct NoAgents: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var creating: Bool
    let fill: Bool
    var body: some View {
        PhoneStateView(title: "还没有 Agent", detail: model.canRun ? nil : "在 Mac 上新建", symbol: "person.crop.circle.badge.plus",
            action: model.canRun ? ("新建 Agent", { creating = true }) : nil, prominent: true, fill: fill)
    }
}

/** The Host has not told this phone about Agents and is out of reach. */
struct AgentsAway: View {
    @EnvironmentObject private var model: PhoneModel
    var body: some View {
        PhoneStateView(title: "\(model.currentComputerName) 不在线", detail: "连上后可以查看", symbol: "wifi.slash",
            action: model.offline ? ("重试", { model.retryConnection() }) : nil)
    }
}

/** Outside a content window the list is not sent; one tap opens it. A failed read says so and offers the same tap. */
struct ClosedAgents: View {
    @EnvironmentObject private var model: PhoneModel
    @AppStorage(PhoneFaceID.key) private var faceID = false
    var body: some View {
        if !model.connected {
            AgentsAway()
        } else if model.agentsReadFailed == model.generation {
            PhoneStateView(title: "没能读取 Agent", symbol: "exclamationmark.triangle", action: ("重试", { Task { await model.openAgents() } }), tone: .failure)
        } else {
            PhoneStateView(title: "Agent 已锁定", symbol: faceID ? "faceid" : "lock",
                action: (model.hasContentWindow ? "重新读取" : PhoneUnlock.reopenWords(faceID: faceID), { Task { await model.openAgents() } }), prominent: true)
        }
    }
}

extension View {
    func plainAgentRow() -> some View { tint(PhoneTheme.ink).listRowSeparator(.hidden).listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16)) }
}

private struct AgentRow: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    let entry: PhoneAgentEntry
    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            AgentFace(avatar: entry.avatar, size: 46, face: entry.face)
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 7) {
                    Text(PhoneConversation.visible(entry.name)).font(.headline)
                        .foregroundStyle(PhoneTheme.ink).lineLimit(2)
                }
                if !entry.duty.isEmpty {
                    Text(PhoneConversation.visible(entry.duty)).font(.subheadline).foregroundStyle(PhoneTheme.ink2).lineLimit(2)
                }
                metadata
            }
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
        }.contentShape(Rectangle())
    }

    private var location: (icon: String, name: String)? {
        if case let .remote(hostId, _) = entry.destination {
            let host = model.hosts.first { $0.device.hostId == hostId }
            return ("desktopcomputer", host.map(model.computerName) ?? "工作电脑 · " + String(hostId.prefix(8)))
        }
        return entry.place.map { ("folder", $0) }
    }

    @ViewBuilder private var metadata: some View {
        let place = location
        let words = liveWords
        let unavailable = !entry.available && entry.destination == .local
        if place != nil || words != nil || unavailable {
            let layout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                : AnyLayout(HStackLayout(spacing: 6))
            layout {
                if let place {
                    HStack(spacing: 4) {
                        Image(systemName: place.icon).imageScale(.small).accessibilityHidden(true)
                        Text(PhoneConversation.visible(place.name)).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("工作位置，" + PhoneConversation.visible(place.name))
                    if !typeSize.isAccessibilitySize && (words != nil || unavailable) {
                        Text("·").accessibilityHidden(true)
                    }
                }
                if let words { FaceWord(face: entry.face, words: words).layoutPriority(1) }
                else if unavailable { Unavailable(reason: entry.unavailableReason).layoutPriority(1) }
            }
            .font(.caption)
            .foregroundStyle(PhoneTheme.muted)
        }
    }

    private var liveWords: String? {
        guard model.connected else { return nil }
        if entry.face == .waiting {
            let own = model.snapshot["tasks"].array.filter { PhoneAgentChat.owner($0) == entry.id }
            if own.contains(where: { PhoneSessions.waitsOnYou($0) && ($0["pendingQuestions"].integer ?? 0) > 0 }) { return "等你回答" }
            let approvals = Set(model.snapshot["approvals"].array.compactMap { $0["sessionId"].string })
            if own.contains(where: { $0["status"].string == "waiting-approval" || approvals.contains($0["id"].string ?? "") }) { return "等你批准" }
        }
        if entry.face == .running, let task = model.snapshot["tasks"].array.first(where: { PhoneAgentChat.owner($0) == entry.id && $0["status"].string == "running" }) {
            return PhoneHelperSpeech.activity(task) ?? entry.face.words
        }
        return entry.face.words
    }
}

/** Every read state but the ready one, in the words the rest of the App uses. */
struct AgentReadState: View {
    @EnvironmentObject private var model: PhoneModel
    @AppStorage(PhoneFaceID.key) private var faceID = false
    let read: PhoneAgentRead
    let retry: () -> Void
    var body: some View {
        Group {
            switch read {
            case .loading, .ready: PhoneStateView.loading(fill: false)
            case .locked: LockedAgents()
            case .confirming: ConfirmingAgents()
            case .offline: Text("\(model.currentComputerName) 不在线，连上后可以查看").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
            case .closed:
                Button(PhoneUnlock.reopenWords(faceID: faceID)) { Task { await model.openAgents(); retry() } }
                    .buttonStyle(PhoneActionStyle(.secondary)).disabled(!model.connected || model.verifying)
            case .missing: Text("找不到这个 Agent").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
            case .failed:
                VStack(spacing: 10) {
                    Label("读取失败", systemImage: "exclamationmark.circle").font(PhoneTheme.body).foregroundStyle(PhoneTheme.red)
                    Button("重试", action: retry).buttonStyle(PhoneActionStyle(.secondary))
                }
            }
        }.frame(maxWidth: .infinity).padding(.top, 32)
    }
}

struct MemoryDraft: Identifiable, Hashable {
    let id = UUID()
    let memory: NativeJSON?
    var text: String
    static func == (a: MemoryDraft, b: MemoryDraft) -> Bool { a.id == b.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/** A write's state: refused, changed meanwhile, or unknown with a retry of the same request. */
struct WriteNotice: View {
    @EnvironmentObject private var model: PhoneModel
    let state: PhoneAgentWrite
    var retry: (() -> Void)? = nil
    var reload: (() -> Void)? = nil
    /** The unconfirmed write itself, for 核对并放下: what the Host now says is shown and the write is let go. */
    var held: NativePendingWrite? = nil
    var settled: (() -> Void)? = nil
    @State private var checked: String?
    @State private var abandoning = false
    var body: some View {
        switch state {
        case .done: EmptyView()
        case .unknown:
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label("结果未知", systemImage: "questionmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    Spacer()
                    if let held {
                        if PhoneHelperCreate.isCreation(held) {
                            Button("放弃这次创建") { abandoning = true }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                                .confirmationDialog("放下这次创建？", isPresented: $abandoning, titleVisibility: .visible) {
                                    Button("放下这次创建", role: .destructive) { settle(held, failure: "没能放下，稍后再试") }
                                } message: { Text("只在这台设备放下待确认的请求。电脑上如果已经创建，它仍会保留；再次创建会新增一个 Agent。") }
                        } else {
                            Button("核对并放下") { settle(held, failure: "没能核对，稍后再试") }
                                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                        }
                    }
                    if let retry { Button("重试同一请求", action: retry).buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.connected) }
                }
                if let checked { Text(checked).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            }
        case .changed:
            HStack {
                Label("已在别处修改", systemImage: "exclamationmark.triangle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                Spacer()
                if let reload { Button("载入最新", action: reload).buttonStyle(PhoneActionStyle(.quiet)) }
            }
        case .refused(let message):
            Label("没有保存：" + message, systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
        }
    }
    private func settle(_ write: NativePendingWrite, failure: String) {
        let current = model.generation, content = model.privateSnapshot.epoch
        Task {
            let result = await model.checkAgentWrite(write)
            guard current == model.generation, model.privateSnapshot.accepts(content) else { return }
            checked = result ?? failure
            if result != nil { settled?() }
        }
    }
}

struct MemoryEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let owner: String
    @State var draft: MemoryDraft
    let saved: () -> Void
    /** Made once, on the first 保存, so a retry is the same request. */
    @State private var write: NativePendingWrite?
    @State private var state: PhoneAgentWrite?
    @State private var saving = false
    private var text: String { draft.text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var unchanged: Bool { draft.memory.map { text == $0["content"].string } ?? false }
    var body: some View {
        // Pushed inside the profile sheet's own navigation, never a second sheet over it.
        VStack(alignment: .leading, spacing: 12) {
                LocalTextEditor(text: $draft.text, placeholder: draft.memory == nil ? "新记忆" : "修改记忆", maximumLines: 10)
                    .padding(14).frame(minHeight: 140, alignment: .topLeading)
                    .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 16))
                    .disabled(write != nil)
                if draft.text.count > PhoneMemoryWrite.maximum { Text("最多 \(PhoneMemoryWrite.maximum) 字").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                if let state { WriteNotice(state: state, retry: { save() }, reload: { saved(); dismiss() }, held: write.flatMap { held in model.pending.first { $0.requestId == held.requestId } }) }
                // In the content rather than the bar: a pushed page's bar items do not follow its state inside a sheet.
                HStack(spacing: 10) {
                    Spacer()
                    Button("取消") { dismiss() }.buttonStyle(PhoneActionStyle(.quiet)).disabled(saving)
                    Button("保存") { save() }.buttonStyle(PhoneActionStyle(.primary))
                        .disabled(saving || text.isEmpty || unchanged || draft.text.count > PhoneMemoryWrite.maximum || !model.connected)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle(draft.memory == nil ? "新记忆" : "修改记忆").navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(true)
            .background(PhoneTheme.canvas)
        .interactiveDismissDisabled(saving || state == .unknown)
        // An unconfirmed write stays with the model and is offered again on the page; the text goes with the window.
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { dismiss() } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            draft = MemoryDraft(memory: nil, text: ""); write = nil; state = nil; dismiss()
        }
    }
    private func save() {
        if write == nil {
            write = draft.memory.map { try? PhoneMemoryWrite.change(owner: owner, memory: $0, text: draft.text) } ?? (try? PhoneMemoryWrite.create(owner: owner, text: draft.text))
        }
        guard let write else { return }
        let content = model.privateSnapshot.epoch
        saving = true
        Task {
            let outcome = await model.writeAgent(write)
            guard model.privateSnapshot.accepts(content) else { return }
            saving = false
            if outcome == .done { saved(); dismiss() }
            else {
                state = outcome
                // A refusal or a change elsewhere ends this request; the text stays to try again as a new one.
                if outcome != .unknown { self.write = nil }
            }
        }
    }
}

/** Where a person would look for something not built: says so, and where it is. */
struct NotYet: View {
    let text: String
    var body: some View {
        HStack(spacing: 6) {
            Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            Text("尚未实现").font(.system(size: 11, weight: .medium)).foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 6).padding(.vertical, 2).overlay(Capsule().stroke(PhoneTheme.lineStrong))
            HintButton(label: "在哪里修改", text: "在网页或桌面端修改。")
        }.padding(.top, 8)
    }
}

struct ScheduleRow: View {
    let item: NativeJSON
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(item["name"].string ?? "定时任务").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                Spacer()
                Text(PhoneAgents.automationState(item)).font(PhoneTheme.caption)
                    .foregroundStyle(item["state"].string == "paused" ? PhoneTheme.amber : PhoneTheme.muted)
            }
            Text(([PhoneAgents.scheduleWords(item["schedule"])] + [item["lastRun"] == .null ? "还没有运行" : PhoneAgents.runWords(item["lastRun"]["state"].string)
                + (PhoneTime.parse(item["lastRun"]["at"]).map { " " + PhoneTime.relative($0) } ?? "")]).joined(separator: " · "))
                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
            if let message = item["pause"]["message"].string { Text(message).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).lineLimit(2) }
        }.padding(.vertical, 6).contentShape(Rectangle())
    }
}

struct AutomationRuns: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    let name: String
    /** A run's session is a topic of the Agent: it opens in the conversation. */
    let openTopic: (String) -> Void
    @State private var read = PhoneAgentRead.loading
    @State private var reading = UUID()
    var body: some View {
        List {
            switch read {
            case .ready(let value):
                Section("运行记录") {
                    if value["runs"].array.isEmpty { Text("还没有运行").foregroundStyle(PhoneTheme.muted) }
                    ForEach(Array(value["runs"].array.prefix(50).enumerated()), id: \.offset) { _, run in
                        let session = run["sessionId"].string.flatMap { id in model.snapshot["tasks"].array.contains { $0["id"].string == id } ? id : nil }
                        Button { if let session { openTopic(session) } } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(PhoneTime.parse(run["at"]).map { PhoneTime.message($0) } ?? "").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                                    Text(run["trigger"].string == "manual" ? "立即运行" : "按时运行").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                                Spacer()
                                Text(PhoneAgents.runWords(run["state"].string)).font(PhoneTheme.caption)
                                    .foregroundStyle(run["state"].string == "failed" ? PhoneTheme.red : ["waiting", "unknown"].contains(run["state"].string ?? "") ? PhoneTheme.amber : PhoneTheme.muted)
                                if session != nil { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true) }
                            }
                            .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).disabled(session == nil)
                    }
                }
            default: AgentReadState(read: read, retry: { reading = UUID() }).listRowBackground(Color.clear)
            }
        }
        .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
        .task(id: reading) {
            if case .ready = read {} else if let cached = model.cachedAgentPart("/link/api/automations/" + id) {
                read = .ready(cached)
            } else {
                read = .loading
            }
            let next = await model.readAutomation(id)
            if next != .loading, !Task.isCancelled { read = next }
        }
    }
}

/** 设置: what the Agent is, read-only here. */
struct AgentSettingsSection: View {
    @EnvironmentObject private var model: PhoneModel
    let detail: NativeJSON
    let general: Bool
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    var body: some View {
        let agent = detail["agent"]
        VStack(alignment: .leading, spacing: 14) {
            if !general {
                field("名称") { Text(agent["name"].string ?? "") }
                if let described = agent["description"].string, !described.isEmpty { field("说明") { Text(described) } }
                field("Harness · 模型") { Text(PhoneAgents.runsWith(catalog, agent: agent)) }
                field("工作位置") { Text(PhoneAgents.worksIn(catalog, projectId: agent["defaultProjectId"].string)) }
            }
            field("指令") {
                let text = agent["instructions"].string ?? ""
                Text(text.isEmpty ? "没有指令" : text).foregroundStyle(text.isEmpty ? PhoneTheme.muted : PhoneTheme.ink).textSelection(.disabled)
            }
            field("技能") { Text(PhoneAgents.skillWords(catalog, skills: agent["skills"])) }
            if !general { field("可以使用") { Text(PhoneAgents.toolWords(agent["tools"])) } }
            NotYet(text: general ? "修改指令" : "修改名字、职责与指令")
        }
    }
    private func field<Value: View>(_ label: String, @ViewBuilder value: () -> Value) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            value().font(.system(size: 15)).foregroundStyle(PhoneTheme.ink).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
