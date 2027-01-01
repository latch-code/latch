import Compression
import Foundation
import Network
import NIOCore
import NIOHTTP1
import NIOHTTP2
import NIOTransportServices

public struct NativeHTTPResponse: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data
}
public enum NativeHTTPMethod: String, Sendable { case get = "GET", post = "POST", put = "PUT", patch = "PATCH", delete = "DELETE", head = "HEAD" }

/** NIOTS must close its channel before NWConnection emits cancelled. */
private final class NativeConnectionCancellation: @unchecked Sendable {
    private let lock = NSLock()
    private var channel: (any Channel)?
    private var cancelled = false
    func bind(_ channel: any Channel) {
        lock.lock(); self.channel = channel; let close = cancelled; lock.unlock()
        if close { channel.close(promise: nil) }
    }
    func cancel() {
        lock.lock(); cancelled = true; let channel = self.channel; lock.unlock()
        channel?.close(promise: nil)
    }
    func waitForClose() async {
        let bound = lock.withLock { channel }
        if let bound { try? await bound.closeFuture.get() }
    }
}

package struct NativeHTTP2StreamOpening<Value: Sendable>: Sendable {
    package let stream: EventLoopFuture<any Channel>
    fileprivate let reply: EventLoopPromise<Value>
    package var response: EventLoopFuture<Value> { reply.futureResult }

    /** Local cancellation must settle a losing probe even when the parent buffers both the write and RST_STREAM. */
    func read(flushed: EventLoopFuture<Void>) async throws -> Value {
        flushed.cascadeFailure(to: reply)
        return try await withTaskCancellationHandler {
            try await response.get()
        } onCancel: { reply.fail(CancellationError()) }
    }
}

/** Opening can fail before a collector is installed. In that case there can be no response on this child stream. */
package func openNativeHTTP2Stream<Value: Sendable>(on loop: any EventLoop, using streams: HTTP2StreamMultiplexer.SendableView,
    response: Value.Type, initialize: @escaping @Sendable (any Channel, EventLoopPromise<Value>) -> EventLoopFuture<Void>)
    -> NativeHTTP2StreamOpening<Value> {
    let opened = loop.makePromise(of: (any Channel).self), reply = loop.makePromise(of: response)
    opened.futureResult.cascadeFailure(to: reply)
    streams.createStreamChannel(promise: opened) { stream in initialize(stream, reply) }
    return NativeHTTP2StreamOpening(stream: opened.futureResult, reply: reply)
}

