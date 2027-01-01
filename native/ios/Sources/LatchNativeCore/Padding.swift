import Foundation
import NIOCore

public enum NativePaddingWire {
    public static func cell(_ payload: Data, large: Bool = false) throws -> Data {
        let size = large ? 16_384 : 1024
        guard payload.count <= size - 3 else { throw NativeFailure.invalidRecord }
        var buffer = Data(count: size)
        buffer[0] = (large ? 128 : 0) | (payload.isEmpty ? 1 : 0)
        buffer[1] = UInt8((payload.count >> 8) & 0xFF)
        buffer[2] = UInt8(payload.count & 0xFF)
        if !payload.isEmpty { buffer.replaceSubrange(3..<(3 + payload.count), with: payload) }
        return buffer
    }
    public struct Decoder: Sendable {
        private var pending = Data()
        private var readOffset = 0
        public init() {}
        public mutating func feed(_ data: Data) throws -> [Data] {
            guard data.count <= 65_536 else { throw NativeFailure.invalidRecord }
            let unread = pending.count - readOffset
            if readOffset > 0, (unread == 0 || readOffset >= 32_768) {
                if unread == 0 { pending.removeAll(keepingCapacity: true) }
                else { pending = Data(pending.dropFirst(readOffset)) }
                readOffset = 0
            }
            pending.append(data)
            var output: [Data] = [], offset = readOffset
            while pending.count - offset >= 3 {
                let kind = pending[offset], size = kind & 128 == 0 ? 1024 : 16_384,
                    length = Int(pending[offset + 1]) * 256 + Int(pending[offset + 2])
                guard kind & 127 <= 1, length <= size - 3, (kind & 1 != 0) == (length == 0) else { throw NativeFailure.invalidRecord }
                if pending.count - offset < size { break }
                guard pending[(offset + 3 + length)..<(offset + size)].allSatisfy({ $0 == 0 }) else { throw NativeFailure.invalidRecord }
                if length > 0 { output.append(Data(pending[(offset + 3)..<(offset + 3 + length)])) }
                offset += size
            }
            readOffset = offset
            let remaining = pending.count - readOffset
            if remaining == 0 {
                pending.removeAll(keepingCapacity: true)
                readOffset = 0
            } else if readOffset >= 32_768 {
                pending = Data(pending.dropFirst(readOffset))
                readOffset = 0
            }
            guard remaining < 16_384 else { throw NativeFailure.invalidRecord }
            return output
        }
    }
}

public enum NativePaddingMode: String, Sendable, CaseIterable {
    case adaptive
    case strict
}

/**
 * The phone's cell schedule, with time passed in. Clocked, it follows the Host's rule in `PaddingClock` (link-wire): a
 * 40 ms grid while data is queued, was queued in the last 2 s, a protect hold is in force or large mode is on, otherwise
 * 250 ms (stepping down in `adaptive` mode to 2 s after 10 s idle and 10 s after 30 s idle, or 0 dummy cells in
 * background `standby`); small cells, large ones only from a 1 s boundary that found more than 4 KiB queued outside a
 * hold, and the 40 ms grid for 2 s past large mode, whenever the queue emptied inside it. Missed slots are skipped. One
 * difference: no large mode in the first 3.5 s, because the phone's outer cover has no flush receipt and its 64 KiB
 * queue holds fewer than four large cells if the framer stalls. (link-wire's `client` role, used by Node clients, stays
 * on 250 ms.) On a bulk connection, 3.5 s after the padding layer started (past both outer legs' cover), whole large
 * cells as soon as data is queued, capped by a token bucket, and once quiet the bulk total padded to its size bucket.
 */
