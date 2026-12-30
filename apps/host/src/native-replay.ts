import { ResumeLog } from '@latch-code/link-wire'
import type { ChangeEvent, Message, TaskDetail, TaskStateEvent } from '@latch-code/protocol'
import { nativeJsonFits } from './native-json.ts'
import { isDeepFrozen, taskTextExceeds } from './task-content.ts'

type Event = ChangeEvent | TaskStateEvent
const MAX_EVENT_BYTES = 1_048_000
// NativeBodyState has eight ledger positions, including the final `resumed` cursor.
const BODY_REPLAY_FRAMES = 7
// The Swift list stream buffers 64 events, including the closing resumed marker.
const LIST_REPLAY_FRAMES = 63
const BODY_REPLAY_BYTES = 262_144

/**
 * What JSON.parse(JSON.stringify(value)) gives, as data no one else holds: deep-frozen members are kept by identity, since
 * no one can change them, and everything else is copied. Anything that is not plain data takes the JSON round trip.
 */
function retainedCopy(value: unknown, key = ''): unknown {
  // JSON.stringify writes what `toJSON(key)` returns in its place.
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function')
    value = (value as { toJSON: (key: string) => unknown }).toJSON(key)
  // What JSON leaves out: dropped as a member, written as null as an item.
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object') return typeof value === 'number' && !Number.isFinite(value) ? null : value
  if (isDeepFrozen(value)) return value
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== (Array.isArray(value) ? Array.prototype : Object.prototype) && proto !== null)
    return JSON.parse(JSON.stringify(value)) as unknown
  if (Array.isArray(value)) return Array.from(value, (item, index) => retainedCopy(item, String(index)) ?? null)
  // fromEntries defines own data properties, as JSON.parse does, so a `__proto__` member stays a member.
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, item]) => {
      const copy = retainedCopy(item, name)
      return copy === undefined ? [] : [[name, copy]]
    }),
  )
}