/** One authenticated inner TLS/HTTP2 channel; replacement is owned by the workspace, never by a write request. */
public actor NativeHTTPConnection {
    @TaskLocal static var fileTransferBuffer = false
    @TaskLocal static var workspaceDirectDial = false
    /** Default relay cell padding mode for newly established relay connections. */
    @TaskLocal public static var defaultPaddingMode: NativePaddingMode = .adaptive
    /** The normal HTTP/2 PING period. Paired workspace direct paths lower it when needed. */
    @TaskLocal public static var livenessInterval: TimeAmount = NativeLivenessHandler.interval
    /** Process-wide NIOTS event-loop pool shared across all HTTP/2 connections, companions, and reconnects. */
    public static var sharedEventLoopGroup: NIOTSEventLoopGroup { NIOTSEventLoopGroup.singleton }
    public nonisolated let usesRelay: Bool
    private let channel: any Channel
    private let streams: HTTP2StreamMultiplexer.SendableView
    /** The event loop pinned to this connection's channel (drawn from `sharedEventLoopGroup`). */
    package nonisolated var eventLoop: any EventLoop { channel.eventLoop }
    private let padding: NativePaddingHandler?
    private let liveness: NativeLivenessHandler?
    private var requests = 0 { didSet { gauge.set(requests) } }
    private nonisolated let gauge = NativeRequestGauge()
    /** No request, file range or upload is in flight; event streams do not count. Readable without hopping to the actor. */
    public nonisolated var idle: Bool { gauge.idle }
    /** Checked in the workspace's swap turn, after all asynchronous qualification work. */
    nonisolated var channelActive: Bool { channel.isActive }
    /** Synchronous idempotent slot tracker so cancelling an old event stream frees its slot without waiting on closeFuture. */
    private nonisolated let eventSlots = NativeEventSlotTracker()
    private var closed = false
    private var closeTask: Task<Void, Never>?
    private init(channel: any Channel, streams: HTTP2StreamMultiplexer.SendableView, padding: NativePaddingHandler?, liveness: NativeLivenessHandler?) {
        self.channel = channel; self.streams = streams; self.padding = padding; self.liveness = liveness
        usesRelay = padding != nil
    }
    public static func open(host: String, port: UInt16, rootSpki: Data, knockKey: Data, identity: PlatformIdentity? = nil,
        binding: LinkBinding = .direct, interface: NWInterface? = nil) async throws -> NativeHTTPConnection {
        let scoped = host.split(separator: "%", omittingEmptySubsequences: false), address = String(scoped[0])
        guard port > 0, scoped.count <= 2, AddressBookCodec.isIP(address) else { throw NativeFailure.invalidRecord }
        if scoped.count == 2 {
            guard let interface, address.contains(":"), scoped[1] == Substring(interface.name) || Int(scoped[1]) == interface.index else { throw NativeFailure.invalidRecord }
        }
        let state = try HandshakeState(root: rootSpki, knockKey: knockKey, binding: binding)
        let parameters = try NativeTLS.parameters(state: state, identity: identity)
        if let interface { parameters.requiredInterface = interface }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port)!, using: parameters)
        let fastLiveness: Bool
        if case .direct = binding { fastLiveness = workspaceDirectDial && identity != nil }
        else { fastLiveness = false }
        return try await establish(connection, state: state, fastLiveness: fastLiveness, pathProbe: identity != nil)
    }
    static func establish(_ connection: NWConnection, state: HandshakeState, fastLiveness: Bool = false, pathProbe: Bool = false) async throws -> NativeHTTPConnection {
        guard !Task.isCancelled else { connection.cancel(); throw CancellationError() }
        let cancellation = NativeConnectionCancellation()
        return try await withTaskCancellationHandler {
            try await establishOnce(connection, state: state, cancellation: cancellation, fastLiveness: fastLiveness, pathProbe: pathProbe || fastLiveness)
        } onCancel: { cancellation.cancel() }
    }
    private static func establishOnce(_ connection: NWConnection, state: HandshakeState,
        cancellation: NativeConnectionCancellation, fastLiveness: Bool, pathProbe: Bool) async throws -> NativeHTTPConnection {
        // Control connections need enough receive window for a windowed task-state (~400 KiB) in one RTT over relay.
        let streamWindow = fileTransferBuffer ? 2_097_152 : 524_288
        let connectionWindow = fileTransferBuffer ? 4_194_304 : 1_048_576
        // Pin handshake completion, parent channel, and child HTTP/2 streams to one loop from the shared NIOTS pool.
        let eventLoop = sharedEventLoopGroup.next()
        let completion = eventLoop.makePromise(of: Void.self), gate = HostProofGate(state: state, completion: completion)
        do {
            // NIOTS resolves only after the entire Network.framework stack, including relay splice and inner TLS, is ready.
            let timeout: TimeAmount = state.relayDeadline == nil ? .seconds(8) : NativeRelayHandshakeDeadline.total
            let opening = NIOTSConnectionBootstrap(group: eventLoop).connectTimeout(timeout)
                .channelOption(ChannelOptions.writeBufferWaterMark, value: .init(low: 16_384, high: 32_768))
                .channelInitializer { channel in channel.pipeline.addHandler(gate).map { cancellation.bind(channel) } }
                .withExistingNWConnection(connection)
            opening.cascadeFailure(to: completion)
            let channel = try await opening.get()
            guard !Task.isCancelled else { throw CancellationError() }
            try NativeTLS.validate(state)
            try await completion.futureResult.get()
            let padding = NativeTLS.applicationProtocol(state) == "latch-pad/1"
                ? NativePaddingHandler(mode: defaultPaddingMode, outerCovered: !state.skippedOuterCover())
                : nil
            if let padding { try await channel.pipeline.addHandler(padding, position: .after(gate)).get() }
            let streams = try await channel.configureHTTP2Pipeline(mode: .client, initialLocalSettings: [
                HTTP2Setting(parameter: .headerTableSize, value: 0), HTTP2Setting(parameter: .enablePush, value: 0),
                HTTP2Setting(parameter: .initialWindowSize, value: streamWindow),
                HTTP2Setting(parameter: .maxConcurrentStreams, value: 32), HTTP2Setting(parameter: .maxHeaderListSize, value: 32_768),
            ], targetWindowSize: connectionWindow, inboundStreamInitializer: { stream in stream.close() }).map { $0.sendableView }.get()
            let relayAdaptiveInterval: TimeAmount = padding != nil && defaultPaddingMode == .adaptive && livenessInterval == NativeLivenessHandler.interval
                ? NativeLivenessHandler.adaptiveRelayInterval
                : livenessInterval
            let livenessHandler = NativeLivenessHandler(fast: fastLiveness, pathProbe: pathProbe, interval: relayAdaptiveInterval,
                adaptiveRelay: padding != nil && defaultPaddingMode == .adaptive)
            try await livenessHandler.install(on: channel).get()
            try await channel.pipeline.removeHandler(gate).get()
            guard !Task.isCancelled else { throw CancellationError() }
            return NativeHTTPConnection(channel: channel, streams: streams, padding: padding, liveness: livenessHandler)
        } catch {
            cancellation.cancel()
            await cancellation.waitForClose()
            connection.cancel()
            if Task.isCancelled { throw CancellationError() }
            throw NativeFailure.identityMismatch
        }
    }
    public func request(_ method: NativeHTTPMethod, path: String, body: Data? = nil, headers: [String: String] = [:], maximum: Int = 1_048_576, timeoutSeconds: Int64? = nil) async throws -> NativeHTTPResponse {
        let read = method == .get || method == .head
        let probing = method == .post && (path == "/link/api/native/verification/resume" || path == "/link/api/native/verification/recover")
        let interruptible = read || probing
        let effectiveTimeout = timeoutSeconds ?? (usesRelay ? 30 : 15)
        guard !closed, channel.isActive else { throw NativeFailure.unavailable }
        guard requests < 16, path.hasPrefix("/link/api/"), path.utf8.count <= 4096, path.utf8.allSatisfy({ $0 >= 33 && $0 < 127 }),
              (body?.count ?? 0) <= 1_048_576, (0...1_048_576).contains(maximum), headers.count <= 8,
              headers.keys.allSatisfy({ ["content-type", "range", "if-match", "if-none-match", "x-latch-attachment", "x-latch-body", "x-latch-queue"].contains($0) }),
              headers.values.allSatisfy({ $0.utf8.count <= 8192 && $0.utf8.allSatisfy({ $0 >= 32 && $0 < 127 }) }) else { throw NativeFailure.invalidRecord }
        requests += 1
        defer { requests -= 1 }
        if let padding, path.hasSuffix("/cancel") || path.contains("/approvals/") {
            try await channel.eventLoop.submit { [padding] in padding.protect() }.get()
        }
        // Opening is local to the next event-loop tick. Check on both sides before sending any bytes.
        if interruptible { try Task.checkCancellation() }
        let opening = openNativeHTTP2Stream(on: channel.eventLoop, using: streams, response: NativeHTTPResponse.self) { stream, response in
            stream.eventLoop.makeCompletedFuture {
                try stream.pipeline.syncOperations.addHandlers(HTTP2FramePayloadToHTTP1ClientCodec(httpProtocol: .https), HTTPResponseCollector(promise: response, maximum: maximum, timeoutSeconds: effectiveTimeout))
            }
        }
        var openedStream: (any Channel)?
        do {
            let stream = try await opening.stream.get()
            openedStream = stream
            if interruptible { try Task.checkCancellation() }
            var fields = HTTPHeaders([("host", "native.latch.invalid"), ("accept", "application/json")])
            if headers["range"] == nil { fields.add(name: "accept-encoding", value: "br, gzip") }
            if body != nil { fields.add(name: "content-type", value: headers["content-type"] ?? "application/json") }
            for (name, value) in headers where name != "content-type" { fields.add(name: name, value: value) }
            stream.write(HTTPClientRequestPart.head(HTTPRequestHead(version: .http2, method: HTTPMethod(rawValue: method.rawValue), uri: path, headers: fields)), promise: nil)
            if let body, !body.isEmpty {
                var buffer = stream.allocator.buffer(capacity: body.count); buffer.writeBytes(body)
                stream.write(HTTPClientRequestPart.body(.byteBuffer(buffer)), promise: nil)
            }
            let flushed: EventLoopFuture<Void> = stream.writeAndFlush(HTTPClientRequestPart.end(nil))
            if interruptible { return try await opening.read(flushed: flushed) }
            // Writes keep their unknown-result semantics once any request bytes may have gone out.
            try await flushed.get()
            return try await withTaskCancellationHandler {
                try await opening.response.get()
            } onCancel: { stream.close(promise: nil) }
        } catch {
            if interruptible {
                openedStream?.close(promise: nil)
                if Task.isCancelled { throw CancellationError() }
            } else if let openedStream { try? await openedStream.close().get() }
            // A stream that failed to open sent no request bytes on the wire.
            if openedStream == nil { throw NativeFailure.unavailable }
            throw NativeFailure.resultUnknown
        }
    }
    public func close() async {
        if let closeTask { await closeTask.value; return }
        closed = true
        let task = Task { [channel] in
            try? await channel.close().get()
            try? await channel.closeFuture.get()
        }
        closeTask = task; await task.value
    }
    func fileRange(handle: String, etag: String, offset: Int, count: Int, total: Int, lease: BodyLease, attachment: Bool = false,
        progress: (@Sendable (Int, Int) -> Void)?) async throws -> Data {
        guard !closed, channel.isActive, usesRelay, requests < 16, LinkBytes.matches(handle, "[A-Za-z0-9_-]{22}"),
              LinkBytes.matches(etag, "\"[a-f0-9]{32}\""), offset >= 0, count > 0, count <= 1_048_576,
              total >= count, total <= 8_388_608, offset <= total - count else { throw NativeFailure.invalidRecord }
        let permit = NativeFileReadPermit(lease: lease) { [channel] in channel.close(promise: nil) }
        try permit.requireValid(); requests += 1
        let timer = channel.eventLoop.scheduleTask(in: .seconds(15)) { permit.cancel() }
        defer { requests -= 1; timer.cancel(); permit.finish() }
        do { return try await withTaskCancellationHandler {
            let streamPromise = channel.eventLoop.makePromise(of: (any Channel).self)
            streams.createStreamChannel(promise: streamPromise) { stream in
                stream.eventLoop.makeCompletedFuture {
                    try stream.pipeline.syncOperations.addHandler(HTTP2FramePayloadToHTTP1ClientCodec(httpProtocol: .https))
                }
            }
            let stream = try await streamPromise.futureResult.get()
            permit.bind(stream)
            let response = stream.eventLoop.makePromise(of: Data.self)
            var collectorAdded = false
            do {
                try await stream.pipeline.addHandler(NativeFileResponseCollector(promise: response, permit: permit, etag: etag,
                    offset: offset, count: count, total: total, progress: progress)).get()
                collectorAdded = true
                try permit.requireValid()
                let fields = HTTPHeaders([("host", "native.latch.invalid"), ("accept", "application/octet-stream"),
                    ("if-match", etag), ("range", "bytes=\(offset)-\(offset + count - 1)")])
                let uri = attachment ? "/link/api/attachments/\(handle)/content" : "/link/api/files/\(handle)"
                stream.write(HTTPClientRequestPart.head(HTTPRequestHead(version: .http2, method: .GET, uri: uri, headers: fields)), promise: nil)
                try await stream.writeAndFlush(HTTPClientRequestPart.end(nil)).get()
                let bytes = try await response.futureResult.get()
                try permit.requireValid(); return bytes
            } catch {
                if !collectorAdded { response.fail(error) }
                permit.cancel(); try? await stream.close().get()
                if Task.isCancelled { throw CancellationError() }; throw error
            }
        } onCancel: { permit.cancel() }
        } catch {
            if Task.isCancelled { throw CancellationError() }
            if error is CancellationError { throw NativeFailure.resultUnknown }
            throw error
        }
    }
    /**
     * One attachment, or one part of a chunked one (`part`: the PUT path of `/link/api/attachments/uploads/<id>/parts/<n>`),
     * as one stream of at most 1 MiB, written in 64 KiB chunks; before each chunk the body window and this connection are
     * checked again. Cancel closes the stream and waits for it; a lost or late answer is result unknown.
     */
    func upload(metadata: String?, part: String? = nil, body: Data, lease: BodyLease, timeoutSeconds: Int64,
        progress: (@Sendable (Int, Int) -> Void)?) async throws -> NativeHTTPResponse {
        guard !closed, channel.isActive, requests < 16, (1...1_048_576).contains(body.count), (1...600).contains(timeoutSeconds),
              (metadata == nil) != (part == nil),
              metadata.map({ $0.utf8.count <= 4096 && LinkBytes.matches($0, "[A-Za-z0-9_-]{1,4096}") }) ?? true,
              part.map({ LinkBytes.matches($0, "/link/api/attachments/uploads/[A-Za-z0-9_-]{22}/parts/[0-9]{1,3}") }) ?? true
        else { throw NativeFailure.invalidRecord }
        // Before a stream exists there is nothing of this upload to close; the connection is shared and stays open.
        let permit = NativeFileReadPermit(lease: lease) {}
        try permit.requireValid(); requests += 1
        defer { requests -= 1; permit.finish() }
        let opening = openNativeHTTP2Stream(on: channel.eventLoop, using: streams, response: NativeHTTPResponse.self) { stream, response in
            stream.eventLoop.makeCompletedFuture {
                try stream.pipeline.syncOperations.addHandlers(HTTP2FramePayloadToHTTP1ClientCodec(httpProtocol: .https),
                    HTTPResponseCollector(promise: response, maximum: 65_536, timeoutSeconds: timeoutSeconds))
            }
        }
        let stream = try await opening.stream.get()
        permit.bind(stream)
        // The Host may answer before the whole body went (a refusal by size, scope or capability): that answer wins.
        let early = NativeEarlyAnswer()
        opening.response.whenSuccess { early.set($0) }
        let parent = channel
        do {
            return try await withTaskCancellationHandler {
                func current() throws { try Task.checkCancellation(); try permit.requireValid(); guard parent.isActive, stream.isActive else { throw NativeFailure.unavailable } }
                try current()
                var fields = HTTPHeaders([("host", "native.latch.invalid"), ("accept", "application/json"), ("content-type", "application/octet-stream"),
                    ("content-length", String(body.count))])
                if let metadata { fields.add(name: "x-latch-attachment", value: metadata) }
                let head = HTTPRequestHead(version: .http2, method: part == nil ? .POST : .PUT, uri: part ?? "/link/api/attachments", headers: fields)
                try await stream.writeAndFlush(HTTPClientRequestPart.head(head)).get()
                var offset = 0
                while offset < body.count {
                    try current()
                    let end = min(offset + 65_536, body.count)
                    var buffer = stream.allocator.buffer(capacity: end - offset); buffer.writeBytes(body[body.startIndex + offset..<body.startIndex + end])
                    try await stream.writeAndFlush(HTTPClientRequestPart.body(.byteBuffer(buffer))).get()
                    offset = end; progress?(offset, body.count)
                }
                try current()
                try await stream.writeAndFlush(HTTPClientRequestPart.end(nil)).get()
                return try await opening.response.get()
            } onCancel: { permit.cancel() }
        } catch {
            permit.cancel(); stream.close(promise: nil)
            // Waits until the stream is really closed, as a cancelled file read does.
            try? await stream.closeFuture.get()
            if let answer = early.value { return answer }
            if Task.isCancelled { throw CancellationError() }
            if let failure = error as? NativeFailure, failure == .expired { throw failure }
            throw NativeFailure.resultUnknown
        }
    }
    public func events(sessionId: String? = nil, lease: BodyLease? = nil, cursor: NativeEventCursor? = nil, incremental: Bool = false, messages: Bool = false) async throws -> NativeEventStream {
        guard !closed, channel.isActive else { throw NativeFailure.unavailable }
        guard (!incremental && !messages) || sessionId != nil else { throw NativeFailure.invalidRecord }
        if let sessionId {
            guard LinkBytes.matches(sessionId, "[A-Za-z0-9_-]{1,160}"), let lease else { throw NativeFailure.invalidRecord }
            try lease.requireValid()
        }
        guard let slotId = eventSlots.tryAcquire(limit: 2) else { throw NativeFailure.unavailable }
        let slots = eventSlots
        let origin = NativeEventOrigin()
        let pair = AsyncThrowingStream<NativeEvent, Error>.makeStream(bufferingPolicy: .bufferingOldest(64))
        let cancellation = NativeConnectionCancellation()
        let idleTimeout: Int64 = usesRelay ? 75 : 45
        let opening = openNativeHTTP2Stream(on: channel.eventLoop, using: streams, response: Void.self) { stream, ready in
            stream.eventLoop.makeCompletedFuture {
                try stream.pipeline.syncOperations.addHandlers(HTTP2FramePayloadToHTTP1ClientCodec(httpProtocol: .https),
                    NativeEventCollector(ready: ready, continuation: pair.continuation, lease: lease, origin: origin, idleTimeoutSeconds: idleTimeout))
            }
        }
        do { return try await withTaskCancellationHandler {
            let stream = try await opening.stream.get()
            stream.closeFuture.whenComplete { _ in slots.release(slotId) }
            pair.continuation.onTermination = { _ in
                slots.release(slotId)
                stream.close(promise: nil)
            }
            cancellation.bind(stream)
            try Task.checkCancellation()
            var query = sessionId.map { ["sessionId=" + $0] } ?? []
            if let cursor {
                _ = try NativeEventCursor.parse("\(cursor.epoch):\(cursor.sequence)")
                query += ["resumeEpoch=" + cursor.epoch, "resumeAfter=\(cursor.sequence)"]
            }
            let path = "/link/api/events" + (query.isEmpty ? "" : "?" + query.joined(separator: "&"))
            var fields = HTTPHeaders([("host", "native.latch.invalid"), ("accept", "text/event-stream"), ("x-latch-queue", "preview-v1")])
            if incremental { fields.add(name: "x-latch-state", value: messages ? "delta-v2" : "delta-v1") }
            stream.write(HTTPClientRequestPart.head(HTTPRequestHead(version: .http2, method: .GET, uri: path, headers: fields)), promise: nil)
            try await stream.writeAndFlush(HTTPClientRequestPart.end(nil)).get()
            try await opening.response.get()
            try Task.checkCancellation()
            return NativeEventStream(events: pair.stream, channel: stream, origin: origin, onCancel: { slots.release(slotId) })
        } onCancel: {
            slots.release(slotId)
            cancellation.cancel()
        }
        } catch {
            slots.release(slotId)
            cancellation.cancel()
            if Task.isCancelled { pair.continuation.finish(throwing: CancellationError()); throw CancellationError() }
            let failure: NativeFailure = (error as? NativeFailure) == .expired ? .expired : .unavailable
            pair.continuation.finish(throwing: failure)
            throw failure
        }
    }
    public func isClosed() -> Bool { closed || !channel.isActive }
    /** Returns once the channel has closed, for whatever reason. */
    public func waitForClose() async { try? await channel.closeFuture.get() }
    func waitForCloseOrCancellation() async {
        // Waiting on the stream lets a caller cancel its observation without closing the channel.
        let (notification, continuation) = AsyncStream<Void>.makeStream()
        channel.closeFuture.whenComplete { _ in continuation.finish() }
        var iterator = notification.makeAsyncIterator()
        _ = await iterator.next()
    }
    /** After the Host activated this companion: its uplink goes unclocked past the bulk delay, each cell checked first. */
    func enableBulk(permitted: @escaping @Sendable () -> Bool) async throws {
        guard let padding, !closed else { throw NativeFailure.unavailable }
        try await channel.eventLoop.submit { padding.bulk(permitted: permitted) }.get()
    }
    /** Switches the inner relay cell pacer and liveness cadence between adaptive low-power mode and strict constant cover live. */
    public func setPaddingMode(_ mode: NativePaddingMode) async {
        guard let padding, !closed, channel.isActive else { return }
        let liveness = self.liveness
        try? await channel.eventLoop.submit {
            padding.setMode(mode)
            liveness?.setRelayMode(mode)
        }.get()
    }
    /** Enters or leaves zero-dummy background standby on adaptive relay connections without breaking instant event wake. */
    public func setPaddingStandby(_ standby: Bool) async {
        guard let padding, !closed, channel.isActive else { return }
        let liveness = self.liveness
        try? await channel.eventLoop.submit {
            padding.setStandby(standby)
            liveness?.setStandby(standby)
        }.get()
    }
    /** Whether this companion's own uplink sent its end padding, so an upload companion closes only after it. */
    func outboundSettled() async -> Bool {
        guard let padding, !closed, channel.isActive else { return true }
        return (try? await channel.eventLoop.submit { padding.outboundSettled() }.get()) ?? true
    }
    /** How long since the Host's last cell arrived, so a companion closes only after the Host's end padding. */
    func inboundIdleMs() async -> UInt64? {
        guard let padding, !closed, channel.isActive else { return nil }
        return try? await channel.eventLoop.submit { padding.inboundIdleMs() }.get()
    }
}

