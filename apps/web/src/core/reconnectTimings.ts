import type { HostRef } from './apiHost.ts'
import type { StreamFailureReason } from './eventStream.ts'

/**
 * How long the page's last reconnects took, in memory only: from the event stream lost to the stream open again, the
 * page synchronized, and the open session's live record on screen. Only fixed categories and numbers reach diagnostics.
 */
interface Reconnect {
  lostAt: number
  reason?: StreamFailureReason
  status?: number
  openMs?: number
  syncedMs?: number
  liveMs?: number
}

const KEPT = 10
/** A step later than this after the loss belongs to something else (a session opened minutes later). */
const STEP_LIMIT_MS = 120_000
const local: Reconnect[] = []
const peers = new WeakMap<HostRef, Reconnect[]>()
const clock = () => performance.now()

/** The page and each peer have a stable HostApi. No identifier is stored in a history or its output. */
function historyOf(host?: HostRef): Reconnect[] {
  if (!host || host.own) return local
  let history = peers.get(host)
  if (!history) {
    history = []
    peers.set(host, history)
  }
  return history
}

/** The stream was lost; one that is already being recovered keeps its start. */
export function noteStreamLost(host?: HostRef, reason?: StreamFailureReason, status?: number): void {
  const reconnects = historyOf(host)
  const last = reconnects.at(-1)
  const lostAt = clock()
  if (last && last.syncedMs === undefined && lostAt - last.lostAt <= STEP_LIMIT_MS) return
  reconnects.push({ lostAt, reason, status })
  if (reconnects.length > KEPT) reconnects.shift()
}

function note(step: 'openMs' | 'syncedMs' | 'liveMs', host?: HostRef): void {
  const current = historyOf(host).at(-1)
  // An HTTP probe during an outage can update the transcript before the stream even opens.
  if (!current || current[step] !== undefined || (step !== 'openMs' && current.openMs === undefined)) return
  const elapsed = clock() - current.lostAt
  if (elapsed <= STEP_LIMIT_MS) current[step] = Math.round(elapsed)
}

export const noteStreamOpen = (host?: HostRef) => note('openMs', host)
export const noteSynced = (host?: HostRef) => note('syncedMs', host)
export const noteTranscriptLive = (host?: HostRef) => note('liveMs', host)

/** One line per reconnect, oldest first: milliseconds from the stream lost to each step, `-` for one not reached. */
export function reconnectLines(host?: HostRef): string[] {
  const ms = (value: number | undefined) => (value === undefined ? '-' : String(value))
  return historyOf(host).map(item => {
    const reason = item.reason ? `, reason ${item.reason}` : ''
    const status = item.status === undefined ? '' : `, status ${item.status}`
    return `reconnect ms: open ${ms(item.openMs)}, synced ${ms(item.syncedMs)}, live ${ms(item.liveMs)}${reason}${status}`
  })
}
