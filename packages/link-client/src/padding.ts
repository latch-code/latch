import { Duplex } from 'node:stream'
import { PADDING, PaddingClock, PaddingDecoder, encodePaddingCell, type PaddingMode } from '@latch-code/link-wire'

/**
 * A shallow application transport. TLS, raw sockets and all timers share this connection's lifetime. Its clock starts
 * when the inner TLS is up, after both outer relay legs opened, so a bulk connection's 3.5 s grid outlasts their cover.
 */
export class PaddedStream extends Duplex {
  private readonly decoder = new PaddingDecoder()
  private readonly clock: PaddingClock
  private chunks: Buffer[] = []
  private headOffset = 0
  private pendingBytes = 0
  private heldChunkBytes = 0
  private flushed: ((error?: Error | null) => void) | undefined
  private readonly lowWaterListeners = new Set<() => void>()
  private payloadActivity?: () => void
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerAt = Number.POSITIVE_INFINITY
  private microtaskQueued = false
  private readonly active = new Set<object>()
  private blocked = false
  private permitted = () => true
  private sent = 0
  private useful = 0
  private cells = 0
  private dummies = 0
  constructor(
    private readonly transport: Duplex,
    private readonly role: 'host' | 'client',
    options?: { mode?: PaddingMode; outerCovered?: boolean },
  ) {
    super({ readableHighWaterMark: PADDING.queue, writableHighWaterMark: PADDING.queue / 2, allowHalfOpen: false })
    this.clock = new PaddingClock(role, performance.now(), options?.mode ?? 'adaptive', options?.outerCovered ?? false)
    transport.on('data', (chunk: Buffer) => {
      try {
        // A TLS/pipe read may contain multiple cells; decoding never assumes record boundaries.
        for (let at = 0; at < chunk.length; at += PADDING.queue) {
          for (const data of this.decoder.feed(chunk.subarray(at, at + PADDING.queue))) if (!this.push(data)) transport.pause()
        }
      } catch {
        this.destroy(new Error('Invalid padded transport'))
      }
    })
    transport.once('error', () => this.destroy(new Error('Padded transport closed')))
    transport.once('end', () => this.destroy())
    transport.once('close', () => this.destroy())
    this.schedule()
  }
  mode(): PaddingMode {
    return this.clock.currentMode()
  }
  setMode(mode: PaddingMode): void {
    if (this.clock.currentMode() === mode) return
    this.clock.setMode(mode)
    if (mode === 'strict') this.wake()
  }
  standby(): boolean {
    return this.clock.isStandby()
  }
  setStandby(standby: boolean): void {
    if (this.clock.isStandby() === standby) return
    this.clock.setStandby(standby)
    if (!standby) this.wake()
  }
  protect(): void {
    this.clock.protect(performance.now())
    this.wake()
  }
  protectUntil(deadline: number): void {
    this.clock.protect(performance.now(), deadline)
    this.wake()
  }
  queuedBytes(): number {
    return this.pendingBytes + Math.max(0, this.writableLength - this.heldChunkBytes)
  }
  onLowWater(listener: () => void): () => void {
    if (this.destroyed || this.lowWaterListeners.size >= 32) return () => {}
    this.lowWaterListeners.add(listener)
    return () => {
      this.lowWaterListeners.delete(listener)
    }
  }
  onPayloadActivity(listener: () => void): void {
    this.payloadActivity = listener
  }
  traffic(): { paddedBytes: number; payloadBytes: number; cells: number; dummyCells: number; bulkBytes: number } {
    return {
      paddedBytes: this.sent,
      payloadBytes: this.useful,
      cells: this.cells,
      dummyCells: this.dummies,
      bulkBytes: this.clock.bulkTotal(),
    }
  }
  enableBulk(): void {
    this.clock.enableBulk(performance.now())
    this.wake()
  }
  guard(check: () => boolean): void {
    this.permitted = check
  }
  getProtocol(): string | null {
    return 'getProtocol' in this.transport && typeof this.transport.getProtocol === 'function' ? String(this.transport.getProtocol()) : null
  }
  activity(key: object, value: boolean): void {
    if (value && (this.active.has(key) || this.active.size < 32)) this.active.add(key)
    else this.active.delete(key)
    if (value) this.wake()
  }
  isSessionReused(): boolean {
    return 'isSessionReused' in this.transport && typeof this.transport.isSessionReused === 'function'
      ? Boolean(this.transport.isSessionReused())
      : false
  }
  override _read(_size: number): void {
    this.transport.resume()
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (chunk.length > PADDING.queue * 4 || this.pendingBytes + chunk.length > PADDING.queue * 4) {
      callback(new Error('Padded write limit'))
      return
    }
    if (chunk.length > 0) {
      this.chunks.push(chunk)
      this.pendingBytes += chunk.length
      this.payloadActivity?.()
    }
    if (this.pendingBytes >= PADDING.queue / 2) {
      this.heldChunkBytes = chunk.length
      this.flushed = callback
    } else callback()
    this.wake()
  }
  private peekBytes(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0)
    const head = this.chunks[0]!
    const available = head.length - this.headOffset
    if (available >= length) return head.subarray(this.headOffset, this.headOffset + length)
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    for (let i = 0; i < this.chunks.length && copied < length; i++) {
      const source = this.chunks[i]!
      const start = i === 0 ? this.headOffset : 0
      const take = Math.min(source.length - start, length - copied)
      source.copy(out, copied, start, start + take)
      copied += take
    }
    return out
  }
  private consumeBytes(length: number): void {
    let remaining = length
    this.pendingBytes -= length
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0]!
      const available = head.length - this.headOffset
      if (remaining < available) {
        this.headOffset += remaining
        remaining = 0
      } else {
        remaining -= available
        this.chunks.shift()
        this.headOffset = 0
      }
    }
  }
  private arm(delay: number, at: number): void {
    clearTimeout(this.timer)
    this.timerAt = at
    this.timer = setTimeout(() => {
      this.timerAt = Number.POSITIVE_INFINITY
      this.schedule()
    }, delay)
    this.timer.unref()
  }
  private wake(): void {
    if (this.destroyed) return
    const now = performance.now()
    if (this.clock.unclocked(now)) {
      if (this.blocked || this.microtaskQueued) return
      clearTimeout(this.timer)
      this.timer = undefined
      this.timerAt = Number.POSITIVE_INFINITY
      this.microtaskQueued = true
      queueMicrotask(() => {
        this.microtaskQueued = false
        this.schedule()
      })
      return
    }
    const interval = this.role === 'host' ? PADDING.activeMs : PADDING.idleMs
    const target = (Math.floor(now / interval) + 1) * interval
    if (this.timerAt <= target) return
    this.arm(Math.max(0, target - now), target)
  }
  private schedule(): void {
    if (this.destroyed) return
    if (!this.permitted()) {
      this.destroy(new Error('Padded transport expired'))
      return
    }
    const now = performance.now(),
      unclocked = this.clock.unclocked(now)
    // Unclocked, the write callback asks for the next cell; clocked, a blocked slot is consumed and skipped.
    if (unclocked && this.blocked) return
    const next = this.clock.next(now, this.pendingBytes, this.active.size > 0)
    if (next.size && !this.blocked) {
      const length = Math.min(this.pendingBytes, next.size - 3),
        cell = encodePaddingCell(this.peekBytes(length), next.size === PADDING.large)
      this.blocked = true
      this.transport.write(cell, error => {
        this.blocked = false
        if (this.destroyed) return
        if (error) {
          this.destroy(new Error('Padded write failed'))
          return
        }
        this.clock.record(cell.length, performance.now())
        this.sent += cell.length
        this.useful += length
        this.cells++
        if (!length) this.dummies++
        if (length > 0) this.consumeBytes(length)
        if (this.pendingBytes < PADDING.queue / 2) {
          const done = this.flushed
          this.flushed = undefined
          this.heldChunkBytes = 0
          done?.()
        }
        if (this.queuedBytes() < PADDING.large && this.lowWaterListeners.size > 0) {
          const listeners = [...this.lowWaterListeners]
          this.lowWaterListeners.clear()
          for (const notify of listeners) notify()
        }
        if (this.clock.unclocked(performance.now())) this.wake()
      })
      if (unclocked) return
    }
    this.arm(next.wait, now + next.wait)
  }
  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    clearTimeout(this.timer)
    this.timerAt = Number.POSITIVE_INFINITY
    this.active.clear()
    this.lowWaterListeners.clear()
    for (const chunk of this.chunks) chunk.fill(0)
    this.chunks = []
    this.headOffset = 0
    this.pendingBytes = 0
    this.heldChunkBytes = 0
    const done = this.flushed
    this.flushed = undefined
    done?.(new Error('Padded transport closed'))
    this.transport.destroy()
    callback(error)
  }
}