/** One bounded Host-run history, before per-reader selection. Never stores credentials or request bodies. */
export class NativeReplay {
  private readonly log: ResumeLog<{ event: Event; frame: string; bytes: number }>
  private readonly bodyRefreshes = new WeakMap<Event, string>()
  private readonly entries = new WeakMap<Event, { sequence: number; frame: string; bytes: number }>()
  constructor(readonly epoch: string) {
    this.log = new ResumeLog(epoch, 256, { maxBytes: 2_097_152, measure: value => value.bytes })
  }
  /**
   * Retains `event` and returns the copy readers get. A state is kept only while a native reader may resume its session
   * (`keep`, see `nativeBodies` in server.ts); otherwise it is returned as is. `json` writes `JSON.stringify(event)`: the
   * server passes its own cached writer, so a held state is written once for the log and its web and desktop readers.
   * `oversized`: `exceeds` said so, and the state comes without its rows.
   */
  publish(event: Event, keep = true, json: (event: Event) => string = value => JSON.stringify(value), oversized = false): Event {
    if (event.type === 'task-state' && !keep) return event
    const needsWindow =
      event.type === 'task-state' && (oversized || taskTextExceeds(event.detail, MAX_EVENT_BYTES) || !nativeJsonFits(event))
    let payload = needsWindow ? undefined : json(event)
    let bytes = payload === undefined ? 0 : Buffer.byteLength(payload)
    // A state the phone's decoder cannot hold is read again as a shaped detail instead.
    let value: Event | undefined
    if (payload === undefined || bytes > MAX_EVENT_BYTES) {
      value = { type: 'refresh', instanceId: event.instanceId, revision: event.revision }
      payload = JSON.stringify(value)
      bytes = Buffer.byteLength(payload)
    }
    // Keep an immutable copy, so a driver cannot mutate retained history after the size check.
    value ??= event.type === 'task-state' ? (retainedCopy(event) as Event) : (JSON.parse(payload) as Event)
    this.append(value, payload, bytes)
    if (event.type === 'task-state' && value.type === 'refresh') this.bodyRefreshes.set(value, event.sessionId)
    return value
  }
  /** Whether a state with these rows is too large to keep, by its text alone. Rows are read only until it is. */
  static exceeds(detail: TaskDetail, rows: Iterable<Message>): boolean {
    return taskTextExceeds(detail, MAX_EVENT_BYTES, rows)
  }
  /** Marks that a state of `sessionId` is not kept: a reader of that session replays it as a refresh and reads again. */
  bodyRefresh(instanceId: string, revision: number, sessionId: string): Event {
    const value: Event = { type: 'refresh', instanceId, revision }
    this.append(value, JSON.stringify(value))
    this.bodyRefreshes.set(value, sessionId)
    return value
  }
  private append(value: Event, payload: string, payloadBytes = Buffer.byteLength(payload)): void {
    const sequence = this.log.currentSequence() + 1,
      prefix = `id: ${this.epoch}:${sequence}\nevent: ${value.type}\ndata: `,
      frame = `${prefix}${payload}\n\n`,
      // Measuring the assembled frame would scan and flatten the full payload again.
      bytes = Buffer.byteLength(prefix) + payloadBytes + 2
    const entry = this.log.append({ event: value, frame, bytes })
    this.entries.set(value, { sequence: entry.sequence, frame, bytes })
  }
  /** The sequence of the last retained event: a reader at or past it has every later one this log keeps. */
  sequence(): number {
    return this.log.currentSequence()
  }
  cursor(): string {
    return `${this.epoch}:${this.log.currentSequence()}`
  }
  cursorOf(event: Event): string | undefined {
    const entry = this.entries.get(event)
    return entry ? `${this.epoch}:${entry.sequence}` : undefined
  }
  frame(event: Event): string | undefined {
    return this.entries.get(event)?.frame
  }
  frameBytes(event: Event): number | undefined {
    return this.entries.get(event)?.bytes
  }
  bodyRefreshSession(event: Event): string | undefined {
    return this.bodyRefreshes.get(event)
  }
  /**
   * Called after the session and visibility filters. Keep the canonical events so the original cursor and
   * per-device projection survive. A body refresh, a global refresh and a list hint have distinct obligations.
   */
  compact(visible: readonly Event[], sessionId: string | undefined): Event[] | undefined {
    let latest: TaskStateEvent | undefined
    let bytes = 0
    for (const event of visible) {
      if (event.type !== 'task-state') continue
      latest = event
      bytes += this.frameBytes(event) ?? 0
    }
    const latestOnly = bytes > BODY_REPLAY_BYTES
    let events = this.mergeNotices(visible, latestOnly ? latest : undefined)
    if (sessionId === undefined) return events.length <= LIST_REPLAY_FRAMES ? events : undefined
    if (events.length <= BODY_REPLAY_FRAMES) return events
    // Removing intermediate full states can join adjacent invalidations. Never discard an intervening
    // refresh to make room: a checkpoint is cheaper than overflowing and replaying the same burst again.
    if (latest && !latestOnly) events = this.mergeNotices(events, latest)
    return events.length <= BODY_REPLAY_FRAMES ? events : undefined
  }
  private mergeNotices(visible: readonly Event[], latest?: TaskStateEvent): Event[] {
    const events: Event[] = []
    let rooms: Set<string> | undefined
    let next: Event | undefined
    // Scan backwards so the first hint we see for each room is its last cursor in this run.
    for (let index = visible.length - 1; index >= 0; index--) {
      const event = visible[index]!
      if (latest && event.type === 'task-state' && event !== latest) continue
      if (event.type === 'tasks-invalidated' && event.roomLive) {
        next = undefined
        rooms ??= new Set()
        if (rooms.has(event.roomLive.roomId)) continue
        rooms.add(event.roomLive.roomId)
        events.push(event)
        continue
      }
      // A list refresh cannot subsume a room revision. Non-room events end this run.
      if (rooms?.size) rooms.clear()
      const superseded =
        next
        && event.type !== 'task-state'
        && next.type !== 'task-state'
        && this.bodyRefreshSession(event) === this.bodyRefreshSession(next)
        && (next.type === 'refresh'
          || (event.type === 'tasks-invalidated' && (event.sessionId !== undefined || next.sessionId === undefined)))
      if (!superseded) events.push(event)
      // Match adjacent input events even when the next one is itself superseded.
      next = event
    }
    return events.reverse()
  }
  resume(epoch: string, after: number, sessionId: string | undefined): { kind: 'events'; events: Event[] } | { kind: 'checkpoint' } {
    const result = this.log.resume(epoch, after, () => ({
      event: { type: 'refresh' as const, instanceId: this.epoch, revision: 0 },
      frame: '',
      bytes: 0,
    }))
    if (result.kind !== 'events') return { kind: 'checkpoint' }
    return {
      kind: 'events',
      events: result.events
        .map(item => item.value.event)
        .filter(event => {
          const body = event.type === 'task-state' ? event.sessionId : this.bodyRefreshSession(event)
          if (body !== undefined) return body === sessionId
          if (event.type === 'tasks-invalidated' && event.roomLive !== undefined) return sessionId === undefined
          return event.type !== 'tasks-invalidated' || event.sessionId !== sessionId
        }),
    }
  }
}
