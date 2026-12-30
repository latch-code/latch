import Foundation
@testable import LatchNativeCore
import NIOCore
import NIOEmbedded
import NIOHTTP2
import NIOTransportServices

/** A paired fixture device on a loopback Host: the same steps the App's pairing takes, with in-memory keys. */
struct ReconnectDevice {
    let device: PreparedNativeDevice
    let keys: FixtureKeys
    let directory: URL
    let port: UInt16
    func open(port override: UInt16? = nil) async throws -> NativeHTTPConnection {
        try await NativeHTTPConnection.open(host: "127.0.0.1", port: override ?? port, rootSpki: device.rootSpki,
            knockKey: device.knockKey, identity: keys.identity())
    }
    func workspace(prefetch: Bool, installed: (@MainActor @Sendable (NativeInstalledTransport) -> Void)? = nil) throws -> NativeWorkspace {
        let vault = try EncryptedVault(directory: directory.appendingPathComponent(UUID().uuidString), key: LinkBytes.random(32), binding: device.hostId)
        return try NativeWorkspace(device: device, keys: keys, vault: vault, onTransportInstalled: installed, prefetchChallenge: { prefetch })
    }
}

@MainActor func reconnectDevice(_ input: [String: Any]) async throws -> ReconnectDevice {
    let invitation = try PairingInvitation.parse(input["payload"] as? String ?? "", privateOnly: false), port = try fixturePort(input), keys = try FixtureKeys()
    let pairing = try NativePairing(invitation: invitation, keys: keys)
    let temporary = try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: invitation.rootSpki, knockKey: invitation.knockKey)
    _ = try await pairing.begin(on: temporary, name: "Swift reconnect fixture", gatewayHash: Data(repeating: 0, count: 32))
    var approved = false
    for _ in 0..<60 {
        if let view = try await pairing.status(on: temporary), view.status == "approved" { approved = true; break }
        try await Task.sleep(for: .milliseconds(50))
    }
    guard approved else { throw NativeFailure.unavailable }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-reconnect-" + UUID().uuidString)
    let vault = try EncryptedVault(directory: directory, key: LinkBytes.random(32), binding: invitation.hostId)
    let device = try await pairing.complete(on: temporary) { device in try await vault.storeMetadata(JSONEncoder().encode(device), name: "device") }
    await temporary.close()
    return ReconnectDevice(device: device, keys: keys, directory: directory, port: port)
}

private func elapsedMs(since start: ContinuousClock.Instant) -> Double {
    let duration = start.duration(to: .now)
    return Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
}

/** The connection a candidate opened, and when candidates started dialing. */
actor ReconnectBox {
    var connection: NativeHTTPConnection?
    var starts: [Double] = []
    func keep(_ value: NativeHTTPConnection) { connection = value }
    func started(_ ms: Double) { starts.append(ms) }
}
@MainActor final class ReconnectInstalls {
    var count = 0
    var epoch: NativeTransportEpoch?
    func record(_ path: NativeInstalledTransport) { count += 1; epoch = path.epoch }
}

private func fixtureFailure(_ name: String) -> FixtureStage { FixtureStage(name: name) }