/** An upload's answer that came before its body finished. */
private final class NativeEarlyAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var answer: NativeHTTPResponse?
    func set(_ value: NativeHTTPResponse) { lock.lock(); answer = value; lock.unlock() }
    var value: NativeHTTPResponse? { lock.lock(); defer { lock.unlock() }; return answer }
}

/** Confined to its child stream's event loop. Every response has an explicit byte and time budget. */
private final class HTTPResponseCollector: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = HTTPClientResponsePart
    private let promise: EventLoopPromise<NativeHTTPResponse>
    private let maximum: Int
    private var status = 0
    private var headers: [String: String] = [:]
    private var body = Data()
    private var settled = false
    private weak var context: ChannelHandlerContext?
    private var timer: Scheduled<Void>?
    private let timeoutSeconds: Int64
    init(promise: EventLoopPromise<NativeHTTPResponse>, maximum: Int, timeoutSeconds: Int64) { self.promise = promise; self.maximum = maximum; self.timeoutSeconds = timeoutSeconds }
    func handlerAdded(context: ChannelHandlerContext) {
        self.context = context
        timer = context.eventLoop.scheduleTask(in: .seconds(timeoutSeconds)) { [self] in if let context = self.context { fail(context) } }
    }
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        guard !settled else { return }
        switch unwrapInboundIn(data) {
        case let .head(head):
            if head.status.code < 200 { return }
            guard status == 0, head.headers.count <= 64 else { fail(context); return }
            status = Int(head.status.code)
            for name in ["content-type", "content-length", "content-range", "content-encoding", "etag", "x-latch-audit", "x-latch-instance", "x-latch-revision", "x-latch-host-time", "x-latch-tasks-as-of", "x-latch-window", "retry-after"] {
                let values = head.headers[name]
                if name == "content-encoding", values.count > 1 { fail(context); return }
                if let value = values.first, value.utf8.count <= 4096 { headers[name] = value }
            }
        case let .body(buffer):
            guard status != 0, buffer.readableBytes <= maximum - body.count else { fail(context); return }
            buffer.withUnsafeReadableBytes { bytes in
                if let base = bytes.baseAddress, bytes.count > 0 {
                    body.append(base.assumingMemoryBound(to: UInt8.self), count: bytes.count)
                }
            }
        case .end:
            guard status != 0 else { fail(context); return }
            let decoded: Data
            if let encoding = headers["content-encoding"]?.trimmingCharacters(in: .whitespaces).lowercased(), !encoding.isEmpty, encoding != "identity" {
                do {
                    decoded = try NativeHTTPCompression.decompress(body, encoding: encoding, maximum: maximum)
                } catch {
                    fail(context)
                    return
                }
            } else {
                decoded = body
            }
            settled = true; timer?.cancel(); promise.succeed(NativeHTTPResponse(status: status, headers: headers, body: decoded))
            context.close(promise: nil)
        }
    }
    func channelInactive(context: ChannelHandlerContext) { if !settled { fail(context) }; context.fireChannelInactive() }
    func errorCaught(context: ChannelHandlerContext, error: Error) { fail(context) }
    func handlerRemoved(context: ChannelHandlerContext) { self.context = nil; failResponse() }
    private func failResponse() {
        guard !settled else { return }
        settled = true; timer?.cancel(); promise.fail(NativeFailure.resultUnknown)
    }
    private func fail(_ context: ChannelHandlerContext) {
        failResponse()
        context.close(promise: nil)
    }
}

