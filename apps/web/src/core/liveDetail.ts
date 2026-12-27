import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { AppSnapshot, TaskDetail, TaskSummary } from '@latch-code/protocol'

const hasText = (text: string | undefined) => text !== undefined && text.length > 0

/** Every own field but `omit` is the same value in both. */
function sameExcept<T extends object>(a: T, b: T, omit: ReadonlySet<string>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => omit.has(key) || (Object.hasOwn(b, key) && Object.is(a[key as keyof T], b[key as keyof T])))
}

// The fields a text-only frame (`task-delta`) changes; everything else it carries over by reference.
const BODY_FIELDS = new Set(['liveText', 'liveReasoning', 'cursor', 'sync', 'lastOutputAt', 'summary'])
const BODY_SUMMARY_FIELDS = new Set(['updatedAt', 'live'])
const BODY_LIVE_FIELDS = new Set(['lastEventAt', 'lastOutputAt'])
const LIST_FIELDS = new Set(['tasks'])

/** A running row shows the elapsed run clock, not its last update time. Only fold changes
 * to that clock when the same row stays put and all other facts on the page are unchanged. */
export function sameRunningListing(previous: AppSnapshot, next: AppSnapshot, task: TaskSummary): boolean {
  const live = task.live
  if (
    task.status !== 'running'
    || live?.activity !== 'model'
    || live.silent
    || live.unrecognized
    || task.pendingQuestions
    || next.approvals.some(approval => approval.sessionId === task.id)
  )
    return false
  if (!sameExcept(previous, next, LIST_FIELDS) || previous.tasks.length !== next.tasks.length) return false
  const index = next.tasks.findIndex(item => item.id === task.id)
  const before = previous.tasks[index]
  const after = next.tasks[index]
  if (
    !before?.live
    || !after?.live
    || before.id !== task.id
    || after.updatedAt !== task.updatedAt
    || after.runId !== task.runId
    || !sameExcept(before, after, BODY_SUMMARY_FIELDS)
    || !sameExcept(before.live, after.live, BODY_LIVE_FIELDS)
  )
    return false
  return previous.tasks.every((row, i) => i === index || row === next.tasks[i])
}

/**
 * True when `after` differs from `before` only in what a text-only frame changes: the reply and thinking grow, and their
 * times and sequence move on. A reply or thinking that starts or ends, a settled message, a status or an approval is not.
 */
export function bodyOnlyChange(before: TaskDetail, after: TaskDetail): boolean {
  if (before === after) return true
  if (
    hasText(before.liveText) !== hasText(after.liveText)
    || (before.liveReasoning === undefined) !== (after.liveReasoning === undefined)
    || hasText(before.liveReasoning) !== hasText(after.liveReasoning)
  )
    return false
  if (!sameExcept(before, after, BODY_FIELDS) || !sameExcept(before.summary, after.summary, BODY_SUMMARY_FIELDS)) return false
  const left = before.summary.live,
    right = after.summary.live
  if (left === undefined || right === undefined) return left === right
  return sameExcept(left, right, BODY_LIVE_FIELDS)
}

/**
 * The newest accepted detail of the open session, the same value the page's root state follows. A text-only frame is drawn
 * from here every animation frame by the transcript alone, while the root takes it at most once a second; every other
 * change is set here quietly and reaches the transcript with the root's own render, so the two never disagree on what the
 * conversation holds.
 */
export class LiveDetail {
  private detail: TaskDetail | null = null
  private readonly listeners = new Set<() => void>()

  private reader: { id: string; tick: (updatedAt: string) => boolean } | undefined
  private catchUp: (() => void) | undefined

  /** While the active transcript is drawing the body itself, its read marker can consume
   * a clock-only tick. Leaving it immediately restores the full page's latest projection. */
  watchReading(id: string, tick: (updatedAt: string) => boolean): () => void {
    const reader = { id, tick }
    this.reader = reader
    return () => {
      if (this.reader !== reader) return
      this.reader = undefined
      this.flushReading()
    }
  }

  /** A fresh listing or leaving the active session needs its latest matching detail as well. */
  flushReading(): void {
    const publish = this.catchUp
    this.catchUp = undefined
    publish?.()
  }

  recordReading(next: TaskDetail, publish: () => void): boolean {
    const shown = this.detail
    if (!shown || !this.listeners.size || this.reader?.id !== next.summary.id) return false
    // A delta may still be queued for the next frame. Mark only the body already handed to the transcript.
    if (shown !== next) {
      // The history cursor need not advance with every output chunk. A pending append
      // of the same reply may share its cursor, but never mark the extra text as read.
      if (shown.cursor > next.cursor || !bodyOnlyChange(shown, next)) return false
      if (shown.sync?.instanceId !== next.sync?.instanceId || (shown.sync?.revision ?? 0) > (next.sync?.revision ?? 0)) return false
      if (!next.liveText.startsWith(shown.liveText) || !(next.liveReasoning ?? '').startsWith(shown.liveReasoning ?? '')) return false
    }
    if (!this.reader.tick(shown.summary.updatedAt)) return false
    this.catchUp = publish
    return true
  }

  readonly get = (): TaskDetail | null => this.detail

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** `notify`: draw it now (a text-only frame); otherwise the root's next render carries it. */
  set(next: TaskDetail | null, notify: boolean): void {
    if (!notify) this.catchUp = undefined
    if (next === this.detail) return
    this.detail = next
    if (notify) for (const listener of [...this.listeners]) listener()
  }

  /** What to show for `shown`: the newest text of the same conversation, or `shown` itself when anything else moved. */
  freshest(shown: TaskDetail): TaskDetail {
    const newest = this.detail
    return newest !== null && newest !== shown && bodyOnlyChange(shown, newest) ? newest : shown
  }
}

/** How far a reply and its thinking have grown; only grows between details that differ in body fields alone. */
const grown = (detail: TaskDetail) => detail.liveText.length + (detail.liveReasoning?.length ?? 0)

/**
 * `detail` as given, with the newest text of the same conversation when `live` follows it. Between a quiet change in the
 * store and the root render that brings it, a render for another reason keeps the text already drawn rather than the
 * root's older copy.
 */
export function useLiveDetail(detail: TaskDetail, live: LiveDetail | undefined): TaskDetail {
  const newest = useSyncExternalStore(live?.subscribe ?? noSubscription, live?.get ?? noDetail, live?.get ?? noDetail)
  const drawn = useRef<TaskDetail | null>(null)
  let shown = detail
  if (live && newest !== null && newest !== detail && bodyOnlyChange(detail, newest)) shown = newest
  else if (
    live
    && drawn.current !== null
    && drawn.current !== detail
    && bodyOnlyChange(detail, drawn.current)
    && grown(drawn.current) > grown(detail)
  )
    shown = drawn.current
  useLayoutEffect(() => {
    drawn.current = shown
  })
  return shown
}

const noSubscription = () => () => {}
const noDetail = () => null
