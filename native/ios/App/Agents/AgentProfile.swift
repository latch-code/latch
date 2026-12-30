import LatchNativeCore
import SwiftUI

struct AgentProfileSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let id: String
    var initialPart: Part? = nil
    var openWorkbench: (() -> Void)? = nil
    let openTopic: (String) -> Void
    enum Part: String, CaseIterable {
        case activity = "动态", library = "资料库", memory = "记忆", runSettings = "运行设置"
    }
    @State private var part = Part.activity
    @State private var read = PhoneAgentRead.loading
    @State private var reading = UUID()
    /** The memory being written, held here with the sheet's navigation so a reread of the section never drops it. */
    @State private var editing: MemoryDraft?
    @StateObject private var files = SessionFilePreview()
    @StateObject private var settingsQueue = AgentRunSettingsQueue()
    @State private var detent = PresentationDetent.medium
    @State private var editingAvatar = false
    private var general: Bool { id == PhoneAgents.generalId }
    private var summary: NativeJSON { PhoneAgents.record(model.snapshot, id: id) }
    private var entry: PhoneAgentEntry? {
        model.agentsDashboard().workbenches[id]?.entry ?? PhoneAgents.entry(model.snapshot, id: id, windowOpen: model.verifiedUntil != nil)
    }
    private var editableAgentRecord: NativeJSON {
        if case let .ready(value) = read, value["agent"] != .null { return value["agent"] }
        return summary
    }
    var body: some View {
        NavigationStack {
            Group {
                if let entry, model.agentAccess == .ready { content(entry) }
                else if model.agentAccess == .loading { LoadingAgents() }
                else { AgentReadState(read: model.agentAccess == .locked ? .locked : model.agentAccess == .confirming ? .confirming : .closed, retry: reload) }
            }
            .background(PhoneTheme.canvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("关闭", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly) } }
            .navigationDestination(item: $editing) { draft in MemoryEditor(owner: id, draft: draft, saved: reload) }
        }
        .sessionFilePreview(files)
        .sheet(isPresented: $editingAvatar) {
            HelperAvatarPickerSheet(
                initial: editableAgentRecord["avatar"],
                mode: .save(
                    submit: { nextAvatar, existingWrite in
                        await saveAvatar(nextAvatar, existingWrite: existingWrite)
                    },
                    onSettled: { reload() }
                )
            )
        }
        .presentationDetents([.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
        // A reload keeps what is shown until the answer comes, so the memory editor pushed over it stays alive.
        .task(id: reading) {
            guard model.agentAccess == .ready, model.verifiedUntil != nil else { read = .closed; return }
            if case .ready = read {} else if PhoneAgents.validId(id), let cached = model.cachedAgentPart("/link/api/custom-agents/" + id) {
                read = .ready(cached)
            } else {
                read = .loading
            }
            let next = await model.readAgent(id)
            if next != .loading { read = next }
        }
        .task(id: [PhoneProposals.signature(model.snapshot, owner: id), model.verifiedUntil == nil ? "closed" : "open", part.rawValue]) {
            await model.loadProposals(id, includeSuggestions: part == .memory)
        }
        // What the window showed goes with it.
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { dismiss() } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            editing = nil; read = .closed
            if model.agentAccess == .ready, model.verifiedUntil != nil { reload() }
        }
        .onChange(of: model.agentAccess) { _, access in
            if access == .ready, model.verifiedUntil != nil { reload() }
            else { editing = nil; read = .closed }
        }
        // A window that closed takes what it showed and never opens again by itself (no unasked Face ID).
        .onChange(of: model.contentGeneration) { _, _ in
            let showing: Bool = { if case .ready = read { return true }; return false }()
            switch PhoneContentChange.next(windowOpen: model.verifiedUntil != nil, showing: showing) {
            case .close: read = .closed
            case .reload: reload()
            case .none: break
            }
        }
        .onAppear {
            settingsQueue.bind(owner: id)
            if let initialPart {
                part = initialPart
                if initialPart == .runSettings || initialPart == .memory { detent = .large }
            }
            #if LATCH_SCREENS
            if let staged = ScreensStage.profilePart { part = staged }
            if part == .runSettings { detent = .large }
            #endif
        }
    }
    private func reload() { reading = UUID() }
    private func content(_ entry: PhoneAgentEntry) -> some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    header(entry).id("profile-top")
                    Picker("资料页签", selection: $part) {
                        ForEach(Part.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }.pickerStyle(.segmented)
                    switch part {
                    case .activity:
                        ActivitySection(owner: id, openTopic: openTopic, openMemory: { part = .memory })
                        if model.snapshot["catalog"]["features"]["automations"].bool {
                            section("即将进行") { UpcomingSection(id: id, agent: summary, openTopic: openTopic) }
                        }
                    case .library:
                        LibrarySection(owner: id, openTopic: openTopic, openFile: {
                            let root = $0.root == PhoneActivity.attachmentRoot ? PreviewFiles.attachmentRoot : $0.root
                            files.open(model, reference: $0.reference, root: root, session: $0.sessionId)
                        })
                    case .memory:
                        detailed { MemorySection(owner: id, detail: $0, reload: reload, openTopic: openTopic, editing: $editing) }
                    case .runSettings:
                        runSettings(entry)
                    }
                }
                .padding(.horizontal, 20).padding(.bottom, 24).frame(maxWidth: 720, alignment: .leading).frame(maxWidth: .infinity)
            }.onChange(of: part) { _, nextPart in
                reader.scrollTo("profile-top", anchor: .top)
                if nextPart == .memory || nextPart == .runSettings { detent = .large }
            }
        }
    }
    @ViewBuilder private func runSettings(_ entry: PhoneAgentEntry) -> some View {
        if settingsQueue.syncing || settingsQueue.justSaved {
            HStack(spacing: 6) {
                if settingsQueue.syncing {
                    ProgressView().controlSize(.mini)
                    Text("正在保存…")
                } else {
                    Image(systemName: "checkmark").font(PhoneIcon.mark)
                    Text("已自动保存")
                }
            }
            .font(PhoneTheme.caption)
            .foregroundStyle(settingsQueue.justSaved ? PhoneTheme.ink2 : PhoneTheme.muted)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        if let outcome = settingsQueue.heldWrite != nil ? .unknown : settingsQueue.failure {
            WriteNotice(
                state: outcome,
                retry: settingsQueue.heldWrite.map { _ in { settingsQueue.retryHeld(owner: id, model: model, onSettled: reload) } },
                reload: {
                    settingsQueue.clearFailure()
                    reload()
                },
                held: settingsQueue.heldWrite,
                settled: reload
            )
        }
        if entry.destination != .local { section("工作电脑") { AgentWorkComputer(entry: entry) } }
        if entry.destination == .local, model.snapshot["catalog"]["features"]["agentHarnessSwitch"].bool {
            detailed { value in
                runnerSettings(value["agent"])
            }
        }
        if entry.destination == .local, model.snapshot["catalog"]["features"]["agentMentions"].bool {
            detailed { value in
                let agent = value["agent"]
                let engine = model.engineInfo(entry.harnessId)
                let supported = agent["mode"].string == "agent" && (entry.harnessId == "standard" || engine["skills"].string == "server")
                ConsultationPermission(owner: id, agent: agent, supported: supported,
                                       textOnly: entry.harnessId == "standard" || engine["textOnlyConsultations"].bool, external: engine["level"].string == "L3",
                                       showsCodeDispatch: PhoneAutoTeam.supportedHost(model.snapshot),
                                       supportsAutoTeam: entry.harnessId == "standard" && agent["mode"].string == "agent",
                                       settingsQueue: settingsQueue, saved: reload)
            }
        }
        section(entry.destination == .local ? "电脑" : "原电脑上的定时") {
            ComputerSection(id: id, agent: general ? .null : summary, settingsQueue: settingsQueue, onSettled: reload)
        }
        if !general, summary != .null {
            section("通知") { NotificationSection(agent: summary, settingsQueue: settingsQueue, onSettled: reload) }
        }
        section("工作位置") { Text(entry.place ?? "不带项目").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2).lineLimit(1) }
        if !general {
            section("技能与工具") {
                Text(PhoneAgentChat.kitWords(model.snapshot["catalog"], agent: editableAgentRecord)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                if entry.harnessId != "standard" {
                    Text("工具名单只对内置 Harness 生效。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
        }
    }
    @ViewBuilder private func runnerSettings(_ agent: NativeJSON) -> some View {
        let name = PhoneConversation.visible(model.engineName(agent["harnessId"].string))
        if model.canRun {
            NavigationLink { HelperDefaultsEditor(agent: agent, general: general, saved: reload) } label: {
                PhoneNavigationLabel {
                    HStack(spacing: 8) {
                        Text("运行方式与模型").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                        Spacer(minLength: 4)
                        Text(name).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(2)
                    }
                }
            }.buttonStyle(.plain).disabled(settingsQueue.syncing || settingsQueue.heldWrite != nil)
        } else {
            section("运行方式") { Text(name).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2) }
        }
    }
    private func settings(_ entry: PhoneAgentEntry) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if entry.destination == .local, model.canRun, PhoneAgentChat.owner(model.currentSummary) == id,
                   PhoneAgentChat.isCurrent(model.snapshot, task: model.currentSummary),
                   model.detail["summary"]["id"].string == model.sessionId {
                    let controls = PhoneSessionConfig.controls(model.detail, harness: model.engineInfo(model.currentSummary["harnessId"].string))
                    if !controls.isEmpty {
                        section("当前聊天") {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 12) { ConfigChips(controls: controls, chip: { AnyView($0.font(PhoneTheme.caption)) }) }
                                VStack(alignment: .leading, spacing: 12) { ConfigChips(controls: controls, chip: { AnyView($0.font(PhoneTheme.caption)) }) }
                            }
                        }
                    }
                }
                detailed { value in
                    if entry.destination == .local, model.snapshot["catalog"]["features"]["agentHarnessSwitch"].bool {
                        runnerSettings(value["agent"])
                    } else if !general, model.canRun {
                        NavigationLink { HelperDefaultsEditor(agent: value["agent"], saved: reload) } label: {
                            PhoneNavigationLabel { Text("做事方式").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink) }
                        }.buttonStyle(.plain)
                    }
                    if general && !model.snapshot["catalog"]["features"]["agentHarnessSwitch"].bool {
                        let general = value["agent"]
                        let harnessId = general["harnessId"].string ?? ""
                        let harness = model.engineInfo(harnessId)
                        section("Harness · 模型") {
                            Text(model.engineName(harnessId) + (PhoneStart.usesServices(harness) ? " · "
                                + PhoneAgents.modelName(model.snapshot["catalog"], model: general["model"]) : ""))
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                        }
                        if model.canRun, harness["id"].string == "standard", !PhoneHelperCreate.permissionModes(harness).isEmpty {
                            NavigationLink { HelperDefaultsEditor(agent: general, general: true, saved: reload) } label: {
                                PhoneNavigationLabel { Text("新聊天的权限").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink) }
                            }.buttonStyle(.plain)
                        }
                    }
                    AgentSettingsSection(detail: value, general: general)
                }
            }.padding(20).frame(maxWidth: 720, alignment: .leading).frame(maxWidth: .infinity)
        }
        .background(PhoneTheme.canvas).navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
    }
    private func header(_ entry: PhoneAgentEntry) -> some View {
        let canEditAvatar = entry.destination == .local && model.canRun && model.transportReady
            && editableAgentRecord["revision"].integer != nil
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                if canEditAvatar {
                    Button { editingAvatar = true } label: {
                        ZStack(alignment: .bottomTrailing) {
                            AgentFace(avatar: entry.avatar, size: 64, face: entry.face)
                            Image(systemName: "pencil")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(PhoneTheme.ink2)
                                .frame(width: 22, height: 22)
                                .background(PhoneTheme.raised, in: Circle())
                                .overlay(Circle().stroke(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                                .offset(x: 3, y: 3)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("更换头像")
                } else {
                    AgentFace(avatar: entry.avatar, size: 64, face: entry.face)
                }
                Spacer()
                if let openWorkbench {
                    Button {
                        openWorkbench()
                    } label: {
                        Label("打开主页", systemImage: "rectangle.grid.1x2")
                    }
                    .buttonStyle(PhoneActionStyle(.secondary, capsule: true))
                }
                NavigationLink { settings(entry) } label: {
                    PhoneActionLabel("Agent 设置", systemImage: "gearshape", iconOnly: true)
                }.buttonStyle(.plain).foregroundStyle(PhoneTheme.ink)
            }
            HStack(spacing: 6) {
                Text(entry.name).scaledFont(22, weight: .semibold, relativeTo: .title2).foregroundStyle(PhoneTheme.ink)
                if let words = entry.face.words { FaceWord(face: entry.face, words: words) }
            }
            if !entry.duty.isEmpty { Text(entry.duty).scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink2) }
            if entry.destination == .local, !entry.available { Unavailable(reason: entry.unavailableReason) }
            else if !model.connected { Label("\(model.currentComputerName) 不在线", systemImage: "wifi.slash").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
        }
    }
    private func saveAvatar(_ nextAvatar: NativeJSON, existingWrite: NativePendingWrite?) async -> (outcome: PhoneAgentWrite, write: NativePendingWrite?) {
        let host = model.generation, window = model.privateSnapshot.epoch
        let request: NativePendingWrite
        if let existingWrite {
            request = existingWrite
        } else if let created = try? PhoneHelperCreate.changeAvatar(agent: editableAgentRecord, avatar: nextAvatar) {
            request = created
        } else {
            return (.refused("当前无法保存头像，请稍后重试。"), nil)
        }
        var outcome = await model.writeAgent(request)
        guard model.generation == host, model.privateSnapshot.accepts(window) else {
            return (.refused("窗口已切换，请重试。"), nil)
        }
        // Auto-retry once on 409 revision conflict with the refreshed agent record.
        if outcome == .changed, existingWrite == nil {
            let freshRecord: NativeJSON = {
                let snapRecord = PhoneAgents.record(model.snapshot, id: id)
                return snapRecord != .null ? snapRecord : editableAgentRecord
            }()
            if let retryRequest = try? PhoneHelperCreate.changeAvatar(agent: freshRecord, avatar: nextAvatar) {
                outcome = await model.writeAgent(retryRequest)
                guard model.generation == host, model.privateSnapshot.accepts(window) else {
                    return (.refused("窗口已切换，请重试。"), nil)
                }
                if outcome == .done { reload(); return (.done, nil) }
                if outcome == .unknown { return (.unknown, retryRequest) }
                if outcome == .changed { reload() }
                return (outcome, nil)
            }
        }
        switch outcome {
        case .done:
            reload()
            return (.done, nil)
        case .unknown:
            return (.unknown, request)
        case .changed:
            reload()
            return (.changed, nil)
        case .refused:
            return (outcome, nil)
        }
    }
    private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).scaledFont(13, weight: .medium, relativeTo: .footnote).foregroundStyle(PhoneTheme.muted)
            content()
        }
    }
    @ViewBuilder private func detailed<Content: View>(@ViewBuilder _ content: (NativeJSON) -> Content) -> some View {
        switch read {
        case .ready(let value): content(value)
        default: AgentReadState(read: read, retry: reload)
        }
    }
}

