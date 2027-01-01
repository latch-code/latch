import { constants, createHash, randomBytes, X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import type { Duplex } from 'node:stream'
import { checkServerIdentity, connect as tlsConnect } from 'node:tls'
import { isIP, type LookupFunction } from 'node:net'
import {
  decodeMessage,
  decodeTextKeepalive,
  EDGE_RELAY,
  encodeFrame,
  encodeMessage,
  encodeTextKeepalive,
  equal,
  RELAY_TEXT_PING,
  RELAY_TEXT_PONG,
  relayWireVersion,
  WebSocketParser,
  type PaddingMode,
  type RelayMessage,
  type RelayTransportProfile,
  type RelayWireVersion,
} from '@latch-code/link-wire'
import { RelayOuterPadding } from './relay-outer-padding.ts'

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/u

function safeErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : undefined
}

function codedError(message: string, code?: string): Error {
  const error = new Error(message) as Error & { code?: string }
  if (code && SAFE_ERROR_CODE.test(code)) error.code = code
  return error
}

export class RelayClosed extends Error {
  readonly closeCode: number
  readonly code?: string
  constructor(code: number, reasonCode?: string) {
    super('Relay transport closed')
    this.closeCode = code
    const resolved = reasonCode ?? (code === 1000 ? undefined : `RELAY_CLOSE_${code}`)
    if (resolved && SAFE_ERROR_CODE.test(resolved)) this.code = resolved
  }
}