public struct NativePaddingPacer: Sendable {
    public static let large = 16_384, small = 1024, gridMs: UInt64 = 250, activeGridMs: UInt64 = 40, activeHoldMs: UInt64 = 2000
    public static let idleTier1Ms: UInt64 = 10_000, idleTier2Ms: UInt64 = 30_000, idleSlowMs: UInt64 = 2_000, idleStandbyMs: UInt64 = 10_000
    /** Cell size is decided only at multiples of this, as `PADDING.modeMs` (link-wire). */
    public static let modeMs: UInt64 = 1000
    public static let bulkDelayMs: UInt64 = 3500, bulkRate = 12 * 1024 * 1024, bulkBurst = 4 * 1024 * 1024
    public static let bulkQuietMs: UInt64 = 1000, bucketBase = 262_144
    /** The smallest size bucket at or above `bytes`: 256 KiB, then each ×1.25 rounded up to whole large cells. */
    public static func bucket(_ bytes: Int) -> Int {
        var bucket = bucketBase
        while bucket < bytes { bucket = (bucket * 5 + 4 * large - 1) / (4 * large) * large }
        return bucket
    }
    private let opened: UInt64
    public private(set) var mode: NativePaddingMode
    private var outerCovered: Bool
    public private(set) var standby = false
    private var holdUntil: UInt64 = 0, largeUntil: UInt64 = 0, activeUntil: UInt64 = 0, modeBucket: UInt64, lastSlot: UInt64
    public private(set) var bulk = false
    private var tokens = 0.0, refilled: UInt64 = 0, busyAt: UInt64 = 0
    public private(set) var bulkBytes = 0
    public init(openedMs: UInt64, mode: NativePaddingMode = .strict, outerCovered: Bool? = nil) {
        opened = openedMs
        self.mode = mode
        self.outerCovered = outerCovered ?? (mode == .strict)
        modeBucket = openedMs / Self.modeMs
        lastSlot = openedMs / Self.activeGridMs * Self.activeGridMs
    }
    public mutating func setMode(_ mode: NativePaddingMode) { self.mode = mode }
    public mutating func setOuterCovered(_ outerCovered: Bool) { self.outerCovered = outerCovered }
    public mutating func setStandby(_ standby: Bool) { self.standby = standby }
    public mutating func protect(nowMs: UInt64) { holdUntil = max(holdUntil, nowMs + 15_000) }
    public mutating func enableBulk(nowMs: UInt64) {
        guard !bulk else { return }
        bulk = true; tokens = Double(Self.bulkBurst); refilled = nowMs; busyAt = nowMs
    }
    public func unclocked(nowMs: UInt64) -> Bool { bulk && nowMs >= opened + Self.bulkDelayMs }
    /** On the 40 ms grid now: what decides when a queued write or a hold may go sooner than the 250 ms grid. */
    public func active(nowMs: UInt64) -> Bool { nowMs < max(activeUntil, holdUntil, largeUntil) }
    /**
     * Clocked: the cell this slot sends (0 when this slot already sent one) and how long until the next slot. Asked again
     * at any time it answers for the current slot only, so a late timer sends one cell, never the slots it missed.
     */
    public mutating func clocked(nowMs: UInt64, queued: Int) -> (size: Int, waitMs: UInt64) {
        if queued > 0 { activeUntil = max(activeUntil, nowMs + Self.activeHoldMs) }
        if bulk, queued > 0 { busyAt = nowMs }
        let covered = outerCovered && nowMs < opened + Self.bulkDelayMs
        let adaptiveLarge = mode == .adaptive && !covered && queued > Self.small - 3
        let current = nowMs / Self.modeMs
        if current > modeBucket {
            modeBucket = current
            if mode == .strict && !covered && nowMs >= holdUntil && queued > 4096 {
                largeUntil = (current + 1) * Self.modeMs
                activeUntil = max(activeUntil, largeUntil + Self.activeHoldMs)
            }
        }
        let isActive = adaptiveLarge || active(nowMs: nowMs)
        if !isActive, mode == .adaptive, standby {
            return (0, Self.idleStandbyMs)
        }
        let interval = intervalFor(nowMs: nowMs, active: isActive), slot = nowMs / interval * interval
        let useLarge = adaptiveLarge || (mode == .strict && !covered && nowMs < largeUntil)
        let size = slot > lastSlot ? (useLarge ? Self.large : Self.small) : 0
        if size > 0 { lastSlot = slot }
        return (size, max(1, (nowMs / interval + 1) * interval - nowMs))
    }
    private func intervalFor(nowMs: UInt64, active: Bool) -> UInt64 {
        if active { return Self.activeGridMs }
        if mode == .strict { return Self.gridMs }
        let idleAt = max(opened, max(activeUntil, max(holdUntil, largeUntil)))
        let idleFor = nowMs > idleAt ? nowMs - idleAt : 0
        if idleFor >= Self.idleTier2Ms { return Self.idleStandbyMs }
        if idleFor >= Self.idleTier1Ms { return Self.idleSlowMs }
        return Self.gridMs
    }
    /** Unclocked: a large cell now, or nothing and how long until it is worth asking again. */
    public mutating func next(nowMs: UInt64, queued: Int) -> (size: Int, waitMs: UInt64) {
        refill(nowMs)
        if queued > 0 { busyAt = nowMs }
        let quietAt = busyAt + Self.bulkQuietMs, owed = queued == 0 && nowMs >= quietAt && bulkBytes < Self.bucket(bulkBytes)
        if queued == 0 && !owed { return (0, nowMs >= quietAt ? Self.gridMs : max(1, min(Self.gridMs, quietAt - nowMs))) }
        if tokens < Double(Self.large) { return (0, max(1, UInt64(((Double(Self.large) - tokens) * 1000 / Double(Self.bulkRate)).rounded(.up)))) }
        return (Self.large, 0)
    }
    /** A bulk connection whose total has not reached its size bucket yet: it still owes dummy cells once quiet. */
    public var owesPadding: Bool { bulk && bulkBytes < Self.bucket(bulkBytes) }
    /** A cell went out: a bulk large cell spends tokens and counts towards the size bucket. */
    public mutating func record(size: Int, nowMs: UInt64) {
        guard bulk, size == Self.large else { return }
        refill(nowMs); tokens -= Double(size); bulkBytes += size
    }
    private mutating func refill(_ nowMs: UInt64) {
        tokens = min(Double(Self.bulkBurst), tokens + Double(nowMs - min(nowMs, refilled)) * Double(Self.bulkRate) / 1000); refilled = max(refilled, nowMs)
    }
}

