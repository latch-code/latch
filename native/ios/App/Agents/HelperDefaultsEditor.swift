import LatchNativeCore
import SwiftUI

/** A versioned patch of defaults. Existing topics keep their own choices; unknown writes retain their original bytes. */
struct HelperDefaultsEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    /** Freeze the revision with the choices, even when a background profile refresh finishes while editing. */
    @State private var agent: NativeJSON
    let general: Bool
    let saved: () -> Void
    @State private var draft: PhoneHelperDraft
    @State private var write: NativePendingWrite?
    @State private var outcome: PhoneAgentWrite?
    @State private var saving = false
    @State private var active = true
    @State private var keepConsultations = false
    init(agent: NativeJSON, general: Bool = false, saved: @escaping () -> Void) {
        _agent = State(initialValue: agent); self.general = general; self.saved = saved
        _draft = State(initialValue: PhoneHelperCreate.defaults(agent, general: general))
    }
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var owner: String { agent["id"].string ?? PhoneAgents.generalId }
    private var original: String { agent["harnessId"].string ?? (general ? "standard" : "") }
    private var supportsSwitch: Bool { catalog["features"]["agentHarnessSwitch"].bool && agent["workComputer"] == .null }
    private var permissionOnly: Bool { general && !supportsSwitch }
    private var changedRunner: Bool { original != draft.harnessId }
    private var switching: Bool { changedRunner && !PhoneHelperCreate.sharesStore(catalog, from: original, to: draft.harnessId) }
    private var target: NativeJSON { model.engineInfo(draft.harnessId) }
    private var blocker: String? {
        guard switching else { return nil }
        if !supportsSwitch || target["status"].string != "ready" || target["offer"] != .null {
            return "这个运行方式暂不可用，请重新选择。"
        }
        if let session = PhoneAgentChat.session(model.snapshot, owner: owner), model.detail["summary"]["id"].string == session,
           !model.detail["queue"].array.isEmpty { return "请先处理当前聊天里的排队消息。" }
        return PhoneAgentChat.switchBlocker(model.snapshot, owner: owner)
    }
    private var canSave: Bool {
        guard !saving, !model.busy, model.canRun, model.transportReady, model.agentAccess == .ready,
              model.pending.allSatisfy({ $0.requestId == write?.requestId }) else { return false }
        if write != nil { return true }
        if changedRunner { return supportsSwitch && blocker == nil && model.canChooseBuiltinDefault(draft) }
        let baseline = PhoneHelperCreate.defaults(agent, general: general)
        let sameOptions = draft.engineOptions == baseline.engineOptions
        let changed = permissionOnly
            ? !sameOptions
            : (!sameOptions || draft.model != baseline.model || draft.defaultProjectId != baseline.defaultProjectId)
        guard changed else { return false }
        return sameOptions ? !permissionOnly : model.canChooseBuiltinDefault(draft)
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                runner.disabled(saving || write != nil)
                Group {
                    if permissionOnly {
                        HelperPermissionPicker(title: "权限档位", harness: model.engineInfo(draft.harnessId), options: $draft.engineOptions)
                    } else {
                        HelperDefaultFields(draft: $draft, catalog: catalog, permissionsTitle: switching ? "默认执行权限" : "新聊天的权限",
                                            showsProject: !general && !changedRunner, switching: switching,
                                            showsPermission: !switching || draft.harnessId != "standard" || agent["mode"].string != "chat")
                    }
                }.disabled(saving || write != nil)
                if switching, write == nil { consequences.disabled(saving) }
                else if target["level"].string == "L3" { HelperBoundaryNote() }
                if let outcome {
                    WriteNotice(state: outcome, reload: { saved(); dismiss() }, held: write, settled: {
                        guard active else { return }
                        active = false; write = nil; self.outcome = nil; saved(); dismiss()
                    })
                }
                HStack {
                    if changedRunner && write == nil {
                        Button("取消") { choose(original) }.buttonStyle(PhoneActionStyle(.quiet)).disabled(saving)
                    }
                    Spacer()
                    Button(action: save) {
                        HStack(spacing: 6) {
                            if saving { ProgressView().controlSize(.mini).tint(.white) }
                            Text(write != nil ? "重试同一请求" : switching ? "确认切换" : "保存")
                        }
                    }
                    .buttonStyle(PhoneActionStyle(.primary))
                    .disabled(!canSave)
                }
            }.padding(20).frame(maxWidth: 560).frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(supportsSwitch ? "运行方式与模型" : permissionOnly ? "新聊天的权限" : "做事方式")
        .navigationBarTitleDisplayMode(.inline).background(PhoneTheme.canvas)
        .interactiveDismissDisabled(saving || write != nil)
        .onAppear {
            active = true
            let targetId = agent["id"].string ?? PhoneAgents.generalId
            if let held = model.pending.first(where: {
                PhoneHelperCreate.isDefaultsWrite($0, agentId: targetId, general: general)
            }) {
                write = held; outcome = .unknown
                if let value = try? NativeJSON.decode(held.body) {
                    if let id = value["harnessId"].string { draft.harnessId = id }
                    if value.object["model"] != nil { draft.model = value["model"] == .null ? nil : value["model"] }
                    if value.object["engineOptions"] != nil { draft.engineOptions = value["engineOptions"].object.compactMapValues(\.string) }
                    if value.object["defaultProjectId"] != nil { draft.defaultProjectId = value["defaultProjectId"].string }
                }
            }
        }
        .onDisappear { active = false }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in active = false; agent = .null; draft = PhoneHelperDraft(harnessId: ""); write = nil; outcome = nil; dismiss() }
    }
    private var runner: some View {
        HStack(spacing: 8) {
            if supportsSwitch { Text("由谁运行").foregroundStyle(PhoneTheme.muted); Spacer(minLength: 8) }
            let label = HStack(spacing: 6) {
                EngineTile(mark: model.engineMark(draft.harnessId), size: 16)
                Text(PhoneConversation.visible(model.engineName(draft.harnessId))).lineLimit(2)
                if supportsSwitch { Image(systemName: "chevron.down").font(PhoneIcon.mark).accessibilityHidden(true) }
            }.foregroundStyle(PhoneTheme.ink)
            if supportsSwitch {
                Menu {
                    ForEach(PhoneHelperCreate.candidates(catalog).ready) { candidate in
                        Button { choose(candidate.id) } label: {
                            if draft.harnessId == candidate.id {
                                Label(PhoneConversation.visible(candidate.name), systemImage: "checkmark")
                            } else { Text(PhoneConversation.visible(candidate.name)) }
                        }
                    }
                } label: { label.frame(minHeight: 44).contentShape(Rectangle()) }
                .accessibilityLabel("由谁运行，" + PhoneConversation.visible(model.engineName(draft.harnessId)))
            } else { label }
        }.font(PhoneTheme.row)
    }
    private func choose(_ id: String) {
        guard id != draft.harnessId, !saving, write == nil else { return }
        if id == original { draft = PhoneHelperCreate.defaults(agent, general: general) }
        else if let next = try? PhoneHelperCreate.runnerDraft(catalog, agent: agent, target: id) { draft = next }
        keepConsultations = false
        outcome = nil
    }
    private var consequences: some View {
        let chat = PhoneAgentChat.slot(model.snapshot, owner: owner)
        let schedules = PhoneAgents.automations(model.snapshot, id: owner)?.filter { $0["enabled"].bool } ?? []
        let external = target["level"].string == "L3"
        let levels = ["L0", "L1", "L2", "L3"]
        let cap = catalog["unattendedMaxLevel"].string.flatMap { levels.firstIndex(of: $0) }
        let level = target["level"].string.flatMap { levels.firstIndex(of: $0) }
        return VStack(alignment: .leading, spacing: 12) {
            Text("切换至 " + PhoneConversation.visible(model.engineName(draft.harnessId)))
                .font(PhoneTheme.row.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
            Text("新 Harness 会收到这位 Agent 的指令和选入对话的记忆。")
            if chat["state"].string == "ready" || chat["carryContextFrom"] != .null {
                Text("聊天记录会保留。下一条消息会把近期对话的脱敏摘录发给新 Harness。发送前可在聊天中清空上下文。")
            }
            if !schedules.isEmpty {
                let names = schedules.prefix(2).compactMap { $0["name"].string }.map { PhoneConversation.visible($0) }.joined(separator: "、")
                let title = names + (schedules.count > 2 ? "等" : "") + "（\(schedules.count) 个定时任务）"
                if let level, let cap, level > cap {
                    Text(title + "将暂停。新 Harness 超出了后台运行等级上限。").foregroundStyle(PhoneTheme.amber)
                } else {
                    Text(title + "将改用新 Harness 运行。不兼容的模型设置将跟随 Agent。")
                }
            }
            if draft.harnessId != "standard" && target["skills"].string != "server" {
                if agent["canConsultAgents"].bool || agent["canDispatchCode"].bool {
                    Text("此运行方式不支持主动咨询或派发代码任务。")
                }
                if !agent["skills"].array.isEmpty && target["skills"] == .null { Text("已选技能会保留，暂时无法使用。") }
            }
            if external { Text("外部 CLI 以你的电脑账户运行，能读写文件和执行命令。Latch 不提供系统隔离。").foregroundStyle(PhoneTheme.amber) }
            if draft.harnessId != "standard", !target["textOnlyConsultations"].bool, agent["useOwnPermissionsForConsultations"].bool {
                Text("此运行方式无法限制为纯文字回复。切换时默认关闭按自身权限接单。")
                Toggle("保留按自身权限接单", isOn: $keepConsultations).tint(PhoneTheme.accent).foregroundStyle(PhoneTheme.ink)
            }
            if let blocker { Text(blocker).foregroundStyle(PhoneTheme.amber) }
        }
        .font(.subheadline).foregroundStyle(PhoneTheme.ink2).frame(maxWidth: .infinity, alignment: .leading)
        .padding(14).background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
    }
    private func save() {
        guard active, canSave else { return }
        do {
            if write == nil {
                if changedRunner {
                    write = try PhoneHelperCreate.changeRunner(catalog, agent: agent, draft: draft, keepConsultations: keepConsultations)
                } else {
                    write = try permissionOnly ? PhoneHelperCreate.changeGeneralPermission(catalog, general: agent, draft: draft)
                        : PhoneHelperCreate.changeDefaults(catalog, agent: agent, draft: draft, general: general)
                }
            }
        }
        catch { outcome = .refused("这些选项现在不可用，请重新载入。"); return }
        guard let write else { return }
        let current = model.generation, content = model.privateSnapshot.epoch
        saving = true
        Task {
            let result = await model.writeAgent(write)
            guard active, current == model.generation, model.privateSnapshot.accepts(content) else { return }
            saving = false; outcome = result
            if result == .done { saved(); dismiss() }
            else if result != .unknown { self.write = nil }
        }
    }
}
