import { performance } from 'node:perf_hooks'

/** A shorter section is not reported: timing one costs two clock reads and nothing else. */
const REPORT_MS = 5

/**
 * The synchronous sections that report themselves, and what `units` counts for each. A fixed set: a label never carries
 * an ID, a path or any text of a session. Characters are the length of a JSON text whose bytes nobody has counted yet; rows are message rows, those of the whole session for one page of it.
 */
export const BLOCKING_UNITS = {
  // Reading the session stores at startup.
  'store.load.index': 'chars',
  'store.load.parse': 'chars',
  'store.load.schema': 'chars',
  'store.load.hash': 'bytes',
  'store.load.assemble': 'sessions',
  'store.load.freeze': 'rows',
  // Rows left on disk that somebody read without waiting for them: no way through the Host does.
  'store.load.now': 'rows',
  'store.migrate': 'chars',
  // Writing them.
  'store.write.prepare': 'sessions',
  'store.write.stringify': 'chars',
  'store.write.encode': 'bytes',
  'store.write.hash': 'bytes',
  'store.write.index': 'chars',
  // A driver's scan after a restart, its details and lists, and what the hub makes of them.
  'recovery.scan': 'rows',
  'driver.detail': 'rows',
  'driver.list': 'sessions',
  'hub.detail': 'rows',
  'hub.list': 'sessions',
  'history.tail': 'rows',
  'history.page': 'rows',
  'history.rewrites': 'rows',
  'response.project': 'rows',
  'response.window': 'rows',
  'response.row': 'chars',
  'response.detail': 'chars',
  'response.transcript': 'chars',
  'response.json': 'chars',
  'response.send': 'bytes',
  'snapshot.build': 'sessions',
  'snapshot.etag': 'chars',
  // One broadcast to the event streams.
  'events.flush': 'sessions',
  'events.delta': 'rows',
  'events.json': 'chars',
  'events.write': 'bytes',
  // What a notification pass reads before it compares, and the pass.
  'notifications.inputs': 'sessions',
  // One question the pass asks about one session.
  'notifications.lookup': 'bytes',
  'notifications.reconcile': 'sessions',
  // One Harness described whole, with copies of what it offers; its parts, so a slow one names itself: the driver's
  // state and sign-in, the Host's list of saved services, the options kept for them, and the driver's other reads.
  'hub.describe': 'bytes',
  'hub.describe.status': 'bytes',
  'hub.describe.services': 'bytes',
  'hub.describe.options': 'bytes',
  'hub.describe.reads': 'bytes',
  'push.list': 'sessions',
  'attachments.sweep': 'rows',
  'search.scan': 'rows',
  'automations.tick': 'schedules',
  // A small private record; its clones and schema checks have no size.
  'journal.clone': 'bytes',
  'journal.write': 'chars',
  // What an agent process wrote: reading and applying a chunk, and parsing one line of it.
  'agent.output': 'bytes',
  'agent.line': 'bytes',
} as const satisfies Record<string, 'bytes' | 'chars' | 'rows' | 'sessions' | 'schedules'>
export type BlockingLabel = keyof typeof BLOCKING_UNITS

/** One section that held the event loop, in `performance.now()` milliseconds. */
export interface BlockingSection {
  label: BlockingLabel
  /** Its own time: what sections reported inside it took is theirs. */
  ms: number
  units?: number
  startedAt: number
  endedAt: number
}

type Listener = (section: BlockingSection) => void
const listeners = new Set<Listener>()
/** Milliseconds covered by reported sections so far: how far it moves during a section is what was reported inside it. */
let covered = 0

/** Sections too short to report one by one, summed by label: many of them hold the loop as one long section does. */
const brief = new Map<BlockingLabel, { count: number; ms: number }>()

/** The sum so far of this process's sections shorter than the reporting threshold, by label. */
export function briefBlocking(): Map<BlockingLabel, { count: number; ms: number }> {
  return new Map([...brief].map(([label, sum]) => [label, { ...sum }]))
}

/** Hears every reported section of this process, until the returned function is called. */
export function onBlocking(listener: Listener): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

function report(label: BlockingLabel, startedAt: number, before: number, units: number | (() => number) | undefined): void {
  const endedAt = performance.now()
  const elapsed = endedAt - startedAt
  const ms = elapsed - (covered - before)
  if (ms < REPORT_MS) {
    const sum = brief.get(label)
    if (sum) {
      sum.count++
      sum.ms += ms
    } else brief.set(label, { count: 1, ms })
    return
  }
  covered = before + elapsed
  if (!listeners.size) return
  const count = typeof units === 'function' ? units() : units
  const section: BlockingSection = { label, ms, ...(count === undefined ? {} : { units: count }), startedAt, endedAt }
  for (const listener of listeners) listener(section)
}

/**
 * Runs `fn` and reports how long it held the event loop. `fn` must be synchronous: of a promise only the part before its
 * first await is timed. `units` as a function is asked only when the section is reported. A section that throws is not.
 */
export function timedSync<T>(label: BlockingLabel, fn: () => T, units?: number | ((result: T) => number)): T {
  const before = covered
  const startedAt = performance.now()
  const result = fn()
  report(label, startedAt, before, typeof units === 'function' ? () => units(result) : units)
  return result
}

/** `timedSync` for a stretch of a longer function: call the result at its end, with no `await` in between. */
export function blockingSection(label: BlockingLabel): (units?: number | (() => number)) => void {
  const before = covered
  const startedAt = performance.now()
  return units => report(label, startedAt, before, units)
}
