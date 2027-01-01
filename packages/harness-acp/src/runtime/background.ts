/** What a session's agent goes on with once the turn that began it is over. */
import { isDeepStrictEqual } from 'node:util'
import { sha256Hex } from '@latch-code/core/node-kit'
import { BACKGROUND_LIMIT, type AgentNote, type BackgroundCount, type BackgroundWork } from '@latch-code/protocol'
import { settleTool, toolMessage, toolRowMayHaveRun, truncateUnits, type ToolState } from '../mapping.ts'
import { backgroundWork } from '../protocol.ts'
import { upsertStep, type Child } from '../subagents.ts'
import type { RuntimeContext } from './context.ts'
import { childRow, editableChildRow } from './helpers.ts'
import type { UpdateAppliers } from './update-appliers.ts'
import type { AcpState, AcpTask, Live } from './types.ts'

/** What names a piece of the work, on one line. */
export const workLabel = (text: string, redact: (text: string) => string): string =>
  truncateUnits(
    redact(text)
      .replace(/[\s\p{C}]+/gu, ' ')
      .trim(),
    200,
  )

const LOST_COMMANDS = '这些后台命令已随上一个进程结束，没有在运行：'
const LOST_NAMED = 10

const noteOf = (segments: AgentNote['segments']): AgentNote => ({ key: sha256Hex(JSON.stringify(segments)), segments })

/** The Host's note as it stands now, with what the waiting one says of commands that ended. */
export function joinNotes(waiting: AgentNote | undefined, next: AgentNote): AgentNote {
  const lost = waiting?.segments.filter(({ text }) => text.startsWith(LOST_COMMANDS)) ?? []
  return lost.length ? noteOf([...next.segments, ...lost]) : next
}

/** Oldest first, and what does not say since when last. */
function byAge(a: BackgroundWork, b: BackgroundWork): number {
  const [since, other] = [a.since ?? '~', b.since ?? '~']
  return Number(since > other) - Number(since < other)
}

/** `state` is replaced while the runtime starts, so it is read each time. */
interface BackgroundHost {
  readonly state: AcpState
  readonly lives: ReadonlyMap<string, Live>
  readonly runs: ReadonlyMap<string, unknown>
  readonly tools: ReadonlyMap<string, { calls: Map<string, ToolState>; left?: Map<string, ToolState> }>
  readonly updateAppliers: Pick<UpdateAppliers, 'refreshToolRow'>
  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean>
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { staticUnchanged?: boolean }): void
  mark(taskId?: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
}

