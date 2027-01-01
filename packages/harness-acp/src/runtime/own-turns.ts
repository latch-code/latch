/**
 * Turns the harness begins by itself: a timer it set, background work of its own that ended, a goal it goes on with. Latch
 * takes one only on the process that last ran a message a person wrote in the session's own composer. It is then a turn
 * like any other, with a row that opens it, a stop, approvals and a record of its changes; every other one is stopped by
 * the wire, so nothing runs that nobody can see.
 */
import { randomUUID } from 'node:crypto'
import type { RunFileTracking } from '@latch-code/core/file-tracking'
import { isoTime } from '@latch-code/core/node-kit'
import type { DriverTaskDetail, OwnTurnCause, PlanEntry, TaskStatus } from '@latch-code/protocol'
import type { ToolState } from '../mapping.ts'
import { ConnectionClosed } from '../wires/process.ts'
import { saysOfTurn, type OwnTurn } from '../wires/types.ts'
import { accountName, type RuntimeContext } from './context.ts'
import type { Requests } from './requests.ts'
import type { AcpState, AcpTask, HeldTurn, Live, Run } from './types.ts'
import { preserveLegacyPlan, type UpdateAppliers } from './update-appliers.ts'
import { prepareTurnUsage } from './usage.ts'

/** What opens the turn in the session's record; a client that knows `Message.ownTurn` says it in its own words. */
const OPENED: Readonly<Record<OwnTurnCause, (name: string) => string>> = {
  timer: name => `到了 ${name} 设定的时间，它自己继续。`,
  background: name => `${name} 的后台任务有了结果，它自己继续。`,
  goal: name => `${name} 继续推进目标。`,
  other: name => `${name} 自己开始了一轮。`,
}

/** What an own turn uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface OwnTurnsHost {
  readonly state: AcpState
  readonly closed: boolean
  readonly runs: ReadonlyMap<string, Run>
  readonly lives: ReadonlyMap<string, Live>
  readonly tools: Map<string, { seq: number; calls: Map<string, ToolState>; left?: Map<string, ToolState> }>
  readonly plansById: Map<string, Map<string, PlanEntry[]>>
  readonly updateAppliers: Pick<UpdateAppliers, 'stray' | 'leftTools'>
  readonly requests: Pick<Requests, 'permissions'>
  readonly fileTracking: Pick<RunFileTracking, 'start'>
  now(): string
  onNotification(live: Live, method: string, params: unknown): void
  touch(task: AcpTask): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void
  holdIdle(live: Live): void
  /** A turn, a start or a change of the session's settings is under way. */
  occupied(key: string): boolean
  reserve(taskId: string, seq: number, prompt: string): Run
  requestCancel(run: Run, withGrace: boolean): void
  outcome(run: Run, result: unknown, notes: string[]): TaskStatus
  failure(run: Run, error: unknown, notes: string[]): TaskStatus
  toolsSettled(run: Run, notes: string[]): Promise<void>
  finishTurn(run: Run, status: TaskStatus, notes: string[]): void
  abandonTurn(run: Run, error: unknown): void
}

