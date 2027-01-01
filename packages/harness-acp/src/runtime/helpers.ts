/** Small pure helpers over rows, calls and answers. */
import { createHash } from 'node:crypto'
import { opensTurn, type DriverTaskSummary, type PlanEntry } from '@latch-code/protocol'
import { settleToolMessage, toolRowMayHaveRun, type ToolState } from '../mapping.ts'
import type { ToolFields } from '../protocol.ts'
import { editableRow, type RowDraft, type StoredRow } from '../rows.ts'
import { editableSteps, MAX_DEPTH, settleSubagent, unsettled, type Child } from '../subagents.ts'
import { OUTPUT_FIELDS, type AcpTask, type Live } from './types.ts'

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

const REVIEW_STATUS: Record<string, 'approved' | 'denied' | 'timed-out' | 'aborted'> = {
  approved: 'approved',
  denied: 'denied',
  timedOut: 'timed-out',
  aborted: 'aborted',
}

/**
 * The verdict of a review the harness reported: the status in the event it attached, else what a completed report says
 * (failed says only that it was not approved). Undefined while it runs.
 */
export function reviewVerdict(state: ToolState): 'approved' | 'denied' | 'timed-out' | 'aborted' | 'unknown' | undefined {
  for (const raw of [state.rawOutput, state.rawInput]) {
    const review = typeof raw === 'object' && raw !== null ? (raw as { review?: unknown }).review : undefined
    const status = typeof review === 'object' && review !== null ? (review as { status?: unknown }).status : undefined
    if (typeof status === 'string' && Object.hasOwn(REVIEW_STATUS, status)) return REVIEW_STATUS[status]
  }
  if (state.status === 'completed') return 'approved'
  return state.status === 'failed' ? 'unknown' : undefined
}

/** A call reported running that nothing else holds: no ask, no result, no refusal, no row of another kind. */
export function streaming(state: ToolState): boolean {
  return (
    state.status === 'in_progress'
    && !state.final
    && state.awaiting === 0
    && !state.blocked
    && !state.coalescedSubagent
    && !state.imageGeneration
  )
}

/** An update that carries only a call's output, and at most that it is running. */
export function outputOnly(fields: ToolFields, raw: Record<string, unknown> | undefined): boolean {
  if (!raw || (fields.status != null && fields.status !== 'in_progress')) return false
  for (const key of Object.keys(raw)) if (!OUTPUT_FIELDS.has(key)) return false
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && !OUTPUT_FIELDS.has(key)) return false
  return true
}

export function isActive(summary: DriverTaskSummary): boolean {
  return summary.status === 'running' || summary.status === 'waiting-approval'
}
export function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stops waiting on `promise` once `signal` aborts; the work itself continues for other waiters. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Nobody waits for it any more, and it mostly fails for the same reason: not an error nobody handled.
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function selected(optionId: string, note?: string): unknown {
  return { outcome: { outcome: 'selected', optionId, ...(note ? { note } : {}) } }
}

/** The option a permission answer selected; undefined when it was cancelled. */
export function chosenOption(result: unknown): string | undefined {
  const outcome = isObject(result) ? (result as { outcome?: unknown }).outcome : undefined
  if (!isObject(outcome)) return undefined
  const { outcome: kind, optionId } = outcome as { outcome?: unknown; optionId?: unknown }
  return kind === 'selected' && typeof optionId === 'string' ? optionId : undefined
}

/** An unanswered child may still be working even if its parent already finished. */
export function hasUnsettledChildren(live: Live | undefined, taskId: string): boolean {
  if (live) for (const child of live.children.values()) if (child.taskId === taskId && !child.ended) return true
  return false
}

/** A subagent that says nothing for this long keeps no process: it may be lost. */
const CHILD_SILENCE_MS = 60 * 60_000

