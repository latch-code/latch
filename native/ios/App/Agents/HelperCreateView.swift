import LatchNativeCore
import SwiftUI

/** Creation is a draft until the one Create button allocates its request. A held request never takes today's defaults. */
struct HelperCreateSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let created: (String) -> Void
    @State private var draft = PhoneHelperDraft(harnessId: "")
    @State private var choosing = true
    @State private var write: NativePendingWrite?
    @State private var outcome: PhoneAgentWrite?
    @State private var completedId: String?
    @State private var saving = false
    @State private var active = true
    @State private var words = false
    @State private var more = false
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var candidates: (ready: [PhoneHelperCandidate], waiting: [PhoneHelperCandidate]) { PhoneHelperCreate.candidates(catalog) }
    private var selected: PhoneHelperCandidate? { (candidates.ready + candidates.waiting).first { $0.id == draft.harnessId } }
    private var locked: Bool { saving || write != nil }
    private var canCreate: Bool {
        active && completedId == nil && model.canRun && model.agentAccess == .ready && !model.busy && !saving
            && model.pending.allSatisfy { $0.requestId == write?.requestId }
            && (write != nil || (model.canChooseBuiltinDefault(draft)
                && (try? PhoneHelperCreate.create(catalog, draft: draft, requestId: "helper-draft-validation")) != nil))
    }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    field("名字") { LocalTextEditor(text: $draft.name, placeholder: "给它一个名字", maximumLines: 1) }.disabled(locked)
                    if draft.name.utf16.count > 80 { limit("名字最多 80 字") }
                    field("职责") { LocalTextEditor(text: $draft.description, placeholder: "一句话，例如：查资料，写成一页摘要", maximumLines: 3) }.disabled(locked)
                    if draft.description.utf16.count > 200 { limit("职责最多 200 字") }
                    if choosing { candidateList } else { identity }
                    if completedId != nil {
                        HStack {
                            Label("已创建 · 列表暂未更新", systemImage: "checkmark").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            Spacer()
                            Button("刷新并打开") { openCreated() }.buttonStyle(PhoneActionStyle(.secondary)).disabled(saving || !model.connected)
                        }
                    }
                    if let outcome {
                        WriteNotice(state: outcome, held: write, settled: {
                            guard active else { return }
                            active = false; write = nil; self.outcome = nil; dismiss()
                        })
                    }
                }.padding(20).frame(maxWidth: 560).frame(maxWidth: .infinity)
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("新建 Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                if !choosing {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(write == nil ? "创建" : "重试同一请求") { save() }.fontWeight(.semibold).disabled(!canCreate)
                    }
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .onAppear { active = true; restore() }
        .onDisappear { active = false }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            active = false; draft = PhoneHelperDraft(harnessId: ""); write = nil; outcome = nil; completedId = nil; dismiss()
        }
        .onChange(of: model.agentAccess) { _, access in if access != .ready { dismiss() } }
    }
    private var candidateList: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("选择执行方").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
            VStack(spacing: 0) {
                ForEach(Array(candidates.ready.enumerated()), id: \.element.id) { index, candidate in
                    if index > 0 { Divider().padding(.leading, 68) }
                    Button { choose(candidate.id) } label: {
                        PhoneNavigationLabel { candidateRow(candidate) }.padding(.trailing, 14)
                    }.buttonStyle(.plain)
                }
            }.background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 18))
            if candidates.ready.isEmpty { Text("还没有可用的帮手").font(PhoneTheme.body).foregroundStyle(PhoneTheme.muted) }
            if !candidates.waiting.isEmpty {
                DisclosureGroup("没准备好 · \(candidates.waiting.count)") {
                    ForEach(candidates.waiting) { candidate in candidateRow(candidate) }
                }.font(PhoneTheme.caption).tint(PhoneTheme.muted)
            }
        }
    }
    private func candidateRow(_ candidate: PhoneHelperCandidate) -> some View {
        HStack(alignment: .top, spacing: 12) {
            AgentFace(avatar: .parse(PhoneHelperCreate.firstFace(candidate.card, agents: model.snapshot["customAgents"].array)), size: 40)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(PhoneConversation.visible(candidate.name)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                    EngineTile(mark: candidate.mark, size: 14)
                    Spacer(minLength: 0)
                }
                if let line = candidate.reason ?? candidate.card["line"].string, !line.isEmpty {
                    Text(PhoneConversation.visible(line)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
                if candidate.reason == nil {
                    Text(candidate.abilities.map { HelperWords.abilities[$0] ?? $0 }.joined(separator: " · "))
                        .font(.system(size: 12)).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
                    if candidate.unasked { Text("不先问你").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                }
            }
        }.padding(14).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
    private var identity: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 12) {
                HelperAvatarPicker(avatar: $draft.avatar) {
                    AgentFace(avatar: .parse(draft.avatar), size: 52)
                }
                .disabled(locked)
                VStack(alignment: .leading, spacing: 4) {
                    Text(PhoneConversation.visible(selected?.name ?? draft.harnessId)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                    Button("换一个") { choosing = true }.buttonStyle(PhoneActionStyle(.quiet)).disabled(locked)
                }
                Spacer()
                HelperAvatarPicker(avatar: $draft.avatar).disabled(locked)
            }
            DisclosureGroup("多说几句", isExpanded: $words) {
                field("指令") { LocalTextEditor(text: $draft.instructions, placeholder: "怎么做，哪些事需要留意", maximumLines: 10) }.padding(.top, 10)
                if draft.instructions.utf16.count > 32_000 { limit("指令最多 32000 字") }
            }.font(PhoneTheme.row).tint(PhoneTheme.muted)
            DisclosureGroup("更多", isExpanded: $more) {
                HelperDefaultFields(draft: $draft, catalog: catalog).padding(.top, 12)
            }.font(PhoneTheme.row).tint(PhoneTheme.muted)
            if PhoneStart.harness(catalog, draft.harnessId)["level"].string == "L3" { HelperBoundaryNote() }
            if let reason = selected?.reason { limit(PhoneConversation.visible(reason)) }
        }.disabled(locked)
    }
    private func limit(_ text: String) -> some View { Text(text).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
    private func field<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
            value().padding(12).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12)).accessibilityLabel(title)
        }
    }
    private func choose(_ id: String) {
        do {
            draft = try PhoneHelperCreate.choose(catalog, harnessId: id, agents: model.snapshot["customAgents"].array, previous: draft)
            choosing = false; outcome = nil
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
        draft = restored; write = held; choosing = false; outcome = .unknown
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
            saving = false; outcome = result
            if result == .done, let receipt = model.createdHelper, receipt.requestId == write.requestId {
                if model.snapshot["customAgents"].array.contains(where: { $0["id"].string == receipt.id }) { created(receipt.id) }
                else { completedId = receipt.id }
            }
            else if result != .unknown { self.write = nil }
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

/** Full native avatar picker sheet: 32 dot-matrix icons (4 categories, spark/tint tones), classic bracket faces, and 13 colors. */
struct HelperAvatarPickerSheet: View {
    enum Mode {
        case live(Binding<NativeJSON>)
        case save((NativeJSON) async -> String?)
    }

    let initial: NativeJSON
    let mode: Mode
    @Environment(\.dismiss) private var dismiss
    @State private var current: PhoneAgentAvatar
    @State private var tab: Tab
    @State private var category: PhoneAgentMatrix.Category? = nil
    @State private var saving = false
    @State private var failure: String?

    enum Tab: String, CaseIterable {
        case matrix = "点阵"
        case classic = "经典小脸"
    }

    private static let hueNames: [String: String] = [
        "ink": "墨", "slate": "石板", "pine": "松", "plum": "梅", "wisteria": "藤",
        "cocoa": "可可", "sand": "沙", "moss": "苔", "mist": "雾",
        "cobalt": "钴蓝", "teal": "青瓷", "rose": "雾玫", "coral": "暖陶",
    ]
    private static let bracketNames: [(String, String)] = [
        ("round", "圆括号"), ("curly", "花括号"), ("square", "方括号"), ("angle", "尖括号"),
    ]
    private static let eyeNames: [(String, String)] = [
        ("dot", "圆点"), ("arc", "弯弯"), ("oval", "椭圆"), ("sleepy", "困困"),
    ]

    init(initial: NativeJSON, mode: Mode) {
        self.initial = initial
        self.mode = mode
        let parsed = PhoneAgentAvatar.parse(initial)
        let resolved = parsed == .unknown
            ? PhoneAgentAvatar(bracket: "round", eyes: "dot", hue: "ink", kind: "matrix", icon: "cat", tone: "spark")
            : parsed
        _current = State(initialValue: resolved)
        _tab = State(initialValue: resolved.kind == "matrix" ? .matrix : .classic)
    }

    private var filteredIcons: [PhoneAgentMatrix.Spec] {
        guard let category else { return PhoneAgentMatrix.all }
        return PhoneAgentMatrix.all.filter { $0.category == category }
    }

    private var heroTitle: String {
        let hueLabel = Self.hueNames[current.hue] ?? current.hue
        if current.kind == "matrix", let icon = current.icon, let spec = PhoneAgentMatrix.spec(for: icon) {
            return "\(spec.title) · \(hueLabel)"
        }
        let bName = Self.bracketNames.first(where: { $0.0 == current.bracket })?.1 ?? current.bracket
        return "\(bName) · \(hueLabel)"
    }

    private var isSaveMode: Bool {
        if case .save = mode { return true }
        return false
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    heroPreview
                    Picker("头像风格", selection: $tab) {
                        ForEach(Tab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: tab) { _, next in
                        if next == .matrix && current.kind != "matrix" {
                            update(PhoneAgentAvatar(
                                bracket: current.bracket, eyes: current.eyes, hue: current.hue,
                                kind: "matrix", icon: current.icon ?? "cat", tone: current.tone
                            ))
                        } else if next == .classic && current.kind != "face" {
                            update(PhoneAgentAvatar(
                                bracket: current.bracket, eyes: current.eyes, hue: current.hue,
                                kind: "face", icon: nil, tone: current.tone
                            ))
                        }
                    }

                    if tab == .matrix {
                        matrixSection
                    } else {
                        classicSection
                    }

                    colorSection

                    if let failure {
                        Text(failure).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                    }
                }
                .padding(20)
            }
            .background(PhoneTheme.canvas)
            .navigationTitle("选择头像")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(isSaveMode ? "取消" : "完成") { dismiss() }.disabled(saving)
                }
                if isSaveMode {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") { commitSave() }
                            .fontWeight(.semibold)
                            .disabled(saving)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(saving)
    }

    private var heroPreview: some View {
        HStack(spacing: 14) {
            AgentFace(avatar: current, size: 56)
            VStack(alignment: .leading, spacing: 8) {
                Text(heroTitle).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                HStack(spacing: 10) {
                    AgentFace(avatar: current, size: 28)
                    AgentFace(avatar: current, size: 20)
                    AgentFace(avatar: current, size: 16)
                }
            }
            Spacer(minLength: 8)
            Button { shuffle() } label: {
                Label("随机", systemImage: "die.face.5")
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(PhoneTheme.raised, in: Capsule())
                    .overlay(Capsule().stroke(PhoneTheme.line, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .foregroundStyle(PhoneTheme.ink2)
            .disabled(saving)
        }
        .padding(12)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(PhoneTheme.line, lineWidth: 0.75))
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
                        AgentFace(avatar: preview, size: 36)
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
                .overlay(Capsule().stroke(active ? PhoneTheme.lineStrong : PhoneTheme.line, lineWidth: 0.75))
        }
        .buttonStyle(.plain)
    }

    private var classicSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("括号").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                HStack(spacing: 10) {
                    ForEach(Self.bracketNames, id: \.0) { key, name in
                        let selected = current.kind == "face" && current.bracket == key
                        let preview = PhoneAgentAvatar(bracket: key, eyes: current.eyes, hue: current.hue, kind: "face")
                        Button {
                            haptic()
                            update(preview)
                        } label: {
                            AgentFace(avatar: preview, size: 40)
                                .padding(3)
                                .background(
                                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                                        .stroke(selected ? PhoneTheme.ink : Color.clear, lineWidth: 2)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(name)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text("眼睛").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                HStack(spacing: 10) {
                    ForEach(Self.eyeNames, id: \.0) { key, name in
                        let selected = current.kind == "face" && current.eyes == key
                        let preview = PhoneAgentAvatar(bracket: current.bracket, eyes: key, hue: current.hue, kind: "face")
                        Button {
                            haptic()
                            update(preview)
                        } label: {
                            AgentFace(avatar: preview, size: 40)
                                .padding(3)
                                .background(
                                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                                        .stroke(selected ? PhoneTheme.ink : Color.clear, lineWidth: 2)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(name)
                    }
                }
            }
        }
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
                            kind: current.kind, icon: current.icon, tone: current.tone
                        ))
                    } label: {
                        Circle()
                            .fill(PhoneTheme.agentHue(hue))
                            .frame(width: 22, height: 22)
                            .overlay(Circle().stroke(PhoneTheme.line, lineWidth: 0.75))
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
        failure = nil
        if case let .live(binding) = mode {
            binding.wrappedValue = next.json()
        }
    }

    private func shuffle() {
        haptic()
        let nextHue = PhoneAgentAvatar.hues.randomElement() ?? current.hue
        if tab == .matrix {
            let pool = filteredIcons.isEmpty ? PhoneAgentMatrix.all : filteredIcons
            let nextIcon = pool.randomElement()?.id ?? "cat"
            update(PhoneAgentAvatar(
                bracket: current.bracket, eyes: current.eyes, hue: nextHue,
                kind: "matrix", icon: nextIcon, tone: current.tone
            ))
        } else {
            let nextBracket = PhoneAgentAvatar.brackets.randomElement() ?? current.bracket
            let nextEyes = PhoneAgentAvatar.eyeKinds.randomElement() ?? current.eyes
            update(PhoneAgentAvatar(bracket: nextBracket, eyes: nextEyes, hue: nextHue, kind: "face"))
        }
    }

    private func commitSave() {
        guard case let .save(handler) = mode, !saving else { return }
        saving = true
        failure = nil
        let payload = current.json()
        Task {
            let error = await handler(payload)
            saving = false
            if let error { failure = error } else { dismiss() }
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
            HelperPermissionPicker(title: permissionsTitle, harness: harness, options: $draft.engineOptions)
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
            Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).accessibilityHidden(true)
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
    private var harnessId: String { harness["id"].string ?? "" }
    private var picked: String? { PhoneHelperCreate.selectedPermission(options, harnessId: harnessId) }
    private var current: String? { picked ?? harness["permission"]["startMode"].string }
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
                        Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).accessibilityHidden(true)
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
