import Foundation
import LatchNativeCore

private final class FixtureClock: @unchecked Sendable {
    private let lock = NSLock()
    private var offsetSeconds: TimeInterval = 0
    func now() -> Date { lock.withLock { Date().addingTimeInterval(offsetSeconds) } }
    func set(offsetSeconds next: TimeInterval) { lock.withLock { offsetSeconds = next } }
}

private actor MidFlightCanSignGate {
    private(set) var calls = 0
    func check() -> Bool {
        calls += 1
        return calls == 1
    }
}

private func waitForMarker(_ path: String, timeoutSeconds: Double = 10) async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(timeoutSeconds))
    while !FileManager.default.fileExists(atPath: path) {
        if ContinuousClock.now >= deadline { throw NativeFailure.unavailable }
        try await Task.sleep(for: .milliseconds(20))
    }
}

private func writeMarker(_ path: String) throws {
    try Data("ok".utf8).write(to: URL(fileURLWithPath: path))
}

/**
 * Verifies in-place reading-window renewal against a real Host:
 * 1. Early renewal (> 5 min remaining) returns `.early` without touching the verification key.
 * 2. Leaving the foreground (`canSign` turning `false` after `renew/challenge`) returns `.deferred` and never signs.
 * 3. Renewal near expiry extends every copy of `BodyLease` in place and keeps body routes authorized past the original deadline.
 * 4. A lost renewal answer returns `.unknown` and the next `recheckWindow()` adopts the Host's later deadline.
 * 5. A late `resume` arriving after local deadline expiry never resurrects an already-expired `BodyLease`.
 */
