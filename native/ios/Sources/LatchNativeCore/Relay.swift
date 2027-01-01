import CryptoKit
import Foundation
import Network
import Security

/** The relay uses the repository's binary, unfragmented WebSocket profile, below the inner platform TLS stack. */
public enum RelayWire {
    public struct Frame: Sendable { public let opcode: UInt8; public let payload: Data }
    public static func frame(opcode: UInt8, payload: Data, mask: Data) throws -> Data {
        guard [2, 8, 9, 10].contains(opcode), payload.count <= 65_536, opcode == 2 || payload.count <= 125,
              mask.count == 4 else { throw NativeFailure.invalidRecord }
        let extra = payload.count < 126 ? 0 : payload.count < 65_536 ? 2 : 8
        let headerSize = 2 + extra + 4
        var out = Data(count: headerSize + payload.count)
        let lengthBytes: Data? = extra == 2 ? try LinkBytes.integer(UInt64(payload.count), size: 2)
            : extra == 8 ? try LinkBytes.integer(UInt64(payload.count), size: 8) : nil
        out.withUnsafeMutableBytes { dest in
            guard let dst = dest.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            dst[0] = 0x80 | opcode
            if extra == 0 { dst[1] = 0x80 | UInt8(payload.count) }
            else if extra == 2 { dst[1] = 0xfe }
            else { dst[1] = 0xff }
            if let lengthBytes {
                lengthBytes.withUnsafeBytes { src in
                    if let p = src.baseAddress { memcpy(dst.advanced(by: 2), p, extra) }
                }
            }
            var m0: UInt8 = 0, m1: UInt8 = 0, m2: UInt8 = 0, m3: UInt8 = 0
            mask.withUnsafeBytes { src in
                guard let mp = src.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                m0 = mp[0]; m1 = mp[1]; m2 = mp[2]; m3 = mp[3]
                dst[2 + extra] = m0; dst[3 + extra] = m1; dst[4 + extra] = m2; dst[5 + extra] = m3
            }
            let bodyDst = dst.advanced(by: headerSize)
            payload.withUnsafeBytes { src in
                guard let sp = src.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                var i = 0
                let count = payload.count
                let alignedEnd = count & ~3
                while i < alignedEnd {
                    bodyDst[i] = sp[i] ^ m0
                    bodyDst[i + 1] = sp[i + 1] ^ m1
                    bodyDst[i + 2] = sp[i + 2] ^ m2
                    bodyDst[i + 3] = sp[i + 3] ^ m3
                    i += 4
                }
                while i < count {
                    let k: UInt8 = (i & 3) == 0 ? m0 : (i & 3) == 1 ? m1 : (i & 3) == 2 ? m2 : m3
                    bodyDst[i] = sp[i] ^ k
                    i += 1
                }
            }
        }
        return out
    }
    public struct Decoder: Sendable {
        private var pending = Data()
        private var offset = 0
        public init() {}
        public mutating func feed(_ data: Data) throws -> [Frame] {
            let unread = pending.count - offset
            guard data.count <= 65_550, unread + data.count <= 131_100 else { throw NativeFailure.invalidRecord }
            if offset > 0, (offset >= 65_536 || unread == 0) {
                if unread == 0 { pending.removeAll(keepingCapacity: true) }
                else { pending = Data(pending.dropFirst(offset)) }
                offset = 0
            }
            pending.append(data)
            var frames: [Frame] = []
            try pending.withUnsafeBytes { raw in
                guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
                let total = raw.count
                while total - offset >= 2 {
                    let head = base[offset], second = base[offset + 1], opcode = head & 0x0f
                    guard head & 0xf0 == 0x80, [2, 8, 9, 10].contains(opcode), second & 0x80 == 0 else { throw NativeFailure.invalidRecord }
                    let code = second & 0x7f, extra = code == 127 ? 8 : code == 126 ? 2 : 0
                    guard total - offset >= 2 + extra else { break }
                    var length = UInt64(code)
                    if extra == 2 {
                        length = (UInt64(base[offset + 2]) << 8) | UInt64(base[offset + 3])
                    } else if extra == 8 {
                        var value: UInt64 = 0
                        for i in 0..<8 { value = (value << 8) | UInt64(base[offset + 2 + i]) }
                        length = value
                    }
                    guard length <= 65_536, code != 126 || length >= 126, code != 127 || length >= 65_536,
                          opcode == 2 || length <= 125 else { throw NativeFailure.invalidRecord }
                    let payloadStart = offset + 2 + extra
                    let end = payloadStart + Int(length)
                    guard total >= end else { break }
                    guard opcode != 8 || length != 1, frames.count < 256 else { throw NativeFailure.invalidRecord }
                    frames.append(Frame(opcode: opcode, payload: Data(bytes: base.advanced(by: payloadStart), count: Int(length))))
                    offset = end
                }
            }
            let remaining = pending.count - offset
            if remaining == 0 {
                pending.removeAll(keepingCapacity: true)
                offset = 0
            } else if offset >= 65_536 {
                pending = Data(pending.dropFirst(offset))
                offset = 0
            }
            guard remaining <= 65_550 else { throw NativeFailure.invalidRecord }
            return frames
        }
    }
}