/**
 * Client HTTP/2 bytes, including automatic flow control, share one clock below the entire pipeline: the pacer's 40 ms
 * grid while active, 250 ms otherwise (or adaptive step-down / standby); a write or a protect re-arms the timer to the
 * next 40 ms slot. A bulk connection's queue may hold the Host's 4 MiB connection window plus 64 KiB: NIO never writes
 * more DATA than that window.
 */
final class NativePaddingHandler: ChannelDuplexHandler, @unchecked Sendable {
    typealias InboundIn = ByteBuffer
    typealias InboundOut = ByteBuffer
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = ByteBuffer
    static let bulkQueue = 4 * 1024 * 1024 + 65_536
    private struct Pending { var bytes: ByteBuffer; let promise: EventLoopPromise<Void>? }
    private var decoder = NativePaddingWire.Decoder()
    private var pending: [Pending] = []
    private var pendingHead = 0
    private var pendingCount: Int { pending.count - pendingHead }
    private var queued = 0
    private var limit = 262_144, entries = 512
    private var pacer: NativePaddingPacer
    private var permitted: (@Sendable () -> Bool)?
    private var timer: Scheduled<Void>?
    private var timerAt: UInt64 = .max
    private var wakeup: Scheduled<Void>?
    private var inboundAt: UInt64
    private var stopped = false
    private weak var context: ChannelHandlerContext?
    init(mode: NativePaddingMode = .adaptive, outerCovered: Bool? = nil) {
        let now = NIODeadline.now().uptimeNanoseconds / 1_000_000
        pacer = NativePaddingPacer(openedMs: now, mode: mode, outerCovered: outerCovered)
        inboundAt = now
    }
    func setMode(_ mode: NativePaddingMode) {
        guard pacer.mode != mode else { return }
        pacer.setMode(mode)
        if mode == .strict, let context { rearmGrid(context) }
    }
    func setStandby(_ standby: Bool) {
        guard pacer.standby != standby else { return }
        pacer.setStandby(standby)
        // Wake onto the 40 ms active slot on foreground return instead of waiting up to 250 ms for the idle grid.
        if !standby, let context { rearm(context) }
    }
    func protect() { pacer.protect(nowMs: milliseconds()); if let context { rearm(context) } }
    /** Activated by the Host's answer; before every unclocked cell `permitted` is checked, and a refusal drops the queue. */
    func bulk(permitted: @escaping @Sendable () -> Bool) {
        self.permitted = permitted; limit = Self.bulkQueue; entries = 1024
        pacer.enableBulk(nowMs: milliseconds())
    }
    func inboundIdleMs() -> UInt64 { milliseconds() - min(milliseconds(), inboundAt) }
    /** Nothing queued and, on a bulk connection, its total padded to its size bucket: an upload's end padding went. */
    func outboundSettled() -> Bool { queued == 0 && !pacer.owesPadding }
    private func milliseconds() -> UInt64 { NIODeadline.now().uptimeNanoseconds / 1_000_000 }
    func handlerAdded(context: ChannelHandlerContext) { self.context = context; schedule(context, in: NativePaddingPacer.gridMs - milliseconds() % NativePaddingPacer.gridMs) }
    private func schedule(_ context: ChannelHandlerContext, in delay: UInt64) {
        guard !stopped else { return }
        timer?.cancel()
        let now = milliseconds()
        timerAt = now &+ delay
        timer = context.eventLoop.scheduleTask(in: .milliseconds(Int64(delay))) { [self] in
            self.timerAt = .max
            if let context = self.context { tick(context) }
        }
    }
    /** Queued bytes or a hold: the next 40 ms slot, as the Host's `wake()`; never pushes an already-sooner slot back. */
    private func rearm(_ context: ChannelHandlerContext) {
        let now = milliseconds()
        guard !stopped, !pacer.unclocked(nowMs: now) else { return }
        let delay = NativePaddingPacer.activeGridMs - now % NativePaddingPacer.activeGridMs
        let target = now &+ delay
        guard target < timerAt else { return }
        schedule(context, in: delay)
    }
    /** Leaving standby or switching back to strict: wake at the next 250 ms grid boundary if timer is sleeping longer. */
    private func rearmGrid(_ context: ChannelHandlerContext) {
        let now = milliseconds()
        guard !stopped, !pacer.unclocked(nowMs: now) else { return }
        let delay = NativePaddingPacer.gridMs - now % NativePaddingPacer.gridMs
        let target = now &+ delay
        guard target < timerAt else { return }
        schedule(context, in: delay)
    }
    private func tick(_ context: ChannelHandlerContext) {
        guard !stopped, context.channel.isActive else { return }
        let now = milliseconds()
        if pacer.unclocked(nowMs: now) { drain(context); schedule(context, in: NativePaddingPacer.gridMs - now % NativePaddingPacer.gridMs); return }
        // Network backpressure consumes a slot; a late timer sends one cell for the slot it is in. No catch-up burst.
        let next = pacer.clocked(nowMs: now, queued: queued)
        if next.size > 0, context.channel.isWritable { send(context, size: next.size, now: now) }
        schedule(context, in: next.waitMs)
    }
    private func send(_ context: ChannelHandlerContext, size: Int, now: UInt64) {
        let large = size == NativePaddingPacer.large, capacity = size - 3
        var payload = Data(), completed: [EventLoopPromise<Void>] = []
        payload.reserveCapacity(min(capacity, queued))
        while payload.count < capacity, pendingHead < pending.count {
            let amount = min(capacity - payload.count, pending[pendingHead].bytes.readableBytes)
            if let slice = pending[pendingHead].bytes.readSlice(length: amount) {
                slice.withUnsafeReadableBytes { raw in
                    if let base = raw.baseAddress, raw.count > 0 {
                        payload.append(base.assumingMemoryBound(to: UInt8.self), count: raw.count)
                    }
                }
                queued -= amount
            }
            if pending[pendingHead].bytes.readableBytes == 0 {
                if let promise = pending[pendingHead].promise { completed.append(promise) }
                pendingHead += 1
            }
        }
        if pendingHead == pending.count {
            pending.removeAll(keepingCapacity: true)
            pendingHead = 0
        } else if pendingHead >= 32 {
            pending.removeFirst(pendingHead)
            pendingHead = 0
        }
        do {
            var buffer = context.channel.allocator.buffer(capacity: size)
            buffer.writeBytes(try NativePaddingWire.cell(payload, large: large))
            let written = context.eventLoop.makePromise(of: Void.self)
            let promises = completed
            written.futureResult.whenComplete { [self] result in
                for promise in promises { promise.completeWith(result) }
                if case .failure = result, !stopped, let context = self.context { fail(context) }
            }
            pacer.record(size: size, nowMs: now)
            context.writeAndFlush(wrapOutboundOut(buffer), promise: written)
        } catch { for promise in completed { promise.fail(NativeFailure.unavailable) }; fail(context) }
    }
    /** Unclocked: cells while TLS accepts them and tokens last; a later wakeup for tokens or the quiet padding. */
    private func drain(_ context: ChannelHandlerContext) {
        guard !stopped, context.channel.isActive else { return }
        wakeup?.cancel(); wakeup = nil
        while context.channel.isWritable {
            let now = milliseconds(), next = pacer.next(nowMs: now, queued: queued)
            guard next.size > 0 else {
                if next.waitMs < NativePaddingPacer.gridMs {
                    wakeup = context.eventLoop.scheduleTask(in: .milliseconds(Int64(next.waitMs))) { [self] in if let context = self.context { drain(context) } }
                }
                return
            }
            guard permitted?() ?? true else { fail(context); return }
            send(context, size: next.size, now: now)
            if stopped { return }
        }
    }
    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        let bytes = unwrapOutboundIn(data)
        guard !stopped, bytes.readableBytes <= limit - queued, pendingCount < entries else { promise?.fail(NativeFailure.unavailable); fail(context); return }
        queued += bytes.readableBytes; pending.append(Pending(bytes: bytes, promise: promise))
        rearm(context)
    }
    /** Clocked, only the fixed timer flushes TLS cells; unclocked, a flush sends at once. */
    func flush(context: ChannelHandlerContext) { if pacer.unclocked(nowMs: milliseconds()) { drain(context) } }
    func channelWritabilityChanged(context: ChannelHandlerContext) {
        if context.channel.isWritable, pacer.unclocked(nowMs: milliseconds()) { drain(context) }
        context.fireChannelWritabilityChanged()
    }
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        var input = unwrapInboundIn(data)
        inboundAt = milliseconds()
        do {
            while input.readableBytes > 0 {
                guard let slice = input.readSlice(length: min(input.readableBytes, 65_536)) else { throw NativeFailure.invalidRecord }
                let chunk = slice.withUnsafeReadableBytes { Data($0) }
                for payload in try decoder.feed(chunk) {
                    var buffer = context.channel.allocator.buffer(capacity: payload.count); buffer.writeBytes(payload)
                    context.fireChannelRead(wrapInboundOut(buffer))
                }
            }
        } catch { fail(context) }
    }
    func channelInactive(context: ChannelHandlerContext) { settle(); context.fireChannelInactive() }
    func handlerRemoved(context: ChannelHandlerContext) { settle(); self.context = nil }
    private func settle() {
        stopped = true; timer?.cancel(); timer = nil; timerAt = .max; wakeup?.cancel(); wakeup = nil
        if pendingHead < pending.count {
            for entry in pending[pendingHead...] { entry.promise?.fail(NativeFailure.unavailable) }
        }
        pending.removeAll(); pendingHead = 0; queued = 0
    }
    private func fail(_ context: ChannelHandlerContext) { settle(); context.close(promise: nil) }
}
