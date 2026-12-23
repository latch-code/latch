/**
 * Reads `/link/api/events` with fetch instead of EventSource: the same
 * text/event-stream protocol, but the response status is visible (401 means
 * renew or re-enroll, not "retry forever") and the request goes through the
 * Electron shell's proxy like every other API call.
 */
import { TASK_DELTA_HEADER, TASK_MESSAGES_PROTOCOL } from '@latch-code/protocol'

export interface StreamEvent {
  event: string
  data: string
  id?: string
}

const LF = 0x0a

/** Incremental text/event-stream parser: CR, LF and CRLF line ends (also split across chunks), multi-line data, comments. */
export class EventStreamParser {
  private line = ''
  private skipLineFeed = false
  private started = false
  private data: string[] = []
  private event = ''
  private id: string | undefined

  feed(chunk: string): StreamEvent[] {
    const events: StreamEvent[] = []
    let text = chunk
    if (!this.started && text.length > 0) {
      this.started = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    let start = 0
    if (this.skipLineFeed && text.length > 0) {
      this.skipLineFeed = false
      if (text.charCodeAt(0) === LF) start = 1
    }
    // Each kind of line end is searched for again only once the line it ended is behind, so a chunk is scanned once.
    let cr = text.indexOf('\r', start)
    let lf = text.indexOf('\n', start)
    while (cr !== -1 || lf !== -1) {
      const end = cr === -1 ? lf : lf === -1 ? cr : Math.min(cr, lf)
      const line = this.line === '' ? text.slice(start, end) : this.line + text.slice(start, end)
      this.line = ''
      const event = this.processLine(line)
      if (event) events.push(event)
      start = end + 1
      if (end === cr) {
        if (start === text.length) this.skipLineFeed = true
        else if (text.charCodeAt(start) === LF) start++
      }
      if (cr !== -1 && cr < start) cr = text.indexOf('\r', start)
      if (lf !== -1 && lf < start) lf = text.indexOf('\n', start)
    }
    this.line += text.slice(start)
    return events
  }

  private processLine(line: string): StreamEvent | undefined {
    if (line === '') return this.dispatch()
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') this.data.push(value)
    else if (field === 'event') this.event = value
    else if (field === 'id' && !value.includes('\0')) this.id = value
    return
  }

  private dispatch(): StreamEvent | undefined {
    const data = this.data
    const event = this.event || 'message'
    this.data = []
    this.event = ''
    if (data.length === 0) return
    return { event, data: data.join('\n'), ...(this.id !== undefined ? { id: this.id } : {}) }
  }
}

/** Only these categories and the response status reach diagnostics. Fetch errors can contain the request URL. */
export type StreamFailureReason = 'connect-error' | 'connect-timeout' | 'http' | 'read-error' | 'stall' | 'eof' | 'handler-error'

export interface EventStreamHandlers {
  /** The response arrived with a 2xx status and a body; frames follow. */
  onOpen: () => void
  onEvent: (event: StreamEvent) => void
  /** A connection attempt failed or an open stream ended; another attempt follows after a backoff. */
  onError: (status?: number, reason?: StreamFailureReason) => void
  /**
   * HTTP 401 with the Host's error code. 'renewed' (a renewal just succeeded) reconnects at once, 'retry' after the
   * usual backoff, and 'stop' ends the stream.
   */
  onUnauthorized: (code: string) => Promise<UnauthorizedDecision> | UnauthorizedDecision
}

export type UnauthorizedDecision = 'renewed' | 'retry' | 'stop'

export interface EventStreamOptions {
  fetch?: typeof fetch
  /** Reconnect delays grow from `initialDelayMs` to `maxDelayMs`. */
  initialDelayMs?: number
  maxDelayMs?: number
  /** Maximum wait for response headers before aborting a hung connect attempt. */
  connectTimeoutMs?: number
  /** No bytes for this long (the Host sends a heartbeat every 15 s) counts as a disconnect. */
  stallMs?: number
  /** Fixed non-identity capability. No caller-supplied headers or credentials. */
  taskDelta?: boolean
  /** After a repair, how long whole states must arrive without trouble before changes are asked for again. */
  renegotiateAfterMs?: number
  /** How often, at most, one connection asks for changes again after a repair. */
  maxRenegotiations?: number
  /** Add ±20% jitter to reconnect backoff, for a Host many clients may lose at once (another computer, remote HTTPS). */
  jitter?: boolean
}

export interface EventStreamConnection {
  /** True between onOpen and the next disconnect. */
  readonly open: boolean
  /** Wall-clock timestamp of the most recent stream open or received chunk. */
  readonly lastActivityAt?: number
  /** Skip the remaining backoff, e.g. when the browser comes back online; also ends a suspension. */
  reconnect: (options?: { force?: boolean }) => void
  /**
   * Silently replace the reader with the full-state protocol, discarding its buffered frames; false when it already reads
   * whole states. Changes are asked for again once whole states have arrived for a while, a bounded number of times.
   */
  repair: () => boolean
  /** Drop the connection and stay disconnected until reconnect(), e.g. while the browser is offline. */
  suspend: () => void
  /**
   * The Host announced it stops answering for now: drop the connection and wait at least `delayMs` before each attempt
   * until a stream opens again, instead of the usual backoff.
   */
  deferReconnect: (delayMs: number) => void
  close: () => void
}

export function backoffDelay(attempt: number, initialMs = 1000, maxMs = 15_000): number {
  return Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt))
}

