import LatchNativeCore
import SwiftUI
import UIKit

struct PhoneRootView: View {
    @EnvironmentObject private var model: PhoneModel
    @State private var scan = false
    @ObservedObject private var push = PhonePush.shared
    @Environment(\.scenePhase) private var pushPhase
    /** 额度与用量, asked for by a quota widget. */
    @State private var quota = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private enum Opening { case launching, returning, conversation }
    /** The waiting screen whose words just appeared: it stays its shortest time, so words arriving late do not blink. */
    @State private var heldOpening: Opening?
    private var opening: Opening? {
        guard model.storeState == .opening else { return heldOpening }
        guard model.reopening else { return .launching }
        return model.resumingSessionAfterLock ? .conversation : .returning
    }
    private var hasComputers: Bool {
        #if LATCH_SCREENS
        if model.staged { return true }
        #endif
        return !(model.hosts.isEmpty && model.selectedHost == nil)
    }
    private var removedTitle: LocalizedStringKey { "这台 Mac 已移除这台 \(model.thisDevice)" }
    var body: some View {
        ZStack {
            // What the fades below cross over, so neither half shows the bare window.
            PhoneTheme.canvas.ignoresSafeArea()
            if let opening {
                waiting(opening).transition(.opacity)
            } else {
                opened.transition(.opacity)
            }
        }
        // Only arriving fades: a lock takes the content down in the same frame.
        .animation(opening == nil && !reduceMotion ? PhoneMotion.fading(.enter, reduce: false) : nil, value: opening == nil)
        .task(id: heldOpening) {
            guard heldOpening != nil else { return }
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            heldOpening = nil
        }
        #if LATCH_SCREENS
        .overlay {
            if ScreensStage.scene == "brands" { BrandsSheet() }
            else if ScreensStage.scene == "licenses" { NavigationStack { LicensesView() } }
        }
        #endif
        .fullScreenCover(isPresented: Binding(get: { scan || model.pairing != nil }, set: { if !$0 { scan = false } })) {
            // A cover is its own presentation; it is handed the model rather than trusting inheritance.
            PairingView(scanning: scan) { scan = false }.environmentObject(model)
        }
        .modifier(QuestionLiveActivityObserver())
        // Ordinary failures and undo pass at the top, above sheets too; what needs a decision stays an alert below.
        .background(PhoneNoticeWindow(notices: model.notices))
        // A decision is felt when the Host's receipt arrives, and a failed tap when it fails; nothing streamed is felt.
        .sensoryFeedback(trigger: model.actionFeedback) { _, feedback in feedback?.sensory }
        .onChange(of: pushWatchKey, initial: true) { _, _ in pushChanged() }
        .alert("后台提醒", isPresented: Binding(get: { push.message != nil }, set: { if !$0 { push.message = nil } })) {
            Button("好") { push.message = nil }
        } message: { Text(push.message ?? "") }
        .onOpenURL { url in
            let parts = url.pathComponents.filter { $0 != "/" }
            if url.scheme == LatchLink.scheme && url.host == "pending" && parts.count == 3,
               let intent = PhonePushHint.Intent(pathComponent: parts[2]), let hint = PhonePushHint(route: parts[0], ticket: parts[1], intent: intent) {
                #if LATCH_SCREENS
                if model.staged { ScreensStage.notePendingLink(hint) }
                #endif
                push.visit(hint)
            } else if url == LatchQuestionAttributes.listLink {
                model.openPendingList()
            } else if url == LatchQuestionAttributes.runningLink {
                Task { await model.openPendingRunning() }
            } else if url == LatchQuestionAttributes.settledLink {
                Task { await model.openPendingSettled() }
            } else if url == LatchQuestionAttributes.decisionLink || url == LatchQuestionAttributes.link {
                Task { await model.requestPendingQuestion() }
            } else if url == LatchLink.quota {
                // A cold start is still opening its store; the sheet shows what arrives.
                if model.storeState == .opening || hasComputers { quota = true }
            } else if PairingInvitation.recognizes(url.absoluteString) {
                Task { await model.beginPairing(payload: url.absoluteString) }
            }
        }
        .sheet(isPresented: $quota) { UsageSheet().environmentObject(model) }
        .alert(removedTitle, isPresented: $model.removedByMac) {
            Button("好") {}
        } message: { Text("需要时在 Mac 上重新扫码。") }
        .alert("暂时无法完成", isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })) {
            Button("知道了") { model.error = nil }
        } message: { Text(model.error ?? "") }
        .onReceive(NotificationCenter.default.publisher(for: .latchStatusHint)) { _ in Task { await model.refresh() } }
        .onReceive(NotificationCenter.default.publisher(for: .latchOpenOther)) { note in
            guard let computer = note.userInfo?["computer"] as? String, let session = note.userInfo?["session"] as? String else { return }
            Task { await model.requestOther(computer: computer, session: session) }
        }
        #if LATCH_SCREENS
        .onChange(of: model.staged) { _, _ in if ScreensStage.scanning { scan = true } }
        #endif
    }
    private var opensPush: Bool { (push.hint != nil || push.pendingLocalTarget != nil) && model.pairing == nil }
    @ViewBuilder private func waiting(_ opening: Opening) -> some View {
        if opening == .conversation {
            // Debounced conversation outline: quick vault reopen swaps straight to the real session with zero flash.
            PhoneLoadingSkeleton(style: .conversation, label: "正在重新连接…", immediate: false, showing: { hold(opening) })
                .background(PhoneTheme.canvas)
        } else {
            PhoneWaitingState(title: opening == .returning ? "正在恢复…" : "正在打开 Latch", immediate: false, showing: { hold(opening) })
                .background(PhoneTheme.canvas)
        }
    }
    /** The store may have opened while this screen fades out; then its words stay away. */
    private func hold(_ opening: Opening) -> Bool {
        guard model.storeState == .opening else { return false }
        heldOpening = opening
        return true
    }
    @ViewBuilder private var opened: some View {
        switch model.storeState {
        case .opening:
            EmptyView()
        case let .unavailable(failure):
            #if targetEnvironment(simulator)
            let advice = "请在 iPhone 或 iPad 真机上打开"
            #else
            let advice = failure.advice
            #endif
            PhoneStateView(title: "无法打开安全存储", detail: advice, symbol: "lock.circle",
                action: ("重试", { Task { await model.open() } }), tone: .failure, hint: failure.code)
                .background(PhoneTheme.canvas)
        case .ready:
            if hasComputers {
                RootTabs(addComputer: { scan = true }).modifier(PhoneQuestionReminders())
                    .overlay(alignment: .top) {
                        ZStack {
                            if opensPush { PushOpeningBanner(push: push) }
                        }
                        .animation(PhoneMotion.moving(.enter, reduce: reduceMotion), value: opensPush)
                    }
            }
            else {
                PairingWelcome { scan = true }
                    .padding(32)
                    .frame(maxWidth: 460)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(PhoneTheme.canvas)
            }
        }
    }
    private struct PushWatchKey: Equatable {
        let revision: Int
        let storeReady: Bool
        let connected: Bool
        let transportReady: Bool
        let restoringTransport: Bool
        let busy: Bool
        let isHolding: Bool
        let resumingHold: Bool
        let returningFromPark: Bool
        let awaitingReturnSnapshot: Bool
        let hasLiveSnapshot: Bool
        let tasksComplete: Bool
        let reopeningContent: Bool
        let hasPendingLocal: Bool
        let hostId: String?
        let offered: [Bool]
        let hasContentWindow: Bool
        let privateConfirmed: Bool
        let phase: ScenePhase
    }
    private var pushWatchKey: PushWatchKey {
        PushWatchKey(
            revision: push.revision,
            storeReady: model.storeState == .ready,
            connected: model.connected,
            transportReady: model.transportReady,
            restoringTransport: model.restoringTransport,
            busy: model.busy,
            isHolding: model.isHolding,
            resumingHold: model.resumingHold,
            returningFromPark: model.returningFromPark,
            awaitingReturnSnapshot: model.awaitingReturnSnapshot,
            hasLiveSnapshot: model.hasLiveSnapshot,
            tasksComplete: model.snapshot["tasksComplete"].bool,
            reopeningContent: model.reopeningContent,
            hasPendingLocal: push.pendingLocalTarget != nil,
            hostId: model.selectedHost?.id,
            offered: model.cachedPushOffered(),
            hasContentWindow: model.hasContentWindow,
            privateConfirmed: model.privateSnapshot.confirmed,
            phase: pushPhase
        )
    }
    private func pushChanged() {
        push.updateForegroundContext(model: model, active: pushPhase == .active)
        if pushPhase == .active {
            push.refreshAuthorizationStatus()
            Task { await push.open(model); await push.sync(model) }
        } else {
            Task { await push.syncActivities(model); await push.syncTokenOnly(model) }
        }
    }

}

