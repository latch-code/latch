import LatchNativeCore
import SwiftUI

extension PhoneModel {
    /** A pending follow can outlive its source or Agent. Reconcile the exact request first. */
    func updateSessionFollow(_ request: NativePendingWrite, retry: Bool, permitted: () -> Bool = { true }) async -> String? {
        guard let transport = installedTransport, PhoneSessionFollows.recognizes(request),
              transportReady, privateSnapshot.confirmed, PhoneSessionFollows.enabled(snapshot),
              !busy, canRun, hasContentWindow, permitted() else { return "连接或权限已变化，请重新打开会话。" }
        let result = await write(request, on: transport, mustBePending: retry, permitted: {
            self.privateSnapshot.confirmed && PhoneSessionFollows.enabled(self.snapshot) && permitted()
        })
        switch result {
        case let .done(receipt):
            if receipt["auditMissing"].bool { notify("操作已生效，电脑未能保存审计记录。") }
            return nil
        case let .refused(refusal):
            return refusal.message.isEmpty ? "跟进状态已变化，请核对列表后再试。" : PhoneConversation.visible(refusal.message)
        case let .unknown(refusal):
            return refusal.map { PhoneConversation.visible($0.message) } ?? "结果待确认。核对原请求后再继续。"
        case let .failed(failure):
            return (failure as? NativeFailure)?.errorDescription ?? "暂时无法确认操作，请检查连接和会话。"
        }
    }
}

struct AgentFollowButton: View {
    @EnvironmentObject private var model: PhoneModel
    let owner: String
    let chat: String
    @State private var show = false

    var body: some View {
        if model.sessionId == chat, model.transportReady, model.hasContentWindow, model.agentAccess == .ready,
           PhoneAgentChat.session(model.snapshot, owner: owner) == chat, PhoneSessionFollows.permitted(model.snapshot, owner: owner) {
            let unread = model.snapshot["sessionFollows"].array.reduce(0) {
                $0 + ($1["agentId"].string == owner ? $1["notices"].array.count : 0)
            }
            Button {
                PhoneKeyboard.dismiss()
                show = true
            } label: {
                Label(unread > 0 ? "跟进 · \(unread)" : "跟进", systemImage: "bell")
                    .font(PhoneTheme.caption.weight(.medium)).foregroundStyle(unread == 0 ? PhoneTheme.ink2 : PhoneTheme.amber)
                    .frame(minHeight: 44)
            }
            .accessibilityLabel(unread > 0 ? "会话跟进，\(unread) 条提醒" : "会话跟进")
            .sheet(isPresented: $show) {
                AgentFollowSheet(owner: owner, chat: chat,
                    origin: AgentProjectSelection(host: model.generation, epoch: model.privateSnapshot.epoch))
            }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in show = false }
            .onChange(of: model.generation) { _, _ in show = false }
        }
    }
}