/**
 * 想记住：… with 保存 and 不要. Nothing is saved until the person presses 保存 and the Host answers; a write whose result is
 * unknown keeps its request for 重试同一请求. In a conversation 保存 is the one blue action; in the profile it is not.
 */
struct ProposalRow: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let proposal: PhoneProposal
    var effect: String? = nil
    var compact = false
    var saved: (() -> Void)? = nil
    /** True while 保存 runs, false while 不要 runs. */
    @State private var working: Bool?
    @State private var failure: String?
    private var held: (write: NativePendingWrite, saving: Bool)? { PhoneProposals.held(model.pending, owner: owner, proposalId: proposal.id) }
    private var locked: Bool { !model.connected || !model.canRun || model.busy || working != nil || (!model.pending.isEmpty && held == nil) }
    var body: some View {
        if proposal.refused {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("没有记下").scaledFont(12, weight: .medium, relativeTo: .caption).foregroundStyle(PhoneTheme.red)
                Text(proposal.content).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
            }.accessibilityElement(children: .combine)
        } else { row }
    }
    private var row: some View {
        VStack(alignment: .leading, spacing: 8) {
            (compact ? Text(proposal.content) : Text("想记住：").foregroundColor(PhoneTheme.muted) + Text(proposal.content))
                .font(PhoneTheme.body).foregroundStyle(PhoneTheme.ink).textSelection(.disabled)
            // One row where the origin, the amber mark and both answers fit whole; otherwise the answers take their own row.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { origin.fixedSize(); Spacer(minLength: 4); outcome }
                VStack(alignment: .trailing, spacing: 4) {
                    HStack(spacing: 8) { origin; Spacer(minLength: 0) }
                    outcome
                }
            }
            if let held, working == nil {
                VStack(alignment: .leading, spacing: 4) {
                    Label("结果未知", systemImage: "questionmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                    HStack(spacing: 8) {
                        Button("核对并放下") { Task { if await model.checkAgentWrite(held.write) == nil { failure = "没能核对，稍后再试" } } }
                            .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.connected)
                        Button("重试同一请求") { run(held.write, saving: held.saving) }
                            .buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.connected)
                    }
                }
            }
            if let failure { Label(failure, systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red) }
        }
        .padding(12)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(proposal.state == .pending ? PhoneTheme.lineStrong : PhoneTheme.line, lineWidth: PhoneSurface.border))
        .accessibilityElement(children: .contain).accessibilityLabel("记忆提议")
    }
    private var origin: some View {
        HStack(spacing: 8) {
            Text(PhoneProposals.originWords(proposal.origin)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            if proposal.external { ExternalMark() }
            if let reason = proposal.reason { HintButton(label: "理由", text: reason) }
        }
    }
    @ViewBuilder private var outcome: some View {
        switch proposal.state {
        case .saved:
            HStack(spacing: 6) {
                Label("已保存", systemImage: "checkmark").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                if let effect { Text(effect).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            }
        case .dismissed: Text("不要了").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
        case .pending:
            HStack(spacing: 8) {
                Button { decide(saving: false) } label: { busyLabel("忽略", on: working == false) }
                    .buttonStyle(PhoneActionStyle(.quiet))
                Button { decide(saving: true) } label: { busyLabel(proposal.external ? "保存为资料" : "保存", on: working == true) }
                    .buttonStyle(PhoneActionStyle(compact ? .secondary : .primary))
            }
            // The two answers keep their words; the origin beside them gives way.
            .fixedSize(horizontal: true, vertical: false)
            .disabled(locked || held != nil)
        }
    }
    private func busyLabel(_ words: String, on: Bool) -> some View {
        ZStack { Text(words).opacity(on ? 0 : 1); if on { ProgressView().controlSize(.mini) } }
    }
    private func decide(saving: Bool) {
        guard let write = try? (saving ? PhoneProposals.save(owner: owner, proposalId: proposal.id) : PhoneProposals.dismiss(owner: owner, proposalId: proposal.id)) else { return }
        run(write, saving: saving)
    }
    private func run(_ write: NativePendingWrite, saving: Bool) {
        working = saving; failure = nil
        Task {
            let outcome = await model.writeAgent(write)
            working = nil
            switch outcome {
            case .done: if saving { saved?() }
            case .unknown: break
            case .changed: failure = "已在别处处理"
            case let .refused(message): failure = message
            }
            // The Host's state, whatever this device heard.
            if outcome != .unknown { await model.loadProposals(owner) }
        }
    }
}

/** Amber 「来自外部内容」: a tool that read outside content ran before it. */
struct ExternalMark: View {
    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "exclamationmark.triangle").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.amberIcon)
            Text("来自外部内容").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.amber)
        }
    }
}