@MainActor private func routeWaitRules() async throws {
    let probes = FixtureCounter()
    let timeout = PhoneRouteWait { duration in
        if duration == .seconds(30) { await probes.increment() }
    }
    try await timeout.beforeDial(offline: true, manual: true)
    try await timeout.beforeDial(offline: false, manual: false)
    guard await probes.value == 0 else { throw fixtureFailure("manual-or-online-paused") }
    try await timeout.beforeDial(offline: true, manual: false)
    guard await probes.value == 1, !timeout.routeAvailable() else { throw fixtureFailure("missing-route-callback") }

    for cancelled in [false, true] {
        let timer = FixtureGate()
        let pause = PhoneRouteWait { _ in try await timer.wait() }
        guard !pause.isWaiting else { throw fixtureFailure("route-wait-initial") }
        let attempt = Task { try await pause.beforeDial(offline: true, manual: false) }
        defer { attempt.cancel() }
        for _ in 0..<200 {
            if await timer.waiting { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        guard await timer.waiting, pause.isWaiting else { throw fixtureFailure("offline-retry-not-held") }
        if cancelled {
            attempt.cancel()
            do { try await attempt.value; throw fixtureFailure("cancelled-retry-ran") } catch is CancellationError {}
        } else {
            guard pause.routeAvailable(), !pause.routeAvailable() else { throw fixtureFailure("route-wake-once") }
            try await attempt.value
        }
        guard !pause.routeAvailable(), !pause.isWaiting else { throw fixtureFailure("stale-route-wait") }
    }
}

/** Retry and relay timing, the path filter, last winners, the timeline ring, the background hold and PING liveness. */
@MainActor func runReconnectRules() async throws -> [String: Any] {
    // A cold start owns the retry even while the workspace is being prepared. Only the most recent route wins.
    let first = PhoneInitialDial()
    first.retry()
    var attempts = 0
    try await first.run(mode: nil) { mode, manual in
        attempts += 1
        guard manual, attempts <= 2 else { throw fixtureFailure("cold-retry-count") }
        if attempts == 1 {
            guard mode == nil else { throw fixtureFailure("cold-retry-preference") }
            first.retry()
            first.retry(via: .relayOnly)
            try Task.checkCancellation()
            throw fixtureFailure("cold-retry-not-cancelled")
        }
        guard mode == .relayOnly else { throw fixtureFailure("cold-retry-relay") }
        // An installation which won before cancellation must not start a second connection.
        first.retry()
    }
    guard attempts == 2 else { throw fixtureFailure("cold-retry-missed") }
    let normal = PhoneInitialDial()
    guard !normal.isDialing else { throw fixtureFailure("cold-dial-idle") }
    do {
        try await normal.run(mode: .relayPreferred) { mode, manual in
            guard normal.isDialing, mode == .relayPreferred, !manual else { throw fixtureFailure("cold-dial") }
            throw NativeFailure.unavailable
        }
        throw fixtureFailure("cold-dial-swallowed-failure")
    } catch NativeFailure.unavailable {}
    guard !normal.isDialing else { throw fixtureFailure("cold-dial-finished") }

    // A primary network switch during cold start restarts dialing automatically (manual: false) up to 3 times instead of dropping to offline.
    let netRestart = PhoneInitialDial()
    var netAttempts = 0
    var fourthRefused = false
    try await netRestart.run(mode: .auto) { mode, manual in
        netAttempts += 1
        guard !manual, mode == .auto else { throw fixtureFailure("cold-net-restart-args") }
        if netAttempts <= 3 {
            guard netRestart.restartForNetworkChange() else { throw fixtureFailure("cold-net-restart-allowed") }
            try Task.checkCancellation()
            throw fixtureFailure("cold-net-restart-not-cancelled")
        }
        fourthRefused = !netRestart.restartForNetworkChange()
    }
    guard netAttempts == 4, fourthRefused, !netRestart.isDialing else { throw fixtureFailure("cold-net-restart-cap") }

    // Other computers have their own list-only connections. The selected computer's mode must not leak into them.
    let lan = try NativePathCandidate(id: "lan", kind: .direct) { throw NativeFailure.unavailable }
    let relay = try NativePathCandidate(id: "relay", kind: .relay) { throw NativeFailure.unavailable }
    let backup = try NativePathCandidate(id: "backup", kind: .relay) { throw NativeFailure.unavailable }
    let extra = try NativePathCandidate(id: "extra", kind: .relay) { throw NativeFailure.unavailable }
    let choices = [lan, relay, backup, extra]
    guard NativeListWatcher.orderedCandidates(choices, mode: .auto).map(\.id) == ["lan", "relay", "backup"],
          NativeListWatcher.orderedCandidates(choices, mode: .relayPreferred).map(\.id) == ["relay", "backup", "lan"],
          NativeListWatcher.orderedCandidates(choices, mode: .relayOnly).map(\.id) == ["relay", "backup"],
          NativeListWatcher.orderedCandidates([lan], mode: .relayOnly).isEmpty else { throw fixtureFailure("watch-mode") }

    let lookups = NativeRelayLookups()
    guard lookups.begin("first"), !lookups.begin("first"),
          (1...5).allSatisfy({ lookups.begin("other-\($0)") }), !lookups.begin("excess") else { throw fixtureFailure("dns-limit") }
    lookups.finish("first")
    guard lookups.begin("first") else { throw fixtureFailure("dns-stale") }

    // The Host's first list can be partial while the Harness starts. A confirmed empty list is already final.
    let partial: NativeJSON = .object(["tasks": .array([])])
    let complete: NativeJSON = .object(["tasks": .array([]), "tasksComplete": .bool(true)])
    var firstList: NativeJSON? = partial, listReads = 0
    try await NativeReconnectPolicy.recoverIncompleteList(current: { firstList }) {
        listReads += 1
        firstList = .object(["tasks": .array([.object(["id": .string("session")])]), "tasksComplete": .bool(true)])
    }
    guard listReads == 1, firstList?["tasks"].array.first?["id"].string == "session" else { throw fixtureFailure("initial-list") }
    try await NativeReconnectPolicy.recoverIncompleteList(current: { complete }) { throw fixtureFailure("complete-empty-list-retried") }
    // Lose the selection while the first delay is running. Its read must never reach the replacement connection.
    let withdraw = Task { @MainActor in firstList = nil }
    firstList = partial
    try await NativeReconnectPolicy.recoverIncompleteList(current: { firstList }) { throw fixtureFailure("old-list-retried") }
    await withdraw.value

    // An idle session can have only resumed heartbeats. Its first readable list must trigger one full body read.
    let host = UUID(), selection = UUID(), content = UUID()
    let resume = PhoneResumingSession(session: "held", host: host, selection: selection, content: content, tab: .code, agentPath: [])
    var deferred: PhoneResumingSession? = resume
    func listing(_ present: Bool, complete: Bool) -> NativeJSON {
        .object(["device": .object(["status": .string("active"), "scopes": .array([.string("view")])]),
            "tasks": .array(present ? [.object(["id": .string("held")])] : []), "tasksComplete": .bool(complete)])
    }
    guard PhoneResumingSession.resolve(&deferred, current: resume, snapshot: listing(false, complete: false)) == nil, deferred == resume,
          PhoneResumingSession.resolve(&deferred, current: resume, snapshot: listing(true, complete: false)) == .read,
          PhoneResumingSession.resolve(&deferred, current: resume, snapshot: listing(true, complete: true)) == nil else { throw fixtureFailure("held-session-appears") }
    deferred = resume
    guard PhoneResumingSession.resolve(&deferred, current: resume, snapshot: listing(false, complete: true)) == .close else { throw fixtureFailure("held-session-gone") }
    for changed in [
        PhoneResumingSession(session: "held", host: UUID(), selection: selection, content: content, tab: .code, agentPath: []),
        PhoneResumingSession(session: "held", host: host, selection: UUID(), content: content, tab: .code, agentPath: []),
        PhoneResumingSession(session: "held", host: host, selection: selection, content: UUID(), tab: .code, agentPath: []),
        PhoneResumingSession(session: "held", host: host, selection: selection, content: content, tab: .settings, agentPath: []),
    ] {
        deferred = resume
        guard PhoneResumingSession.resolve(&deferred, current: changed, snapshot: listing(true, complete: true)) == nil,
              deferred == nil else { throw fixtureFailure("held-session-changed") }
    }

    let tapped = PhoneResumingSession(session: "held", host: host, selection: selection, content: content,
        tab: .code, agentPath: [], requiresRetainedLease: false)
    deferred = tapped
    guard PhoneResumingSession.resolve(&deferred, current: tapped, snapshot: listing(false, complete: false)) == nil,
          deferred == tapped, PhoneResumingSession.resolve(&deferred, current: tapped, snapshot: listing(true, complete: true)) == .read,
          deferred == nil else { throw fixtureFailure("cached-selection-confirmed") }
    deferred = tapped
    guard PhoneResumingSession.resolve(&deferred, current: nil, snapshot: listing(true, complete: true)) == nil, deferred == nil
    else { throw fixtureFailure("cached-selection-left") }
    deferred = tapped
    guard PhoneResumingSession.resolve(&deferred, current: resume, snapshot: listing(true, complete: true)) == nil, deferred == nil
    else { throw fixtureFailure("cached-selection-cannot-restore-window") }

    // A network change retries at once; failures still back off with bounded jitter.
    guard NativeReconnectPolicy.delay(attempt: 0, afterNetworkChange: true, jitter: 1) == .zero,
          NativeReconnectPolicy.delay(attempt: 0, afterNetworkChange: false, jitter: 0) == .milliseconds(500),
          NativeReconnectPolicy.delay(attempt: 0, afterNetworkChange: false, jitter: 1) == .milliseconds(625),
          NativeReconnectPolicy.delay(attempt: 1, afterNetworkChange: true, jitter: 0) == .seconds(1),
          NativeReconnectPolicy.delay(attempt: 50, afterNetworkChange: false, jitter: 1) == .milliseconds(37_500) else { throw fixtureFailure("backoff") }
    guard NativeReconnectPolicy.relayDelay(directKnown: false, lastWinner: nil) == .zero,
          NativeReconnectPolicy.relayDelay(directKnown: false, lastWinner: .relay) == .zero,
          NativeReconnectPolicy.relayDelay(directKnown: true, lastWinner: nil) == .milliseconds(250),
          NativeReconnectPolicy.relayDelay(directKnown: false, lastWinner: .direct) == .milliseconds(600) else { throw fixtureFailure("relay-delay") }
    var winners = NativeWinningPaths()
    let home = Data(repeating: 1, count: 32), office = Data(repeating: 2, count: 32)
    winners.record(.direct, gateway: home); winners.record(.relay, gateway: office); winners.record(.direct, gateway: nil)
    for index in 0..<16 { winners.record(.relay, gateway: Data(repeating: UInt8(10 + index), count: 32)) }
    guard winners.winner(gateway: home) == nil, winners.winner(gateway: nil) == nil,
          winners.winner(gateway: Data(repeating: 25, count: 32)) == .relay else { throw fixtureFailure("winners") }
    winners.record(.direct, gateway: home)
    guard winners.winner(gateway: home) == .direct else { throw fixtureFailure("winners") }
    // The first callback of a monitor is a baseline and cancels nothing; only a different path is a change.
    var filter = NativeNetworkChangeFilter()
    let wifi = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.0.2.1:0"])
    let cellular = NativeNetworkSignature(usable: true, interfaces: ["cellular/pdp_ip0"], gateways: [])
    let changes = [filter.observe(wifi), filter.observe(wifi), filter.observe(cellular), filter.observe(cellular),
        filter.observe(NativeNetworkSignature(usable: false, interfaces: [], gateways: []))]
    filter.reset()
    guard changes == [.baseline, .unchanged, .changed, .unchanged, .changed], filter.observe(cellular) == .baseline else { throw fixtureFailure("filter") }
    // Repeated callbacks may reorder the same secondary routes. Never discard an active dial or short hold for those.
    let interfaces = ["wifi/en0", "other/utun1", "other/utun2"]
    let gateways = ["192.0.2.1:0", "192.0.2.2:0", "192.0.2.3:0"]
    filter.reset()
    var resets = 0
    for i in 0..<20 {
        let links = i.isMultiple(of: 2) ? interfaces : [interfaces[0], interfaces[2], interfaces[1]]
        let routes = i.isMultiple(of: 3) ? gateways : [gateways[0], gateways[2], gateways[1]]
        if filter.observe(NativeNetworkSignature(usable: true, interfaces: links, gateways: routes)) == .changed { resets += 1 }
    }
    guard resets == 0 else { throw fixtureFailure("secondary-routes-\(resets)-false-changes") }
    let otherPrimary = [interfaces[1], interfaces[0], interfaces[2]]
    guard filter.observe(NativeNetworkSignature(usable: true, interfaces: otherPrimary, gateways: gateways)) == .changed,
          filter.observe(NativeNetworkSignature(usable: true, interfaces: otherPrimary, gateways: Array(gateways.reversed()))) == .changed,
          filter.observe(NativeNetworkSignature(usable: true, interfaces: otherPrimary, gateways: [])) == .changed
    else { throw fixtureFailure("routing-changes") }
    // Secondary interface/gateway churn keeps the same primary route and must not disrupt live dials or watchers.
    let primaryA = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0", "other/utun1"], gateways: ["192.0.2.1:0", "10.0.0.1:0"])
    let primarySecondaryChurn = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0", "other/utun9"], gateways: ["192.0.2.1:0", "10.0.0.9:0"])
    let primaryGwChanged = NativeNetworkSignature(usable: true, interfaces: ["wifi/en0"], gateways: ["192.0.2.254:0"])
    let primaryDown = NativeNetworkSignature(usable: false, interfaces: ["wifi/en0"], gateways: ["192.0.2.1:0"])
    guard primaryA.samePrimaryRoute(as: primarySecondaryChurn),
          !primaryA.samePrimaryRoute(as: cellular),
          !primaryA.samePrimaryRoute(as: primaryGwChanged),
          !primaryA.samePrimaryRoute(as: primaryDown) else { throw fixtureFailure("primary-route-comparison") }
    try await routeWaitRules()
    let ring = NativeConnectionTimeline()
    ring.begin()
    for _ in 0..<100 { ring.record(.connect, path: .direct, ordinal: 300) }
    ring.recordOnce(.firstBrowse); ring.recordOnce(.firstBrowse)
    let entries = ring.entries()
    guard entries.count == NativeConnectionTimeline.capacity, entries.last?.phase == .firstBrowse,
          entries.filter({ $0.phase == .firstBrowse }).count == 1, entries.allSatisfy({ $0.round == 1 }) else { throw fixtureFailure("ring") }
    // The stay: content is kept on entry; at the limit only the connection goes, once; return reports whether it was kept.
    var log: [String] = []
    let hold = NativeBackgroundHold(limit: .milliseconds(200))
    hold.enter(prepare: { log.append("prepare") }, finish: { log.append("finish") }, park: { log.append("park") })
    guard log == ["prepare"], hold.holding, !hold.parked else { throw fixtureFailure("hold-enter") }
    try await Task.sleep(for: .milliseconds(100))
    guard log == ["prepare"] else { throw fixtureFailure("hold-early") }
    try await Task.sleep(for: .milliseconds(250))
    hold.expired()
    guard log == ["prepare", "park", "finish"], hold.holding, hold.parked else { throw fixtureFailure("hold-expiry") }
    guard hold.resume() == .parked, !hold.holding, hold.resume() == .none else { throw fixtureFailure("hold-parked-return") }
    log = []
    hold.enter(prepare: { log.append("prepare") }, finish: { log.append("finish") }, park: { log.append("park") })
    hold.release(); hold.expired(); hold.release()
    try await Task.sleep(for: .milliseconds(300))
    guard log == ["prepare", "finish"], !hold.holding else { throw fixtureFailure("hold-lock") }
    log = []
    hold.enter(prepare: { log.append("prepare") }, finish: { log.append("finish") }, park: { log.append("park") })
    let resumed = hold.resume(), again = hold.resume()
    try await Task.sleep(for: .milliseconds(300))
    guard resumed == .kept, again == .none, log == ["prepare", "finish"] else { throw fixtureFailure("hold-resume") }
    guard NativeBackgroundHold.limit == .seconds(30) else { throw fixtureFailure("hold-limit") }
    return ["initialListRecovers": true, "backoff": true, "relayDelay": true, "winners": true, "filter": true, "ring": true, "holdKeepsContent": true,
        "holdParksConnection": true, "holdLockTearsDown": true, "holdResumes": true, "drafts": try reconnectDraftRules(), "presentation": try reconnectPresentationRules(), "liveness": try livenessRules()]
}

/** Recreating a composer's field only reads the live session's draft; it never commits the locked field's empty display. */
@MainActor private func reconnectDraftRules() throws -> [String: Bool] {
    let drafts = PhoneConversationDrafts(), old = drafts.opening
    let note = "未发送的草稿"
    drafts.set(note, for: "first", opening: old, permitted: true)
    guard drafts.text(for: "first", visible: false).isEmpty else { throw fixtureFailure("draft-hidden") }
    drafts.set("", for: "first", opening: old, permitted: false)
    drafts.set("another", for: "second", opening: old, permitted: true)
    guard drafts.text(for: "first", visible: true) == note,
          drafts.text(for: "second", visible: true) == "another" else { throw fixtureFailure("draft-recreated") }
    drafts.set("é", for: "second", opening: old, permitted: true)
    drafts.set("e\u{301}", for: "second", opening: old, permitted: true)
    guard drafts.text(for: "second", visible: true).utf8.elementsEqual("e\u{301}".utf8) else { throw fixtureFailure("draft-exact-text") }
    guard drafts.take(for: "second", matching: "é") == nil,
          drafts.take(for: "second", matching: "e\u{301}") == "e\u{301}" else { throw fixtureFailure("submit-changed-draft") }
    drafts.set("next", for: "second", opening: old, permitted: true)
    // A matching SSE message or receipt does not touch the new draft. A known refusal gives back only what was taken.
    drafts.restore("refused", for: "second", opening: old)
    guard drafts.text(for: "second", visible: true) == "next\n\nrefused" else { throw fixtureFailure("submit-restore-with-next-draft") }
    let attached = try NativePendingWrite(method: .post, path: "/link/api/tasks/second/prompt",
        fields: ["prompt": .string("timed out"), "attachmentIds": .array([.string("fixture-upload")])])
    drafts.set("new draft", for: "second", opening: old, permitted: true)
    drafts.restoreRefusedPrompt(attached, taken: nil, confirmedRetry: true, opening: old, permitted: true)
    guard drafts.text(for: "second", visible: true) == "new draft\n\ntimed out", drafts.text(for: "first", visible: true) == note else {
        throw fixtureFailure("confirmed-retry-after-switch")
    }
    drafts.restoreRefusedPrompt(attached, taken: nil, confirmedRetry: false, opening: old, permitted: true)
    drafts.restoreRefusedPrompt(attached, taken: nil, confirmedRetry: true, opening: old, permitted: false)
    guard drafts.text(for: "second", visible: true) == "new draft\n\ntimed out" else { throw fixtureFailure("unowned-refusal-restored") }
    drafts.set("", for: "second", opening: old, permitted: true)
    guard drafts.text(for: "second", visible: true).isEmpty else { throw fixtureFailure("draft-deleted") }
    drafts.restore("returned", for: "first", opening: old)
    guard drafts.text(for: "first", visible: true) == PhonePending.joined(note, "returned"),
          drafts.text(for: "second", visible: true).isEmpty else { throw fixtureFailure("draft-returned-to-original") }
    drafts.clear()
    drafts.restoreRefusedPrompt(attached, taken: nil, confirmedRetry: true, opening: old, permitted: true)
    guard drafts.text(for: "second", visible: true).isEmpty else { throw fixtureFailure("retry-crossed-draft-opening") }
    drafts.restore("late return", for: "first", opening: old)
    drafts.set(note, for: "first", opening: old, permitted: true)
    guard drafts.text(for: "first", visible: true).isEmpty else { throw fixtureFailure("draft-old-writer") }
    // Kept across a lock: the archive carries drafts and 拒绝说明, and a later opening takes back only what it has not rewritten.
    let kept = PhoneConversationDrafts(), keptOpening = kept.opening
    guard kept.archive() == nil else { throw fixtureFailure("draft-archive-empty") }
    let destination = PhoneStart.Destination(workspaceId: "retired")
    let newKey = PhoneAttachments.newSessionKey
    kept.set("project draft", for: newKey, opening: keptOpening, permitted: true, destination: destination)
    kept.set("left behind", for: "first", opening: keptOpening, permitted: true)
    kept.set("already here", for: "second", opening: keptOpening, permitted: true)
    kept.setNote("改用 2.103", for: "approval-1", opening: keptOpening)
    guard let sealed = kept.archive() else { throw fixtureFailure("draft-archive-written") }
    kept.clear()
    let returning = kept.opening
    guard kept.startDestination == nil else { throw fixtureFailure("draft-start-locked") }
    kept.set("typed since", for: "second", opening: returning, permitted: true)
    kept.adopt(sealed, opening: old)
    guard kept.text(for: "first", visible: true).isEmpty else { throw fixtureFailure("draft-archive-old-opening") }
    kept.adopt(sealed, opening: returning)
    guard kept.startDestination == destination, kept.take(for: newKey) == "project draft", kept.startDestination == nil
    else { throw fixtureFailure("draft-start-destination") }
    kept.set("new chat", for: newKey, opening: returning, permitted: true, destination: .init(workspaceId: nil))
    kept.adopt(sealed, opening: returning)
    guard kept.startDestination == .init(workspaceId: nil), kept.take(for: newKey) == "new chat"
    else { throw fixtureFailure("draft-start-older-opening") }
    guard kept.text(for: "first", visible: true) == "left behind", kept.text(for: "second", visible: true) == "typed since",
          kept.note(for: "approval-1") == "改用 2.103" else { throw fixtureFailure("draft-archive-adopted") }
    kept.setNote("", for: "approval-1", opening: returning)
    guard kept.note(for: "approval-1") == nil, PhoneDraftArchive.decode(Data("not json".utf8)) == nil else { throw fixtureFailure("draft-archive-note-cleared") }
    // The vault stamps each copy with the Host instance and the device's access, and takes back only what that still admits.
    func access(_ instance: String = "inst-1", status: String = "active", scopes: [String] = ["view", "run"], dataScope: String = "files") -> PhoneDraftArchive.Access {
        PhoneDraftArchive.Access(instance: instance, status: status, scopes: scopes, dataScope: dataScope)
    }
    let snapshotAccess = PhoneDraftArchive.Access(snapshot: .object(["instanceId": .string("inst-1"),
        "device": .object(["status": .string("active"), "scopes": .array([.string("run"), .string("view")]), "dataScope": .string("files")])]))
    guard snapshotAccess == access(), PhoneDraftArchive.Access(snapshot: .object(["device": .object(["status": .string("active")])])) == nil
    else { throw fixtureFailure("draft-archive-access-read") }
    guard let stamped = PhoneDraftArchive.merged(stored: nil, current: sealed, access: access()),
          PhoneDraftArchive.decode(stamped)?.access == access() else { throw fixtureFailure("draft-archive-stamped") }
    let merged = PhoneDraftArchive.merged(stored: stamped, current: PhoneDraftArchive(drafts: ["second": "mine"], notes: [:]).encoded(), access: access())
    guard let merged, let mergedValue = PhoneDraftArchive.decode(merged), mergedValue.drafts == ["first": "left behind", "second": "mine", newKey: "project draft"],
          mergedValue.startDestination == destination,
          mergedValue.notes == ["approval-1": "改用 2.103"] else { throw fixtureFailure("draft-archive-merged") }
    let replacement = PhoneDraftArchive(drafts: [newKey: "new"], notes: [:], startDestination: .init(workspaceId: nil))
    guard let replaced = PhoneDraftArchive.merged(stored: stamped, current: replacement.encoded(), access: access()),
          PhoneDraftArchive.decode(replaced)?.startDestination == .init(workspaceId: nil)
    else { throw fixtureFailure("draft-start-retarget") }
    // Written under wider access: the old copy goes rather than being merged in.
    guard let narrowedMerge = PhoneDraftArchive.merged(stored: stamped, current: PhoneDraftArchive(drafts: ["second": "mine"], notes: [:]).encoded(),
              access: access(dataScope: "work")), PhoneDraftArchive.decode(narrowedMerge)?.drafts == ["second": "mine"],
          PhoneDraftArchive.decode(narrowedMerge)?.notes.isEmpty == true else { throw fixtureFailure("draft-archive-merge-narrowed") }
    guard PhoneDraftArchive.restorable(stamped, under: access()) != nil,
          PhoneDraftArchive.restorable(stamped, under: access(scopes: ["view", "run", "approve:standard"], dataScope: "all")) != nil,
          PhoneDraftArchive.restorable(stamped, under: access("inst-2")) == nil,
          PhoneDraftArchive.restorable(stamped, under: access(scopes: ["run"])) == nil,
          PhoneDraftArchive.restorable(stamped, under: access(dataScope: "work")) == nil,
          PhoneDraftArchive.restorable(stamped, under: access(status: "revoked")) == nil,
          PhoneDraftArchive.restorable(stamped, under: nil) == nil,
          PhoneDraftArchive.restorable(sealed, under: access()) == nil else { throw fixtureFailure("draft-archive-access-narrowed") }
    func editor(_ fields: [String: NativeJSON] = [:], permission: NativeJSON = .null, scopes: [String] = ["view", "run"], active: Bool = true, bodyOpen: Bool = true) -> Bool {
        var summary = fields
        summary["id"] = .string("first")
        let device: NativeJSON = .object(["status": .string(active ? "active" : "revoked"), "scopes": .array(scopes.map(NativeJSON.string))])
        return PhoneConversation.keepsOfflineEditor(summary: .object(summary), permission: permission, device: device, bodyOpen: bodyOpen)
    }
    guard editor(), !editor(bodyOpen: false), !editor(active: false), !editor(scopes: ["view"]), !editor(scopes: ["run"]),
          !editor(["agentPrivate": .bool(true)]), !editor(["agent": .object([:])]), !editor(["personal": .object([:])]),
          !editor(["generalChat": .bool(true)]), !editor(["automationId": .string("auto")]), !editor(["imported": .object([:])]),
          !editor(["permissionDrift": .bool(true)]), !editor(permission: .object(["drift": .object([:])])) else { throw fixtureFailure("draft-offline-editor") }
    try attachmentDraftRules()
    try preparingPromptRules()
    return ["windowHidesText": true, "recreatedFieldKeepsDraft": true, "editingCanClear": true, "resetRejectsOldWriter": true, "onlyPermittedCodeEditsOffline": true,
        "archiveBoundToAccess": true, "uploadKeepsNextDraft": true, "unsentUploadSurvivesLock": true]
}

@MainActor private func preparingPromptRules() throws {
    let drafts = PhoneConversationDrafts(), opening = drafts.opening, owner = UUID()
    let text = "下一条草稿", id = "first"
    drafts.set(text, for: id, opening: opening, permitted: true)
    guard drafts.reserve(for: id, owner: owner, matching: text, followUp: .send),
          let visible = drafts.preparingPrompt(for: id, requestId: owner.uuidString), visible.showsDraft,
          visible.text == text, drafts.preparingPrompt(for: "other", requestId: owner.uuidString) == nil,
          drafts.preparingPrompt(for: id, requestId: UUID().uuidString) == nil else { throw fixtureFailure("draft-preparing") }
    drafts.set(text, for: id, opening: opening, permitted: true)
    let write = try NativePendingWrite(method: .post, path: "/link/api/tasks/first/prompt", fields: ["prompt": .string(text)], requestId: owner.uuidString)
    let detail: NativeJSON = .object(["summary": .object(["id": .string(id)])])
    guard drafts.claim(for: id, owner: owner) == text, drafts.preparingPrompt(for: id, requestId: owner.uuidString) == nil,
          let pending = PhoneSubmittingPrompt(requestId: write.requestId, pending: [write], session: id, detail: detail),
          pending.requestId == visible.requestId, pending.text == visible.text, pending.status == visible.status,
          pending.showsDraft else { throw fixtureFailure("draft-preparing-handoff") }
    drafts.restoreReservation(for: id, owner: owner)
    guard drafts.text(for: id, visible: true) == text else { throw fixtureFailure("draft-preparing-next") }
    let later = UUID()
    guard drafts.reserve(for: id, owner: later, matching: text, followUp: .queue),
          let queued = drafts.preparingPrompt(for: id, requestId: later.uuidString), !queued.newTurn,
          queued.status == "正在排队…" else { throw fixtureFailure("draft-preparing-queue") }
    drafts.set("再补一句", for: id, opening: opening, permitted: true)
    drafts.restoreReservation(for: id, owner: later)
    drafts.restoreReservation(for: id, owner: later)
    guard drafts.text(for: id, visible: true) == text + "\n\n再补一句" else { throw fixtureFailure("draft-preparing-interrupted") }
}

@MainActor private func attachmentDraftRules() throws {
    let drafts = PhoneConversationDrafts(), opening = drafts.opening, owner = UUID(), other = UUID()
    let original = "e\u{301}"
    drafts.set(original, for: "first", opening: opening, permitted: true)
    guard !drafts.reserve(for: "first", owner: owner, matching: "é"),
          drafts.reserve(for: "first", owner: owner, matching: original),
          drafts.text(for: "first", visible: true).isEmpty,
          !drafts.reserve(for: "first", owner: other, matching: ""),
          drafts.reserved(for: "first", owner: other) == nil,
          drafts.claim(for: "first", owner: other) == nil else { throw fixtureFailure("draft-reservation-owner") }
    drafts.set(original, for: "first", opening: opening, permitted: true)
    guard drafts.claim(for: "first", owner: owner)?.utf8.elementsEqual(original.utf8) == true,
          drafts.claim(for: "first", owner: owner) == nil else { throw fixtureFailure("draft-reservation-claim") }
    drafts.restoreReservation(for: "first", owner: owner)
    guard drafts.text(for: "first", visible: true) == original,
          drafts.reserve(for: "first", owner: other, matching: original),
          drafts.reserve(for: "second", owner: owner, matching: ""),
          drafts.reserved(for: "second", owner: owner) == "" else { throw fixtureFailure("draft-reservation-next") }

    // A vault read can finish while an upload has left the visible field empty.
    guard let saved = drafts.archive() else { throw fixtureFailure("draft-reservation-archive") }
    drafts.adopt(saved, opening: opening)
    drafts.restoreReservation(for: "first", owner: owner)
    guard drafts.text(for: "first", visible: true).isEmpty else { throw fixtureFailure("draft-reservation-early-restore") }
    drafts.set("next", for: "first", opening: opening, permitted: true)
    drafts.set("other", for: "second", opening: opening, permitted: true)
    let combined = original + "\n\nnext"
    guard let sealed = drafts.archive(), PhoneDraftArchive.decode(sealed)?.drafts == ["first": combined, "second": "other"],
          drafts.reserved(for: "first", owner: other) == original else { throw fixtureFailure("draft-reservation-sealed") }
    drafts.restoreReservation(for: "first", owner: other)
    drafts.restoreReservation(for: "first", owner: other)
    guard drafts.text(for: "first", visible: true) == combined,
          drafts.reserve(for: "first", owner: owner, matching: combined) else { throw fixtureFailure("draft-reservation-recover-once") }
    drafts.clear()
    drafts.restoreReservation(for: "first", owner: owner)
    guard drafts.claim(for: "second", owner: owner) == nil, drafts.archive() == nil else { throw fixtureFailure("draft-reservation-expired") }
    drafts.adopt(sealed, opening: drafts.opening)
    guard drafts.text(for: "first", visible: true) == combined, drafts.text(for: "second", visible: true) == "other" else {
        throw fixtureFailure("draft-reservation-lock")
    }
}

private func reconnectPresentationRules() throws -> [String: Bool] {
    let start = ContinuousClock.now
    var ui = PhoneReconnectPresentation()
    guard ui.permitsRequests(connected: true, transportValid: true),
          !ui.permitsRequests(connected: true, transportValid: false),
          !ui.shouldShowOffline(afterFailedRound: nil, connected: true),
          ui.shouldShowOffline(afterFailedRound: nil, connected: false),
          let lost = ui.begin(at: start), ui.begin(at: start) == nil,
          !ui.permitsRequests(connected: true, transportValid: true),
          !ui.shouldShowOffline(at: start.advanced(by: .milliseconds(5_999)), for: lost) else { throw fixtureFailure("presentation-grace") }
    guard ui.shouldShowOffline(afterFailedRound: lost, connected: true),
          ui.shouldShowOffline(at: start.advanced(by: .seconds(6)), for: lost) else { throw fixtureFailure("presentation-offline") }

    ui.beginRound(withRelay: true)
    let bound = start.advanced(by: .seconds(24))
    guard ui.offlineDeadline(for: lost) == bound,
          !ui.shouldShowOffline(at: start.advanced(by: .seconds(8)), for: lost),
          !ui.shouldShowOffline(afterFailedRound: lost, connected: true),
          !ui.permitsRequests(connected: true, transportValid: true) else { throw fixtureFailure("presentation-relay-handshake") }
    ui.beginRound(withRelay: true)
    guard ui.shouldShowOffline(afterFailedRound: lost, connected: true),
          !ui.shouldShowOffline(at: start.advanced(by: .milliseconds(23_999)), for: lost),
          ui.shouldShowOffline(at: bound, for: lost) else { throw fixtureFailure("presentation-relay-bound") }

    ui.reset()
    guard ui.permitsRequests(connected: true, transportValid: true),
          !ui.shouldShowOffline(at: lost.deadline, for: lost),
          !ui.shouldShowOffline(afterFailedRound: lost, connected: true),
          let next = ui.begin(at: start),
          !ui.shouldShowOffline(at: lost.deadline, for: lost),
          !ui.shouldShowOffline(afterFailedRound: lost, connected: true),
          ui.shouldShowOffline(afterFailedRound: next, connected: true) else { throw fixtureFailure("presentation-old-callback") }

    ui.reset()
    guard !ui.permitsRequests(connected: false, transportValid: false),
          !ui.shouldShowOffline(at: next.deadline, for: next),
          !ui.shouldShowOffline(afterFailedRound: next, connected: false) else { throw fixtureFailure("presentation-withdrawn") }
    return ["boundedRelayRetry": true, "graceBlocksRequests": true, "failedOrExpiredShowsOffline": true, "replacementIgnoresOldCallbacks": true, "clearedOpeningIgnoresOldCallbacks": true]
}

/** The PING rule on a virtual clock: about 20 s for a silent peer, never while acknowledgements come. */
func livenessRules() throws -> [String: Any] {
    func pings(_ channel: EmbeddedChannel) throws -> [HTTP2PingData] {
        var result: [HTTP2PingData] = []
        while let frame = try channel.readOutbound(as: HTTP2Frame.self) {
            guard frame.streamID == .rootStream, case let .ping(data, ack: false) = frame.payload else { throw fixtureFailure("liveness-frame") }
            result.append(data)
        }
        return result
    }
    func acknowledge(_ ping: HTTP2PingData, on channel: EmbeddedChannel) throws {
        try channel.writeInbound(HTTP2Frame(streamID: .rootStream, payload: .ping(ping, ack: true)))
        _ = try channel.readInbound(as: HTTP2Frame.self)
    }
    let silent = EmbeddedChannel(handler: NativeLivenessHandler())
    try silent.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    var sent = try pings(silent).count
    silent.embeddedEventLoop.advanceTime(by: .seconds(10))
    sent += try pings(silent).count
    silent.embeddedEventLoop.advanceTime(by: .milliseconds(9_900))
    let openAt19 = silent.isActive
    silent.embeddedEventLoop.advanceTime(by: .milliseconds(100))
    let closedAt20 = !silent.isActive
    guard sent == 2, openAt19, closedAt20 else { throw fixtureFailure("liveness-silent") }
    let live = EmbeddedChannel(handler: NativeLivenessHandler())
    try live.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    for _ in 0..<12 {
        for data in try pings(live) { try acknowledge(data, on: live) }
        live.embeddedEventLoop.advanceTime(by: .seconds(10))
    }
    guard live.isActive else { throw fixtureFailure("liveness-live") }
    _ = try? live.finish()

    let pathLoss = NIOTSNetworkEvents.ViabilityUpdate(isViable: false)
    for recovered in [false, true] {
        let direct = EmbeddedChannel(handler: NativeLivenessHandler(fast: true))
        try direct.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        guard let old = try pings(direct).first else { throw fixtureFailure("liveness-first-ping") }
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(500))
        direct.pipeline.fireUserInboundEventTriggered(pathLoss)
        guard let probe = try pings(direct).first, probe != old else { throw fixtureFailure("liveness-path-probe") }
        direct.pipeline.fireUserInboundEventTriggered(pathLoss)
        guard try pings(direct).isEmpty else { throw fixtureFailure("liveness-duplicate-probe") }
        try acknowledge(old, on: direct)
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(1999))
        guard direct.isActive else { throw fixtureFailure("liveness-early-path-close") }
        if recovered { try acknowledge(probe, on: direct) }
        direct.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        guard direct.isActive == recovered else { throw fixtureFailure("liveness-path-recovery") }
        _ = try? direct.finish()
    }
    // Relay path probes use a 5 s deadline to tolerate padded downloads and cellular handoffs without false disconnects.
    for recovered in [false, true] {
        let relay = EmbeddedChannel(handler: NativeLivenessHandler(fast: false, pathProbe: true))
        try relay.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
        guard let old = try pings(relay).first else { throw fixtureFailure("liveness-relay-first-ping") }
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(500))
        relay.pipeline.fireUserInboundEventTriggered(pathLoss)
        guard let probe = try pings(relay).first, probe != old else { throw fixtureFailure("liveness-relay-path-probe") }
        try acknowledge(old, on: relay)
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(4999))
        guard relay.isActive else { throw fixtureFailure("liveness-relay-early-close") }
        if recovered { try acknowledge(probe, on: relay) }
        relay.embeddedEventLoop.advanceTime(by: .milliseconds(1))
        guard relay.isActive == recovered else { throw fixtureFailure("liveness-relay-path-recovery") }
        _ = try? relay.finish()
    }
    let ordinary = EmbeddedChannel(handler: NativeLivenessHandler())
    try ordinary.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    _ = try pings(ordinary)
    ordinary.pipeline.fireUserInboundEventTriggered(pathLoss)
    ordinary.embeddedEventLoop.advanceTime(by: .seconds(2))
    guard ordinary.isActive, try pings(ordinary).isEmpty else { throw fixtureFailure("liveness-ordinary-path-event") }
    _ = try? ordinary.finish()
    // A real multiplexer consumes non-root frames. A delayed ACK during a download must not end the parent.
    let channel = EmbeddedChannel()
    let loop = channel.embeddedEventLoop
    let streams = HTTP2StreamMultiplexer(mode: .client, channel: channel, inboundStreamInitializer: {
        $0.eventLoop.makeSucceededVoidFuture()
    })
    try channel.pipeline.syncOperations.addHandler(streams)
    let monitor = NativeLivenessHandler(fast: false, pathProbe: true)
    let installed = monitor.install(on: channel)
    loop.run()
    try installed.wait()
    try channel.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    defer { _ = try? channel.finish(acceptAlreadyClosed: true) }
    let child = HTTP2StreamID(1)
    try channel.writeInbound(HTTP2Frame(streamID: child, payload: .headers(.init(headers: .init()))))
    for _ in 0..<3 where channel.isActive {
        let bytes = channel.allocator.buffer(string: "chunk")
        try channel.writeInbound(HTTP2Frame(streamID: child, payload: .data(.init(data: .byteBuffer(bytes)))))
        loop.advanceTime(by: .seconds(10))
    }
    let stayedOpen = channel.isActive
    loop.advanceTime(by: .seconds(20))

    let adaptive = EmbeddedChannel(handler: NativeLivenessHandler(fast: false, pathProbe: true,
        interval: NativeLivenessHandler.adaptiveRelayInterval, adaptiveRelay: true))
    try adaptive.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    defer { _ = try? adaptive.finish(acceptAlreadyClosed: true) }
    adaptive.embeddedEventLoop.advanceTime(by: .seconds(30))
    let heartbeat = adaptive.allocator.buffer(string: ": heartbeat\n\n")
    try adaptive.writeInbound(HTTP2Frame(streamID: child, payload: .data(.init(data: .byteBuffer(heartbeat)))))
    adaptive.embeddedEventLoop.advanceTime(by: .seconds(24))
    let quiet = try pings(adaptive).isEmpty
    adaptive.embeddedEventLoop.advanceTime(by: .seconds(1))
    let due = try pings(adaptive).count
    // Mid-connection mode changes must switch both the cadence and standby behavior.
    let mode = NativeLivenessHandler(fast: false, pathProbe: true)
    let switching = EmbeddedChannel(handler: mode)
    try switching.connect(to: SocketAddress(ipAddress: "127.0.0.1", port: 9)).wait()
    defer { _ = try? switching.finish(acceptAlreadyClosed: true) }
    guard let first = try pings(switching).first else { throw fixtureFailure("strict-opening-ping") }
    try acknowledge(first, on: switching)
    mode.setRelayMode(.adaptive)
    switching.embeddedEventLoop.advanceTime(by: .seconds(34))
    mode.setStandby(true)
    switching.embeddedEventLoop.advanceTime(by: .seconds(25))
    guard try pings(switching).isEmpty else { throw fixtureFailure("standby-ping") }
    mode.setStandby(false)
    guard let wake = try pings(switching).first else { throw fixtureFailure("wake-ping") }
    try acknowledge(wake, on: switching)
    mode.setRelayMode(.strict)
    switching.embeddedEventLoop.advanceTime(by: .seconds(10))
    let strictBeat = try pings(switching).count
    return ["silentClosedAtMs": 20_000, "answeredStaysOpen": true, "routeProbe": true,
        "multiplexedDataKeptAlive": stayedOpen, "closedAfterSilence": !channel.isActive, "keepaliveAt55s": quiet && due == 1,
        "strictAfterWake": strictBeat == 1]
}

