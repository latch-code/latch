/** The goal a harness keeps for a session and works towards by itself, as it reports it (`GOAL_UPDATE`, `GOAL_META`). */
import { isDeepStrictEqual } from 'node:util'
import type { SessionGoal } from '@latch-code/protocol'
import { clip } from '../mapping.ts'
import { GOAL_META, sessionGoal } from '../protocol.ts'
import type { RuntimeContext } from './context.ts'
import { isObject } from './helpers.ts'
import type { AcpTask } from './types.ts'

const OBJECTIVE_LIMIT = 2_000
const REASON_LIMIT = 300

/** Undefined for a report that cannot be read, which says nothing about the goal. */
export function readGoal(ctx: RuntimeContext, reported: unknown): SessionGoal | null | undefined {
  const parsed = sessionGoal.nullable().safeParse(reported)
  if (!parsed.success) return undefined
  if (parsed.data === null) return null
  const { objective, status, reason, commands } = parsed.data
  return {
    objective: clip(ctx.redact(objective), OBJECTIVE_LIMIT),
    status,
    ...(reason?.trim() ? { reason: clip(ctx.redact(reason.trim()), REASON_LIMIT) } : {}),
    ...(commands && Object.keys(commands).length ? { commands } : {}),
  }
}

/** The goal in the setup answer of one of Latch's own wires. */
export function openedGoal(ctx: RuntimeContext, result: unknown): SessionGoal | null | undefined {
  const meta = isObject(result) ? (result as { _meta?: unknown })._meta : undefined
  const goal = isObject(meta) ? (meta as Record<string, unknown>)[GOAL_META] : undefined
  return goal === undefined ? undefined : readGoal(ctx, goal)
}

/** Whether it changed. */
export function setGoal(task: AcpTask, goal: SessionGoal | null): boolean {
  if (isDeepStrictEqual(task.goal ?? null, goal)) return false
  if (goal) task.goal = goal
  else delete task.goal
  return true
}

/** Without its process nothing works towards a goal: until the harness reports again, one that was active is paused. */
export function restGoal(task: AcpTask): boolean {
  return task.goal?.status === 'active' && setGoal(task, { ...task.goal, status: 'paused' })
}
