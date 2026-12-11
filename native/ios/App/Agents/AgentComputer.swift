import LatchNativeCore
import SwiftUI

/** A bound destination is opened explicitly. The phone may have a different registration set from the desktop. */
struct AgentWorkComputer: View {
    @EnvironmentObject private var model: PhoneModel
    let entry: PhoneAgentEntry
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch entry.destination {
            case let .remote(hostId, target):
                let hosts = model.otherHosts.filter { $0.device.hostId == hostId }
                if model.selectedHost?.device.hostId == hostId {
                    Text("工作电脑指向当前电脑，请在原电脑上重新选择。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                } else if hosts.isEmpty {
                    Label("工作电脑 · " + String(hostId.prefix(8)), systemImage: "desktopcomputer").font(PhoneTheme.row)
                    Text("请在「设置 › 添加电脑」配对工作电脑，然后回来打开助手。").font(PhoneTheme.caption)
                } else {
                    ForEach(hosts) { host in
                        Button {
                            let source = model.generation
                            Task { await model.openAgentComputer(host, owner: entry.id, target: target, source: source) }
                        } label: {
                            PhoneNavigationLabel {
                                Label("在\(model.computerName(host))上打开助手", systemImage: "desktopcomputer")
                            }
                        }.buttonStyle(.plain).foregroundStyle(PhoneTheme.ink).disabled(model.busy || model.verifying)
                    }
                    Text("新消息在工作电脑上发送。这台电脑保留已有聊天、记忆和定时。").font(PhoneTheme.caption)
                }
            case .invalid:
                Text(entry.destination.localBlocker ?? "").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
            case .local: EmptyView()
            }
        }.frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
    }
}

/**
 * 「电脑」 of an Agent's profile, as the Host recorded it: online, asleep or kept awake; when it last woke; the times its
 * schedules missed since each last ran, with 立即运行; and, for one of 我的 Agent with schedules, 「到点前后保持唤醒」.
 * Shown only inside a content window on a device with the full data scope, like the rest of the profile.
 */