export class Background {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: BackgroundHost,
  ) {}

  /** The list as the wire or the profile reports it, each time the whole of it. */
  reported(task: AcpTask, live: Live, work: unknown): void {
    if (!Array.isArray(work)) return
    const earlier = new Map(live.backgroundWork?.map(item => [item.id, item]))
    const next = new Map<string, BackgroundWork>()
    for (const item of work.slice(0, BACKGROUND_LIMIT)) {
      const { data } = backgroundWork.safeParse(item)
      if (!data) continue
      const known = earlier.get(data.id)
      const started = data.toolCallId === undefined ? undefined : this.started(task, live, data.toolCallId)
      const since = data.since ?? started?.since ?? known?.since
      const messageId = started?.messageId ?? known?.messageId
      next.set(data.id, {
        id: data.id,
        kind: data.kind,
        label: workLabel(data.label, this.context.redact) || '后台任务',
        ...(since ? { since } : {}),
        ...(messageId ? { messageId } : {}),
        ...(data.stoppable ? { stoppable: true } : {}),
        ...(known?.stopping ? { stopping: true } : {}),
      })
    }
    this.replace(task, live, [...next.values()].sort(byAge))
  }

  /** What goes on in the background of the session, oldest first. Nothing of it is stored. */
  list(task: AcpTask): readonly BackgroundWork[] {
    const live = this.host.lives.get(task.summary.id)
    if (!live) return []
    const agents = live.children.size ? this.agents(task, live) : []
    const reported = live.backgroundWork ?? []
    if (!agents.length && !live.standingBackgroundTasks?.size) return reported
    return [...reported, ...(live.standingBackgroundTasks?.values() ?? []), ...agents].sort(byAge).slice(0, BACKGROUND_LIMIT)
  }

  count(task: AcpTask): BackgroundCount | undefined {
    const list = this.list(task)
    if (!list.length) return undefined
    const commands = list.filter(({ kind }) => kind === 'command').length
    return { commands, tasks: list.filter(({ kind }) => kind !== 'timer').length - commands }
  }

  /** What a settled session goes on with: what ends by itself, or else only commands. A timer that is set does nothing yet. */
  goesOn(task: AcpTask): 'tasks' | 'commands' | undefined {
    const live = this.host.lives.get(task.summary.id)
    if (!live) return undefined
    const count = this.count(task)
    // Some wires know that something goes on, and nothing of what.
    if (!count) return live.wire.hasRunningExecution ? 'tasks' : undefined
    return count.tasks ? 'tasks' : count.commands ? 'commands' : undefined
  }

  /**
   * Stops one piece alone. It stays listed until the harness no longer reports it: a stop that was sent is not one that
   * took effect. `false`: it is not there, cannot be stopped alone, or the harness refused.
   */
  async stop(task: AcpTask, workId: string): Promise<boolean> {
    const sessionId = task.summary.id
    const live = this.host.lives.get(sessionId)
    const item = live?.backgroundWork?.find(({ id }) => id === workId)
    if (!live || !item) return this.host.cancelSubagent(sessionId, workId)
    if (item.stopping) return true
    if (!item.stoppable || !live.wire.stopBackground || live.wire.stopping || task.acp.acpSessionId === undefined) return false
    const mark = (stopping: boolean) =>
      this.replace(
        task,
        live,
        (live.backgroundWork ?? []).map(({ stopping: was, ...other }) => ({
          ...other,
          ...((other.id === workId ? stopping : was) ? { stopping: true as const } : {}),
        })),
      )
    mark(true)
    try {
      await live.wire.stopBackground(task.acp.acpSessionId, workId)
      return true
    } catch {
      mark(false)
      return false
    }
  }

  /** The process is gone, and what it went on with. */
  gone(live: Live, task: AcpTask | undefined): void {
    if (!live.backgroundWork?.length && !live.standingBackgroundTasks?.size) return
    if (task) {
      const commands = (live.backgroundWork ?? []).flatMap(({ kind, label }) => (kind === 'command' ? [label] : []))
      this.lost(task, commands)
      this.host.mark(live.key, { keepCaches: true })
    }
    this.host.notify(live.key)
  }

  /** As `gone`, for a Host that stopped without seeing it, before it settles the rows of `task`: those of earlier turns. */
  recover(task: AcpTask): void {
    if (this.context.selection.profile?.wire !== 'codex') return
    const open = task.summary.status === 'running' || task.summary.status === 'waiting-approval'
    const earlier = open
      ? task.messages.slice(
          0,
          task.messages.findLastIndex(({ role }) => role === 'user'),
        )
      : task.messages
    this.lost(
      task,
      earlier
        .flatMap(row => [row, ...(row.subagent?.steps ?? [])])
        .flatMap(row => (row.tool?.kind === 'execute' && row.tool.title && toolRowMayHaveRun(row) ? [row.tool.title] : [])),
    )
  }

  /** Codex does not learn that its commands ended with its last process, so the next message of the person says it. */
  private lost(task: AcpTask, commands: string[]): void {
    if (this.context.selection.profile?.wire !== 'codex' || !commands.length) return
    const named = commands.slice(0, LOST_NAMED).map(command => `- ${workLabel(command, this.context.redact)}`)
    const more = commands.length > LOST_NAMED ? [`- 以及另外 ${commands.length - LOST_NAMED} 条`] : []
    // The same commands may be lost again.
    delete task.acp.noteSent
    task.acp.note = noteOf([...(task.acp.note?.segments ?? []), { source: 'latch', text: [LOST_COMMANDS, ...named, ...more].join('\n') }])
  }

  private replace(task: AcpTask, live: Live, work: BackgroundWork[]): void {
    if (isDeepStrictEqual(work, live.backgroundWork ?? [])) return
    live.backgroundWork = work
    if (work.some(({ kind }) => kind === 'command')) live.wire.noteCommands?.()
    this.host.notify(task.summary.id)
  }

  /** The row of the call that started it, or of the subagent whose call it was, and since when that call runs. */
  private started(task: AcpTask, live: Live, toolCallId: string): { messageId: string | undefined; since: string | undefined } | undefined {
    const tools = this.host.tools.get(task.summary.id)
    const own = tools?.calls.get(toolCallId) ?? tools?.left?.get(toolCallId)
    if (own) return { messageId: own.id, since: own.startedAt }
    for (const child of live.children.values()) {
      const call = child.tools.get(toolCallId)
      if (call) return { messageId: child.messageId, since: call.startedAt }
    }
    return undefined
  }

  /** The subagents at work, each with those it started itself. One that a running turn waits for is part of that turn. */
  private agents(task: AcpTask, live: Live): BackgroundWork[] {
    const running = this.host.runs.has(task.summary.id)
    const working = new Map<Child, BackgroundWork>()
    for (const child of live.children.values()) {
      if (child.taskId !== task.summary.id || child.ended || (running && !child.async)) continue
      const row = childRow(task, child)
      if (row?.subagent?.status !== 'running' && row?.subagent?.status !== 'waiting') continue
      working.set(child, {
        id: row.id,
        kind: 'agent',
        label: workLabel(row.subagent.title, this.context.redact),
        since: row.createdAt,
        messageId: row.id,
        ...(child.cancellable ? { stoppable: true } : {}),
        ...(child.stopping ? { stopping: true } : {}),
      })
    }
    return [...working].flatMap(([child, item]) => (child.parent && working.has(child.parent) ? [] : [item]))
  }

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
