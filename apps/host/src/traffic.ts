import type { SessionSize } from '@latch-code/core/node-kit'
import type { ListenerClass } from '@latch-code/protocol'
import type { HostHealth } from './loop-health.ts'

/** Upper bounds in bytes of the size histogram's buckets; one more bucket counts anything larger. */
export const TRAFFIC_BUCKETS: readonly number[] = [256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304]
/** Event-stream frames by event type, then the two responses a client resynchronises with. */
export const TRAFFIC_KINDS = [
  'task-state',
  'task-delta',
  'task-messages',
  'tasks-invalidated',
  'refresh',
  'host-state',
  'app.data',
  'app.updated',
  'agent-room.live',
  'heartbeat',
  'snapshot',
  'detail',
] as const
export type TrafficKind = (typeof TRAFFIC_KINDS)[number]
export type ResponseKind = 'snapshot' | 'detail'
export type FrameKind = Exclude<TrafficKind, ResponseKind>

const MAX_SESSIONS = 1000
const MAX_CLOSED = 100

export interface TrafficCount {
  count: number
  bytes: number
  /** `TRAFFIC_BUCKETS.length + 1` counts. */
  histogram: number[]
}

/** How long the Host took, from having the request's headers. */
export interface ResponseTimes {
  /** Until the body was handed to the socket (a 304: its headers), summed over `count` responses. */
  ms: number
  maxMs: number
  /** Until the socket had taken the whole body, over the `finished` responses that got there. */
  finished: number
  finishedMs: number
  finishedMaxMs: number
}

/** What one served tail weighs, row by row: UTF-8 bytes of each row's JSON as the reader was sent it. */
export interface TailWeight {
  rows: number
  maxRowBytes: number
  rowsOver64KiB: number
  rowsOver1MiB: number
  bytesByRole: Record<'user' | 'assistant' | 'tool' | 'other', number>
  /** The newest turn, which a tail never cuts; every row when no user message opens one. */
  newestTurnRows: number
  newestTurnBytes: number
  /** The user message that opens the newest turn. */
  openerBytes: number
}

/** Over the `count` tails served: `rows`, the rows over a size and the bytes by role are sums, the rest the largest seen. */
export interface TailTraffic extends TailWeight {
  count: number
  maxRows: number
}

export interface SessionTraffic {
  sessionId: string
  /** Event-stream frames naming this session (`task-state`, `task-delta`, `task-messages`, `tasks-invalidated`), over all connections. */
  frames: number
  frameBytes: number
  /** Responses to `GET /tasks/:id`. */
  details: number
  detailBytes: number
  /** `ResponseTimes.ms` and `maxMs` over those responses. */
  detailMs: number
  detailMaxMs: number
  /** The last tail (`?history=tail`) served; absent until one was. */
  tailRows?: number
  tailMaxRowBytes?: number
  tailNewestTurnRows?: number
  tailNewestTurnBytes?: number
}

/** What the Host observed. A peer close does not distinguish navigation from a broken transport. */
export type StreamCloseReason = 'backpressure' | 'evicted' | 'authorization-lost' | 'host-stopping' | 'peer-closed' | 'write-error'

/** One event stream. Frame bytes include heartbeats and count a sliced frame once, when queued. */
export interface ConnectionTraffic {
  /** Counts up from 1 within one Host run. */
  id: number
  listener: ListenerClass
  openedAt: string
  closedAt?: string
  closeReason?: StreamCloseReason
  /** Writable queue plus the unwritten tail of the current frame, sampled before cleanup. */
  pendingBytesAtClose?: number
  /** Time without observed drain progress when closed, zero outside a drain wait. */
  stallMsAtClose?: number
  /** The part of `stallMsAtClose` in which the Host's own event loop was not turning. */
  loopLateMsAtClose?: number
  frames: number
  bytes: number
  heartbeats: number
  maxFrameBytes: number
  drainWaits: number
}

/**
 * Bytes the Host sent since it started: the text of each event-stream frame and the body of each snapshot and session
 * detail response. HTTP headers, chunked framing and TLS records are not counted. Numbers, enums and session IDs only.
 */