/**
 * Two unanswered PINGs close this parent channel. A paired workspace's direct path uses a shorter interval so even
 * packet loss without a Network.framework event is detected. A route hint from that connection starts a prompt probe.
 */
public final class NativeLivenessHandler: ChannelInboundHandler, @unchecked Sendable {
    public typealias InboundIn = HTTP2Frame
    public typealias OutboundOut = HTTP2Frame
    public static let interval: TimeAmount = .seconds(10)
    /** Direct LAN periodic liveness cadence (2 misses = 4 s silent blackhole detection, protected by inbound frames during active transfers). */
    public static let fastInterval: TimeAmount = .seconds(2)
    /** Let the adaptive pacer enter its lowest idle tier before probing a quiet connection. */
    public static let adaptiveRelayInterval: TimeAmount = .seconds(35)
    /** Maximum time between outbound PINGs on a foreground adaptive relay, including during one-way downloads. */
    public static let adaptiveRelayKeepaliveMax: TimeAmount = .seconds(55)
    public static let misses = 2
    private let fast: Bool
    private var intervalLimit: TimeAmount
    private var interval: TimeAmount { fast ? min(intervalLimit, Self.fastInterval) : intervalLimit }
    private var probeDeadline: TimeAmount { min(intervalLimit, .seconds(fast ? 2 : (adaptiveRelay ? 8 : 5))) }
    private var pathChangedDeadline: TimeAmount { min(intervalLimit, .seconds(fast ? 4 : (adaptiveRelay ? 12 : 8))) }
    private let misses: Int
    private let pathProbeEnabled: Bool
    private var adaptiveRelay: Bool
    private var standby = false
    private weak var context: ChannelHandlerContext?
    private var timer: Scheduled<Void>?
    private var pathProbe: (sequence: UInt64, deadline: Scheduled<Void>, acceptDataLiveness: Bool)?
    private var seenInboundSinceLastTick = false
    private var lastInboundAt: NIODeadline?
    private var lastPathProbeAt: NIODeadline?
    private var keepaliveDue: NIODeadline?
    private var outstanding = false
    private var missed = 0
    private var sequence: UInt64 = 0
    public convenience init(interval: TimeAmount = NativeLivenessHandler.interval, misses: Int = NativeLivenessHandler.misses) {
        self.init(fast: false, pathProbe: false, interval: interval, misses: misses, adaptiveRelay: false)
    }
    package init(fast: Bool, pathProbe: Bool = false, interval: TimeAmount = NativeLivenessHandler.interval, misses: Int = NativeLivenessHandler.misses, adaptiveRelay: Bool = false) {
        self.pathProbeEnabled = fast || pathProbe
        self.adaptiveRelay = adaptiveRelay
        self.fast = fast
        self.intervalLimit = max(interval, .milliseconds(10))
        self.misses = max(1, misses)
    }
    func install(on channel: any Channel) -> EventLoopFuture<Void> {
        channel.eventLoop.submit {
            // The multiplexer sends DATA and HEADERS only to the child. Observe the decoded frames before that split.
            let pipeline = channel.pipeline.syncOperations
            let streams = try pipeline.handler(type: HTTP2StreamMultiplexer.self)
            try pipeline.addHandler(self, position: .before(streams))
        }
    }
    func setRelayMode(_ mode: NativePaddingMode) {
        let adaptive = mode == .adaptive
        guard adaptiveRelay != adaptive else { return }
        adaptiveRelay = adaptive
        intervalLimit = adaptive ? Self.adaptiveRelayInterval : Self.interval
        if let context { reschedule(context) }
    }
    func setStandby(_ value: Bool) {
        guard value != standby else { return }
        standby = value
        guard adaptiveRelay, let context else { return }
        missed = 0
        reschedule(context)
    }
    public func handlerAdded(context: ChannelHandlerContext) {
        self.context = context
        if context.channel.isActive { start(context) }
    }
    public func channelActive(context: ChannelHandlerContext) {
        self.context = context
        start(context); context.fireChannelActive()
    }
    public func channelInactive(context: ChannelHandlerContext) { stop(); self.context = nil; context.fireChannelInactive() }
    public func handlerRemoved(context: ChannelHandlerContext) { stop(); self.context = nil }
    public func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        defer { context.fireUserInboundEventTriggered(event) }
        guard pathProbeEnabled, context.channel.isActive else { return }
        if let viability = event as? NIOTSNetworkEvents.ViabilityUpdate {
            if viability.isViable {
                // An earlier PING may have been dropped on the old path. Start a fresh deadline on recovery.
                if let active = pathProbe { probe(context, acceptData: active.acceptDataLiveness, limit: probeDeadline) }
            } else if pathProbe?.acceptDataLiveness != false {
                // Explicit loss supersedes a softer path change. Never extend the deadline on duplicate loss reports.
                probe(context, acceptData: false, limit: probeDeadline)
            }
        } else if event is NIOTSNetworkEvents.PathChanged, pathProbe == nil, !(adaptiveRelay && standby) {
            // Routine cellular route updates should not wake the 40 ms grid when the connection just proved live.
            let quietWindow: TimeAmount = adaptiveRelay ? .seconds(15) : .seconds(2)
            let now = context.eventLoop.now
            if let lastInboundAt, now - lastInboundAt < quietWindow { return }
            if adaptiveRelay, let lastPathProbeAt, now - lastPathProbeAt < quietWindow { return }
            probe(context, acceptData: true, limit: pathChangedDeadline)
        }
    }
    private func probe(_ context: ChannelHandlerContext, acceptData: Bool, limit: TimeAmount) {
        pathProbe?.deadline.cancel()
        lastPathProbeAt = context.eventLoop.now
        ping(context)
        let deadline = context.eventLoop.scheduleTask(in: limit) { [weak self, weak channel = context.channel] in
            guard let self, let channel else { return }
            self.stop(); channel.close(promise: nil)
        }
        pathProbe = (sequence, deadline, acceptDataLiveness: acceptData)
    }
    public func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let frame = unwrapInboundIn(data)
        switch frame.payload {
        case let .ping(value, ack: true):
            // A periodic retry can cross the first ACK on a slow link. Count that ACK once, without
            // settling the retry or letting traffic from a previous route answer a fresh path probe.
            let current = value.integer == sequence
            let late = pathProbe == nil && missed > 0 && value.integer == sequence &- 1
            guard outstanding, current || late else { break }
            if current { outstanding = false }
            missed = 0
            seenInboundSinceLastTick = true
            lastInboundAt = context.eventLoop.now
            if let pathProbe, pathProbe.sequence == value.integer {
                pathProbe.deadline.cancel(); self.pathProbe = nil
            }
        case .data, .headers, .windowUpdate, .settings, .ping(_, ack: false):
            seenInboundSinceLastTick = true
            lastInboundAt = context.eventLoop.now
            // A busy download can delay a PING ACK, but explicit viability loss still needs the exact ACK.
            missed = 0
            if let pathProbe, pathProbe.acceptDataLiveness {
                outstanding = false
                pathProbe.deadline.cancel(); self.pathProbe = nil
            }
        default:
            break
        }
        context.fireChannelRead(data)
    }
    private func start(_ context: ChannelHandlerContext) {
        guard timer == nil else { return }
        keepaliveDue = context.eventLoop.now + Self.adaptiveRelayKeepaliveMax
        if !adaptiveRelay { ping(context) }
        scheduleNext(context)
    }
    private func reschedule(_ context: ChannelHandlerContext) {
        timer?.cancel(); timer = nil
        if adaptiveRelay, !standby, pathProbe == nil, let keepaliveDue, context.eventLoop.now >= keepaliveDue,
           context.channel.isActive { ping(context) }
        scheduleNext(context)
    }
    private func scheduleNext(_ context: ChannelHandlerContext) {
        guard context.channel.isActive, !(adaptiveRelay && standby) else { return }
        // A 35 s tick rounded a 55 s keepalive out to 70 s. Keep one timer and shorten just the final wait.
        let now = context.eventLoop.now
        var deadline = now + interval
        if adaptiveRelay, let keepaliveDue, keepaliveDue > now { deadline = min(deadline, keepaliveDue) }
        timer = context.eventLoop.scheduleTask(deadline: deadline) { [weak self] in
            guard let self, let context = self.context else { return }
            self.timer = nil
            if self.tick(context) { self.scheduleNext(context) }
        }
    }
    private func stop() {
        timer?.cancel(); timer = nil
        pathProbe?.deadline.cancel(); pathProbe = nil
    }
    private func tick(_ context: ChannelHandlerContext) -> Bool {
        guard pathProbe == nil else { return true }
        let hadInbound = seenInboundSinceLastTick
        seenInboundSinceLastTick = false
        if outstanding && !hadInbound {
            missed += 1
            if missed >= misses { stop(); context.close(promise: nil); return false }
        } else if hadInbound {
            // A busy download may delay an ACK. Still refresh the uplink periodically during one-way traffic.
            if adaptiveRelay, let keepaliveDue, context.eventLoop.now < keepaliveDue { return true }
            if !adaptiveRelay && outstanding { return true }
        }
        ping(context)
        return true
    }
    private func ping(_ context: ChannelHandlerContext) {
        sequence &+= 1; outstanding = true
        keepaliveDue = context.eventLoop.now + Self.adaptiveRelayKeepaliveMax
        context.writeAndFlush(wrapOutboundOut(HTTP2Frame(streamID: .rootStream, payload: .ping(HTTP2PingData(withInteger: sequence), ack: false))), promise: nil)
    }
}