@MainActor private func recoverAfterRejectedHandoff(_ paired: ReconnectDevice, on path: String) async throws -> [String: Any] {
    if path == "withdrawn" {
        let verifier = NativeVerification(hostId: paired.device.hostId, deviceId: paired.device.deviceId)
        let first = try await paired.open(), next = try await paired.open()
        do { _ = try await verifier.verify(on: first) { try await paired.keys.signVerification($0) }; throw fixtureFailure("expected-lost-verification") }
        catch NativeFailure.resultUnknown {}
        let restore = try await verifier.prepareRestore(on: next)
        guard let lease = try await verifier.installPrepared(prepare: restore, on: next) else { throw fixtureFailure("missing-prepared-lease") }
        let unpublished = await verifier.currentLease() == nil && !lease.valid
        await verifier.closeOpening()
        do { try lease.publish(); throw fixtureFailure("published-after-withdrawal") }
        catch NativeFailure.expired {}
        await verifier.discardInstallation(restore, lease: lease, from: next, keeping: first)
        guard !(await verifier.restoresWindow()) else { throw fixtureFailure("restored-after-withdrawal") }
        await first.close(); await next.close()
        return ["unpublished": unpublished, "valid": lease.valid, "signatures": await paired.keys.verificationCalls.value]
    }
    let vault = try EncryptedVault(directory: paired.directory.appendingPathComponent("handoff"), key: LinkBytes.random(32), binding: paired.device.hostId)
    let workspace = try NativeWorkspace(device: paired.device, keys: paired.keys, vault: vault)
    _ = try await workspace.install { try await paired.open() }
    let original = try await workspace.listCheckpoint().transport
    do { _ = try await workspace.verify(); throw fixtureFailure("expected-lost-verification") }
    catch NativeFailure.resultUnknown {}
    let ticket = await workspace.beginPathRound(cancelTransfers: false)
    let next = try await paired.open()
    let candidate = try await workspace.qualify(next, ticket: ticket, kind: .relay, upgrade: true)
    guard case .recovered = candidate.window.state else { throw fixtureFailure("missing-candidate-recovery") }
    if path == "locked" {
        // Lose storage after qualification. Neither a displaced epoch nor a recovered window may look usable.
        await vault.lock()
        do { _ = try await workspace.installQualified(candidate); throw fixtureFailure("saved-to-locked-vault") }
        catch NativeFailure.storageUnavailable {}
        guard !original.valid, await workspace.resolveReturn(.kept(true), held: original) == .failed else { throw fixtureFailure("lost-epoch") }
        let unpublished = await workspace.lease() == nil
        let live = await workspace.hasActiveConnection()
        await workspace.closeOpening()
        return ["unpublished": unpublished, "valid": live, "signatures": await paired.keys.verificationCalls.value]
    }
    // Simulate a failure in the last synchronous step of a handoff, after the Host recovered the window.
    let rejected = QualifiedNativePath(connection: next, snapshot: .null, snapshotEtag: nil,
        snapshotWindowOpen: true, snapshotRead: candidate.snapshotRead, window: candidate.window, ticket: ticket,
        reopen: nil, kind: .relay, upgrade: true)
    do { _ = try await workspace.installQualified(rejected); throw fixtureFailure("invalid-swap") }
    catch NativeFailure.invalidRecord {}
    let unpublished = await workspace.lease() == nil
    if path == "replacement" {
        _ = try await workspace.install { try await paired.open() }
    } else {
        guard try await workspace.recheckWindow() else { throw fixtureFailure("lost-original-proof") }
    }
    guard let restored = await workspace.lease(), restored.valid else { throw fixtureFailure("unpublished-recovery") }
    let verified = try await workspace.verify()
    let valid = verified.valid && verified.sameWindow(as: restored)
    await workspace.closeOpening()
    return ["unpublished": unpublished, "valid": valid, "signatures": await paired.keys.verificationCalls.value]
}

