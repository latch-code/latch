/**
 * The page's side of `run.ts`: the requests and the event stream a browser on the loopback origin makes, over plain
 * `node:http`, so that what is timed is the answer's bytes and never this side's parsing.
 */
import { Agent, request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { performance } from 'node:perf_hooks'
import { TASK_DELTA_HEADER, TASK_MESSAGES_PROTOCOL } from '@latch-code/protocol'

export interface Connection {
  port: number
  authority: string
  cookie: string
}

interface Answer {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  /** From sending the request to the answer's headers, and to its last byte. */
  headersMs: number
  totalMs: number
}

export interface PerfClient {
  send(path: string, options?: { body?: unknown; ifNoneMatch?: string }): Promise<Answer>
  stream(sessionId: string): PerfStream
  close(): void
}

export interface Frame {
  /** The SSE event, or `heartbeat` for a comment. */
  kind: string
  bytes: number
  /** `performance.now()` when its last byte arrived. */
  at: number
}

export interface PerfStream {
  readonly frames: readonly Frame[]
  /** When each connection was asked for, answered, and ended without this side ending it. */
  readonly connections: ReadonlyArray<{ requestedAt: number; openedAt?: number; endedAt?: number }>
  close(): void
}

/** How long the page waits before it replaces a stream that ended (`FAST_RETRY_MS` in apps/web/src/core/eventStream.ts). */
const RETRY_MS = 50

/** Cuts a stream into frames and keeps only their kind and size, so reading stays prompt however large a frame is. */
class FrameCounter {
  readonly frames: Frame[] = []
  /** The frame's first bytes, enough for its `id:` and `event:` lines. */
  private head = ''
  private bytes = 0
  private endsLine = false

  feed(chunk: Buffer): void {
    let start = 0
    while (start < chunk.length) {
      // A blank line ends a frame; its two line feeds can arrive in two chunks.
      const split = this.endsLine && chunk[start] === 0x0a
      const found = split ? start - 1 : chunk.indexOf('\n\n', start)
      const end = found === -1 ? chunk.length : found + 2
      if (this.head.length < 256) this.head += chunk.toString('latin1', start, Math.min(end, start + 256))
      this.bytes += end - start
      this.endsLine = found === -1 && chunk[end - 1] === 0x0a
      if (found !== -1) {
        const kind = /^event: (.+)$/mu.exec(this.head)?.[1] ?? 'heartbeat'
        this.frames.push({ kind, bytes: this.bytes, at: performance.now() })
        this.head = ''
        this.bytes = 0
      }
      start = end
    }
  }
}

export function connect({ port, authority, cookie }: Connection): PerfClient {
  const agent = new Agent({ keepAlive: true })

  function open(path: string, headers: Record<string, string>, body?: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          host: '127.0.0.1',
          port,
          path: `/link/api/${path}`,
          method: body === undefined ? 'GET' : 'POST',
          agent,
          headers: { host: authority, cookie, ...headers },
        },
        resolve,
      )
      outgoing.once('error', reject)
      outgoing.end(body)
    })
  }

  return {
    async send(path, { body, ifNoneMatch } = {}) {
      const started = performance.now()
      const response = await open(
        path,
        {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
        },
        body === undefined ? undefined : JSON.stringify(body),
      )
      const headersMs = performance.now() - started
      const chunks: Buffer[] = []
      for await (const chunk of response) chunks.push(chunk as Buffer)
      const totalMs = performance.now() - started
      return { status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks), headersMs, totalMs }
    },

    stream(sessionId) {
      // As useHarness.ts asks for the selected session's stream, and eventStream.ts opens it.
      const path = `events?activity=1&sessionId=${encodeURIComponent(sessionId)}&history=tail&steps=1`
      const headers = { accept: 'text/event-stream', [TASK_DELTA_HEADER]: TASK_MESSAGES_PROTOCOL }
      const connections: Array<{ requestedAt: number; openedAt?: number; endedAt?: number }> = []
      const frames: Frame[] = []
      let current: IncomingMessage | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      let closed = false

      const connectOnce = async () => {
        const connection: (typeof connections)[number] = { requestedAt: performance.now() }
        connections.push(connection)
        try {
          const response = await open(path, headers)
          if (response.statusCode !== 200) throw new Error(`the event stream answered ${response.statusCode}`)
          connection.openedAt = performance.now()
          current = response
          if (closed) response.destroy()
          const counter = new FrameCounter()
          for await (const chunk of response) {
            counter.feed(chunk as Buffer)
            frames.push(...counter.frames.splice(0))
          }
        } catch {
          // A stream the Host destroys ends here; how it ended is read from the Host's own count.
        }
        if (closed) return
        connection.endedAt = performance.now()
        retry = setTimeout(() => void connectOnce(), RETRY_MS)
      }
      void connectOnce()

      return {
        frames,
        connections,
        close() {
          closed = true
          clearTimeout(retry)
          current?.destroy()
        },
      }
    },

    close() {
      agent.destroy()
    },
  }
}
