import LatchNativeCore
import SwiftUI

/** Creation is a draft until the one Create button allocates its request. A held request never takes today's defaults. */
struct HelperCreateSheet: View {
    private enum Step: Int, CaseIterable {
        case basic = 1
        case config = 2
    }

    private enum FocusField { case name }

    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let created: (String) -> Void
    @FocusState private var focusedField: FocusField?
    @State private var draft = PhoneHelperDraft(harnessId: "")
    @State private var step: Step = .basic
    @State private var harnessQuery = ""
    @State private var harnessesExpanded = false
    @State private var write: NativePendingWrite?
    @State private var outcome: PhoneAgentWrite?
    @State private var completedId: String?
    @State private var saving = false
    @State private var active = true
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var candidates: (ready: [PhoneHelperCandidate], waiting: [PhoneHelperCandidate]) { PhoneHelperCreate.candidates(catalog) }
    private var selected: PhoneHelperCandidate? { (candidates.ready + candidates.waiting).first { $0.id == draft.harnessId } }
    private var filteredReady: [PhoneHelperCandidate] {
        let query = harnessQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return candidates.ready }
        return candidates.ready.filter { candidate in
            let line = candidate.card["line"].string ?? ""
            return candidate.name.lowercased().contains(query)
                || candidate.id.lowercased().contains(query)
                || line.lowercased().contains(query)
        }
    }
    private var locked: Bool { saving || write != nil }
    private var canAdvance: Bool {
        !draft.harnessId.isEmpty && candidates.ready.contains(where: { $0.id == draft.harnessId })
    }
    private var hasName: Bool { !draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var canCreate: Bool {
        active && completedId == nil && model.canRun && model.agentAccess == .ready && !model.busy && !saving
            && model.pending.allSatisfy { $0.requestId == write?.requestId }
            && (write != nil || (model.canChooseBuiltinDefault(draft)
                && (try? PhoneHelperCreate.create(catalog, draft: draft, requestId: "helper-draft-validation")) != nil))
    }
    var body: some View {
        let canSubmit = canCreate
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    stepperBar
                    if step == .basic {
                        basicStep(canSubmit: canSubmit)
                    } else {
                        configStep(canSubmit: canSubmit)
                    }
                    if completedId != nil {
                        HStack {
                            Label("已创建 · 列表暂未更新", systemImage: "checkmark").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            Spacer()
                            Button("刷新并打开") { openCreated() }.buttonStyle(PhoneActionStyle(.secondary)).disabled(saving || !model.connected)
                        }
                        .padding(12)
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                    }
                    if let outcome {
                        WriteNotice(state: outcome, held: write, settled: {
                            guard active else { return }
                            active = false; write = nil; self.outcome = nil; dismiss()
                        })
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 14)
                .padding(.bottom, 28)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(PhoneTheme.canvas)
            .navigationTitle("新建 Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                if step == .config || write != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button { save() } label: {
                            if saving {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(write == nil ? "创建" : "重试同一请求").fontWeight(.semibold)
                            }
                        }
                        .disabled(!canSubmit)
                    }
                }
            }
        }
        .interactiveDismissDisabled(saving || write != nil)
        .onAppear {
            active = true
            restore()
            preselectFirst()
        }
        .onDisappear { active = false }
        .onChange(of: draft.name) { _, next in
            if next.contains(where: { $0.isNewline }) {
                draft.name = next.replacingOccurrences(of: "[\r\n]+", with: " ", options: .regularExpression)
            }
        }
        .onChange(of: candidates.ready.map(\.id)) { _, _ in
            preselectFirst()
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            active = false; draft = PhoneHelperDraft(harnessId: ""); step = .basic; harnessQuery = ""; write = nil; outcome = nil; completedId = nil; dismiss()
        }
        .onChange(of: model.agentAccess) { _, access in if access != .ready { dismiss() } }
    }

    private var stepperBar: some View {
        HStack(spacing: 8) {
            stepTab(.basic, number: "1", title: "基础信息", enabled: !locked)
            stepTab(.config, number: "2", title: "能力与配置", enabled: !locked && canAdvance)
        }
        .padding(4)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }

    private func stepTab(_ target: Step, number: String, title: String, enabled: Bool) -> some View {
        let activeStep = step == target
        return Button {
            guard enabled else { return }
            step = target
        } label: {
            HStack(spacing: 6) {
                Text(number)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(activeStep ? PhoneTheme.canvas : PhoneTheme.muted)
                    .frame(width: 18, height: 18)
                    .background(activeStep ? PhoneTheme.ink : PhoneTheme.bubble, in: Circle())
                Text(title)
                    .font(.subheadline.weight(activeStep ? .semibold : .medium))
                    .foregroundStyle(activeStep ? PhoneTheme.ink : PhoneTheme.muted)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .padding(.horizontal, 10)
            .background(activeStep ? PhoneTheme.raised : Color.clear, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
                    .stroke(activeStep ? PhoneTheme.line : Color.clear, lineWidth: PhoneSurface.border)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.45)
        .accessibilityAddTraits(activeStep ? .isSelected : [])
    }

    private func basicStep(canSubmit: Bool) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(alignment: .top, spacing: 12) {
                HelperAvatarPicker(avatar: $draft.avatar) {
                    ZStack(alignment: .bottomTrailing) {
                        AgentFace(avatar: .parse(draft.avatar), size: 54)
                        Image(systemName: "sparkles")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(PhoneTheme.ink2)
                            .frame(width: 20, height: 20)
                            .background(PhoneTheme.raised, in: Circle())
                            .overlay(Circle().stroke(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
                            .offset(x: 3, y: 3)
                    }
                    .padding(.top, 20)
                }
                .disabled(locked)

                VStack(alignment: .leading, spacing: 6) {
                    field("名字") {
                        TextField("给它一个名字", text: $draft.name)
                            .font(PhoneTheme.body)
                            .foregroundStyle(PhoneTheme.ink)
                            .focused($focusedField, equals: .name)
                            .submitLabel(.done)
                            .onSubmit { focusedField = nil }
                    }
                    if draft.name.utf16.count > 80 { limit("名字最多 80 字") }
                }
            }
            .disabled(locked)

            VStack(alignment: .leading, spacing: 6) {
                field("职责") { LocalTextEditor(text: $draft.description, placeholder: "一句话，例如：查资料，写成一页摘要", maximumLines: 3) }
                if draft.description.utf16.count > 200 { limit("职责最多 200 字") }
            }
            .disabled(locked)

            harnessSection

            VStack(alignment: .leading, spacing: 6) {
                field("指令（可选）") { LocalTextEditor(text: $draft.instructions, placeholder: "补充它的工作习惯、输出格式或边界要求", maximumLines: 5) }
                if draft.instructions.utf16.count > 32_000 { limit("指令最多 32000 字") }
            }
            .disabled(locked)

            if let reason = selected?.reason { limit(PhoneConversation.visible(reason)) }
            else if !hasName && write == nil {
                Text("填写名字后即可创建，或进入下一步自定义模型与权限。")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
            }

            HStack(spacing: 10) {
                Button {
                    step = .config
                } label: {
                    HStack(spacing: 4) {
                        Text("下一步 · 能力与配置")
                        Image(systemName: "chevron.forward").font(.caption.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhoneActionStyle(.secondary))
                .disabled(locked || !canAdvance)

                Button { save() } label: {
                    HStack(spacing: 6) {
                        if saving { ProgressView().controlSize(.mini).tint(.white) }
                        Text(write == nil ? "直接创建" : "重试")
                    }
                }
                .buttonStyle(PhoneActionStyle(.primary))
                .disabled(!canSubmit)
            }
            .padding(.top, 2)
        }
    }

    private var harnessSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("用哪个 Harness 运行")
                    .font(PhoneTheme.row.weight(.semibold))
                    .foregroundStyle(PhoneTheme.ink)
                Spacer(minLength: 4)
                Text(catalog["features"]["agentHarnessSwitch"].bool ? "可在运行设置中更换" : "建好后不可更换")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
            }

            if candidates.ready.count > 6 {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.footnote)
                        .foregroundStyle(PhoneTheme.muted)
                    TextField("筛选 Harness…", text: $harnessQuery)
                        .font(PhoneTheme.body)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !harnessQuery.isEmpty {
                        Button {
                            harnessQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.footnote)
                                .foregroundStyle(PhoneTheme.muted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("清除筛选")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .disabled(locked)
            }

            if candidates.ready.isEmpty {
                Text("还没有可用的帮手")
                    .font(PhoneTheme.body)
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
            } else if filteredReady.isEmpty {
                Text("没有匹配的 Harness")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
            } else {
                let searching = !harnessQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let limitCount = 4
                let overflow = !searching && filteredReady.count > limitCount
                let shownCandidates: [PhoneHelperCandidate] = {
                    guard overflow && !harnessesExpanded else { return filteredReady }
                    var slice = Array(filteredReady.prefix(limitCount))
                    if let chosen = filteredReady.first(where: { $0.id == draft.harnessId }),
                       !slice.contains(where: { $0.id == chosen.id }) {
                        slice[slice.count - 1] = chosen
                    }
                    return slice
                }()
                VStack(spacing: 8) {
                    ForEach(shownCandidates) { candidate in
                        let isSelected = draft.harnessId == candidate.id
                        Button {
                            choose(candidate.id)
                        } label: {
                            candidateRow(candidate, selected: isSelected)
                        }
                        .buttonStyle(.plain)
                        .disabled(locked)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                    }
                    if overflow {
                        Button {
                            harnessesExpanded.toggle()
                        } label: {
                            HStack(spacing: 4) {
                                Text(harnessesExpanded ? "收起列表" : "展开其余 \(filteredReady.count - shownCandidates.count) 个 Harness")
                                Image(systemName: harnessesExpanded ? "chevron.up" : "chevron.down")
                                    .font(PhoneIcon.mark)
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(PhoneTheme.ink2)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(8)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
            }

            if !candidates.waiting.isEmpty {
                DisclosureGroup("没准备好 · \(candidates.waiting.count)") {
                    VStack(spacing: 8) {
                        ForEach(candidates.waiting) { candidate in
                            candidateRow(candidate, selected: false)
                        }
                    }
                    .padding(.top, 8)
                }
                .font(PhoneTheme.caption)
                .tint(PhoneTheme.muted)
            }
        }
    }

    private func candidateRow(_ candidate: PhoneHelperCandidate, selected: Bool) -> some View {
        let detailLine = candidate.reason ?? candidate.card["line"].string
        let hasLine = !(detailLine?.isEmpty ?? true)
        let hasAbilities = candidate.reason == nil && !candidate.abilities.isEmpty
        return HStack(alignment: (hasLine || hasAbilities) ? .top : .center, spacing: 10) {
            EngineTile(mark: candidate.mark, size: 22)
                .frame(width: 34, height: 34)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
                        .stroke(selected ? PhoneTheme.lineStrong : PhoneTheme.line, lineWidth: PhoneSurface.border)
                )
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(PhoneConversation.visible(candidate.name))
                        .font(PhoneTheme.row.weight(selected ? .semibold : .medium))
                        .foregroundStyle(PhoneTheme.ink)
                        .lineLimit(1)
                    if candidate.unasked {
                        Text("不先问你")
                            .phoneMark(PhoneTheme.amber)
                    }
                    Spacer(minLength: 4)
                    if selected {
                        Image(systemName: "checkmark.circle.fill")
                            .scaledFont(16, weight: .semibold)
                            .foregroundStyle(PhoneTheme.ink)
                            .accessibilityHidden(true)
                    }
                }
                if let line = detailLine, !line.isEmpty {
                    Text(PhoneConversation.visible(line))
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if hasAbilities {
                    Text(candidate.abilities.map { HelperWords.abilities[$0] ?? $0 }.joined(separator: " · "))
                        .font(.caption2)
                        .foregroundStyle(PhoneTheme.faint)
                        .lineLimit(1)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? PhoneTheme.raised : PhoneTheme.canvas.opacity(0.65), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
                .stroke(selected ? PhoneTheme.ink : PhoneTheme.line, lineWidth: selected ? 1.25 : PhoneSurface.border)
        )
        .contentShape(Rectangle())
    }

    private func configStep(canSubmit: Bool) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                HelperAvatarPicker(avatar: $draft.avatar) {
                    AgentFace(avatar: .parse(draft.avatar), size: 44, still: true)
                }
                .disabled(locked)

                VStack(alignment: .leading, spacing: 3) {
                    let trimmedName = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    Text(trimmedName.isEmpty ? "未命名 Agent" : PhoneConversation.visible(trimmedName))
                        .font(PhoneTheme.row.weight(.semibold))
                        .foregroundStyle(trimmedName.isEmpty ? PhoneTheme.muted : PhoneTheme.ink)
                        .lineLimit(1)
                    if let selected {
                        HStack(spacing: 5) {
                            EngineTile(mark: selected.mark, size: 13)
                            Text(PhoneConversation.visible(selected.name))
                                .font(PhoneTheme.caption)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                    }
                }
                Spacer(minLength: 8)
                Button("修改基础信息") { step = .basic }
                    .buttonStyle(PhoneActionStyle(.quiet))
                    .disabled(locked)
            }
            .padding(12)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))

            VStack(alignment: .leading, spacing: 10) {
                Text("运行与权限")
                    .font(PhoneTheme.row.weight(.semibold))
                    .foregroundStyle(PhoneTheme.ink)
                HelperDefaultFields(draft: $draft, catalog: catalog)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
            }
            .disabled(locked)

            if PhoneStart.harness(catalog, draft.harnessId)["level"].string == "L3" { HelperBoundaryNote() }
            if let reason = selected?.reason { limit(PhoneConversation.visible(reason)) }
            else if !hasName && write == nil {
                Text("请返回上一步填写 Agent 名字后再创建。")
                    .font(PhoneTheme.caption)
                    .foregroundStyle(PhoneTheme.amber)
            }

            HStack(spacing: 10) {
                Button {
                    step = .basic
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.backward").font(.caption.weight(.semibold))
                        Text("上一步")
                    }
                }
                .buttonStyle(PhoneActionStyle(.secondary))
                .disabled(locked)

                Button {
                    save()
                } label: {
                    HStack(spacing: 6) {
                        if saving { ProgressView().controlSize(.mini).tint(.white) }
                        Text(write == nil ? "创建 Agent" : "重试同一请求")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhoneActionStyle(.primary))
                .disabled(!canSubmit)
            }
            .padding(.top, 2)
        }
    }

    private func limit(_ text: String) -> some View { Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
    private func field<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            value()
                .padding(12)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .accessibilityLabel(title)
        }
    }
    private func preselectFirst() {
        guard write == nil, draft.harnessId.isEmpty, let first = candidates.ready.first else { return }
        choose(first.id)
    }
    private func choose(_ id: String) {
        do {
            draft = try PhoneHelperCreate.choose(catalog, harnessId: id, agents: model.snapshot["customAgents"].array, previous: draft)
            outcome = nil
        } catch { outcome = .refused("这个帮手现在不能用。") }
    }
    private func restore() {
        guard let held = try? PhoneHelperCreate.pending(model.pending), let fields = try? NativeJSON.decode(held.body) else { return }
        var restored = PhoneHelperDraft(harnessId: fields["harnessId"].string ?? "")
        restored.name = fields["name"].string ?? ""; restored.description = fields["description"].string ?? ""
        restored.instructions = fields["instructions"].string ?? ""; restored.avatar = fields["avatar"]
        restored.model = fields["model"] == .null ? nil : fields["model"]
        restored.engineOptions = fields["engineOptions"].object.compactMapValues(\.string)
        restored.defaultProjectId = fields["defaultProjectId"].string
        draft = restored; write = held; step = .config; outcome = .unknown
    }
    private func save() {
        guard canCreate else { return }
        do { if write == nil { write = try PhoneHelperCreate.create(catalog, draft: draft) } }
        catch { outcome = .refused("检查名字、职责和所选设置后再试。"); return }
        guard let write else { return }
        let current = model.generation, content = model.privateSnapshot.epoch
        saving = true
        Task {
            let result = await model.writeAgent(write)
            guard active, current == model.generation, model.privateSnapshot.accepts(content) else { return }
            if result == .done, let receipt = model.createdHelper, receipt.requestId == write.requestId {
                if !model.snapshot["customAgents"].array.contains(where: { $0["id"].string == receipt.id }) {
                    _ = await model.refresh()
                    guard active, current == model.generation, model.privateSnapshot.accepts(content) else { return }
                }
                saving = false
                outcome = result
                if model.snapshot["customAgents"].array.contains(where: { $0["id"].string == receipt.id }) { created(receipt.id) }
                else { completedId = receipt.id }
            } else {
                saving = false
                outcome = result
                if result != .unknown { self.write = nil }
            }
        }
    }
    private func openCreated() {
        guard let id = completedId else { return }
        let current = model.generation, content = model.privateSnapshot.epoch
        saving = true
        Task {
            _ = await model.refresh()
            guard active, current == model.generation, model.privateSnapshot.accepts(content) else { return }
            saving = false
            if model.snapshot["customAgents"].array.contains(where: { $0["id"].string == id }) { created(id) }
        }
    }
}

