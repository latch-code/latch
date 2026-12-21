import type { Message } from '@latch-code/protocol'
import type { Turn } from '../conversation.ts'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'

/**
 * Which settled turns of a long conversation are mounted. Turns far from the viewport stand as empty slots of the height
 * they last measured, so the scrollbar and the reading position see the same layout either way; the reading position
 * (`useReadingPosition`) stays the only writer of `scrollTop`.
 */

/** A conversation with at most this many settled turns mounts every one, as before windowing. */
export const WINDOW_FROM_TURNS = 40
/** The newest settled turns, always mounted beside the latest one. */
export const ALWAYS_MOUNTED = 4
/** The most turns the window around the viewport holds, however short they are. */
export const MAX_WINDOW_TURNS = 64
/** At least this many settled turns from the end before the first measurement. */
export const INITIAL_TURNS = 8
/** A turn never measured: the fallback of `contain-intrinsic-block-size` in messages.css, padding included. */
export const ESTIMATED_TURN_HEIGHT = 400
/**
 * Viewport heights beyond each edge. Turns within `NEED` must be mounted; a new window reaches `WANT`, so a turn mounts
 * well before the browser draws it (`content-visibility: auto` starts drawing about half a viewport out) and takes its
 * slot's height until then.
 */
export const NEED_MARGIN = 0.75
export const WANT_MARGIN = 1.5

/** Turn indices `[start, end)`. */
export interface TurnSpan {
  start: number
  end: number
}

export interface Bounds {
  top: number
  bottom: number
}

/**
 * The turns that reach `[top, bottom)`, by each turn's box relative to the viewport, in document order. Undefined when a
 * turn has no box to measure.
 */
export function spanAt(count: number, bounds: (index: number) => Bounds | undefined, top: number, bottom: number): TurnSpan | undefined {
  if (count === 0) return { start: 0, end: 0 }
  let low = 0,
    high = count
  while (low < high) {
    const middle = (low + high) >> 1
    const box = bounds(middle)
    if (!box) return undefined
    if (box.bottom <= top) low = middle + 1
    else high = middle
  }
  const start = Math.min(low, count - 1)
  high = count
  while (low < high) {
    const middle = (low + high) >> 1
    const box = bounds(middle)
    if (!box) return undefined
    if (box.top < bottom) low = middle + 1
    else high = middle
  }
  return { start, end: Math.max(low, start + 1) }
}

const contains = (outer: TurnSpan, inner: TurnSpan) => outer.start <= inner.start && outer.end >= inner.end

/**
 * The window after a scroll: the previous one while it still holds every turn that must be mounted, so a small scroll
 * mounts and unmounts nothing; otherwise the wider span, at most `max` turns around what must be mounted.
 */
export function nextSpan(previous: TurnSpan | undefined, need: TurnSpan, want: TurnSpan, max = MAX_WINDOW_TURNS): TurnSpan {
  if (previous && contains(previous, need) && previous.end - previous.start <= max) return previous
  const span = { start: Math.min(want.start, need.start), end: Math.max(want.end, need.end) }
  if (span.end - span.start <= max) return span
  if (need.end - need.start >= max) return { start: need.start, end: need.start + max }
  const before = Math.min(need.start - span.start, Math.floor((max - (need.end - need.start)) / 2))
  const start = need.start - before
  const end = Math.min(span.end, start + max)
  return { start: Math.max(span.start, end - max), end }
}

/** Mounts around the saved reading row on a return visit, or at the end when following, before boxes can be measured. */
export function initialSpan(count: number, heightOf: (index: number) => number, extent: number, anchor?: number): TurnSpan {
  let start = anchor ?? count
  let end = start
  let below = 0
  while (end < count && end - start < MAX_WINDOW_TURNS && (end === start || below < extent)) {
    below += heightOf(end)
    end++
  }
  let above = 0
  while (start > 0 && end - start < MAX_WINDOW_TURNS && (end - start < INITIAL_TURNS || above < extent)) {
    start--
    above += heightOf(start)
  }
  return { start, end }
}

/** Whether turn `index` of `count` is mounted, given the window and the turns kept for other reasons. */
export function isMounted(index: number, count: number, span: TurnSpan, kept: readonly TurnSpan[]): boolean {
  if (index >= count - ALWAYS_MOUNTED) return true
  if (index >= span.start && index < span.end) return true
  return kept.some(item => index >= item.start && index < item.end)
}

/** The turn holding each message, nested subagent steps included, built on the first question. */
export function turnIndexOf(turns: readonly Turn[]): (messageId: string) => number | undefined {
  let index: Map<string, number> | undefined
  const add = (message: Message, at: number) => {
    index!.set(message.id, at)
    for (const step of message.subagent?.steps ?? []) add(step, at)
  }
  return messageId => {
    if (!index) {
      index = new Map()
      for (const [at, turn] of turns.entries()) {
        if (turn.user) add(turn.user, at)
        for (const reply of turn.replies) add(reply, at)
      }
    }
    return index.get(messageId)
  }
}