/**
 * Verifies that a single X.509 certificate is genuinely self-signed (`issuer == subject`, matching inner/outer
 * `AlgorithmIdentifier`, cryptographic signature over `tbsCertificate` under its own public key) and matches the
 * pinned 256-bit SPKI SHA-256 digest before `SecTrust` is allowed to treat it as a sole anchor.
 */
public enum NativeSelfSignedTLS {
    private static let ecdsaSha256Alg = Data([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
    private static let ecdsaSha384Alg = Data([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03])
    private static let rsaSha256Alg = Data([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x05, 0x00])

    public static func verify(_ certificate: SecCertificate, expectedSpkiHash: Data) -> Bool {
        let der = SecCertificateCopyData(certificate) as Data
        let bytes = [UInt8](der)
        guard expectedSpkiHash.count == 32, !bytes.isEmpty, bytes.count <= 16_384 else { return false }
        func element(_ start: Int, limit: Int) -> (tag: UInt8, raw: Range<Int>, body: Range<Int>, end: Int)? {
            guard start >= 0, start + 2 <= limit, limit <= bytes.count else { return nil }
            var at = start + 2, count = Int(bytes[start + 1])
            if count & 0x80 != 0 {
                let width = count & 0x7f
                guard (1...3).contains(width), at + width <= limit, bytes[at] != 0 else { return nil }
                count = 0
                for byte in bytes[at..<(at + width)] { count = count * 256 + Int(byte) }
                guard count >= 128 else { return nil }
                at += width
            }
            guard count <= limit - at else { return nil }
            let end = at + count
            return (bytes[start], start..<end, at..<end, end)
        }
        guard let outer = element(0, limit: bytes.count), outer.tag == 0x30, outer.end == bytes.count,
              let tbs = element(outer.body.lowerBound, limit: outer.body.upperBound), tbs.tag == 0x30,
              let outerAlg = element(tbs.end, limit: outer.body.upperBound), outerAlg.tag == 0x30,
              let sigBits = element(outerAlg.end, limit: outer.body.upperBound), sigBits.tag == 0x03,
              sigBits.end == outer.body.upperBound,
              sigBits.body.count >= 2, bytes[sigBits.body.lowerBound] == 0 else { return false }
        var cursor = tbs.body.lowerBound
        if cursor < tbs.body.upperBound, bytes[cursor] == 0xa0 {
            guard let version = element(cursor, limit: tbs.body.upperBound) else { return false }
            cursor = version.end
        }
        guard let serial = element(cursor, limit: tbs.body.upperBound), serial.tag == 0x02,
              let innerAlg = element(serial.end, limit: tbs.body.upperBound), innerAlg.tag == 0x30,
              let issuer = element(innerAlg.end, limit: tbs.body.upperBound), issuer.tag == 0x30, !issuer.body.isEmpty,
              let validity = element(issuer.end, limit: tbs.body.upperBound), validity.tag == 0x30,
              let subject = element(validity.end, limit: tbs.body.upperBound), subject.tag == 0x30, !subject.body.isEmpty,
              let spki = element(subject.end, limit: tbs.body.upperBound), spki.tag == 0x30, spki.raw.count <= 8_192 else { return false }
        let algData = Data(bytes[outerAlg.raw])
        guard algData == Data(bytes[innerAlg.raw]),
              Data(bytes[issuer.raw]) == Data(bytes[subject.raw]),
              LinkBytes.equal(LinkBytes.hash(Data(bytes[spki.raw])), expectedSpkiHash) else { return false }
        let secAlg: SecKeyAlgorithm
        if algData == ecdsaSha256Alg {
            secAlg = .ecdsaSignatureMessageX962SHA256
        } else if algData == ecdsaSha384Alg {
            secAlg = .ecdsaSignatureMessageX962SHA384
        } else if algData == rsaSha256Alg {
            secAlg = .rsaSignatureMessagePKCS1v15SHA256
        } else {
            return false
        }
        guard let publicKey = SecCertificateCopyKey(certificate),
              SecKeyIsAlgorithmSupported(publicKey, .verify, secAlg) else { return false }
        let tbsData = Data(bytes[tbs.raw])
        let sigData = Data(bytes[(sigBits.body.lowerBound + 1)..<sigBits.body.upperBound])
        return SecKeyVerifySignature(publicKey, secAlg, tbsData as CFData, sigData as CFData, nil)
    }
}

/** Extract the exact DER SubjectPublicKeyInfo after Security.framework has parsed and validated the certificate. */
private func certificateSPKI(_ der: Data) throws -> Data {
    let bytes = [UInt8](der)
    guard bytes.count <= 65_536 else { throw NativeFailure.invalidRecord }
    func element(_ start: Int, limit: Int) throws -> (tag: UInt8, body: Range<Int>, end: Int) {
        guard start >= 0, start + 2 <= limit, limit <= bytes.count else { throw NativeFailure.invalidRecord }
        var at = start + 2, count = Int(bytes[start + 1])
        if count & 0x80 != 0 {
            let width = count & 0x7f
            guard (1...3).contains(width), at + width <= limit, bytes[at] != 0 else { throw NativeFailure.invalidRecord }
            count = 0
            for byte in bytes[at..<(at + width)] { count = count * 256 + Int(byte) }
            guard count >= 128 else { throw NativeFailure.invalidRecord }; at += width
        }
        guard count <= limit - at else { throw NativeFailure.invalidRecord }
        return (bytes[start], at..<(at + count), at + count)
    }
    let certificate = try element(0, limit: bytes.count)
    guard certificate.tag == 0x30, certificate.end == bytes.count else { throw NativeFailure.invalidRecord }
    let tbs = try element(certificate.body.lowerBound, limit: certificate.body.upperBound)
    guard tbs.tag == 0x30 else { throw NativeFailure.invalidRecord }
    var at = tbs.body.lowerBound
    if bytes[at] == 0xa0 { at = try element(at, limit: tbs.body.upperBound).end }
    for _ in 0..<5 { at = try element(at, limit: tbs.body.upperBound).end }
    let spki = try element(at, limit: tbs.body.upperBound)
    guard spki.tag == 0x30, spki.end - at <= 8192 else { throw NativeFailure.invalidRecord }
    return Data(bytes[at..<spki.end])
}

private final class RelaySetup: @unchecked Sendable {
    let endpoint: NativeRelayAddress
    let admission: NativeRelayPass
    let deadline: NativeRelayHandshakeDeadline
    let state: HandshakeState
    let paddingMode: NativePaddingMode
    /** The origin this connection dials: the node's URL or, on an edge node, one of its further origins. */
    let origin: URL
    let key: String
    let outerSlot: RelayOuterSlot?
    /** Edge kind: this connection's nonce, signed back by the node with its relay key. */
    let clientNonce: Data
    /** Edge kind: the origins of one node race only up to the signature check; one winner then sends the proof. */
    let race: NativeEdgeRace?
    init(endpoint: NativeRelayAddress, admission: NativeRelayPass, origin: URL, race: NativeEdgeRace?, deadline: NativeRelayHandshakeDeadline, state: HandshakeState, paddingMode: NativePaddingMode) throws {
        self.deadline = deadline
        self.state = state
        self.paddingMode = paddingMode
        self.endpoint = endpoint; self.admission = admission; self.origin = origin; self.race = race
        outerSlot = try endpoint.profile == .outerPadV2 ? RelayOuterSlot() : nil
        key = try LinkBytes.random(16).base64EncodedString()
        clientNonce = try LinkBytes.random(32)
    }
    var path: String { endpoint.edge.map { "/v1/c/\($0.shard)" } ?? "/v1/c" }
}

/** The edge kind's challenge text (link-wire relay-identity.ts `edgeChallengeInput`), for the client role. */
public enum NativeEdgeChallenge {
    public static func input(relayId: Data, clientNonce: Data, relayNonce: Data, timeMs: UInt64, requiresToken: Bool) throws -> Data {
        try Data("latch-relay-edge-challenge-v1\0".utf8) + LinkBytes.fixed(relayId, 16) + Data([3]) + LinkBytes.fixed(clientNonce, 32)
            + LinkBytes.fixed(relayNonce, 32) + LinkBytes.integer(timeMs, size: 8) + Data([requiresToken ? 1 : 0])
    }
    public static func verify(relayKey: Data, relayId: Data, clientNonce: Data, relayNonce: Data, timeMs: UInt64, requiresToken: Bool, signature: Data) -> Bool {
        guard let key = try? Curve25519.Signing.PublicKey(rawRepresentation: relayKey), signature.count == 64,
              let text = try? input(relayId: relayId, clientNonce: clientNonce, relayNonce: relayNonce, timeMs: timeMs, requiresToken: requiresToken) else { return false }
        return key.isValidSignature(signature, for: text)
    }
}

private final class RelayFramer: NWProtocolFramerImplementation {
    static let label = "Latch blind relay"
    static let definition = NWProtocolFramer.Definition(implementation: RelayFramer.self)
    private enum Phase { case upgrade, challenge, admitted, spliced, ready }
    private let setup: RelaySetup?
    private var phase = Phase.upgrade
    private var header = Data()
    private var decoder = RelayWire.Decoder()
    private var drainScheduled = false
    private var outer: NativeRelayOuterPadding?
    private var outerStart: ContinuousClock.Instant?
    private var upgradeSentAt: ContinuousClock.Instant?
    private var stopped = false
    /** Edge kind: this origin holds the node's claim; the connection's end releases it (`NativeEdgeOrigins.race`). */
    private var claimed = false
    required init(framer: NWProtocolFramer.Instance) { setup = framer.options["latch.relay"] as? RelaySetup }
    func start(framer: NWProtocolFramer.Instance) -> NWProtocolFramer.StartResult {
        guard let setup, let host = setup.origin.host else { framer.markFailed(error: .posix(.EAUTH)); return .willMarkReady }
        let authority = host + (setup.origin.port.map { ":\($0)" } ?? "")
        let protocolName = setup.endpoint.profile == .outerPadV2 ? "latch-relay.2" : "latch-relay.1"
        let coverHeader = (setup.endpoint.profile == .outerPadV2 && setup.paddingMode == .adaptive) ? "X-Latch-Cover: adaptive\r\n" : ""
        let request = "GET \(setup.path) HTTP/1.1\r\nHost: \(authority)\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: \(setup.key)\r\nSec-WebSocket-Protocol: \(protocolName)\r\n\(coverHeader)\r\n"
        // Anchor outer-padding cover to when the HTTP Upgrade enters the wire so asymmetric/high RTT cancels out
        // against the relay's socket.opened deadline (final PAD arrives at socket.opened + 3000 ms).
        upgradeSentAt = .now
        do { try write(Data(request.utf8), framer: framer) }
        catch { framer.markFailed(error: .posix(.ECANCELED)); return .willMarkReady }
        setup.deadline.advanced()
        return .willMarkReady
    }
    private func write(_ bytes: Data, framer: NWProtocolFramer.Instance) throws {
        if let race = setup?.race {
            guard race.whileActive({ framer.writeOutput(data: bytes) }) else { throw CancellationError() }
        } else { framer.writeOutput(data: bytes) }
    }
    private func send(_ payload: Data, opcode: UInt8 = 2, framer: NWProtocolFramer.Instance) throws {
        guard !stopped else { throw NativeFailure.unavailable }
        let frame = try RelayWire.frame(opcode: opcode, payload: payload, mask: LinkBytes.random(4))
        if outer != nil {
            try outer!.enqueue(frame)
            if elapsedMs >= NativeRelayOuterPadding.durationMs {
                while let batch = try outer!.batch(elapsedMs: NativeRelayOuterPadding.durationMs + 1) { try write(batch, framer: framer) }
                outer = nil
                setup?.outerSlot?.release()
            }
        } else { try write(frame, framer: framer) }
    }
    private var elapsedMs: UInt64 {
        guard let outerStart else { return 0 }
        let duration = outerStart.duration(to: .now).components
        return UInt64(max(0, duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000))
    }
    private func schedule(framer: NWProtocolFramer.Instance) {
        guard !stopped else { return }
        if outer != nil, elapsedMs < NativeRelayOuterPadding.durationMs {
            framer.scheduleWakeup(wakeupTime: .milliseconds(NativeRelayOuterPadding.tickMs - elapsedMs % NativeRelayOuterPadding.tickMs))
        } else if phase == .spliced {
            framer.scheduleWakeup(wakeupTime: .milliseconds(20))
        } else { framer.scheduleWakeup(wakeupTime: .forever) }
    }
    func handleInput(framer: NWProtocolFramer.Instance) -> Int {
        // Input notifications are edge triggered. A partial WebSocket frame may have more TLS records already buffered.
        for _ in 0..<64 {
            var failed = false, consumed = 0
            let available = framer.parseInput(minimumIncompleteLength: 1, maximumLength: 65_550) { bytes, complete in
                guard let bytes, !bytes.isEmpty else {
                    if complete { failed = true; framer.markFailed(error: .posix(.ECONNRESET)) }
                    return 0
                }
                do { try input(Data(bytes), framer: framer); consumed = bytes.count }
                catch { failed = true; framer.markFailed(error: .posix(.EAUTH)) }
                return bytes.count
            }
            if failed { return 0 }
            if !available || consumed == 0 { return 1 }
        }
        if !drainScheduled {
            drainScheduled = true
            framer.async { [self] in drainScheduled = false; _ = handleInput(framer: framer) }
        }
        return 1
    }
    private func input(_ data: Data, framer: NWProtocolFramer.Instance) throws {
        guard let setup else { throw NativeFailure.invalidRecord }
        var remaining = data
        if phase == .upgrade {
            header.append(data)
            if let end = header.range(of: Data("\r\n\r\n".utf8)) {
                guard end.upperBound <= 16_384, let text = String(data: header[..<end.lowerBound], encoding: .ascii) else { throw NativeFailure.invalidRecord }
                let lines = text.components(separatedBy: "\r\n")
                guard let first = lines.first, first.hasPrefix("HTTP/1.1 101 "), lines.count <= 65 else { throw NativeFailure.invalidRecord }
                var fields: [String: String] = [:]
                for line in lines.dropFirst() {
                    guard let colon = line.firstIndex(of: ":"), line.utf8.allSatisfy({ $0 >= 32 && $0 < 127 }) else { throw NativeFailure.invalidRecord }
                    let name = line[..<colon].lowercased(), value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                    guard LinkBytes.matches(name, "[a-z0-9-]+"), fields[name] == nil else { throw NativeFailure.invalidRecord }
                    fields[name] = value
                }
                let expected = Data(Insecure.SHA1.hash(data: Data((setup.key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
                let protocolName = setup.endpoint.profile == .outerPadV2 ? "latch-relay.2" : "latch-relay.1"
                guard fields["sec-websocket-accept"] == expected, fields["sec-websocket-protocol"] == protocolName,
                    fields["upgrade"]?.lowercased() == "websocket", fields["sec-websocket-extensions"] == nil,
                    fields["connection"]?.lowercased().split(separator: ",").map({ $0.trimmingCharacters(in: .whitespaces) }).contains("upgrade") == true else { throw NativeFailure.identityMismatch }
                remaining = Data(header[end.upperBound...]); header.removeAll(keepingCapacity: false)
                phase = .challenge; setup.deadline.advanced()
                if setup.endpoint.profile == .outerPadV2 {
                    if setup.paddingMode == .adaptive, fields["x-latch-cover"] == "adaptive" {
                        setup.state.markOuterCoverSkipped()
                        setup.outerSlot?.release()
                    } else {
                        outer = NativeRelayOuterPadding()
                        outerStart = upgradeSentAt ?? .now
                        schedule(framer: framer)
                    }
                }
                // Edge: EDGE-HELLO with this connection's nonce; self-hosted: the frozen HELLO.
                try send(setup.endpoint.edge == nil ? Data([0x20, 1]) : Data([0x27]) + setup.clientNonce, framer: framer)
            } else {
                guard header.count <= 16_384 else { throw NativeFailure.invalidRecord }; return
            }
        }
        for frame in try decoder.feed(remaining) {
            if frame.opcode == 9 { try send(frame.payload, opcode: 10, framer: framer); continue }
            if frame.opcode == 10 { continue }
            guard frame.opcode == 2 else { throw NativeFailure.unavailable }
            if frame.payload.first == 1 {
                guard setup.endpoint.profile == .outerPadV2, frame.payload.count <= 16_385 else { throw NativeFailure.invalidRecord }
                continue
            }
            switch phase {
            case .challenge:
                var reader = try LinkReader(frame.payload)
                let edge = setup.endpoint.edge
                guard try reader.integer(1) == (edge == nil ? 0x40 : 0x46), LinkBytes.equal(try reader.take(16), setup.endpoint.relayId) else { throw NativeFailure.identityMismatch }
                let relayNonce = try reader.take(32)
                let relayTime = try reader.integer(8), needsToken = try reader.integer(1)
                let signature = try edge == nil ? Data() : reader.take(64)
                try reader.done()
                // Edge: nothing that depends on the node is sent before its relay-key signature over our nonce verifies.
                if let edge {
                    guard needsToken == 0, NativeEdgeChallenge.verify(relayKey: edge.relayKey, relayId: setup.endpoint.relayId, clientNonce: setup.clientNonce,
                        relayNonce: relayNonce, timeMs: relayTime, requiresToken: false, signature: signature) else { throw NativeFailure.identityMismatch }
                }
                let now = Date().timeIntervalSince1970 * 1000, pass = try AdmissionPass.decode(setup.admission.bytes)
                guard needsToken <= 1, abs(Double(relayTime) - now) <= 86_400_000,
                      now / 1000 >= Double(pass.notBefore), now / 1000 <= Double(pass.notAfter) else { throw NativeFailure.expired }
                if edge != nil {
                    // Check again after signing. The batch write also checks cancellation before sending anything.
                    let admit = try Data([0x11]) + setup.admission.boundAdmission(timeMs: relayTime, nonce: LinkBytes.random(16), relayNonce: relayNonce)
                    if let race = setup.race {
                        guard race.claim(origin: setup.origin) else { throw NativeFailure.unavailable }
                        claimed = true
                    }
                    try send(admit, framer: framer)
                } else {
                    try send(Data([0x10]) + setup.admission.admission(timeMs: relayTime, nonce: LinkBytes.random(16)), framer: framer)
                }
                phase = .admitted; setup.deadline.advanced()
            case .admitted:
                guard frame.payload == Data([0x60]) else { throw NativeFailure.unavailable }
                phase = .spliced; setup.deadline.advanced(); schedule(framer: framer)
            case .spliced:
                let pass = try AdmissionPass.decode(setup.admission.bytes)
                guard frame.payload.count == 25, frame.payload.first == 0x51,
                      LinkBytes.equal(Data(frame.payload.suffix(16)), pass.tag) else { throw NativeFailure.identityMismatch }
                setup.race?.spliced(origin: setup.origin)
                setup.deadline.advanced(); phase = .ready; framer.markReady(); schedule(framer: framer)
            case .ready:
                guard frame.payload.first == 0, frame.payload.count <= 16_385 else { throw NativeFailure.invalidRecord }
                if frame.payload.count > 1 { framer.deliverInput(data: Data(frame.payload.dropFirst()), message: .init(instance: framer), isComplete: false) }
            case .upgrade: throw NativeFailure.invalidRecord
            }
        }
    }
    func handleOutput(framer: NWProtocolFramer.Instance, message: NWProtocolFramer.Message, messageLength: Int, isComplete: Bool) {
        guard phase == .ready else { framer.markFailed(error: .posix(.EAUTH)); return }
        var left = messageLength
        while left > 0 {
            var count = 0
            _ = framer.parseOutput(minimumIncompleteLength: 1, maximumLength: min(left, 16_384)) { bytes, _ in
                guard let bytes, !bytes.isEmpty else { return 0 }
                do { try send(Data([0]) + Data(bytes), framer: framer); count = bytes.count }
                catch { framer.markFailed(error: .posix(.EAUTH)) }
                return count
            }
            guard count > 0 else { framer.markFailed(error: .posix(.ECONNRESET)); return }
            left -= count
        }
    }
    func wakeup(framer: NWProtocolFramer.Instance) {
        guard !stopped else { return }
        do {
            if outer != nil {
                if let batch = try outer!.batch(elapsedMs: elapsedMs) { try write(batch, framer: framer) }
                if elapsedMs >= NativeRelayOuterPadding.durationMs {
                    while let batch = try outer!.batch(elapsedMs: NativeRelayOuterPadding.durationMs + 1) { try write(batch, framer: framer) }
                    outer = nil
                    setup?.outerSlot?.release()
                }
                if phase == .spliced { _ = handleInput(framer: framer) }
                schedule(framer: framer); return
            }
            if phase == .spliced {
                _ = handleInput(framer: framer)
                schedule(framer: framer)
                return
            }
            framer.scheduleWakeup(wakeupTime: .forever)
        }
        catch { framer.markFailed(error: .posix(.EAUTH)) }
    }
    func stop(framer: NWProtocolFramer.Instance) -> Bool { stopped = true; outer?.clear(); outer = nil; setup?.outerSlot?.release(); return true }
    func cleanup(framer: NWProtocolFramer.Instance) {
        stopped = true; outer?.clear(); outer = nil; setup?.outerSlot?.release()
        // The connection is gone: an unfinished race may let another origin of the node try.
        if claimed, let setup { setup.race?.release(origin: setup.origin) }
    }
}

extension NativeHTTPConnection {
    public static func relay(target: NativeDirectoryTarget, admission: NativeRelayPass, rootSpki: Data, knockKey: Data,
        identity: PlatformIdentity? = nil, trustAnchor: Data? = nil) async throws -> NativeHTTPConnection {
        let address = try NativeDirectoryFetch.checkedAddress(target.address)
        guard target.endpoint.edge == nil else { throw NativeFailure.invalidRecord }
        return try await relay(endpoint: target.endpoint, origin: target.endpoint.url, admission: admission, rootSpki: rootSpki, knockKey: knockKey,
            identity: identity, trustAnchor: trustAnchor, dialAddress: address)
    }
    /**
     * Self-hosted: the one pinned URL. Edge: every origin of the node races, staggered by 250 ms, the last good one first;
     * the first whose relay-key signature verifies wins and the others are closed. The hostname never decides the node.
     */
    public static func relay(endpoint: NativeRelayAddress, admission: NativeRelayPass, rootSpki: Data, knockKey: Data,
        identity: PlatformIdentity? = nil, trustAnchor: Data? = nil) async throws -> NativeHTTPConnection {
        try Task.checkCancellation()
        guard endpoint.edge != nil else {
            return try await relay(endpoint: endpoint, origin: endpoint.url, admission: admission, rootSpki: rootSpki, knockKey: knockKey, identity: identity, trustAnchor: trustAnchor, dialAddress: nil)
        }
        guard NativeRelayOrder.edgeAvailable else { throw NativeFailure.unavailable }
        let origins = NativeEdgeOrigins.ordered(endpoint)
        guard let (winner, origin) = await NativeEdgeOrigins.race(origins, attempt: { origin, race in
            try await relay(endpoint: endpoint, origin: origin, admission: admission, rootSpki: rootSpki, knockKey: knockKey,
                identity: identity, trustAnchor: trustAnchor, dialAddress: nil, race: race)
        }, close: { await $0.close() }) else {
            try Task.checkCancellation()
            throw NativeFailure.unavailable
        }
        guard !Task.isCancelled else { await winner.close(); throw CancellationError() }
        NativeEdgeOrigins.remember(endpoint, origin: origin)
        return winner
    }
    private static let relayVerifyQueue = DispatchQueue(label: "app.latch.relay.tls-verify", qos: .userInitiated, attributes: .concurrent)
    private static func relay(endpoint: NativeRelayAddress, origin: URL, admission: NativeRelayPass, rootSpki: Data, knockKey: Data,
        identity: PlatformIdentity?, trustAnchor: Data?, dialAddress: String?, race: NativeEdgeRace? = nil) async throws -> NativeHTTPConnection {
        try Task.checkCancellation()
        _ = try AddressBookCodec.relayURL(origin.absoluteString)
        guard let hostname = origin.host, endpoint.spkiHash.count == 32, endpoint.relayId.count == 16,
              LinkBytes.equal(try AdmissionPass.decode(admission.bytes).relayId, endpoint.relayId) else { throw NativeFailure.invalidRecord }
        let host = hostname.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), outer = NWProtocolTLS.Options()
        let security = outer.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(security, .TLSv13)
        sec_protocol_options_set_max_tls_protocol_version(security, .TLSv13)
        if !AddressBookCodec.isIP(host) { sec_protocol_options_set_tls_server_name(security, host) }
        sec_protocol_options_add_tls_application_protocol(security, "http/1.1")
        sec_protocol_options_set_tls_tickets_enabled(security, false)
        sec_protocol_options_set_tls_resumption_enabled(security, false)
        sec_protocol_options_set_tls_false_start_enabled(security, false)
        sec_protocol_options_set_verify_block(security, { metadata, trust, complete in
            let actual = sec_trust_copy_ref(trust).takeRetainedValue()
            guard SecTrustSetPolicies(actual, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
                  SecTrustSetNetworkFetchAllowed(actual, false) == errSecSuccess else { complete(false); return }
            if let trustAnchor {
                guard let certificate = SecCertificateCreateWithData(nil, trustAnchor as CFData),
                      SecTrustSetAnchorCertificates(actual, [certificate] as CFArray) == errSecSuccess,
                      SecTrustSetAnchorCertificatesOnly(actual, true) == errSecSuccess else { complete(false); return }
            }
            var trusted = SecTrustEvaluateWithError(actual, nil)
            // Self-hosted SPKI-pinned servers without a public CA (e.g. bare IP): anchor at the sole presented
            // certificate only after explicitly verifying its self-signature and pinned 256-bit SPKI, then re-run full
            // SSL policy evaluation (validity window and IP/DNS SAN). Edge nodes always require WebPKI.
            if !trusted, trustAnchor == nil, endpoint.edge == nil,
               let candidates = SecTrustCopyCertificateChain(actual) as? [SecCertificate],
               candidates.count == 1, let selfSigned = candidates.first,
               NativeSelfSignedTLS.verify(selfSigned, expectedSpkiHash: endpoint.spkiHash),
               SecTrustSetAnchorCertificates(actual, [selfSigned] as CFArray) == errSecSuccess,
               SecTrustSetAnchorCertificatesOnly(actual, true) == errSecSuccess {
                trusted = SecTrustEvaluateWithError(actual, nil)
            }
            guard trusted, let chain = SecTrustCopyCertificateChain(actual) as? [SecCertificate],
                  let leaf = chain.first,
                  endpoint.edge != nil || (try? certificateSPKI(SecCertificateCopyData(leaf) as Data)).map({ LinkBytes.equal(LinkBytes.hash($0), endpoint.spkiHash) }) == true,
                  sec_protocol_metadata_get_negotiated_tls_protocol_version(metadata) == .TLSv13,
                  let selected = sec_protocol_metadata_get_negotiated_protocol(metadata), String(cString: selected) == "http/1.1" else { complete(false); return }
            complete(true)
        }, Self.relayVerifyQueue)
        let binding: LinkBinding = try endpoint.profile == .outerPadV2 ? .relayPaddedV2(id: endpoint.relayId, route: admission.routeId()) : .relay(id: endpoint.relayId, route: admission.routeId())
        let deadline = NativeRelayHandshakeDeadline()
        let state = try HandshakeState(root: rootSpki, knockKey: knockKey, binding: binding, relayDeadline: deadline)
        let inner = try NativeTLS.options(state: state, identity: identity)
        let knock = NWProtocolFramer.Options(definition: KnockFramer.definition); knock["latch.state"] = state
        let relay = NWProtocolFramer.Options(definition: RelayFramer.definition); relay["latch.relay"] = try RelaySetup(endpoint: endpoint, admission: admission, origin: origin, race: race, deadline: deadline, state: state, paddingMode: defaultPaddingMode)
        let tcp = NWProtocolTCP.Options(); tcp.noDelay = true; tcp.connectionTimeout = 8
        // Mobile carrier NAT mappings often drop idle TCP flows after 30-45 s; keep them warm.
        tcp.enableKeepalive = true; tcp.keepaliveIdle = 30; tcp.keepaliveInterval = 10; tcp.keepaliveCount = 3
        let parameters = NWParameters(tls: outer, tcp: tcp)
        parameters.defaultProtocolStack.applicationProtocols.insert(contentsOf: [inner, knock, relay], at: 0)
        parameters.includePeerToPeer = false
        let connection = NWConnection(host: NWEndpoint.Host(dialAddress ?? host), port: NWEndpoint.Port(rawValue: UInt16(origin.port ?? 443))!, using: parameters)
        return try await establish(connection, state: state, pathProbe: identity != nil)
    }
}

/** The origin of each edge node that last passed the identity check, tried first next time (in memory, at most 64). */
public enum NativeEdgeOrigins {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var lastGood: [Data: URL] = [:]
    public static func ordered(_ endpoint: NativeRelayAddress) -> [URL] {
        let urls = Array(endpoint.urls.prefix(4))
        lock.lock(); let remembered = lastGood[endpoint.relayId]; lock.unlock()
        guard let remembered, let index = urls.firstIndex(of: remembered), index > 0 else { return urls }
        return [remembered] + urls.enumerated().filter { $0.offset != index }.map(\.element)
    }
    static func remember(_ endpoint: NativeRelayAddress, origin: URL?) {
        guard let origin else { return }
        lock.lock(); defer { lock.unlock() }
        if lastGood.count >= 64, lastGood[endpoint.relayId] == nil { lastGood.removeAll() }
        lastGood[endpoint.relayId] = origin
    }
}

/**
 * The first origin of an edge node to pass the signature check claims the node and alone sends the admission proof.
 * With alternative origins, release a claimant that stalls on admission or on splice. Once joined to the Host,
 * the inner handshake has its own step and total deadlines; the node remains claimed until success or disconnect.
 */
public final class NativeEdgeRace: @unchecked Sendable {
    private let lock = NSLock()
    private let claimTimeout: Duration
    private var holder: URL?
    private var claimedAt: ContinuousClock.Instant?
    private var finished = false
    private var cancelled = false
    private var refused = Set<URL>()
    private var waiters: [(origin: URL, resume: CheckedContinuation<Bool, Never>)] = []
    public init(claimTimeout: Duration = .seconds(4)) { self.claimTimeout = claimTimeout }
    public func claim(origin: URL) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if cancelled || finished { return false }
        guard holder == nil else { refused.insert(origin); return false }
        holder = origin; claimedAt = .now; return true
    }
    package func spliced(origin: URL) {
        lock.lock(); defer { lock.unlock() }
        if holder == origin { claimedAt = nil }
    }
    func claimLapsed(origin: URL) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !finished, !cancelled, holder == origin, let claimedAt else { return false }
        return claimedAt.duration(to: .now) >= claimTimeout
    }
    /** The holder's connection ended before the race chose it: origins refused meanwhile may try again. */
    public func release(origin: URL) {
        lock.lock()
        guard holder == origin, !finished else { lock.unlock(); return }
        holder = nil; claimedAt = nil
        let ready = waiters; waiters.removeAll()
        lock.unlock()
        for waiter in ready { waiter.resume.resume(returning: true) }
    }
    /** Whether `origin`, refused while another held the claim, should dial again: after a release, never after a winner. */
    func retryAfterRelease(origin: URL) async -> Bool {
        await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            lock.lock()
            guard !cancelled, !finished, refused.remove(origin) != nil else { lock.unlock(); continuation.resume(returning: false); return }
            if holder == nil { lock.unlock(); continuation.resume(returning: true); return }
            waiters.append((origin, continuation))
            lock.unlock()
        }
    }
    func whileActive(_ operation: () -> Void) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !cancelled else { return false }
        operation(); return true
    }
    func finish() { end(cancel: false) }
    func cancel() { end(cancel: true) }
    private func end(cancel: Bool) {
        lock.lock()
        if cancel { cancelled = true } else { finished = true }
        let waiting = waiters; waiters.removeAll()
        lock.unlock()
        for waiter in waiting { waiter.resume.resume(returning: false) }
    }
}

extension NativeEdgeOrigins {
    /**
     * The first success cancels the other attempts. Wait for the cancelled transports and any late successes to close.
     */
    public static func race<T: Sendable>(_ origins: [URL], stagger: Duration = .milliseconds(250), claimTimeout: Duration = .seconds(4),
        attempt: @escaping @Sendable (URL, NativeEdgeRace) async throws -> T,
        close: @escaping @Sendable (T) async -> Void) async -> (T, URL)? {
        guard !origins.isEmpty else { return nil }
        let race = NativeEdgeRace(claimTimeout: claimTimeout), watched = origins.count > 1
        /** One attempt; with other origins to fall back on, cancelled if its claim lapses (late successes are closed). */
        @Sendable func run(_ origin: URL) async -> (T, URL)? {
            await withTaskGroup(of: Optional<(T, URL)?>.self) { inner in
                inner.addTask {
                    do { return .some((try await attempt(origin, race), origin)) } catch { return .some(nil) }
                }
                if watched {
                    inner.addTask {
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .milliseconds(100))
                            if race.claimLapsed(origin: origin) { return .none }
                        }
                        return .none
                    }
                }
                var outcome: (T, URL)?, decided = false
                while let next = await inner.next() {
                    if !decided {
                        decided = true
                        inner.cancelAll()
                        if case .some(let result) = next { outcome = result } else { race.release(origin: origin) }
                    } else if case .some(.some(let late)) = next { await close(late.0) }
                }
                return outcome
            }
        }
        let result = await withTaskCancellationHandler {
            await withTaskGroup(of: (T, URL)?.self) { group in
                for (index, origin) in origins.enumerated() {
                    group.addTask {
                        do {
                            if index > 0 { try await Task.sleep(for: stagger * index) }
                            // A second dial only when this origin was refused while a claimant held the node and that
                            // claimant's connection ended before winning.
                            for round in 0..<2 {
                                try Task.checkCancellation()
                                if let won = await run(origin) { return won }
                                guard round == 0, await race.retryAfterRelease(origin: origin) else { return nil }
                            }
                            return nil
                        } catch { return nil }
                    }
                }
                var winner: (T, URL)?
                while let next = await group.next() {
                    guard let result = next else { continue }
                    if winner == nil, !Task.isCancelled {
                        winner = result
                        race.finish()
                        group.cancelAll()
                    } else { await close(result.0) }
                }
                return winner
            }
        } onCancel: { race.cancel() }
        if Task.isCancelled, let result {
            await close(result.0)
            return nil
        }
        return result
    }
}
