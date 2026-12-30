import CoreFoundation
import Foundation

/** Outcome of an in-place reading-window renewal (`verification/renew`). */
public enum NativeWindowRenewalResult: Equatable, Sendable {
    case renewed(Date)
    case early
    case expired
    case unknown
}

/** Shared monotonic + wall deadline for a single content window so in-place renewal extends every live lease holder atomically. */
private final class WindowClock: @unchecked Sendable {
    private let lock = NSLock()
    private var until: Date
    private var monotonic: ContinuousClock.Instant

    init(until: Date, originalDeadline: ContinuousClock.Instant?) {
        self.until = until
        let bounded = ContinuousClock.now.advanced(by: .seconds(min(600, max(0, until.timeIntervalSinceNow))))
        self.monotonic = min(bounded, originalDeadline ?? bounded)
    }

    var verifiedUntil: Date { lock.withLock { until } }

    func snapshot() -> (until: Date, deadline: ContinuousClock.Instant) {
        lock.withLock { (until, monotonic) }
    }

    func extend(until next: Date) {
        let bounded = ContinuousClock.now.advanced(by: .seconds(min(600, max(0, next.timeIntervalSinceNow))))
        lock.withLock {
            if next > until { until = next }
            if bounded > monotonic { monotonic = bounded }
        }
    }
}

/** A cache lease is issued by this App opening's verified transport; consumers cannot construct one. */
public struct BodyLease: Sendable {
    private let authority: WindowAuthority
    private let id: UUID
    private let clock: WindowClock
    fileprivate init(authority: WindowAuthority, id: UUID, until: Date, originalDeadline: ContinuousClock.Instant?) {
        self.authority = authority; self.id = id
        self.clock = WindowClock(until: until, originalDeadline: originalDeadline)
    }
    public var verifiedUntil: Date { clock.verifiedUntil }
    public var valid: Bool {
        guard authority.accepts(id) else { return false }
        let snap = clock.snapshot()
        return Date() < snap.until && ContinuousClock.now < snap.deadline
    }
    /** Remaining validity in seconds, bounded by both wall and monotonic clocks. */
    public var remainingSeconds: TimeInterval {
        guard authority.accepts(id) else { return 0 }
        let snap = clock.snapshot()
        let wall = snap.until.timeIntervalSinceNow
        let mono = ContinuousClock.now.duration(to: snap.deadline).components
        let monoSeconds = Double(mono.seconds) + Double(mono.attoseconds) / 1e18
        return max(0, min(wall, monoSeconds))
    }
    public func sameWindow(as other: BodyLease) -> Bool { authority === other.authority && id == other.id }
    public func requireValid() throws { guard valid else { throw NativeFailure.expired } }
    /** Only the workspace that passed the final synchronous handoff checks may publish a recovered window. */
    func publish() throws { try authority.publish(id) }
    fileprivate func extend(until next: Date) { clock.extend(until: next) }
    /** Rebinding a UI observer keeps this lease's live wall and monotonic deadlines, following in-place renewals. */
    public func waitForInvalidation() async throws {
        while valid {
            try Task.checkCancellation()
            let snap = clock.snapshot()
            let remaining = min(ContinuousClock.now.duration(to: snap.deadline), .seconds(max(0, snap.until.timeIntervalSinceNow)))
            guard remaining > .zero else { return }
            try await Task.sleep(for: min(remaining, .milliseconds(250)))
        }
    }
}
private final class WindowAuthority: @unchecked Sendable {
    private let lock = NSLock()
    private var current = UUID()
    private var pending = false
    var isPending: Bool { lock.withLock { pending } }
    func accepts(_ id: UUID) -> Bool { lock.withLock { !pending && current == id } }
    func replace(pending: Bool = false) -> UUID {
        lock.withLock { current = UUID(); self.pending = pending; return current }
    }
    func publish(_ id: UUID) throws {
        try lock.withLock {
            guard current == id else { throw NativeFailure.expired }
            pending = false
        }
    }
}
/** The deadline belongs to the original signature, even when a candidate fails after recovery. */
struct WindowRecoveryProof: Equatable, Sendable {
    let receipt: String
    let deadline: ContinuousClock.Instant
}