/** Whether an idle process waits `ms` more for a subagent that it announced and nobody is stopping. */
export const waitsForChild = (live: Live, taskId: string, now: number, ms: number): boolean =>
  [...live.children.values()].some(
    ({ taskId: owner, ended, stopping, heardAt = 0 }) => owner === taskId && !ended && !stopping && now + ms <= heardAt + CHILD_SILENCE_MS,
  )

/**
 * Settles every subagent row that still says it is working, with its unfinished calls, and every call that still runs,
 * once the process that ran them is gone: nobody can say what they did. Returns how many rows it settled.
 */
export function settleLostSubagents(task: AcpTask, at: string): number {
  let changed = 0
  for (const [index, message] of task.messages.entries())
    if (message.subagent) {
      if (unsettled(message, true) && settleSubagent(editableRow(task.messages, index), at, true)) changed++
    } else if (toolRowMayHaveRun(message) && settleToolMessage(editableRow(task.messages, index), at)) changed++
  return changed
}

export function isSettledPlanStep(entry: PlanEntry): boolean {
  return entry.status === 'completed' || entry.status === 'skipped'
}

/** Most recent checklist recorded on a turn strictly before `beforeMessageId`. */
export function previousTurnPlan(messages: readonly StoredRow[], beforeMessageId: string): NonNullable<StoredRow['turn']>['plan'] {
  let seenCurrent = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (!seenCurrent) {
      if (message.id === beforeMessageId) seenCurrent = true
      continue
    }
    if (opensTurn(message) && message.turn?.plan?.length) return message.turn.plan
  }
  return undefined
}

export function childRow(task: AcpTask, child: Child): StoredRow | undefined {
  if (!child.messageId) return undefined
  const rows = child.parent && child.depth <= MAX_DEPTH ? childRow(task, child.parent)?.subagent?.steps : task.messages
  if (!rows) return undefined
  const cached = child.rowIndex === undefined ? undefined : rows[child.rowIndex]
  if (cached?.id === child.messageId) return cached
  child.rowIndex = rows.findLastIndex(item => item.id === child.messageId)
  return rows[child.rowIndex]
}

/** `childRow` to edit now: a nested row is copied with the rows that hold it, and the steps beside it stay the same objects. */
export function editableChildRow(task: AcpTask, child: Child): RowDraft | undefined {
  if (!childRow(task, child)) return undefined
  const holder = child.parent && child.depth <= MAX_DEPTH ? editableChildRow(task, child.parent)! : undefined
  return editableRow(holder ? editableSteps(holder) : task.messages, child.rowIndex!)
}

/** The row that what `child` sends of its work is written to: none for one whose steps are read from a record. */
export function reportedRow(task: AcpTask, child: Child): RowDraft | undefined {
  return child.recorded ? undefined : editableChildRow(task, child)
}

/** Top-level index in `task.messages` containing `child`'s subagent tree, or undefined if not resolved. */
export function topChildIndex(task: AcpTask, child: Child): number | undefined {
  let top = child
  while (top.parent && top.depth <= MAX_DEPTH) top = top.parent
  const row = childRow(task, top)
  return row && top.rowIndex !== undefined && task.messages[top.rowIndex] === row ? top.rowIndex : undefined
}

export function activeAsyncChildren(task: AcpTask, live: Live): Child[] {
  const seen = new Set<Child>()
  for (const child of live.children.values()) {
    if (child.taskId !== task.summary.id || child.parent || !child.async || child.ended) continue
    const row = childRow(task, child)
    const status = row ? row.subagent?.status : child.status
    if (status === 'running' || status === 'waiting') seen.add(child)
  }
  return [...seen]
}

/** All top-level async subagents of `task` on `live` that were not explicitly cancelled, including ones that settled and may reopen. */
export function trackedAsyncChildren(task: AcpTask, live: Live): Child[] {
  const seen = new Set<Child>()
  for (const child of live.children.values()) {
    if (child.taskId !== task.summary.id || child.parent || !child.async) continue
    const row = childRow(task, child)
    const status = row ? row.subagent?.status : child.status
    if (status !== 'cancelled') seen.add(child)
  }
  return [...seen]
}