export interface TrafficSummary extends HostHealth {
  since: string
  at: string
  buckets: number[]
  kinds: Record<FrameKind, TrafficCount>
    & Record<ResponseKind, TrafficCount & ResponseTimes> & {
      /** Tails sent to web readers; an unchanged one (304) is not among them. */
      detail: { tails: TailTraffic }
    }
  /** At most 1000 sessions, most bytes first. */
  sessions: SessionTraffic[]
  /** Open streams, then up to 100 recently closed ones, newest first. */
  connections: ConnectionTraffic[]
  /** Session reads that took too long for the broadcast that wanted them, which went on without them. */
  slowReads: number
  /** The 10 largest sessions by stored bytes. */
  largest: SessionSize[]
}

/** The meter's handle for one event stream. */
export interface StreamMeter {
  readonly id: number
}

function emptyCount(): TrafficCount {
  return { count: 0, bytes: 0, histogram: Array.from({ length: TRAFFIC_BUCKETS.length + 1 }, () => 0) }
}

function emptyResponses(): TrafficCount & ResponseTimes {
  return { ...emptyCount(), ms: 0, maxMs: 0, finished: 0, finishedMs: 0, finishedMaxMs: 0 }
}

function emptyTails(): TailTraffic {
  return {
    count: 0,
    rows: 0,
    maxRows: 0,
    maxRowBytes: 0,
    rowsOver64KiB: 0,
    rowsOver1MiB: 0,
    bytesByRole: { user: 0, assistant: 0, tool: 0, other: 0 },
    newestTurnRows: 0,
    newestTurnBytes: 0,
    openerBytes: 0,
  }
}

const round = (ms: number) => Math.round(ms * 10) / 10

function roundedTimes<T extends ResponseTimes>(count: T): T {
  const { ms, maxMs, finishedMs, finishedMaxMs } = count
  return { ...count, ms: round(ms), maxMs: round(maxMs), finishedMs: round(finishedMs), finishedMaxMs: round(finishedMaxMs) }
}

function bucketOf(bytes: number): number {
  const index = TRAFFIC_BUCKETS.findIndex(bound => bytes <= bound)
  return index < 0 ? TRAFFIC_BUCKETS.length : index
}

/** In-memory counters, reset when the Host restarts; the baseline for measuring later changes to synchronisation. */
export class TrafficMeter {
  private readonly since: number
  private readonly kinds: TrafficSummary['kinds'] = {
    'task-state': emptyCount(),
    'task-delta': emptyCount(),
    'task-messages': emptyCount(),
    'tasks-invalidated': emptyCount(),
    refresh: emptyCount(),
    'host-state': emptyCount(),
    'app.data': emptyCount(),
    'app.updated': emptyCount(),
    'agent-room.live': emptyCount(),
    heartbeat: emptyCount(),
    snapshot: emptyResponses(),
    detail: { ...emptyResponses(), tails: emptyTails() },
  }
  /** Least recently counted first. */
  private readonly sessions = new Map<string, SessionTraffic>()
  private readonly open = new Map<number, ConnectionTraffic>()
  private readonly closed: ConnectionTraffic[] = []
  private nextId = 1
  private slowReads = 0

  constructor(private readonly now: () => number = Date.now) {
    this.since = now()
  }

  /** Starts counting a new event stream. */
  stream(listener: ListenerClass): StreamMeter {
    const connection: ConnectionTraffic = {
      id: this.nextId++,
      listener,
      openedAt: new Date(this.now()).toISOString(),
      frames: 0,
      bytes: 0,
      heartbeats: 0,
      maxFrameBytes: 0,
      drainWaits: 0,
    }
    this.open.set(connection.id, connection)
    return { id: connection.id }
  }

  /** One frame written to a stream; `sessionId` for frames that name a session. */
  frame(stream: StreamMeter, kind: FrameKind, bytes: number, sessionId?: string): void {
    this.add(kind, bytes)
    const connection = this.open.get(stream.id)
    if (connection) {
      connection.frames++
      connection.bytes += bytes
      connection.maxFrameBytes = Math.max(connection.maxFrameBytes, bytes)
      if (kind === 'heartbeat') connection.heartbeats++
    }
    if (sessionId !== undefined) {
      const session = this.session(sessionId)
      session.frames++
      session.frameBytes += bytes
    }
  }