enum HelperWords {
    static let abilities = ["files": "文件", "commands": "命令", "mcp": "MCP", "ask": "提问", "memory": "记事", "schedule": "定时"]
}

struct HelperAvatarPicker<Label: View>: View {
    @Binding var avatar: NativeJSON
    let label: () -> Label
    @State private var open = false

    init(avatar: Binding<NativeJSON>, @ViewBuilder label: @escaping () -> Label) {
        self._avatar = avatar
        self.label = label
    }

    var body: some View {
        Button { open = true } label: { label() }
            .buttonStyle(.plain)
            .accessibilityLabel("更换头像")
            .sheet(isPresented: $open) {
                HelperAvatarPickerSheet(initial: avatar, mode: .live($avatar))
            }
    }
}

extension HelperAvatarPicker where Label == AnyView {
    init(avatar: Binding<NativeJSON>) {
        self.init(avatar: avatar) {
            AnyView(PhoneActionLabel("换头像", systemImage: "sparkles", iconOnly: true).foregroundStyle(PhoneTheme.muted))
        }
    }
}

/** Full native avatar picker sheet: 32 dot-matrix icons (4 categories, spark/tint tones) and 13 colors. */
struct HelperAvatarPickerSheet: View {
    enum Mode {
        case live(Binding<NativeJSON>)
        case save(
            submit: (NativeJSON, NativePendingWrite?) async -> (outcome: PhoneAgentWrite, write: NativePendingWrite?),
            onSettled: () -> Void
        )
    }