interface Measured {
  /** Border box: what the slot takes. */
  height: number
  /** Content box: what the turn takes while `content-visibility` skips it. */
  content: number
}

/**
 * Measured turn heights by session and turn, least recently measured first out. A turn never measured gets an estimate
 * once, the session's mean so far, and keeps it until measured: a slot that changed height while the reader looks
 * elsewhere would move what they read.
 */
export class TurnHeights {
  private readonly measured = new Map<string, Measured>()
  private readonly guessed = new Map<string, number>()
  private readonly totals = new Map<string, { sum: number; count: number }>()

  constructor(private readonly limit = 20_000) {}

  measure(sessionId: string, turnKey: string, height: number, content = height): void {
    if (!(height > 0)) return
    const key = `${sessionId}\u0000${turnKey}`
    const total = this.totals.get(sessionId) ?? { sum: 0, count: 0 }
    const before = this.measured.get(key)
    if (before) {
      total.sum -= before.height
      total.count--
      this.measured.delete(key)
    }
    this.measured.set(key, { height, content: Math.max(0, Math.min(content, height)) })
    this.guessed.delete(key)
    total.sum += height
    total.count++
    this.totals.set(sessionId, total)
    while (this.measured.size > this.limit) this.evict(this.measured.keys().next().value!)
    while (this.guessed.size > this.limit) this.guessed.delete(this.guessed.keys().next().value!)
  }

  private evict(key: string): void {
    const sessionId = key.slice(0, key.indexOf('\u0000'))
    const total = this.totals.get(sessionId)
    const gone = this.measured.get(key)
    this.measured.delete(key)
    if (!total || !gone) return
    total.sum -= gone.height
    total.count--
    if (total.count <= 0) this.totals.delete(sessionId)
  }

  /** The slot's height: the last measurement, or the turn's estimate. */
  height(sessionId: string, turnKey: string): number {
    const key = `${sessionId}\u0000${turnKey}`
    const known = this.measured.get(key)?.height ?? this.guessed.get(key)
    if (known !== undefined) return known
    const total = this.totals.get(sessionId)
    const estimate = total && total.count >= 3 ? Math.round(total.sum / total.count) : ESTIMATED_TURN_HEIGHT
    this.guessed.set(key, estimate)
    return estimate
  }

  /** The content box the turn last measured. */
  measuredContent(sessionId: string, turnKey: string): number | undefined {
    return this.measured.get(`${sessionId}\u0000${turnKey}`)?.content
  }

  /** The content box a skipped turn should take, so it fills its slot exactly; `padding` is the turn's own. */
  content(sessionId: string, turnKey: string, padding: number): number {
    const known = this.measured.get(`${sessionId}\u0000${turnKey}`)
    if (known && Math.abs(known.height - known.content - padding) < 0.5) return known.content
    return Math.max(0, this.height(sessionId, turnKey) - padding)
  }

  /** Drops every measured height and session estimate on sign-out or authority switch. */
  clear(): void {
    this.measured.clear()
    this.guessed.clear()
    this.totals.clear()
  }
}

/** Shared by every transcript, so switching back to a session finds its turns at the heights it left them. */
export const turnHeights = new TurnHeights()

/**
 * Rows asked for by ID (a jump, a link back to a turn, an approval): the transcript holding one mounts its turn and keeps
 * it while it is among the newest few asked for.
 */
const REQUESTS_KEPT = 8
let requested: readonly string[] = []
const requestListeners = new Set<() => void>()
const holders = new Set<(messageId: string) => boolean>()

/** Mounts the turn holding `messageId` in any windowed transcript. True when one had it unmounted and now mounts it. */
export function requestTranscriptRow(messageId: string): boolean {
  let mounts = false
  for (const holder of holders) if (holder(messageId)) mounts = true
  if (!requested.includes(messageId)) {
    requested = [...requested, messageId].slice(-REQUESTS_KEPT)
    for (const listener of requestListeners) listener()
  }
  return mounts
}

export const requestedRows = (): readonly string[] => requested

export function subscribeRequestedRows(listener: () => void): () => void {
  requestListeners.add(listener)
  return () => {
    requestListeners.delete(listener)
  }
}

/** A windowed transcript answers whether a row it holds is in a turn it has not mounted. */
export function holdTranscriptRows(holder: (messageId: string) => boolean): () => void {
  holders.add(holder)
  return () => {
    holders.delete(holder)
  }
}

export function clearTranscriptWindowCaches(): void {
  turnHeights.clear()
  if (requested.length > 0) {
    requested = []
    for (const listener of requestListeners) listener()
  }
}
registerAuthorityCleanup(clearTranscriptWindowCaches)
