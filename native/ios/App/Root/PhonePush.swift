import ActivityKit
import CryptoKit
import LatchNativeCore
import SwiftUI
import UIKit
import UserNotifications

/** Apple tokens stay in memory. Preferences contain only opaque routing handles for the computers opted in on this device. */
@MainActor final class PhonePush: ObservableObject {
    static let shared = PhonePush()
    private typealias Live = Activity<LatchQuestionAttributes>
    struct LocalTarget: Equatable, Sendable {
        let computer: String
        let session: String
    }
    @Published var hint: PhonePushHint?
    @Published var pendingLocalTarget: LocalTarget?
    @Published var message: String?
    @Published private(set) var revision = 0
    @Published private(set) var changing = false
    private(set) var token: Data?
    private var start: Data?
    private var startUpdates: Task<Void, Never>?
    private var activityUpdates: Task<Void, Never>?
    private var tokenUpdates: [String: Task<Void, Never>] = [:]
    private var acknowledged: [String: String] = [:]
    private var acknowledgedToken: [String: String] = [:]
    private var updating = false
    /** A notification is being opened now; a change of place meanwhile is the opening's own, not the person's. */
    private(set) var opening = false
    private var retryAfter: Date = .distantPast
    /** The last time hearing the Mac triggered a background push sync retry. */
    private var lastHeardAt: Date = .distantPast
    /** Host preference keys newly toggled on while awaiting the first APNs device token. */
    private var pendingRouteKeys: Set<String> = []
    /** By route: the SHA-256 of its preview key, never the key. Saves a Keychain read each time the Mac is heard. */
    private var previewSignatures: [String: String] = [:]
    /** The shortest spacing of the checks made because the Mac was heard. */
    static let heartbeat: TimeInterval = 5
    /** The Host's flags that decide what is registered; a change is checked at once. */
    static func offered(_ snapshot: NativeJSON) -> [Bool] {
        let native = snapshot["host"]["native"]
        return [native["attentionPush"].bool, native["attentionPreview"].bool, native["attentionEnvironment"].bool, native["attentionWithdraw"].bool]
    }
    /**
     * Which APNs environment this build's tokens belong to: the simulator's are sandbox; a build with no embedded profile
     * is from the App Store or TestFlight. Nil when a profile is there but names none, so the Host tries both.
     */
    static let environment: PhonePushEnvironment? = {
        #if targetEnvironment(simulator)
        return .sandbox
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") else { return .production }
        return (try? Data(contentsOf: url)).flatMap(PhonePushEnvironment.profile)
        #endif
    }()
    /** The environment to send, only to a Host whose request schemas accept it. */
    private static func environment(for snapshot: NativeJSON) -> PhonePushEnvironment? {
        snapshot["host"]["native"]["attentionEnvironment"].bool ? environment : nil
    }
    private static let preferences = "LatchBackgroundAttentionRoutes"
    static let completionsKey = "LatchBackgroundAttentionCompletions"
    static let failuresKey = "LatchBackgroundAttentionFailures"
    static let badgeModeKey = "LatchAppIconBadgeMode"
    private static let localNotifPromptedKey = "LatchLocalNotifPrompted"
    @Published private(set) var completions: Bool = (UserDefaults.standard.object(forKey: PhonePush.completionsKey) as? Bool) ?? true
    @Published private(set) var failures: Bool = {
        if let saved = UserDefaults.standard.object(forKey: PhonePush.failuresKey) as? Bool { return saved }
        return (UserDefaults.standard.object(forKey: PhonePush.completionsKey) as? Bool) ?? true
    }()
    @Published private(set) var badgeMode: PhoneBadgeMode = UserDefaults.standard.string(forKey: PhonePush.badgeModeKey)
        .flatMap(PhoneBadgeMode.init(rawValue:)) ?? .allUnread
    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var badgeDisabledInSystem = false
    private var requestingLocalAuth = false
    /** Memoized last SpringBoard icon badge so unchanged snapshots trigger zero XPC calls. */
    private var lastAppliedBadge: Int?
    var currentAppliedBadge: Int? { lastAppliedBadge }
    /** Monotonic generation preventing an older async `setBadgeCount` call from overwriting a newer count. */
    private var badgeSyncGeneration: UInt64 = 0
    /** Memoized delivered-notification retraction key so we never poll `getDeliveredNotifications()` redundantly. */
    private var lastRetractKey: String?
    /** Per-computer memoized session IDs already retracted since the last background/alert transition. */
    private var retractedSessionsByComputer: [String: Set<String>] = [:]
    /** Weak foreground model and current scene phase, evaluated live in `willPresent` to avoid stale suppression. */
    private weak var foregroundModel: PhoneModel?
    private var foregroundSceneActive = false
    private var routes: [String: String] { UserDefaults.standard.dictionary(forKey: Self.preferences) as? [String: String] ?? [:] }
    private func key(_ host: RegisteredHost) -> String { LinkBytes.hex(Data(SHA256.hash(data: Data(host.id.utf8)))) }
    func route(_ host: RegisteredHost?) -> String? { host.flatMap { routes[key($0)] } }
    /** Every route this phone registered, whichever computer it is for. */
    var knownRoutes: Set<String> { Set(routes.values) }
    func updateForegroundContext(model: PhoneModel, active: Bool) {
        foregroundModel = model
        foregroundSceneActive = active
    }
    func foregroundPresentation(isRemotePush: Bool, pushRoute: String?) -> PhoneForegroundNoticePresentation {
        let appActive = foregroundSceneActive && UIApplication.shared.applicationState == .active
        let currentRoute = appActive ? foregroundModel.flatMap { route($0.selectedHost) } : nil
        let transportReady = appActive && (foregroundModel?.transportReady == true)
        let privateVisible = appActive && (foregroundModel?.hasContentWindow == true) && (foregroundModel?.privateSnapshot.confirmed == true)
        return PhoneForegroundNoticePresentation.decide(
            isRemotePush: isRemotePush,
            pushRoute: pushRoute,
            activeForegroundRoute: currentRoute,
            transportReady: transportReady,
            privateContentVisible: privateVisible
        )
    }
    func setCompletions(_ next: Bool) {
        guard completions != next else { return }
        completions = next
        UserDefaults.standard.set(next, forKey: Self.completionsKey)
        changed()
    }
    func setFailures(_ next: Bool) {
        guard failures != next else { return }
        failures = next
        UserDefaults.standard.set(next, forKey: Self.failuresKey)
        changed()
    }
    func setBadgeMode(_ next: PhoneBadgeMode) {
        guard badgeMode != next else { return }
        badgeMode = next
        UserDefaults.standard.set(next.rawValue, forKey: Self.badgeModeKey)
        if next == .off { syncBadge(count: 0, force: true) }
        changed()
    }
    /** Clears memoized SpringBoard badge and retraction state whenever external pushes or foreground resume may have shifted them. */
    func invalidateBadgeMemo() {
        lastAppliedBadge = nil
        lastRetractKey = nil
        retractedSessionsByComputer.removeAll()
    }
    var isAuthorizedForUserNotifications: Bool {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }
    func refreshAuthorizationStatus() {
        Task {
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            let wasAuthorized = isAuthorizedForUserNotifications
            if authorizationStatus != settings.authorizationStatus {
                authorizationStatus = settings.authorizationStatus
            }
            let badgeOff = isAuthorizedForUserNotifications && settings.badgeSetting == .disabled
            if badgeDisabledInSystem != badgeOff {
                badgeDisabledInSystem = badgeOff
            }
            // If permission was just granted, clear memoization so the next live sync immediately writes the badge.
            if !wasAuthorized && isAuthorizedForUserNotifications {
                lastAppliedBadge = nil
            }
        }
    }
    /** Requests iOS alert/sound/badge authorization if not yet determined, enabling icon badges and 30s local grace alerts even without APNs. */
    @discardableResult
    func ensureLocalAuthorization() async -> Bool {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if authorizationStatus != settings.authorizationStatus {
            authorizationStatus = settings.authorizationStatus
        }
        let initialBadgeOff = isAuthorizedForUserNotifications && settings.badgeSetting == .disabled
        if badgeDisabledInSystem != initialBadgeOff {
            badgeDisabledInSystem = initialBadgeOff
        }
        if isAuthorizedForUserNotifications { return true }
        guard settings.authorizationStatus == .notDetermined, !requestingLocalAuth else { return false }
        requestingLocalAuth = true
        defer { requestingLocalAuth = false }
        UserDefaults.standard.set(true, forKey: Self.localNotifPromptedKey)
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        let updated = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = updated.authorizationStatus
        badgeDisabledInSystem = isAuthorizedForUserNotifications && updated.badgeSetting == .disabled
        if isAuthorizedForUserNotifications { lastAppliedBadge = nil }
        return granted || isAuthorizedForUserNotifications
    }
    /** Prompts once after the first paired computer connects so badges and local grace alerts work out of the box. */
    func promptForLocalNotificationsIfNeeded(wantsLocalAlerts: Bool) {
        guard badgeMode != .off || wantsLocalAlerts else { return }
        guard !UserDefaults.standard.bool(forKey: Self.localNotifPromptedKey) else { return }
        guard authorizationStatus == .notDetermined, !requestingLocalAuth else { return }
        Task { await ensureLocalAuthorization() }
    }
    /**
     * Updates the iOS Home Screen icon badge. Memoizes `lastAppliedBadge` ONLY after `setBadgeCount` succeeds for the
     * latest generation, so failed writes retry and background APNs pushes can never leave a stale cached 0.
     */
    @discardableResult
    func syncBadge(count: Int, force: Bool = false) -> Task<Void, Never>? {
        let clamped = max(0, min(count, 999))
        if !force, isAuthorizedForUserNotifications, lastAppliedBadge == clamped { return nil }
        if !force, !isAuthorizedForUserNotifications, authorizationStatus != .notDetermined { return nil }
        badgeSyncGeneration &+= 1
        let gen = badgeSyncGeneration
        return Task { @MainActor [weak self] in
            guard let self else { return }
            let center = UNUserNotificationCenter.current()
            if !self.isAuthorizedForUserNotifications {
                let settings = await center.notificationSettings()
                if self.authorizationStatus != settings.authorizationStatus {
                    self.authorizationStatus = settings.authorizationStatus
                }
                guard self.isAuthorizedForUserNotifications else { return }
            }
            guard self.badgeSyncGeneration == gen else { return }
            do {
                try await center.setBadgeCount(clamped)
                if self.badgeSyncGeneration == gen {
                    self.lastAppliedBadge = clamped
                }
            } catch {
                if self.badgeSyncGeneration == gen {
                    self.lastAppliedBadge = nil
                }
            }
        }
    }
    /**
     * Removes the delivered alerts a Host's background push names, and sets the badge it carries. Returns once both are
     * done; true when an alert was removed. Opens no connection and reads no key.
     */
    func withdraw(_ push: PhonePushWithdraw) async -> Bool {
        invalidateBadgeMemo()
        let center = UNUserNotificationCenter.current()
        let stale = await center.deliveredNotifications().compactMap { note -> String? in
            guard note.request.trigger is UNPushNotificationTrigger else { return nil }
            let info = note.request.content.userInfo
            guard (info["route"] as? String) == push.route, let ticket = info["ticket"] as? String,
                  push.tickets.contains(ticket) else { return nil }
            return note.request.identifier
        }
        if !stale.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: stale)
            // The removal returns before it is done; one more read waits for it.
            _ = await center.deliveredNotifications()
        }
        if let count = push.badgeCount, badgeMode != .off {
            await syncBadge(count: count, force: true)?.value
        }
        return !stale.isEmpty
    }
    /** Removes delivered local fallback alerts for one session as soon as the user views or clears it. */
    func retractDelivered(forSession sessionId: String, computer: String?) {
        guard !sessionId.isEmpty else { return }
        retractDelivered(forSessions: [sessionId], computer: computer)
    }
    /** Batch-removes delivered local fallback alerts for multiple sessions in a single XPC pass. */
    func retractDelivered(forSessions sessionIds: Set<String>, computer: String?) {
        guard let computer, !sessionIds.isEmpty else { return }
        let already = retractedSessionsByComputer[computer] ?? []
        let needed = sessionIds.subtracting(already)
        guard !needed.isEmpty else { return }
        retractedSessionsByComputer[computer, default: []].formUnion(needed)
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let stale = delivered.compactMap { note -> String? in
                guard !(note.request.trigger is UNPushNotificationTrigger) else { return nil }
                let info = note.request.content.userInfo
                guard (info["localComputer"] as? String) == computer,
                      let session = info["localSession"] as? String,
                      needed.contains(session) else { return nil }
                return note.request.identifier
            }
            if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale) }
        }
    }
    /** Removes delivered APNs and local fallback alerts for this computer once no unresolved notifications remain. */
    func retractDeliveredIfNeeded(activeCount: Int, badgeCount: Int, host: RegisteredHost?, force: Bool = false) {
        guard let host, activeCount == 0, badgeCount == 0 else {
            lastRetractKey = nil
            return
        }
        let routeId = route(host)
        let key = "\(host.id):\(routeId ?? ""):0"
        guard force || lastRetractKey != key else { return }
        lastRetractKey = key
        let hostId = host.id
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications()
            let stale = delivered.compactMap { note -> String? in
                if note.request.trigger is UNPushNotificationTrigger {
                    guard let routeId, (note.request.content.userInfo["route"] as? String) == routeId else { return nil }
                    return note.request.identifier
                }
                guard (note.request.content.userInfo["localComputer"] as? String) == hostId else { return nil }
                return note.request.identifier
            }
            if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale) }
        }
    }
    private static func clippedNotificationText(_ raw: String, limit: Int) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let scalars = Array(clean.unicodeScalars)
        if scalars.count <= limit { return clean }
        let prefix = String(String.UnicodeScalarView(scalars.prefix(max(1, limit - 1)))).trimmingCharacters(in: .whitespacesAndNewlines)
        return prefix.isEmpty ? clean : "\(prefix)…"
    }
    /**
     * Local fallback alert during the app's existing 30s background connection window when APNs is not active
     * for this computer. Private sessions strictly use generic closed-vocabulary copy; non-private sessions show
     * the sanitized session title on top and latest reply/question excerpt below, protected on the locked screen via
     * each category's `hiddenPreviewsBodyPlaceholder`.
     */
    func postLocalGraceAlert(for banner: PhoneForegroundFeed.Banner, badgeCount: Int = 0) {
        if banner.kind == .completed && !completions { return }
        if banner.kind == .failed && !failures { return }
        // A delivered local alert may raise SpringBoard's icon badge and add a Lock Screen banner outside `syncBadge`.
        invalidateBadgeMemo()
        let content = UNMutableNotificationContent()
        content.sound = .default
        if badgeCount > 0 {
            content.badge = NSNumber(value: min(badgeCount, 999))
        }
        let group: String
        let statusTitle: String
        let genericBody: String
        switch banner.kind {
        case .approval:
            group = "decision"
            content.categoryIdentifier = Self.approvalCategory
            content.relevanceScore = 1.0
            if banner.risk == "elevated" {
                statusTitle = "高风险审批"
                genericBody = "有一个高风险审批等你确认，解锁后查看。"
            } else if banner.feedKind == "plan-approval" {
                statusTitle = "方案待确认"
                genericBody = "实现方案已就绪，解锁后确认。"
            } else if banner.feedKind == "proposal-ready" {
                statusTitle = "分工待确认"
                genericBody = "团队分工草案待确认，解锁后查看。"
            } else {
                statusTitle = "待审批"
                genericBody = "有审批等你处理，解锁后查看。"
            }
            content.interruptionLevel = .timeSensitive
        case .question:
            group = "decision"
            content.categoryIdentifier = Self.questionCategory
            content.relevanceScore = 1.0
            if banner.feedKind == "stuck" {
                statusTitle = "会话遇阻"
                genericBody = "一个会话遇到阻塞，点按处理。"
            } else {
                statusTitle = "Agent 提问"
                genericBody = "Agent 有问题等你回答。"
            }
            content.interruptionLevel = .timeSensitive
        case .failed:
            group = "problem"
            content.categoryIdentifier = Self.problemCategory
            content.relevanceScore = 0.85
            switch banner.endReason {
            case "login-required":
                statusTitle = "需要重新登录"
                genericBody = "一个会话需要重新登录才能继续。"
            case "process-exited":
                statusTitle = "进程异常退出"
                genericBody = "Agent 进程意外退出，点按查看。"
            case "turn-ended":
                statusTitle = "回合意外中断"
                genericBody = "一个会话回合意外中断，点按查看。"
            case "host-stopped":
                statusTitle = "被 Latch 重启打断"
                genericBody = "Latch 重启打断了一个会话，点按查看。"
            default:
                if banner.feedKind == "unknown-outcome" {
                    statusTitle = "结果待核对"
                    genericBody = "一个会话有结果未知待核对。"
                } else if banner.feedKind == "schedule-paused" {
                    statusTitle = "定时任务已暂停"
                    genericBody = "定时任务已暂停，点按检查。"
                } else {
                    statusTitle = "执行异常"
                    genericBody = "一个会话执行失败，点按查看。"
                }
            }
            content.interruptionLevel = .timeSensitive
        case .completed:
            group = "ready"
            content.categoryIdentifier = Self.readyCategory
            content.relevanceScore = 0.65
            switch banner.feedKind {
            case "schedule-result":
                statusTitle = "定时任务已完成"
                genericBody = "定时任务已完成，点按查看结果。"
            case "team-ready":
                statusTitle = "团队已完成汇总"
                genericBody = "团队本轮已完成汇总，点按查看。"
            case "pr-feedback":
                statusTitle = "PR 有新反馈"
                genericBody = "PR 有新反馈，点按查看。"
            default:
                statusTitle = "会话已完成"
                genericBody = "一个会话已完成，点按查看结果。"
            }
            content.interruptionLevel = .active
        }
        if !banner.isPrivate, let sessionTitle = banner.sessionTitle, !sessionTitle.isEmpty {
            content.title = sessionTitle
            if let excerpt = banner.excerpt, !excerpt.isEmpty {
                content.body = banner.kind == .failed
                    ? Self.clippedNotificationText("\(statusTitle)：\(excerpt)", limit: 120)
                    : excerpt
            } else {
                content.body = genericBody
            }
        } else {
            content.title = statusTitle
            content.body = genericBody
        }
        content.threadIdentifier = "latch.local.\(group)"
        content.userInfo = ["localComputer": banner.computer, "localSession": banner.session]
        let id = "local:\(banner.eventId)"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
    private func remember(_ route: String?, for host: RegisteredHost) {
        var values = routes; values[key(host)] = route
        UserDefaults.standard.set(values, forKey: Self.preferences)
        revision += 1
    }
    private func changed() { revision += 1 }
    func received(_ value: Data) {
        guard (16...256).contains(value.count), value != token else { return }
        pendingRouteKeys.removeAll()
        token = value; changed()
    }
    func failed() {
        if token == nil && !pendingRouteKeys.isEmpty {
            var values = routes
            for hostKey in pendingRouteKeys { values.removeValue(forKey: hostKey) }
            UserDefaults.standard.set(values, forKey: Self.preferences)
            pendingRouteKeys.removeAll()
            changed()
        }
        message = "无法登记 Apple 推送，请检查通知权限和 App 签名后重试。"
    }
    /** Throttled check driven directly by `PhoneModel.noteHeard()` so heartbeats never invalidate root SwiftUI views. */
    func noteHeard(_ model: PhoneModel) {
        let now = Date()
        guard now.timeIntervalSince(lastHeardAt) >= Self.heartbeat else { return }
        lastHeardAt = now
        let active = UIApplication.shared.applicationState == .active
        updateForegroundContext(model: model, active: active)
        if active {
            Task { await open(model); await sync(model) }
        } else {
            Task { await syncActivities(model); await syncTokenOnly(model) }
        }
    }
    static let approvalCategory = "latch.pending.approval"
    static let questionCategory = "latch.pending.question"
    static let readyCategory = "latch.session.ready"
    static let problemCategory = "latch.session.problem"
    static let declineAction = PhonePushHint.Intent.rejectAction
    static let openAction = "latch.open.session"
    func launch() {
        let approvalActions = [
            // Each opens the request in the App to read first; neither decides from the notification. A tap on the
            // notification itself opens it with neither marked.
            UNNotificationAction(identifier: PhonePushHint.Intent.approveAction, title: "核对并批准", options: [.foreground, .authenticationRequired]),
            UNNotificationAction(identifier: Self.declineAction, title: "核对并拒绝", options: [.foreground, .authenticationRequired])
        ]
        let answerAction = UNNotificationAction(identifier: Self.openAction, title: "去回答", options: [.foreground, .authenticationRequired])
        let viewResultAction = UNNotificationAction(identifier: Self.openAction, title: "查看结果", options: [.foreground, .authenticationRequired])
        let inspectAction = UNNotificationAction(identifier: Self.openAction, title: "立即查看", options: [.foreground, .authenticationRequired])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(
                identifier: Self.approvalCategory,
                actions: approvalActions,
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "有审批等你处理，解锁后查看。",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.questionCategory,
                actions: [answerAction],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "Agent 有问题等你回答，解锁后查看。",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.readyCategory,
                actions: [viewResultAction],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "一个会话已完成，解锁后查看。",
                options: []
            ),
            UNNotificationCategory(
                identifier: Self.problemCategory,
                actions: [inspectAction],
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: "一个会话需要你查看，解锁后查看。",
                options: []
            ),
        ])
        refreshAuthorizationStatus()
        guard !routes.isEmpty else { return }
        UIApplication.shared.registerForRemoteNotifications()
        listen()
    }
    private func listen() {
        if #available(iOS 17.2, *), startUpdates == nil {
            startUpdates = Task {
                for await next in Live.pushToStartTokenUpdates where self.start != next { self.start = next; self.changed() }
            }
        }
        if activityUpdates == nil {
            for activity in Live.activities { observe(activity) }
            activityUpdates = Task { for await activity in Live.activityUpdates { observe(activity) } }
        }
    }
    private func observe(_ activity: Live) {
        guard activity.attributes.route != nil, tokenUpdates[activity.id] == nil else { return }
        tokenUpdates[activity.id] = Task {
            for await _ in activity.pushTokenUpdates { changed() }
            tokenUpdates.removeValue(forKey: activity.id)
        }
    }
    /**
     * `stale`: turning off a registration this phone kept though the computer cannot send now. That computer may refuse
     * the change for having no push at all; the registration still goes from this phone, since nothing can come of it.
     */
    func toggle(_ next: Bool, model: PhoneModel, stale: Bool = false) async {
        guard !changing, let host = model.selectedHost, let workspace = model.workspace, model.connected else { return }
        changing = true; defer { changing = false }
        do {
            try await model.ensureVerified(whileCurrent: { model.selectedHost?.id == host.id })
            if next {
                let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
                refreshAuthorizationStatus()
                guard granted else { message = "请在系统设置中允许 Latch 通知。"; return }
                guard model.selectedHost?.id == host.id, model.workspace === workspace else { return }
                let hadRoute = route(host) != nil
                remember(route(host) ?? UUID().uuidString.lowercased(), for: host)
                if !hadRoute && token == nil { pendingRouteKeys.insert(key(host)) }
                retryAfter = .distantPast
                UIApplication.shared.registerForRemoteNotifications(); listen()
                await sync(model)
            } else {
                do { try await workspace.setAttentionSubscription(.object(["disabled": .bool(true)])) } catch {
                    guard stale, PhonePushOffer(model.snapshot) != .ready, model.selectedHost?.id == host.id else { throw error }
                    message = "\(model.currentComputerName) 现在发不了锁屏提醒，已在这台 \(model.thisDevice) 上关掉。"
                }
                let previous = route(host)
                pendingRouteKeys.remove(key(host))
                acknowledged.removeValue(forKey: host.id)
                acknowledgedToken.removeValue(forKey: host.id)
                remember(nil, for: host)
                if let previous {
                    previewSignatures.removeValue(forKey: previous)
                    ApprovalSessionPreview.remove(route: previous)
                    for activity in Live.activities where activity.attributes.route == previous { await activity.end(nil, dismissalPolicy: .immediate) }
                }
            }
        } catch { message = "电脑没有确认通知设置，请连接后重试。" }
    }
    func forget(_ host: RegisteredHost) {
        retractedSessionsByComputer.removeValue(forKey: host.id)
        if pendingLocalTarget?.computer == host.id { pendingLocalTarget = nil }
        guard let old = route(host) else { return }
        previewSignatures.removeValue(forKey: old)
        ApprovalSessionPreview.remove(route: old)
        remember(nil, for: host)
        acknowledged.removeValue(forKey: host.id)
        acknowledgedToken.removeValue(forKey: host.id)
        PhoneNotificationCoordinator.shared.reset()
        if hint?.route == old { hint = nil }
        for activity in Live.activities where activity.attributes.route == old {
            let activityId = activity.id
            Task { await Self.end(activityId) }
        }
    }
    private nonisolated static func end(_ id: String) async {
        await Activity<LatchQuestionAttributes>.activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate)
    }
    func confirmed(_ host: RegisteredHost?) -> Bool { host.flatMap { acknowledged[$0.id] } != nil }
    /** Registers Live Activity `update` tokens on the authenticated link even without an open Face ID content window. */
    func syncActivities(_ model: PhoneModel) async {
        guard !updating, !opening, model.connected,
              let host = model.selectedHost, let route = route(host), let workspace = model.workspace else { return }
        for item in Live.activities where item.attributes.route == route {
            guard let ticket = item.attributes.ticket, let update = item.pushToken,
                  let hint = PhonePushHint(route: route, ticket: ticket) else { continue }
            let marker = item.id + "." + LinkBytes.hex(update)
            if acknowledged[item.id] == marker { continue }
            do {
                if model.hasContentWindow, try await workspace.attentionTarget(hint) == nil {
                    await item.end(nil, dismissalPolicy: .immediate); continue
                }
                try await workspace.setAttentionActivity(.object(["route": .string(route), "ticket": .string(ticket), "update": .string(LinkBytes.hex(update))]))
                acknowledged[item.id] = marker
            } catch {
                continue
            }
        }
    }
    private func tokenPreferenceSignature(
        device: String,
        liveStart: String?,
        environment: PhonePushEnvironment?,
        withdraw: Bool
    ) -> String {
        device + "-" + (liveStart ?? "") + "-" + (completions ? "1" : "0") + "-" + (failures ? "1" : "0")
            + "-" + badgeMode.wireValue + "-" + (environment?.rawValue ?? "") + "-" + (withdraw ? "1" : "0")
    }
    /**
     * Rotates the APNs token and syncs non-sensitive notification preferences (`completions`, `failures`, `badgeMode`,
     * `withdraw`) on an already-subscribed route without waiting for a Face ID content window.
     */
    func syncTokenOnly(_ model: PhoneModel) async {
        guard !updating, !opening, model.connected,
              let host = model.selectedHost, let route = route(host), let workspace = model.workspace, let token,
              model.snapshot["host"]["native"]["attentionPush"].bool else { return }
        let device = LinkBytes.hex(token)
        let liveStart = ActivityAuthorizationInfo().areActivitiesEnabled ? start.map(LinkBytes.hex) : nil
        let environment = Self.environment(for: model.snapshot)
        let withdraw = model.snapshot["host"]["native"]["attentionWithdraw"].bool
        let prefSig = tokenPreferenceSignature(device: device, liveStart: liveStart, environment: environment, withdraw: withdraw)
        let bareSig = device + "-" + (liveStart ?? "") + "-" + (environment?.rawValue ?? "")
        if acknowledgedToken[host.id] == prefSig { return }
        var base: [String: NativeJSON] = ["route": .string(route), "token": .string(device)]
        if let liveStart { base["start"] = .string(liveStart) }
        if let environment { base["environment"] = .string(environment.rawValue) }
        var withPrefs = base
        withPrefs["completions"] = .bool(completions)
        withPrefs["failures"] = .bool(failures)
        withPrefs["badgeMode"] = .string(badgeMode.wireValue)
        if withdraw { withPrefs["withdraw"] = .bool(true) }
        do {
            try await workspace.refreshAttentionToken(.object(withPrefs))
            guard self.route(host) == route, model.workspace === workspace else { return }
            acknowledgedToken[host.id] = prefSig
        } catch {
            // An older Host rejects preference fields on `/attention-token`: still rotate the APNs token itself.
            guard acknowledgedToken[host.id] != bareSig else { return }
            do {
                try await workspace.refreshAttentionToken(.object(base))
                guard self.route(host) == route, model.workspace === workspace else { return }
                acknowledgedToken[host.id] = bareSig
            } catch {
                // Unsubscribed or route changed on Host: full `sync(_:)` re-registers once a content window opens.
            }
        }
    }
    /** Sends a live end-to-end APNs test notification via the Host to verify token & relay-bridge/APNs health. */
    func sendTestPush(_ model: PhoneModel) async -> (ok: Bool, message: String) {
        guard let host = model.selectedHost, let workspace = model.workspace, model.connected else {
            return (false, "请先连接电脑后再测试推送。")
        }
        do {
            try await model.ensureVerified(whileCurrent: { model.selectedHost?.id == host.id })
            let answer = try await workspace.sendTestPush()
            if answer["ok"].bool {
                return (true, "测试通知已发出，请留意锁屏或通知中心。")
            }
            let reason = answer["reason"].string ?? "请检查电脑推送配置"
            return (false, "发送未成功（\(reason)）。")
        } catch {
            return (false, "暂时无法发送测试通知，请确认连接正常后重试。")
        }
    }
    func sync(_ model: PhoneModel) async {
        await syncActivities(model)
        let canFullSync = Date() >= retryAfter && !updating && !opening && model.connected && model.hasContentWindow
            && UIApplication.shared.applicationState == .active
        if !canFullSync {
            await syncTokenOnly(model)
            return
        }
        guard let host = model.selectedHost, let route = route(host), let workspace = model.workspace, let token,
              model.snapshot["host"]["native"]["attentionPush"].bool else { return }
        updating = true; defer { updating = false }
        let device = LinkBytes.hex(token), liveStart = ActivityAuthorizationInfo().areActivitiesEnabled ? start.map(LinkBytes.hex) : nil
        // Register the per-route preview key whenever the Host supports sealed previews — used by both Live Activities
        // and the Notification Service Extension for encrypted Lock Screen alert titles even if Live Activities are off.
        let wantsPreview = model.snapshot["host"]["native"]["attentionPreview"].bool
        // Only a key that was read is remembered: one not readable yet is tried again, and registers once it is.
        var previewKey: Data?
        if wantsPreview, previewSignatures[route] == nil {
            previewKey = ApprovalSessionPreview.key(route: route, create: true)
            if let previewKey { previewSignatures[route] = LinkBytes.hex(Data(SHA256.hash(data: previewKey))) }
        }
        let previewSignature = wantsPreview ? previewSignatures[route] ?? "" : ""
        let environment = Self.environment(for: model.snapshot)
        let withdraw = model.snapshot["host"]["native"]["attentionWithdraw"].bool
        let signature = device + "-" + (liveStart ?? "") + "-" + previewSignature + "-" + (completions ? "1" : "0") + "-" + (failures ? "1" : "0")
            + "-" + badgeMode.wireValue + "-" + (environment?.rawValue ?? "") + "-" + (withdraw ? "1" : "0")
        do {
            if acknowledged[host.id] != signature {
                if wantsPreview, previewKey == nil, !previewSignature.isEmpty {
                    // The signature came from memory; the registration itself carries the key.
                    previewKey = ApprovalSessionPreview.key(route: route, create: true)
                    guard let previewKey, LinkBytes.hex(Data(SHA256.hash(data: previewKey))) == previewSignature else {
                        previewSignatures.removeValue(forKey: route); return
                    }
                }
                var value: [String: NativeJSON] = [
                    "route": .string(route),
                    "token": .string(device),
                    "completions": .bool(completions),
                    "failures": .bool(failures),
                    "badgeMode": .string(badgeMode.wireValue),
                ]
                if let liveStart { value["start"] = .string(liveStart) }
                if let previewKey { value["previewKey"] = .string(previewKey.base64EncodedString()) }
                if let environment { value["environment"] = .string(environment.rawValue) }
                if withdraw { value["withdraw"] = .bool(true) }
                try await workspace.setAttentionSubscription(.object(value))
                guard self.route(host) == route, model.workspace === workspace else { return }
                acknowledged[host.id] = signature
                acknowledgedToken[host.id] = tokenPreferenceSignature(device: device, liveStart: liveStart, environment: environment, withdraw: withdraw)
                changed()
            }
        } catch {
            if model.connected && model.hasContentWindow && model.workspace === workspace {
                retryAfter = Date().addingTimeInterval(30)
                if changing { message = "通知登记尚未得到电脑确认，打开通知设置可重试。" }
            }
        }
    }
    func visit(_ hint: PhonePushHint) {
        // iOS can deliver the tap before protected storage and the registered computers are available.
        pendingLocalTarget = nil
        self.hint = hint; changed()
    }
    func visitLocal(computer: String, session: String) {
        guard !computer.isEmpty, !session.isEmpty else { return }
        hint = nil
        pendingLocalTarget = LocalTarget(computer: computer, session: session)
        changed()
    }
    /** Whether a remote APNs hint or local notification tap is currently queued or being opened. */
    var isOpeningOrPending: Bool { opening || hint != nil || pendingLocalTarget != nil }
    /** Whether a pending notification targets this computer (or any computer when `hostId` is nil). */
    func hasPendingTarget(for hostId: String? = nil, in hosts: [RegisteredHost]) -> Bool {
        guard let target = targetHost(in: hosts) else { return false }
        return hostId == nil || target.id == hostId
    }
    /** Cancels a queued notification when the person explicitly cancels the banner or taps another tab. */
    func cancelPendingByUser(force: Bool = false) {
        guard force || !opening else { return }
        if hint != nil { hint = nil }
        if pendingLocalTarget != nil { pendingLocalTarget = nil }
    }
    /** Picks the computer targeted by a pending notification tap so cold launch connects to it directly. */
    func targetHost(in hosts: [RegisteredHost]) -> RegisteredHost? {
        if let hint, let matched = hosts.first(where: { route($0) == hint.route }) {
            return matched
        }
        if let local = pendingLocalTarget, let matched = hosts.first(where: { $0.id == local.computer }) {
            return matched
        }
        return nil
    }
    func open(_ model: PhoneModel) async {
        guard !opening, UIApplication.shared.applicationState == .active,
              UIApplication.shared.isProtectedDataAvailable, model.storeState == .ready,
              !model.isHolding, !model.resumingHold, !model.returningFromPark, !model.awaitingReturnSnapshot else { return }
        if let hint {
            await openRemoteHint(hint, on: model)
            return
        }
        if let local = pendingLocalTarget {
            await openLocalTarget(local, on: model)
        }
    }
    private func openLocalTarget(_ local: LocalTarget, on model: PhoneModel) async {
        guard let host = model.hosts.first(where: { $0.id == local.computer }) else {
            if pendingLocalTarget == local { pendingLocalTarget = nil }
            return
        }
        if model.selectedHost?.id != local.computer {
            guard !model.busy else { return }
        } else if !model.transportReady || model.restoringTransport || !model.hasLiveSnapshot {
            return
        }
        opening = true
        defer {
            opening = false
            if pendingLocalTarget != nil, pendingLocalTarget != local { changed() }
        }
        if model.selectedHost?.id != local.computer {
            await model.switchComputer(host)
        }
        guard pendingLocalTarget == local, model.selectedHost?.id == local.computer,
              model.transportReady, !model.restoringTransport, model.hasLiveSnapshot,
              !model.isHolding, !model.resumingHold, !model.returningFromPark, !model.awaitingReturnSnapshot else { return }
        if PhoneAgentRooms.validRoomId(local.session) {
            await model.openNotifiedSession(computer: local.computer, session: local.session)
            let transientDrop = !model.transportReady
                || model.restoringTransport
                || model.isHolding
                || model.resumingHold
                || model.returningFromPark
            if transientDrop { return }
            if pendingLocalTarget == local { pendingLocalTarget = nil }
            return
        }
        let row = model.snapshot["tasks"].array.first { $0["id"].string == local.session && !$0["archived"].bool }
        if row == nil {
            // Wait for an incomplete initial Harness listing before concluding the session is gone.
            if !model.snapshot["tasksComplete"].bool { return }
            if pendingLocalTarget == local { pendingLocalTarget = nil }
            model.tab = .code
            return
        }
        await model.openNotifiedSession(computer: local.computer, session: local.session)
        let transientDrop = !model.transportReady
            || model.restoringTransport
            || model.isHolding
            || model.resumingHold
            || model.returningFromPark
        // Preserve the target if transport dropped mid-open so reconnect resumes it automatically.
        if transientDrop { return }
        if pendingLocalTarget == local { pendingLocalTarget = nil }
    }
    private func openRemoteHint(_ hint: PhonePushHint, on model: PhoneModel) async {
        guard let host = model.hosts.first(where: { route($0) == hint.route }) else { self.hint = nil; return }
        if model.selectedHost?.id != host.id {
            guard !model.busy else { return }
        } else if !model.transportReady || model.restoringTransport {
            return
        }
        opening = true
        defer { opening = false; if let next = self.hint, next != hint { changed() } }
        if model.selectedHost?.id != host.id { await model.switchComputer(host) }
        guard self.hint == hint, model.transportReady, !model.restoringTransport, !model.isHolding,
              !model.resumingHold, !model.returningFromPark,
              model.selectedHost?.id == host.id, let workspace = model.workspace else { return }
        do {
            try await model.ensureVerified(whileCurrent: {
                self.hint == hint && model.workspace === workspace && model.transportReady && !model.isHolding
            })
            guard self.hint == hint, model.workspace === workspace, model.transportReady, !model.restoringTransport else { return }
            // Fast path: when a live private snapshot is already hydrated, skip the serial refresh RTT and resolve the
            // ticket directly; otherwise parallelize the snapshot refresh and ticket resolution in a single RTT.
            let target: PhonePushTarget?
            let refreshedUpfront: Bool
            if model.privateSnapshot.confirmed && model.hasLiveSnapshot {
                refreshedUpfront = false
                target = try await workspace.attentionTarget(hint)
            } else {
                refreshedUpfront = true
                async let refreshed = model.refresh(includeSelectedBody: false)
                async let resolved = workspace.attentionTarget(hint)
                _ = await refreshed
                target = try await resolved
            }
            guard self.hint == hint, route(host) == hint.route, model.workspace === workspace,
                  model.hasContentWindow, model.transportReady, !model.restoringTransport else { return }
            guard let target else {
                self.hint = nil
                message = "这条提醒对应的会话已处理或这台设备无法查看。"
                return
            }
            if PhoneAgentRooms.validRoomId(target.session) {
                if model.agentRoomSummary(target.session) == nil && !refreshedUpfront {
                    _ = await model.refresh(includeSelectedBody: false)
                    guard self.hint == hint, route(host) == hint.route, model.workspace === workspace,
                          model.hasContentWindow, model.transportReady, !model.restoringTransport else { return }
                }
                model.showWorkItems(false); model.reviewTarget = nil
                _ = model.openNotifiedRoom(target.session)
                if self.hint == hint { self.hint = nil }
                return
            }
            var row = model.snapshot["tasks"].array.first { $0["id"].string == target.session }
            if row == nil && !refreshedUpfront {
                _ = await model.refresh(includeSelectedBody: false)
                guard self.hint == hint, route(host) == hint.route, model.workspace === workspace,
                      model.hasContentWindow, model.transportReady, !model.restoringTransport else { return }
                row = model.snapshot["tasks"].array.first { $0["id"].string == target.session }
            }
            guard let row else {
                // Keep the hint alive while the Host is still finishing its initial Harness listing.
                if !model.snapshot["tasksComplete"].bool { return }
                self.hint = nil
                message = "这条提醒对应的会话已处理或这台设备无法查看。"
                return
            }
            model.showWorkItems(false); model.reviewTarget = nil
            if model.openRoomMember(row, focus: (target, hint.intent)) {
                if self.hint == hint { self.hint = nil }
                return
            }
            if PhoneSpaces.split(model.snapshot), let owner = PhoneAgentChat.owner(row) {
                model.selectAgent(owner, topic: target.session)
            } else {
                model.tab = .code
            }
            await model.openSession(target.session)
            let transientDrop = !model.transportReady
                || model.restoringTransport
                || model.isHolding
                || model.resumingHold
                || model.returningFromPark
            // If the socket dropped while opening the target session, keep `hint` so reconnect finishes navigation
            // instead of popping a false "状态已变化" alert.
            if transientDrop { return }
            guard self.hint == hint else { return }
            self.hint = nil
            guard model.workspace === workspace, model.sessionId == target.session, model.hasContentWindow, !model.detailCached,
                  target.record(in: model.detail) != nil else {
                if !target.isSettlement {
                    message = "这条审批或提问的状态已变化，请查看电脑的最新状态。"
                }
                return
            }
            if !target.isSettlement {
                model.decisionFocus = (target, hint.intent)
            }
        } catch {
            // Preserve the hint across transient transport drops, background handoffs or cancellation so the banner
            // retries automatically once the connection settles instead of wiping the tap with a spurious alert.
            let transient = error is CancellationError
                || PhoneModel.outOfReach(error)
                || !model.transportReady
                || model.restoringTransport
                || model.isHolding
                || model.resumingHold
                || model.returningFromPark
            if transient { return }
            if self.hint == hint { self.hint = nil; message = "暂时无法从电脑核对这条提醒，请重连后再打开。" }
        }
    }
}

