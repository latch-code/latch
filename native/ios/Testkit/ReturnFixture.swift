import Foundation
import LatchNativeCore

/**
 * Coming back from the background, replayed with Workspace calls in the order the App makes them. `legacy` is the order
 * before the body followed the window (withdraw at once, lock at 30 s); `kept` is the order after. Each scenario reports
 * when the list, the body on screen and the Host-confirmed body appear, and the wall-clock span so the test can count the
 * requests the Host saw in it. Timings are phases and milliseconds only.
 */
@MainActor func runNativeReturn(_ input: [String: Any]) async throws -> [String: Any] {
    let paired = try await reconnectDevice(input)
    defer { try? FileManager.default.removeItem(at: paired.directory) }
    guard let session = input["session"] as? String else { throw NativeFailure.invalidRecord }
    let port = try fixturePort(["port": input["measurePort"] ?? input["port"] ?? 0])
    let flows = (input["flows"] as? [String]) ?? ["legacy"]
    let runs = (input["runs"] as? Int) ?? 3
    var output: [String: Any] = ["deviceId": paired.device.deviceId]
    for flow in flows {
        var scenarios: [String: Any] = [:]
        for scenario in ["a", "b", "c"] {
            var samples: [[String: Double]] = [], spans: [[String: Double]] = []
            for _ in 0..<runs {
                let measured = try await returnScenario(paired, port: port, session: session, scenario: scenario, flow: flow)
                samples.append(measured.phases); spans.append(["from": measured.from.rounded(.down), "to": measured.to.rounded(.up)])
            }
            var medians: [String: Double] = [:]
            for key in Set(samples.flatMap(\.keys)) {
                let values = samples.compactMap { $0[key] }.sorted()
                medians[key] = (values[values.count / 2] * 10).rounded() / 10
            }
            scenarios[scenario] = ["phases": medians, "spans": spans]
        }
        output[flow] = scenarios
    }
    return output
}

private struct ReturnMeasure { var phases: [String: Double] = [:]; var from = 0.0; var to = 0.0 }

