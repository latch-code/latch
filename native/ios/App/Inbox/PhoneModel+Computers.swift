import Foundation
import LatchNativeCore
import UIKit
import UserNotifications

/** One saved computer as the menu draws it. */
struct PhoneComputerRow: Identifiable {
    let host: RegisteredHost
    let name: String
    let selected: Bool
    let state: NativeComputerState?
    let lastSeen: Date?
    let waiting: Int
    var id: String { host.id }
    var line: String { PhoneComputers.menuLine(state: state, lastSeen: lastSeen, waiting: waiting) }
}

/**
 * Several computers: the selected one keeps its whole workspace; every other one is read through its own list connection
 * (`NativeListWatcher`), with its own keys and address book, only while the App is in front.
 */
extension PhoneModel {
    var otherHosts: [RegisteredHost] { hosts.filter { $0.id != selectedHost?.id && !forgettingComputers.contains($0.id) } }
    /** Names as the phone shows them: one that could pass for another carries its hostId. */
    var computerNames: [String: String] { PhoneComputers.names(hosts.map { ($0.id, $0.device.hostId, $0.name) }) }
    func computerName(_ host: RegisteredHost) -> String { computerNames[host.id] ?? host.name }
    /** The selected computer by the name the phone shows; 「Mac」 only before one is chosen. */
    var currentComputerName: String { selectedHost.map(computerName) ?? "Mac" }
    /** This device as copy names it. */
    var thisDevice: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }
    var computerRows: [PhoneComputerRow] {
        let names = computerNames
        return hosts.map { host in
            if host.id == selectedHost?.id {
                let state: NativeComputerState = connected ? .online : offline ? .offline : .connecting
                let waiting = PhoneTabs.waitingCount(snapshot)
                return PhoneComputerRow(host: host, name: names[host.id] ?? host.name, selected: true, state: state, lastSeen: lastConfirmed, waiting: waiting)
            }
            let reading = computerReadings[host.id]
            return PhoneComputerRow(host: host, name: names[host.id] ?? host.name, selected: false, state: reading?.state, lastSeen: reading?.lastSeen,
                waiting: reading.map { PhoneComputers.attention($0.list).count } ?? 0)
        }
    }
    /** 「其他电脑」 under 等你处理. */
    var otherComputerGroups: [PhoneComputerGroup] {
        let names = computerNames
        return PhoneComputers.groups(otherHosts.map { host in
            let reading = computerReadings[host.id]
            return (host.id, names[host.id] ?? host.name, reading?.state, reading?.list ?? .null)
        })
    }
    var computerReadings: [String: NativeWatchReading] { computerDesk.readings }
    /** Starts, or restarts after a switch, the list connections to every computer but the selected one. */
    func watchOthers() {
        #if LATCH_SCREENS
        if staged { return }
        #endif
        guard store != nil else { return }
        let others = otherHosts, ids = Set(others.map(\.id))
        let token = computerDesk.watch(selected: selectedHost?.id, others: others.map(\.id))
        for (id, browser) in watchDiscoveries where !ids.contains(id) { browser.stop(); watchDiscoveries[id] = nil }
        let watcher = self.watcher ?? NativeListWatcher { [weak self] reading in Task { @MainActor in await self?.receive(reading) } }
        self.watcher = watcher
        let onLocal = isOnLocalNetwork()
        let currentPaddingMode = paddingMode
        let targets = others.map { host in
            let mode = effectiveConnectionMode(for: host)
            if mode == .relayOnly || !onLocal {
                watchDiscoveries.removeValue(forKey: host.id)?.stop()
            } else if watchDiscoveries[host.id] == nil {
                watchDiscoveries[host.id] = browse(host)
            }
            return NativeWatchTarget(id: host.id, device: host.device, mode: mode) { [weak self] in
                guard let self else { return [] }
                return try await self.watchCandidates(host, mode: mode)
            }
        }
        let previous = watchTail
        watchTail = Task {
            await previous?.value
            await watcher.setPaddingMode(currentPaddingMode)
            await watcher.watch(targets, token: token)
        }
    }
    /** A new network: every list connection closes and Bonjour starts again only on local networks. */
    func othersNetworkChanged(deferUntilPrimaryReady: Bool = false, networkSatisfied: Bool = true) {
        guard let watcher else { return }
        let onLocal = networkSatisfied && isOnLocalNetwork()
        for browser in watchDiscoveries.values { browser.stop() }
        watchDiscoveries = [:]
        if onLocal {
            for host in otherHosts where effectiveConnectionMode(for: host) != .relayOnly {
                watchDiscoveries[host.id] = browse(host)
            }
        }
        let shouldDefer = deferUntilPrimaryReady || !networkSatisfied
        let previous = watchTail
        watchTail = Task { await previous?.value; await watcher.networkChanged(deferRestart: shouldDefer) }
        if deferUntilPrimaryReady && networkSatisfied {
            let current = generation, network = networkGeneration
            Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                guard let self, self.generation == current, self.networkGeneration == network,
                      self.storageAvailable, !self.isHolding,
                      self.currentNetworkPath?.status == .satisfied else { return }
                self.resumeWatchingOthersIfDeferred()
            }
        }
    }
    /** Wakes deferred secondary-computer list dials immediately once the primary computer reconnects (or at the 1.5 s fallback). */
    func resumeWatchingOthersIfDeferred() {
        guard let watcher, storageAvailable, !isHolding, currentNetworkPath?.status == .satisfied else { return }
        let prev = watchTail
        watchTail = Task { await prev?.value; await watcher.resumeAfterNetworkChange() }
    }
    private func browse(_ host: RegisteredHost) -> NativeDiscovery {
        let browser = NativeDiscovery()
        if let key = try? AddressBookCodec.discoveryKey(host.device.signedAddressBook, rootSpki: host.device.rootSpki, deviceId: host.device.deviceId,
            nowMs: UInt64(Date().timeIntervalSince1970 * 1000), priorGeneration: host.device.bookGeneration, priorHash: host.device.bookHash) {
            try? browser.start(key: key)
        }
        return browser
    }
    func stopWatching(forget: Bool) {
        computerDesk.stop()
        if let watcher { let previous = watchTail; watchTail = Task { await previous?.value; await watcher.close() } }
        for browser in watchDiscoveries.values { browser.stop() }
        watchDiscoveries = [:]
        if forget {
            watcher = nil; computerDesk = PhoneComputerDesk(); otherOpening = nil
            // Only remove foreground notices posted for other computers; leave APNs Lock Screen alerts untouched.
            let identifiers = PhoneComputerNotices.forgetAll()
            if !identifiers.isEmpty {
                let center = UNUserNotificationCenter.current()
                center.removePendingNotificationRequests(withIdentifiers: identifiers)
                center.removeDeliveredNotifications(withIdentifiers: identifiers)
            }
        }
    }
    /** A computer gone from this phone: its notifications go too. */
    func forgetNotices(_ host: RegisteredHost, onlyThisComputer: Bool) {
        let identifiers = PhoneComputerNotices.forget(computer: host.id)
        let center = UNUserNotificationCenter.current()
        if onlyThisComputer {
            center.removePendingNotificationRequests(withIdentifiers: identifiers)
            center.removeDeliveredNotifications(withIdentifiers: identifiers)
        } else { center.removeAllDeliveredNotifications() }
    }
    /** Bonjour for that computer's own key, a fresh pairing's LAN hints, then its own relay; never the selected computer's ways in. */
    private func watchCandidates(_ host: RegisteredHost, mode: NativeConnectionMode) async throws -> [NativePathCandidate] {
        let keys = PhoneKeys.provider(host.keys)
        let result = mode == .relayOnly ? [] : (try await directCandidates(host, browser: watchDiscoveries[host.id]))
        return result + NativeListWatcher.relayCandidates(device: host.device, keys: keys)
    }
    private func receive(_ reading: NativeWatchReading) async {
        let notifying = PhoneComputerNotices.isOn && UIApplication.shared.applicationState == .active
        switch computerDesk.receive(reading, notifying: notifying) {
        case .dropped, .kept: return
        case let .notify(session):
            guard let host = hosts.first(where: { $0.id == reading.id }) else { return }
            PhoneComputerNotices.post(name: computerName(host), computer: host.id, session: session)
        case let .retire(proof):
            // The same retirement as the selected computer's: profile, keys and encrypted cache, on the Root-signed proof only.
            guard let host = hosts.first(where: { $0.id == reading.id }) else { return }
            await retire(host, proof: proof)
        }
    }
    /** A tapped notification: opened now, or once the store is open again after the App comes back. */
    func requestOther(computer: String, session: String) async {
        guard storeState == .ready, store != nil else { pendingOther = (computer, session); return }
        await openOther(computer: computer, session: session)
    }
    /** The computer menu: a plain switch, which an item of 其他电脑 still being opened gives way to. */
    func switchComputer(_ host: RegisteredHost) async {
        otherOpening = nil
        if selectedHost?.id != host.id { await connect(host) }
    }
    /** An item of 其他电脑, or a notification: switch to that computer, then open the session once it is ready there. */
    func openOther(computer id: String, session: String?) async {
        guard let host = hosts.first(where: { $0.id == id }) else { return }
        let opening = UUID(); otherOpening = opening
        tab = .code
        if selectedHost?.id != id { await connect(host, resumePreviousSession: session == nil) }
        guard otherOpening == opening, selectedHost?.id == id, transportReady, hasLiveSnapshot, let session else { return }
        guard snapshot["tasks"].array.contains(where: { $0["id"].string == session && !$0["archived"].bool }) else {
            if !snapshot["tasksComplete"].bool {
                queuePendingQuestionLink(computer: id, target: .session(session))
            }
            return
        }
        otherOpening = nil
        await openNotifiedSession(computer: id, session: session)
    }
}