export class OwnTurns {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: OwnTurnsHost,
  ) {}

  /** Whether the turn is the session's from here on (`WireHandlers.ownTurn`). */
  async take(live: Live, acpSessionId: string, turn: OwnTurn): Promise<boolean> {
    // A turn that is not taken settles for nobody.
    turn.done.catch(() => {})
    const taskId = live.sessions.get(acpSessionId)
    if (taskId === undefined) return false
    let answered!: () => void
    const held: HeldTurn = { reports: [], answered: new Promise(resolve => (answered = resolve)) }
    const earlier = live.heldTurn
    live.heldTurn = held
    let taken = false
    try {
      await earlier?.answered
      // The wire has answered the prompt before it, so that turn is ending: this one opens after it is on record. A
      // message that has not gone out yet goes first.
      const before = this.host.runs.get(taskId)
      if (turn.amid) taken = before !== undefined && (await this.joins(live, before, turn))
      else if (!before || before.sent) {
        await before?.done
        const task = this.host.state.tasks[taskId]
        taken = task !== undefined && this.takes(live, task, acpSessionId)
        if (task && taken) this.begin(live, task, acpSessionId, turn)
      }
    } finally {
      if (live.heldTurn === held) delete live.heldTurn
      for (const { method, params, ofTurn } of held.reports) {
        if (taken || !(ofTurn || saysOfTurn(acpSessionId, method, params))) this.host.onNotification(live, method, params)
      }
      answered()
    }
    return taken
  }

  /**
   * The person's message is on its way and waits for this turn, so what it does is told in that message's turn, and on
   * record before any of it is shown.
   */
  private async joins(live: Live, run: Run, turn: OwnTurn): Promise<boolean> {
    if (!live.ownTurns || run.live !== live || run.cancelRequested) return false
    try {
      await this.context.options.securityEvent?.({ type: 'own-turn', sessionId: run.taskId, runId: run.id, cause: turn.cause })
    } catch {
      return false
    }
    const task = this.host.state.tasks[run.taskId]
    if (!task || run.cancelRequested || this.host.runs.get(run.taskId) !== run) return false
    const text = `${OPENED[turn.cause](accountName(this.context, live.account))}这条消息等它结束后再发给它。`
    task.messages.push({ id: randomUUID(), role: 'system', text, createdAt: this.host.now() })
    this.host.touch(task)
    this.host.mark(run.taskId)
    this.host.notify(run.taskId)
    return true
  }

  private takes(live: Live, task: AcpTask, acpSessionId: string): boolean {
    return (
      live.ownTurns === true
      && !this.host.closed
      && this.host.lives.get(task.summary.id) === live
      && !live.wire.stopping
      && !live.warmOnly
      && task.acp.acpSessionId === acpSessionId
      && !task.acp.contextCleared
      && !task.acp.drift
      && !task.summary.archived
      && task.summary.status !== 'running'
      && !this.host.occupied(task.summary.id)
    )
  }

  private begin(live: Live, task: AcpTask, acpSessionId: string, turn: OwnTurn): void {
    const { summary } = task
    const taskId = summary.id
    const after = summary.runOutcome === 'completed' ? summary.runId : undefined
    this.host.holdIdle(live)
    const run = this.host.reserve(taskId, ++task.acp.turnSeq, '')
    run.sent = true
    run.live = live
    run.acpSessionId = acpSessionId
    run.userMessageId = randomUUID()
    if (live.receivedAttachments) run.sensitiveOutput = true
    preserveLegacyPlan(task)
    delete task.plan
    task.messages.push({
      id: run.userMessageId,
      role: 'system',
      text: OPENED[turn.cause](accountName(this.context, live.account)),
      ownTurn: { cause: turn.cause, ...(after ? { after } : {}) },
      turnId: run.id,
      createdAt: isoTime(run.clock.startedAt),
    })
    summary.status = 'running'
    summary.runId = run.id
    delete summary.runOutcome
    delete summary.runEnd
    this.host.tools.set(taskId, { seq: run.seq, calls: new Map(), ...this.host.updateAppliers.leftTools(taskId, run.seq) })
    this.host.updateAppliers.stray.delete(taskId)
    this.host.plansById.delete(taskId)
    prepareTurnUsage(task, run)
    if (live.gateway) {
      run.gatewayMark = live.gateway.requests()
      live.gateway.takeTurn()
    }
    this.host.phase(run, 'model')
    // What a subagent of an earlier turn still asks is asked during this one now.
    for (const permission of this.host.requests.permissions.values()) {
      if (permission.taskId !== taskId) continue
      summary.status = 'waiting-approval'
      run.clock.openWait(permission.approval.id)
      this.host.phase(run, 'approval', permission.approval.toolName, run.clock.live().runWaitingSince)
    }
    run.admission = this.admit(task, run, turn.cause).finally(() => {
      delete run.admission
    })
    this.host.touch(task)
    this.host.mark(taskId, { keepCaches: true })
    this.host.notify(taskId)
    void this.drive(live, run, turn).catch(error => this.host.abandonTurn(run, error))
  }

  /** What an ordinary turn waits for before its prompt goes out: here the turn is stopped when its record cannot be written. */
  private async admit(task: AcpTask, run: Run, cause: OwnTurnCause): Promise<void> {
    try {
      await this.context.options.securityEvent?.({ type: 'own-turn', sessionId: run.taskId, runId: run.id, cause })
    } catch {
      run.notes.push(`Latch 没能记下 ${accountName(this.context, run.live?.account)} 自己开始的这一轮，已停止它。`)
      this.host.requestCancel(run, true)
      return
    }
    if (task.summary.mode !== 'chat')
      await this.host.fileTracking.start(
        run.taskId,
        run.id,
        task.summary.folders?.length ? task.summary.folders : [{ id: 'default', path: task.acp.cwd }],
      )
  }

  private async drive(live: Live, run: Run, turn: OwnTurn): Promise<void> {
    let status: TaskStatus = 'idle'
    const notes: string[] = []
    try {
      const exited = live.wire.exited.then(info => {
        throw new ConnectionClosed(info)
      })
      const result = await Promise.race([turn.done, exited])
      run.promptSettled = true
      status = this.host.outcome(run, result, notes)
    } catch (error) {
      status = this.host.failure(run, error, notes)
    } finally {
      await run.admission
      await run.imageChain
      await this.host.toolsSettled(run, notes)
      this.host.finishTurn(run, status, [...run.notes, ...notes])
    }
  }
}