@MainActor private func returnScenario(_ paired: ReconnectDevice, port: UInt16, session: String, scenario: String, flow: String) async throws -> ReturnMeasure {
    let directory = paired.directory.appendingPathComponent("return-" + UUID().uuidString), key = try LinkBytes.random(32)
    func workspace() throws -> NativeWorkspace {
        let vault = try EncryptedVault(directory: directory, key: key, binding: paired.device.hostId)
        return try NativeWorkspace(device: paired.device, keys: paired.keys, vault: vault, prefetchChallenge: { true })
    }
    func candidate() throws -> NativePathCandidate {
        try NativePathCandidate(id: "measure", kind: .direct) { try await paired.open(port: port) }
    }
    // Before leaving: a verified window, the body read and applied, its stream's first frame applied (a saved cursor).
    let first = try workspace(), paths = NativePathOwner()
    _ = try await paths.migrate([candidate()], workspace: first)
    let lease = try await first.verify()
    let reading = try await first.beginBody(session)
    try await returnPublish(try await first.readBody(for: reading), reading: reading, workspace: first)
    let opened = try await first.events(for: reading, incremental: true, messages: true, resume: .ifApplied)
    try await returnFirstFrame(opened, reading: reading, workspace: first)
    await opened.cancel()
    await first.flushDirtyBodies(); await first.flushCursors()

    var measure = ReturnMeasure()
    let start = ContinuousClock.now
    func mark(_ phase: String) { measure.phases[phase] = returnMs(since: start) }
    func wall() -> Double { Date().timeIntervalSince1970 * 1000 }
    switch (flow, scenario) {
    case ("legacy", "a"):
        // Withdrawn at once; back within 30 s: recheck, cached body, list, a new reader's body read, then its stream.
        await first.endBody(reading)
        measure.from = wall()
        guard try await first.recheckWindow() else { throw FixtureStage(name: "legacy-recheck") }
        mark("recheck")
        _ = try await first.cachedDetail(session); mark("bodyVisible")
        _ = try await first.listCheckpoint(); mark("listLive")
        let next = try await first.beginBody(session)
        try await returnPublish(try await first.readBody(for: next), reading: next, workspace: first); mark("bodyLive")
        let stream = try await first.events(for: next, incremental: true, messages: true, resume: .ifApplied)
        try await returnFirstFrame(stream, reading: next, workspace: first); mark("streamLive")
        await stream.cancel()
    case ("legacy", _):
        // Locked at 30 s: a new opening reads its cached list, dials, verifies again, then reads the body and its stream.
        // An expired window changes nothing here: every return after 30 s verifies again.
        await first.closeOpening()
        measure.from = wall()
        let next = try workspace()
        _ = try await next.cachedSnapshot(); mark("listVisible")
        _ = try await NativePathOwner().migrate([candidate()], workspace: next); mark("listLive")
        _ = try await next.verify(); mark("verification")
        let fresh = try await next.beginBody(session)
        _ = try await next.cachedDetail(session); mark("bodyVisible")
        try await returnPublish(try await next.readBody(for: fresh), reading: fresh, workspace: next); mark("bodyLive")
        let stream = try await next.events(for: fresh, incremental: true, messages: true, resume: .ifApplied)
        try await returnFirstFrame(stream, reading: fresh, workspace: next); mark("streamLive")
        await stream.cancel()
        await next.closeOpening()
    case ("kept", "a"):
        // Content kept; back within 30 s: what was on screen is drawn from memory, and the recheck (racing a replacement
        // past 300 ms), the list and the kept reader's stream resumed from its applied cursor all go out together.
        measure.from = wall()
        mark("listVisible"); mark("bodyVisible")
        async let list = first.listCheckpoint()
        async let body: Void = {
            let stream = try await first.events(for: reading, incremental: true, messages: true, resume: .ifApplied)
            try await returnFirstFrame(stream, reading: reading, workspace: first)
            await stream.cancel()
        }()
        let outcome = await NativeReturnRace.run(recheck: { try await first.recheckWindow() },
            replace: { _ = try await paths.migrate([candidate()], workspace: first) })
        guard outcome == .kept(true) else { throw FixtureStage(name: "kept-recheck") }
        mark("recheck")
        _ = try await list; mark("listLive")
        try await body; mark("bodyLive"); mark("streamLive")
    case ("kept", "b"):
        // The connection went at 30 s, nothing else: one dial whose qualify resumes the window, then the kept reader's
        // stream resumes from its cursor. No verification, no body read.
        await first.dropConnection()
        measure.from = wall()
        mark("listVisible"); mark("bodyVisible")
        _ = try await NativePathOwner().migrate([candidate()], workspace: first); mark("listLive")
        guard await first.lease()?.sameWindow(as: lease) == true else { throw FixtureStage(name: "kept-resume") }
        let stream = try await first.events(for: reading, incremental: true, messages: true, resume: .ifApplied)
        try await returnFirstFrame(stream, reading: reading, workspace: first); mark("bodyLive"); mark("streamLive")
        await stream.cancel()
    case ("kept", _):
        // The window ran out in the background: its token and bodies left memory then. Face ID off verifies again
        // without a prompt; Face ID on would stop after the list.
        await first.invalidateContentWindow(lease)
        await first.endBody(reading)
        await first.dropConnection()
        measure.from = wall()
        mark("listVisible")
        _ = try await NativePathOwner().migrate([candidate()], workspace: first); mark("listLive")
        guard await first.lease() == nil else { throw FixtureStage(name: "kept-expired") }
        _ = try await first.verify(); mark("verification")
        let fresh = try await first.beginBody(session)
        _ = try await first.cachedDetail(session); mark("bodyVisible")
        try await returnPublish(try await first.readBody(for: fresh), reading: fresh, workspace: first); mark("bodyLive")
        let stream = try await first.events(for: fresh, incremental: true, messages: true, resume: .ifApplied)
        try await returnFirstFrame(stream, reading: fresh, workspace: first); mark("streamLive")
        await stream.cancel()
    default:
        throw FixtureStage(name: "return-flow")
    }
    measure.to = wall()
    _ = lease
    await first.closeOpening()
    try? FileManager.default.removeItem(at: directory)
    return measure
}