/** 「其他电脑等你处理时通知」: off by default, only while the App is in front, never a session's title. */
@MainActor enum PhoneComputerNotices {
    static let key = "LatchNotifyOtherComputers"
    static var isOn: Bool { UserDefaults.standard.bool(forKey: key) }
    /** Where each posted notification leads, in this process only; the notification itself carries a random ID. */
    private static var targets = PhoneNoticeTargets()
    static func change(to next: Bool) async -> Bool {
        guard next else { UserDefaults.standard.set(false, forKey: key); return true }
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        UserDefaults.standard.set(granted, forKey: key)
        return granted
    }
    static func post(name: String, computer: String, session: String) {
        let id = targets.add(computer: computer, session: session)
        let content = UNMutableNotificationContent()
        content.body = PhoneComputers.notificationBody(name)
        // Posted only while the App is in front; foreground notices stay silent while background alerts keep sound.
        content.threadIdentifier = "other-computers"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
    static func target(_ id: String) -> (computer: String, session: String)? { targets.take(id) }
    static func forget(computer: String) -> [String] { targets.forget(computer: computer) }
    static func forgetAll() -> [String] { targets.forgetAll() }
}

extension Notification.Name {
    static let latchOpenOther = Notification.Name("app.latch.open-other-computer")
}

/** Transfers a non-Sendable Objective-C completion block onto the main queue without Swift 6 bridged async hops. */
private final class NoticeCompletionBox<Value>: @unchecked Sendable {
    let call: (Value) -> Void
    init(_ call: @escaping (Value) -> Void) { self.call = call }
}

private func runNoticeOnMain(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
        MainActor.assumeIsolated(work)
    } else {
        DispatchQueue.main.async { MainActor.assumeIsolated(work) }
    }
}