struct ComputerSection: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    /** The Agent's summary from the snapshot; null for 通用, which has no switch of its own. */
    let agent: NativeJSON
    @State private var read = PhoneAgentRead.loading
    @State private var reading = UUID()
    @State private var states: [String: PhoneAgentWrite] = [:]
    @State private var working: Set<String> = []
    private var windowOpen: Bool { model.verifiedUntil != nil }
    private var value: PhoneAgentComputerRead? { if case let .ready(json) = read { return PhoneAgentComputer.parse(json) }; return nil }
    private var schedulesOn: Bool { model.snapshot["catalog"]["features"]["automations"].bool }
    var body: some View {
        let view = PhoneAgentComputer.view(reachable: model.connected, sleeping: model.hostNotice?.state == "sleeping", read: value,
            keepAwakeOn: PhoneAgentComputer.keepAwake(agent))
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(systemName: "laptopcomputer").font(.system(size: 14)).foregroundStyle(PhoneTheme.muted)
                    Text(model.selectedHost.map(model.computerName) ?? "Mac").font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                    Spacer(minLength: 4)
                    ToneWord(word: view.status, tone: view.tone)
                    if let why = view.awakeFor { HintButton(label: "为什么保持唤醒", text: why) }
                }
                if let woke = view.woke { Text("上次唤醒 " + woke).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                switch read {
                case .loading: if value == nil { PhoneInlineLoadingRow(title: "正在读取电脑状态") }
                case .ready: EmptyView()
                case .offline, .closed, .locked, .confirming: EmptyView()
                default:
                    HStack {
                        Label("读取失败", systemImage: "exclamationmark.circle").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                        Spacer()
                        Button { reading = UUID() } label: { PhoneActionLabel("重试读取电脑状态", systemImage: "arrow.clockwise", iconOnly: true) }
                            .buttonStyle(.plain).foregroundStyle(PhoneTheme.ink)
                    }
                }
                if view.missedTotal > 0 { missed(view) }
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(PhoneTheme.line))
            .accessibilityElement(children: .contain).accessibilityLabel("电脑")
            if agent != .null && schedulesOn { keepAwake(note: view.keepAwakeNote) }
        }
        .task(id: [PhoneAgentComputer.signature(model.snapshot, owner: id), windowOpen ? "open" : "closed", reading.uuidString]) {
            guard PhoneAgentComputer.shown(model.snapshot, windowOpen: windowOpen) else { read = .closed; return }
            // Hydrate from the current window cache immediately when reopening, then revalidate silently.
            if value == nil {
                if let path = try? PhoneAgentComputer.path(owner: id), let cached = model.cachedAgentPart(path) {
                    read = .ready(cached)
                } else {
                    read = .loading
                }
            }
            let next = await model.readComputer(id)
            // A newer read (立即运行, a snapshot change) replaced this one: what is shown stays until it answers.
            if next != .loading, !Task.isCancelled { read = next }
        }
        // What the window showed goes with it.
        .onChange(of: model.contentGeneration) { _, _ in if !windowOpen { read = .closed } }
    }
    private func missed(_ view: PhoneComputerView) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 11)).foregroundStyle(PhoneTheme.amberIcon)
                Text("错过 \(view.missedTotal) 次").font(.system(size: 13, weight: .medium)).foregroundStyle(PhoneTheme.amber)
                HintButton(label: "错过的时间", text: "Mac 睡眠、关机或 Latch 没有运行时，定时任务不会运行，醒来后也不补跑。")
            }
            ForEach(view.missed) { group in missedRow(group) }
        }
        .padding(.top, 4)
        .accessibilityElement(children: .contain).accessibilityLabel("错过的定时")
    }
    private func missedRow(_ group: PhoneMissedGroup) -> some View {
        let key = "run:" + group.automationId
        let held = PhoneResults.heldRun(model.pending, automationId: group.automationId)
        let block = PhoneScheduleWrite.blocker(agent: agent, connected: model.connected, canRun: model.canRun, manual: true)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(group.name).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                    ForEach(group.times, id: \.self) { Text($0).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                }
                Spacer(minLength: 4)
                if model.canRun && held == nil {
                    Button { if let write = try? PhoneResults.runNow(automationId: group.automationId) { send(key, write) } } label: {
                        ZStack { Label("立即运行", systemImage: "play.fill").opacity(working.contains(key) ? 0 : 1); if working.contains(key) { ProgressView().controlSize(.mini) } }
                    }
                    .buttonStyle(PhoneActionStyle(.secondary))
                    .disabled(working.contains(key) || model.busy || !model.pending.isEmpty || block != nil)
                }
            }
            if let block, model.canRun { Text(block).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(2) }
            if let held, !working.contains(key) { WriteNotice(state: .unknown, retry: { send(key, held) }, held: held) }
            else if let state = states[key] { WriteNotice(state: state, reload: { states[key] = nil; Task { await model.refresh() } }) }
        }
    }
    private func keepAwake(note: String?) -> some View {
        let key = "keep-awake"
        let held = PhoneAgentComputer.held(model.pending, agentId: id, field: "keepAwakeForSchedules")
        return VStack(alignment: .leading, spacing: 4) {
            switchRow("到点前后保持唤醒", on: PhoneAgentComputer.keepAwake(agent), key: key, held: held) { on in try PhoneAgentComputer.keepAwakeWrite(agent, on: on) }
            HStack(spacing: 4) {
                Text(note ?? "Latch 应用运行时有效").font(PhoneTheme.caption).foregroundStyle(note == nil ? PhoneTheme.muted : PhoneTheme.amber)
                HintButton(label: "到点前后保持唤醒", text: "从这个 Agent 的定时任务前 2 分钟起不让这台 Mac 闲置睡眠，直到这次运行结束，最长 32 分钟。已经睡眠或合上盖子的 Mac 不会被唤醒，也不改系统的唤醒计划。")
            }
            notice(key, held: held)
        }
    }
    /** A switch showing the Host's state: it changes only when the Host answers, through the phone's one pending write. */
    fileprivate func switchRow(_ title: String, on: Bool, key: String, held: NativePendingWrite?, make: @escaping (Bool) throws -> NativePendingWrite) -> some View {
        AgentSwitch(title: title, on: on, working: working.contains(key), locked: switchLocked(held: held)) { next in
            if let write = try? make(next) { send(key, write) }
        }
    }
    private func switchLocked(held: NativePendingWrite?) -> Bool {
        PhoneAgentComputer.switchesLocked(pending: model.pending, working: !working.isEmpty, busy: model.busy, connected: model.connected, canRun: model.canRun)
    }
    @ViewBuilder private func notice(_ key: String, held: NativePendingWrite?) -> some View {
        if let held, !working.contains(key) { WriteNotice(state: .unknown, retry: { send(key, held) }, held: held) }
        else if let state = states[key] { WriteNotice(state: state, reload: { states[key] = nil; Task { await model.refresh() } }) }
    }
    private func send(_ key: String, _ write: NativePendingWrite) {
        working.insert(key); states[key] = nil
        Task {
            let outcome = await model.writeAgent(write)
            working.remove(key)
            // Unknown stays with the model's pending write, which the row offers again.
            if outcome != .done && outcome != .unknown { states[key] = outcome }
            if outcome == .done { reading = UUID() }
        }
    }
}