func returnMs(since start: ContinuousClock.Instant) -> Double {
    let duration = start.duration(to: .now)
    return Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
}

@MainActor func returnPublish(_ update: NativeBodyUpdate, reading: NativeBodyReading, workspace: NativeWorkspace) async throws {
    guard let receipt = reading.publication.apply(update, to: { _ in true }) else { return }
    try await workspace.applied(receipt)
}

/** Takes a body stream's first frame the way the App does, publishing what it carries; at most 10 s. */
@MainActor func returnFirstFrame(_ stream: NativeWorkspaceEvents, reading: NativeBodyReading, workspace: NativeWorkspace) async throws {
    let watchdog = Task { try await Task.sleep(for: .seconds(10)); await stream.cancel() }
    defer { watchdog.cancel() }
    for try await event in stream.events {
        switch try await workspace.receiveForDisplay(event, from: stream, for: reading).event {
        case let .update(update): try await returnPublish(update, reading: reading, workspace: workspace)
        case let .notice(notice):
            if let update = try await workspace.readPendingBody(for: reading, after: notice) {
                try await returnPublish(update, reading: reading, workspace: workspace)
            }
        case .repair: throw FixtureStage(name: "return-repair")
        case .hostState, .ignore: break
        }
        return
    }
    throw NativeFailure.unavailable
}

/**
 * The rules a return keeps, without a Host: what the background keeps and every ending withdraws, Face ID on never
 * reopening by itself, the probe-and-replace race, the 「新」 mark, and which connection failures still stop the person.
 */
