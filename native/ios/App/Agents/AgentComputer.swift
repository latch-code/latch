import LatchNativeCore
import SwiftUI

/**
 * Serialized, optimistic PATCH queue shared across an Agent's run-settings switches on iOS.
 * Eliminates rubber-band toggle snap-back, sibling mutual-exclusion locking, dropped rapid taps, and stale-revision
 * conflicts across 协作权限, 到点前后保持唤醒, and 通知.
 */
@MainActor
final class AgentRunSettingsQueue: ObservableObject {
    @Published private(set) var overrides: [String: NativeJSON] = [:]
    @Published private(set) var syncing = false
    @Published private(set) var justSaved = false
    @Published private(set) var failure: PhoneAgentWrite?
    @Published private(set) var heldWrite: NativePendingWrite?

    private var queued: [String: NativeJSON] = [:]
    private var inFlight: [String: NativeJSON] = [:]
    private var draining = false
    private var activeOwner: String?
    private var savedTask: Task<Void, Never>?

    func bind(owner: String) {
        guard activeOwner != owner else { return }
        activeOwner = owner
        reset()
    }

    func reset() {
        savedTask?.cancel()
        overrides = [:]
        queued = [:]
        inFlight = [:]
        syncing = false
        justSaved = false
        failure = nil
        heldWrite = nil
        draining = false
    }

    func bool(_ field: String, fallback: Bool) -> Bool {
        if let value = overrides[field] { return value.bool }
        return fallback
    }

    func notifications(fallback: [PhoneNotificationKind: Bool]) -> [PhoneNotificationKind: Bool] {
        guard let raw = overrides["notifications"] else { return fallback }
        if raw == .null {
            return Dictionary(uniqueKeysWithValues: PhoneNotificationKind.allCases.map { ($0, true) })
        }
        return Dictionary(uniqueKeysWithValues: PhoneNotificationKind.allCases.map { kind in
            (kind, raw[kind.rawValue] == .null ? (fallback[kind] ?? true) : raw[kind.rawValue].bool)
        })
    }

    func clearFailure() {
        if failure != .unknown { failure = nil }
    }

    func enqueue(
        owner: String,
        fields: [String: NativeJSON],
        model: PhoneModel,
        onSettled: @escaping () -> Void
    ) {
        bind(owner: owner)
        guard model.canRun, model.transportReady, heldWrite == nil, model.pending.isEmpty else { return }
        failure = nil
        justSaved = false
        savedTask?.cancel()
        for (key, value) in fields {
            overrides[key] = value
            queued[key] = value
        }
        syncing = true
        guard !draining else { return }
        draining = true
        Task { [weak self] in
            await self?.drain(owner: owner, model: model, onSettled: onSettled)
        }
    }

    func retryHeld(owner: String, model: PhoneModel, onSettled: @escaping () -> Void) {
        guard let write = heldWrite, !draining else { return }
        draining = true
        syncing = true
        failure = nil
        Task { [weak self] in
            guard let self else { return }
            let host = model.generation, window = model.privateSnapshot.epoch
            let outcome = await model.writeAgent(write)
            guard model.generation == host, model.privateSnapshot.accepts(window), self.activeOwner == owner else {
                self.draining = false
                self.syncing = false
                return
            }
            switch outcome {
            case .done:
                self.heldWrite = nil
                self.inFlight = [:]
                self.rebuildOverrides()
                if !self.queued.isEmpty {
                    await self.drain(owner: owner, model: model, onSettled: onSettled)
                } else {
                    self.draining = false
                    self.syncing = false
                    onSettled()
                    self.flashSaved()
                }
            case .unknown:
                self.draining = false
                self.syncing = false
                self.failure = .unknown
            case .changed, .refused:
                self.heldWrite = nil
                self.inFlight = [:]
                self.queued = [:]
                self.overrides = [:]
                self.draining = false
                self.syncing = false
                self.failure = outcome
            }
        }
    }

    private func rebuildOverrides() {
        var next = inFlight
        for (key, value) in queued { next[key] = value }
        overrides = next
    }