    let initial: NativeJSON
    let mode: Mode
    @Environment(\.dismiss) private var dismiss
    @State private var current: PhoneAgentAvatar
    @State private var category: PhoneAgentMatrix.Category? = nil
    @State private var saving = false
    @State private var saveOutcome: PhoneAgentWrite?
    @State private var pendingWrite: NativePendingWrite?

    private static let hueNames: [String: String] = [
        "ink": "墨", "slate": "石板", "pine": "松", "plum": "梅", "wisteria": "藤",
        "cocoa": "可可", "sand": "沙", "moss": "苔", "mist": "雾",
        "cobalt": "钴蓝", "teal": "青瓷", "rose": "雾玫", "coral": "暖陶",
    ]

    init(initial: NativeJSON, mode: Mode) {
        self.initial = initial
        self.mode = mode
        let parsed = PhoneAgentAvatar.parse(initial)
        let resolved: PhoneAgentAvatar
        if parsed == .unknown {
            resolved = PhoneAgentAvatar(bracket: "round", eyes: "dot", hue: "ink", kind: "matrix", icon: "cat", tone: "spark")
        } else {
            let icon = parsed.icon ?? PhoneAgentMatrix.fallbackIcon(bracket: parsed.bracket, eyes: parsed.eyes)
            resolved = PhoneAgentAvatar(bracket: parsed.bracket, eyes: parsed.eyes, hue: parsed.hue, kind: "matrix", icon: icon, tone: parsed.tone)
        }
        _current = State(initialValue: resolved)
    }