/**
 * A tapped notification waiting for its computer: said, with 取消, rather than the App jumping somewhere later without
 * warning. After a while it says it is still waiting, and opens once the computer is there.
 */
private struct PushOpeningBanner: View {
    @EnvironmentObject private var model: PhoneModel
    @ObservedObject var push: PhonePush
    @State private var waitedLong = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var computer: String {
        let host = push.targetHost(in: model.hosts)
        return host.map(model.computerName) ?? model.currentComputerName
    }
    private var bannerTaskKey: String {
        if let hint = push.hint { return "remote:\(hint.route):\(hint.ticket)" }
        if let local = push.pendingLocalTarget { return "local:\(local.computer):\(local.session)" }
        return ""
    }
    var body: some View {
        HStack(spacing: 10) {
            if waitedLong { Image(systemName: "clock").foregroundStyle(PhoneTheme.muted).accessibilityHidden(true) }
            else { ProgressView().controlSize(.small).accessibilityHidden(true) }
            Text(waitedLong ? "提醒会在 \(computer) 连上后打开" : "正在打开提醒 · 连接 \(computer) 中")
                .font(.subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button { push.cancelPendingByUser(force: true) } label: {
                Text("取消").font(.subheadline.weight(.semibold)).padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain).foregroundStyle(PhoneTheme.accentText).accessibilityHint("不再打开这条提醒")
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 4)
        .background {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            ZStack {
                shape.fill(.regularMaterial)
                shape.fill(PhoneTheme.pop.opacity(colorScheme == .dark ? 0.86 : 0.90))
            }
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.44 : 0.13), radius: 14, y: 6)
            .overlay { shape.strokeBorder(PhoneTheme.lineStrong, lineWidth: 0.75) }
        }
        .frame(maxWidth: 460).padding(.horizontal, 12).padding(.top, 8)
        .opacity(waitedLong ? 0.92 : 1)
        .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
        .accessibilityElement(children: .contain)
        .task(id: bannerTaskKey) {
            waitedLong = false
            try? await Task.sleep(for: .seconds(15))
            if !Task.isCancelled { waitedLong = true }
        }
    }
}

