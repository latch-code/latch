import { DatabaseSync } from 'node:sqlite'
import { webcrypto } from 'node:crypto'
import { decodeMessage, encodeMessage, type RelayMessage } from '@latch-code/link-wire'
import { EdgeNode } from '../src/node.ts'
import type {
  EdgeEnv,
  EdgeNamespace,
  EdgePlatform,
  EdgeRequest,
  EdgeResponse,
  EdgeSql,
  EdgeState,
  EdgeSubtle,
  EdgeWebSocket,
} from '../src/platform.ts'

/** A fake Workers platform: real WebCrypto and SQLite, a manual clock and manual timers. */
export class FakeClock {
  now = 1_800_000_000_000
  private timers = new Map<number, { at: number; every?: number; callback: () => void }>()
  private next = 0
  set(callback: () => void, ms: number, every?: number): number {
    const id = ++this.next
    this.timers.set(id, { at: this.now + ms, callback, ...(every === undefined ? {} : { every }) })
    return id
  }
  clear(id: unknown): void {
    this.timers.delete(id as number)
  }
  activeTimers(): number {
    return this.timers.size
  }
  /** Advance time, firing due timers in order and letting promises settle between them. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      const [id, timer] = due
      this.now = Math.max(this.now, timer.at)
      if (timer.every === undefined) this.timers.delete(id)
      else timer.at += timer.every
      timer.callback()
      await settle()
    }
    this.now = end
    await settle()
  }
}
/**
 * WebCrypto answers from a thread pool, after however many event-loop turns the machine needs: the platform's `subtle`
 * records the calls still running, and settle() waits for them instead of counting on a number of turns.
 */
const running = new Set<Promise<unknown>>()
export const trackedSubtle = new Proxy(webcrypto.subtle, {
  get(target, key) {
    const value: unknown = Reflect.get(target, key, target)
    if (typeof value !== 'function') return value
    return (...args: unknown[]) => {
      const result: unknown = Reflect.apply(value, target, args)
      if (result instanceof Promise) {
        running.add(result)
        result.then(
          () => running.delete(result),
          () => running.delete(result),
        )
      }
      return result
    }
  },
})
export async function settle(): Promise<void> {
  for (let round = 0; round < 100; round++) {
    for (let index = 0; index < 20; index++) await new Promise(resolve => setImmediate(resolve))
    if (running.size === 0) return
    await Promise.allSettled([...running])
  }
}

export class FakeResponse implements EdgeResponse {
  constructor(
    readonly status: number,
    readonly body?: string,
    readonly headers: Record<string, string> = {},
    readonly client?: ClientSocket,
  ) {}
  text(): Promise<string> {
    return Promise.resolve(this.body ?? '')
  }
}

/** The client half: what the edge would put on the wire, as decoded relay messages and close codes. */
export class ClientSocket {
  server!: ServerSocket
  readonly received: Uint8Array[] = []
  readonly receivedTexts: string[] = []
  closed?: number
  private waiters: Array<() => void> = []
  deliver(payload: Uint8Array, written?: () => void): void {
    this.received.push(payload)
    written?.()
    for (const waiter of this.waiters.splice(0)) waiter()
  }
  deliverText(text: string): void {
    this.receivedTexts.push(text)
    for (const waiter of this.waiters.splice(0)) waiter()
  }
  /** Sends one relay message to the node as a binary WebSocket message. */
  send(message: RelayMessage): void {
    this.raw(encodeMessage(message, 2))
  }
  raw(data: Uint8Array | string): void {
    if (this.closed !== undefined) return
    const value =
      typeof data === 'string' ? data : this.server.binaryType === 'blob' ? new Blob([Uint8Array.from(data)]) : Uint8Array.from(data).buffer
    void Promise.resolve().then(() => this.server.receiveFromClient(value))
  }
  close(): void {
    if (this.closed !== undefined) return
    this.closed = 1000
    void Promise.resolve().then(() => this.server.closeFromClient())
  }
  shut(code: number): void {
    if (this.closed !== undefined) return
    this.closed = code
    for (const waiter of this.waiters.splice(0)) waiter()
  }
  messages(): RelayMessage[] {
    return this.received.map(payload => decodeMessage(payload, 2))
  }
  /** The next non-PAD message, advancing the clock on the 40 ms padding grid while nothing has arrived. */
  async next(clock: FakeClock, skip = 0): Promise<RelayMessage> {
    for (let tries = 0; tries < 200; tries++) {
      const real = this.messages().filter(message => message.type !== 'pad')
      if (real.length > skip) return real[skip]!
      if (this.closed !== undefined) throw new Error(`closed ${this.closed}`)
      await clock.advance(40)
    }
    throw new Error('no message')
  }
}

export class ServerSocket implements EdgeWebSocket {
  accepted = false
  bufferedAmount = 0
  binaryType: EdgeWebSocket['binaryType'] = 'blob'
  closeCode?: number
  paused = false
  private attachmentJson?: string
  private pending: Array<Uint8Array | string> = []
  private listeners = new Map<string, Array<(event: { data: unknown }) => void>>()
  hibernationDispatch?: {
    onMessage(ws: ServerSocket, data: ArrayBuffer | string): void
    onClose(ws: ServerSocket): void
    onError(ws: ServerSocket): void
  }
  constructor(readonly client: ClientSocket) {}
  accept(): void {
    this.accepted = true
  }
  serializeAttachment(value: unknown): void {
    const json = JSON.stringify(value)
    if (Buffer.byteLength(json) > 16_384) throw new RangeError('WebSocket attachment exceeds 16 KiB limit')
    this.attachmentJson = json
  }
  deserializeAttachment(): unknown {
    return this.attachmentJson === undefined ? undefined : (JSON.parse(this.attachmentJson) as unknown)
  }
  send(data: ArrayBuffer | Uint8Array | string): void {
    if (this.closeCode !== undefined) throw new Error('closed')
    if (typeof data === 'string') {
      this.pending.push(data)
      this.flush()
      return
    }
    const payload = new Uint8Array(data instanceof Uint8Array ? data.slice() : data)
    this.bufferedAmount += payload.length
    this.pending.push(payload)
    this.flush()
  }
  flush(): void {
    if (this.paused) return
    for (const item of this.pending.splice(0)) {
      if (typeof item === 'string') this.client.deliverText(item)
      else this.client.deliver(item, () => (this.bufferedAmount -= item.length))
    }
    if (this.closeCode !== undefined) {
      this.client.shut(this.closeCode)
      if (this.hibernationDispatch) {
        const dispatch = this.hibernationDispatch
        void Promise.resolve().then(() => dispatch.onClose(this))
      } else {
        void Promise.resolve().then(() => this.emit('close'))
      }
    }
  }
  close(code?: number): void {
    if (this.closeCode !== undefined) return
    this.closeCode = code ?? 1000
    this.flush()
  }
  receiveFromClient(data: unknown): void {
    if (this.hibernationDispatch) {
      this.hibernationDispatch.onMessage(this, data as ArrayBuffer | string)
      return
    }
    this.emit('message', { data })
  }
  closeFromClient(): void {
    if (this.hibernationDispatch) {
      this.hibernationDispatch.onClose(this)
      return
    }
    this.emit('close')
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  emit(type: string, event: { data: unknown } = { data: undefined }): void {
    if (type === 'error' && this.hibernationDispatch) {
      this.hibernationDispatch.onError(this)
      return
    }
    if (type === 'close' && this.hibernationDispatch) {
      this.hibernationDispatch.onClose(this)
      return
    }
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

export function fakePlatform(clock: FakeClock, options?: { fetch?: EdgePlatform['fetch'] }): EdgePlatform {
  return {
    subtle: trackedSubtle as unknown as EdgeSubtle,
    random: size => webcrypto.getRandomValues(new Uint8Array(size)),
    now: () => clock.now,
    respond: (status, body, headers) => new FakeResponse(status, body, headers),
    pair() {
      const client = new ClientSocket(),
        server = new ServerSocket(client)
      client.server = server
      return [client, server]
    },
    upgrade: (client, protocol, extraHeaders) =>
      new FakeResponse(101, undefined, { 'Sec-WebSocket-Protocol': protocol, ...extraHeaders }, client as ClientSocket),
    autoResponsePair: (request, response) => ({ request, response }),
    ...(options?.fetch ? { fetch: options.fetch } : {}),
    setTimeout: (callback, ms) => clock.set(callback, ms),
    clearTimeout: handle => clock.clear(handle),
    setInterval: (callback, ms) => clock.set(callback, ms, ms),
    clearInterval: handle => clock.clear(handle),
  }
}

/** One SQLite database per object name: a new EdgeNode on the same name is a restarted object. */
export function fakeSql(database: DatabaseSync): EdgeSql {
  return {
    exec(query, ...bindings) {
      const statement = database.prepare(query)
      const rows = /^\s*select/iu.test(query)
        ? (statement.all(...bindings) as Array<Record<string, unknown>>)
        : (statement.run(...bindings), [])
      return { toArray: () => rows }
    },
  }
}

interface HibernatedSlot {
  ws: ServerSocket
  tags: string[]
}

export class FakeObjects {
  readonly databases = new Map<string, DatabaseSync>()
  readonly nodes = new Map<string, EdgeNode>()
  readonly alarms = new Map<string, number>()
  readonly requests: Array<{ name: string; url: string; headers: Record<string, string> }> = []
  readonly hints = new Map<string, string | undefined>()
  readonly autoResponses = new Map<string, { request: string; response: string }>()
  readonly acceptedSockets = new Map<string, HibernatedSlot[]>()
  /** Counts how many times each DO name was instantiated (cold start or wake from hibernation). */
  readonly wakes = new Map<string, number>()
  /** Counts zero-wakeup edge auto-responses delivered while the DO was hibernated or awake. */
  autoResponseHits = 0
  private readonly creating = new Map<string, Promise<EdgeNode>>()
  constructor(
    private readonly platform: EdgePlatform,
    private readonly env: () => EdgeEnv,
  ) {}
  async object(name: string): Promise<EdgeNode> {
    const existing = this.nodes.get(name)
    if (existing) return existing
    const pending = this.creating.get(name)
    if (pending) return pending
    const creation = (async () => {
      let database = this.databases.get(name)
      if (!database) this.databases.set(name, (database = new DatabaseSync(':memory:')))
      let ready: Promise<unknown> = Promise.resolve()
      const slots = this.acceptedSockets.get(name) ?? []
      this.acceptedSockets.set(name, slots)
      const removeSlot = (ws: ServerSocket) => {
        const list = this.acceptedSockets.get(name)
        if (!list) return
        const idx = list.findIndex(item => item.ws === ws)
        if (idx >= 0) list.splice(idx, 1)
      }
      const state: EdgeState = {
        storage: {
          sql: fakeSql(database),
          setAlarm: async time => {
            this.alarms.set(name, time)
          },
          deleteAlarm: async () => {
            this.alarms.delete(name)
          },
        },
        blockConcurrencyWhile: callback => {
          const result = callback()
          ready = result
          return result
        },
        acceptWebSocket: (ws, tags = []) => {
          const server = ws as ServerSocket
          server.accepted = true
          slots.push({ ws: server, tags: [...tags] })
          server.hibernationDispatch = {
            onMessage: (socket, data) => {
              const pair = this.autoResponses.get(name)
              if (typeof data === 'string' && pair && data === pair.request) {
                this.autoResponseHits++
                socket.send(pair.response)
                return
              }
              void this.object(name).then(target => target.webSocketMessage(socket, data))
            },
            onClose: socket => {
              removeSlot(socket)
              const live = this.nodes.get(name)
              if (live) void live.webSocketClose(socket)
              else void this.object(name).then(target => target.webSocketClose(socket))
            },
            onError: socket => {
              removeSlot(socket)
              const live = this.nodes.get(name)
              if (live) void live.webSocketError(socket)
              else void this.object(name).then(target => target.webSocketError(socket))
            },
          }
        },
        getWebSockets: tag => {
          const live = (this.acceptedSockets.get(name) ?? []).filter(slot => slot.ws.closeCode === undefined)
          return (tag === undefined ? live : live.filter(slot => slot.tags.includes(tag))).map(slot => slot.ws)
        },
        setWebSocketAutoResponse: pair => {
          const value = pair as { request?: string; response?: string } | undefined
          if (value?.request && value?.response) this.autoResponses.set(name, { request: value.request, response: value.response })
        },
      }
      this.wakes.set(name, (this.wakes.get(name) ?? 0) + 1)
      const node = new EdgeNode(state, this.env(), this.platform)
      await ready
      this.nodes.set(name, node)
      return node
    })()
    this.creating.set(name, creation)
    try {
      return await creation
    } finally {
      if (this.creating.get(name) === creation) this.creating.delete(name)
    }
  }
  /** Simulates Cloudflare DO Hibernation: memory & timers are discarded while accepted WebSockets & SQLite remain intact. */
  hibernate(name: string): void {
    this.nodes.get(name)?.dispose()
    this.nodes.delete(name)
  }
  /** The runtime discarding an object (a deploy or a reset): sockets close, memory is gone, storage stays. */
  reset(name: string): void {
    this.nodes.get(name)?.dispose()
    this.nodes.delete(name)
    const oldSlots = this.acceptedSockets.get(name) ?? []
    this.acceptedSockets.delete(name)
    for (const slot of oldSlots) {
      slot.ws.hibernationDispatch = undefined
      slot.ws.close(1006)
    }
  }
  namespace(): EdgeNamespace {
    return {
      idFromName: name => name,
      get: (id, options) => {
        this.hints.set(id as string, options?.locationHint)
        return {
          fetch: async (url, init) => {
            this.requests.push({ name: id as string, url, headers: init.headers })
            return (await this.object(id as string)).fetch(request(url, init.method, init.headers))
          },
        }
      },
    }
  }
}
export function request(
  url: string,
  method = 'GET',
  headers: Record<string, string> = {},
  body: Uint8Array = new Uint8Array(),
): EdgeRequest {
  const lower = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  return {
    method,
    url,
    headers: { get: name => lower.get(name.toLowerCase()) ?? null },
    arrayBuffer: () => Promise.resolve(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer),
  }
}
