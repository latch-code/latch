import Foundation
import NIOCore
import NIOHTTP1

/** Issued only by an actual HTTP/2 event stream. Public parser output has no origin. */
final class NativeEventOrigin: Sendable {}
struct NativeEventProvenance: Sendable {
    let origin: NativeEventOrigin
    let ordinal: UInt64
}

public struct NativeEvent: Sendable {
    public let type: String
    public let data: Data
    public let cursor: NativeEventCursor?
    /** Pre-decoded JSON payload populated off the main actor when validated by `NativeWorkspace`. */
    public let decoded: NativeJSON?
    let provenance: NativeEventProvenance?
    init(type: String, data: Data, cursor: NativeEventCursor?, decoded: NativeJSON? = nil, provenance: NativeEventProvenance? = nil) {
        self.type = type; self.data = data; self.cursor = cursor; self.decoded = decoded; self.provenance = provenance
    }
    func withDecoded(_ value: NativeJSON) -> NativeEvent {
        NativeEvent(type: type, data: data, cursor: cursor, decoded: value, provenance: provenance)
    }
}
public struct NativeEventCursor: Codable, Sendable, Equatable {
    public let epoch: String
    public let sequence: UInt64
    fileprivate static func isIdentifierBytes(_ bytes: Substring.UTF8View, maxLength: Int) -> Bool {
        let count = bytes.count
        guard count >= 1, count <= maxLength else { return false }
        for b in bytes {
            let ok = (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) || (b >= 0x30 && b <= 0x39) || b == 0x5F || b == 0x2D
            if !ok { return false }
        }
        return true
    }
    private static func isCanonicalSequence(_ bytes: Substring.UTF8View) -> Bool {
        let count = bytes.count
        guard count >= 1, count <= 16 else { return false }
        var iter = bytes.makeIterator()
        guard let first = iter.next() else { return false }
        if first == 0x30 { return count == 1 }
        guard first >= 0x31 && first <= 0x39 else { return false }
        while let b = iter.next() {
            guard b >= 0x30 && b <= 0x39 else { return false }
        }
        return true
    }
    public static func parse(_ text: String) throws -> NativeEventCursor {
        guard let colon = text.firstIndex(of: ":") else { throw NativeFailure.invalidRecord }
        let rest = text[text.index(after: colon)...]
        guard !rest.contains(":") else { throw NativeFailure.invalidRecord }
        let epochSlice = text[..<colon]
        guard isIdentifierBytes(epochSlice.utf8, maxLength: 128),
              isCanonicalSequence(rest.utf8),
              let value = UInt64(rest),
              value <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
        return NativeEventCursor(epoch: String(epochSlice), sequence: value)
    }
}
public struct NativeEventStream: Sendable {
    public let events: AsyncThrowingStream<NativeEvent, Error>
    let channel: any Channel
    let origin: NativeEventOrigin
    let onCancel: (@Sendable () -> Void)?
    init(
        events: AsyncThrowingStream<NativeEvent, Error>,
        channel: any Channel,
        origin: NativeEventOrigin,
        onCancel: (@Sendable () -> Void)? = nil
    ) {
        self.events = events
        self.channel = channel
        self.origin = origin
        self.onCancel = onCancel
    }
    public func cancel() async {
        onCancel?()
        try? await channel.close().get()
    }
}

