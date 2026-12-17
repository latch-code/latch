import CoreFoundation
import Foundation

/** A cache lease is issued by this App opening's verified transport; consumers cannot construct one. */
public struct BodyLease: Sendable {
    private let authority: WindowAuthority
    private let id: UUID
    private let clock: WindowClock
    private let now: @Sendable () -> Date
    fileprivate init(authority: WindowAuthority, id: UUID, until: Date, originalDeadline: ContinuousClock.Instant?, now: @escaping @Sendable () -> Date = Date.init) {
        self.authority = authority; self.id = id; self.now = now
        let bounded = ContinuousClock.now.advanced(by: .seconds(min(600, max(0, until.timeIntervalSince(now())))))
        clock = WindowClock(until: until, deadline: min(bounded, originalDeadline ?? bounded))
    }
    /** The Host's deadline for this window. A renewal in place moves it later for every copy of the lease. */
    public var verifiedUntil: Date { clock.read().until }
    public var valid: Bool {
        let ends = clock.read()
        return authority.accepts(id) && now() < ends.until && ContinuousClock.now < ends.deadline
    }
    public func sameWindow(as other: BodyLease) -> Bool { authority === other.authority && id == other.id }
    public func requireValid() throws { guard valid else { throw NativeFailure.expired } }
    /** Rebinding a UI observer keeps this lease's wall and monotonic deadlines; only a renewal moves them, and only later. */
    public func waitForInvalidation() async throws {
        while valid {
            try Task.checkCancellation()
            let ends = clock.read()
            let remaining = min(ContinuousClock.now.duration(to: ends.deadline), .seconds(max(0, ends.until.timeIntervalSince(now()))))
            guard remaining > .zero else { return }
            try await Task.sleep(for: min(remaining, .milliseconds(250)))
        }
    }
    /** Only the verification that issued the lease extends it, once the Host confirmed a renewal signed at `signedAt`. */
    fileprivate func extend(until: Date, signedAt: ContinuousClock.Instant) -> Bool {
        guard authority.accepts(id) else { return false }
        let currentNow = now(), monotonic = ContinuousClock.now
        let bounded = monotonic.advanced(by: .seconds(min(600, max(0, until.timeIntervalSince(currentNow)))))
        return clock.extendIfValid(until: until, deadline: min(bounded, signedAt.advanced(by: .seconds(600))), now: currentNow, monotonic: monotonic)
    }
}
private final class WindowAuthority: @unchecked Sendable {
    private let lock = NSLock()
    private var current = UUID()
    func accepts(_ id: UUID) -> Bool { lock.lock(); defer { lock.unlock() }; return current == id }
    func replace() -> UUID { lock.lock(); defer { lock.unlock() }; current = UUID(); return current }
}
/** One window's wall and monotonic deadlines, shared by every copy of its lease so a renewal reaches them all. */
private final class WindowClock: @unchecked Sendable {
    private let lock = NSLock()
    private var until: Date
    private var deadline: ContinuousClock.Instant
    init(until: Date, deadline: ContinuousClock.Instant) { self.until = until; self.deadline = deadline }
    func read() -> (until: Date, deadline: ContinuousClock.Instant) { lock.lock(); defer { lock.unlock() }; return (until, deadline) }
    /** The deadlines only ever move later, and never resurrect an already-expired lease. */
    func extendIfValid(until next: Date, deadline nextDeadline: ContinuousClock.Instant, now: Date, monotonic: ContinuousClock.Instant) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard now < until, monotonic < deadline else { return false }
        until = max(until, next); deadline = max(deadline, nextDeadline)
        return true
    }
}
/** How an attempt to renew the held window in place ended. */
public enum NativeWindowRenewal: Sendable {
    /** The Host moved the deadline; the lease already reads the later one. */
    case renewed
    /** More than five minutes remain; ask again later. */
    case early
    /** Signing was deferred before touching the key (for example, the App left the foreground or became inactive). */
    case deferred
    /** Nothing was renewed and this window cannot be: it ended, was replaced, or the Host or the key refused. */
    case expired
    /** The signature was sent and no usable answer came back; the next resume reads the Host's deadline. */
    case unknown
}
struct PreparedWindowRestore: Sendable {
    enum State: Sendable { case existing(String, Date), recovered(String, Date, String), none }
    let opening: String
    let version: UUID
    let state: State
}