/**
 * 记忆: pending proposals first, then what the person wrote or saved for this Agent, to add, change and delete; the last
 * edit or delete of each can be undone once, and a deleted memory's text can be cleared now.
 */
private struct MemorySection: View {
    private enum Removal {
        case delete(String)
        case forget(String, revision: Int)

        var action: String { if case .forget = self { "永久清除" } else { "删除" } }
        var consequences: String {
            if case .forget = self { "清除后无法撤销。这条记忆会从 Agent 的记忆和相关提议中移除。" }
            else { "7 天内可以撤销。已经开始的外部 Harness 会话里已发出的内容不会撤回。" }
        }
    }
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let detail: NativeJSON
    let reload: () -> Void
    let openTopic: (String) -> Void
    @Binding var editing: MemoryDraft?
    @State private var removal: Removal?
    /** The last undo, clear or delete this section sent, with what became of it. */
    @State private var step: (memoryId: String, write: NativePendingWrite, state: PhoneAgentWrite?)?
    private var memories: [NativeJSON] { detail["memories"].array }
    private var held: [NativePendingWrite] { model.pending.filter { PhonePending.kind($0) == .memory(owner: owner) } }
    private var canWrite: Bool { model.connected && model.canRun && !model.busy && step?.state != .unknown }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            let pending = PhoneProposals.pending(model.proposals[owner] ?? [])
            let automatic = model.snapshot["catalog"]["features"]["agentAutoMemory"].bool
            if automatic {
                Text(PhoneMemories.automaticHint(detail, harness: model.engineInfo(detail["agent"]["harnessId"].string)))
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            }
            if !pending.isEmpty {
                if automatic {
                    DisclosureGroup("记忆建议（\(pending.count)）") {
                        Text("这些建议还没加入记忆，可以忽略。来自外部内容的建议保存后仅作资料。")
                            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        ForEach(pending.reversed()) { ProposalRow(owner: owner, proposal: $0, compact: true, saved: reload) }
                    }.font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                } else {
                    Text("提议").scaledFont(13, weight: .medium, relativeTo: .footnote).foregroundStyle(PhoneTheme.muted)
                    ForEach(pending) { ProposalRow(owner: owner, proposal: $0, compact: true, saved: reload) }
                }
            }
            HStack(spacing: 6) {
                Text("只给这个 Agent").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                HintButton(label: "只给这个 Agent", text: automatic ? "直接说「记住…」就能保存。可以随时修改、删除，或在电脑端暂停自动记忆。" : "只有你能写或保存，只有这个 Agent 会用。")
                Spacer()
                Button { editing = MemoryDraft(memory: nil, text: "") } label: { PhoneActionLabel("添加记忆", systemImage: "plus", iconOnly: true) }
                    .buttonStyle(.plain).foregroundStyle(PhoneTheme.ink).disabled(!canWrite || !held.isEmpty)
            }
            ForEach(held.filter { $0.requestId != step?.write.requestId }, id: \.requestId) { pending in
                WriteNotice(state: .unknown, retry: { Task { if await model.writeAgent(pending) == .done { reload() } } }, held: pending)
            }
            if let step, let state = step.state { WriteNotice(state: state, retry: { send(step.memoryId, step.write) }, reload: { self.step = nil; reload() }, held: model.pending.first { $0.requestId == step.write.requestId }) }
            if memories.isEmpty { Text("还没有记忆").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity).padding(.vertical, 20) }
            ForEach(memories, id: \.id) { memory in
                memoryRow(memory)
                Divider().overlay(PhoneTheme.line)
            }
            let deleted = PhoneMemories.deleted(detail)
            if !deleted.isEmpty {
                HStack(spacing: 6) {
                    Text("已删除").scaledFont(13, weight: .medium, relativeTo: .footnote).foregroundStyle(PhoneTheme.muted)
                    HintButton(label: "清除期限", text: "7 天后或按「永久清除」后不能再撤销，记忆与它的提议里不再留这段文字；话题里的对话记录不变。")
                }.padding(.top, 8)
                ForEach(deleted.map { ($0["memoryId"].string ?? "", $0) }, id: \.0) { deletedRow($0.1) }
            }
        }
        .confirmationDialog((removal?.action ?? "删除") + "这条记忆？",
            isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }), titleVisibility: .visible, presenting: removal) { choice in
            Button(choice.action, role: .destructive) {
                guard canWrite, held.isEmpty else { return }
                switch choice {
                case let .delete(id):
                    if let write = try? PhoneMemoryWrite.remove(owner: owner, memoryId: id) { send(id, write) }
                case let .forget(id, revision):
                    if let write = try? PhoneMemories.forget(owner: owner, memoryId: id, baseRevision: revision) { send(id, write) }
                }
            }
            Button("取消", role: .cancel) {}
        } message: { choice in Text(choice.consequences) }
    }
    private func memoryRow(_ memory: NativeJSON) -> some View {
        let id = memory["id"].string ?? ""
        let edited = PhoneMemories.edited(detail, memoryId: id)
        return HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(PhoneConversation.visible(memory["content"].string ?? "")).font(PhoneTheme.body).foregroundStyle(PhoneTheme.ink).textSelection(.disabled)
                if let source = PhoneMemories.source(memory) {
                    HStack(spacing: 6) {
                        Text(source.words).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        if source.external { ExternalMark() }
                        if let topic = source.sessionId, let task = model.snapshot["tasks"].array.first(where: { $0["id"].string == topic }) {
                            Button { openTopic(topic) } label: {
                                Text(PhoneConversation.visible(task["title"].string ?? "话题")).font(PhoneTheme.caption).underline().lineLimit(1)
                            }.buttonStyle(.plain).foregroundStyle(PhoneTheme.ink2).accessibilityHint("打开话题")
                        }
                        if let at = source.at { Text(PhoneTime.relative(at, now: model.hostNow())).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                        if memory["edited"].bool { Text("已修改").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                    }
                } else {
                    Text(PhoneTime.parse(memory["updatedAt"]).map { PhoneTime.relative($0, now: model.hostNow()) } ?? "").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
            Spacer(minLength: 4)
            Menu {
                if edited, let revision = memory["revision"].integer {
                    Button("撤销修改", systemImage: "arrow.uturn.backward") {
                        if let write = try? PhoneMemories.undo(owner: owner, memoryId: id, baseRevision: Int(revision)) { send(id, write) }
                    }
                }
                Button("修改", systemImage: "pencil") { editing = MemoryDraft(memory: memory, text: memory["content"].string ?? "") }
                Button("删除", systemImage: "trash", role: .destructive) { removal = .delete(id) }
            } label: { PhoneActionLabel("记忆操作", systemImage: "ellipsis", iconOnly: true).foregroundStyle(PhoneTheme.muted) }
                .disabled(!canWrite || !held.isEmpty)
        }.padding(.vertical, 6)
    }
    private func deletedRow(_ change: NativeJSON) -> some View {
        let id = change["memoryId"].string ?? "", revision = Int(change["previous"]["revision"].integer ?? 0)
        return HStack(alignment: .top, spacing: 8) {
            Text(PhoneConversation.visible(change["previous"]["content"].string ?? "")).font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
                .strikethrough(color: PhoneTheme.faint).textSelection(.disabled).lineLimit(3)
            Spacer(minLength: 4)
            Button("撤销") { if let write = try? PhoneMemories.undo(owner: owner, memoryId: id, baseRevision: revision) { send(id, write) } }
                .buttonStyle(PhoneActionStyle(.secondary))
            Button("永久清除", role: .destructive) { removal = .forget(id, revision: revision) }
                .buttonStyle(PhoneActionStyle(.quiet))
        }
        .disabled(!canWrite || !held.isEmpty).padding(.vertical, 4)
    }
    private func send(_ memoryId: String, _ write: NativePendingWrite) {
        let host = model.generation, window = model.privateSnapshot.epoch
        step = (memoryId, write, nil)
        Task {
            let outcome = await model.writeAgent(write)
            guard model.generation == host, model.privateSnapshot.accepts(window) else { return }
            if outcome == .done { step = nil; reload() } else { step = (memoryId, write, outcome) }
        }
    }
}

/** 即将进行: this Agent's schedules, each with its plan and a switch; tapping one lists its runs. */
private struct UpcomingSection: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    let agent: NativeJSON
    let openTopic: (String) -> Void
    @State private var states: [String: PhoneAgentWrite] = [:]
    @State private var working: Set<String> = []
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let items = PhoneAgents.automations(model.snapshot, id: id, windowOpen: model.verifiedUntil != nil) {
                if items.isEmpty { Text("没有定时任务").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted) }
                ForEach(items, id: \.id) { item in row(item); Divider().overlay(PhoneTheme.line) }
            } else if !model.connected {
                Text("\(model.currentComputerName) 不在线，连上后可以查看").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted)
            } else { ConfirmingAgents() }
            NotYet(text: "修改与手动新建定时任务")
        }
    }
    private func row(_ item: NativeJSON) -> some View {
        let automationId = item.id
        let held = PhoneScheduleWrite.held(model.pending, automationId: automationId)
        let block = PhoneScheduleWrite.blocker(agent: agent, connected: model.connected, canRun: model.canRun)
        let on = item["enabled"].bool
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                NavigationLink { AutomationRuns(id: automationId, name: item["name"].string ?? "定时任务", openTopic: openTopic) } label: { ScheduleRow(item: item) }
                    .buttonStyle(.plain)
                if working.contains(automationId) { ProgressView().controlSize(.small) }
                Toggle(item["name"].string.map { $0 + " 开启" } ?? "开启", isOn: Binding(get: { on }, set: { flip(item, to: $0) }))
                    .labelsHidden().tint(PhoneTheme.accent)
                    .disabled(working.contains(automationId) || held != nil || model.busy || !model.connected || !model.canRun
                        || (!model.pending.isEmpty && held == nil) || (!on && block != nil))
            }
            if !on, let block, model.connected, model.canRun { Text(block).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(2) }
            if let held, !working.contains(automationId) {
                WriteNotice(state: .unknown, retry: { send(automationId, held) }, held: held)
            } else if let state = states[automationId] {
                WriteNotice(state: state, reload: { states[automationId] = nil; Task { await model.refresh() } })
            }
        }
    }
    private func flip(_ item: NativeJSON, to on: Bool) {
        guard let write = try? PhoneScheduleWrite.enabled(item, on: on) else { return }
        send(item.id, write)
    }
    private func send(_ automationId: String, _ write: NativePendingWrite) {
        working.insert(automationId); states[automationId] = nil
        Task {
            let outcome = await model.writeAgent(write)
            working.remove(automationId)
            // Unknown stays with the model's pending write, which the row offers again.
            if outcome != .done && outcome != .unknown { states[automationId] = outcome }
        }
    }
}