private struct AgentFollowSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let owner: String
    let chat: String
    let origin: AgentProjectSelection
    @State private var selected: PhoneSessionFollows.Source?
    @State private var stopping: PhoneSessionFollows.Follow?
    @State private var events = "both"
    @State private var duration = "once"
    @State private var search = ""
    @State private var feedback: String?

    private var current: Bool {
        model.currentProjectActivity(origin) && model.agentAccess == .ready && model.sessionId == chat
            && model.tab == .agents && model.agentPath.first == owner
            && PhoneAgentChat.session(model.snapshot, owner: owner) == chat && PhoneSessionFollows.permitted(model.snapshot, owner: owner)
    }

    var body: some View {
        NavigationStack {
            Group {
                if current, let state = PhoneSessionFollows.list(model.snapshot, owner: owner) {
                    List {
                        if let feedback { Text(feedback).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber) }
                        if let pending = model.pending.first {
                            Section("上次操作待确认") {
                                if PhoneSessionFollows.recognizes(pending) {
                                    Text("会先查询这台设备的原回执。未查到时，只用原请求重试。")
                                    Button("核对并重试") { commit(pending, retry: true) }.disabled(model.busy)
                                } else { Text("请先在待处理中核对上次提交。") }
                            }
                        } else if let selected {
                            if let fresh = state.available.first(where: { $0.id == selected.id }),
                               fresh.version == selected.version, fresh.row.reference == selected.row.reference {
                                options(fresh)
                            } else { changed }
                        } else if let stopping {
                            if state.follows.contains(stopping) {
                                Section("停止跟进这些会话") {
                                    ForEach(stopping.sessions) { label($0) }
                                    Text("会移除这台设备上的相关提醒，原会话和运行中的任务保持不变。")
                                    Button("确认停止跟进", role: .destructive) { change(stopping) }.disabled(model.busy)
                                }
                            } else { changed }
                        } else {
                            overview(state)
                        }
                    }
                    .scrollContentBackground(.hidden)
                    .background(PhoneTheme.canvas)
                } else { Color.clear.onAppear { dismiss() } }
            }
            .navigationTitle("会话跟进")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(selected != nil || stopping != nil ? "返回" : "完成") {
                        if selected != nil || stopping != nil { clear() }
                        else { dismiss() }
                    }
                }
            }
        }
    }

    @ViewBuilder private var changed: some View {
        Section {
            Text("会话或跟进状态已变化，请重新选择。")
            Button("回到跟进列表") { clear() }
        }
    }

    @ViewBuilder private func overview(_ state: PhoneSessionFollows.ListState) -> some View {
        ForEach(state.follows) { watch in
            Section {
                ForEach(watch.sessions) { label($0) }
                Text(eventName(watch.events) + " · " + durationName(watch)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                ForEach(watch.notices) { notice in
                    if let source = watch.sessions.first(where: { $0.id == notice.session }) {
                        Button {
                            guard current, !model.detailCached, model.detail["summary"]["id"].string == chat else {
                                feedback = "正在核对主聊天，请稍后再试。"
                                return
                            }
                            dismiss()
                            Task { await model.openProjectSession(source.row.reference, from: origin, chat: chat) }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(notice.kind == "result" ? "新结果 · 打开原会话" : "等你处理 · 打开原会话")
                                if watch.sessions.count > 1 { Text(PhoneConversation.visible(source.row.title)) }
                                Text(PhoneTime.relative(notice.at, now: model.hostNow())
                                    + (source.version["runId"].string == notice.run ? "" : " · 会话已有更新"))
                                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                        Button("标为已读") { change(watch, notice: notice) }.disabled(model.busy)
                    }
                }
                if !watch.finished {
                    Button("停止跟进") { stopping = watch; feedback = nil }.disabled(model.busy)
                }
            }
        }
        Section {
            if state.available.count > 5 {
                TextField("搜索会话或项目", text: $search)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
            }
            let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
            let visible = state.available.filter { query.isEmpty || ($0.row.title + " " + $0.projectName).localizedCaseInsensitiveContains(query) }
            if visible.isEmpty { Text("没有其他可跟进的会话。").foregroundStyle(PhoneTheme.muted) }
            ForEach(visible) { source in
                Button {
                    PhoneKeyboard.dismiss()
                    selected = source
                    events = "both"
                    duration = "once"
                    feedback = nil
                } label: { PhoneNavigationLabel { label(source) } }
            }
        } header: { Text("选择一条 Code 会话") }
          footer: { Text("只提醒这台设备，不会派发任务或转发对话。") }
    }

    @ViewBuilder private func options(_ source: PhoneSessionFollows.Source) -> some View {
        Section(PhoneConversation.visible(PhoneAgents.record(model.snapshot, id: owner)["name"].string ?? "当前 Agent")) { label(source) }
        Section {
            Picker("提醒内容", selection: $events) {
                Text("新结果").tag("result")
                Text("等我处理").tag("attention")
                Text("两者都要").tag("both")
            }
            Picker("提醒多久", selection: $duration) {
                Text("仅下一次").tag("once")
                Text("直到我停止").tag("manual")
            }
        } footer: { Text("只在本机提醒你。不会转发会话、唤醒 Agent 或批准操作。") }
        Section {
            Button("开启本机提醒") {
                do {
                    let request = try PhoneSessionFollows.start(source, owner: owner, events: events, duration: duration, snapshot: model.snapshot)
                    commit(request)
                } catch { feedback = "会话已变化，请重新选择。" }
            }.disabled(model.busy)
        }
    }

    private func label(_ source: PhoneSessionFollows.Source) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(PhoneConversation.visible(source.row.title)).foregroundStyle(PhoneTheme.ink)
            Text(PhoneConversation.visible(source.projectName)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
        }
    }

    private func change(_ watch: PhoneSessionFollows.Follow, notice: PhoneSessionFollows.Notice? = nil) {
        do { commit(try PhoneSessionFollows.change(watch, markRead: notice, snapshot: model.snapshot)) }
        catch { feedback = "提醒已变化，请核对最新记录。" }
    }

    private func commit(_ request: NativePendingWrite, retry: Bool = false) {
        guard current, !model.busy else { return }
        Task {
            guard current else { return }
            let error = await model.updateSessionFollow(request, retry: retry, permitted: { current })
            guard current else { return }
            if let error { feedback = error }
            else { clear() }
        }
    }

    private func clear() { selected = nil; stopping = nil; feedback = nil }
    private func eventName(_ value: String) -> String {
        switch value { case "attention": "等我处理"; case "result": "新结果"; default: "新结果和等我处理的事项" }
    }
    private func durationName(_ row: PhoneSessionFollows.Follow) -> String {
        if row.finished { return "已结束" }
        return switch row.duration { case "once": "仅下一次"; case "task": "直到待办完成"; default: "直到我停止" }
    }
}