/** Byte-based SSE boundaries preserve split UTF-8 scalars and the Host's distinct applied-event cursor. */
public struct NativeEventParser: Sendable {
    private var pending = Data()
    private var offset = 0
    /** Bytes already checked for LF in the unfinished line, relative to its start even after compaction. */
    private var scanned = 0
    private var data = Data()
    private var type = "message"
    private var bytes = 0
    private var lines = 0
    private var cursor: NativeEventCursor?
    private var control: String?
    public init() {}
    private static func isValidUTF8(_ raw: UnsafeRawBufferPointer) -> Bool {
        let count = raw.count
        var i = 0
        while i < count {
            let b0 = raw[i]
            if b0 < 0x80 {
                i += 1
            } else if b0 >= 0xC2 && b0 <= 0xDF {
                guard i + 1 < count, (raw[i + 1] & 0xC0) == 0x80 else { return false }
                i += 2
            } else if b0 >= 0xE0 && b0 <= 0xEF {
                guard i + 2 < count else { return false }
                let b1 = raw[i + 1], b2 = raw[i + 2]
                guard (b1 & 0xC0) == 0x80, (b2 & 0xC0) == 0x80 else { return false }
                if b0 == 0xE0 && b1 < 0xA0 { return false }
                if b0 == 0xED && b1 >= 0xA0 { return false }
                i += 3
            } else if b0 >= 0xF0 && b0 <= 0xF4 {
                guard i + 3 < count else { return false }
                let b1 = raw[i + 1], b2 = raw[i + 2], b3 = raw[i + 3]
                guard (b1 & 0xC0) == 0x80, (b2 & 0xC0) == 0x80, (b3 & 0xC0) == 0x80 else { return false }
                if b0 == 0xF0 && b1 < 0x90 { return false }
                if b0 == 0xF4 && b1 > 0x8F { return false }
                i += 4
            } else {
                return false
            }
        }
        return true
    }

