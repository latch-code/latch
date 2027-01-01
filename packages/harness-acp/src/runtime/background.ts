/** What a session's agent goes on with once the turn that began it is over. */
import { settleTool, toolMessage, type ToolState } from '../mapping.ts'
import { upsertStep } from '../subagents.ts'
import { editableChildRow } from './helpers.ts'
import type { UpdateAppliers } from './update-appliers.ts'
import type { AcpState, AcpTask, Live } from './types.ts'

/** `state` is replaced while the runtime starts, so it is read each time. */
interface BackgroundHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  readonly tools: ReadonlyMap<string, { calls: Map<string, ToolState>; left?: Map<string, ToolState> }>
  readonly updateAppliers: Pick<UpdateAppliers, 'refreshToolRow'>
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { staticUnchanged?: boolean }): void
  mark(taskId?: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
}

export class Background {
  constructor(private readonly host: BackgroundHost) {}

  /** Whether the agent goes on with a call of the turn that ends, whose row then stays open. */
  keeps(task: AcpTask, live: Live | undefined, acpSessionId: string | undefined, toolCallId: string, state: ToolState): boolean {
    if (!live || acpSessionId === undefined || this.host.lives.get(task.summary.id) !== live || live.wire.stopping) return false
    if (state.final || !live.wire.callGoesOn?.(acpSessionId, toolCallId)) return false
    // One that says nothing was never reported to run.
    state.status = 'in_progress'
    state.startedAt ??= this.host.now()
    state.goesOn = true
    return true
  }

  /** Settles each call of an earlier turn that its agent no longer goes on with and said nothing more of. */
  settleGone(taskId: string, live: Live): void {
    const task = this.host.state.tasks[taskId]
    const tools = this.host.tools.get(taskId)
    if (!task || !tools) return
    const at = this.host.now()
    const gone = (acpSessionId: string | undefined, toolCallId: string, state: ToolState) =>
      state.goesOn && !live.wire.callGoesOn?.(acpSessionId ?? '', toolCallId) && settleTool(state, at)
    for (const [toolCallId, state] of [...(tools.left ?? []), ...tools.calls])
      if (gone(task.acp.acpSessionId, toolCallId, state)) this.host.updateAppliers.refreshToolRow(task, state)
    for (const child of new Set(live.children.values()))
      for (const [toolCallId, state] of child.taskId === taskId ? child.tools : [])
        if (gone(child.acpSessionId, toolCallId, state)) {
          const row = editableChildRow(task, child)
          if (row) upsertStep(row, toolMessage(state))
          this.host.touch(task, 'soon', { staticUnchanged: true })
          this.host.mark(taskId, { keepCaches: true })
          this.host.notify(taskId)
        }
  }
}