interface RelaySocketPolicy {
  version?: RelayWireVersion
  outerPadding?: boolean
  outerPaddingStartedAt?: number
  supportsDataStandby?: boolean
  outerCoverSkipped?: boolean
  permitted?(): boolean
  beforeReceive?(bytes: number): Promise<boolean>
  beforeWrite?(bytes: number): Promise<boolean>
  sendHighWaterMark?(): number
  receiveHighWaterMark?(): number
  sendTimeoutMs?: number
  pingIntervalMs?: number
  deadAfterMs?: number
  /** When set, a client-sent ping closes the socket if no frame arrives within this window. */
  pongTimeoutMs?: number
  /**
   * Edge kind: the edge, not the node, answers WebSocket pings. Keep-alive is then an application PING the node answers
   * with PONG, and only relay messages count as signs of life.
   */
  applicationPing?: boolean
  /**
   * Hibernatable edge control socket: send exact text `'latch-ping'` answered with `'latch-pong'` at Cloudflare edge
   * via WebSocket AutoResponse without waking the Durable Object.
   */
  textPing?: boolean
}
const EDGE_PING_MIN_SPACING_MS = 16_000
const TEXT_PING_MIN_SPACING_MS = 2_000
interface ReceivedFrame {
  message: RelayMessage
  payloadBytes: number
  wireBytes: number
}
export class RelaySocket {
  readonly closed: Promise<void>
  readonly supportsDataStandby: boolean
  readonly outerCoverSkipped: boolean
  readonly usesOuterPadding: boolean
  private readonly stream: Duplex
  private readonly outgoingMask: boolean
  private readonly parser: WebSocketParser
  private readonly queue: ReceivedFrame[] = []
  private waiter?: { resolve(value: ReceivedFrame): void; reject(error: Error): void }
  private failure?: Error
  private bytes = 0
  private heartbeat?: ReturnType<typeof setTimeout>
  private pongTimer?: ReturnType<typeof setTimeout>
  private deferredProbeTimer?: ReturnType<typeof setTimeout>
  private spliced = false
  private lastSeenMono = performance.now()
  private lastSeenWall = Date.now()
  private lastPingMono = -Infinity
  private lastPingWall = -Infinity
  private pingPending = false
  private seenCount = 0
  private probeTimer?: ReturnType<typeof setTimeout>
  private readonly policy: RelaySocketPolicy
  private sends: Promise<void> = Promise.resolve()
  private readonly writeBatch: Array<{ frame: Uint8Array; resolve(): void; reject(error: Error): void }> = []
  private batchScheduled = false
  private flushing = false
  private queuedSendBytes = 0
  private writtenBytes = 0
  private readonly actualWrites = new Set<Promise<void>>()
  private actualWriteBytes = 0
  private readWireBytes = 0
  private readPaddingBytes = 0
  private readonly outer?: RelayOuterPadding
  private outerDone = false
  private receiving = false
  private validWrite: () => boolean = () => true
  constructor(stream: Duplex, client: boolean, head?: Uint8Array, policy: RelaySocketPolicy = {}) {
    this.stream = stream
    this.closed = new Promise(resolve => {
      const settled = () => {
        void Promise.all([this.sends.catch(() => {}), this.outer?.settled()]).then(async () => {
          while (this.actualWrites.size) await Promise.all([...this.actualWrites])
          resolve()
        })
      }
      if (stream.closed) settled()
      else stream.once('close', settled)
    })
    this.policy = policy
    this.supportsDataStandby = Boolean(policy.supportsDataStandby)
    this.outerCoverSkipped = Boolean(policy.outerCoverSkipped)
    this.usesOuterPadding = Boolean(policy.outerPadding)
    this.outgoingMask = client
    this.parser = new WebSocketParser(!client, { allowTextPing: Boolean(policy.textPing) })
    if (policy.outerPadding) {
      if (policy.version !== 2) throw new RangeError('Outer padding requires relay v2')
      this.outer = new RelayOuterPadding({
        client,
        write: bytes => this.writeFrame(bytes),
        valid: () => this.canWrite(),
        fail: () => this.close(4302),
        maximumTickBytes: () => this.policy.sendHighWaterMark?.() ?? 32_768,
        ...(policy.outerPaddingStartedAt !== undefined ? { startedAt: policy.outerPaddingStartedAt } : {}),
      })
    }
    this.scheduleHeartbeat()
    stream.on('data', (chunk: Buffer) => this.feed(chunk))
    stream.on('error', error => this.finish(codedError('Relay transport failed', safeErrorCode(error) ?? 'RELAY_TRANSPORT_ERROR')))
    stream.on('close', () => this.finish(new Error('Relay transport closed')))
    if (head?.length) this.feed(head)
  }
  private elapsedSince(mono: number, wall: number): number {
    if (!Number.isFinite(mono)) return Infinity
    return Math.max(performance.now() - mono, Math.max(0, Date.now() - wall))
  }
  private scheduleHeartbeat(delayMs = this.policy.pingIntervalMs ?? 20_000): void {
    if (this.heartbeat) clearTimeout(this.heartbeat)
    if (this.failure || this.spliced) {
      this.heartbeat = undefined
      return
    }
    this.heartbeat = setTimeout(() => {
      this.heartbeat = undefined
      if (this.failure || this.spliced) return
      if (this.elapsedSince(this.lastSeenMono, this.lastSeenWall) > (this.policy.deadAfterMs ?? 60_000)) {
        this.close(1001)
        return
      }
      if (!this.policy.applicationPing || this.outgoingMask) {
        this.sendPing()
      }
      this.scheduleHeartbeat()
    }, delayMs)
    this.heartbeat.unref()
  }
  private sendPing(): void {
    this.lastPingMono = performance.now()
    this.lastPingWall = Date.now()
    this.pingPending = true
    if (this.policy.pongTimeoutMs && this.outgoingMask && !this.probeTimer) {
      const baseline = this.seenCount
      if (this.pongTimer) clearTimeout(this.pongTimer)
      this.pongTimer = setTimeout(() => {
        this.pongTimer = undefined
        if (!this.failure && !this.spliced && this.seenCount === baseline) this.close(1001)
      }, this.policy.pongTimeoutMs)
      this.pongTimer.unref()
    }
    void (
      this.policy.textPing
        ? this.writeFrame(encodeTextKeepalive(RELAY_TEXT_PING, this.outgoingMask ? randomBytes(4) : undefined))
        : this.policy.applicationPing
          ? this.send({ type: 'ping' })
          : this.writeFrame(encodeFrame({ opcode: 9, payload: new Uint8Array() }, this.outgoingMask ? randomBytes(4) : undefined))
    ).catch(() => this.close(4302))
  }
  private feed(chunk: Uint8Array): void {
    try {
      if (this.policy.permitted?.() === false) throw new Error('Relay egress unavailable')
      const consumed = this.parser.feedWhile(chunk, frame => {
        const frameBytes =
          frame.payload.length + (frame.payload.length <= 125 ? 2 : frame.payload.length <= 65535 ? 4 : 10) + (this.outgoingMask ? 0 : 4)
        this.readWireBytes += frameBytes
        if (!this.policy.applicationPing || frame.opcode === 2 || frame.opcode === 8 || (this.policy.textPing && frame.opcode === 1)) {
          this.lastSeenMono = performance.now()
          this.lastSeenWall = Date.now()
          this.pingPending = false
          this.seenCount++
          if (this.probeTimer) {
            clearTimeout(this.probeTimer)
            this.probeTimer = undefined
          }
          if (this.pongTimer) {
            clearTimeout(this.pongTimer)
            this.pongTimer = undefined
          }
        }
        if (frame.opcode === 1) {
          const kind = decodeTextKeepalive(frame.payload)
          if (!this.policy.textPing || !kind) throw new Error('Unexpected text frame')
          if (kind === RELAY_TEXT_PING && !this.outgoingMask) {
            void this.writeFrame(encodeTextKeepalive(RELAY_TEXT_PONG)).catch(() => this.close(4302))
          }
          return true
        }
        if (frame.opcode === 8) {
          if (frame.payload.length === 1) throw new Error('Invalid relay close')
          const code = frame.payload.length ? frame.payload[0]! * 256 + frame.payload[1]! : 1000
          if (!([1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(code) || (code >= 3000 && code <= 4999)))
            throw new Error('Invalid relay close code')
          new TextDecoder('utf-8', { fatal: true }).decode(frame.payload.slice(2))
          this.close(code)
          return false
        }
        if (frame.opcode === 9) {
          void this.writeFrame(encodeFrame({ opcode: 10, payload: frame.payload }, this.outgoingMask ? randomBytes(4) : undefined)).catch(
            () => this.close(4302),
          )
          return true
        }
        if (frame.opcode === 10) return true
        const message = decodeMessage(frame.payload, this.policy.version, 'owned')
        if (message.type === 'pad') this.readPaddingBytes += frameBytes
        if (message.type === 'pad' && this.outgoingMask && !this.policy.beforeReceive) return true
        if (message.type === 'pong' && this.policy.applicationPing && this.outgoingMask) return true
        // The queue holds payload bytes, while traffic accounting includes the WebSocket header and mask.
        const incoming = { message, payloadBytes: frame.payload.length, wireBytes: frameBytes }
        if (this.waiter) {
          const waiter = this.waiter
          this.waiter = undefined
          waiter.resolve(incoming)
        } else {
          this.bytes += frame.payload.length
          const maxBytes = Math.max(131_072, this.policy.receiveHighWaterMark?.() ?? 262_144)
          if (this.queue.length >= 16 || this.bytes > maxBytes) throw new RangeError('Relay receive limit')
          this.queue.push(incoming)
          if (this.queue.length >= 8 || this.bytes >= (this.policy.receiveHighWaterMark?.() ?? 131_072)) {
            this.stream.pause()
            if (this.spliced || Boolean(this.policy.outerPadding) || message.type === 'pad') return false
          }
        }
        return true
      })
      // pause() only affects future reads. Put the unparsed suffix ahead of those reads, without
      // decoding it into more queue entries or charging its wire bytes twice.
      if (!this.failure && consumed < chunk.length) this.stream.unshift(chunk.subarray(consumed))
    } catch {
      this.close(4400)
    }
  }
  async receive(timeoutMs = 30_000): Promise<RelayMessage> {
    if (this.receiving) throw new Error('Relay receive already pending')
    this.receiving = true
    const deadline = timeoutMs > 0 ? performance.now() + timeoutMs : Infinity
    try {
      for (;;) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          this.close(4102)
          throw new Error('Relay receive timed out')
        }
        const { message, wireBytes } = await this.nextMessage(Number.isFinite(remaining) ? remaining : 0)
        if (this.policy.beforeReceive && !(await this.policy.beforeReceive(wireBytes))) {
          this.close(4302)
          throw new Error('Relay traffic unavailable')
        }
        if (this.policy.permitted?.() === false) {
          this.close(4302)
          throw new Error('Relay egress unavailable')
        }
        if (message.type === 'pad' && this.outgoingMask) continue
        return message
      }
    } finally {
      this.receiving = false
    }
  }
  private async nextMessage(timeoutMs: number): Promise<ReceivedFrame> {
    if (this.waiter) throw new Error('Relay receive already pending')
    const incoming = this.queue.shift()
    if (incoming) {
      this.bytes -= incoming.payloadBytes
      if (this.queue.length <= 4 && this.bytes < (this.policy.receiveHighWaterMark?.() ?? 131_072)) this.stream.resume()
      return incoming
    }
    if (this.failure) throw this.failure
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.waiter = undefined
              this.close(4102)
              reject(new Error('Relay receive timed out'))
            }, timeoutMs)
          : undefined
      timer?.unref()
      this.waiter = {
        resolve(value) {
          clearTimeout(timer)
          resolve(value)
        },
        reject(error) {
          clearTimeout(timer)
          reject(error)
        },
      }
    })
  }
  async send(message: RelayMessage): Promise<void> {
    if (this.outer && !this.outerDone && this.outer.isDone()) this.outerDone = true
    const outer = this.outer && !this.outerDone ? this.outer : undefined
    if (outer && message.type === 'data' && message.data.length > 12_000) {
      if (message.data.length > 16_384) throw new RangeError('DATA too large')
      await Promise.all([
        this.send({ type: 'data', data: message.data.subarray(0, 12_000) }),
        this.send({ type: 'data', data: message.data.subarray(12_000) }),
      ])
      return
    }
    const frame = encodeFrame(
      { opcode: 2, payload: encodeMessage(message, this.policy.version) },
      this.outgoingMask ? randomBytes(4) : undefined,
    )
    await (outer ? outer.write(frame) : this.writeFrame(frame))
  }
  private writeFrame(frame: Uint8Array): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    const limit = this.policy.sendHighWaterMark?.() ?? 131_072
    if (this.queuedSendBytes + frame.length > limit + 32 || this.stream.writableLength > limit) {
      this.close(4302, 'RELAY_SEND_LIMIT')
      return Promise.reject(codedError('Relay send limit', 'RELAY_SEND_LIMIT'))
    }
    this.queuedSendBytes += frame.length
    return new Promise<void>((resolve, reject) => {
      this.writeBatch.push({ frame, resolve, reject })
      if (!this.flushing && !this.batchScheduled) {
        this.batchScheduled = true
        this.sends = this.sends.then(() => this.flushWriteBatch()).catch(() => {})
      }
    })
  }
  private async flushWriteBatch(): Promise<void> {
    this.batchScheduled = false
    this.flushing = true
    try {
      while (this.writeBatch.length > 0) {
        let count = 1
        let totalBytes = this.writeBatch[0]!.frame.length
        while (count < this.writeBatch.length && totalBytes + this.writeBatch[count]!.frame.length <= 16_384) {
          totalBytes += this.writeBatch[count]!.frame.length
          count++
        }
        const entries = this.writeBatch.splice(0, count)
        const combined = entries.length === 1 ? entries[0]!.frame : Buffer.concat(entries.map(item => item.frame))
        try {
          if (this.failure || !this.canWrite()) {
            this.close(4302, 'RELAY_WRITE_GUARD')
            throw this.failure ?? codedError('Relay write unavailable', 'RELAY_WRITE_GUARD')
          }
          if (this.policy.beforeWrite && !(await this.policy.beforeWrite(combined.length))) {
            this.close(4302, 'RELAY_TRAFFIC_LIMIT')
            throw codedError('Relay traffic unavailable', 'RELAY_TRAFFIC_LIMIT')
          }
          if (this.failure || !this.canWrite()) {
            this.close(4302, 'RELAY_WRITE_GUARD')
            throw this.failure ?? codedError('Relay write unavailable', 'RELAY_WRITE_GUARD')
          }
          await new Promise<void>((resolve, reject) => {
            let completed!: () => void
            const actual = new Promise<void>(done => {
              completed = done
            })
            this.actualWrites.add(actual)
            this.actualWriteBytes += combined.length
            void actual.then(() => {
              this.actualWrites.delete(actual)
              this.actualWriteBytes -= combined.length
            })
            const timer = setTimeout(() => {
              this.stream.off('drain', onDrain)
              this.close(4302, 'RELAY_SEND_STALLED')
              reject(codedError('Relay send stalled', 'RELAY_SEND_STALLED'))
            }, this.policy.sendTimeoutMs ?? 3000)
            let writeDone = false
            let waitingDrain = false
            const finish = () => {
              clearTimeout(timer)
              this.stream.off('drain', onDrain)
              completed()
              this.writtenBytes += combined.length
              resolve()
            }
            const onDrain = () => {
              waitingDrain = false
              if (writeDone) finish()
            }
            const ok = this.stream.write(combined, error => {
              writeDone = true
              if (error) {
                clearTimeout(timer)
                this.stream.off('drain', onDrain)
                completed()
                reject(codedError('Relay send failed', safeErrorCode(error) ?? 'RELAY_SEND_FAILED'))
                return
              }
              if (!waitingDrain || this.failure || this.stream.destroyed || this.stream.writableLength === 0) {
                finish()
              }
            })
            if (!ok && !writeDone && !this.failure && !this.stream.destroyed) {
              waitingDrain = true
              this.stream.once('drain', onDrain)
            }
          })
          this.queuedSendBytes -= combined.length
          for (const entry of entries) entry.resolve()
        } catch (error) {
          this.queuedSendBytes -= combined.length
          const err = error instanceof Error ? error : new Error('Relay send failed')
          for (const entry of entries) entry.reject(err)
          for (const pending of this.writeBatch.splice(0)) {
            this.queuedSendBytes -= pending.frame.length
            pending.reject(err)
          }
          throw err
        }
      }
    } finally {
      this.flushing = false
    }
  }
  metrics(): {
    bufferedBytes: number
    pendingWriteBytes: number
    writtenBytes: number
    coverActive: boolean
    readWireBytes: number
    readPaddingBytes: number
    paddingWrittenBytes: number
    coverBatches: number
  } {
    if (this.outer && !this.outerDone && this.outer.isDone()) this.outerDone = true
    const outer = this.outer?.statistics()
    const pending = Math.max(this.queuedSendBytes, this.actualWriteBytes)
    const coverActive = Boolean(this.outer && !this.outerDone)
    return {
      bufferedBytes:
        this.bytes
        + this.parser.bufferedBytes
        + this.stream.readableLength
        + pending
        + (this.outer?.bufferedBytes() ?? 0)
        + this.stream.writableLength,
      pendingWriteBytes: pending + (this.outer?.bufferedBytes() ?? 0),
      writtenBytes: this.writtenBytes,
      coverActive,
      readWireBytes: this.readWireBytes,
      readPaddingBytes: this.readPaddingBytes,
      paddingWrittenBytes: outer?.paddingBytes ?? 0,
      coverBatches: outer?.batches ?? 0,
    }
  }
  /**
   * Sends a ping and closes the socket if no frame arrives within `timeoutMs` (half-open sleep recovery).
   * Respects edge relays' minimum application-PING spacing so rapid wake/network probes never trigger a 4400 close.
   */
  probe(timeoutMs = 5_000): void {
    if (this.failure || this.spliced || (this.policy.applicationPing && !this.outgoingMask)) return
    if (this.deferredProbeTimer) {
      clearTimeout(this.deferredProbeTimer)
      this.deferredProbeTimer = undefined
    }
    const minSpacing = this.policy.textPing ? TEXT_PING_MIN_SPACING_MS : this.policy.applicationPing ? EDGE_PING_MIN_SPACING_MS : 0
    const sincePing = this.elapsedSince(this.lastPingMono, this.lastPingWall)
    const armDeadline = () => {
      const baseline = this.seenCount
      if (this.probeTimer) clearTimeout(this.probeTimer)
      if (this.pongTimer) {
        clearTimeout(this.pongTimer)
        this.pongTimer = undefined
      }
      this.probeTimer = setTimeout(() => {
        this.probeTimer = undefined
        if (!this.failure && !this.spliced && this.seenCount === baseline) this.close(1001)
      }, timeoutMs)
      this.probeTimer.unref()
    }
    if (sincePing < minSpacing) {
      // A ping was sent recently: if we are still awaiting its pong, tighten its deadline without duplicating the ping;
      // otherwise defer until the edge spacing window clears so the server never rejects us with 4400.
      if (this.pingPending) {
        armDeadline()
        return
      }
      this.deferredProbeTimer = setTimeout(
        () => {
          this.deferredProbeTimer = undefined
          this.probe(timeoutMs)
        },
        Math.ceil(minSpacing - sincePing),
      )
      this.deferredProbeTimer.unref()
      return
    }
    armDeadline()
    this.sendPing()
    this.scheduleHeartbeat()
  }
  /** Only the authenticated attach transition may relinquish relay-level idle checks. */
  markSpliced(): void {
    this.spliced = true
    if (this.heartbeat) {
      clearTimeout(this.heartbeat)
      this.heartbeat = undefined
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer)
      this.probeTimer = undefined
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = undefined
    }
    if (this.deferredProbeTimer) {
      clearTimeout(this.deferredProbeTimer)
      this.deferredProbeTimer = undefined
    }
  }
  guardWrites(valid: () => boolean): void {
    this.validWrite = valid
  }
  private canWrite(): boolean {
    return this.policy.permitted?.() !== false && this.validWrite()
  }
  private finish(error: Error): void {
    if (this.failure) return
    this.failure = error
    if (this.heartbeat) {
      clearTimeout(this.heartbeat)
      this.heartbeat = undefined
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer)
      this.probeTimer = undefined
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = undefined
    }
    if (this.deferredProbeTimer) {
      clearTimeout(this.deferredProbeTimer)
      this.deferredProbeTimer = undefined
    }
    this.outer?.close()
    this.waiter?.reject(error)
    this.waiter = undefined
    this.queue.length = 0
    this.bytes = 0
  }
  closeError(): Error | undefined {
    return this.failure
  }
  close(code = 1000, reasonCode?: string): void {
    if (this.failure) return
    this.finish(new RelayClosed(code, reasonCode))
    if (this.policy.permitted?.() === false) {
      this.stream.destroy()
      return
    }
    const payload = new Uint8Array([code >> 8, code & 255])
    this.stream.end(encodeFrame({ opcode: 8, payload }, this.outgoingMask ? randomBytes(4) : undefined))
    const timer = setTimeout(() => this.stream.destroy(), 1000)
    timer.unref()
    this.stream.once('close', () => clearTimeout(timer))
  }
}