/** Lock-guarded idempotent event-stream slot tracker shared between actor open and synchronous stream cancellation. */
package final class NativeEventSlotTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var active: Set<UUID> = []
    package init() {}
    package func tryAcquire(limit: Int) -> UUID? {
        lock.lock(); defer { lock.unlock() }
        guard active.count < limit else { return nil }
        let id = UUID()
        active.insert(id)
        return id
    }
    package func release(_ id: UUID) {
        lock.lock(); active.remove(id); lock.unlock()
    }
    package var count: Int {
        lock.lock(); defer { lock.unlock() }; return active.count
    }
}

/** A lock-guarded copy of a connection's request count, so a path swap can check it in the same actor turn. */
final class NativeRequestGauge: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func set(_ value: Int) { lock.lock(); count = value; lock.unlock() }
    var idle: Bool { lock.lock(); defer { lock.unlock() }; return count == 0 }
}

/**
 * Streaming HTTP response decompression (`br` and `gzip`) with a strict output budget (`maximum`) enforced per chunk so
 * decompression bombs fail immediately before allocating unbounded memory.
 */
public enum NativeHTTPCompression {
    public static func decompress(_ data: Data, encoding: String, maximum: Int) throws -> Data {
        guard maximum >= 0 else { throw NativeFailure.invalidRecord }
        switch encoding {
        case "br":
            return try decodeStream(data, algorithm: COMPRESSION_BROTLI, maximum: maximum)
        case "gzip":
            return try decodeGzip(data, maximum: maximum)
        default:
            throw NativeFailure.invalidRecord
        }
    }