/** A stop or a rejection whose result never came back; it keeps its request identity until the Host answers or user abandons it. */
struct ControlPendingBar: View {
    @EnvironmentObject private var model: PhoneModel
    @State private var confirmingAbandon = false

    private var title: String {
        let path = model.controlPending["path"].string ?? ""
        if path.hasSuffix("/cancel") { return "上次停止结果待确认" }
        if path.hasPrefix("/link/api/approvals/") { return "上次拒绝结果待确认" }
        return "上次操作结果待确认"
    }

    private var detail: String {
        if !model.transportReady {
            if model.hasVisibleReconnectSurface {
                return "连上后可沿用原请求重试，不会重复执行"
            }
            return model.restoringTransport
                ? "正在恢复连接，连上后可沿用原请求重试"
                : "\(model.currentComputerName) 不在线，连上后可沿用原请求重试"
        }
        return "未收到电脑回执，重试沿用原请求，不会重复执行"
    }

    var body: some View {
        // The record of a control is saved before it is sent, so while it is out there is nothing yet to confirm.
        if model.controlPending != .null && model.controlsInFlight.isEmpty {
            PendingWriteCard(title: title, detail: detail) {
                Button("重试这次操作") { Task { await model.retryControl() } }
                    .buttonStyle(PendingWritePillButtonStyle(emphasis: .primary))
                    .disabled(model.busy || !model.transportReady)
                Button("放弃等待") { confirmingAbandon = true }
                    .buttonStyle(PendingWritePillButtonStyle(emphasis: .secondary))
                    .disabled(model.busy)
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 12)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity)
            .confirmationDialog("放弃等待这次操作？", isPresented: $confirmingAbandon) {
                Button("放弃等待", role: .destructive) { Task { await model.abandonPendingControl() } }
                Button("取消", role: .cancel) {}
            } message: {
                Text("只在这台设备上放下待确认状态，电脑可能已经收到并处理。放弃后请查看会话确认最新状态。")
            }
        }
    }
}