@MainActor func runNativeReturnRules() async throws -> [String: Any] {
    typealias R = PhoneReturnRetention
    let retention = R.onBackground(protectedData: true, windowValid: true) == .keep
        && R.onBackground(protectedData: false, windowValid: true) == .withdraw
        && R.onBackground(protectedData: true, windowValid: false) == .withdraw
        && R.onReturn(protectedData: true, windowValid: false) == .withdraw
        && R.onReturn(protectedData: false, windowValid: true) == .withdraw
    let faceID = !R.reopensAfterExpiry(faceID: true, foreground: true) && !R.reopensAfterExpiry(faceID: true, foreground: false)
        && !R.reopensAfterExpiry(faceID: false, foreground: false) && R.reopensAfterExpiry(faceID: false, foreground: true)
        // Face ID on keeps content only for the short hold; Face ID off keeps it for the window.
        && R.locksAfterAway(faceID: true, away: .seconds(30)) && !R.locksAfterAway(faceID: true, away: .seconds(29))
        && !R.locksAfterAway(faceID: false, away: .seconds(600))

    // The race: each case counts the replacements it began.
    final class Count { var value = 0 }
    func race(probe: @escaping @Sendable () async throws -> Bool, replace: @escaping @MainActor () async throws -> Void) async -> (NativeReturnRace.Outcome, Int, Double) {
        let count = Count(), start = ContinuousClock.now
        let outcome = await NativeReturnRace.run(recheck: probe, replace: replace, replacing: { count.value += 1 })
        return (outcome, count.value, returnMs(since: start))
    }
    let quick = await race(probe: { true }, replace: { throw FixtureStage(name: "unused") })
    let refused = await race(probe: { false }, replace: { throw FixtureStage(name: "unused") })
    let silent = await race(probe: { try await Task.sleep(for: .seconds(5)); return true }, replace: { try await Task.sleep(for: .milliseconds(50)) })
    let dead = await race(probe: { throw NativeFailure.unavailable }, replace: { })
    let neither = await race(probe: { throw NativeFailure.unavailable }, replace: { throw NativeFailure.unavailable })
    let slowProbeWins = await race(probe: { try await Task.sleep(for: .milliseconds(400)); return true },
        replace: { try await Task.sleep(for: .seconds(5)) })
    let probing = FixtureGate(), dialing = FixtureGate(), stopped = FixtureCounter(), hold = NativeBackgroundHold()
    let cancelled = Task {
        await hold.checkReturn {
            await NativeReturnRace.run(recheck: {
                do { try await probing.wait(); return true }
                catch { await stopped.increment(); throw error }
            }, replace: {
                do { try await dialing.wait() }
                catch { await stopped.increment(); throw error }
            }, probe: .zero)
        }
    }
    for _ in 0..<200 {
        if await probing.waiting, await dialing.waiting { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    // The scene backgrounds and returns again before the first check finishes winding down.
    hold.enter(prepare: {}, finish: {}, park: {})
    guard hold.resume() == .kept else { throw FixtureStage(name: "repeat-hold") }
    let next = await hold.checkReturn { .kept(true) }
    let cancelledOutcome = await cancelled.value
    let stoppedBoth = await stopped.value == 2
    await probing.release(); await dialing.release()
    let races: [String: Bool] = [
        "quickKept": quick.0 == .kept(true) && quick.1 == 0,
        "refusedWithdraws": refused.0 == .kept(false) && refused.1 == 0,
        "silentReplaced": silent.0 == .replaced && silent.1 == 1 && silent.2 >= 300 && silent.2 < 2000,
        "deadReplacedAtOnce": dead.0 == .replaced && dead.1 == 1 && dead.2 < 300,
        "neitherFails": neither.0 == .failed,
        "lateProbeStillWins": slowProbeWins.0 == .kept(true) && slowProbeWins.1 == 1 && slowProbeWins.2 < 2000,
        "cancelledBoth": cancelledOutcome == nil && stoppedBoth && next == .kept(true),
    ]

    // 「新」: the first message after the one on screen when leaving; nothing when nothing came or the mark is elsewhere.
    func body(_ session: String, _ ids: [String]) -> NativeJSON {
        .object(["summary": .object(["id": .string(session)]), "messages": .array(ids.map { .object(["id": .string($0)]) })])
    }
    let mark = PhoneAwayMark(session: "s", detail: body("s", ["m1", "m2"]))
    let away = mark?.firstNew(in: body("s", ["m1", "m2", "m3", "m4"])) == "m3"
        && mark?.firstNew(in: body("s", ["m1", "m2"])) == nil
        && mark?.firstNew(in: body("other", ["m1", "m2", "m3"])) == nil
        && PhoneAwayMark(session: "s", detail: body("other", ["m1"])) == nil
    // Placed above a turn that begins with it; a reply continuing the turn left on gets none.
    let user = { (id: String) -> NativeJSON in .object(["id": .string(id), "role": .string("user")]) }
    let reply = { (id: String) -> NativeJSON in .object(["id": .string(id), "role": .string("assistant")]) }
    let turns = [PhoneTurn(id: "t1", user: user("m1"), replies: [reply("m2"), reply("m3")]), PhoneTurn(id: "t2", user: user("m4"), replies: [reply("m5")])]
    let placed = PhoneAwayMark.dividerTurn(firstNew: "m4", in: turns) == "t2"
        && PhoneAwayMark.dividerTurn(firstNew: "m3", in: turns) == nil

    let alerts: [NativeFailure] = [.revoked, .identityMismatch, .storageUnavailable, .resultUnknown]
    let notices: [NativeFailure] = [.unavailable, .busy, .invalidRecord, .notVerified, .contextChanged, .sessionLost, .expired]
    let failures = alerts.allSatisfy { PhoneFailures.shownOnConnection($0, retryable: true) == .alert }
        && notices.allSatisfy { PhoneFailures.shownOnConnection($0, retryable: true) == .notice(retry: true) }
        && PhoneFailures.shownOnConnection(CancellationError(), retryable: false) == .notice(retry: false)
        // Outside the connection path an invalid record still stops the person.
        && PhoneFailures.shown(NativeFailure.invalidRecord, retryable: true) == .alert
    // Diagnostics carry phases, path kinds and milliseconds only.
    let ring = NativeConnectionTimeline()
    ring.begin(); ring.record(.bodyVisible); ring.record(.connect, path: .direct); ring.record(.bodyLive)
    let lines = ring.lines()
    let diagnostics = lines.count == 4 && lines.allSatisfy { LinkBytes.matches($0, "[0-9]+ [A-Za-z]+(:[a-z]+)? [0-9]+ms") }
    return ["retention": retention, "faceIDNoAutoReopen": faceID, "race": races, "newMark": away, "newMarkPlacement": placed, "failures": failures, "diagnostics": diagnostics,
        "updatingDelayMs": Int(PhoneReturnPresentation.updatingDelay.components.seconds * 1000 + PhoneReturnPresentation.updatingDelay.components.attoseconds / 1_000_000_000_000_000),
        "probeMs": Int(NativeReturnRace.probe.components.attoseconds / 1_000_000_000_000_000)]
}

/**
 * The race against a Host: the kept connection stops answering, the replacement dials past 300 ms and wins, and the window
 * the Host still holds moves to it. One connection stays installed; the kept reader resumes from its cursor on it.
 */
@MainActor func runNativeReturnRace(_ input: [String: Any]) async throws -> [String: Any] {
    let paired = try await reconnectDevice(input)
    defer { try? FileManager.default.removeItem(at: paired.directory) }
    guard let session = input["session"] as? String, let marker = input["silentMarker"] as? String else { throw NativeFailure.invalidRecord }
    let silentPort = try fixturePort(["port": input["silentPort"] ?? 0])
    let workspace = try paired.workspace(prefetch: true)
    let paths = NativePathOwner()
    _ = try await paths.migrate([NativePathCandidate(id: "kept", kind: .direct) { try await paired.open(port: silentPort) }], workspace: workspace)
    let lease = try await workspace.verify()
    let reading = try await workspace.beginBody(session)
    try await returnPublish(try await workspace.readBody(for: reading), reading: reading, workspace: workspace)
    let opened = try await workspace.events(for: reading, incremental: true, messages: true, resume: .ifApplied)
    try await returnFirstFrame(opened, reading: reading, workspace: workspace)
    await opened.cancel()
    let kept = await workspace.installedPathKind()
    FileManager.default.createFile(atPath: marker, contents: Data())
    let start = ContinuousClock.now
    var replacements = 0
    let outcome = await NativeReturnRace.run(recheck: { try await workspace.recheckWindow() },
        replace: { _ = try await paths.migrate([NativePathCandidate(id: "replacement", kind: .direct) { try await paired.open() }], workspace: workspace) },
        replacing: { replacements += 1 })
    let elapsed = returnMs(since: start)
    let sameWindow = await workspace.lease()?.sameWindow(as: lease) == true
    // The body stream resumes on the replacement from the cursor applied before leaving.
    let stream = try await workspace.events(for: reading, incremental: true, messages: true, resume: .ifApplied)
    try await returnFirstFrame(stream, reading: reading, workspace: workspace)
    await stream.cancel()
    _ = try await workspace.listCheckpoint()
    // A late answer from the silenced connection cannot take the window back.
    try await Task.sleep(for: .milliseconds(200))
    let stillBound = await workspace.lease()?.sameWindow(as: lease) == true
    // Expiry in the background takes the token with it: the next dial resumes nothing and the old reader is refused.
    await workspace.invalidateContentWindow(lease)
    let expiredGone = await workspace.lease() == nil && !lease.valid
    let from = Date().timeIntervalSince1970 * 1000
    _ = try await paths.migrate([NativePathCandidate(id: "after-expiry", kind: .direct) { try await paired.open() }], workspace: workspace)
    let to = Date().timeIntervalSince1970 * 1000
    let readerRefused: Bool
    do { _ = try await workspace.readBody(for: reading); readerRefused = false } catch { readerRefused = true }
    // Lock, a computer switch and sign-out close the opening: no window, no proof, no connection.
    await workspace.closeOpening()
    let noLease = await workspace.lease() == nil, noPath = await workspace.installedPathKind() == nil
    let closedGone = noLease && noPath
    return ["replaced": outcome == .replaced, "replacements": replacements, "afterProbe": elapsed >= 300, "sameWindow": sameWindow,
        "stillBound": stillBound, "keptWasDirect": kept == .direct, "streamResumed": true, "expiredGone": expiredGone,
        "readerRefused": readerRefused, "closedGone": closedGone, "afterExpiry": ["from": from.rounded(.down), "to": to.rounded(.up)]]
}
