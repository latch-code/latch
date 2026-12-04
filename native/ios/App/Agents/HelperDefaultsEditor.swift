import LatchNativeCore
import SwiftUI

/** A versioned patch of defaults. Existing topics keep their own choices; unknown writes retain their original bytes. */
struct HelperDefaultsEditor: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let agent: NativeJSON
    let general: Bool
    let saved: () -> Void
    @State private var draft: PhoneHelperDraft
    @State private var write: NativePendingWrite?
    @State private var outcome: PhoneAgentWrite?
    @State private var saving = false
    @State private var active = true
    init(agent: NativeJSON, general: Bool = false, saved: @escaping () -> Void) {
        self.agent = agent; self.general = general; self.saved = saved
        _draft = State(initialValue: PhoneHelperCreate.defaults(agent, general: general))
    }
    private var canSave: Bool {
        guard !saving, !model.busy, model.canRun, model.agentAccess == .ready,
              model.pending.allSatisfy({ $0.requestId == write?.requestId }) else { return false }
        if write != nil { return true }
        let sameOptions = draft.engineOptions == PhoneHelperCreate.defaults(agent, general: general).engineOptions
        return sameOptions ? !general : model.canChooseBuiltinDefault(draft)
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 8) {
                    EngineTile(mark: model.engineMark(draft.harnessId), size: 16)
                    Text(model.engineName(draft.harnessId)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                }
                Group {
                    if general {
                        HelperPermissionPicker(title: "权限档位", harness: model.engineInfo(draft.harnessId), options: $draft.engineOptions)
                    } else {
                        HelperDefaultFields(draft: $draft, catalog: model.snapshot["catalog"], permissionsTitle: "新聊天的权限")
                    }
                }.disabled(saving || write != nil)
                if model.engineInfo(draft.harnessId)["level"].string == "L3" { HelperBoundaryNote() }
                if let outcome {
                    WriteNotice(state: outcome, reload: { saved(); dismiss() }, held: write, settled: {
                        guard active else { return }
                        active = false; write = nil; self.outcome = nil; saved(); dismiss()
                    })
                }
                HStack {
                    Spacer()
                    Button(write == nil ? "保存" : "重试同一请求", action: save)
                        .buttonStyle(PhoneActionStyle(.primary))
                        .disabled(!canSave)
                }
            }.padding(20).frame(maxWidth: 560).frame(maxWidth: .infinity)
        }
        .navigationTitle(general ? "新聊天的权限" : "做事方式").navigationBarTitleDisplayMode(.inline).background(PhoneTheme.canvas)
        .interactiveDismissDisabled(saving)
        .onAppear {
            active = true
            if let id = agent["id"].string, let held = model.pending.first(where: {
                guard $0.method == "PATCH", $0.path == "/link/api/custom-agents/" + id else { return false }
                return !general || (try? NativeJSON.decode($0.body))?.object["engineOptions"] != nil
            }) {
                write = held; outcome = .unknown
                if let value = try? NativeJSON.decode(held.body) {
                    // An earlier patch may belong to another settings page: keep it intact and show only fields it owns.
                    if value.object["model"] != nil { draft.model = value["model"] == .null ? nil : value["model"] }
                    if value.object["engineOptions"] != nil { draft.engineOptions = value["engineOptions"].object.compactMapValues(\.string) }
                    if value.object["defaultProjectId"] != nil { draft.defaultProjectId = value["defaultProjectId"].string }
                }
            }
        }
        .onDisappear { active = false }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in active = false; draft = PhoneHelperDraft(harnessId: ""); write = nil; outcome = nil; dismiss() }
    }
    private func save() {
        guard active, canSave else { return }
        do {
            if write == nil {
                let catalog = model.snapshot["catalog"]
                write = try general ? PhoneHelperCreate.changeGeneralPermission(catalog, general: agent, draft: draft)
                    : PhoneHelperCreate.changeDefaults(catalog, agent: agent, draft: draft)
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
