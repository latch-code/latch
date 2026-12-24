import LatchNativeCore
import SwiftUI

/** A dispatch question has a structured answer. A plain "confirm" alone cannot express consent. */
struct AgentDispatchDrawer: View {
    @EnvironmentObject private var model: PhoneModel
    let question: NativeJSON
    let sessionId: String
    let work: PhoneWorkDecisionContext?
    var room: PhoneDecisionContext? = nil
    @State private var reviewing = false
    @State private var submitting = false
    private var current: Bool {
        if let room { return room.isCurrent() && question["state"].string == "pending" }
        return model.hasContentWindow && model.privateSnapshot.confirmed && !model.detailCached &&
        model.detail["summary"]["id"].string == sessionId && question["state"].string == "pending" &&
        model.detail["questions"].array.contains(question)
    }
    private var blocker: String? {
        if !model.connected || !model.transportReady { return "重新连接后可确认分工" }
        if !model.canRun { return "确认分工需要运行权限" }
        if !model.pending.isEmpty { return "请先核对上次提交的结果" }
        if !current { return "正在核对分工状态" }
        return nil
    }
    var body: some View {
        let plan = question["dispatch"]
        Button { reviewing = true } label: {
            PhoneNavigationLabel {
                VStack(alignment: .leading, spacing: 4) {
                    Label("核对分工", systemImage: "checklist").foregroundStyle(PhoneTheme.amber).font(.subheadline.weight(.semibold))
                    Text("咨询 \(plan["consultations"].array.count) 位 · 代码任务 \(plan["tasks"].array.count) 项")
                        .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                }
            }
        }.buttonStyle(.plain)
        .sheet(isPresented: $reviewing) {
            if current, let review = PhoneDispatchReview(plan) {
                DispatchSheet(review: review, canSelect: model.snapshot["catalog"]["features"]["agentBatches"].bool,
                              blocker: blocker, busy: model.busy || submitting, decide: decide)
            } else {
                VStack(spacing: 16) {
                    Text(current ? "无法核对这份分工，请取消后重新发起。" : "分工已变化，请回到对话查看。")
                    if current {
                        Button("取消本次") { decide(PhoneDispatchReview.cancellation) }.buttonStyle(PhoneActionStyle(.secondary))
                            .disabled(blocker != nil || model.busy || submitting)
                    }
                    Button("关闭") { reviewing = false }.buttonStyle(PhoneActionStyle(.quiet))
                }.padding()
            }
        }
        .onChange(of: question["id"].string) { _, _ in reviewing = false }
        .onChange(of: question["state"].string) { _, state in if state != "pending" { reviewing = false } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in reviewing = false }
        .onChange(of: model.contentGeneration) { _, _ in reviewing = false }
        #if LATCH_SCREENS
        .onAppear { if model.staged && ScreensStage.scene == "agent-batch-review" { reviewing = true } }
        #endif
    }
    private func decide(_ fields: [String: NativeJSON]) {
        guard blocker == nil, !model.busy, !submitting, let id = question["id"].string else { return }
        let window = model.privateSnapshot.epoch, host = model.generation, reading = model.contentGeneration
        let source = room ?? work?.decision(in: model)
        let context = PhoneDecisionContext(sessionId: sessionId, runId: source?.runId) {
            model.generation == host && model.privateSnapshot.accepts(window) && model.contentGeneration == reading &&
            source?.isCurrent() != false && current
        }
        submitting = true
        Task {
            defer { submitting = false; reviewing = false }
            await model.mutate(.post, path: "/link/api/tasks/\(sessionId)/questions/\(id)/answer", fields: fields, context: context)
        }
    }
}

