/**
 * Qwen Code's subagents (0.27.4, `SubAgentTracker.ts` and `background-tasks.ts`). What one does comes on the session that
 * started it, each update naming the call that did, but what it asks names nothing. Latch gets both as if on a session of
 * the subagent's own. One in the background works without a word, and the session says when it is over.
 */
import { z } from 'zod'
import type { Asker, DialectIo } from '../dialect.ts'
import { isRecord } from '../process.ts'
import { ACTIVE_WORK_METHOD, activeWork } from './qwen-work.ts'

const STOP_METHOD = 'qwen/control/session/task/cancel'
const STOP_MS = 5_000
/** Reports in a row that nothing goes on in the background: one that was not said to be over is no longer at work. */
const QUIET_REPORTS = 2

const launched = z.object({
  rawOutput: z.object({ status: z.literal('background') }),
  content: z.tuple([z.object({ content: z.object({ text: z.string() }) })]).rest(z.unknown()),
})
/** What a call that left a subagent in the background says it is called: its model and Latch reach it by that. */
export const launchedTask = (call: unknown): string | undefined =>
  /^task_id: (\S{1,256})/mu.exec(launched.safeParse(call).data?.content[0].content.text ?? '')?.[1]

interface Agent {
  sessionId: string
  /** What Qwen Code calls it. */
  task: string
  /** In the background, where it may be at work again after its end. */
  background?: { atWork: boolean; quiet: number }
}

export class QwenAgents {
  /** Whose each call is: the session ID a subagent is reported under, by its call's session and ID. */
  private readonly calls = new Map<string, string>()
  /** By that ID, each that can be stopped alone. */
  private readonly agents = new Map<string, Agent>()
  /** Whom the messages that are on their way are for, by call. */
  private readonly messages = new Map<string, string>()

  constructor(private readonly io: DialectIo) {}

  /** `true`: the notification goes no further. */
  observe(method: string, params: unknown): boolean {
    if (method === ACTIVE_WORK_METHOD) this.reported(params)
    if (method !== 'session/update' || !isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) return false
    const { sessionId, update } = params
    const meta = isRecord(update._meta) ? update._meta : {}
    // Its record, which it tells again as it opens the session.
    if (meta.timestamp !== undefined) return false
    const call = typeof update.toolCallId === 'string' ? `${sessionId}/${update.toolCallId}` : undefined
    // The times of a call, a subagent's too, and a line on the starting call for each one that a subagent makes.
    if (call !== undefined && update.status == null && isRecord(meta.toolLifecycle)) {
      const agent = this.calls.get(call)
      const { subagentId } = meta.toolLifecycle
      if (agent !== undefined && typeof subagentId === 'string' && !this.agents.has(agent))
        this.begun(agent, { sessionId, task: subagentId })
      return true
    }
    if (meta.subagentProgress === true) return true
    const starter = meta.parentToolCallId
    if (typeof starter !== 'string') {
      if (call !== undefined) this.called(sessionId, call, update, meta)
      else if (meta.source === 'background_task_completed') this.over(sessionId, meta.backgroundTask)
      return false
    }
    // What its model used counts for the turn.
    if (meta.usage !== undefined) return false
    const agent = `${this.calls.get(`${sessionId}/${starter}`) ?? sessionId}/${starter}`
    if (call !== undefined && update.sessionUpdate === 'tool_call') this.calls.set(call, agent)
    this.io.report(method, { ...params, sessionId: agent })
    return true
  }

  /** Whose call it asks about. Each was reported before. */
  asker(params: unknown): Asker | undefined {
    if (!isRecord(params) || !isRecord(params.toolCall)) return undefined
    const sessionId = this.calls.get(`${String(params.sessionId)}/${String(params.toolCall.toolCallId)}`)
    return sessionId === undefined ? undefined : { sessionId }
  }

  /** Whether one goes on after the turn that began it. */
  working(agent: string): boolean {
    return this.agents.get(agent)?.background?.atWork === true
  }

  /** The person stops one alone. Its end is told like any other. */
  stop(agent: string): boolean {
    const known = this.agents.get(agent)
    if (!known) return false
    this.io.request(STOP_METHOD, { sessionId: known.sessionId, taskId: known.task, taskKind: 'agent' }, STOP_MS).catch(() => {})
    return true
  }

  /** A call of the session's own. */
  private called(sessionId: string, call: string, update: Record<string, unknown>, meta: Record<string, unknown>): void {
    // Whatever subagent had one of that ID before.
    if (update.sessionUpdate === 'tool_call') this.calls.delete(call)
    const { status, rawInput } = update
    if (meta.toolName === 'send_message' && isRecord(rawInput) && typeof rawInput.task_id === 'string')
      this.messages.set(call, rawInput.task_id)
    if (status !== 'completed' && status !== 'failed') return
    const target = this.messages.get(call)
    if (target !== undefined) {
      this.messages.delete(call)
      const agent = [...this.agents].find(([, known]) => known.sessionId === sessionId && known.task === target)?.[1]
      if (agent?.background && status === 'completed') agent.background = { atWork: true, quiet: 0 }
    }
    if (meta.toolName !== 'agent') return
    this.agents.delete(call)
    for (const [other, agent] of this.calls) if (agent === call) this.calls.delete(other)
    const task = launchedTask(update)
    if (task !== undefined) this.begun(call, { sessionId, task, background: { atWork: true, quiet: 0 } })
  }

  private begun(agent: string, known: Agent): void {
    this.agents.set(agent, known)
    this.tell(agent, known, { capabilities: { cancel: {} } })
  }

  private over(sessionId: string, task: unknown): void {
    if (!isRecord(task) || task.kind !== 'agent') return
    const { status } = task
    this.rest(
      `${sessionId}/${String(task.toolUseId)}`,
      status === 'failed'
        ? { state: 'idle', error: 'failed' }
        : { state: 'idle', stopReason: status === 'cancelled' ? status : 'end_turn' },
    )
  }

  private rest(agent: string, state: Record<string, unknown>): void {
    const known = this.agents.get(agent)
    if (!known?.background?.atWork) return
    known.background.atWork = false
    this.tell(agent, known, { state })
  }

  private tell(agent: string, { sessionId, background }: Agent, said: Record<string, unknown>): void {
    const observability = background ? { observability: 'envelope' } : {}
    this.io.report('session/update', {
      sessionId,
      update: { sessionUpdate: 'subagent_update', sessionId: agent, ...observability, ...said },
    })
  }

  private reported(params: unknown): void {
    const { data } = activeWork.safeParse(params)
    if (!data) return
    const busy = new Set(data.sessions.flatMap(session => (session.hasRunningBackgroundTasks ? [session.sessionId] : [])))
    for (const [agent, { sessionId, background }] of this.agents) {
      if (!background?.atWork) continue
      background.quiet = busy.has(sessionId) ? 0 : background.quiet + 1
      if (background.quiet >= QUIET_REPORTS) this.rest(agent, { state: 'unknown' })
    }
  }
}