  waitForDrain(stream: StreamMeter): void {
    const connection = this.open.get(stream.id)
    if (connection) connection.drainWaits++
  }

  /** One response body, `ms` after its request: the snapshot, or a session's detail. */
  response(kind: ResponseKind, bytes: number, ms: number, sessionId?: string): void {
    this.add(kind, bytes)
    const times = this.kinds[kind]
    times.ms += ms
    times.maxMs = Math.max(times.maxMs, ms)
    if (kind === 'detail' && sessionId !== undefined) {
      const session = this.session(sessionId)
      session.details++
      session.detailBytes += bytes
      session.detailMs += ms
      session.detailMaxMs = Math.max(session.detailMaxMs, ms)
    }
  }

  /** One tail sent in a session's detail response. */
  tail(sessionId: string, weight: TailWeight): void {
    const tails = this.kinds.detail.tails
    tails.count++
    for (const key of ['rows', 'rowsOver64KiB', 'rowsOver1MiB'] as const) tails[key] += weight[key]
    tails.maxRows = Math.max(tails.maxRows, weight.rows)
    for (const key of ['maxRowBytes', 'newestTurnRows', 'newestTurnBytes', 'openerBytes'] as const)
      tails[key] = Math.max(tails[key], weight[key])
    for (const role of ['user', 'assistant', 'tool', 'other'] as const) tails.bytesByRole[role] += weight.bytesByRole[role]
    Object.assign(this.session(sessionId), {
      tailRows: weight.rows,
      tailMaxRowBytes: weight.maxRowBytes,
      tailNewestTurnRows: weight.newestTurnRows,
      tailNewestTurnBytes: weight.newestTurnBytes,
    } satisfies Partial<SessionTraffic>)
  }

  /** The socket took the whole of such a response, `ms` after its request. */
  responseFinished(kind: ResponseKind, ms: number): void {
    const times = this.kinds[kind]
    times.finished++
    times.finishedMs += ms
    times.finishedMaxMs = Math.max(times.finishedMaxMs, ms)
  }

  slowRead(): void {
    this.slowReads++
  }

  /** The stream ended; idempotent. */
  close(stream: StreamMeter, reason: StreamCloseReason, pendingBytes = 0, stallMs = 0, loopLateMs = 0): void {
    const connection = this.open.get(stream.id)
    if (!connection) return
    this.open.delete(stream.id)
    connection.closedAt = new Date(this.now()).toISOString()
    connection.closeReason = reason
    connection.pendingBytesAtClose = pendingBytes
    connection.stallMsAtClose = stallMs
    connection.loopLateMsAtClose = loopLateMs
    this.closed.unshift(connection)
    if (this.closed.length > MAX_CLOSED) this.closed.length = MAX_CLOSED
  }

  summary(): Omit<TrafficSummary, keyof HostHealth | 'largest'> {
    return structuredClone({
      since: new Date(this.since).toISOString(),
      at: new Date(this.now()).toISOString(),
      buckets: [...TRAFFIC_BUCKETS],
      kinds: { ...this.kinds, snapshot: roundedTimes(this.kinds.snapshot), detail: roundedTimes(this.kinds.detail) },
      sessions: [...this.sessions.values()]
        .toSorted((a, b) => b.frameBytes + b.detailBytes - (a.frameBytes + a.detailBytes))
        .map(session => ({ ...session, detailMs: round(session.detailMs), detailMaxMs: round(session.detailMaxMs) })),
      connections: [...[...this.open.values()].toReversed(), ...this.closed],
      slowReads: this.slowReads,
    })
  }

  private add(kind: TrafficKind, bytes: number): void {
    const count = this.kinds[kind]
    count.count++
    count.bytes += bytes
    const bucket = bucketOf(bytes)
    count.histogram[bucket] = (count.histogram[bucket] ?? 0) + 1
  }

  private session(sessionId: string): SessionTraffic {
    let session = this.sessions.get(sessionId)
    if (session) this.sessions.delete(sessionId)
    else session = { sessionId, frames: 0, frameBytes: 0, details: 0, detailBytes: 0, detailMs: 0, detailMaxMs: 0 }
    this.sessions.set(sessionId, session)
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!)
    return session
  }
}