/** Code, 我的 Agent, 应用 and 设置, as the web's phone bar has them; a place the Host stops offering falls back to Code. */
private struct RootTabs: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var scheme
    let addComputer: () -> Void
    var body: some View {
        let tabsDerived = model.cachedTabsDerived(selected: model.tab)
        let entries = tabsDerived.entries
        let shown = entries.contains { $0.id == model.tab } ? model.tab : .code
        let dot = tabsDerived.codeDot, agentsDot = tabsDerived.agentsDot
        TabView(selection: Binding(get: { shown }, set: { next in
            // Only an explicit user tap on another tab cancels a waiting notification; programmatic tab restoration
            // during connect/reconnect must never wipe the user's tapped notification target.
            if next != model.tab { PhonePush.shared.cancelPendingByUser() }
            // Code shows Code's sessions: a topic of 我的 Agent left open there is closed on the way back, as the web's switch does.
            if next != .code, model.workItemsShown, model.workPath.contains(where: { $0.openedSession != nil }) {
                model.setWorkPath(model.workPath.filter { $0.openedSession == nil })
            }
            if next == .code, PhoneSpaces.belongsElsewhere(model.snapshot, sessionId: model.sessionId, from: .code) { model.closeSession() }
            model.tab = next
        })) {
            ForEach(entries) { entry in
                page(entry.id)
                    .tabItem {
                        // Not a count and not the system's red badge: amber says something waits on you in Code.
                        if entry.id == .code && dot { Label { Text(entry.label) } icon: { Self.dotted(entry.symbol, scheme: scheme) }.accessibilityValue("有等你处理") }
                        else if entry.id == .agents && agentsDot { Label { Text(entry.label) } icon: { Self.dotted(Self.agentsImage, scheme: scheme) }.accessibilityValue("有等你处理") }
                        else if entry.id == .agents { Label { Text(entry.label) } icon: { Self.agentsMark } }
                        else { Label { Text(entry.label) } icon: { Self.symbol(entry.symbol) } }
                    }
                    // One family of line icons: the bar does not fill the selected one.
                    .environment(\.symbolVariants, .none)
                    .tag(entry.id)
            }
        }
        .tint(PhoneTheme.ink)
    }
    @ViewBuilder private func page(_ tab: PhoneTab) -> some View {
        switch tab {
        case .code: InboxView()
        case .agents: AgentsTabView()
        case .apps: AppsTabView()
        case .settings: PhoneSettingsView(addComputer: addComputer)
        }
    }
    /** The bar's icons are drawn at one size and weight, so the drawn face and the SF Symbols beside it match. */
    private static let barSymbol = UIImage.SymbolConfiguration(pointSize: 18, weight: .regular)
    private static func symbol(_ name: String) -> Image {
        Image(uiImage: (UIImage(systemName: name, withConfiguration: barSymbol) ?? UIImage()).withRenderingMode(.alwaysTemplate))
    }
    /**
     * 我的 Agent's tab glyph, in this one place: the avatar's curly-brace face with dot eyes, `{··}`, as a monochrome
     * template the bar tints. Its paths are the avatar's (`FaceGeometry`), cropped to the face itself so its height is the symbols' cap height and stroked at
     * the SF Symbols' regular weight beside it.
     */
    private enum AgentsGlyph {
        static let brackets = FaceGeometry.brackets["curly"] ?? []
        /** The avatar's dot eyes, set a little low as there, sized to the thinner line. */
        static let eyes = FaceGeometry.eyeX.map { FaceGeometry.dot($0, 21.2, 1.6) }
        /** The face's own box on the 40 grid, its stroke included: as tall as the gear's cap height. */
        static let box = CGRect(x: 7.9, y: 11.1, width: 24.2, height: 18.8)
        /** In points: the line SF Symbols draw at regular weight at the bar's 18 pt, so the face has the symbols' weight. */
        static let strokePoints: CGFloat = 1.6
    }
    private static let agentsMark = Image(uiImage: agentsImage.withRenderingMode(.alwaysTemplate))
    private static let agentsImage: UIImage = {
        let reference = UIImage(systemName: "gearshape", withConfiguration: barSymbol) ?? UIImage()
        let unit = max(reference.size.height, 20) / AgentsGlyph.box.height
        let grid = CGRect(x: 0, y: 0, width: 40 * unit, height: 40 * unit)
        let image = UIGraphicsImageRenderer(size: CGSize(width: AgentsGlyph.box.width * unit, height: AgentsGlyph.box.height * unit)).image { context in
            let cg = context.cgContext
            // The 40 grid at this size, moved so the face's box is the image.
            cg.translateBy(x: -AgentsGlyph.box.minX * unit, y: -AgentsGlyph.box.minY * unit)
            cg.setStrokeColor(UIColor.black.cgColor); cg.setFillColor(UIColor.black.cgColor)
            cg.setLineWidth(AgentsGlyph.strokePoints); cg.setLineCap(.round); cg.setLineJoin(.round)
            for d in AgentsGlyph.brackets { cg.addPath(GridPath(d: d).path(in: grid).cgPath); cg.strokePath() }
            for d in AgentsGlyph.eyes { cg.addPath(GridPath(d: d).path(in: grid).cgPath); cg.fillPath() }
        }
        return image
    }()

    /** The tab's symbol in the bar's unselected ink with an amber dot at its corner; cached per scheme to avoid per-render bitmap allocation. */
    private static let dottedAgentsLight = renderDotted(agentsImage, dark: false)
    private static let dottedAgentsDark = renderDotted(agentsImage, dark: true)
    @MainActor private static var dottedSymbolCache: [String: Image] = [:]

    @MainActor private static func dotted(_ symbol: String, scheme: ColorScheme) -> Image {
        let key = "\(symbol)|\(scheme == .dark ? "d" : "l")"
        if let hit = dottedSymbolCache[key] { return hit }
        let rendered = renderDotted(UIImage(systemName: symbol, withConfiguration: barSymbol) ?? UIImage(), dark: scheme == .dark)
        dottedSymbolCache[key] = rendered
        return rendered
    }
    private static func dotted(_ base: UIImage, scheme: ColorScheme) -> Image {
        if base === agentsImage { return scheme == .dark ? dottedAgentsDark : dottedAgentsLight }
        return renderDotted(base, dark: scheme == .dark)
    }
    private static func renderDotted(_ base: UIImage, dark: Bool) -> Image {
        let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
        let ink = UIColor.label.resolvedColor(with: traits), amber = UIColor(PhoneTheme.amberIcon).resolvedColor(with: traits)
        let dot: CGFloat = 7, size = CGSize(width: base.size.width + dot / 2, height: base.size.height + dot / 2)
        let image = UIGraphicsImageRenderer(size: size).image { _ in
            base.withTintColor(ink, renderingMode: .alwaysOriginal).draw(at: CGPoint(x: 0, y: dot / 2))
            amber.setFill()
            UIBezierPath(ovalIn: CGRect(x: size.width - dot, y: 0, width: dot, height: dot)).fill()
        }
        return Image(uiImage: image.withRenderingMode(.alwaysOriginal))
    }
}