    public mutating func feed(_ chunk: Data) throws -> [NativeEvent] {
        let unread = pending.count - offset
        guard chunk.count <= 1_048_576, unread + chunk.count <= 2_097_152 else { throw NativeFailure.invalidRecord }
        if offset > 0, (offset >= 65_536 || unread == 0) {
            if unread == 0 { pending.removeAll(keepingCapacity: true) }
            else { pending = Data(pending.dropFirst(offset)) }
            offset = 0
        }
        pending.append(chunk)
        var events: [NativeEvent] = []
        while offset < pending.count {
            guard let end = pending[(offset + scanned)...].firstIndex(of: 10) else {
                scanned = pending.count - offset
                break
            }
            scanned = 0
            let lineStart = offset
            let lineEnd = end > lineStart && pending[end - 1] == 13 ? end - 1 : end
            let lineCount = lineEnd - lineStart
            guard lineCount <= 1_048_576 else { throw NativeFailure.invalidRecord }
            bytes += lineCount + 1
            lines += 1
            let lineSlice = pending[lineStart..<lineEnd]
            offset = end + 1
            guard bytes <= 1_048_576, lines <= 128,
                  lineSlice.withUnsafeBytes({ Self.isValidUTF8($0) }) else { throw NativeFailure.invalidRecord }
            if lineCount == 0 {
                if !data.isEmpty {
                    data.removeLast()
                    events.append(NativeEvent(type: type, data: data, cursor: cursor))
                } else if let control, cursor != nil { events.append(NativeEvent(type: control, data: Data(), cursor: cursor)) }
                guard events.count <= 1024 else { throw NativeFailure.invalidRecord }
                type = "message"; data = Data(); bytes = 0; lines = 0; cursor = nil; control = nil
                continue
            }
            if pending[lineStart] == 0x3A {
                let comment = String(decoding: pending[(lineStart + 1)..<lineEnd], as: UTF8.self).trimmingCharacters(in: .whitespaces)
                if comment == "heartbeat" || comment == "resumed" { control = comment }
                continue
            }
            if lineCount >= 4, pending[lineStart] == 0x64, pending[lineStart + 1] == 0x61,
               pending[lineStart + 2] == 0x74, pending[lineStart + 3] == 0x61,
               lineCount == 4 || pending[lineStart + 4] == 0x3A {
                var valueStart = lineCount == 4 ? lineEnd : lineStart + 5
                if valueStart < lineEnd, pending[valueStart] == 0x20 { valueStart += 1 }
                if valueStart < lineEnd { data.append(pending[valueStart..<lineEnd]) }
                data.append(10)
                continue
            }
            let colon = lineSlice.firstIndex(of: 0x3A)
            let field = String(decoding: pending[lineStart..<(colon ?? lineEnd)], as: UTF8.self)
            var valueStart = colon.map { $0 + 1 } ?? lineEnd
            if valueStart < lineEnd, pending[valueStart] == 0x20 { valueStart += 1 }
            let value = String(decoding: pending[valueStart..<lineEnd], as: UTF8.self)
            if field == "event" {
                guard NativeEventCursor.isIdentifierBytes(value[...].utf8, maxLength: 64) else { throw NativeFailure.invalidRecord }; type = value
            } else if field == "id" {
                cursor = try NativeEventCursor.parse(value)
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
        guard remaining <= 1_048_576 else { throw NativeFailure.invalidRecord }
        return events
    }
}

final class NativeEventCollector: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = HTTPClientResponsePart
    private let ready: EventLoopPromise<Void>
    private let continuation: AsyncThrowingStream<NativeEvent, Error>.Continuation
    private let lease: BodyLease?
    private let origin: NativeEventOrigin
    private var ordinal: UInt64 = 0
    private var parser = NativeEventParser()
    private var opened = false
    private var finished = false
    private var timer: Scheduled<Void>?
    private var idleDeadline = NIODeadline.distantPast
    private weak var context: ChannelHandlerContext?
    private let idleTimeoutSeconds: Int64
    init(ready: EventLoopPromise<Void>, continuation: AsyncThrowingStream<NativeEvent, Error>.Continuation, lease: BodyLease?, origin: NativeEventOrigin, idleTimeoutSeconds: Int64 = 45) {
        self.ready = ready; self.continuation = continuation; self.lease = lease; self.origin = origin; self.idleTimeoutSeconds = idleTimeoutSeconds
    }
    func handlerAdded(context: ChannelHandlerContext) {
        self.context = context
        idleDeadline = context.eventLoop.now + .seconds(idleTimeoutSeconds)
        scheduleTimeout(context)
    }
    private func scheduleTimeout(_ context: ChannelHandlerContext) {
        // Each NIOTS scheduled task allocates a Dispatch timer. Move the deadline on reads and rearm only on expiry.
        timer = context.eventLoop.scheduleTask(deadline: idleDeadline) { [weak self] in
            guard let self, let context = self.context, !self.finished else { return }
            if context.eventLoop.now < self.idleDeadline { self.scheduleTimeout(context) }
            else { self.fail(context) }
        }
    }
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        guard !finished else { return }
        do {
            try lease?.requireValid()
            idleDeadline = context.eventLoop.now + .seconds(idleTimeoutSeconds)
            switch unwrapInboundIn(data) {
            case let .head(head):
                if head.status.code < 200 { return }
                guard head.status.code == 200 else { throw NativeFailure.unavailable }
                guard !opened, head.headers.count <= 64,
                      head.headers["content-type"].count == 1,
                      head.headers["content-type"].first?.lowercased().hasPrefix("text/event-stream") == true else { throw NativeFailure.invalidRecord }
                opened = true; ready.succeed(())
            case let .body(buffer):
                guard opened else { throw NativeFailure.invalidRecord }
                let chunk = buffer.withUnsafeReadableBytes { Data($0) }
                for event in try parser.feed(chunk) {
                    try lease?.requireValid()
                    guard ordinal < LinkBytes.maximumInteger else { throw NativeFailure.eventOverflow }
                    ordinal += 1
                    let received = NativeEvent(type: event.type, data: event.data, cursor: event.cursor,
                        provenance: NativeEventProvenance(origin: origin, ordinal: ordinal))
                    switch continuation.yield(received) {
                    case .enqueued: break
                    case .dropped: throw NativeFailure.eventOverflow
                    case .terminated: throw NativeFailure.unavailable
                    @unknown default: throw NativeFailure.unavailable
                    }
                }
            case .end: throw NativeFailure.unavailable
            }
        } catch { fail(context, error: (error as? NativeFailure) ?? .unavailable) }
    }
    func channelInactive(context: ChannelHandlerContext) { fail(context); context.fireChannelInactive() }
    func errorCaught(context: ChannelHandlerContext, error: Error) { fail(context) }
    func handlerRemoved(context: ChannelHandlerContext) { self.context = nil; finish(.unavailable) }
    private func finish(_ error: NativeFailure) {
        guard !finished else { return }
        finished = true; timer?.cancel()
        if !opened { ready.fail(error) }
        continuation.finish(throwing: error)
    }
    private func fail(_ context: ChannelHandlerContext, error: NativeFailure = .unavailable) {
        guard !finished else { return }
        finish(error)
        context.close(promise: nil)
    }
}