/** Against a loopback Host: dial timing, a late direct path, relay delay, upgrade with the window rechecked, and PINGs. */
@MainActor func runNativeReconnect(_ input: [String: Any]) async throws -> [String: Any] {
    let paired = try await reconnectDevice(input)
    defer { try? FileManager.default.removeItem(at: paired.directory) }
    var timings: [String: Double] = [:], result: [String: Any] = [:]
    func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
    var verifications = 0
    // A candidate can die between qualification and selection, while another answer still owns the workspace.
    if input["closedCandidate"] as? Bool == true {
        let installs = ReconnectInstalls()
        let workspace = try paired.workspace(prefetch: false, installed: installs.record)
        let owner = NativePathOwner()
        let relay = try NativePathCandidate(id: "return-relay", kind: .relay) { try await paired.open() }
        await owner.recordPrematureLoss(candidateId: relay.id, kind: .relay)
        _ = try await owner.migrate([relay], recovering: true, workspace: workspace)
        await owner.forgetFailures(preservePremature: true)
        let recoveredReady = await owner.upgradeDeadline([], preferredRelay: relay) == nil
        let existing = installs.epoch
        let ticket = await workspace.beginPathRound(cancelTransfers: false)
        let candidate = try await paired.open()
        let path = try await workspace.qualify(candidate, ticket: ticket, kind: .relay, upgrade: true)
        await candidate.close()
        let rejected = (try? await workspace.installQualified(path)) == nil
        let stillReading = (try? await workspace.snapshot()) != nil && existing?.valid == true
        let count = installs.count
        // A replacement can finish the swap before its task returns. The old probe's answer wins delivery.
        guard let existing else { throw fixtureFailure("missing-original") }
        let swapped = FixtureGate(), fresh = try await paired.open()
        let report = await NativeReturnRace.run(recheck: {
            try await swapped.wait()
            return true
        }, replace: {
            do { _ = try await workspace.install { fresh } }
            catch { await swapped.release(); throw error }
            await swapped.release()
            try await Task.sleep(for: .seconds(5))
        }, probe: .zero)
        guard report == .kept(true), !existing.valid else { throw fixtureFailure("return-race-order") }
        let liveOutcome = await workspace.resolveReturn(report, held: existing)
        await fresh.close()
        let closedOutcome = await workspace.resolveReturn(report, held: existing)
        await workspace.closeOpening()
        return ["rejected": rejected, "stillReading": stillReading, "installs": count, "recoveredReady": recoveredReady,
            "usedActualWinner": liveOutcome == .replaced, "recoveredClose": closedOutcome == .failed]
    }
    if let recovery = input["lostProof"] as? String { return try await recoverAfterRejectedHandoff(paired, on: recovery) }
    do {
        let workspace = try paired.workspace(prefetch: false)
        let paths = NativePathOwner()
        var relay: [Double] = [], direct: [Double] = []
        for _ in 0..<3 {
            let start = ContinuousClock.now
            _ = try await paths.migrate([NativePathCandidate(id: "relay", kind: .relay) { try await paired.open() }], workspace: workspace)
            relay.append(elapsedMs(since: start))
            let next = ContinuousClock.now
            _ = try await paths.migrate([NativePathCandidate(id: "direct", kind: .direct) { try await paired.open() }], workspace: workspace)
            direct.append(elapsedMs(since: next))
        }
        timings["relayRoundMs"] = median(relay); timings["directRoundMs"] = median(direct)
        await workspace.closeOpening()
    }
    for prefetch in [false, true] {
        var cold: [Double] = []
        for _ in 0..<3 {
            let workspace = try paired.workspace(prefetch: prefetch)
            let start = ContinuousClock.now
            _ = try await NativePathOwner().migrate([NativePathCandidate(id: "direct", kind: .direct) { try await paired.open() }], workspace: workspace)
            _ = try await workspace.verify()
            verifications += 1
            cold.append(elapsedMs(since: start))
            await workspace.closeOpening()
        }
        timings[prefetch ? "coldOpenMs" : "coldOpenNoPrefetchMs"] = median(cold)
    }
    // A direct path that browsing finds after the relay began still wins, and the timeline names only phases and kinds.
    do {
        let timeline = NativeConnectionTimeline(), paths = NativePathOwner(timeline: timeline), box = ReconnectBox()
        let workspace = try paired.workspace(prefetch: false)
        timeline.begin()
        let started = ContinuousClock.now
        var remembered: [NativePathCandidate.Kind] = []
        let relay = try NativePathCandidate(id: "relay", kind: .relay, didInstall: { remembered.append(.relay) }) {
            await box.started(elapsedMs(since: started))
            try await Task.sleep(for: .milliseconds(400)); return try await paired.open()
        }
        let late = try NativePathCandidate(id: "lan-late", kind: .direct, didInstall: { remembered.append(.direct) }) { try await paired.open() }
        let later = NativeLateDirects {
            try? await Task.sleep(for: .milliseconds(150))
            return [late]
        }
        _ = try await paths.migrate([relay], later: later, relayDelay: NativeReconnectPolicy.relayDelay(directKnown: false, lastWinner: nil), workspace: workspace)
        let kind = await workspace.installedPathKind()
        result["rememberedInstalledDirectOnly"] = remembered == [.direct]
        timings["lateDirectRoundMs"] = elapsedMs(since: started)
        let entries = timeline.entries()
        let relayStarted = await box.starts.first ?? 1000
        result["lateDirectWins"] = kind == .direct && relayStarted < 100
        result["timeline"] = entries.map { entry -> [String: Any] in
            var row: [String: Any] = ["round": entry.round, "phase": entry.phase.rawValue, "ordinal": entry.ordinal, "ms": entry.ms]
            if let path = entry.path { row["path"] = path.rawValue }
            return row
        }
        result["phases"] = entries.map { $0.phase.rawValue + ($0.path.map { ":" + $0.rawValue } ?? "") }
        // A deadline with no browse result is no failure: the same direct ID dials again at once.
        let empty = NativeLateDirects { try? await Task.sleep(for: .milliseconds(50)); return [] }
        var emptyFailed = false
        do { _ = try await paths.migrate([], later: empty, workspace: workspace) } catch { emptyFailed = true }
        let retried = try await paths.migrate([late], workspace: workspace)
        result["emptyBrowseLeavesNoMemory"] = emptyFailed && retried["device"]["id"].string == paired.device.deviceId
        await workspace.closeOpening()
    }
    // A pending direct candidate still gets 250 ms, a previous direct winner 600 ms.
    do {
        let workspace = try paired.workspace(prefetch: false), paths = NativePathOwner()
        func relayStart(_ candidates: [NativePathCandidate], delay: Duration?) async throws -> Double {
            let box = ReconnectBox(), started = ContinuousClock.now
            let relay = try NativePathCandidate(id: "relay-" + String(UUID().uuidString.prefix(8)), kind: .relay) {
                await box.started(elapsedMs(since: started)); return try await paired.open()
            }
            _ = try await paths.migrate(candidates + [relay], relayDelay: delay, workspace: workspace)
            return await box.starts.first ?? -1
        }
        let busy = FixtureGate()
        let pending = try NativePathCandidate(id: "lan-busy", kind: .direct) {
            try await busy.wait()
            throw NativeFailure.unavailable
        }
        let alone = try await relayStart([], delay: nil)
        let behindDirect = try await relayStart([pending], delay: nil)
        let behindWinner = try await relayStart([], delay: NativeReconnectPolicy.relayDelay(directKnown: false, lastWinner: .direct))
        timings["relayStartAloneMs"] = alone; timings["relayStartBehindDirectMs"] = behindDirect; timings["relayStartBehindWinnerMs"] = behindWinner
        result["relayStartsAtOnce"] = alone >= 0 && alone < 100 && behindDirect >= 250 && behindWinner >= 600
        await workspace.closeOpening()
    }
    // Freeze all stagger timers. Only actual failures can release the next path, and cancellation must drain every timer.
    do {
        let workspace = try paired.workspace(prefetch: false), timers = FixtureGate()
        let paths = NativePathOwner(wait: { _ in try await timers.wait() })
        let faultPort = try fixturePort(["port": input["faultPort"] ?? 0])
        let order = ReconnectBox()
        let gone = try NativePathCandidate(id: "gone", kind: .direct) {
            await order.started(1)
            return try await paired.open(port: faultPort)
        }
        let fallback = try NativePathCandidate(id: "fallback", kind: .relay) {
            await order.started(2)
            return try await paired.open()
        }
        let unused = try NativePathCandidate(id: "unused", kind: .relay) {
            await order.started(0)
            throw NativeFailure.unavailable
        }
        _ = try await paths.migrate([gone, fallback, unused], workspace: workspace)
        let fastRelay = await order.starts == [1, 2]
        let primary = try NativePathCandidate(id: "primary", kind: .relay) {
            await order.started(3)
            throw NativeFailure.unavailable
        }
        let backup = try NativePathCandidate(id: "backup", kind: .relay) {
            await order.started(4)
            throw NativeFailure.unavailable
        }
        let lan = try NativePathCandidate(id: "direct", kind: .direct) {
            await order.started(5)
            return try await paired.open()
        }
        let headStart = NativeReconnectPolicy.directDelay(mode: .relayPreferred, hasRelay: true)
        _ = try await paths.migrate([lan, primary, backup], relayDelay: .zero, directDelay: headStart, workspace: workspace)
        let fastDirect = await order.starts == [1, 2, 3, 4, 5]
        // Both relays are now cooling. A late Bonjour result does not wait for a relay that never started.
        _ = try await paths.migrate([primary, backup], later: NativeLateDirects { [lan] }, directDelay: headStart, workspace: workspace)
        let lateDirect = await order.starts == [1, 2, 3, 4, 5, 5]
        let held = FixtureGate()
        let waiting = try NativePathCandidate(id: "held", kind: .relay) {
            try await held.wait()
            throw NativeFailure.unavailable
        }
        let attempt = Task { try await paths.migrate([waiting, unused], workspace: workspace) }
        for _ in 0..<400 {
            if await held.waiting { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let started = await held.waiting
        attempt.cancel()
        let cancelled = (try? await attempt.value) == nil
        let kept = await workspace.installedPathKind() == .direct
        result["fallbacks"] = ["failedDirect": fastRelay, "failedRelays": fastDirect, "lateDirect": lateDirect,
                               "cancelled": started && cancelled && kept, "unusedStayedIdle": await order.starts == [1, 2, 3, 4, 5, 5]]
        await workspace.closeOpening()
    }
    // The list-only watcher falls back sequentially. No direct attempt, content window or write is permitted.
    do {
        let (states, observer) = AsyncStream<NativeComputerState>.makeStream()
        let watcher = NativeListWatcher(limit: 1) { reading in observer.yield(reading.state) }
        let order = ReconnectBox()
        let target = NativeWatchTarget(id: "watch", device: paired.device, mode: .relayOnly) {
            [
                try NativePathCandidate(id: "lan", kind: .direct) { await order.started(0); throw NativeFailure.unavailable },
                try NativePathCandidate(id: "offline", kind: .relay) { await order.started(1); throw NativeFailure.unavailable },
                try NativePathCandidate(id: "online", kind: .relay) { await order.started(2); return try await paired.open() },
            ]
        }
        await watcher.watch([target], token: UUID())
        var online = false
        for await state in states where state != .connecting { online = state == .online; break }
        await watcher.close()
        observer.finish()
        let requests = await watcher.requests(), attempts = await order.starts
        result["watcherBackup"] = online && attempts == [1, 2] && requests == ["GET /link/api/native/revocation", "GET /link/api/snapshot"]
    }
    do {
        let workspace = try paired.workspace(prefetch: false), paths = NativePathOwner()
        let direct = ReconnectBox(), relay = ReconnectBox(), ready = ReconnectBox()
        let failedDirect = try NativePathCandidate(id: "cooled-direct", kind: .direct) {
            await direct.started(1); throw NativeFailure.unavailable
        }
        let failedRelay = try NativePathCandidate(id: "cooled-relay", kind: .relay) {
            await relay.started(1); throw NativeFailure.unavailable
        }
        let retryRelay = try NativePathCandidate(id: failedRelay.id, kind: .relay) {
            await relay.started(2); return try await paired.open()
        }
        let readyRelay = try NativePathCandidate(id: "ready-relay", kind: .relay) {
            let connection = try await paired.open(); await ready.keep(connection); return connection
        }
        let failed = try? await paths.migrate([failedDirect, failedRelay], relayDelay: .zero, workspace: workspace)
        guard let relayWake = await paths.upgradeDeadline([failedDirect], preferredRelay: retryRelay),
              let directWake = await paths.upgradeDeadline([failedDirect], preferredRelay: nil),
              relayWake < directWake,
              await paths.upgradeDeadline([failedDirect], preferredRelay: readyRelay) == nil else {
            throw fixtureFailure("upgrade-waits-for-earliest-path")
        }
        let ordinary = try? await paths.migrate([failedDirect, retryRelay], workspace: workspace)
        let skippedOnOrdinaryDial = await relay.starts == [1] && ordinary == nil && failed == nil
        _ = try await paths.migrate([failedDirect, retryRelay, readyRelay], recovering: true, workspace: workspace)
        guard let readyConnection = await ready.connection else { throw fixtureFailure("relay-cooldown-ready") }
        let preferredReady = await relay.starts == [1]
        await readyConnection.close()
        _ = try await paths.migrate([failedDirect, retryRelay], recovering: true, workspace: workspace)
        let retriedOnlyRelay = await relay.starts == [1, 2]
        let directStillCools = await direct.starts == [1]
        // Successful recovery is stronger evidence than the failed dial from a moment ago.
        let probe = try NativePathCandidate(id: retryRelay.id, kind: .relay) {
            await relay.started(3); throw NativeFailure.unavailable
        }
        _ = try? await paths.migrate([probe], workspace: workspace)
        let reused = await relay.starts == [1, 2, 3]
        guard let wake = await paths.upgradeDeadline([], preferredRelay: probe), wake > .now else { throw fixtureFailure("relay-failed-again") }
        let retryDirect = try NativePathCandidate(id: failedDirect.id, kind: .direct) {
            await direct.started(2); return try await paired.open()
        }
        // With no relay, recovery backoff must eventually make a real attempt even inside the LAN cooldown.
        let directOnly = try? await paths.migrate([retryDirect], recovering: true, workspace: workspace)
        let secondDirect = try NativePathCandidate(id: "second-direct", kind: .direct) {
            await direct.started(3); throw NativeFailure.unavailable
        }
        _ = try? await paths.migrate([failedDirect], workspace: workspace)
        _ = try? await paths.migrate([secondDirect], workspace: workspace)
        let late = NativeLateDirects { [secondDirect, retryDirect] }
        let lateOnly = try? await paths.migrate([], later: late, recovering: true, workspace: workspace)
        let retriedEarliest = await direct.starts == [1, 2, 1, 3, 2]
        // Premature loss of an installed direct path puts it on cooldown so the next recovery skips it and takes Relay.
        await paths.forgetFailures()
        let flappingDirect = try NativePathCandidate(id: "flapping-direct", kind: .direct) {
            await direct.started(99); return try await paired.open()
        }
        let steadyRelay = try NativePathCandidate(id: "steady-relay", kind: .relay) {
            await relay.started(99); return try await paired.open()
        }
        await paths.recordPrematureLoss(candidateId: flappingDirect.id, kind: .direct)
        _ = try await paths.migrate([flappingDirect, steadyRelay], relayDelay: .zero, recovering: true, workspace: workspace)
        let directStartsAfterPrematureLoss = await direct.starts
        let relayStartsAfterPrematureLoss = await relay.starts
        let prematureCooldownSkippedDirect = !directStartsAfterPrematureLoss.contains(99) && relayStartsAfterPrematureLoss.contains(99)
        guard prematureCooldownSkippedDirect else { throw fixtureFailure("premature-loss-cooldown") }
        // Recovery can try the only available relay. A failure must not shorten its prior 45 s penalty to 15 s.
        await paths.recordPrematureLoss(candidateId: probe.id, kind: .relay)
        await paths.recordPrematureLoss(candidateId: probe.id, kind: .relay)
        let penalty = await paths.upgradeDeadline([], preferredRelay: probe)
        _ = try? await paths.migrate([probe], recovering: true, workspace: workspace)
        let remaining = await paths.upgradeDeadline([], preferredRelay: probe)
        let retried = await relay.starts.last == 3
        result["relayCooldown"] = ["ordinaryDialSkipsCooling": skippedOnOrdinaryDial, "readyRelayPreferred": preferredReady,
                                   "onlyRelayRetried": retriedOnlyRelay, "directStillCools": directStillCools,
                                   "earlyLossPenaltyKept": retried && penalty != nil && penalty == remaining,
                                   "recoveredRelayReady": reused, "directOnly": directOnly != nil, "lateOnly": lateOnly != nil && retriedEarliest]
        await workspace.closeOpening()
    }
    // Test the real workspace liveness settings with a proxy that drops traffic without sending FIN or changing the path.
    if let proxy = input["silentPort"] {
        let silentPort = try fixturePort(["port": proxy])
        let installs = ReconnectInstalls(), paths = NativePathOwner(), connected = ReconnectBox()
        let workspace = try paired.workspace(prefetch: false, installed: installs.record)
        let direct = try NativePathCandidate(id: "blackhole-direct", kind: .direct) {
            let connection = try await paired.open(port: silentPort)
            await connected.keep(connection); return connection
        }
        _ = try await paths.migrate([direct], workspace: workspace)
        guard let lost = installs.epoch, let primary = await connected.connection else { throw fixtureFailure("liveness-install") }
        let stoppedWatcher = Task { await workspace.transportEnded(on: lost) }
        try await Task.sleep(for: .milliseconds(4250))
        stoppedWatcher.cancel()
        guard !(await stoppedWatcher.value) else { throw fixtureFailure("liveness-watch-cancelled") }
        let liveOpen = !(await primary.isClosed())
        let start = ContinuousClock.now
        FileManager.default.createFile(atPath: input["silentMarker"] as? String ?? "", contents: Data())
        let watchdog = Task {
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            await primary.close()
        }
        let observed = await workspace.transportEnded(on: lost)
        watchdog.cancel()
        let deadAt = elapsedMs(since: start)
        let backup = try NativePathCandidate(id: "blackhole-backup", kind: .relay) { try await paired.open() }
        _ = try await paths.migrate([backup], relayDelay: .zero, workspace: workspace)
        let kind = await workspace.installedPathKind(), staleLoss = await workspace.transportEnded(on: lost)
        timings["silentProxyDeadMs"] = deadAt
        timings["silentProxyFallbackMs"] = elapsedMs(since: start)
        result["liveness"] = ["answeredStaysOpen": liveOpen, "silentClosed": observed && deadAt >= 3000 && deadAt < 7000,
            "backupInstalled": kind == .relay, "staleLossIgnored": !staleLoss] as [String: Any]
        await workspace.closeOpening()
    }
    // Relay to direct in the background: the old path stays until the new one qualified, the Host rechecks the window, and
    // an unknown write keeps its requestId without being sent again.
    do {
        let installs = ReconnectInstalls()
        let workspace = try paired.workspace(prefetch: true, installed: installs.record)
        let paths = NativePathOwner(), relayBox = ReconnectBox()
        _ = try await paths.migrate([NativePathCandidate(id: "relay", kind: .relay) {
            let connection = try await paired.open(); await relayBox.keep(connection); return connection
        }], workspace: workspace)
        let lease = try await workspace.verify()
        verifications += 1
        let until = lease.verifiedUntil
        let unknown = try NativePendingWrite(method: .patch, path: "/link/api/devices/current", fields: ["name": .string("Swift reconnect renamed")])
        var unknownWrite = false
        do { _ = try await workspace.submit(unknown) } catch { unknownWrite = (error as? NativeFailure) == .resultUnknown }
        guard unknownWrite, try await workspace.pendingWrites().map(\.requestId) == [unknown.requestId] else { throw fixtureFailure("unknown-write") }
        let cancelledDirect = ReconnectBox()
        let cancellable = try NativePathCandidate(id: "lan-cancel-upgrade", kind: .direct) {
            let connection = try await paired.open()
            await cancelledDirect.keep(connection)
            do { try await Task.sleep(for: .seconds(1)); return connection }
            catch { await connection.close(); throw error }
        }
        let interrupted = Task { await paths.upgrade([cancellable], workspace: workspace) }
        for _ in 0..<50 {
            if await cancelledDirect.connection != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        interrupted.cancel()
        let lateUpgrade = await interrupted.value, keptRelay = await workspace.installedPathKind() == .relay
        guard let losingDirect = await cancelledDirect.connection, await losingDirect.isClosed(), !lateUpgrade, keptRelay else {
            throw fixtureFailure("cancelled-upgrade")
        }
        // A read on the relay keeps it: the upgrade waits for a quiet path rather than cutting the answer off.
        let held = Task { try await workspace.read("/link/api/custom-agents/general", body: true) }
        try await Task.sleep(for: .milliseconds(150))
        let duringRead = await paths.upgrade([try NativePathCandidate(id: "lan-busy", kind: .direct) { try await paired.open() }], workspace: workspace)
        guard let replaced = installs.epoch, !(await workspace.quiet()) else { throw fixtureFailure("upgrade-busy-path") }
        let abandoned = Task { try await workspace.waitUntilQuiet(on: replaced) }
        abandoned.cancel()
        do { try await abandoned.value; throw fixtureFailure("cancelled-idle-wait") } catch is CancellationError {}
        try await workspace.waitUntilQuiet(on: replaced)
        let readSettled = await workspace.quiet()
        let heldRead = (try? await held.value) != nil
        let relayOnly = await paths.upgrade([try NativePathCandidate(id: "relay-not-direct", kind: .relay) { try await paired.open() }], workspace: workspace)
        let replacedWatcher = Task { await workspace.transportEnded(on: replaced) }
        let oldOpenWhileDialing = ReconnectBox()
        let upgraded = await paths.upgrade([try NativePathCandidate(id: "lan-upgrade", kind: .direct) {
            if let old = await relayBox.connection, !(await old.isClosed()) { await oldOpenWhileDialing.started(1) }
            return try await paired.open()
        }], workspace: workspace)
        if !upgraded { replacedWatcher.cancel() }
        guard !(await replacedWatcher.value) else { throw fixtureFailure("upgrade-reports-stale-loss") }
        let kind = await workspace.installedPathKind()
        let current = await workspace.lease()
        var oldClosed = false
        if let old = await relayBox.connection {
            for _ in 0..<50 { if await old.isClosed() { oldClosed = true; break }; try await Task.sleep(for: .milliseconds(20)) }
        }
        do { try await workspace.waitUntilQuiet(on: replaced); throw fixtureFailure("retired-idle-wait") } catch is CancellationError {}
        let pending = try await workspace.pendingWrites()
        let dialedWhileOldOpen = await oldOpenWhileDialing.starts.count == 1
        let again = await paths.upgrade([try NativePathCandidate(id: "lan-again", kind: .direct) { try await paired.open() }], workspace: workspace)
        result["upgrade"] = [
            "relayOnlyRefused": !relayOnly,
            "readNotInterrupted": !duringRead && heldRead,
            "waitedForReadToSettle": readSettled,
            "installedDirect": upgraded && kind == .direct,
            "builtBeforeTeardown": dialedWhileOldOpen && oldClosed,
            "sameWindow": current.map { $0.sameWindow(as: lease) && $0.verifiedUntil == until } ?? false,
            "unknownKept": pending.map(\.requestId) == [unknown.requestId],
            "directNotUpgradedAgain": !again,
            "installs": installs.count,
        ] as [String: Any]
        // Back from a short background: the Host rechecks the kept window on the same connection and never extends it.
        let kept = try await workspace.recheckWindow()
        let after = await workspace.lease()
        result["holdRecheck"] = kept && after.map { $0.sameWindow(as: lease) && $0.verifiedUntil == until } == true
        // Revoked meanwhile: a fresh opening sends revocation and snapshot together and decides revocation first.
        _ = try? await workspace.submit(NativePendingWrite(method: .delete, path: "/link/api/devices/current", fields: [:]))
        await workspace.closeOpening()
        let freshInstalls = ReconnectInstalls()
        let fresh = try paired.workspace(prefetch: true) { _ in freshInstalls.count += 1 }
        let deferredRelay = ReconnectBox(), timer = FixtureGate()
        let backup = try NativePathCandidate(id: "unused-after-revoke", kind: .relay) {
            await deferredRelay.started(1)
            throw NativeFailure.unavailable
        }
        let revokedPaths = NativePathOwner(wait: { _ in try await timer.wait() })
        var revoked = false
        do { _ = try await revokedPaths.migrate([NativePathCandidate(id: "lan-after-revoke", kind: .direct) { try await paired.open() }, backup], workspace: fresh) }
        catch { revoked = (error as? NativeFailure) == .revoked }
        let proof = await fresh.verifiedRevocation(), freshKind = await fresh.installedPathKind()
        let relaySkipped = await deferredRelay.starts.isEmpty
        result["revocationFirst"] = revoked && freshInstalls.count == 0 && proof != nil && freshKind == nil && relaySkipped
        await fresh.closeOpening()
    }
    result["timings"] = timings
    result["verifications"] = verifications
    return result
}

/**
 * Against a loopback Host with a controllable clock:
 * 1. Pre-hydrates a cached snapshot directly from the encrypted vault via `NativeWorkspace.readCachedSnapshot`.
 * 2. Verifies `renewWindow()` returns `.early` without signing while >5 min remain.
 * 3. Verifies `canSign: { false }` refuses renewal without signing.
 * 4. Verifies silent in-place renewal inside the 5-min lead updates `BodyLease.verifiedUntil` atomically with `sameWindow == true`.
 * 5. Verifies body reads and `recheckWindow()` succeed past the original deadline over the same HTTP/2 transport without re-verifying.
 */
@MainActor func runNativeRenewal(_ input: [String: Any]) async throws -> [String: Any] {
    func waitMarker(_ key: String) async throws {
        guard let path = input[key] as? String, !path.isEmpty else { throw fixtureFailure("missing-marker-\(key)") }
        for _ in 0..<400 {
            if FileManager.default.fileExists(atPath: path) { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        throw fixtureFailure("timeout-marker-\(key)")
    }
    func writeMarker(_ key: String) throws {
        guard let path = input[key] as? String, !path.isEmpty else { throw fixtureFailure("missing-marker-\(key)") }
        FileManager.default.createFile(atPath: path, contents: Data("ok".utf8))
    }

    let paired = try await reconnectDevice(input)
    defer { try? FileManager.default.removeItem(at: paired.directory) }
    let vaultKey = try LinkBytes.random(32)
    let vaultDir = paired.directory.appendingPathComponent("renewal-vault")
    let vault = try EncryptedVault(directory: vaultDir, key: vaultKey, binding: paired.device.hostId)
    let workspace = try NativeWorkspace(device: paired.device, keys: paired.keys, vault: vault)
    defer { Task { await workspace.closeOpening() } }

    let initialSnap = try await workspace.install { try await paired.open() }
    let prehydrated = try await NativeWorkspace.readCachedSnapshot(from: vault, deviceId: paired.device.deviceId)
    let prehydratedOk = prehydrated != nil && prehydrated?["instanceId"].string == initialSnap["instanceId"].string

    let openedLease = try await workspace.verify()
    let openedMs = Int64((openedLease.verifiedUntil.timeIntervalSince1970 * 1000).rounded())
    let callsAfterOpen = await paired.keys.verificationCalls.value
    let silentAfterOpen = await paired.keys.silentVerificationCalls.value

    // Immediately after opening (10 min remaining), Host must answer 409 native-renewal-early before signing.
    let early = try await workspace.renewWindow()
    let earlyReturnedEarly: Bool = {
        if case .early = early { return true }
        return false
    }()
    let signedForEarlyAttempt = await paired.keys.verificationCalls.value - callsAfterOpen

    try writeMarker("openedMarker")
    try await waitMarker("nearEndMarker")

    // Inside lead window: when canSign returns false (e.g. Face ID enabled or backgrounded), renewal cancels without signing.
    var refusedCancelled = false
    do {
        _ = try await workspace.renewWindow(canSign: { false })
    } catch is CancellationError {
        refusedCancelled = true
    }
    let signedForRefused = await paired.keys.verificationCalls.value - callsAfterOpen

    // Inside lead window with canSign == true: silent renewal extends the existing lease in place.
    let renewedResult = try await workspace.renewWindow(canSign: { true })
    guard case let .renewed(renewedUntil) = renewedResult else { throw fixtureFailure("renewal-not-renewed") }
    let renewedMs = Int64((renewedUntil.timeIntervalSince1970 * 1000).rounded())
    let leaseAfter = await workspace.lease()
    let leaseUpdatedInPlace = leaseAfter.map {
        $0.sameWindow(as: openedLease)
            && Int64(($0.verifiedUntil.timeIntervalSince1970 * 1000).rounded()) == renewedMs
            && Int64((openedLease.verifiedUntil.timeIntervalSince1970 * 1000).rounded()) == renewedMs
    } ?? false
    let signedForRenewal = await paired.keys.verificationCalls.value - callsAfterOpen
    let silentSignsForRenewal = await paired.keys.silentVerificationCalls.value - silentAfterOpen

    try writeMarker("renewedMarker")
    try await waitMarker("pastOriginalMarker")

    // Past the original 10-minute deadline: body-gated route and resume recheck must still succeed on the same connection.
    let bodyAfterOriginal = (try? await workspace.read("/link/api/custom-agents", body: true)) != nil
    let recheckedAfterOriginal = try await workspace.recheckWindow()
    let leaseAfterRecheck = await workspace.lease()
    let recheckKeptRenewedDeadline = leaseAfterRecheck.map {
        $0.sameWindow(as: openedLease) && Int64(($0.verifiedUntil.timeIntervalSince1970 * 1000).rounded()) == renewedMs
    } ?? false

    await workspace.closeOpening()
    return [
        "deviceId": paired.device.deviceId,
        "prehydratedOk": prehydratedOk,
        "earlyReturnedEarly": earlyReturnedEarly,
        "signedForEarlyAttempt": signedForEarlyAttempt,
        "refusedWithoutSigning": refusedCancelled && signedForRefused == 0,
        "signedForRenewal": signedForRenewal,
        "silentSignsForRenewal": silentSignsForRenewal,
        "openedExpiresAtMs": openedMs,
        "renewedExpiresAtMs": renewedMs,
        "leaseUpdatedInPlace": leaseUpdatedInPlace,
        "bodyAfterOriginal": bodyAfterOriginal,
        "recheckedAfterOriginal": recheckedAfterOriginal,
        "recheckKeptRenewedDeadline": recheckKeptRenewedDeadline,
    ]
}
