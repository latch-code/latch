import {
  decodeMessage,
  EDGE_RELAY,
  encodeMessage,
  MAX_DATA,
  MAX_MESSAGE,
  OUTER_PADDING,
  REGISTRATION_WORK,
  RELAY_TEXT_PING,
  RELAY_TEXT_PONG,
  UTC_DAY,
  type LinkCrypto,
  type RelayMessage,
} from '@latch-code/link-wire'
import {
  RelayCore,
  type RegistrationWorkInput,
  type RegistrationWorkResult,
  type RelayPeer,
  type SerializedControlRoute,
} from '@latch-code/relay-core'
import { webLinkCrypto } from './crypto.ts'
import type { EdgeEnv, EdgePlatform, EdgeRequest, EdgeResponse, EdgeState, EdgeWebSocket } from './platform.ts'
import { encodeWorkRequest } from './scrypt.ts'
import { EdgeDenials, EdgeStateStore } from './storage.ts'
import { EDGE_BUFFER_LIMITS, EdgeBuffers } from './buffers.ts'

export const EDGE_PROTOCOL = 'latch-relay.2'
type Role = 'host' | 'data' | 'client'
const MIN_ALARM_DELAY_MS = 1_000

/** Compact per-socket attachment persisted via Durable Object WebSocket Hibernation (`<= 16 KiB` platform cap). */
interface ControlSocketAttachment {
  v: 1
  role: 'host'
  prefix: string
  opened: number
  routes: SerializedControlRoute[]
}

/** Bytes of one WebSocket frame on the wire for a payload: the node's frames are unmasked, a client's masked. */
export function frameBytes(payload: number, masked: boolean): number {
  return payload + (payload <= 125 ? 2 : payload <= 65_535 ? 4 : 10) + (masked ? 4 : 0)
}

export interface EdgeLimits {
  maxConnections: number
  maxRoutes: number
  maxPerPrefix: number
  maxRoutesPerPrefix: number
  maxPreauthConnections: number
  softRoutesPerPrefix: number
  minBits: number
  maxBits: number
  maxConcurrent: number
  /** Received bytes one socket may have queued for the core before the node closes it (4302). */
  maxQueuedBytes: number
  /**
   * Joined pairs one node object carries; past it new phones are refused with 4302 (more shards are the way to scale).
   * Adaptive idle padding reduces steady-state idle load by >95%, allowing significantly higher headroom per shard.
   */
  maxPairs: number
  /**
   * A socket that is not joined and whose runtime reports more unsent bytes than this is closed (4302); joined sockets
   * use `joinedBacklogBytes`. Only used when the runtime reports a valid `bufferedAmount`; otherwise only the send budget
   * in buffers.ts, a rate, applies.
   */
  maxBacklogBytes: number
  /** An authenticated, joined socket's send budget (burst and refill per second) and backlog bound; see buffers.ts. */
  joinedSendBytes: number
  joinedSendRate: number
  joinedBacklogBytes: number
  /** Reported backlog of all sockets together; past it the largest are closed. */
  objectBacklogBytes: number
}
const DEFAULT_LIMITS: EdgeLimits = {
  maxConnections: 1024,
  maxRoutes: 512,
  maxPerPrefix: 64,
  maxRoutesPerPrefix: 32,
  maxPreauthConnections: 256,
  softRoutesPerPrefix: 4,
  minBits: 8,
  maxBits: 18,
  maxConcurrent: 4,
  maxQueuedBytes: 262_144,
  maxPairs: 120,
  maxBacklogBytes: EDGE_BUFFER_LIMITS.maxBacklogBytes,
  joinedSendBytes: EDGE_BUFFER_LIMITS.joinedSendBytes,
  joinedSendRate: EDGE_BUFFER_LIMITS.joinedSendRate,
  joinedBacklogBytes: EDGE_BUFFER_LIMITS.joinedBacklogBytes,
  objectBacklogBytes: EDGE_BUFFER_LIMITS.objectBacklogBytes,
}
/**
 * Messages a socket may send before the node has authenticated it: HELLO and one REGISTER, ADMIT or ATTACH. The one
 * work proof a node asks for (it sent REGISTRATION-WORK) does not count.
 */