private struct DispatchSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var review: PhoneDispatchReview
    let canSelect: Bool
    let blocker: String?
    let busy: Bool
    let decide: ([String: NativeJSON]) -> Void
    private var total: Int { review.tasks.count + review.consultations.count }
    private var supportsSelection: Bool { canSelect && total > 1 }
    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if supportsSelection {
                        HStack {
                            Text("已选 \(review.selectedCount) / \(total) 项").font(.subheadline.weight(.medium))
                            Spacer()
                            Button(review.selectedCount == total ? "清空选择" : "全选") { review.selectAll(review.selectedCount != total) }
                                .buttonStyle(PhoneActionStyle(.quiet))
                        }
                    }
                    if !review.consultations.isEmpty {
                        Text("咨询").font(.headline)
                        ForEach(review.consultations) { item in
                            section(item, name: item["name"].string ?? "", detail: item["question"].string ?? "") {
                                let own = item["mode"].string == "own-permissions"
                                Text(own ? "按自身权限接单，可使用对方聊天中的工具" : "只回复文字")
                                    .font(.caption).foregroundStyle(own ? PhoneTheme.amber : PhoneTheme.muted)
                            }
                        }
                    }
                    if !review.tasks.isEmpty {
                        Text("代码任务").font(.headline).padding(.top, 4)
                        if review.tasks.contains(where: { !$0["after"].array.isEmpty }) {
                            Text("取消前置任务会同时取消依赖它的任务。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        }
                        ForEach(Array(review.tasks.enumerated()), id: \.element.id) { index, task in
                            section(task, name: "\(index + 1) · " + (task["project"].string ?? ""), detail: task["goal"].string ?? "") {
                                taskDetails(task)
                            }
                        }
                    }
                    if review.canRemember && review.sessionCount > 0 {
                        Toggle("记住这套执行配置", isOn: $review.remember).tint(PhoneTheme.accent)
                        Text("下次这位 Agent 派发时使用。").font(.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    if review.offersAdditions {
                        Toggle("允许本轮追加代码任务", isOn: $review.allowAdditions).tint(PhoneTheme.accent).disabled(!review.canAdd)
                        Text(review.canAdd ? "仅限本轮同一项目、相同配置的独立工作树。追加无需再问，会增加用量，可在分工中撤回。" :
                             "选中代码任务并保留初始配置和独立工作树后才能允许追加。")
                            .font(.caption).foregroundStyle(review.allowAdditions ? PhoneTheme.amber : PhoneTheme.muted)
                    }
                }.padding(.horizontal, 16).padding(.bottom, 20).disabled(busy)
            }
            .navigationTitle("核对分工").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    let summary = "咨询 \(review.consultCount) 位 · 代码会话 \(review.sessionCount) 个"
                    Text(blocker ?? (review.selectedCount == 0 ? "请至少选择一项" : summary + " · 会增加模型用量"))
                        .font(.caption).foregroundStyle(PhoneTheme.muted)
                    HStack {
                        Button("取消本次") { decide(PhoneDispatchReview.cancellation) }.buttonStyle(PhoneActionStyle(.secondary))
                        Spacer()
                        Button(review.allowAdditions ? "确认并允许追加" : "确认 \(review.selectedCount) 项") {
                            if let fields = review.confirmation { decide(fields) }
                        }.buttonStyle(PhoneActionStyle(.primary)).disabled(!review.canConfirm)
                    }.disabled(busy || blocker != nil)
                }.padding(16).background(PhoneTheme.raised).overlay(alignment: .top) { Divider() }
            }.background(PhoneTheme.canvas)
        }
    }
    private func section<Content: View>(_ row: NativeJSON, name: String, detail: String, @ViewBuilder body: () -> Content) -> some View {
        let on = review.selected(row)
        return VStack(alignment: .leading, spacing: 8) {
            Button { review.toggle(row) } label: {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    if supportsSelection {
                        Image(systemName: on ? "checkmark.circle.fill" : "circle").foregroundStyle(on ? PhoneTheme.accent : PhoneTheme.faint)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text(PhoneConversation.visible(name)).font(.subheadline.weight(.semibold))
                        Text(PhoneConversation.visible(detail)).font(.subheadline)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
                .disabled(!supportsSelection || review.blocked(row))
            let needs = review.dependencies(row)
            if !needs.isEmpty {
                Label((review.blocked(row) ? "请先选择任务 " : "等待任务 ") + needs.map(String.init).joined(separator: "、") +
                    (review.blocked(row) ? "" : " 完成"), systemImage: "arrow.turn.down.right")
                    .font(.caption).foregroundStyle(review.blocked(row) ? PhoneTheme.amber : PhoneTheme.muted)
            }
            if on { body() }
        }.padding(14).background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border).allowsHitTesting(false))
    }
    @ViewBuilder private func taskDetails(_ task: NativeJSON) -> some View {
        if let team = task["team"].string { Text("团队 · " + PhoneConversation.visible(team)).font(.subheadline.weight(.medium)) }
        ForEach(task["roles"].array) { role in
            let profile = review.profile(task, role: role)
            if task["continuation"].bool {
                Text(profileLabel(role, profile)).font(.caption).foregroundStyle(PhoneTheme.muted)
            } else {
                DisclosureGroup {
                    editor(task, role, profile)
                } label: {
                    Text(profileLabel(role, profile)).font(.caption).foregroundStyle(PhoneTheme.ink2).frame(minHeight: 44)
                }
                if !profile.valid {
                    Text("执行配置已不可用，展开后重新选择。").font(.caption).foregroundStyle(PhoneTheme.red)
                }
            }
            if let goal = role["goal"].string { Text(PhoneConversation.visible(goal)).font(.subheadline) }
            let after = role["after"].array.compactMap { id in task["roles"].array.first { $0["id"] == id }?["name"].string }
            if !after.isEmpty { Text("等待 " + PhoneConversation.visible(after.joined(separator: "、")) + " 完成").font(.caption) }
            if profile.value["permission"].string == "rule" {
                Text("项目内的常规改动可直接执行。").font(.caption).foregroundStyle(PhoneTheme.amber)
            }
        }
        if task["continuation"].bool {
            Text("沿用原会话的执行配置和目录").font(.caption).foregroundStyle(PhoneTheme.muted)
            if let warning = task["continuationWarning"].string { Text(PhoneConversation.visible(warning)).font(.caption).foregroundStyle(PhoneTheme.amber) }
        } else {
            if task["team"] == .null && (task["worktreeSupported"].bool || review.worktree(task)) {
                Toggle("独立工作树", isOn: Binding(get: { review.worktree(task) }, set: { review.setWorktree($0, for: task) })).tint(PhoneTheme.accent).font(.subheadline)
            } else if review.worktree(task) { Text("独立工作树").font(.caption) }
            if !review.worktree(task) { Text("直接在项目目录执行").font(.caption).foregroundStyle(PhoneTheme.amber) }
            else if !task["worktreeSupported"].bool { Text("工作树不可用，请取消勾选或重新发起。").font(.caption).foregroundStyle(PhoneTheme.red) }
        }
        Toggle(task["returnScope"].string == "summary" ? "自动交回摘要" : "自动交回摘要和证据",
               isOn: Binding(get: { review.scope(task) != "none" }, set: { review.setReturn($0, for: task) })).tint(PhoneTheme.accent).font(.subheadline)
    }
    @ViewBuilder private func editor(_ task: NativeJSON, _ role: NativeJSON, _ profile: PhoneDispatchReview.Profile) -> some View {
        let harness = profile.harness
        field("Harness", .harnessId, review.harnesses, task, role, profile)
        field("模型", .modelId, harness["models"].array, task, role, profile, fallback: harness["defaultModelLabel"].string ?? "Code 默认")
        if !profile.efforts.isEmpty || profile.value["effort"] != .null {
            field("思考强度", .effort, profile.efforts, task, role, profile, fallback: "默认")
        }
        field("权限档位", .permission, harness["permissions"].array, task, role, profile, fallback: "安全默认")
    }
    private func field(_ name: String, _ key: PhoneDispatchReview.Field, _ options: [NativeJSON], _ task: NativeJSON,
                       _ role: NativeJSON, _ profile: PhoneDispatchReview.Profile, fallback: String? = nil) -> some View {
        let selected = profile.value[key.rawValue].string ?? ""
        let missing = !selected.isEmpty && !options.contains { $0.id == selected }
        return HStack {
            Text(name).font(.subheadline)
            Spacer()
            Picker(name, selection: Binding(get: { selected }, set: { review.set(key, to: $0, task: task, role: role) })) {
                if missing { Text("请重选").tag(selected).disabled(true) }
                if let fallback { Text(PhoneConversation.visible(fallback)).tag("") }
                ForEach(options) { option in Text(PhoneConversation.visible(option["label"].string ?? option.id)).tag(option.id) }
            }.labelsHidden().pickerStyle(.menu).disabled(options.isEmpty && !missing)
        }.frame(minHeight: 44)
    }
    private func profileLabel(_ role: NativeJSON, _ choice: PhoneDispatchReview.Profile) -> String {
        let profile = choice.value, harness = choice.harness, model = choice.model
        let permission = harness["permissions"].array.first { $0["id"] == profile["permission"] }
        let parts = [role["name"].string, harness["label"].string ?? profile["harnessId"].string,
                     model["label"].string ?? profile["modelId"].string ?? harness["defaultModelLabel"].string ?? "默认模型",
                     profile["effort"].string, permission?["label"].string ?? profile["permission"].string ?? "默认权限"]
        return PhoneConversation.visible(parts.compactMap { $0 }.joined(separator: " · "))
    }
}