    private static func decodeStream(_ input: Data, algorithm: compression_algorithm, maximum: Int) throws -> Data {
        guard !input.isEmpty else { throw NativeFailure.invalidRecord }
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        // Zero-initialize before `compression_stream_init`.
        memset(stream, 0, MemoryLayout<compression_stream>.size)
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, algorithm) == COMPRESSION_STATUS_OK else {
            throw NativeFailure.invalidRecord
        }
        defer { compression_stream_destroy(stream) }

        let scratchSize = 32_768
        let scratch = UnsafeMutablePointer<UInt8>.allocate(capacity: scratchSize)
        defer { scratch.deallocate() }

        var output = Data()
        output.reserveCapacity(min(maximum, max(input.count * 3, 4096)))

        try input.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { throw NativeFailure.invalidRecord }
            stream.pointee.src_ptr = base
            stream.pointee.src_size = raw.count
            while true {
                stream.pointee.dst_ptr = scratch
                stream.pointee.dst_size = scratchSize
                let status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                let produced = scratchSize - stream.pointee.dst_size
                if produced > 0 {
                    guard produced <= maximum - output.count else { throw NativeFailure.invalidRecord }
                    output.append(scratch, count: produced)
                }
                if status == COMPRESSION_STATUS_END {
                    guard stream.pointee.src_size == 0 else { throw NativeFailure.invalidRecord }
                    return
                }
                guard status == COMPRESSION_STATUS_OK else { throw NativeFailure.invalidRecord }
                if produced == 0 && stream.pointee.src_size == 0 { throw NativeFailure.invalidRecord }
            }
        }
        return output
    }

    private static func decodeGzip(_ data: Data, maximum: Int) throws -> Data {
        // RFC 1952: 10-byte header + deflate payload + 8-byte CRC32/ISIZE trailer.
        guard data.count >= 18 else { throw NativeFailure.invalidRecord }
        return try data.withUnsafeBytes { raw in
            guard let bytes = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { throw NativeFailure.invalidRecord }
            guard bytes[0] == 0x1f, bytes[1] == 0x8b, bytes[2] == 0x08 else { throw NativeFailure.invalidRecord }
            let flags = bytes[3]
            guard flags & 0xe0 == 0 else { throw NativeFailure.invalidRecord }
            var offset = 10
            let payloadLimit = data.count - 8
            if flags & 0x04 != 0 { // FEXTRA
                guard offset + 2 <= payloadLimit else { throw NativeFailure.invalidRecord }
                let extra = Int(bytes[offset]) | (Int(bytes[offset + 1]) << 8)
                offset += 2 + extra
                guard offset <= payloadLimit else { throw NativeFailure.invalidRecord }
            }
            if flags & 0x08 != 0 { // FNAME
                while offset < payloadLimit, bytes[offset] != 0 { offset += 1 }
                guard offset < payloadLimit else { throw NativeFailure.invalidRecord }
                offset += 1
            }
            if flags & 0x10 != 0 { // FCOMMENT
                while offset < payloadLimit, bytes[offset] != 0 { offset += 1 }
                guard offset < payloadLimit else { throw NativeFailure.invalidRecord }
                offset += 1
            }
            if flags & 0x02 != 0 { // FHCRC
                offset += 2
                guard offset <= payloadLimit else { throw NativeFailure.invalidRecord }
            }
            guard offset < payloadLimit else { throw NativeFailure.invalidRecord }
            let deflated = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: bytes.advanced(by: offset)), count: payloadLimit - offset, deallocator: .none)
            let inflated = try decodeStream(deflated, algorithm: COMPRESSION_ZLIB, maximum: maximum)
            let expectedCRC = UInt32(bytes[payloadLimit])
                | (UInt32(bytes[payloadLimit + 1]) << 8)
                | (UInt32(bytes[payloadLimit + 2]) << 16)
                | (UInt32(bytes[payloadLimit + 3]) << 24)
            let expectedSize = UInt32(bytes[payloadLimit + 4])
                | (UInt32(bytes[payloadLimit + 5]) << 8)
                | (UInt32(bytes[payloadLimit + 6]) << 16)
                | (UInt32(bytes[payloadLimit + 7]) << 24)
            guard UInt32(truncatingIfNeeded: inflated.count) == expectedSize,
                  crc32(inflated) == expectedCRC else { throw NativeFailure.invalidRecord }
            return inflated
        }
    }

    private static let crcTable: [UInt32] = (0..<256).map { entry in
        var c = UInt32(entry)
        for _ in 0..<8 { c = (c & 1) != 0 ? (0xedb8_8320 ^ (c >> 1)) : (c >> 1) }
        return c
    }

    private static func crc32(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xffff_ffff
        data.withUnsafeBytes { raw in
            guard let bytes = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            for i in 0..<raw.count {
                crc = crcTable[Int((crc ^ UInt32(bytes[i])) & 0xff)] ^ (crc >> 8)
            }
        }
        return crc ^ 0xffff_ffff
    }
}