    private func flashSaved() {
        savedTask?.cancel()
        justSaved = true
        savedTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            self?.justSaved = false
        }
    }

    private func drain(owner: String, model: PhoneModel, onSettled: @escaping () -> Void) async {
        let host = model.generation, window = model.privateSnapshot.epoch
        var succeeded = false
        while !queued.isEmpty {
            let batch = queued
            queued = [:]
            inFlight = batch
            rebuildOverrides()

            var outcome: PhoneAgentWrite = .refused("当前无法保存，请稍后重试。")
            var lastRequest: NativePendingWrite?
            for attempt in 0..<2 {
                let record = PhoneAgents.record(model.snapshot, id: owner)
                guard let revision = record["revision"].integer else {
                    outcome = .refused("找不到这个 Agent 的最新状态，请重试。")
                    break
                }
                var body = batch
                body["baseRevision"] = .number(Double(revision))
                guard let request = try? NativePendingWrite(method: .patch, path: "/link/api/custom-agents/" + owner, fields: body) else {
                    outcome = .refused("无法构造保存请求。")
                    break
                }
                lastRequest = request
                outcome = await model.writeAgent(request)
                guard model.generation == host, model.privateSnapshot.accepts(window), activeOwner == owner else {
                    draining = false
                    syncing = false
                    return
                }
                // On a 409 revision conflict, `writeAgent` already refreshed `model.snapshot`: retry once cleanly.
                if outcome == .changed, attempt == 0 { continue }
                break
            }

            switch outcome {
            case .done:
                succeeded = true
                inFlight = [:]
                rebuildOverrides()
            case .unknown:
                heldWrite = lastRequest
                failure = .unknown
                draining = false
                syncing = false
                return
            case .changed, .refused:
                inFlight = [:]
                queued = [:]
                overrides = [:]
                failure = outcome
                draining = false
                syncing = false
                return
            }
        }
        draining = false
        syncing = false
        if succeeded {
            onSettled()
            flashSaved()
        }
    }
}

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
    @ObservedObject var settingsQueue: AgentRunSettingsQueue
    var onSettled: () -> Void = {}
    @State private var read = PhoneAgentRead.loading
    @State private var reading = UUID()
    @State private var states: [String: PhoneAgentWrite] = [:]
    @State private var working: Set<String> = []
    private var windowOpen: Bool { model.verifiedUntil != nil }
    private var value: PhoneAgentComputerRead? { if case let .ready(json) = read { return PhoneAgentComputer.parse(json) }; return nil }
    private var schedulesOn: Bool { model.snapshot["catalog"]["features"]["automations"].bool }
    private var effectiveKeepAwake: Bool { settingsQueue.bool("keepAwakeForSchedules", fallback: PhoneAgentComputer.keepAwake(agent)) }
    var body: some View {
        let view = PhoneAgentComputer.view(reachable: model.connected, sleeping: model.hostNotice?.state == "sleeping", read: value,
            keepAwakeOn: effectiveKeepAwake)
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(systemName: "laptopcomputer").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted)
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
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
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
                Image(systemName: "exclamationmark.triangle").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.amberIcon)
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
        let locked = !model.canRun || !model.transportReady || !model.pending.isEmpty || settingsQueue.heldWrite != nil
        return VStack(alignment: .leading, spacing: 4) {
            AgentSwitch(title: "到点前后保持唤醒", on: effectiveKeepAwake, working: false, locked: locked) { next in
                settingsQueue.enqueue(
                    owner: id,
                    fields: ["keepAwakeForSchedules": .bool(next)],
                    model: model,
                    onSettled: {
                        reading = UUID()
                        onSettled()
                    }
                )
            }
            HStack(spacing: 4) {
                Text(note ?? "Latch 应用运行时有效").font(PhoneTheme.caption).foregroundStyle(note == nil ? PhoneTheme.muted : PhoneTheme.amber)
                HintButton(label: "到点前后保持唤醒", text: "从这个 Agent 的定时任务前 2 分钟起不让这台 Mac 闲置睡眠，直到这次运行结束，最长 32 分钟。已经睡眠或合上盖子的 Mac 不会被唤醒，也不改系统的唤醒计划。")
            }
        }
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
    @ObservedObject var settingsQueue: AgentRunSettingsQueue
    var onSettled: () -> Void = {}
    private var id: String { agent["id"].string ?? "" }
    var body: some View {
        let current = settingsQueue.notifications(fallback: PhoneAgentComputer.notifications(agent))
        let locked = !model.canRun || !model.transportReady || !model.pending.isEmpty || settingsQueue.heldWrite != nil
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top, spacing: 4) {
                Text("适用于桌面端和浏览器通知，也适用于 iPhone 和 iPad 的锁屏提醒。")
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                HintButton(label: "通知范围", text: "这些开关适用于这个 Agent 的话题和定时运行通知。iPhone 和 iPad 需要在「设置 › 通知」中为这台电脑开启锁屏提醒。完成和异常提醒还需打开「会话完成或异常时锁屏提醒」。")
            }
            ForEach(PhoneNotificationKind.allCases, id: \.self) { kind in
                AgentSwitch(title: kind.label, on: current[kind] ?? true, working: false, locked: locked) { on in
                    var next = current
                    next[kind] = on
                    let allOn = PhoneNotificationKind.allCases.allSatisfy { next[$0] ?? true }
                    let patchValue: NativeJSON = allOn
                        ? .null
                        : .object(Dictionary(uniqueKeysWithValues: PhoneNotificationKind.allCases.map { ($0.rawValue, .bool(next[$0] ?? true)) }))
                    settingsQueue.enqueue(
                        owner: id,
                        fields: ["notifications": patchValue],
                        model: model,
                        onSettled: onSettled
                    )
                }
            }
            if !model.canRun { Text("这台设备只能查看：它没有开始会话的权限。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
        }
        .accessibilityElement(children: .contain).accessibilityLabel("通知")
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
