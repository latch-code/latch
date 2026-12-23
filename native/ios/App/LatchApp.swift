import LatchNativeCore
import SwiftUI
import UIKit
import UserNotifications

// LatchScreens has its own entry with canned scenes; this one is the product's.
#if !LATCH_SCREENS
@main struct LatchApp: App {
    @StateObject private var model = PhoneModel()
    @Environment(\.scenePhase) private var phase
    @UIApplicationDelegateAdaptor(PhoneAppDelegate.self) private var delegate
    var body: some Scene {
        WindowGroup {
            PhoneRootView().modifier(PhoneContentScope()).environmentObject(model).tint(.blue)
                .task { delegate.beforeUncover = { [weak model] in model?.prepareForeground() }; await model.open() }
                .onChange(of: phase) { _, next in
                    if next == .background { model.enterBackground() }
                    if next == .active { Task { await model.open() } }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
                    model.protectedDataChanged(available: false)
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    model.protectedDataChanged(available: true)
                }
        }
    }
}
#endif
final class PhoneAppDelegate: NSObject, UIApplicationDelegate {
    private var privacy: [UIWindow] = []
    private let notices = PhoneNoticeDelegate()
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = notices
        PhonePush.shared.launch()
        // An app with scenes, as every SwiftUI app is, is never sent `applicationWillResignActive` or
        // `applicationDidBecomeActive`. The notifications are posted either way, before the system takes its snapshot.
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(cover), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(uncover), name: UIApplication.didBecomeActiveNotification, object: nil)
        return true
    }
    @objc private func cover() {
        for window in privacy { window.isHidden = true }
        privacy.removeAll()
        privacy = UIApplication.shared.connectedScenes.compactMap { scene in
            guard let scene = scene as? UIWindowScene, scene.activationState != .background else { return nil }
            let window = UIWindow(windowScene: scene), controller = UIViewController()
            controller.view.backgroundColor = PhoneTheme.uiCanvas
            window.rootViewController = controller; window.windowLevel = .alert + 1
            window.isUserInteractionEnabled = false; window.isHidden = false
            return window
        }
    }
    /** Runs before the cover lifts: a lock or an expiry while suspended takes the body down before it is seen. */
    var beforeUncover: (@MainActor () -> Void)?
    @objc private func uncover() {
        PhonePush.shared.invalidateBadgeMemo()
        PhonePush.shared.refreshAuthorizationStatus()
        beforeUncover?()
        let leaving = privacy
        privacy.removeAll()
        guard !UIAccessibility.isReduceMotionEnabled else {
            for window in leaving { window.isHidden = true }
            return
        }
        // Only the way out fades. Going inactive again meanwhile puts up a new, opaque cover at once, above these.
        UIView.animate(withDuration: 0.15, delay: 0, options: [.curveEaseOut]) {
            for window in leaving { window.alpha = 0 }
        } completion: { _ in
            for window in leaving { window.isHidden = true }
        }
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        // The token is private input for the encrypted registration hook, never a notification body or log value.
        PhonePush.shared.received(deviceToken)
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        PhonePush.shared.failed()
    }
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        // Push is only a hint. No body is decrypted or write replayed while the App is closed.
        guard PhonePushWithdraw.names(userInfo) else {
            NotificationCenter.default.post(name: .latchStatusHint, object: nil)
            completionHandler(.noData)
            return
        }
        // A withdraw only tidies what was delivered: it neither connects nor refreshes.
        guard let withdraw = PhonePushWithdraw(userInfo, routes: PhonePush.shared.knownRoutes) else {
            completionHandler(.noData)
            return
        }
        Task { @MainActor in
            completionHandler(await PhonePush.shared.withdraw(withdraw) ? .newData : .noData)
        }
    }
}
extension Notification.Name {
    static let latchStatusHint = Notification.Name("app.latch.status-hint")
}