    private var filteredIcons: [PhoneAgentMatrix.Spec] {
        guard let category else { return PhoneAgentMatrix.all }
        return PhoneAgentMatrix.all.filter { $0.category == category }
    }

    private var activeIconId: String {
        current.icon ?? PhoneAgentMatrix.fallbackIcon(bracket: current.bracket, eyes: current.eyes)
    }

    private var heroTitle: String {
        let hueLabel = Self.hueNames[current.hue] ?? current.hue
        let title = PhoneAgentMatrix.spec(for: activeIconId)?.title ?? activeIconId
        return "\(title) · \(hueLabel)"
    }

    private var isSaveMode: Bool {
        if case .save = mode { return true }
        return false
    }

    private var controlsLocked: Bool { saving || pendingWrite != nil }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    heroPreview
                    matrixSection
                        .disabled(controlsLocked)
                        .opacity(controlsLocked ? 0.65 : 1)
                    colorSection
                        .disabled(controlsLocked)
                        .opacity(controlsLocked ? 0.65 : 1)

                    if let saveOutcome {
                        WriteNotice(
                            state: saveOutcome,
                            retry: pendingWrite != nil ? { commitSave() } : nil,
                            reload: {
                                if case let .save(_, onSettled) = mode { onSettled() }
                                dismiss()
                            },
                            held: pendingWrite,
                            settled: {
                                pendingWrite = nil
                                self.saveOutcome = nil
                                if case let .save(_, onSettled) = mode { onSettled() }
                                dismiss()
                            }
                        )
                    }
                }
                .padding(20)
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("选择头像")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isSaveMode {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { dismiss() }.disabled(controlsLocked)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button { commitSave() } label: {
                            if saving {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(pendingWrite == nil ? "保存" : "重试").fontWeight(.semibold)
                            }
                        }
                        .disabled(saving)
                    }
                } else {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { dismiss() }.fontWeight(.semibold)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(controlsLocked)
    }

    private var heroPreview: some View {
        HStack(spacing: 14) {
            AgentFace(avatar: current, size: 56)
            VStack(alignment: .leading, spacing: 8) {
                Text(heroTitle).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                HStack(spacing: 10) {
                    AgentFace(avatar: current, size: 28, still: true)
                    AgentFace(avatar: current, size: 20, still: true)
                    AgentFace(avatar: current, size: 16, still: true)
                }
            }
            Spacer(minLength: 8)
            Button { shuffle() } label: {
                Label("随机", systemImage: "die.face.5")
            }
            .buttonStyle(PhoneChipStyle())
            .disabled(controlsLocked)
        }
        .padding(12)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }

    private var matrixSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    categoryChip(nil, title: "全部")
                    ForEach(PhoneAgentMatrix.Category.allCases) { cat in
                        categoryChip(cat, title: cat.title)
                    }
                }
            }

            let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 6)
            LazyVGrid(columns: columns, spacing: 8) {
                ForEach(filteredIcons) { spec in
                    let selected = current.kind == "matrix" && current.icon == spec.id
                    let preview = PhoneAgentAvatar(
                        bracket: current.bracket, eyes: current.eyes, hue: current.hue,
                        kind: "matrix", icon: spec.id, tone: current.tone
                    )
                    Button {
                        haptic()
                        update(preview)
                    } label: {
                        AgentFace(avatar: preview, size: 36, still: true)
                            .padding(3)
                            .background(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(selected ? PhoneTheme.ink : Color.clear, lineWidth: 2)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(spec.title)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .frame(minHeight: 168, alignment: .top)
            .animation(.easeInOut(duration: 0.14), value: current.hue)
            .animation(.easeInOut(duration: 0.14), value: current.tone)

            HStack {
                Text("着墨").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                Spacer()
                Picker("着墨方式", selection: Binding(
                    get: { current.tone },
                    set: { tone in
                        haptic()
                        update(PhoneAgentAvatar(
                            bracket: current.bracket, eyes: current.eyes, hue: current.hue,
                            kind: "matrix", icon: current.icon ?? "cat", tone: tone
                        ))
                    }
                )) {
                    Text("单点着墨").tag("spark")
                    Text("全阵着墨").tag("tint")
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 200)
            }
        }
    }

    private func categoryChip(_ value: PhoneAgentMatrix.Category?, title: String) -> some View {
        let active = category == value
        return Button {
            category = value
        } label: {
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(active ? PhoneTheme.ink : PhoneTheme.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(active ? PhoneTheme.bubble : Color.clear, in: Capsule())
                .overlay(Capsule().stroke(active ? PhoneTheme.lineStrong : PhoneTheme.line, lineWidth: PhoneSurface.border))
        }
        .buttonStyle(.plain)
    }

    private var colorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("颜色").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 7)
            LazyVGrid(columns: columns, spacing: 10) {
                ForEach(PhoneAgentAvatar.hues, id: \.self) { hue in
                    let selected = current.hue == hue
                    Button {
                        haptic()
                        update(PhoneAgentAvatar(
                            bracket: current.bracket, eyes: current.eyes, hue: hue,
                            kind: "matrix", icon: activeIconId, tone: current.tone
                        ))
                    } label: {
                        Circle()
                            .fill(PhoneTheme.agentHue(hue))
                            .frame(width: 22, height: 22)
                            .overlay(Circle().stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                            .padding(4)
                            .overlay(Circle().stroke(selected ? PhoneTheme.ink : Color.clear, lineWidth: 2))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Self.hueNames[hue] ?? hue)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
        }
    }

    private func update(_ next: PhoneAgentAvatar) {
        current = next
        if pendingWrite == nil { saveOutcome = nil }
        if case let .live(binding) = mode {
            binding.wrappedValue = next.json()
        }
    }

    private func shuffle() {
        haptic()
        let pool = filteredIcons.isEmpty ? PhoneAgentMatrix.all : filteredIcons
        let otherIcons = pool.filter { $0.id != activeIconId }
        let nextIcon = (otherIcons.isEmpty ? pool : otherIcons).randomElement()?.id ?? "cat"
        let otherHues = PhoneAgentAvatar.hues.filter { $0 != current.hue }
        let nextHue = (otherHues.isEmpty ? PhoneAgentAvatar.hues : otherHues).randomElement() ?? current.hue
        update(PhoneAgentAvatar(
            bracket: current.bracket, eyes: current.eyes, hue: nextHue,
            kind: "matrix", icon: nextIcon, tone: current.tone
        ))
    }

    private func commitSave() {
        guard case let .save(submit, _) = mode, !saving else { return }
        saving = true
        let payload = current.json()
        let retryWrite = pendingWrite
        Task {
            let result = await submit(payload, retryWrite)
            saving = false
            switch result.outcome {
            case .done:
                pendingWrite = nil
                saveOutcome = nil
                dismiss()
            case .unknown:
                pendingWrite = result.write ?? retryWrite
                saveOutcome = .unknown
            case .changed, .refused:
                pendingWrite = nil
                saveOutcome = result.outcome
            }
        }
    }

    private func haptic() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
}

/** Saved defaults use only current, declared choices. Nothing is preselected from Code's last conversation. */
struct HelperDefaultFields: View {
    @Binding var draft: PhoneHelperDraft
    let catalog: NativeJSON
    var permissionsTitle = "新聊天的权限"
    var showsProject = true
    var switching = false
    var showsPermission = true
    private var harness: NativeJSON { PhoneStart.harness(catalog, draft.harnessId) }
    private var options: [NativeJSON] {
        var offered = harness["catalogue"]["options"].array
        if let model = offered.first(where: { $0["category"].string == "model" }), let id = model["id"].string,
           let picked = draft.engineOptions[id], picked != model["currentValue"].string {
            offered = offered.filter { !["thought_level", "model_config"].contains($0["category"].string ?? "") }
                + (harness["catalogue"]["perModel"].array.first { $0["model"].string == picked }?["options"].array ?? [])
        }
        return offered.filter { ["model", "thought_level"].contains($0["category"].string ?? "") && draft.model == nil }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            row("用的模型") {
                Menu {
                    Button { draft.model = nil } label: { checked("默认", on: draft.model == nil) }
                    ForEach(PhoneHelperCreate.services(catalog, harnessId: draft.harnessId)) { item in
                        Button {
                            draft.model = .object(["providerId": .string(item.choice.providerId), "model": .string(item.choice.model)])
                            for option in harness["catalogue"]["options"].array + harness["catalogue"]["perModel"].array.flatMap({ $0["options"].array }) where ["model", "thought_level", "model_config"].contains(option["category"].string ?? "") {
                                if let id = option["id"].string { draft.engineOptions[id] = nil }
                            }
                        } label: {
                            checked(item.choice.model + " · " + item.choice.providerName + (item.experimental ? " · 实验性" : ""),
                                on: draft.model?["providerId"].string?.utf8.elementsEqual(item.choice.providerId.utf8) == true
                                    && draft.model?["model"].string?.utf8.elementsEqual(item.choice.model.utf8) == true)
                        }
                    }
                } label: { value(draft.model?["model"].string ?? "默认") }
            }
            if let chosen = draft.model, let provider = chosen["providerId"].string, let name = chosen["model"].string,
               let service = catalog["providers"].array.first(where: { $0["id"].string == provider }),
               !service["modelCapabilities"][name]["thinking"].array.isEmpty {
                row("思考") {
                    Menu {
                        Button { setEffort(nil) } label: { checked("默认", on: chosen["effort"] == .null) }
                        ForEach(service["modelCapabilities"][name]["thinking"].array.compactMap(\.string), id: \.self) { effort in
                            Button { setEffort(effort) } label: { checked(effort.capitalized, on: chosen["effort"].string == effort) }
                        }
                    } label: { value(chosen["effort"].string?.capitalized ?? "默认") }
                }
            }
            ForEach(options, id: \.id) { option in
                if let id = option["id"].string {
                    row(option["category"].string == "model" ? "自己的模型" : "思考") {
                        Menu {
                            Button {
                                if option["category"].string == "model" { selectNativeModel(nil) }
                                else { draft.engineOptions[id] = nil }
                            } label: { checked("默认", on: draft.engineOptions[id] == nil) }
                            ForEach(Array(option["options"].array.enumerated()), id: \.offset) { _, item in
                                if let raw = item["value"].string {
                                    Button {
                                        if option["category"].string == "model" {
                                            selectNativeModel(raw)
                                        } else { draft.engineOptions[id] = raw }
                                    } label: { checked(item["name"].string ?? raw, on: draft.engineOptions[id] == raw) }
                                }
                            }
                        } label: { value(draft.engineOptions[id].flatMap { selected in option["options"].array.first { $0["value"].string == selected }?["name"].string } ?? draft.engineOptions[id] ?? "默认") }
                    }
                }
            }
            if showsPermission {
                HelperPermissionPicker(title: permissionsTitle, harness: harness, options: $draft.engineOptions,
                                       defaultMode: switching ? PhoneHelperCreate.switchPermission(harness) : nil)
            }
            if showsProject {
                row("工作位置") {
                    Menu {
                        ForEach(PhoneHelperCreate.projects(catalog, harnessId: draft.harnessId)) { place in
                            Button { draft.defaultProjectId = place.id == "default" ? nil : place.id } label: {
                                checked(place.name, on: place.id == (draft.defaultProjectId ?? "default"))
                            }.disabled(place.unavailable != nil)
                        }
                    } label: { value(draft.defaultProjectId.map { id in PhoneHelperCreate.projects(catalog, harnessId: draft.harnessId).first { $0.id == id }?.name ?? "项目不可用" } ?? "家") }
                }
            }
        }
    }
    private func setEffort(_ effort: String?) {
        guard var selected = draft.model?.object else { return }
        selected["effort"] = effort.map(NativeJSON.string); draft.model = .object(selected)
    }
    private func selectNativeModel(_ value: String?) {
        if let next = try? PhoneHelperCreate.selectNativeModel(catalog, draft: draft, value: value) { draft = next }
    }
    @ViewBuilder private func checked(_ text: String, on: Bool) -> some View {
        if on { Label(PhoneConversation.visible(text), systemImage: "checkmark") }
        else { Text(PhoneConversation.visible(text)) }
    }
    private func row<Value: View>(_ title: String, @ViewBuilder content: () -> Value) -> some View {
        HStack(spacing: 12) { Text(title).foregroundStyle(PhoneTheme.muted); Spacer(minLength: 8); content() }.font(PhoneTheme.row)
    }
    private func value(_ text: String, warning: Bool = false) -> some View {
        HStack(spacing: 5) {
            Text(PhoneConversation.visible(text)).lineLimit(2)
            Image(systemName: "chevron.down").font(PhoneIcon.mark).accessibilityHidden(true)
        }
        .foregroundStyle(warning ? PhoneTheme.amber : PhoneTheme.ink)
        .frame(minWidth: 44, minHeight: 44, alignment: .trailing).contentShape(Rectangle())
    }
}

struct HelperPermissionPicker: View {
    @EnvironmentObject private var model: PhoneModel
    let title: String
    let harness: NativeJSON
    @Binding var options: [String: String]
    var defaultMode: String? = nil
    private var harnessId: String { harness["id"].string ?? "" }
    private var picked: String? { PhoneHelperCreate.selectedPermission(options, harnessId: harnessId) }
    private var current: String? { picked ?? defaultMode ?? harness["permission"]["startMode"].string }
    private var modes: [String] { PhoneHelperCreate.permissionModes(harness) }
    var body: some View {
        HStack(spacing: 12) {
            Text(title).foregroundStyle(PhoneTheme.muted)
            Spacer(minLength: 8)
            if modes.isEmpty {
                let unasked = harness["permission"]["approvals"].string == "none"
                Text(unasked ? "不先问你" : "先问你").foregroundStyle(unasked ? PhoneTheme.amber : PhoneTheme.ink)
            } else {
                Menu {
                    Button { select(nil) } label: { choice("默认", current: picked == nil) }
                    ForEach(modes, id: \.self) { mode in
                        Button { select(mode) } label: {
                            choice(name(mode), current: picked == mode, detail: tier(mode)["line"].string)
                        }.disabled(harnessId == "standard" && !model.canChooseBuiltinMode(mode))
                    }
                } label: {
                    HStack(spacing: 5) {
                        Text(PhoneConversation.visible(current.map(name) ?? "默认")).lineLimit(2)
                        Image(systemName: "chevron.down").font(PhoneIcon.mark).accessibilityHidden(true)
                    }.foregroundStyle(current.map { tier($0)["tier"].string == "never" } == true ? PhoneTheme.amber : PhoneTheme.ink)
                        .frame(minWidth: 44, minHeight: 44, alignment: .trailing).contentShape(Rectangle())
                }.accessibilityLabel("\(title) · \(current.map(name) ?? "默认")")
            }
        }.font(PhoneTheme.row)
    }
    private func tier(_ mode: String) -> NativeJSON { harness["permission"]["modeTiers"][mode] }
    private func name(_ mode: String) -> String {
        PhoneConversation.modeTitle(mode, reported: nil, tier: tier(mode))
    }
    private func select(_ mode: String?) { PhoneHelperCreate.selectPermission(mode, harnessId: harnessId, options: &options) }
    private func choice(_ name: String, current: Bool, detail: String? = nil) -> some View {
        Label {
            Text(PhoneConversation.visible(name))
            if let detail { Text(PhoneConversation.visible(detail)) }
        } icon: { if current { Image(systemName: "checkmark") } }
    }
}

struct HelperBoundaryNote: View {
    var body: some View {
        HStack(spacing: 6) {
            Text("Latch 不隔离它").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            HintButton(label: "本机能力", text: "它能读写本机文件、运行命令。家是默认工作文件夹，不是隔离；做事前的选择只决定何时问你。")
        }
    }
}
