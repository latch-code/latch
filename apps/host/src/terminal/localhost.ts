// Development servers on this computer that a terminal's output announces, such as Vite's
// `➜  Local:   http://localhost:5173/`, for 「打开预览 localhost:5173」 and the browser's 「本地服务」. Only loopback
// addresses are recognized, and `probeLoopbackService` checks loopback TCP liveness without DNS or outbound traffic.
import { createConnection } from 'node:net'
import type { LocalService } from '@latch-code/protocol'
import { stripEscapes } from './text.ts'

/** A line longer than this keeps only its end while it waits for its line break. */
const PARTIAL_LINE_BYTES = 2048
/** The most recently announced services a terminal keeps. */
const SERVICES_KEPT = 8
const URL_SEPARATOR = Buffer.from('://')
const LOOPBACK_URL = /\b(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})(?!\d)/giu
const DEFAULT_PROBE_TIMEOUT_MS = 350
/** A server restarting between two checks refuses once; the second refusal in a row drops it. */
const REFUSALS_BEFORE_DROP = 2

function servicesIn(line: string): LocalService[] {
  const found: LocalService[] = []
  for (const match of stripEscapes(line).matchAll(LOOPBACK_URL)) {
    const port = Number(match[3])
    if (port < 1 || port > 65_535) continue
    const host = match[2]!.toLowerCase()
    // The unspecified addresses mean "every interface"; a browser reaches the server through localhost.
    const shown = host === '0.0.0.0' || host === '[::]' ? 'localhost' : host
    found.push({ origin: `${match[1]!.toLowerCase()}://${shown}:${port}`, port })
  }
  return found
}

function loopbackTargetsOf(origin: string): readonly ('127.0.0.1' | '::1')[] {
  try {
    const hostname = new URL(origin).hostname.toLowerCase()
    if (hostname === '127.0.0.1') return ['127.0.0.1']
    if (hostname === '[::1]' || hostname === '::1') return ['::1']
    if (hostname === 'localhost') return ['127.0.0.1', '::1']
    return []
  } catch {
    return []
  }
}

/** Errors that say nothing listens there, as opposed to a probe that got no answer in time. */
const NOT_LISTENING = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EHOSTUNREACH', 'EAFNOSUPPORT'])

/** True when it connected, false when the address refused, undefined when the probe could not tell. */
function tryLoopbackConnect(host: '127.0.0.1' | '::1', port: number, timeoutMs: number): Promise<boolean | undefined> {
  return new Promise(resolve => {
    let settled = false
    const socket = createConnection({ host, port })
    const finish = (alive: boolean | undefined) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(alive)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    // A busy computer or a stalled event loop times out against a server that is fine.
    socket.once('timeout', () => finish(undefined))
    socket.once('error', (error: NodeJS.ErrnoException) => finish(NOT_LISTENING.has(error.code ?? '') ? false : undefined))
  })
}

/**
 * Checks whether a recognized local service still accepts TCP connections on this computer's loopback interface.
 * Connects only to literal `127.0.0.1` / `::1`, never resolving DNS or leaving the host, and sends zero bytes.
 * True is listening, false is refused, and undefined means the probe timed out or failed some other way.
 */
export async function probeLoopbackService(service: LocalService, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<boolean | undefined> {
  if (!Number.isInteger(service.port) || service.port < 1 || service.port > 65_535) return false
  const hosts = loopbackTargetsOf(service.origin)
  if (hosts.length === 0) return false
  const results = await Promise.all(hosts.map(host => tryLoopbackConnect(host, service.port, timeoutMs)))
  if (results.includes(true)) return true
  return results.includes(undefined) ? undefined : false
}

/**
 * Reads complete lines across chunks and keeps the newest SERVICES_KEPT services. Heavy output without `://` costs one
 * search per chunk; each address found costs one map update, however often it repeats.
 */
export class LocalServiceDetector {
  private partial = Buffer.alloc(0)
  /** By origin, oldest first. */
  private readonly known = new Map<string, LocalService>()
  private newest: string | undefined
  /** Liveness checks refused in a row, by origin. */
  private readonly refusals = new Map<string, number>()

  /** Reads a chunk of output; true when the services changed. */
  push(chunk: Buffer): boolean {
    const data = this.partial.length === 0 ? chunk : Buffer.concat([this.partial, chunk])
    const last = data.lastIndexOf(0x0a)
    const rest = last < 0 ? data : data.subarray(last + 1)
    this.partial = Buffer.from(rest.subarray(Math.max(0, rest.length - PARTIAL_LINE_BYTES)))
    if (last < 0) return false
    const complete = data.subarray(0, last + 1)
    let changed = false
    let index = complete.indexOf(URL_SEPARATOR)
    while (index >= 0) {
      const start = complete.lastIndexOf(0x0a, index) + 1
      const end = complete.indexOf(0x0a, index)
      for (const service of servicesIn(complete.subarray(start, end).toString('utf8'))) changed = this.add(service) || changed
      index = complete.indexOf(URL_SEPARATOR, end)
    }
    return changed
  }

  /** Newest first. */
  services(): LocalService[] {
    return [...this.known.values()].toReversed().map(service => ({ ...service }))
  }

  /**
   * Records one liveness check per origin. A service is dropped once it refused twice in a row; an answer of
   * undefined, a probe that could not tell, neither counts against it nor clears an earlier refusal.
   * `doubtful` asks for an early second look at a service that refused once.
   */
  check(results: ReadonlyMap<string, boolean | undefined>): { dropped: boolean; doubtful: boolean } {
    let dropped = false
    for (const [origin, alive] of results) {
      if (!this.known.has(origin) || alive === undefined) continue
      if (alive) {
        this.refusals.delete(origin)
        continue
      }
      const refused = (this.refusals.get(origin) ?? 0) + 1
      if (refused < REFUSALS_BEFORE_DROP) {
        this.refusals.set(origin, refused)
        continue
      }
      this.known.delete(origin)
      this.refusals.delete(origin)
      dropped = true
    }
    if (dropped) this.newest = [...this.known.keys()].at(-1)
    return { dropped, doubtful: this.refusals.size > 0 }
  }

  /** The program that announced them has ended. */
  clear(): void {
    this.known.clear()
    this.refusals.clear()
    this.newest = undefined
  }

  private add(service: LocalService): boolean {
    // Announcing it again is fresh evidence that it runs.
    this.refusals.delete(service.origin)
    if (this.newest === service.origin) return false
    this.known.delete(service.origin)
    this.known.set(service.origin, service)
    this.newest = service.origin
    const oldest = this.known.keys().next()
    if (this.known.size > SERVICES_KEPT && !oldest.done) {
      this.known.delete(oldest.value)
      this.refusals.delete(oldest.value)
    }
    return true
  }
}