export function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
}

export interface RelayDialLease {
  readonly origin: string
  readonly address: string
  readonly addresses?: readonly string[]
  readonly revoked: AbortSignal
  permitted(): boolean
  release(): void
}

/**
 * Bounded cache of verified self-signed PEM anchors indexed by their pinned 256-bit SPKI SHA-256 hex.
 * Used only for `self` relays (`spki` pinned, `edge` absent) so subsequent connections establish in 1 RTT
 * while OpenSSL (`rejectUnauthorized: true`) still enforces full X.509 signature, SAN and validity checks.
 */
const pinnedSelfSignedAnchors = new Map<string, string>()

type PinnedAnchorProbe = { kind: 'anchor'; pem: string } | { kind: 'ca-issued' }

function probePinnedSelfSignedAnchor(options: {
  url: URL
  hostname: string
  spki: Uint8Array
  lookup?: LookupFunction
  signal?: AbortSignal
  timeoutMs: number
  permitted(): boolean
  lease?: RelayDialLease
}): Promise<PinnedAnchorProbe> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    if (!options.permitted()) {
      reject(new Error('Relay egress unavailable'))
      return
    }
    const port = Number(options.url.port || 443)
    const socket = tlsConnect({
      host: options.hostname,
      port,
      ...(options.lookup ? { lookup: options.lookup, autoSelectFamily: true } : {}),
      ...(isIP(options.hostname) ? {} : { servername: options.hostname }),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
      secureOptions: constants.SSL_OP_NO_TICKET,
      // Zero-payload certificate fetch only; socket is destroyed immediately before any HTTP/WebSocket bytes flow.
      rejectUnauthorized: false,
    })
    const cleanupAbort = () => socket.destroy(new Error('Relay upgrade cancelled'))
    options.signal?.addEventListener('abort', cleanupAbort, { once: true })
    options.lease?.revoked.addEventListener('abort', cleanupAbort, { once: true })
    const timer = setTimeout(() => socket.destroy(new Error('Relay upgrade timed out')), options.timeoutMs)
    timer.unref()
    const finish = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', cleanupAbort)
      options.lease?.revoked.removeEventListener('abort', cleanupAbort)
    }
    socket.once('error', error => {
      finish()
      reject(error)
    })
    socket.once('secureConnect', () => {
      try {
        if (options.signal?.aborted || !options.permitted()) throw new Error('Relay egress unavailable')
        const peer = socket.getPeerCertificate(true)
        socket.destroy()
        finish()
        if (!peer?.raw || peer.raw.length === 0 || peer.raw.length > 16_384) throw new Error('Relay certificate identity mismatch')
        const cert = new X509Certificate(peer.raw)
        const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
        if (!equal(createHash('sha256').update(spki).digest(), options.spki)) throw new Error('Relay certificate identity mismatch')
        const idFailure = checkServerIdentity(options.hostname, peer)
        if (idFailure) throw idFailure
        const now = Date.now()
        if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) throw new Error('Relay certificate expired')
        if (!cert.verify(cert.publicKey)) {
          resolve({ kind: 'ca-issued' })
          return
        }
        resolve({ kind: 'anchor', pem: cert.toString() })
      } catch (error) {
        socket.destroy()
        finish()
        reject(error instanceof Error ? error : new Error('Relay certificate identity mismatch'))
      }
    })
  })
}

