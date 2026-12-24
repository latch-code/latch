import DeviceCheck
import LatchNativeCore
import SwiftUI
import UIKit
import UserNotifications

struct PhoneSettingsView: View {
    private enum Destination: Hashable { case harnessAccounts, hostDetail(String) }
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let addComputer: () -> Void
    @State private var path: [Destination] = []
    @ObservedObject private var push = PhonePush.shared
    @State private var copied = false
    @State private var copiedReset: Task<Void, Never>?
    @AppStorage(PhoneFaceID.key) private var faceID = false
    @State private var faceIDAvailable = true
    @State private var changingFaceID = false
    @AppStorage(PhoneComputerNotices.key) private var notifyOthers = false
    @AppStorage(PhoneQuestionReminders.enabledKey) private var questionReminders = true
    @AppStorage(PhoneFollowUpDefault.key) private var followUpDefault = PhoneFollowUpDefault.steer
    @State private var changingNotices = false
    @State private var noticesRefused = false
    @State private var sendingTestPush = false
    @State private var testPushFeedback: (ok: Bool, message: String)?
    @State private var usage: UsageTab?
    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section("电脑") {
                    ForEach(model.computerRows) { row in
                        NavigationLink {
                            PhoneHostDetail(host: row.host)
                        } label: {
                            LabeledContent(row.name, value: PhoneComputers.stateWords(row.state, lastSeen: row.lastSeen))
                        }
                    }
                    Button("添加电脑", systemImage: "plus", action: addComputer)
                }
                Section {
                    if model.snapshot["catalog"]["harnesses"].array.contains(where: { $0["presetId"].string != nil }) {
                        NavigationLink("Harness 账号", value: Destination.harnessAccounts)
                    }
                    Button { usage = .quota } label: {
                        HStack {
                            Text("额度与用量").foregroundStyle(PhoneTheme.ink)
                            Spacer()
                            Image(systemName: "chevron.forward")
                                .scaledFont(13, weight: .semibold, relativeTo: .footnote)
                                .foregroundStyle(Color(uiColor: .tertiaryLabel))
                                .accessibilityHidden(true)
                        }
                        .contentShape(Rectangle())
                    }
                }
                Section("对话") {
                    Picker("运行中默认发送方式", selection: $followUpDefault) {
                        Text("立即发送").tag(PhoneFollowUpDefault.steer)
                        Text("排队").tag(PhoneFollowUpDefault.queue)
                    }
                    DictationLanguagePicker()
                }
                Section {
                    Picker("中继连接省电", selection: Binding(
                        get: { model.paddingMode },
                        set: { model.setPaddingMode($0) }
                    )) {
                        Text("智能低功耗（推荐）").tag(NativePaddingMode.adaptive)
                        Text("恒定流量掩护").tag(NativePaddingMode.strict)
                    }
                } header: { Text("连接与省电") } footer: {
                    if model.paddingMode == .adaptive {
                        Text("仅作用于这台 \(model.thisDevice) 发起的中继连接（电脑端可在设置中单独调整）。对话、审批与停止操作仍保持全速掩护；静置后自动降低心跳频率，切入后台立即静默待机。")
                    } else {
                        Text("仅作用于这台 \(model.thisDevice) 发起的中继连接。始终保持每 250 毫秒恒定流量掩护，提供最高流量分析防护，但会增加电量与中继流量消耗。")
                    }
                }
                Section {
                    Toggle("查看会话前用 Face ID", isOn: Binding(get: { faceID }, set: { next in
                        changingFaceID = true
                        Task { _ = await PhoneFaceID.change(to: next); changingFaceID = false }
                    }))
                    .tint(PhoneTheme.accent)
                    .disabled(changingFaceID || (!faceID && !faceIDAvailable))
                } header: { Text("安全") } footer: {
                    if faceID { Text("查看会话内容前先通过 Face ID。离开 App 或过十分钟后，再查看时会再次询问。") }
                    else if !faceIDAvailable { Text("这台 \(model.thisDevice) 没有设置锁屏密码，无法打开。") }
                    else { Text("关闭时，拿着这台已解锁 \(model.thisDevice) 的人可以查看和操作电脑上的会话，直到这台 \(model.thisDevice) 被移除。") }
                }
                .onAppear { faceIDAvailable = PhoneFaceID.available }
                Section {
                    // Always here: a computer without push says so, rather than the row being missing. No field counts as none.
                    // The computer's current state decides what the row says, also when this phone registered before.
                    let pushOffer = PhonePushOffer(model.snapshot)
                    let pushOffered = pushOffer == .ready
                    let pushRouted = push.route(model.selectedHost) != nil
                    let hostKnown = model.snapshot["host"] != .null
                    let pushOn = pushOffer.on(routed: pushRouted, hostKnown: hostKnown)
                    let staleRoute = pushOffer.keepsStaleRegistration(routed: pushRouted, hostKnown: hostKnown)
                    if push.authorizationStatus == .denied {
                        HStack(spacing: 10) {
                            Image(systemName: "bell.slash.fill")
                                .foregroundStyle(PhoneTheme.amberIcon)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("系统通知权限已关闭")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                Text("开启后才能收到主屏幕角标与锁屏提醒。")
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer(minLength: 4)
                            Button("去开启") {
                                if let url = URL(string: UIApplication.openSettingsURLString) {
                                    UIApplication.shared.open(url)
                                }
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(PhoneTheme.accentText)
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                    } else if push.authorizationStatus == .notDetermined {
                        HStack(spacing: 10) {
                            Image(systemName: "bell.badge.fill")
                                .foregroundStyle(PhoneTheme.accentText)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("尚未开启系统通知权限")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                Text("允许后主屏幕图标角标与后台完成提醒才会生效。")
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer(minLength: 4)
                            Button("开启权限") {
                                Task { _ = await push.ensureLocalAuthorization() }
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(PhoneTheme.accentText)
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                    } else if push.badgeMode != .off && push.badgeDisabledInSystem {
                        HStack(spacing: 10) {
                            Image(systemName: "app.badge")
                                .foregroundStyle(PhoneTheme.amberIcon)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("系统设置里已关闭图标标记")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                Text("请到系统通知设置打开「标记」，主屏幕角标才会显示。")
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer(minLength: 4)
                            Button("去开启") {
                                if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                                    UIApplication.shared.open(url)
                                }
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(PhoneTheme.accentText)
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                    }
                    Toggle(isOn: Binding(get: { pushOn }, set: { next in
                        Task { await push.toggle(next, model: model) }
                    })) {
                        Text("\(model.currentComputerName) 的锁屏提醒")
                        if pushOffered, let via = pushViaLabel(model.snapshot["host"]["native"]["attentionPushVia"].string) {
                            Text(via)
                        }
                    }
                    .tint(PhoneTheme.accent)
                    .disabled(push.changing || !model.connected || !pushOffered && !pushOn)
                    let enabledChannels = Int(model.snapshot["host"]["native"]["pushChannels"]["enabledCount"].integer ?? 0)
                    if enabledChannels > 0 {
                        LabeledContent("低功耗推送通道", value: "电脑已启用 \(enabledChannels) 个")
                    }
                    if hostKnown, let reason = pushOffer.reason(model.currentComputerName) {
                        Text(reason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                    if staleRoute {
                        // Still registered from before: turning it off here tells the computer to stop, as the switch did.
                        Button("关掉之前开的锁屏提醒") { Task { await push.toggle(false, model: model, stale: true) } }
                            .disabled(push.changing || !model.connected)
                    }
                    if pushOn {
                        if push.route(model.selectedHost) != nil && !push.confirmed(model.selectedHost) {
                            Button("等待电脑确认 · 重试登记") { Task { await push.toggle(true, model: model) } }
                        }
                        if pushRouted && model.connected {
                            Button {
                                sendingTestPush = true
                                testPushFeedback = nil
                                Task {
                                    let result = await push.sendTestPush(model)
                                    sendingTestPush = false
                                    testPushFeedback = result
                                }
                            } label: {
                                HStack {
                                    Text(sendingTestPush ? "正在发送测试通知…" : "发送测试通知")
                                    Spacer()
                                    if sendingTestPush { ProgressView().controlSize(.small) }
                                }
                            }
                            .disabled(sendingTestPush || push.changing)
                            if let feedback = testPushFeedback {
                                Text(feedback.message)
                                    .font(PhoneTheme.caption)
                                    .foregroundStyle(feedback.ok ? PhoneTheme.muted : PhoneTheme.amberIcon)
                            }
                        }
                    }
                    Toggle("会话完成时提醒", isOn: Binding(get: { push.completions }, set: { next in
                        push.setCompletions(next)
                        if next { Task { _ = await push.ensureLocalAuthorization() } }
                        if pushRouted { Task { await push.sync(model) } }
                    })).tint(PhoneTheme.accent).disabled(push.changing)
                    Toggle("会话异常或失败时提醒", isOn: Binding(get: { push.failures }, set: { next in
                        push.setFailures(next)
                        if next { Task { _ = await push.ensureLocalAuthorization() } }
                        if pushRouted { Task { await push.sync(model) } }
                    })).tint(PhoneTheme.accent).disabled(push.changing)
                    Picker("图标角标", selection: Binding(
                        get: { push.badgeMode },
                        set: { next in
                            push.setBadgeMode(next)
                            if next != .off { Task { _ = await push.ensureLocalAuthorization() } }
                            if pushRouted { Task { await push.sync(model) } }
                        }
                    )) {
                        ForEach(PhoneBadgeMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    Toggle("前台会话提醒", isOn: Binding(get: { questionReminders }, set: { next in
                        questionReminders = next
                        if next { Task { _ = await push.ensureLocalAuthorization() } }
                    })).tint(PhoneTheme.accent)
                    Toggle("其他电脑等你处理时通知", isOn: Binding(get: { notifyOthers }, set: { next in
                        changingNotices = true; noticesRefused = false
                        Task {
                            let granted = await PhoneComputerNotices.change(to: next)
                            push.refreshAuthorizationStatus()
                            notifyOthers = PhoneComputerNotices.isOn; noticesRefused = next && !granted; changingNotices = false
                        }
                    })).tint(PhoneTheme.accent).disabled(changingNotices)
                } header: { Text("通知") } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if noticesRefused { Text("系统设置里没有允许 Latch 发通知。") }
                        else {
                            Text(push.badgeMode.explanation)
                            Text("使用 Latch 时以顶部横幅提醒其他会话的审批、提问、完成或异常，上滑可收起。支持实时活动的设备也会在灵动岛显示状态与耗时。")
                        }
                        if model.snapshot["host"]["native"]["attentionPreview"].bool {
                            Text("展开灵动岛可以看到工作会话名称和待审批操作。私有会话只显示通用提醒。")
                        }
                    }
                }
                .onAppear { push.refreshAuthorizationStatus() }
                Section("关于") {
                    LabeledContent("版本", value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")
                    Button {
                        LocalClipboard.copy(model.diagnostics())
                        copied = true
                        copiedReset?.cancel()
                        copiedReset = Task {
                            try? await Task.sleep(for: .seconds(2.5))
                            guard !Task.isCancelled else { return }
                            copied = false
                        }
                    } label: {
                        HStack {
                            Text("复制诊断信息").foregroundStyle(PhoneTheme.ink)
                            Spacer()
                            if copied {
                                Label("已复制", systemImage: "checkmark")
                                    .font(.subheadline)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .transition(.opacity)
                            }
                        }
                        .contentShape(Rectangle())
                        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: copied)
                    }
                    .sensoryFeedback(.success, trigger: copied) { _, now in now }
                    NavigationLink("开源许可") { LicensesView() }
                }
            }
            .navigationTitle("设置")
            .navigationDestination(for: Destination.self) { target in
                switch target {
                case .harnessAccounts:
                    PhoneHarnessAccounts()
                case let .hostDetail(id):
                    if let host = model.hosts.first(where: { $0.id == id }) ?? model.selectedHost {
                        PhoneHostDetail(host: host)
                    }
                }
            }
        }
        .sheet(item: $usage) { tab in UsageSheet(tab: tab).environmentObject(model) }
        #if LATCH_SCREENS
        .task(id: model.staged) {
            if model.staged, let tab = ScreensStage.usageTab { usage = tab }
            if model.staged, ScreensStage.scene == "harness-accounts" { path = [.harnessAccounts] }
            if model.staged, ScreensStage.scene == "host-connection-options", let id = model.selectedHost?.id {
                path = [.hostDetail(id)]
            }
        }
        #endif
    }
    private func pushViaLabel(_ via: String?) -> String? {
        switch via {
        case "direct": "直连 APNs"
        case "relay-bridge": "经中继推送桥"
        default: nil
        }
    }
}

private struct PhoneHarnessAccounts: View {
    @EnvironmentObject private var model: PhoneModel

    var body: some View {
        let saved = model.snapshot["catalog"]["harnesses"].array.filter { harness in
            harness["offer"] == .null && harness["id"].string != nil && harness["presetId"].string != nil
        }
        let groups = Dictionary(grouping: saved.filter(isPresetAccount)) { $0["presetId"].string ?? "" }
        List {
            Section {
                if saved.isEmpty { Text("还没有已绑定的账号").foregroundStyle(.secondary) }
                ForEach(saved) { harness in
                    let preset = harness["presetId"].string ?? ""
                    let accounts = groups[preset, default: []]
                    if isPresetAccount(harness) && accounts.count > 1 {
                        if accounts.first?.id == harness.id {
                            PresetAccountRows(preset: preset, accounts: accounts)
                        }
                    } else {
                        HarnessAccountRow(harness: harness)
                    }
                }
            } footer: {
                Text("要添加或管理账号，请在这台 Mac 的 Latch 桌面端打开「设置」里的「Harness」。")
            }
        }
        .disclosureGroupStyle(.automatic)
        .navigationTitle("Harness 账号")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func isPresetAccount(_ harness: NativeJSON) -> Bool {
        // The native catalog marks separate accounts and identifies the saved default by its canonical preset ID.
        harness["account"].bool || harness.id == harness["presetId"].string
    }
}

private struct PresetAccountRows: View {
    let preset: String
    let accounts: [NativeJSON]
    @State private var expanded = true

    var body: some View {
        let brand = PhoneStart.presetName(preset)
        DisclosureGroup(isExpanded: $expanded) {
            ForEach(accounts) { harness in
                HarnessAccountRow(harness: harness, groupName: brand ?? preset)
                    .padding(.leading, 8)
            }
        } label: {
            HStack {
                EngineTile(mark: brand == nil ? nil : preset, size: 20)
                Text(brand ?? preset)
                Spacer()
                Text("\(accounts.count) 个账号").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

private struct HarnessAccountRow: View {
    let harness: NativeJSON
    var groupName: String? = nil

    var body: some View {
        let name = PhoneStart.engineName(harness)
        let prefix = groupName.map { $0 + " · " }
        let alias = if let prefix, name.hasPrefix(prefix), name.count > prefix.count { String(name.dropFirst(prefix.count)) } else { name }
        let isDefault = groupName != nil && !harness["account"].bool
        let showsDefaultName = isDefault && name == groupName
        HStack {
            if groupName == nil { EngineTile(mark: PhoneStart.mark(harness), size: 20) }
            Text(showsDefaultName ? "默认账号" : alias)
            if isDefault && !showsDefaultName {
                Text("默认").font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/**
 * What a computer's signed address book offers, for this page's labels and buttons only: dialling verifies the book
 * itself. Reading it verifies a signature, so one reading serves until the stored book changes, and for a minute at
 * most, since a book and its relay passes also expire.
 */
@MainActor private final class PhoneHostWays {
    private var read: (host: String, book: String, generation: UInt64, hash: Data, minute: Int, relayCount: Int, lan: Bool)?
    func of(_ host: RegisteredHost, in model: PhoneModel) -> (relayCount: Int, lan: Bool) {
        let device = host.device, minute = Int(Date().timeIntervalSince1970 / 60)
        if let read, read.host == host.id, read.generation == device.bookGeneration, read.hash == device.bookHash,
           read.book == device.signedAddressBook, read.minute == minute { return (read.relayCount, read.lan) }
        let relayCount = model.configuredRelayCount(for: host), lan = model.hasConfiguredLAN(for: host)
        read = (host.id, device.signedAddressBook, device.bookGeneration, device.bookHash, minute, relayCount, lan)
        return (relayCount, lan)
    }
}

private struct PhoneHostDetail: View {
    private enum Removal {
        case disconnect, forget
        var action: String { self == .disconnect ? "解除配对" : "移除" }
    }
    private enum PathSwitch { case relay, direct }
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let host: RegisteredHost
    @State private var removal: Removal?
    @State private var working = false
    @State private var switching: PathSwitch?
    @State private var failed: Removal?
    @State private var directFailed = false
    @State private var relayFailed = false
    /** How the live connection reaches this computer, read again with each new connection. */
    @State private var pathKind: NativePathCandidate.Kind?
    private var row: PhoneComputerRow? { model.computerRows.first { $0.id == host.id } }
    private var currentHost: RegisteredHost { row?.host ?? host }
    private var name: String { row?.name ?? host.name }
    private var connectedHere: Bool { model.selectedHost?.id == host.id && model.connected && !model.restoringTransport }
    private var connectingHere: Bool { model.selectedHost?.id == host.id && ((!model.connected && !model.offline) || model.restoringTransport) }
    private var effectivePathKind: NativePathCandidate.Kind? {
        guard model.selectedHost?.id == host.id else { return nil }
        return model.activePathKind ?? pathKind
    }
    @State private var ways = PhoneHostWays()
    private var relayCount: Int { ways.of(currentHost, in: model).relayCount }
    private var hasRelay: Bool { relayCount > 0 }
    private var hasLAN: Bool { ways.of(currentHost, in: model).lan }
    private var connectionMode: NativeConnectionMode { model.connectionMode(for: host.id).effective(hasRelay: hasRelay) }

    var body: some View {
        Form {
            Section {
                LabeledContent("名称", value: name)
                LabeledContent("状态", value: model.selectedHost?.id == host.id && model.restoringTransport
                    ? "正在重连…"
                    : PhoneComputers.stateWords(row?.state, lastSeen: row?.lastSeen))
                if connectedHere, let kind = effectivePathKind {
                    LabeledContent("当前路径", value: kind == .direct ? "局域网直连" : "经中继")
                }
                if relayCount > 0 {
                    LabeledContent("可用中继", value: "\(relayCount) 个节点")
                }
            }
            Section {
                if hasRelay {
                    Picker("连接偏好", selection: Binding(
                        get: { connectionMode },
                        set: { model.setConnectionMode($0, for: currentHost) }
                    )) {
                        ForEach(NativeConnectionMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .disabled(working || switching != nil)
                } else {
                    LabeledContent("连接偏好", value: "仅局域网直连")
                }
            } header: {
                Text("连接方式")
            } footer: {
                Text(hasRelay ? connectionMode.explanation : "这台电脑未配置中继，仅支持在同一局域网内直连。")
            }
            if !connectedHere && !connectingHere {
                Section {
                    Button(row?.state == .online ? "连接\(name)" : "智能重连") {
                        directFailed = false; relayFailed = false
                        Task { await model.retryComputer(host.id) }
                    }.disabled(working || switching != nil || model.busy || row == nil)
                    if hasRelay {
                        Button {
                            guard let row else { return }
                            switching = .relay; relayFailed = false; directFailed = false
                            Task {
                                relayFailed = !(await model.reconnectViaRelay(row.host))
                                switching = nil
                            }
                        } label: {
                            HStack {
                                Text("经中继重连")
                                if switching == .relay { Spacer(); ProgressView().controlSize(.small) }
                            }
                        }.disabled(working || switching != nil || row == nil)
                    }
                    if hasLAN {
                        Button {
                            guard let row else { return }
                            switching = .direct; directFailed = false; relayFailed = false
                            Task {
                                directFailed = !(await model.reconnectUsingBook(row.host))
                                switching = nil
                            }
                        } label: {
                            HStack {
                                Text("用\(name)的局域网地址重连")
                                if switching == .direct { Spacer(); ProgressView().controlSize(.small) }
                            }
                        }.disabled(working || switching != nil || row == nil)
                    }
                } footer: {
                    if relayFailed {
                        Text("经中继暂时无法连上\(name)。请检查网络，或确认电脑端 Latch 正在运行。")
                    } else if directFailed {
                        Text("局域网地址没有连上\(name)。请确认在同一局域网且允许设备互访，或改用中继重连。")
                    } else {
                        Text("如果\(name)的地址已变，可以重新扫它显示的二维码。")
                    }
                }
            } else if connectedHere && ((effectivePathKind == .direct && hasRelay) || (effectivePathKind == .relay && hasLAN && connectionMode != .relayOnly)) {
                Section {
                    if effectivePathKind == .direct && hasRelay {
                        Button {
                            switching = .relay; relayFailed = false; directFailed = false
                            Task {
                                relayFailed = !(await model.reconnectViaRelay(currentHost))
                                switching = nil
                            }
                        } label: {
                            HStack {
                                Text("改用中继连接")
                                if switching == .relay { Spacer(); ProgressView().controlSize(.small) }
                            }
                        }.disabled(working || switching != nil || model.busy)
                    }
                    if effectivePathKind == .relay && hasLAN && connectionMode != .relayOnly {
                        Button {
                            switching = .direct; directFailed = false; relayFailed = false
                            Task {
                                directFailed = !(await model.reconnectUsingBook(currentHost))
                                switching = nil
                            }
                        } label: {
                            HStack {
                                Text("改用局域网直连")
                                if switching == .direct { Spacer(); ProgressView().controlSize(.small) }
                            }
                        }.disabled(working || switching != nil || model.busy)
                    }
                } footer: {
                    if relayFailed {
                        Text("中继暂时不可用，已保持当前局域网连接。")
                    } else if directFailed {
                        Text("局域网地址暂不可达，已保持当前中继连接。")
                    } else {
                        Text("切换连接路径时保留当前会话与草稿，不会中断正在运行的任务。")
                    }
                }
            } else if connectingHere && hasRelay {
                Section {
                    Button {
                        switching = .relay; relayFailed = false
                        Task {
                            relayFailed = !(await model.reconnectViaRelay(currentHost))
                            switching = nil
                        }
                    } label: {
                        HStack {
                            Text("改用中继立即重连")
                            if switching == .relay { Spacer(); ProgressView().controlSize(.small) }
                        }
                    }.disabled(working || switching != nil)
                } footer: {
                    if relayFailed { Text("中继暂未连上，正在继续尝试重连。") }
                }
            }
            if !connectingHere {
                Section {
                    if connectedHere {
                        Button("解除配对", role: .destructive) { removal = .disconnect }.disabled(working || switching != nil)
                    } else {
                        Button("从这台设备移除", role: .destructive) { removal = .forget }
                            .disabled(working || switching != nil || model.busy || row == nil)
                    }
                } footer: {
                    if failed == .disconnect { Text("没有解除配对。连上\(name)后再试一次。") }
                    else if failed == .forget, row != nil { Text("未能完成移除。请根据当前连接状态重试。") }
                }
            }
        }
        .navigationTitle(name).navigationBarTitleDisplayMode(.inline)
        .task(id: connectedHere ? model.installedTransport : nil) {
            pathKind = connectedHere ? await model.workspace?.installedPathKind() : nil
        }
        .alert("\(removal?.action ?? "")「\(name)」？", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
               presenting: removal) { action in
            Button(action.action, role: .destructive) {
                working = true; failed = nil
                Task {
                    let done = action == .disconnect ? await model.disconnect(host) : await model.forgetComputer(host)
                    working = false
                    if done { dismiss() }
                    else if model.storeState == .ready { failed = action }
                }
            }
            Button("取消", role: .cancel) {}
        } message: { action in
            if action == .disconnect { Text("之后要在\(name)上重新扫码才能连接。") }
            else { Text("会清除这台\(model.thisDevice)上保存的连接资料和缓存。\(name)上的设备记录会保留。需要时可以重新扫码连接。") }
        }
    }
}

/** Real platform APIs, called only with a Host-provided challenge hash and a fully enabled Host contract. */
actor NativeAppAttestHook {
    private let service = DCAppAttestService.shared
    func createKey() async throws -> String {
        guard service.isSupported else { throw NativeFailure.unsupported }
        let id = try await service.generateKey()
        guard !id.isEmpty, id.utf8.count <= 512 else { throw NativeFailure.invalidRecord }; return id
    }
    func attest(keyId: String, challengeHash: Data) async throws -> Data {
        guard service.isSupported, challengeHash.count == 32, !keyId.isEmpty, keyId.utf8.count <= 512 else { throw NativeFailure.unsupported }
        let data = try await service.attestKey(keyId, clientDataHash: challengeHash)
        guard data.count <= 262_144 else { throw NativeFailure.invalidRecord }; return data
    }
    func assertion(keyId: String, challengeHash: Data) async throws -> Data {
        guard service.isSupported, challengeHash.count == 32, !keyId.isEmpty, keyId.utf8.count <= 512 else { throw NativeFailure.unsupported }
        let data = try await service.generateAssertion(keyId, clientDataHash: challengeHash)
        guard data.count <= 65_536 else { throw NativeFailure.invalidRecord }; return data
    }
}

/** 开源许可: the notices and licence texts of what the App carries, read from its own bundle. */
struct LicensesView: View {
    static let files = [("版权与声明", "NOTICE-brands"), ("来源", "SOURCES"), ("Apache License 2.0", "LICENSE-Apache-2.0"), ("LobeHub Icons（MIT）", "LICENSE-lobe-icons"), ("MermaidKit（MIT）", "LICENSE-MermaidKit")]
    var body: some View {
        List(Self.files, id: \.1) { title, name in
            NavigationLink(title) { LicenseText(title: title, name: name) }
        }.navigationTitle("开源许可").navigationBarTitleDisplayMode(.inline)
    }
}

private struct LicenseText: View {
    let title: String
    let name: String
    var body: some View {
        Group {
            if let text = Bundle.main.url(forResource: name, withExtension: "txt").flatMap({ try? String(contentsOf: $0, encoding: .utf8) }), !text.isEmpty {
                ScrollView {
                    Text(text).scaledFont(12, design: .monospaced, relativeTo: .caption).foregroundStyle(PhoneTheme.ink2).frame(maxWidth: .infinity, alignment: .leading).padding(16)
                        .textSelection(.enabled)
                }
            } else {
                PhoneStateView(title: "读不到这份文本", detail: "缺少 \(name).txt", symbol: "doc.questionmark", tone: .failure)
            }
        }.navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    }
}