struct PreparedWindowRestore: Sendable {
    enum State: Sendable { case existing(String, Date), recovered(String, Date, WindowRecoveryProof), none }
    let opening: String
    let version: UUID
    let state: State
    let probedNetwork: Bool
    var opensWindow: Bool {
        switch state {
        case .existing, .recovered: true
        case .none: false
        }
    }
}

/** App-open receipts and recovery proofs live only in memory and never refresh their original expiry on migration. */
public actor NativeVerification {
    private struct Window: Sendable { let token: String; var until: Date; let lease: BodyLease }
    private let hostId: String
    private let deviceId: String
    private let authority = WindowAuthority()
    private var opening = UUID().uuidString
    private var window: Window?
    private var windowConnection: ObjectIdentifier?
    private var proof: WindowRecoveryProof?
    private var flight: Task<BodyLease, Error>?
    private var flightId: UUID?
    private var renewFlight: Task<NativeWindowRenewalResult, Error>?
    private var renewFlightId: UUID?
    private var renewalInFlightToken: String?
    private var renewalUnknownToken: String?
    private var version = UUID()
    private struct Challenge: Sendable { let connection: ObjectIdentifier; let opening: String; let body: Data; let deadline: ContinuousClock.Instant }
    private var prefetched: Challenge?
    private var prefetching: Task<Void, Never>?
    public init(hostId: String, deviceId: String) { self.hostId = hostId; self.deviceId = deviceId }
    /** A verification, renewal or early challenge is on the wire. */
    func busy() -> Bool { flight != nil || prefetching != nil || renewFlight != nil || authority.isPending }
    /** A qualify rechecks a held window or recovery proof before reading the snapshot. */
    func restoresWindow() -> Bool { window?.lease.valid == true || proof != nil || flight != nil || renewFlight != nil || authority.isPending }
    /**
     * With Face ID off and no window, the challenge a verification needs is fetched as soon as a path is installed.
     * The Host's challenge supersedes every older window of this device, so this never runs while one or a recovery proof
     * exists or a verification is in flight. The challenge is bound to its connection and opening and used at most once.
     */
    func prefetchChallenge(on connection: NativeHTTPConnection) async {
        guard window == nil, proof == nil, flight == nil, prefetching == nil else { return }
        let current = opening, expected = version, id = ObjectIdentifier(connection)
        let task = Task {
            guard let response = try? await connection.request(.post, path: "/link/api/native/verification/challenge", body: json(["appOpenId": current])),
                  response.status == 200 else { return }
            self.keep(Challenge(connection: id, opening: current, body: response.body, deadline: ContinuousClock.now.advanced(by: .seconds(45))), version: expected)
        }
        prefetching = task
        await task.value
        prefetching = nil
    }
    private func keep(_ challenge: Challenge, version expected: UUID) {
        // A verification may already wait for this fetch; it changes the version only after taking the challenge.
        guard opening == challenge.opening, version == expected, window == nil, proof == nil else { return }
        prefetched = challenge
    }
    public func currentLease() -> BodyLease? { window?.lease.valid == true ? window?.lease : nil }
    /** A late stream failure may withdraw its own window, never a newer verification on this connection. */
    public func invalidate(_ lease: BodyLease?) -> Bool {
        guard let lease, window?.lease.sameWindow(as: lease) == true else { return false }
        closeOpening(); return true
    }
    public func closeOpening() {
        version = UUID(); prefetched = nil
        _ = authority.replace(); opening = UUID().uuidString
        window = nil; windowConnection = nil; proof = nil
        flight?.cancel(); flight = nil; flightId = nil
        renewFlight?.cancel(); renewFlight = nil; renewFlightId = nil
        renewalInFlightToken = nil; renewalUnknownToken = nil
    }
    public func verify(on connection: NativeHTTPConnection, sign: @escaping @Sendable (Data) async throws -> Data) async throws -> BodyLease {
        guard !authority.isPending else { throw NativeFailure.unavailable }
        if let window, window.lease.valid, windowConnection == ObjectIdentifier(connection) { return window.lease }
        if let flight { return try await flight.value }
        let id = UUID(), current = opening
        let task = Task { try await self.verifyOnce(on: connection, opening: current, sign: sign) }
        flight = task; flightId = id
        do {
            let result = try await task.value
            if flightId == id { flight = nil; flightId = nil }
            return result
        } catch {
            if flightId == id { flight = nil; flightId = nil }
            throw error
        }
    }
    /**
     * Extends the held reading window in place within five minutes of expiry (`renew/challenge` -> `renew`).
     * The window token, generation, SSE streams and padded Relay transport stay intact. `canSign` is checked right before
     * and after touching the verification key so entering background or turning on Face ID never signs silently.
     */
    public func renew(
        on connection: NativeHTTPConnection,
        canSign: @escaping @Sendable () async -> Bool = { true },
        sign: @escaping @Sendable (Data) async throws -> Data
    ) async throws -> NativeWindowRenewalResult {
        if let renewFlight { return try await renewFlight.value }
        let id = UUID()
        let task = Task { try await self.renewOnce(on: connection, canSign: canSign, sign: sign) }
        renewFlight = task; renewFlightId = id
        do {
            let result = try await task.value
            if renewFlightId == id { renewFlight = nil; renewFlightId = nil }
            return result
        } catch {
            if renewFlightId == id { renewFlight = nil; renewFlightId = nil }
            throw error
        }
    }
    public func restore(on connection: NativeHTTPConnection, timeoutSeconds: Int64 = 15) async throws -> Bool {
        let lease = try installPrepared(prepare: await prepareRestore(on: connection, timeoutSeconds: timeoutSeconds), on: connection)
        try lease?.publish()
        return lease != nil
    }
    /** A companion resumes the original receipt without changing which connection owns system confirmation. */
    func attachCompanion(on connection: NativeHTTPConnection) async throws -> BodyLease {
        guard let active = window, active.lease.valid else { throw NativeFailure.expired }
        let current = opening, expected = version
        let response = try await connection.request(.post, path: "/link/api/native/verification/resume",
            body: json(["appOpenId": current, "windowToken": active.token]))
        guard current == opening, expected == version, let live = window, live.token == active.token, live.lease.valid else { throw NativeFailure.expired }
        if response.status == 403 { discardRejectedRecovery(); throw NativeFailure.expired }
        guard response.status == 200 else { throw NativeFailure.expired }
        let restored = try resumedUntil(response)
        let effective = try acceptedResumedDeadline(restored, savedUntil: active.until, token: active.token)
        if effective > live.until {
            window?.until = effective
            window?.lease.extend(until: effective)
            if renewalUnknownToken == active.token { renewalUnknownToken = nil }
        }
        return live.lease
    }
    func prepareRestore(on connection: NativeHTTPConnection, timeoutSeconds: Int64 = 15) async throws -> PreparedWindowRestore {
        // An ongoing system confirmation or in-place renewal still owns its connection; do not race or close it mid-signature.
        if let flight { _ = try? await flight.value }
        if let renewFlight { _ = try? await renewFlight.value }
        guard !authority.isPending else { throw NativeFailure.unavailable }
        let current = opening, expected = version
        if let active = window, active.lease.valid {
            let response = try await connection.request(.post, path: "/link/api/native/verification/resume", body: json(["appOpenId": current, "windowToken": active.token]), timeoutSeconds: timeoutSeconds)
            guard current == opening, expected == version else { throw NativeFailure.expired }
            if response.status == 403 {
                discardRejectedWindow(matching: active.token)
                return PreparedWindowRestore(opening: current, version: version, state: .none, probedNetwork: true)
            }
            guard response.status == 200 else { throw NativeFailure.unavailable }
            let restored = try resumedUntil(response)
            let effective = try acceptedResumedDeadline(restored, savedUntil: active.until, token: active.token)
            return PreparedWindowRestore(opening: current, version: expected, state: .existing(active.token, effective), probedNetwork: true)
        }
        if let proof {
            let response = try await connection.request(.post, path: "/link/api/native/verification/recover", body: json(["appOpenId": current, "proofReceipt": proof.receipt]), timeoutSeconds: timeoutSeconds)
            guard current == opening, expected == version else { throw NativeFailure.expired }
            if response.status == 403 {
                discardRejectedRecovery()
                return PreparedWindowRestore(opening: current, version: version, state: .none, probedNetwork: true)
            }
            let value = try receipt(response)
            return PreparedWindowRestore(opening: current, version: expected, state: .recovered(value.token, value.until, proof), probedNetwork: true)
        }
        return PreparedWindowRestore(opening: current, version: expected, state: .none, probedNetwork: false)
    }
    /** A rejected candidate may neither publish its recovered lease nor consume the original proof. */
    func discardInstallation(_ prepared: PreparedWindowRestore, lease: BodyLease, from candidate: NativeHTTPConnection, keeping installed: NativeHTTPConnection?) {
        guard opening == prepared.opening, window?.lease.sameWindow(as: lease) == true, windowConnection == ObjectIdentifier(candidate) else { return }
        switch prepared.state {
        case .existing:
            windowConnection = installed.map(ObjectIdentifier.init)
        case let .recovered(_, _, original):
            guard authority.isPending else { return }
            version = UUID(); _ = authority.replace()
            window = nil; windowConnection = nil; proof = original
        case .none: break
        }
    }
    func installPrepared(prepare: PreparedWindowRestore, on connection: NativeHTTPConnection) throws -> BodyLease? {
        guard opening == prepare.opening, version == prepare.version else { throw NativeFailure.expired }
        switch prepare.state {
        case let .existing(token, until):
            guard var current = window, current.token == token, until >= current.until, current.lease.valid else { throw NativeFailure.expired }
            if until > current.until {
                current.until = until
                current.lease.extend(until: until)
                window = current
            }
            if renewalUnknownToken == token { renewalUnknownToken = nil }
            windowConnection = ObjectIdentifier(connection); return current.lease
        case let .recovered(token, until, expectedProof):
            guard proof == expectedProof else { throw NativeFailure.expired }
            return accept((token, until), connection: connection, pending: true)
        case .none:
            window = nil; windowConnection = nil; return nil
        }
    }
    private func acceptedResumedDeadline(_ restored: Date, savedUntil: Date, token: String) throws -> Date {
        let currentUntil = window?.token == token ? window!.until : savedUntil
        if restored == savedUntil || restored == currentUntil {
            return max(savedUntil, restored)
        }
        // Only a renewal this opening signed (in flight or whose reply was lost) may have moved the Host's deadline forward.
        let renewalPending = renewalUnknownToken == token || renewalInFlightToken == token
        if renewalPending, restored > savedUntil, restored.timeIntervalSince(savedUntil) <= 660 {
            return restored
        }
        throw NativeFailure.invalidRecord
    }
    private func renewOnce(
        on connection: NativeHTTPConnection,
        canSign: @escaping @Sendable () async -> Bool,
        sign: @escaping @Sendable (Data) async throws -> Data
    ) async throws -> NativeWindowRenewalResult {
        guard flight == nil, let active = window, active.lease.valid, windowConnection == ObjectIdentifier(connection) else {
            return .expired
        }
        let current = opening, token = active.token, priorUntil = active.until
        let challengeResponse = try await connection.request(.post, path: "/link/api/native/verification/renew/challenge", body: json(["appOpenId": current]))
        guard current == opening, window?.token == token, windowConnection == ObjectIdentifier(connection) else { return .expired }
        if challengeResponse.status == 409 {
            if isEarlyRenewalError(challengeResponse.body) { return .early }
            discardRejectedWindow(matching: token)
            return .expired
        }
        if challengeResponse.status == 403 {
            discardRejectedWindow(matching: token)
            return .expired
        }
        guard challengeResponse.status == 200 else { throw NativeFailure.unavailable }
        let challenge = try object(challengeResponse.body)
        let priorUntilMs = priorUntil.timeIntervalSince1970 * 1000
        guard Set(challenge.keys) == Set(["nonce", "appOpenId", "expiresAt"]),
              let nonce = challenge["nonce"] as? String, LinkBytes.matches(nonce, "[A-Za-z0-9_-]{16,80}"),
              challenge["appOpenId"] as? String == current,
              let deadline = challenge["expiresAt"] as? NSNumber,
              CFGetTypeID(deadline) == CFNumberGetTypeID(), deadline.doubleValue.rounded(.down) == deadline.doubleValue,
              deadline.doubleValue > 0, deadline.doubleValue <= Double(LinkBytes.maximumInteger),
              deadline.doubleValue >= priorUntilMs - 360_000,
              deadline.doubleValue <= priorUntilMs + 65_000 else { throw NativeFailure.invalidRecord }
        let statement = try NativeCrypto.verificationText(hostId: hostId, deviceId: deviceId, nonce: nonce, expiresAt: deadline.uint64Value, appOpenId: current)
        guard !Task.isCancelled, await canSign(),
              current == opening, window?.token == token, windowConnection == ObjectIdentifier(connection) else {
            throw CancellationError()
        }
        let signature = try await sign(Data(statement.utf8))
        guard !Task.isCancelled, await canSign(),
              current == opening, window?.token == token, windowConnection == ObjectIdentifier(connection) else {
            throw CancellationError()
        }
        renewalInFlightToken = token
        defer { if renewalInFlightToken == token { renewalInFlightToken = nil } }
        let answer: NativeHTTPResponse
        do {
            answer = try await connection.request(.post, path: "/link/api/native/verification/renew", body: json(["signature": LinkBytes.base64url(signature)]))
        } catch {
            if window?.token == token { renewalUnknownToken = token }
            return .unknown
        }
        guard current == opening else { return .expired }
        if answer.status == 409 {
            if isEarlyRenewalError(answer.body) { return .early }
            discardRejectedWindow(matching: token)
            return .expired
        }
        if answer.status == 403 {
            discardRejectedWindow(matching: token)
            return .expired
        }
        guard answer.status == 200 else {
            if window?.token == token { renewalUnknownToken = token }
            return .unknown
        }
        let until = try resumedUntil(answer)
        guard until >= priorUntil, until.timeIntervalSince(priorUntil) <= 660 else { throw NativeFailure.invalidRecord }
        guard var held = window, held.token == token, windowConnection != nil else { return .expired }
        let extended = max(held.until, until)
        held.until = extended
        held.lease.extend(until: extended)
        window = held
        if renewalUnknownToken == token { renewalUnknownToken = nil }
        return .renewed(extended)
    }
    private func isEarlyRenewalError(_ body: Data) -> Bool {
        ((try? object(body))?["error"] as? String) == "native-renewal-early"
    }
    private func discardRejectedWindow(matching token: String) {
        guard window?.token == token else { return }
        version = UUID(); _ = authority.replace(); window = nil; windowConnection = nil; proof = nil
        if renewalUnknownToken == token { renewalUnknownToken = nil }
    }
    private func verifyOnce(on connection: NativeHTTPConnection, opening current: String, sign: @escaping @Sendable (Data) async throws -> Data) async throws -> BodyLease {
        if let proof {
            if let result = try await recover(proof.receipt, on: connection, opening: current) { return result }
            guard self.proof == nil else { throw NativeFailure.resultUnknown }
        }
        if let prefetching { await prefetching.value }
        let early = prefetched.flatMap { $0.connection == ObjectIdentifier(connection) && $0.opening == current && ContinuousClock.now < $0.deadline ? $0 : nil }
        prefetched = nil
        if let early {
            do { return try await signChallenge(early.body, on: connection, opening: current, sign: sign) }
            catch NativeVerificationRejected.answered {
                // A newer challenge from elsewhere superseded the early one; the Host answered, so one fresh challenge follows.
                discardRejectedRecovery()
            }
        }
        version = UUID(); _ = authority.replace(); window = nil; windowConnection = nil
        let response = try await connection.request(.post, path: "/link/api/native/verification/challenge", body: json(["appOpenId": current]))
        guard current == opening, response.status == 200 else { throw NativeFailure.expired }
        do { return try await signChallenge(response.body, on: connection, opening: current, sign: sign) }
        catch NativeVerificationRejected.answered { throw NativeFailure.resultUnknown }
    }
    private enum NativeVerificationRejected: Error { case answered }
    private func signChallenge(_ body: Data, on connection: NativeHTTPConnection, opening current: String,
        sign: @escaping @Sendable (Data) async throws -> Data) async throws -> BodyLease {
        version = UUID(); _ = authority.replace(); window = nil; windowConnection = nil
        let challenge = try object(body)
        guard Set(challenge.keys).isSubset(of: ["nonce", "appOpenId", "expiresAt", "generation"]), let nonce = challenge["nonce"] as? String,
              challenge["appOpenId"] as? String == current, let deadline = challenge["expiresAt"] as? NSNumber,
              CFGetTypeID(deadline) == CFNumberGetTypeID(), deadline.doubleValue.rounded(.down) == deadline.doubleValue,
              deadline.doubleValue >= Date().timeIntervalSince1970 * 1000, deadline.doubleValue <= Date().timeIntervalSince1970 * 1000 + 65_000 else { throw NativeFailure.invalidRecord }
        if let generation = challenge["generation"] {
            guard let value = generation as? NSNumber, CFGetTypeID(value) == CFNumberGetTypeID(),
                  value.doubleValue.rounded(.down) == value.doubleValue, value.doubleValue > 0,
                  value.doubleValue <= Double(LinkBytes.maximumInteger) else { throw NativeFailure.invalidRecord }
        }
        let statement = try NativeCrypto.verificationText(hostId: hostId, deviceId: deviceId, nonce: nonce, expiresAt: deadline.uint64Value, appOpenId: current)
        let signature = try await sign(Data(statement.utf8))
        guard current == opening, !Task.isCancelled else { throw NativeFailure.expired }
        let recovery = try "lnp1." + LinkBytes.base64url(NativeCrypto.recoverySecret(statement: statement, signature: signature))
        version = UUID(); proof = WindowRecoveryProof(receipt: recovery, deadline: ContinuousClock.now.advanced(by: .seconds(600)))
        window = nil; windowConnection = nil
        let verified: NativeHTTPResponse
        do { verified = try await connection.request(.post, path: "/link/api/native/verification", body: json(["signature": LinkBytes.base64url(signature)])) }
        catch { throw NativeFailure.resultUnknown }
        guard current == opening else { throw NativeFailure.expired }
        if verified.status == 403 { throw NativeVerificationRejected.answered }
        guard let value = try? receipt(verified) else { throw NativeFailure.resultUnknown }
        return accept(value, connection: connection)
    }
    private func recover(_ proof: String, on connection: NativeHTTPConnection, opening current: String) async throws -> BodyLease? {
        let expected = version
        let response = try await connection.request(.post, path: "/link/api/native/verification/recover", body: json(["appOpenId": current, "proofReceipt": proof]))
        guard current == opening, expected == version else { throw NativeFailure.expired }
        if response.status == 403 { discardRejectedRecovery(); return nil }
        guard let value = try? receipt(response) else { return nil }
        return accept(value, connection: connection)
    }
    private func discardRejectedRecovery() {
        // A rejection from the authenticated Host ends only this proof; reconnect never initiates a new user confirmation.
        version = UUID(); _ = authority.replace(); window = nil; windowConnection = nil; proof = nil
        renewalInFlightToken = nil; renewalUnknownToken = nil
    }
    private func accept(_ value: (token: String, until: Date), connection: NativeHTTPConnection, pending: Bool = false) -> BodyLease {
        version = UUID()
        let lease = BodyLease(authority: authority, id: authority.replace(pending: pending), until: value.until, originalDeadline: proof?.deadline)
        window = Window(token: value.token, until: value.until, lease: lease); windowConnection = ObjectIdentifier(connection)
        proof = nil
        return lease
    }
    private func receipt(_ response: NativeHTTPResponse) throws -> (token: String, until: Date) {
        guard response.status == 200 else { throw NativeFailure.expired }
        let value = try object(response.body)
        guard Set(value.keys) == Set(["windowToken", "verifiedUntil"]), let token = value["windowToken"] as? String,
              LinkBytes.matches(token, "lnw1\\.[A-Za-z0-9_-]{43}"), let text = value["verifiedUntil"] as? String,
              let until = ISO8601DateFormatter.latch.date(from: text), until > Date(), until.timeIntervalSinceNow <= 660 else { throw NativeFailure.invalidRecord }
        return (token, until)
    }
    private func resumedUntil(_ response: NativeHTTPResponse) throws -> Date {
        guard response.status == 200 else { throw NativeFailure.expired }
        let value = try object(response.body)
        guard Set(value.keys) == Set(["verifiedUntil"]), let text = value["verifiedUntil"] as? String,
              let until = ISO8601DateFormatter.latch.date(from: text), until > Date() else { throw NativeFailure.invalidRecord }
        return until
    }
    private func json(_ value: [String: String]) throws -> Data { try JSONSerialization.data(withJSONObject: value) }
    private func object(_ value: Data) throws -> [String: Any] {
        guard value.count <= 8192, let result = try JSONSerialization.jsonObject(with: value) as? [String: Any] else { throw NativeFailure.invalidRecord }; return result
    }
}