/** Maximum quiet interval (2x the Host's 15 s heartbeat) before a wake check replaces an open stream instead of polling. */
export const STREAM_STALE_MS = 30_000
/** No bytes for twice the Host's 15 s heartbeat and a margin: the connection is dead even though no error came. */
const STREAM_STALL_MS = 35_000
const RENEGOTIATE_AFTER_MS = 60_000
const MAX_RENEGOTIATIONS = 2
/** Delay before the first retry when an already-live stream drops unexpectedly, avoiding a 1 s stall on transient blips. */
const FAST_RETRY_MS = 50
/** Minimum lifetime before a replacement stream re-arms silent EOF/background-stall rotation and fast-retry allowances. */
const STABLE_STREAM_MS = 5_000

export function connectEventStream(url: string, handlers: EventStreamHandlers, options: EventStreamOptions = {}): EventStreamConnection {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const stallMs = options.stallMs ?? STREAM_STALL_MS
  const renegotiateAfterMs = options.renegotiateAfterMs ?? RENEGOTIATE_AFTER_MS
  const maxRenegotiations = options.maxRenegotiations ?? MAX_RENEGOTIATIONS
  const connectTimeoutMs = options.connectTimeoutMs ?? Math.min(10_000, stallMs)
  let closed = false
  let suspended = false
  let open = false
  let lastActivityAt = 0
  let request: AbortController | null = null
  let wake: (() => void) | null = null
  let attempt = 0
  /** One immediate reconnect per renewal: a Host that keeps answering renewal-required falls back to the backoff. */
  let immediateUsed = false
  /** First live stream (and any later stream open >= 5 s) may silently rotate once on clean EOF or background/wake stall. */
  let initialLiveArmed = false
  let silentRecoveryArmed = false
  /** First live stream (and any later stream open >= 5 s) retries after `FAST_RETRY_MS` once before normal 1 s+ backoff. */
  let fastRetryArmed = false
  /** The shortest wait between attempts the Host asked for; cleared once a stream opens. */
  let floorMs = 0
  let delta = options.taskDelta === true
  /** Repaired streams read whole states; they ask for changes again at most `maxRenegotiations` times. */
  let repaired = false
  let renegotiations = 0
  let restartRequested = false
  let lastStatus: number | undefined
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const wait = (ms: number) =>
    new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        wake = null
        resolve()
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = null
        resolve()
      }
    })

  async function connectOnce(): Promise<'retry-now' | 'cancelled' | 'stop' | StreamFailureReason> {
    lastStatus = undefined
    const controller = new AbortController()
    request = controller
    let stall: ReturnType<typeof setTimeout> | undefined
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let phase: StreamFailureReason = 'connect-error'
    let timeout: 'connect-timeout' | 'stall' | undefined
    let openedAt = 0
    let receivedBytes = false
    const restoreRetries = () => {
      if (!receivedBytes) return
      // Every new subscription gets a refresh. Seeing it alone cannot reset a run of short-lived connections.
      const stable = Date.now() - openedAt >= STABLE_STREAM_MS
      if (stable) attempt = 0
      if (!initialLiveArmed || stable) {
        initialLiveArmed = true
        silentRecoveryArmed = true
        fastRetryArmed = true
      }
    }
    const armTimer = (ms: number) => {
      clearTimeout(stall)
      const armedAt = Date.now()
      stall = setTimeout(() => {
        if (controller.signal.aborted) return
        timeout = open ? 'stall' : 'connect-timeout'
        restoreRetries()
        // Background tab throttling or an OS sleep/wake clock jump can delay heartbeat delivery past `stallMs` while the
        // Host is healthy: rotate silently (a hidden page every time, a late timer once); if the immediate replacement
        // fails, normal error reporting takes over. A visible page whose timer fired on time has really lost the stream.
        const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
        if (
          open
          && receivedBytes
          && (silentRecoveryArmed || hidden)
          && !closed
          && !suspended
          && floorMs === 0
          && (hidden || Date.now() - armedAt >= ms + 15_000)
        ) {
          silentRecoveryArmed = false
          restartRequested = true
        }
        controller.abort()
        void reader?.cancel().catch(() => {})
      }, ms)
    }
    try {
      armTimer(connectTimeoutMs)
      const response = await fetchImpl(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'text/event-stream', ...(delta ? { [TASK_DELTA_HEADER]: TASK_MESSAGES_PROTOCOL } : {}) },
        signal: controller.signal,
      })
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        return timeout ?? 'cancelled'
      }
      if (response.status === 401) {
        lastStatus = 401
        // Keep the connect timeout armed while reading the 401 body so a stalled error payload cannot hang the loop.
        let code = 'unauthorized'
        try {
          code = ((await response.json()) as { error?: string }).error ?? code
        } catch {
          /* A non-JSON 401 is still an authentication failure. */
        } finally {
          clearTimeout(stall)
        }
        if (controller.signal.aborted && !timeout) return 'cancelled'
        phase = 'handler-error'
        const decision = await handlers.onUnauthorized(code)
        if (decision === 'stop') return 'stop'
        if (decision === 'renewed' && code === 'renewal-required' && !immediateUsed) {
          immediateUsed = true
          return 'retry-now'
        }
        return 'http'
      }
      if (!response.ok || response.body === null) {
        lastStatus = response.status
        void response.body?.cancel().catch(() => {})
        return 'http'
      }
      open = true
      openedAt = Date.now()
      lastActivityAt = openedAt
      immediateUsed = false
      floorMs = 0
      phase = 'handler-error'
      handlers.onOpen()
      phase = 'read-error'
      reader = response.body.getReader()
      activeReader = reader
      const decoder = new TextDecoder()
      const parser = new EventStreamParser()
      armTimer(stallMs)
      while (!closed && !suspended && !controller.signal.aborted) {
        phase = 'read-error'
        const { value, done } = await reader.read()
        if (controller.signal.aborted) break
        if (done) {
          restoreRetries()
          // The Host may end a live stream cleanly after credential rotation. Replace it quietly once.
          if (receivedBytes && silentRecoveryArmed) {
            silentRecoveryArmed = false
            return 'retry-now'
          }
          return 'eof'
        }
        receivedBytes = true
        lastActivityAt = Date.now()
        armTimer(stallMs)
        phase = 'handler-error'
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
          if (closed || suspended || controller.signal.aborted) break
          handlers.onEvent(event)
        }
        // Whole states have come without trouble for a while since a repair: ask for changes again, out of sight.
        if (
          repaired
          && !delta
          && renegotiations < maxRenegotiations
          && Date.now() - openedAt >= renegotiateAfterMs
          && !closed
          && !suspended
          && !controller.signal.aborted
          && floorMs === 0
        ) {
          renegotiations++
          delta = true
          return 'retry-now'
        }
      }
      return timeout ?? 'cancelled'
    } catch {
      if (controller.signal.aborted) return timeout ?? 'cancelled'
      restoreRetries()
      return phase
    } finally {
      clearTimeout(stall)
      controller.abort()
      void reader?.cancel().catch(() => {})
      if (activeReader === reader) activeReader = null
      if (request === controller) request = null
    }
  }

  // Resolved by reconnect() or close(); used while suspended.
  const resumed = () =>
    new Promise<void>(resolve => {
      wake = () => {
        wake = null
        resolve()
      }
    })

  void (async () => {
    while (!closed) {
      if (suspended) {
        await resumed()
        continue
      }
      const result = await connectOnce()
      if (closed || result === 'stop') break
      const restart = restartRequested
      restartRequested = false
      open = false
      if (suspended || restart || result === 'retry-now') continue
      if (result !== 'cancelled') handlers.onError(lastStatus, result)
      if (closed) break
      if (suspended) continue
      let delay: number
      if (fastRetryArmed && floorMs === 0) {
        fastRetryArmed = false
        const base = backoffDelay(0, options.initialDelayMs, options.maxDelayMs)
        delay = Math.min(FAST_RETRY_MS, base)
      } else {
        const base = backoffDelay(attempt++, options.initialDelayMs, options.maxDelayMs)
        delay = options.jitter ? Math.round(base * (0.8 + Math.random() * 0.4)) : base
      }
      await wait(Math.max(floorMs, delay))
    }
    open = false
  })()

  return {
    get open() {
      return open
    },
    get lastActivityAt() {
      return lastActivityAt
    },
    reconnect: reconnectOptions => {
      if (closed) return
      suspended = false
      attempt = 0
      floorMs = 0
      if (wake) {
        wake()
        return
      }
      // A wake can replace a request still waiting for headers. It is just as intentional as replacing an open reader.
      if (request && (!open || reconnectOptions?.force || (lastActivityAt > 0 && Date.now() - lastActivityAt > STREAM_STALE_MS))) {
        restartRequested = true
        open = false
        request.abort()
        void activeReader?.cancel().catch(() => {})
      }
    },
    repair: () => {
      if (closed || !delta || suspended) return false
      repaired = true
      delta = false
      open = false
      attempt = 0
      floorMs = 0
      restartRequested = request !== null
      request?.abort()
      void activeReader?.cancel().catch(() => {})
      wake?.()
      return true
    },
    suspend: () => {
      if (closed || suspended) return
      suspended = true
      open = false
      request?.abort()
      void activeReader?.cancel().catch(() => {})
    },
    deferReconnect: delayMs => {
      if (closed) return
      floorMs = Math.max(0, delayMs)
      attempt = 0
      open = false
      request?.abort()
      void activeReader?.cancel().catch(() => {})
    },
    close: () => {
      closed = true
      open = false
      request?.abort()
      void activeReader?.cancel().catch(() => {})
      wake?.()
    },
  }
}