/** The Host's per-Agent notification settings for topics and scheduled runs, including iPhone and iPad lock screen alerts. */
struct NotificationSection: View {
    @EnvironmentObject private var model: PhoneModel
    let agent: NativeJSON
    @State private var state: PhoneAgentWrite?
    @State private var working: PhoneNotificationKind?
    @State private var sending = false
    private var id: String { agent["id"].string ?? "" }
    var body: some View {
        let current = PhoneAgentComputer.notifications(agent)
        let held = PhoneAgentComputer.held(model.pending, agentId: id, field: "notifications")
        let locked = PhoneAgentComputer.switchesLocked(pending: model.pending, working: sending, busy: model.busy, connected: model.connected, canRun: model.canRun)
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top, spacing: 4) {
                Text("适用于桌面端和浏览器通知，也适用于 iPhone 和 iPad 的锁屏提醒。")
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                HintButton(label: "通知范围", text: "这些开关适用于这个 Agent 的话题和定时运行通知。iPhone 和 iPad 需要在「设置 › 通知」中为这台电脑开启锁屏提醒。完成和异常提醒还需打开「会话完成或异常时锁屏提醒」。")
            }
            ForEach(PhoneNotificationKind.allCases, id: \.self) { kind in
                AgentSwitch(title: kind.label, on: current[kind] ?? true, working: working == kind, locked: locked) { on in
                    if let write = try? PhoneAgentComputer.notificationsWrite(agent, kind: kind, on: on) { send(kind, write) }
                }
            }
            if !model.canRun { Text("这台设备只能查看：它没有开始会话的权限。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            if let held, !sending { WriteNotice(state: .unknown, retry: { send(PhoneAgentComputer.heldKind(held, agent: agent), held) }, held: held) }
            else if let state { WriteNotice(state: state, reload: { self.state = nil; Task { await model.refresh() } }) }
        }
        .accessibilityElement(children: .contain).accessibilityLabel("通知")
    }
    /** `kind`: the switch whose row spins; a retry the Host already answers spins none, yet still locks them all. */
    private func send(_ kind: PhoneNotificationKind?, _ write: NativePendingWrite) {
        working = kind; sending = true; state = nil
        Task {
            let outcome = await model.writeAgent(write)
            working = nil; sending = false
            if outcome != .done && outcome != .unknown { state = outcome }
        }
    }
}

/** One switch row: the Host's value, a spinner while its write runs. */
struct AgentSwitch: View {
    let title: String
    let on: Bool
    let working: Bool
    let locked: Bool
    let change: (Bool) -> Void
    var body: some View {
        HStack(spacing: 8) {
            Text(title).font(PhoneTheme.body).foregroundStyle(PhoneTheme.ink)
            Spacer(minLength: 4)
            if working { ProgressView().controlSize(.small) }
            Toggle(title, isOn: Binding(get: { on }, set: { change($0) })).labelsHidden().tint(PhoneTheme.accent).disabled(locked)
        }.padding(.vertical, 2)
    }
}