/**
 * A self-hosted node is reached on `/v1/{h,d,c}` with its TLS key pinned. An edge node is reached on
 * `/v1/{h,d,c}/<shard>` with ordinary WebPKI TLS; its identity is the relay-key signature checked after the upgrade.
 */
export async function connectRelay(options: {
  url: URL
  spki?: Uint8Array
  edge?: { relayKey: Uint8Array; shard: number }
  ca?: string | Buffer
  timeoutMs?: number
  signal?: AbortSignal
  address?: string
  lease?: RelayDialLease
  profile?: RelayTransportProfile
  coverMode?: PaddingMode
  openId?: string
}): Promise<RelaySocket> {
  const { url, lease } = options
  const permitted = () => lease === undefined || (!lease.revoked.aborted && lease.permitted())
  const signal = lease ? (options.signal ? AbortSignal.any([options.signal, lease.revoked]) : lease.revoked) : options.signal
  if ((lease && lease.origin !== url.origin) || !permitted()) throw new Error('Relay egress unavailable')
  signal?.throwIfAborted()
  const version = relayWireVersion(options.profile),
    protocol = `latch-relay.${version}`
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || (options.edge
      ? !/^\/v1\/[hdc]\/([0-9]|1[0-5])$/u.test(url.pathname) || version !== 2
      : !['/v1/h', '/v1/d', '/v1/c'].includes(url.pathname) || options.spki?.length !== 32)
  )
    throw new RangeError('Invalid relay endpoint')
  const address = lease?.address ?? options.address
  const rawAddresses = lease?.addresses?.length ? lease.addresses : address ? [address] : []
  for (const item of rawAddresses) if (!isIP(item)) throw new RangeError('Invalid relay dial address')
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if (lease && isIP(hostname) && !rawAddresses.includes(hostname)) throw new RangeError('Invalid relay dial address')
  const allowedAddresses = rawAddresses.length ? new Set(rawAddresses.map(item => item.toLowerCase())) : undefined
  const lookup: LookupFunction | undefined = rawAddresses.length
    ? (_hostname, lookupOptions, callback) => {
        if (typeof lookupOptions === 'object' && lookupOptions.all) {
          callback(
            null,
            rawAddresses.map(item => ({ address: item, family: isIP(item) })),
          )
        } else {
          const first = rawAddresses[0]!
          callback(null, first, isIP(first))
        }
      }
    : undefined
  const deadline = performance.now() + (options.timeoutMs ?? 10_000)
  const remainingMs = () => {
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) throw new Error('Relay upgrade timed out')
    return remaining
  }
  const isControlPath = url.pathname.startsWith('/v1/h')
  const requestAdaptiveCover = version === 2 && !isControlPath && options.coverMode === 'adaptive'
  const openIdHeader =
    requestAdaptiveCover && url.pathname.startsWith('/v1/d') && options.openId && /^[a-f0-9]{16}$/u.test(options.openId)
      ? options.openId
      : undefined
  const dialOnce = (ca?: string | Buffer): Promise<RelaySocket> =>
    new Promise((resolve, reject) => {
      const timeoutMs = remainingMs()
      const key = randomBytes(16).toString('base64')
      const req = request(url, {
        agent: false,
        signal,
        ca,
        ...(lookup ? { lookup, autoSelectFamily: true } : {}),
        servername: isIP(hostname) ? undefined : hostname,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ...{ ALPNProtocols: ['http/1.1'] },
        checkServerIdentity(peerHost, certificate) {
          const failure = checkServerIdentity(peerHost, certificate)
          if (failure) return failure
          if (options.edge) return undefined
          const spki = new X509Certificate(certificate.raw).publicKey.export({ type: 'spki', format: 'der' })
          if (!equal(createHash('sha256').update(spki).digest(), options.spki!)) return new Error('Relay certificate identity mismatch')
          return undefined
        },
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Protocol': protocol,
          ...(requestAdaptiveCover ? { 'X-Latch-Cover': 'adaptive' } : {}),
          ...(openIdHeader ? { 'X-Latch-Open': openIdHeader } : {}),
        },
      })
      let upgradeSentAt: number | undefined
      req.once('socket', s => {
        s.once('secureConnect', () => {
          upgradeSentAt = performance.now()
        })
      })
      const timer = setTimeout(() => req.destroy(new Error('Relay upgrade timed out')), timeoutMs)
      timer.unref()
      req.once('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      req.once('response', response => {
        clearTimeout(timer)
        response.destroy()
        reject(new Error('Relay upgrade rejected'))
      })
      req.once('upgrade', (response, socket, head) => {
        clearTimeout(timer)
        const connectedIp = socket.remoteAddress?.replace(/^::ffff:/iu, '').toLowerCase()
        if (
          signal?.aborted
          || !permitted()
          || (allowedAddresses && (!connectedIp || !allowedAddresses.has(connectedIp)))
          || response.statusCode !== 101
          || response.headers['sec-websocket-accept'] !== acceptKey(key)
          || response.headers['sec-websocket-protocol'] !== protocol
          || response.headers['sec-websocket-extensions']
        ) {
          socket.destroy()
          reject(new Error('Invalid relay upgrade'))
          return
        }
        socket.setNoDelay(true)
        socket.setKeepAlive(true, 15_000)
        if (lease) {
          const revoke = () => socket.destroy()
          lease.revoked.addEventListener('abort', revoke, { once: true })
          socket.once('close', () => lease.revoked.removeEventListener('abort', revoke))
        }
        const textPing = Boolean(options.edge) && isControlPath && response.headers['x-latch-keepalive'] === 'text-ping'
        const outerCoverSkipped = requestAdaptiveCover && response.headers['x-latch-cover'] === 'adaptive'
        const supportsDataStandby = isControlPath && version === 2 && response.headers['x-latch-data-standby'] === '1'
        const outerPadding = version === 2 && !isControlPath && !outerCoverSkipped
        resolve(
          new RelaySocket(socket, true, head, {
            ...(lease ? { permitted } : {}),
            ...(!isControlPath ? { sendHighWaterMark: () => 262_144 } : {}),
            sendTimeoutMs: 15_000,
            pingIntervalMs: options.edge ? EDGE_RELAY.pingIntervalMs : 25_000,
            deadAfterMs: options.edge ? EDGE_RELAY.clientDeadAfterMs : 60_000,
            pongTimeoutMs: 10_000,
            applicationPing: Boolean(options.edge),
            textPing,
            version,
            outerPadding,
            outerCoverSkipped,
            supportsDataStandby,
            ...(outerPadding && upgradeSentAt !== undefined ? { outerPaddingStartedAt: upgradeSentAt } : {}),
          }),
        )
      })
      req.end()
    })

  const spkiKey = !options.edge && !options.ca && options.spki ? Buffer.from(options.spki).toString('hex') : undefined
  const rememberedAnchor = spkiKey ? pinnedSelfSignedAnchors.get(spkiKey) : undefined
  const cacheAnchor = (key: string, pem: string) => {
    if (pinnedSelfSignedAnchors.size >= 64 && !pinnedSelfSignedAnchors.has(key)) {
      pinnedSelfSignedAnchors.delete(pinnedSelfSignedAnchors.keys().next().value!)
    }
    pinnedSelfSignedAnchors.set(key, pem)
  }
  // Cold bare-IP connections with a pinned SPKI almost always use Latch's self-signed IP-SAN certificate; probing first
  // avoids spending an extra RTT and TLS handshake on an expected DEPTH_ZERO_SELF_SIGNED_CERT rejection.
  if (spkiKey !== undefined && !rememberedAnchor && isIP(hostname) !== 0) {
    const probed = await probePinnedSelfSignedAnchor({
      url,
      hostname,
      spki: options.spki!,
      lookup,
      signal,
      timeoutMs: remainingMs(),
      permitted,
      lease,
    })
    if (probed.kind === 'anchor') {
      cacheAnchor(spkiKey, probed.pem)
      return dialOnce(probed.pem)
    }
    return dialOnce(undefined)
  }
  try {
    return await dialOnce(options.ca ?? rememberedAnchor)
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code
    const canProbeSelfSigned =
      spkiKey !== undefined
      && (code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
        || code === 'SELF_SIGNED_CERT_IN_CHAIN'
        || (rememberedAnchor !== undefined && code === 'CERT_HAS_EXPIRED'))
    if (!canProbeSelfSigned) throw error
    pinnedSelfSignedAnchors.delete(spkiKey)
    const probed = await probePinnedSelfSignedAnchor({
      url,
      hostname,
      spki: options.spki!,
      lookup,
      signal,
      timeoutMs: remainingMs(),
      permitted,
      lease,
    })
    if (probed.kind === 'ca-issued') {
      if (rememberedAnchor !== undefined) return dialOnce(undefined)
      throw new Error('Relay certificate identity mismatch')
    }
    cacheAnchor(spkiKey, probed.pem)
    return dialOnce(probed.pem)
  }
}
