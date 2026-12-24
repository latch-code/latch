/** Small pure helpers over rows, calls and answers. */
import { createHash } from 'node:crypto'
import type { DriverTaskSummary, PlanEntry } from '@latch-code/protocol'
import type { ToolState } from '../mapping.ts'
import type { ToolFields } from '../protocol.ts'
import { editableRow, type StoredRow } from '../rows.ts'
import { settleSubagent, unsettled } from '../subagents.ts'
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
  if (signal.aborted) return Promise.reject(signal.reason)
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

/**
 * Settles every subagent row that still says it is working, with its unfinished calls, once the process that ran it is
 * gone: nobody can say what it did. Returns how many rows it settled.
 */
export function settleLostSubagents(task: AcpTask, at: string): number {
  let changed = 0
  for (const [index, message] of task.messages.entries())
    if (message.subagent && unsettled(message, true) && settleSubagent(editableRow(task.messages, index), at, true)) changed++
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
    if (message.role === 'user' && !message.steered && message.turn?.plan?.length) return message.turn.plan
  }
  return undefined
}