const PREAUTH_MESSAGES = 2
/** PAD messages are the client's three-second outer cover only: about 75 on the 40 ms grid, with slack. */
const COVER_PADS = 120
const COVER_MS = OUTER_PADDING.durationMs + 500
/** Authenticated high-RTT clients anchor cover to their first frame with slack for cellular TCP tail retransmits. */
const AUTH_COVER_MS = OUTER_PADDING.durationMs + 4500
/** One application PING per this interval at most; clients send one every `EDGE_RELAY.pingIntervalMs`. */
const PING_MIN_MS = 15_000
function limits(text: string | undefined): EdgeLimits {
  if (!text) return DEFAULT_LIMITS
  const parsed = JSON.parse(text) as Record<string, unknown>
  const out = { ...DEFAULT_LIMITS }
  for (const [key, value] of Object.entries(parsed)) {
    if (!(key in out) || !Number.isSafeInteger(value) || (value as number) < 0) throw new RangeError('Invalid relay limits')
    out[key as keyof EdgeLimits] = value as number
  }
  if (out.minBits > out.maxBits || out.maxBits > REGISTRATION_WORK.maxBits || out.softRoutesPerPrefix >= out.maxRoutesPerPrefix)
    throw new RangeError('Invalid relay limits')
  return out
}
export function hexBytes(text: string | undefined, size: number): Uint8Array | undefined {
  if (!text || !new RegExp(`^[a-f0-9]{${size * 2}}$`, 'u').test(text.trim())) return undefined
  return Uint8Array.from(text.trim().match(/../gu)!, byte => Number.parseInt(byte, 16))
}
/** The path of an absolute URL without a query or fragment, or undefined. The ES library has no URL parser. */
export function pathOf(url: string): string | undefined {
  return /^https:\/\/[a-z0-9.-]{1,253}(?::[0-9]{1,5})?(\/[^?#]*)$/u.exec(url)?.[1]
}
/**
 * The relay's first three seconds of node-to-client output, as the self-hosted relay pads them: on a 40 ms grid, queued
 * messages go out together with one PAD that fills the batch to a 4 KiB bucket. Afterwards messages go out directly.
 */
class OuterPadding {
  private readonly queue: Uint8Array[] = []
  private queuedBytes = 0
  private readonly started: number
  private timer: unknown
  stopped = false
  private readonly platform: EdgePlatform
  private readonly write: (payload: Uint8Array, reserved: boolean) => void
  private readonly fail: () => void
  paddingBytes = 0
  constructor(platform: EdgePlatform, write: (payload: Uint8Array, reserved: boolean) => void, fail: () => void) {
    this.platform = platform
    this.write = write
    this.fail = fail
    this.started = platform.now()
    this.timer = platform.setInterval(() => this.tick(), OUTER_PADDING.tickMs)
  }
  /** The bounds of the self-hosted relay's cover (link-client relay-outer-padding.ts): past them the socket closes. */
  send(payload: Uint8Array): void {
    if (this.stopped) {
      this.write(payload, false)
      return
    }
    const bytes = frameBytes(payload.length, false)
    if (
      bytes > OUTER_PADDING.maximumTickBytes - 16
      || this.queuedBytes + bytes > OUTER_PADDING.maximumQueueBytes
      || this.queue.length >= 256
    ) {
      this.stop(false)
      this.fail()
      return
    }
    this.queuedBytes += bytes
    this.queue.push(payload)
  }
  private tick(): void {
    if (this.stopped) return
    if (this.platform.now() - this.started > OUTER_PADDING.durationMs) {
      this.stop()
      return
    }
    let size = 0
    const chosen: Uint8Array[] = []
    while (chosen.length < OUTER_PADDING.maximumFramesPerTick && this.queue.length) {
      const next = frameBytes(this.queue[0]!.length, false)
      if (size + next > OUTER_PADDING.maximumTickBytes - 16) break
      chosen.push(this.queue.shift()!)
      size += next
      this.queuedBytes -= next
    }
    for (const payload of chosen) this.write(payload, true)
    let target = Math.max(OUTER_PADDING.bucketBytes, Math.ceil((size + 3) / OUTER_PADDING.bucketBytes) * OUTER_PADDING.bucketBytes)
    for (;;) {
      const room = target - size
      const payload = room - (room - 2 <= 125 ? 2 : 4)
      if (payload >= 1 && payload - 1 <= 16_384 && frameBytes(payload, false) === room) {
        const pad = encodeMessage({ type: 'pad', data: this.platform.random(payload - 1) }, 2)
        this.write(pad, false)
        this.paddingBytes += room
        return
      }
      target += OUTER_PADDING.bucketBytes
      if (target > OUTER_PADDING.maximumTickBytes) return
    }
  }
  get bufferedBytes(): number {
    return this.queuedBytes
  }
  stop(flush = true): void {
    if (this.stopped) return
    this.stopped = true
    this.platform.clearInterval(this.timer)
    const queued = this.queue.splice(0)
    this.queuedBytes = 0
    if (flush) for (const payload of queued) this.write(payload, true)
  }
}

interface Socket {
  peer: RelayPeer
  role: Role
  prefix: string
  ws: EdgeWebSocket
  opened: number
  firstMessageAt?: number
  lastSeen: number
  lastPing: number
  /** True when a legacy Host sends binary application PING frames (requires DO dead-peer sweeping). */
  usesBinaryPing: boolean
  closed: boolean
  queue: Promise<void>
  queuedBytes: number
  spliced: boolean
  /** The node sent REGISTERED, ADMITTED or ATTACHED: the protocol's own checks have passed. */
  authenticated: boolean
  preauth: number
  /** The node asked this socket for registration work, so one REGISTRATION-PROOF is expected. */
  workAsked: boolean
  pads: number
  outer?: OuterPadding
}

/**
 * One relay node: a Hibernatable Durable Object running the shared relay core over WebSockets.
 *
 * Registered Host control sockets persist their compact route tokens in WebSocket attachments (`<= 16 KiB`), while
 * DENY tags, replay nonces and daily holder counters live in DO SQLite. Keepalives use edge WebSocket AutoResponse
 * (`'latch-ping'` -> `'latch-pong'`) so idle Host connections incur ~0 GB-s duration and 0 DO requests while waiting
 * for a phone to dial.
 */
export class EdgeNode {
  private readonly platform: EdgePlatform
  private readonly sockets = new Map<number, Socket>()
  private readonly byRuntime = new Map<EdgeWebSocket, Socket>()
  private readonly buffers: EdgeBuffers
  private readonly configured: boolean
  /** When this object started or woke from hibernation. */
  private readonly startedAt: number
  private readonly hibernatable: boolean
  private core?: RelayCore
  private denials?: EdgeDenials
  private stateStore?: EdgeStateStore
  private sequence = 0
  private working = 0
  private alarmAt: number | null = null
  private lastStoreSweepAt = 0
  private sweeper: unknown
  private readonly limits: EdgeLimits
  private readonly crypto: LinkCrypto
  private readonly state: EdgeState
  private readonly env: EdgeEnv
  traffic = { messagesIn: 0, bytesIn: 0, bytesOut: 0 }
  constructor(state: EdgeState, env: EdgeEnv, platform: EdgePlatform) {
    this.state = state
    this.env = env
    this.platform = platform
    this.hibernatable = typeof state.acceptWebSocket === 'function' && typeof state.getWebSockets === 'function'
    this.crypto = webLinkCrypto(platform.subtle, platform.random)
    let parsed: EdgeLimits | undefined
    try {
      parsed = limits(env.LIMITS)
    } catch {
      parsed = undefined
    }
    this.limits = parsed ?? DEFAULT_LIMITS
    this.startedAt = platform.now()
    this.buffers = new EdgeBuffers(() => platform.now(), {
      maxBacklogBytes: this.limits.maxBacklogBytes,
      joinedSendBytes: this.limits.joinedSendBytes,
      joinedSendRate: this.limits.joinedSendRate,
      joinedBacklogBytes: this.limits.joinedBacklogBytes,
      objectBacklogBytes: this.limits.objectBacklogBytes,
      maxConnections: this.limits.maxConnections,
      // Open and held slots together: the same number the core applies to open sockets of one prefix.
      maxPerPrefix: this.limits.maxPerPrefix,
    })
    const relayId = hexBytes(env.RELAY_ID, 16),
      seed = hexBytes(env.RELAY_SIGNING_SEED, 32)
    const token = env.REGISTRATION_TOKEN ? hexBytes(env.REGISTRATION_TOKEN, 32) : undefined
    const open = env.OPEN_REGISTRATION === 'true'
    this.configured = Boolean(relayId && seed && parsed && (token ? !open : open && !env.REGISTRATION_TOKEN))
    if (this.hibernatable && state.setWebSocketAutoResponse && platform.autoResponsePair) {
      try {
        state.setWebSocketAutoResponse(platform.autoResponsePair(RELAY_TEXT_PING, RELAY_TEXT_PONG))
      } catch {
        /* Older runtime or fake without auto-response; text pings fall through to webSocketMessage(). */
      }
    }
    void state.blockConcurrencyWhile(async () => {
      try {
        this.denials = new EdgeDenials(state.storage.sql)
        this.stateStore = new EdgeStateStore(state.storage.sql)
      } catch {
        this.denials = undefined
        this.stateStore = undefined
      }
      if (this.configured && relayId && seed && this.denials) {
        this.core = new RelayCore({
          crypto: this.crypto,
          relayId,
          edgeIdentity: { seed },
          ...(token ? { registrationToken: token } : { openRegistration: true }),
          now: () => platform.now(),
          maxConnections: this.limits.maxConnections,
          maxRoutes: this.limits.maxRoutes,
          maxPerPrefix: this.limits.maxPerPrefix,
          maxRoutesPerPrefix: this.limits.maxRoutesPerPrefix,
          maxPreauthConnections: this.limits.maxPreauthConnections,
          maxDenialTags: 16_384,
          denials: this.denials,
          ...(this.stateStore ? { stateStore: this.stateStore } : {}),
          registrationWork: {
            softRoutesPerPrefix: this.limits.softRoutesPerPrefix,
            minBits: this.limits.minBits,
            maxBits: this.limits.maxBits,
            maxConcurrent: this.limits.maxConcurrent,
            verify: request => this.verifyWork(request),
          },
        })
        await this.rehydrateHibernatedSockets(this.core)
      }
    })
  }
  private async rehydrateHibernatedSockets(core: RelayCore): Promise<void> {
    if (!this.hibernatable || !this.state.getWebSockets) return
    const now = this.platform.now()
    for (const ws of this.state.getWebSockets('host')) {
      const raw = ws.deserializeAttachment?.()
      const attachment = this.parseAttachment(raw)
      if (!attachment || attachment.routes.length === 0) {
        try {
          ws.close(4300, '')
        } catch {
          /* Already closed. */
        }
        continue
      }
      const admission = this.buffers.accept(ws, attachment.prefix, false)
      if (!admission.accepted) {
        try {
          ws.close(4302, '')
        } catch {
          /* Already closed. */
        }
        continue
      }
      this.buffers.authenticate(ws)
      const id = ++this.sequence
      const socket = this.createSocket(id, 'host', attachment.prefix, ws, attachment.opened, true)
      socket.lastSeen = now
      this.sockets.set(id, socket)
      this.byRuntime.set(ws, socket)
      const restored = await core.restoreControlConnection(socket.peer, attachment.routes)
      if (!restored) this.close(socket, 4300)
    }
    // Transient or spliced data/client sockets cannot survive an object eviction/restart; close cleanly so peers redial.
    for (const tag of ['data', 'client'] as const) {
      for (const ws of this.state.getWebSockets(tag)) {
        try {
          ws.close(4300, '')
        } catch {
          /* Already closed. */
        }
      }
    }
    this.reconcileTimers()
  }
  private parseAttachment(raw: unknown): ControlSocketAttachment | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const obj = raw as Record<string, unknown>
    if (
      obj.v !== 1
      || obj.role !== 'host'
      || typeof obj.prefix !== 'string'
      || !/^[0-9a-f.:]{1,40}\/(24|48)$/u.test(obj.prefix)
      || typeof obj.opened !== 'number'
      || !Number.isSafeInteger(obj.opened)
      || !Array.isArray(obj.routes)
    )
      return undefined
    return obj as unknown as ControlSocketAttachment
  }
  private persistAttachment(socket: Socket): void {
    if (!this.hibernatable || socket.role !== 'host' || !this.core || !socket.ws.serializeAttachment) return
    const routes = this.core.exportControlRoutes(socket.peer.id)
    const attachment: ControlSocketAttachment = {
      v: 1,
      role: 'host',
      prefix: socket.prefix,
      opened: socket.opened,
      routes,
    }
    try {
      socket.ws.serializeAttachment(attachment)
    } catch {
      /* Ignore attachment error on closing socket. */
    }
  }
  ready(): boolean {
    return Boolean(this.core) && !this.core!.status().draining
  }
  async fetch(request: EdgeRequest): Promise<EdgeResponse> {
    const path = pathOf(request.url)
    const json = (value: unknown, status = 200) =>
      this.platform.respond(status, JSON.stringify(value), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    if (path === '/status' && request.method === 'GET') return json(this.status())
    if (path === '/drain' && request.method === 'POST') {
      this.core?.drain()
      return json({ draining: true })
    }
    if (path !== '/ws' || request.method !== 'GET') return this.platform.respond(404)
    const role = request.headers.get('x-latch-role'),
      prefix = request.headers.get('x-latch-prefix') ?? ''
    if ((role !== 'host' && role !== 'data' && role !== 'client') || !/^[0-9a-f.:]{1,40}\/(24|48)$/u.test(prefix))
      return this.platform.respond(400)
    if (!this.core) return this.platform.respond(503)
    return this.accept(this.core, role, prefix)
  }
  private createSocket(id: number, role: Role, prefix: string, ws: EdgeWebSocket, opened: number, authenticated: boolean): Socket {
    const socket: Socket = {
      role,
      prefix,
      ws,
      opened,
      lastSeen: opened,
      lastPing: Number.NEGATIVE_INFINITY,
      usesBinaryPing: false,
      closed: false,
      queue: Promise.resolve(),
      queuedBytes: 0,
      spliced: false,
      authenticated,
      preauth: 0,
      workAsked: false,
      pads: 0,
      peer: {
        id,
        prefix,
        profile: 'outer-pad-v2',
        send: async message => this.send(socket, message),
        close: code => this.close(socket, code),
        // The cover runs its full three seconds through the inner handshake, as on the self-hosted relay.
        markSpliced: () => {
          socket.spliced = true
          this.buffers.join(ws)
          this.reconcileTimers()
        },
        metrics: () => {
          const coverActive = Boolean(socket.outer && !socket.outer.stopped)
          const pendingWriteBytes = coverActive ? socket.outer!.bufferedBytes : 0
          return { bufferedBytes: socket.queuedBytes + pendingWriteBytes, pendingWriteBytes, writtenBytes: 0, coverActive }
        },
      },
    }
    return socket
  }
  private accept(core: RelayCore, role: Role, prefix: string): EdgeResponse {
    const now = this.platform.now()
    const [client, ws] = this.platform.pair()
    // A full object makes room by closing the oldest unauthenticated socket of the prefix holding the most, as the core
    // does; a newcomer is refused only when its own prefix already holds its share.
    const admission = this.buffers.accept(ws, prefix, role !== 'host')
    for (const evicted of admission.evict) {
      const holder = this.byRuntime.get(evicted)
      if (holder) this.close(holder, 4302)
    }
    if (!admission.accepted) return this.platform.respond(503)
    try {
      ws.binaryType = 'arraybuffer'
      if (this.hibernatable && this.state.acceptWebSocket) {
        this.state.acceptWebSocket(ws, [role])
      } else {
        ws.accept()
      }
    } catch {
      this.buffers.close(ws)
      return this.platform.respond(503)
    }
    const id = ++this.sequence
    const socket = this.createSocket(id, role, prefix, ws, now, false)
    if (role !== 'host')
      socket.outer = new OuterPadding(
        this.platform,
        (payload, queued) => this.write(socket, payload, queued),
        () => this.close(socket, 4302),
      )
    this.sockets.set(id, socket)
    this.byRuntime.set(ws, socket)
    if (!this.hibernatable) {
      ws.addEventListener('message', event => this.receive(core, socket, event.data))
      ws.addEventListener('close', () => this.disconnect(socket))
      ws.addEventListener('error', () => this.close(socket, 1001))
    }
    if (role === 'client' && this.pairs() >= this.limits.maxPairs) this.close(socket, 4302)
    else core.connect(socket.peer, role)
    this.reconcileTimers()
    const extraHeaders = role === 'host' && this.hibernatable ? { 'X-Latch-Keepalive': 'text-ping' } : undefined
    return this.platform.upgrade(client, EDGE_PROTOCOL, extraHeaders)
  }
  /** Hibernation API handler: invoked by workerd when a frame arrives on an accepted WebSocket. */
  async webSocketMessage(ws: EdgeWebSocket, message: ArrayBuffer | string): Promise<void> {
    const core = this.core
    const socket = this.byRuntime.get(ws)
    if (!core || !socket || socket.closed) {
      try {
        ws.close(4300, '')
      } catch {
        /* Already closed. */
      }
      return
    }
    // Fallback if runtime did not intercept auto-response text keepalive.
    if (typeof message === 'string') {
      if (socket.role === 'host' && message === RELAY_TEXT_PING) {
        socket.lastSeen = this.platform.now()
        try {
          ws.send(RELAY_TEXT_PONG)
        } catch {
          this.close(socket, 1001)
        }
        return
      }
      this.close(socket, 4400)
      return
    }
    this.receive(core, socket, message)
    await socket.queue
  }
  /** Hibernation API handler: invoked by workerd when an accepted WebSocket closes. */
  async webSocketClose(ws: EdgeWebSocket): Promise<void> {
    const socket = this.byRuntime.get(ws)
    if (socket) this.disconnect(socket)
  }
  /** Hibernation API handler: invoked by workerd on a WebSocket error. */
  async webSocketError(ws: EdgeWebSocket): Promise<void> {
    const socket = this.byRuntime.get(ws)
    if (socket) this.close(socket, 1001)
  }
  /** True when the object has any transient/active work that requires the 1 s in-memory sweep loop. */
  private needsSweeper(): boolean {
    for (const socket of this.sockets.values()) {
      if (socket.closed) continue
      if (socket.role !== 'host' || !socket.authenticated || socket.usesBinaryPing || socket.workAsked) return true
    }
    return false
  }
  /**
   * Starts or stops the 1 s sweeper and updates the Durable Object alarm.
   * When only idle registered Host control sockets remain (using edge text-ping AutoResponse), both the interval timer
   * and DO alarm are cleared so Cloudflare can hibernate the object at ~0 GB-s.
   */
  private reconcileTimers(): void {
    const activeSweep = this.needsSweeper()
    if (activeSweep && !this.sweeper) {
      this.sweeper = this.platform.setInterval(() => this.sweep(), 1000)
    } else if (!activeSweep && this.sweeper) {
      this.platform.clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    const coreNext = this.core?.nextSweepAt() ?? null
    if (coreNext !== null) {
      const now = this.platform.now()
      const target = Math.max(now + MIN_ALARM_DELAY_MS, coreNext)
      // Never push an already-imminent alarm forward when expired rows await alarm(); doing so starves alarm() forever.
      const alreadyImminent = this.alarmAt !== null && coreNext <= this.alarmAt && this.alarmAt <= now + MIN_ALARM_DELAY_MS
      if (!alreadyImminent && (this.alarmAt === null || Math.abs(this.alarmAt - target) > 500)) {
        this.alarmAt = target
        void this.state.storage.setAlarm(target).catch(() => {
          this.alarmAt = null
        })
      }
    } else if (this.alarmAt !== null) {
      this.alarmAt = null
      void this.state.storage.deleteAlarm?.().catch(() => {})
    }
  }
  private pairs(): number {
    let spliced = 0
    for (const socket of this.sockets.values()) if (!socket.closed && socket.spliced && socket.role === 'client') spliced++
    return spliced
  }
  /** `queued`: the message held a cover-queue reservation, released as it goes to the runtime. */
  private write(socket: Socket, payload: Uint8Array, queued = false): void {
    if (socket.closed) return
    const result = this.buffers.write(socket.ws, payload, { queued })
    if (result === 'written' || result === 'backlog') this.traffic.bytesOut += frameBytes(payload.length, false)
    if (result !== 'written') this.close(socket, 4302)
  }
  private send(socket: Socket, message: RelayMessage): Promise<void> {
    if (socket.closed) return Promise.reject(new Error('Relay socket closed'))
    if (message.type === 'registered' || message.type === 'admitted' || message.type === 'attached') {
      socket.authenticated = true
      this.buffers.authenticate(socket.ws)
      if (message.type === 'registered') this.persistAttachment(socket)
    }
    if (message.type === 'registration-work') socket.workAsked = true
    let payload: Uint8Array
    if (
      message.type === 'data'
      && message.data.byteOffset === 1
      && message.data.buffer.byteLength === message.data.byteLength + 1
      && message.data.byteLength <= MAX_DATA
    ) {
      const whole = new Uint8Array(message.data.buffer)
      payload = whole[0] === 0 ? whole : encodeMessage(message, 2)
    } else {
      payload = encodeMessage(message, 2)
    }
    if (socket.outer && !socket.outer.stopped) {
      if (!this.buffers.queue(socket.ws, payload.length)) {
        this.close(socket, 4302)
        return Promise.reject(new Error('Relay output unavailable'))
      }
      socket.outer.send(payload)
    } else this.write(socket, payload)
    // Spliced DATA forwarding never alters timer/alarm schedules; skipping avoids per-frame Map scans and SQLite reads.
    if (!(socket.spliced && message.type === 'data')) this.reconcileTimers()
    return socket.closed ? Promise.reject(new Error('Relay output unavailable')) : Promise.resolve()
  }
  private receive(core: RelayCore, socket: Socket, data: unknown): void {
    if (socket.closed) return
    const now = this.platform.now()
    if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_MESSAGE) {
      this.close(socket, 4400)
      return
    }
    socket.lastSeen = now
    socket.firstMessageAt ??= now
    this.traffic.messagesIn++
    this.traffic.bytesIn += frameBytes(data.byteLength, true)
    const bytes = new Uint8Array(data)
    let message: RelayMessage
    if (socket.spliced && bytes.length >= 1 && bytes[0] === 0 && bytes.length <= MAX_DATA + 1) {
      // Zero-copy fast path for spliced DATA frames: retains the single ArrayBuffer for direct forwarding.
      message = { type: 'data', data: bytes.subarray(1) }
    } else {
      try {
        message = decodeMessage(bytes, 2)
      } catch {
        this.close(socket, 4400)
        return
      }
    }
    if (message.type === 'ping') {
      if (now - socket.lastPing < PING_MIN_MS) {
        this.close(socket, 4400)
        return
      }
      socket.lastPing = now
      socket.usesBinaryPing = true
      this.reconcileTimers()
      void this.send(socket, { type: 'pong' }).catch(() => {})
      return
    }
    if (message.type === 'pad') {
      // Pre-auth sockets enforce COVER_MS from open; authenticated sockets anchor to their first frame with high-RTT slack.
      const expired = socket.authenticated ? now - socket.firstMessageAt > AUTH_COVER_MS : now - socket.opened > COVER_MS
      if (socket.role === 'host' || expired || ++socket.pads > COVER_PADS) this.close(socket, 4400)
      return
    }
    const expectedProof = message.type === 'registration-proof' && socket.workAsked
    if (expectedProof) socket.workAsked = false
    if (!socket.authenticated && !expectedProof && ++socket.preauth > PREAUTH_MESSAGES) {
      this.close(socket, 4400)
      return
    }
    const maxSocketQueuedBytes = socket.spliced ? Math.max(this.limits.maxQueuedBytes, 1_048_576) : this.limits.maxQueuedBytes
    if (socket.queuedBytes + data.byteLength > maxSocketQueuedBytes || !this.buffers.receive(socket.ws, data.byteLength)) {
      this.close(socket, 4302)
      return
    }
    // Messages of one socket reach the core in order, one at a time, as the self-hosted relay's receive loop does.
    const hotData = socket.spliced && message.type === 'data'
    socket.queuedBytes += data.byteLength
    socket.queue = socket.queue
      .then(async () => {
        if (socket.closed) return
        await core.receive(socket.peer.id, message)
        if (!socket.closed && socket.role === 'host' && (message.type === 'drop' || message.type === 'deny')) {
          this.persistAttachment(socket)
        }
      })
      .catch(() => this.close(socket, 4400))
      .finally(() => {
        socket.queuedBytes -= data.byteLength
        this.buffers.received(socket.ws, data.byteLength)
        if (!hotData) this.reconcileTimers()
      })
  }
  private close(socket: Socket, code: number): void {
    if (socket.closed) return
    this.disconnect(socket)
    try {
      socket.ws.close(code, '')
    } catch {
      /* Already closed by the peer or the runtime. */
    }
  }
  private disconnect(socket: Socket): void {
    if (socket.closed) return
    socket.closed = true
    socket.outer?.stop(false)
    this.sockets.delete(socket.peer.id)
    this.byRuntime.delete(socket.ws)
    this.buffers.close(socket.ws)
    this.core?.disconnect(socket.peer.id)
    this.reconcileTimers()
  }
  private sweep(): void {
    const core = this.core
    if (!core) return
    const now = this.platform.now()
    core.sweep()
    const nextStored = this.stateStore?.nextExpiry(now) ?? null
    if (nextStored !== null && nextStored <= now && now - this.lastStoreSweepAt >= 30_000) {
      const today = Math.floor(now / 1000 / UTC_DAY)
      try {
        this.denials?.sweep(today)
        this.stateStore?.sweep(now, today)
        this.lastStoreSweepAt = now
      } catch {
        /* Expired rows are only wasted space; the core never admits with a stale pass. */
      }
    }
    const overloaded = new Set(this.buffers.overloaded())
    for (const socket of [...this.sockets.values()]) {
      if (overloaded.has(socket.ws)) this.close(socket, 4302)
      else if (
        (socket.role !== 'host' || socket.usesBinaryPing || !socket.authenticated)
        && now - socket.lastSeen > EDGE_RELAY.nodeDeadAfterMs
      )
        this.close(socket, 1001)
    }
    this.reconcileTimers()
  }
  /** The alarm: drop expired denials, replays and holders. Never re-arms while only idle hibernated Host controls exist. */
  async alarm(): Promise<void> {
    const now = this.platform.now()
    const today = Math.floor(now / 1000 / UTC_DAY)
    try {
      this.denials?.sweep(today)
      this.stateStore?.sweep(now, today)
    } catch {
      /* Expired rows are only wasted space; the core never admits with a stale pass. */
    }
    this.alarmAt = null
    this.sweep()
  }
  /** Runs off this object's thread, in the stateless work Worker; bounded here like the self-hosted pool. */
  private async verifyWork(request: RegistrationWorkInput): Promise<RegistrationWorkResult> {
    const service = this.env.WORK
    if (!service || request.input.length < 16 || request.input.length > 512 || request.salt.length !== 32) return false
    if (this.working >= this.limits.maxConcurrent) return 'overloaded'
    this.working++
    let timer: unknown
    // The slot is held until the work Worker answers, also after the 2 s timeout, as the self-hosted pool does.
    const call = service
      .fetch('https://work/verify', { method: 'POST', body: encodeWorkRequest(request) })
      .then(async response => response.status === 200 && new Uint8Array(await response.arrayBuffer())[0] === 1)
      .catch(() => false)
      .finally(() => {
        this.working--
      })
    try {
      const timeout = new Promise<'timeout'>(resolve => {
        timer = this.platform.setTimeout(() => resolve('timeout'), 2000)
      })
      return await Promise.race([call, timeout])
    } finally {
      this.platform.clearTimeout(timer)
    }
  }
  status(): Record<string, unknown> {
    return {
      ready: this.ready(),
      configured: this.configured,
      startedAt: this.startedAt,
      hibernatable: this.hibernatable,
      hibernationReady: this.hibernatable && this.sweeper === undefined && this.alarmAt === null,
      activeTimers: this.sweeper ? 1 : 0,
      ...(this.core ? this.core.status() : {}),
      sockets: this.sockets.size,
      pairs: this.pairs(),
      buffered: this.buffers.status(),
      traffic: { ...this.traffic },
    }
  }
  /** Stops the sweep timer; only tests call it, the runtime discards the object instead. */
  dispose(): void {
    if (this.sweeper) {
      this.platform.clearInterval(this.sweeper)
      this.sweeper = undefined
    }
  }
}
