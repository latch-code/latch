/**
 * How long the page's last reconnects took, in memory only: from the event stream lost to the stream open again, the
 * page synchronized, and the open session's live record on screen. Numbers only, for the diagnostics text.
 */
interface Reconnect {
  lostAt: number
  openMs?: number
  syncedMs?: number
  liveMs?: number
}

const KEPT = 10
/** A step later than this after the loss belongs to something else (a session opened minutes later). */
const STEP_LIMIT_MS = 120_000
const reconnects: Reconnect[] = []
const clock = () => performance.now()

const pending = () => {
  const last = reconnects.at(-1)
  return last && (last.openMs === undefined || last.syncedMs === undefined || last.liveMs === undefined) ? last : undefined
}

/** The stream was lost; one that is already being recovered keeps its start. */
export function noteStreamLost(): void {
  const last = reconnects.at(-1)
  if (last && last.syncedMs === undefined) return
  reconnects.push({ lostAt: clock() })
  if (reconnects.length > KEPT) reconnects.shift()
}

function note(step: 'openMs' | 'syncedMs' | 'liveMs'): void {
  const current = pending()
  const elapsed = current ? clock() - current.lostAt : Infinity
  if (current && current[step] === undefined && elapsed <= STEP_LIMIT_MS) current[step] = Math.round(elapsed)
}

export const noteStreamOpen = () => note('openMs')
export const noteSynced = () => note('syncedMs')
export const noteTranscriptLive = () => note('liveMs')

/** One line per reconnect, oldest first: milliseconds from the stream lost to each step, `-` for one not reached. */
export function reconnectLines(): string[] {
  const ms = (value: number | undefined) => (value === undefined ? '-' : String(value))
  return reconnects.map(item => `reconnect ms: open ${ms(item.openMs)}, synced ${ms(item.syncedMs)}, live ${ms(item.liveMs)}`)
}