@MainActor func runNativeRenewal(_ input: [String: Any]) async throws -> [String: Any] {
    guard let payload = input["payload"] as? String,
          let sessionId = input["sessionId"] as? String,
          let openedMarker = input["openedMarker"] as? String,
          let nearEndMarker = input["nearEndMarker"] as? String,
          let renewedMarker = input["renewedMarker"] as? String,
          let pastOriginalMarker = input["pastOriginalMarker"] as? String,
          let readyLostMarker = input["readyLostMarker"] as? String,
          let lostArmedMarker = input["lostArmedMarker"] as? String,
          let readyLateLostMarker = input["readyLateLostMarker"] as? String,
          let lateLostArmedMarker = input["lateLostArmedMarker"] as? String,
          let resumeStartedMarker = input["resumeStartedMarker"] as? String,
          let releaseResumeMarker = input["releaseResumeMarker"] as? String
    else { throw NativeFailure.invalidRecord }
    let invitation = try PairingInvitation.parse(payload, privateOnly: false)
    let port = try fixturePort(input)
    let keys = try FixtureKeys()
    let pairing = try NativePairing(invitation: invitation, keys: keys)
    let temporary = try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: invitation.rootSpki, knockKey: invitation.knockKey)
    _ = try await pairing.begin(on: temporary, name: "Swift renewal fixture", gatewayHash: Data(repeating: 0, count: 32))
    var approved = false
    for _ in 0..<60 {
        if let view = try await pairing.status(on: temporary), view.status == "approved" { approved = true; break }
        try await Task.sleep(for: .milliseconds(50))
    }
    guard approved else { throw NativeFailure.unavailable }
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-swift-renewal-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = try EncryptedVault(directory: directory, key: try LinkBytes.random(32), binding: invitation.hostId)
    let device = try await pairing.complete(on: temporary) { device in
        try await vault.storeMetadata(JSONEncoder().encode(device), name: "device")
    }
    await temporary.close()

    let clock = FixtureClock()
    let workspace = try NativeWorkspace(device: device, keys: keys, vault: vault, now: { clock.now() })
    defer { Task { _ = await workspace.closeOpening() } }
    _ = try await workspace.install {
        try await NativeHTTPConnection.open(host: "127.0.0.1", port: port, rootSpki: device.rootSpki,
            knockKey: device.knockKey, identity: keys.identity())
    }

    let lease = try await workspace.verify()
    let copy = lease
    let openedUntil = copy.verifiedUntil
    let signsAfterOpen = await keys.verificationCalls.value

    // 1. Early renewal (> 5 min remaining) returns `.early` without touching the key.
    let early = await workspace.renewWindow()
    let signsAfterEarly = await keys.verificationCalls.value

    try writeMarker(openedMarker)
    try await waitForMarker(nearEndMarker)
    clock.set(offsetSeconds: 6 * 60)

    // 2. `canSign` flipping false between `renew/challenge` and signing returns `.deferred` with zero signatures.
    let gate = MidFlightCanSignGate()
    let deferred = await workspace.renewWindow { await gate.check() }
    let signsAfterDeferred = await keys.verificationCalls.value
    let gateCalls = await gate.calls

    // 3. Valid in-place renewal updates every copy of the lease and stays open past the original deadline.
    let renewed = await workspace.renewWindow { true }
    let signsAfterRenew = await keys.verificationCalls.value
    let renewedUntil = copy.verifiedUntil
    let copyMatchesAfterRenew = lease.sameWindow(as: copy) && lease.verifiedUntil == renewedUntil

    try writeMarker(renewedMarker)
    try await waitForMarker(pastOriginalMarker)
    clock.set(offsetSeconds: 11 * 60)

    let validPastOriginal = copy.valid
    let detail = try await workspace.detail(sessionId)
    let bodyReadPastOriginal = detail["summary"]["id"].string == sessionId

    // 4. Lost renewal answer returns `.unknown`; the next `recheckWindow()` adopts the Host's later deadline.
    try writeMarker(readyLostMarker)
    try await waitForMarker(lostArmedMarker)
    clock.set(offsetSeconds: 12 * 60)

    let lost = await workspace.renewWindow { true }
    let signsAfterLost = await keys.verificationCalls.value
    let rechecked = try await workspace.recheckWindow()
    let adoptedUntil = copy.verifiedUntil

    // 5. A lost renewal whose `resume` returns a later Host deadline AFTER the lease already expired locally must never resurrect `copy.valid`.
    try writeMarker(readyLateLostMarker)
    try await waitForMarker(lateLostArmedMarker)
    clock.set(offsetSeconds: 18 * 60)

    let lateLost = await workspace.renewWindow { true }
    let lateRecheck = Task { () -> String in
        do {
            let kept = try await workspace.recheckWindow()
            return kept ? "kept" : "dropped"
        } catch let failure as NativeFailure {
            return failure == .expired ? "expired" : "other"
        } catch {
            return "other"
        }
    }
    try await waitForMarker(resumeStartedMarker)
    // Cross the locally known deadline (22 min) while Host's `resume` returns 28 min (> now!).
    clock.set(offsetSeconds: 23 * 60)
    let expiredBeforeResumeReply = !copy.valid
    try writeMarker(releaseResumeMarker)
    let lateResumeOutcome = await lateRecheck.value
    let stayedExpiredAfterResume = !copy.valid

    return [
        "deviceId": device.deviceId,
        "earlyResult": early == .early,
        "signsForEarly": signsAfterEarly - signsAfterOpen,
        "deferredResult": deferred == .deferred,
        "deferredGateCalls": gateCalls,
        "signsForDeferred": signsAfterDeferred - signsAfterEarly,
        "renewedResult": renewed == .renewed,
        "signsForRenew": signsAfterRenew - signsAfterDeferred,
        "copyMatchesAfterRenew": copyMatchesAfterRenew,
        "renewedDeltaMs": Int(((renewedUntil.timeIntervalSince(openedUntil)) * 1000).rounded()),
        "validPastOriginal": validPastOriginal,
        "bodyReadPastOriginal": bodyReadPastOriginal,
        "lostResult": lost == .unknown,
        "signsForLost": signsAfterLost - signsAfterRenew,
        "recheckedAfterLost": rechecked,
        "adoptedDeltaMs": Int(((adoptedUntil.timeIntervalSince(renewedUntil)) * 1000).rounded()),
        "lateLostResult": lateLost == .unknown,
        "expiredBeforeResumeReply": expiredBeforeResumeReply,
        "lateResumeOutcome": lateResumeOutcome,
        "stayedExpiredAfterResume": stayedExpiredAfterResume,
    ]
}
