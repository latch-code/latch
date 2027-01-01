/** What a turn that ended says in the conversation beside its outcome. */
import type { ToolState } from '../mapping.ts'
import { modeOption } from './context.ts'
import type { AcpTask, Run } from './types.ts'

/** What a turn can change without a row, as it was when the prompt went out (`Run.before`). */
export const beforeTurn = (task: AcpTask): NonNullable<Run['before']> => ({ goal: task.goal, mode: modeOption(task)?.currentValue })

/** Whether the turn left a plan, or changed the goal or the mode: with no row at all it still did something. */
export function didSomething(run: Run, task: AcpTask): boolean {
  return Boolean(task.plan) || task.goal !== run.before?.goal || modeOption(task)?.currentValue !== run.before?.mode
}

/** An approval of this turn was refused or ran out, which some agents answer by giving the whole turn up. */
export function approvalRefused(run: Run, calls: Iterable<ToolState>): boolean {
  // A subagent's calls stay known past the turn they were made in.
  const asked = (states: Iterable<ToolState>) =>
    [...states].some(({ decision }) => decision && decision.outcome !== 'allowed' && Date.parse(decision.at) >= run.clock.startedAt)
  return asked(calls) || [...(run.live?.children.values() ?? [])].some(child => asked(child.tools.values()))
}