extension View {
    /**
     * Drives the enclosing tab bar from UIKit's appearance transition on iOS 18+, so returning to a root list brings the
     * floating tab bar back with the pop animation instead of waiting for SwiftUI's toolbar preference pass after it ends.
     */
    @ViewBuilder func syncTabBar(hidden: Bool) -> some View {
        if #available(iOS 18, *) {
            background(TabBarVisibilityBridge(hidden: hidden).frame(width: 0, height: 0).allowsHitTesting(false))
        } else {
            toolbar(hidden ? .hidden : .automatic, for: .tabBar)
        }
    }
}

@available(iOS 18, *)
private struct TabBarVisibilityBridge: UIViewControllerRepresentable {
    let hidden: Bool
    func makeUIViewController(context: Context) -> Controller { Controller(hidden: hidden) }
    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.wantedHidden = hidden
        if controller.visible { controller.apply(animated: false) }
    }

    final class Controller: UIViewController {
        var wantedHidden: Bool
        private(set) var visible = false

        init(hidden: Bool) { self.wantedHidden = hidden; super.init(nibName: nil, bundle: nil) }
        required init?(coder: NSCoder) { fatalError("unused") }

        override func loadView() {
            let empty = UIView()
            empty.isUserInteractionEnabled = false
            empty.backgroundColor = .clear
            view = empty
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            visible = true
            let prior = tabBarController?.isTabBarHidden
            // A pushed page joins the window only after this call. Hiding here lets the bar leave with the push and
            // gives the page its final bottom inset on its first layout, instead of dropping the dock once it lands.
            // A page that is there when the app opens has no push to leave with, and its first layout is already
            // under way: a bar hidden in the middle of it can leave a lazy transcript measured at almost nothing,
            // stuck at its top. That page waits for its own window, as it did. The transition tells the two apart:
            // `animated` is false at the first appearance and also for a push the app starts itself.
            apply(animated: animated, requiresOwnWindow: transitionCoordinator == nil)
            if let prior, prior != wantedHidden, let coordinator = transitionCoordinator, coordinator.isInteractive {
                coordinator.notifyWhenInteractionChanges { [weak self] context in
                    guard let self, context.isCancelled else { return }
                    self.visible = false
                    self.tabBarController?.setTabBarHidden(prior, animated: true)
                }
            }
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            visible = true
            apply(animated: false)
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            visible = false
            guard wantedHidden, let bar = tabBarController, bar.view.window != nil, view.window != nil else { return }
            // A conversation leaving the phone's session split must not bring the bar back over the board page above it.
            guard !anotherVisiblePageHidesBar(in: bar) else { return }
            let presentingModal = bar.presentedViewController != nil
                || navigationController?.presentedViewController != nil
                || parent?.presentedViewController != nil
            guard !presentingModal else { return }
            if let to = transitionCoordinator?.viewController(forKey: .to) {
                guard to.presentingViewController == nil, !Self.containsHiddenBridge(in: to) else { return }
            }
            bar.setTabBarHidden(false, animated: animated)
            if let coordinator = transitionCoordinator, coordinator.isInteractive {
                coordinator.notifyWhenInteractionChanges { [weak self] context in
                    guard let self, context.isCancelled, let bar = self.tabBarController, bar.view.window != nil else { return }
                    bar.setTabBarHidden(self.wantedHidden, animated: true)
                }
            }
        }

        func apply(animated: Bool, requiresOwnWindow: Bool = true) {
            guard let bar = tabBarController, bar.view.window != nil, !requiresOwnWindow || view.window != nil,
                  bar.isTabBarHidden != wantedHidden else { return }
            bar.setTabBarHidden(wantedHidden, animated: animated)
        }

        private func anotherVisiblePageHidesBar(in controller: UIViewController) -> Bool {
            if let bridge = controller as? Controller, bridge !== self, bridge.visible, bridge.wantedHidden { return true }
            return controller.children.contains { anotherVisiblePageHidesBar(in: $0) }
        }

        private static func containsHiddenBridge(in controller: UIViewController) -> Bool {
            if let bridge = controller as? Controller, bridge.wantedHidden { return true }
            return controller.children.contains { containsHiddenBridge(in: $0) }
        }
    }
}