/** App-open receipts and recovery proofs live only in memory and never refresh their original expiry on migration. */
public actor NativeVerification {
    private struct Window: Sendable { let token: String; let until: Date; let lease: BodyLease }
    private let hostId: String
    private let deviceId: String
    private let now: @Sendable () -> Date
    private let authority = WindowAuthority()
    private var opening = UUID().uuidString
    private var window: Window?
    private var windowConnection: ObjectIdentifier?
    private var proof: String?
    private var proofDeadline: ContinuousClock.Instant?
    private var flight: Task<BodyLease, Error>?
    private var flightId: UUID?
    private var version = UUID()
    private struct Challenge: Sendable { let connection: ObjectIdentifier; let opening: String; let body: Data; let deadline: ContinuousClock.Instant }
    private var prefetched: Challenge?
    private var prefetching: Task<Void, Never>?
    private var renewing = false
    /** When a renewal was signed whose answer never arrived; a resume may then report a later deadline for this window. */
    private var renewalSignedAt: ContinuousClock.Instant?
    /** When a renewal POST is currently on the wire, so a concurrent resume can adopt its Host-confirmed deadline. */
    private var renewalInFlightSignedAt: ContinuousClock.Instant?
    public init(hostId: String, deviceId: String, now: @escaping @Sendable () -> Date = Date.init) {
        self.hostId = hostId; self.deviceId = deviceId; self.now = now
    }
    /** A qualify rechecks a held window or recovery proof (or waits for a verification in flight) before reading the snapshot. */
    /** A verification or an early challenge is on the wire. */
    func busy() -> Bool { flight != nil || prefetching != nil || renewing }
    func restoresWindow() -> Bool { window?.lease.valid == true || proof != nil || flight != nil }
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
        window = nil; windowConnection = nil; proof = nil; proofDeadline = nil
        renewalSignedAt = nil; renewalInFlightSignedAt = nil
        flight?.cancel(); flight = nil; flightId = nil
    }
    /**
     * Extends the held window in place during its last five minutes. The Host keeps the token, so the lease, its streams
     * and every companion stay, where a new challenge from `verify` would end them all. The caller never asks with Face ID
     * on: the signature would stop the person in the middle of reading. `canSign` is checked both before asking for a
     * challenge and immediately before touching the verification key or submitting the signature, so leaving the foreground
     * or raising the privacy curtain mid-flight never signs or extends the window.
     */
    public func renew(on connection: NativeHTTPConnection, canSign: @escaping @Sendable () async -> Bool = { true },
        sign: @escaping @Sendable (Data) async throws -> Data) async -> NativeWindowRenewal {
        guard let initial = window, initial.lease.valid, windowConnection == ObjectIdentifier(connection), flight == nil, !renewing else { return .expired }
        guard !Task.isCancelled, await canSign() else { return .deferred }
        guard let held = window, held.token == initial.token, held.lease.valid, windowConnection == ObjectIdentifier(connection), flight == nil, !renewing else { return .expired }
        renewing = true
        defer { renewing = false }
        let current = opening, expected = version
        let asked: NativeHTTPResponse
        do { asked = try await connection.request(.post, path: "/link/api/native/verification/renew/challenge", body: json(["appOpenId": current])) }
        catch { return .unknown }
        guard current == opening, expected == version else { return .expired }
        if asked.status == 409 {
            if errorCode(asked) == "native-renewal-early" { return .early }
            discardRejectedRecovery()
            return .expired
        }
        if asked.status == 403 {
            discardRejectedRecovery()
            return .expired
        }
        guard asked.status == 200 else { return asked.status >= 500 ? .unknown : .expired }
        let nowMs = now().timeIntervalSince1970 * 1000
        guard let challenge = try? object(asked.body),
              Set(challenge.keys) == Set(["nonce", "appOpenId", "expiresAt"]), let nonce = challenge["nonce"] as? String,
              challenge["appOpenId"] as? String == current, let deadline = challenge["expiresAt"] as? NSNumber,
              CFGetTypeID(deadline) == CFNumberGetTypeID(), deadline.doubleValue.rounded(.down) == deadline.doubleValue,
              deadline.doubleValue >= nowMs, deadline.doubleValue <= nowMs + 65_000,
              let statement = try? NativeCrypto.verificationText(hostId: hostId, deviceId: deviceId, nonce: nonce, expiresAt: deadline.uint64Value, appOpenId: current)
        else { return .expired }
        guard !Task.isCancelled, await canSign() else { return .deferred }
        guard current == opening, expected == version, let stillHeld = window, stillHeld.token == held.token,
              stillHeld.lease.valid, windowConnection == ObjectIdentifier(connection) else { return .expired }
        let signedAt = ContinuousClock.now
        guard let signature = try? await sign(Data(statement.utf8)) else { return .expired }
        guard !Task.isCancelled, await canSign() else { return .deferred }
        guard current == opening, expected == version, let afterSign = window, afterSign.token == held.token,
              afterSign.lease.valid else { return .expired }
        renewalInFlightSignedAt = signedAt
        let answer: NativeHTTPResponse
        do { answer = try await connection.request(.post, path: "/link/api/native/verification/renew", body: json(["signature": LinkBytes.base64url(signature)])) }
        catch {
            if renewalInFlightSignedAt == signedAt { renewalInFlightSignedAt = nil }
            if current == opening, expected == version, window?.token == held.token { renewalSignedAt = signedAt }
            return .unknown
        }
        if renewalInFlightSignedAt == signedAt { renewalInFlightSignedAt = nil }
        guard current == opening, expected == version, let latest = window, latest.token == held.token, latest.lease.valid else { return .expired }
        if answer.status == 409 {
            if errorCode(answer) == "native-renewal-early" { return .early }
            discardRejectedRecovery()
            return .expired
        }
        if answer.status == 403 {
            discardRejectedRecovery()
            return .expired
        }
        guard answer.status == 200 else {
            if answer.status >= 500 { renewalSignedAt = signedAt; return .unknown }
            return .expired
        }
        guard let until = try? resumedUntil(answer), until >= latest.until, until.timeIntervalSince(now()) <= 660 else {
            renewalSignedAt = signedAt
            return .unknown
        }
        guard latest.lease.extend(until: until, signedAt: signedAt) else { return .expired }
        let finalUntil = max(latest.until, until)
        window = Window(token: latest.token, until: finalUntil, lease: latest.lease)
        renewalSignedAt = nil
        return .renewed
    }
    /**
     * The deadline a resume reports is the held one. After a renewal whose answer was lost (or still in flight) it may be
     * the later one the Host set for that signature, which the window then takes; an already-expired lease is never revived,
     * and any unexpected deadline difference is refused.
     */
    private func adopt(_ restored: Date, for held: Window) throws -> Window {
        guard held.lease.valid else { throw NativeFailure.expired }
        if let current = window, current.token == held.token {
            if restored == current.until { return current }
            if restored >= held.until && restored < current.until {
                // A concurrent renewal already moved the local deadline past what an earlier resume observed.
                return current
            }
        } else if restored == held.until {
            return held
        }
        guard let signedAt = renewalSignedAt ?? renewalInFlightSignedAt, window?.token == held.token,
              restored > held.until, restored.timeIntervalSince(now()) <= 660 else { throw NativeFailure.invalidRecord }
        guard held.lease.extend(until: restored, signedAt: signedAt) else { throw NativeFailure.expired }
        let renewed = Window(token: held.token, until: restored, lease: held.lease)
        window = renewed; renewalSignedAt = nil
        return renewed
    }
    public func verify(on connection: NativeHTTPConnection, sign: @escaping @Sendable (Data) async throws -> Data) async throws -> BodyLease {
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
    public func restore(on connection: NativeHTTPConnection, timeoutSeconds: Int64 = 15) async throws -> Bool {
        try installPrepared(prepare: await prepareRestore(on: connection, timeoutSeconds: timeoutSeconds), on: connection) != nil
    }
    /** A companion resumes the original receipt without changing which connection owns system confirmation. */
    func attachCompanion(on connection: NativeHTTPConnection) async throws -> BodyLease {
        guard let window, window.lease.valid else { throw NativeFailure.expired }
        let current = opening, expected = version
        let response = try await connection.request(.post, path: "/link/api/native/verification/resume",
            body: json(["appOpenId": current, "windowToken": window.token]))
        guard current == opening, expected == version, window.lease.valid else { throw NativeFailure.expired }
        if response.status == 403 { discardRejectedRecovery(); throw NativeFailure.expired }
        guard response.status == 200 else { throw NativeFailure.expired }
        return try adopt(resumedUntil(response), for: window).lease
    }
    func prepareRestore(on connection: NativeHTTPConnection, timeoutSeconds: Int64 = 15) async throws -> PreparedWindowRestore {
        // An ongoing system confirmation still owns its challenge connection; do not close it mid-signature.
        if let flight { _ = try? await flight.value }
        let current = opening, expected = version
        if let window, window.lease.valid {
            let response = try await connection.request(.post, path: "/link/api/native/verification/resume", body: json(["appOpenId": current, "windowToken": window.token]), timeoutSeconds: timeoutSeconds)
            guard current == opening, expected == version else { throw NativeFailure.expired }
            if response.status == 403 {
                version = UUID(); _ = authority.replace(); self.window = nil; windowConnection = nil
                return PreparedWindowRestore(opening: current, version: version, state: .none)
            }
            guard response.status == 200 else { throw NativeFailure.unavailable }
            guard window.lease.valid else { throw NativeFailure.expired }
            let restored = try adopt(resumedUntil(response), for: window)
            return PreparedWindowRestore(opening: current, version: expected, state: .existing(restored.token, restored.until))
        }
        if let proof {
            let response = try await connection.request(.post, path: "/link/api/native/verification/recover", body: json(["appOpenId": current, "proofReceipt": proof]), timeoutSeconds: timeoutSeconds)
            guard current == opening, expected == version else { throw NativeFailure.expired }
            if response.status == 403 {
                discardRejectedRecovery()
                return PreparedWindowRestore(opening: current, version: version, state: .none)
            }
            let value = try receipt(response)
            return PreparedWindowRestore(opening: current, version: expected, state: .recovered(value.token, value.until, proof))
        }
        return PreparedWindowRestore(opening: current, version: expected, state: .none)
    }
    func installPrepared(prepare: PreparedWindowRestore, on connection: NativeHTTPConnection) throws -> BodyLease? {
        guard opening == prepare.opening, version == prepare.version else { throw NativeFailure.expired }
        switch prepare.state {
        case let .existing(token, until):
            guard let window, window.token == token, window.until >= until, window.lease.valid else { throw NativeFailure.expired }
            windowConnection = ObjectIdentifier(connection); return window.lease
        case let .recovered(token, until, expectedProof):
            guard proof == expectedProof else { throw NativeFailure.expired }
            return accept((token, until), connection: connection)
        case .none:
            window = nil; windowConnection = nil; return nil
        }
    }
    private func verifyOnce(on connection: NativeHTTPConnection, opening current: String, sign: @escaping @Sendable (Data) async throws -> Data) async throws -> BodyLease {
        if let proof {
            if let result = try await recover(proof, on: connection, opening: current) { return result }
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
        let nowMs = now().timeIntervalSince1970 * 1000
        guard Set(challenge.keys).isSubset(of: ["nonce", "appOpenId", "expiresAt", "generation"]), let nonce = challenge["nonce"] as? String,
              challenge["appOpenId"] as? String == current, let deadline = challenge["expiresAt"] as? NSNumber,
              CFGetTypeID(deadline) == CFNumberGetTypeID(), deadline.doubleValue.rounded(.down) == deadline.doubleValue,
              deadline.doubleValue >= nowMs, deadline.doubleValue <= nowMs + 65_000 else { throw NativeFailure.invalidRecord }
        if let generation = challenge["generation"] {
            guard let value = generation as? NSNumber, CFGetTypeID(value) == CFNumberGetTypeID(),
                  value.doubleValue.rounded(.down) == value.doubleValue, value.doubleValue > 0,
                  value.doubleValue <= Double(LinkBytes.maximumInteger) else { throw NativeFailure.invalidRecord }
        }
        let statement = try NativeCrypto.verificationText(hostId: hostId, deviceId: deviceId, nonce: nonce, expiresAt: deadline.uint64Value, appOpenId: current)
        let signature = try await sign(Data(statement.utf8))
        guard current == opening, !Task.isCancelled else { throw NativeFailure.expired }
        let recovery = try "lnp1." + LinkBytes.base64url(NativeCrypto.recoverySecret(statement: statement, signature: signature))
        version = UUID(); proof = recovery; proofDeadline = ContinuousClock.now.advanced(by: .seconds(600))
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
        version = UUID(); _ = authority.replace(); window = nil; windowConnection = nil
        proof = nil; proofDeadline = nil; renewalSignedAt = nil; renewalInFlightSignedAt = nil
    }
    private func accept(_ value: (token: String, until: Date), connection: NativeHTTPConnection) -> BodyLease {
        version = UUID(); renewalSignedAt = nil; renewalInFlightSignedAt = nil
        let lease = BodyLease(authority: authority, id: authority.replace(), until: value.until, originalDeadline: proofDeadline, now: now)
        window = Window(token: value.token, until: value.until, lease: lease); windowConnection = ObjectIdentifier(connection)
        proof = nil; proofDeadline = nil
        return lease
    }
    private func receipt(_ response: NativeHTTPResponse) throws -> (token: String, until: Date) {
        guard response.status == 200 else { throw NativeFailure.expired }
        let value = try object(response.body)
        let currentNow = now()
        guard Set(value.keys) == Set(["windowToken", "verifiedUntil"]), let token = value["windowToken"] as? String,
              LinkBytes.matches(token, "lnw1\\.[A-Za-z0-9_-]{43}"), let text = value["verifiedUntil"] as? String,
              let until = ISO8601DateFormatter.latch.date(from: text), until > currentNow, until.timeIntervalSince(currentNow) <= 660 else { throw NativeFailure.invalidRecord }
        return (token, until)
    }
    private func resumedUntil(_ response: NativeHTTPResponse) throws -> Date {
        guard response.status == 200 else { throw NativeFailure.expired }
        let value = try object(response.body)
        guard Set(value.keys) == Set(["verifiedUntil"]), let text = value["verifiedUntil"] as? String,
              let until = ISO8601DateFormatter.latch.date(from: text), until > now() else { throw NativeFailure.invalidRecord }
        return until
    }
    private func errorCode(_ response: NativeHTTPResponse) -> String? {
        (try? object(response.body))?["error"] as? String
    }
    private func json(_ value: [String: String]) throws -> Data { try JSONSerialization.data(withJSONObject: value) }
    private func object(_ value: Data) throws -> [String: Any] {
        guard value.count <= 8192, let result = try JSONSerialization.jsonObject(with: value) as? [String: Any] else { throw NativeFailure.invalidRecord }; return result
    }
}