private struct ConsultationPermission: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let agent: NativeJSON
    let supported: Bool
    let textOnly: Bool
    let external: Bool
    let showsCodeDispatch: Bool
    let supportsAutoTeam: Bool
    @ObservedObject var settingsQueue: AgentRunSettingsQueue
    let saved: () -> Void
    private var on: Bool { settingsQueue.bool("canConsultAgents", fallback: agent["canConsultAgents"].bool) }
    private var localOn: Bool { settingsQueue.bool("canConsultLocalAgents", fallback: agent["canConsultLocalAgents"].bool) }
    private var ownPermissionsOn: Bool {
        settingsQueue.bool("useOwnPermissionsForConsultations", fallback: agent["useOwnPermissionsForConsultations"].bool)
    }
    private var dispatchCodeOn: Bool { settingsQueue.bool("canDispatchCode", fallback: agent["canDispatchCode"].bool) }
    private var externalReadOn: Bool {
        settingsQueue.bool("canReadProjectSessionsExternally", fallback: agent["canReadProjectSessionsExternally"].bool)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if supported || on {
                Toggle("允许主动联系其他 Agent", isOn: Binding(get: { on }, set: setPermission))
                    .tint(PhoneTheme.accent)
                    .font(.body.weight(.medium))
                    .disabled(locked)
                if supported && !legacy {
                    HintLine(words: "可同时咨询多位 Agent",
                             text: "你直接发消息时，它可以联系其他本机 Agent。对方使用自己的模型和接单权限，会增加用量。")
                } else {
                    reason(supported ? "当前沿用之前授权的联系范围。扩大后，它也可以联系按自身权限接单的本机 Agent。"
                                     : "当前运行方式不支持主动联系其他 Agent。")
                }
                if legacy && supported {
                    Button("允许联系其他本机 Agent") { setPermission(true) }.buttonStyle(PhoneActionStyle(.secondary)).disabled(locked)
                }
            }
            Toggle("允许按自身权限接单", isOn: Binding(get: { ownPermissionsOn },
                                             set: { write(["useOwnPermissionsForConsultations": .bool($0)]) }))
                .tint(PhoneTheme.accent)
                .font(.body.weight(.medium)).disabled(locked)
            if textOnly && !external { HintLine(words: "默认只回复文字", text: receiveDetail) } else { reason(receiveDetail) }
            if showsCodeDispatch && (supported || dispatchCodeOn) {
                Toggle("允许派出代码会话", isOn: Binding(get: { dispatchCodeOn },
                                             set: { write(["canDispatchCode": .bool($0)]) }))
                    .tint(PhoneTheme.accent)
                    .font(.body.weight(.medium)).disabled(locked)
                HintLine(words: supportsAutoTeam ? "发送时可单独授权自动组队" : "按派发设置执行",
                         text: "你直接发消息时，Agent 可以在已保存项目中派发代码任务，会增加模型用量。" +
                            (model.snapshot["catalog"]["features"]["agentBatches"].bool
                                ? "同项目、同配置的独立工作树可按派发偏好自动启动。咨询和代码一起派发时，需确认这次分工。" : ""))
            }
            if supported || externalReadOn {
                Toggle("允许外部消息查询项目会话", isOn: Binding(get: { externalReadOn },
                                                   set: { write(["canReadProjectSessionsExternally": .bool($0)]) }))
                    .tint(PhoneTheme.accent)
                    .font(.body.weight(.medium)).disabled(locked)
                HintLine(words: "仅返回只读状态与摘要，不含源码与密钥",
                         text: "开启后，从飞书等外部消息触发这位 Agent 时，可只读查询已保存项目下的代码会话状态、分支与简短摘要；不含源码全文与密钥。")
            }
        }
    }
    /** What an account's own permissions mean, or why a switch cannot be used, stays in view. */
    private func reason(_ text: String) -> some View { Text(text).font(.caption).foregroundStyle(PhoneTheme.muted) }
    private var receiveDetail: String {
        if !textOnly { return "这个 Harness 无法保证只回复文字。开启后，它可以接收委托，以你的电脑账户运行并使用聊天中允许的工具。" }
        return external ? "这个 Harness 以你的电脑账户运行。默认只回复文字，开启后可使用聊天中允许的工具。"
                        : "默认只回复文字。开启后，这位 Agent 接到委托时可以使用自己聊天中的工具和权限。"
    }
    private var legacy: Bool { on && !localOn }
    private var locked: Bool {
        !model.canRun || !model.transportReady || !model.pending.isEmpty || settingsQueue.heldWrite != nil || agent["revision"].integer == nil
    }
    private func setPermission(_ enabled: Bool) {
        guard !enabled || supported else { return }
        var fields: [String: NativeJSON] = ["canConsultAgents": .bool(enabled)]
        if enabled { fields["canConsultLocalAgents"] = .bool(true) }
        write(fields)
    }
    private func write(_ fields: [String: NativeJSON]) {
        guard !locked else { return }
        settingsQueue.enqueue(owner: owner, fields: fields, model: model, onSettled: saved)
    }
}