/**
 * Whether a computer can send this phone lock-screen reminders: `HostView.native.attentionPushState`, or `attentionPush`
 * alone from an older Host, where no field counts as not configured.
 */
enum PhonePushOffer: Equatable {
    case ready, notConfigured, unusable
    init(_ snapshot: NativeJSON) {
        let native = snapshot["host"]["native"]
        switch native["attentionPushState"].string {
        case "ready": self = .ready
        case "unusable": self = .unusable
        case "not-configured": self = .notConfigured
        default: self = native["attentionPush"].bool ? .ready : .notConfigured
        }
    }
    /**
     * Whether 这台电脑的锁屏提醒 reads on. The computer's state decides, not this phone's own registration: a registration
     * kept from before reads on only while the computer can send, or while there is no word from it yet (offline, or a
     * list without `host`).
     */
    func on(routed: Bool, hostKnown: Bool) -> Bool { routed && (self == .ready || !hostKnown) }
    /** This phone is still registered though the computer cannot send now: the registration can still be turned off. */
    func keepsStaleRegistration(routed: Bool, hostKnown: Bool) -> Bool { routed && hostKnown && self != .ready }
    /** Why this phone gets no lock-screen reminders from the computer, or nil when it can. */
    func reason(_ computer: String) -> String? {
        switch self {
        case .ready: return nil
        case .notConfigured: return "\(computer) 还没配置 Apple 推送，App 离开超过 30 秒后收不到原生锁屏提醒（也可在电脑端配置 Bark / ntfy / Webhook 低功耗推送）"
        case .unusable: return "\(computer) 上的推送配置不能用，App 在后台时收不到提醒。请在那台电脑上查看 host.log"
        }
    }
}