/**
 * Suppresses foreground APNs only when the active computer's live transport is ready and its private content window is
 * confirmed; shows all other foreground notices silently (sound is reserved for background and Lock Screen alerts), and
 * turns a tap into a switch and open.
 *
 * Uses the explicit Objective-C completion-handler callbacks rather than Swift 6 bridged `async` methods so
 * `completionHandler` is always invoked on the main thread (avoiding cooperative-executor background hops on launch).
 */
final class PhoneNoticeDelegate: NSObject, UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let request = notification.request
        let isRemotePush = request.trigger is UNPushNotificationTrigger
        let pushRoute = request.content.userInfo["route"] as? String
        let reply = NoticeCompletionBox(completionHandler)
        runNoticeOnMain {
            PhonePush.shared.invalidateBadgeMemo()
            let decision = PhonePush.shared.foregroundPresentation(isRemotePush: isRemotePush, pushRoute: pushRoute)
            switch decision {
            case .suppress:
                reply.call([])
            case .silentBanner:
                reply.call([.banner, .list])
            }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let request = response.notification.request
        let isRemotePush = request.trigger is UNPushNotificationTrigger
        let info = request.content.userInfo
        let route = info["route"] as? String
        let ticket = info["ticket"] as? String
        let actionIdentifier = response.actionIdentifier
        let localComputer = info["localComputer"] as? String
        let localSession = info["localSession"] as? String
        let identifier = request.identifier
        let reply = NoticeCompletionBox<Void> { _ in completionHandler() }
        runNoticeOnMain {
            if isRemotePush {
                if let route, let ticket,
                   let hint = PhonePushHint(route: route, ticket: ticket, intent: PhonePushHint.Intent(notificationAction: actionIdentifier)) {
                    PhonePush.shared.visit(hint)
                }
            } else if let localComputer, let localSession {
                PhonePush.shared.visitLocal(computer: localComputer, session: localSession)
            } else if let target = PhoneComputerNotices.target(identifier) {
                PhonePush.shared.visitLocal(computer: target.computer, session: target.session)
            }
            reply.call(())
        }
    }
}
