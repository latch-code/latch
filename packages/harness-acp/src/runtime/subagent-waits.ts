/**
 * Turns whose agent started subagents and went on, or ended its reply, without them: reading Antigravity's own record of
 * the subagents, showing that the turn waits for them, and taking the reply the agent starts by itself once they are
 * done. A wait has no time limit; a stop, the process or the subagents end it.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RunClock } from '@latch-code/core/node-kit'
import type { DriverTaskDetail, PlanEntry, TaskStatus } from '@latch-code/protocol'
import type { SubagentDraft } from '../rows.ts'
import {
  readAntigravityParentSubagents,
  readAntigravityParentTurnProgress,
  readAntigravitySubagent,
  type AntigravityParentTurnProgress,
  type AntigravityStorePlace,
} from '../antigravity-store.ts'
import type { ToolState } from '../mapping.ts'
import { collectRecordedSubagentUserSteps, patchSubagent, settleSubagent, type Child } from '../subagents.ts'
import { compareVersions } from '../version.ts'
import { antigravityPlace } from './children.ts'
import type { RuntimeContext } from './context.ts'
import { activeAsyncChildren, childRow, editableChildRow, trackedAsyncChildren } from './helpers.ts'
import type { QuotaReads } from './quota-reads.ts'
import type { Requests } from './requests.ts'
import type { AcpState, AcpTask, Live, Run } from './types.ts'
import type { UpdateAppliers } from './update-appliers.ts'

/** True when the connected harness holds `session/prompt` open until background subagents and tasks complete. */
export function promptWaitsSubagents(ctx: RuntimeContext, live: Live | undefined): boolean {
  const since = ctx.selection.profile?.promptWaitsSubagentsSince
  if (!since || !live?.agentVersion) return false
  const compared = compareVersions(live.agentVersion, since)
  return compared !== undefined && compared >= 0
}

export function ensureSubagentPlace(ctx: RuntimeContext, task: AcpTask, run: Run): AntigravityStorePlace | undefined {
  if (run.subagentPlace) return run.subagentPlace
  const base = antigravityPlace(ctx, task)
  if (!base) return undefined
  const place: AntigravityStorePlace = {
    ...base,
    leaves: new Map(),
    parentProgress: new Map(),
    parentSubagents: new Map(),
  }
  run.subagentPlace = place
  return place
}

export function stopInPromptSubagentPoll(run: Run): void {
  if (run.subagentPollTimer) {
    clearTimeout(run.subagentPollTimer)
    delete run.subagentPollTimer
  }
}

/** What waiting for subagents uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface SubagentWaitsHost {
  readonly state: AcpState
  readonly closed: boolean
  readonly runs: Map<string, Run>
  readonly lives: ReadonlyMap<string, Live>
  readonly attaching: ReadonlyMap<string, unknown>
  /** The calls and the plans of each session's current turn; a wakeup turn begins with none. */
  readonly tools: Map<string, { seq: number; calls: Map<string, ToolState>; left?: Map<string, ToolState> }>
  readonly plansById: Map<string, Map<string, PlanEntry[]>>
  readonly updateAppliers: Pick<UpdateAppliers, 'settleSegment' | 'stray' | 'leftTools'>
  readonly quotaReads: Pick<QuotaReads, 'askQuota'>
  readonly requests: Pick<Requests, 'openApprovals' | 'hasOpenInteraction'>
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  recordOutput(run: Run): void
  phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void
  working(run: Run): void
  runAccountName(run: Run): string
  holdIdle(live: Live): void
  /** How a turn ends, for the turn a wakeup begins; the prompt's own turns end the same way. */
  terminatedReply(run: Run, notes: string[]): boolean
  failure(run: Run, error: unknown, notes: string[]): TaskStatus
  toolsSettled(run: Run, notes: string[]): Promise<void>
  finishTurn(run: Run, status: TaskStatus, notes: string[]): void
  abandonTurn(run: Run, error: unknown): void
}

export class SubagentWaits {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: SubagentWaitsHost,
  ) {}

  startInPromptSubagentPoll(run: Run, live: Live, delayMs = this.context.limits.subagentPollMs): void {
    if (
      !this.context.selection.profile?.reactiveSubagentWakeup
      || run.reactivePhase
      || run.promptSettled
      || run.cancelRequested
      || this.host.closed
    )
      return
    if (this.host.runs.get(run.taskId) !== run || run.live !== live) return
    if (run.subagentPollTimer || run.subagentPollInFlight) return
    run.subagentPollTimer = setTimeout(() => {
      delete run.subagentPollTimer
      void this.pollInPromptSubagents(run, live)
    }, delayMs)
    run.subagentPollTimer.unref()
  }

  private async pollInPromptSubagents(run: Run, live: Live): Promise<void> {
    if (run.subagentPollInFlight) return
    if (
      run.reactivePhase
      || run.promptSettled
      || run.cancelRequested
      || this.host.closed
      || live.wire.stopping
      || this.host.runs.get(run.taskId) !== run
      || run.live !== live
    ) {
      stopInPromptSubagentPoll(run)
      return
    }
    const task = this.host.state.tasks[run.taskId]
    if (!task) return
    run.subagentPollInFlight = true
    try {
      const place = ensureSubagentPlace(this.context, task, run)
      if (place) await this.syncAntigravitySubagents(task, live, run, place)
      if (
        run.reactivePhase
        || run.promptSettled
        || run.cancelRequested
        || this.host.closed
        || live.wire.stopping
        || this.host.runs.get(run.taskId) !== run
        || run.live !== live
      )
        return
      const currentTask = this.host.state.tasks[run.taskId]
      if (!currentTask) return
      const active = activeAsyncChildren(currentTask, live)
      if (!active.length) {
        if (run.awaitingSubagents !== undefined) {
          delete run.awaitingSubagents
          if (run.activity.phase === 'tool' && run.activity.toolName === 'subagent' && !this.host.requests.hasOpenInteraction(run)) {
            this.host.working(run)
          }
          this.host.notify(run.taskId)
        }
      } else {
        // While the parent has an open text/reasoning segment, allow normal pauses between streamed chunks (especially
        // extended-thinking summaries) before concluding it is idle waiting on subagents; settle that segment once it
        // genuinely goes quiet so the UI does not show live "思考中" alongside "等待 N 个子 Agent 返回结果…".
        const pauseMs = run.segment
          ? run.segment.text
            ? Math.min(5_000, this.context.limits.subagentPollMs * 12)
            : Math.min(10_000, this.context.limits.subagentPollMs * 25)
          : Math.min(2_500, this.context.limits.subagentPollMs * 6)
        const parentQuiet = run.subagentLastParentAt === undefined || this.context.clock() - run.subagentLastParentAt >= pauseMs
        if (parentQuiet && !this.host.requests.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
          const settledSegment = Boolean(run.segment)
          if (run.segment) this.host.updateAppliers.settleSegment(run, currentTask, 'completed')
          const changed =
            settledSegment
            || run.awaitingSubagents !== active.length
            || run.activity.phase !== 'tool'
            || run.activity.toolName !== 'subagent'
          run.awaitingSubagents = active.length
          run.runningTool = undefined
          this.host.phase(run, 'tool', 'subagent')
          if (changed) this.host.notify(run.taskId)
        }
      }
    } finally {
      run.subagentPollInFlight = false
    }
    const currentTask = this.host.state.tasks[run.taskId]
    if (
      currentTask
      && !run.reactivePhase
      && !run.promptSettled
      && !run.cancelRequested
      && !this.host.closed
      && !live.wire.stopping
      && this.host.runs.get(run.taskId) === run
      && run.live === live
    ) {
      const stillActive = activeAsyncChildren(currentTask, live).length > 0
      if (stillActive) {
        this.startInPromptSubagentPoll(run, live)
      } else if (run.subagentPlace && trackedAsyncChildren(currentTask, live).length > 0) {
        // Keep a low-frequency watch poll while `session/prompt` remains open so peer-reopened or background-woken children stream live.
        this.startInPromptSubagentPoll(run, live, Math.min(2_000, Math.max(250, this.context.limits.subagentPollMs * 6)))
      }
    }
  }

  noteParentPromptOutput(run: Run, kind: 'text' | 'thought' | 'tool'): void {
    if (!this.context.selection.profile?.reactiveSubagentWakeup || run.reactivePhase) return
    run.subagentLastParentAt = this.context.clock()
    if (run.awaitingSubagents === undefined) return
    delete run.awaitingSubagents
    const waitingSubagent = run.activity.phase === 'tool' && run.activity.toolName === 'subagent'
    if ((kind !== 'tool' || waitingSubagent) && !this.host.requests.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
      this.host.phase(run, 'model')
    }
  }

  /**
   * Settles background subagents at `end_turn` for harnesses that keep `session/prompt` open until subagents finish
   * (`promptWaitsSubagentsSince`). Runs a final transcript sync with a bounded grace for trailing disk flushes, marks
   * envelope-only rows done, and clears background tool markers without entering a post-turn reactive wait.
   */
  async settleAntigravityPromptSubagents(task: AcpTask, live: Live, run: Run, place?: AntigravityStorePlace): Promise<void> {
    delete run.awaitingSubagents
    delete run.awaitingBackgroundTools
    let active = activeAsyncChildren(task, live)
    if (!active.length) return
    if (place) {
      await this.syncAntigravitySubagents(task, live, run, place)
      active = activeAsyncChildren(task, live)
      const graceMs = Math.max(20, Math.min(150, this.context.limits.subagentPollMs))
      for (
        let attempt = 0;
        attempt < 2
        && active.length > 0
        && !run.cancelRequested
        && !this.host.closed
        && !live.wire.stopping
        && this.host.lives.get(run.taskId) === live;
        attempt++
      ) {
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer)
            delete run.wakeReactiveWait
            resolve()
          }
          const timer = setTimeout(wake, graceMs).unref()
          run.wakeReactiveWait = wake
        })
        if (run.cancelRequested || this.host.closed || live.wire.stopping || this.host.lives.get(run.taskId) !== live) return
        const currentTask = this.host.state.tasks[run.taskId]
        if (!currentTask) return
        await this.syncAntigravitySubagents(currentTask, live, run, place)
        active = activeAsyncChildren(currentTask, live)
      }
    }
    const currentTask = this.host.state.tasks[run.taskId]
    if (!currentTask || run.cancelRequested || this.host.closed || live.wire.stopping || this.host.lives.get(run.taskId) !== live) return
    let changed = false
    for (const child of active) {
      if (childRow(currentTask, child)?.subagent?.observability === 'envelope') {
        const row = editableChildRow(currentTask, child)!
        patchSubagent(
          row,
          { sessionId: child.acpSessionId, state: { state: 'idle', stopReason: 'end_turn' } },
          this.context.redact,
          this.host.now(),
        )
        child.status = 'done'
        changed = true
      }
    }
    if (changed) {
      this.host.touch(currentTask)
      this.host.mark(currentTask.summary.id)
      this.host.notify(currentTask.summary.id)
    }
  }

  canBeginReactiveWakeup(task: AcpTask, live: Live): boolean {
    return (
      this.context.selection.profile?.reactiveSubagentWakeup === true
      && !this.host.closed
      && live.initialized
      && !live.wire.stopping
      && !live.warmOnly
      && !task.summary.archived
      && task.summary.status === 'idle'
      && task.summary.runOutcome !== 'cancelled'
      && !this.host.runs.has(task.summary.id)
      && !this.host.attaching.has(task.summary.id)
    )
  }

  /**
   * Re-enters a live `running` turn when a `reactiveSubagentWakeup` session that already settled to `idle`
   * (for example after a backgrounded command, timer, workflow, or long silent pause) starts streaming a wakeup turn.
   */
  beginReactiveWakeup(task: AcpTask, live: Live, kind: 'thought' | 'tool' | 'text'): Run {
    const taskId = task.summary.id
    this.host.holdIdle(live)
    this.host.updateAppliers.stray.delete(taskId)
    const now = this.context.clock()
    const seq = ++task.acp.turnSeq
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => {
      resolveDone = resolve
    })
    const run: Run = {
      id: randomUUID(),
      taskId,
      seq,
      prompt: '',
      sent: true,
      live,
      acpSessionId: task.acp.acpSessionId,
      cancelRequested: false,
      clock: new RunClock(this.context.clock),
      activity: { phase: kind === 'tool' ? 'tool' : 'model' },
      lastEventAt: now,
      lastOutputAt: now,
      done,
      resolveDone,
      notes: [],
      reactivePhase: true,
      reactiveOnly: true,
      reactiveBaselineMs: now,
      ...(live.lastParentTurn?.byteSize ? { parentLogStartOffset: live.lastParentTurn.byteSize } : {}),
      wakeupWave: 1,
      wakeupEventAt: now,
      lastWakeupKind: kind,
    }
    task.summary.status = 'running'
    task.summary.runId = run.id
    delete task.summary.runOutcome
    delete task.summary.runEnd
    this.host.tools.set(taskId, { seq: run.seq, calls: new Map(), ...this.host.updateAppliers.leftTools(taskId, run.seq) })
    this.host.plansById.delete(taskId)
    this.host.runs.set(taskId, run)
    this.host.touch(task)
    this.host.mark(taskId)
    this.host.notify(taskId)
    void this.driveReactiveWakeup(run).catch(error => this.host.abandonTurn(run, error))
    return run
  }

  private async driveReactiveWakeup(run: Run): Promise<void> {
    let status: TaskStatus = 'idle'
    const notes: string[] = []
    try {
      const currentTask = this.host.state.tasks[run.taskId]
      const place = currentTask && ensureSubagentPlace(this.context, currentTask, run)
      status = await this.awaitReactiveSubagents(run, notes, place)
    } catch (error) {
      status = this.host.failure(run, error, notes)
    } finally {
      await run.imageChain
      await this.host.toolsSettled(run, notes)
      this.host.finishTurn(run, status, [...run.notes, ...notes])
    }
  }

  reactiveOutput(run: Run, kind: 'thought' | 'tool' | 'text'): void {
    if (run.wakeupEventAt === undefined) run.wakeupWave = (run.wakeupWave ?? 0) + 1
    run.wakeupEventAt = this.context.clock()
    run.lastWakeupKind = kind
    delete run.wakeupTurnEnded
    if (kind !== 'tool' && !this.host.requests.hasOpenInteraction(run) && !this.hasRunningParentTool(run)) {
      this.host.phase(run, 'model')
    }
    run.wakeReactiveWait?.()
  }

  hasRunningParentTool(run: Run): boolean {
    const calls = this.host.tools.get(run.taskId)
    if (calls?.seq !== run.seq) return false
    for (const state of calls.calls.values()) {
      if (!state.coalescedSubagent && !state.final && state.status === 'in_progress') return true
    }
    return false
  }

  /** Missing logs never turn a last-known running state into proof of completion. */
  async syncAntigravitySubagents(task: AcpTask, live: Live, run: Run, place: AntigravityStorePlace): Promise<Set<Child>> {
    const unavailable = new Set<Child>()
    const children = trackedAsyncChildren(task, live)
    if (!children.length) return unavailable

    let parentRead: ReturnType<typeof readAntigravityParentSubagents> | undefined
    const readSpawned = () =>
      (parentRead ??= readAntigravityParentSubagents(
        place,
        task.acp.acpSessionId!,
        run.parentLogStartOffset ? { minOffset: run.parentLogStartOffset } : undefined,
      ))
    if (task.acp.acpSessionId && children.some(child => !child.nativeSessionId)) {
      const spawned = await readSpawned()
      const unbound = new Set(children.filter(child => !child.nativeSessionId))
      const unmatchedRefs: typeof spawned = []
      // First pass: bind exact role + prompt matches before falling back positionally.
      for (const ref of spawned) {
        if (!unbound.size) break
        if (live.children.has(ref.conversationId)) continue
        let matched: Child | undefined
        for (const child of unbound) {
          const row = childRow(task, child)?.subagent
          const sameRole = ref.role ? row?.title === ref.role : ref.typeName ? row?.role === ref.typeName : false
          if (sameRole && (!ref.prompt || row?.prompt === ref.prompt)) {
            matched = child
            break
          }
        }
        if (matched) {
          matched.nativeSessionId = ref.conversationId
          live.children.set(ref.conversationId, matched)
          unbound.delete(matched)
        } else {
          unmatchedRefs.push(ref)
        }
      }
      // Second pass: bind remaining refs from this turn positionally (for truncated prompts or custom titles).
      for (const ref of unmatchedRefs) {
        if (!unbound.size) break
        if (live.children.has(ref.conversationId)) continue
        const matched = unbound.values().next().value!
        matched.nativeSessionId = ref.conversationId
        live.children.set(ref.conversationId, matched)
        unbound.delete(matched)
      }
    }

    let changed = false
    for (const child of children) {
      if (!child.nativeSessionId) continue
      const currentRow = childRow(task, child)
      if (!currentRow?.subagent) continue
      let snap = await readAntigravitySubagent(place, child.nativeSessionId)
      // One that could not start, or stopped over an error, still looks at work in its own record. A later step there is a new start.
      if (task.acp.acpSessionId && (!snap || snap.status === 'running')) {
        const failure = (await readSpawned()).find(ref => ref.conversationId === child.nativeSessionId)?.failure
        if (failure && !((snap?.steps.at(-1)?.createdAt ?? '') > failure.at))
          snap = { stats: {}, ...snap, steps: [...(snap?.steps ?? [])], status: 'failed', error: failure.error }
      }
      if (run.cancelRequested || this.host.closed || live.wire.stopping || this.host.lives.get(run.taskId) !== live) break
      if (!snap) {
        if (currentRow.subagent.status === 'running' || currentRow.subagent.status === 'waiting') unavailable.add(child)
        continue
      }
      if (snap.nested?.length) {
        const nestedMap = (live.nestedAntigravityChildren ??= new Map())
        for (const ref of snap.nested) {
          nestedMap.delete(ref.conversationId)
          nestedMap.set(ref.conversationId, { parent: child, title: ref.title })
          while (nestedMap.size > 512) nestedMap.delete(nestedMap.keys().next().value!)
        }
      }
      const subagent = childRow(task, child)?.subagent
      if (!subagent || subagent.status === 'cancelled') continue
      // A send_message can reopen a finished child (or nested child) before its new USER_INPUT / SYSTEM_MESSAGE reaches
      // disk. Hold stale non-running snapshots briefly until the new entry appears across the subagent tree.
      if (child.pendingFollowUps?.size) {
        const directRecorded = snap.steps.filter(step => step.role === 'user' && !step.id.startsWith('followup:'))
        const treeRecorded = collectRecordedSubagentUserSteps(snap.steps)
        const claimed = new Set<string>()
        const nowMs = this.context.clock()
        let awaitingFlush = false
        for (const [callKey, entry] of child.pendingFollowUps) {
          const pool = entry.nested ? treeRecorded : directRecorded
          const matched = pool.find(step => !entry.knownIds.has(step.id) && !claimed.has(step.id))
          if (matched) claimed.add(matched.id)
          if (matched || nowMs - entry.sentAtMs >= 5_000) {
            child.pendingFollowUps.delete(callKey)
          } else if (snap.status !== 'running') {
            awaitingFlush = true
          }
        }
        if (awaitingFlush) continue
      }
      if (subagent.steps === snap.steps && !subagent.steps.some(step => step.id.startsWith('followup:'))) continue
      const failed = subagent.steps.filter(step => step.id.startsWith('followup:') && step.state === 'failed')
      const pendingDirect = child.pendingFollowUps?.size
        ? subagent.steps.filter(
            step =>
              step.id.startsWith('followup:') && step.state !== 'failed' && child.pendingFollowUps!.has(step.id.slice('followup:'.length)),
          )
        : []
      const extra = [...pendingDirect, ...failed]
      const steps = extra.length ? [...snap.steps, ...extra] : snap.steps
      const { nested: _nested, ...snapFields } = snap
      const next: SubagentDraft = { ...subagent, ...snapFields, observability: 'streamed' as const, steps }
      if (snapFields.result === undefined) delete next.result
      if (snapFields.error === undefined) delete next.error
      if (isDeepStrictEqual(subagent, next)) continue
      const row = editableChildRow(task, child)!
      row.subagent = next
      child.recorded = true
      child.status = next.status
      if (next.status === 'running') delete child.ended
      else if (next.status === 'done' || next.status === 'failed' || next.status === 'cancelled') child.ended = true
      row.state =
        next.status === 'done' ? 'completed' : next.status === 'failed' ? 'failed' : next.status === 'cancelled' ? 'cancelled' : 'running'
      changed = true
    }
    if (changed) {
      run.lastEventAt = this.context.clock()
      this.host.recordOutput(run)
      this.host.touch(task)
      this.host.mark(task.summary.id)
      this.host.notify(task.summary.id)
    }
    return unavailable
  }

  /**
   * Holds a turn whose parent `session/prompt` returned `end_turn` after launching background subagents
   * (`reactiveSubagentWakeup`), polling child transcripts when `cliStore` is available and streaming the parent's
   * unsolicited reactive-wakeup continuation in place until all background subagents and the wakeup reply settle.
   */
  async awaitReactiveSubagents(run: Run, notes: string[], place?: AntigravityStorePlace): Promise<TaskStatus> {
    if (place) {
      place.leaves ??= new Map()
      place.parentProgress ??= new Map()
      place.parentSubagents ??= new Map()
    }
    let allSettledSince: number | undefined
    const initialTask = this.host.state.tasks[run.taskId]
    let baselineParent: AntigravityParentTurnProgress | undefined =
      run.reactiveOnly && run.live?.lastParentTurn
        ? run.live.lastParentTurn
        : place && initialTask?.acp.acpSessionId
          ? await readAntigravityParentTurnProgress(place, initialTask.acp.acpSessionId)
          : undefined
    try {
      for (;;) {
        if (this.host.closed || run.hostStopped) {
          run.end = 'host-stopped'
          return 'interrupted'
        }
        if (run.cancelRequested) {
          if (run.live && !run.live.wire.stopping) await run.live.wire.stop('stop', this.context.limits.stopGraceMs).catch(() => {})
          return 'cancelled'
        }
        const live = run.live
        if (!live || this.host.lives.get(run.taskId) !== live || live.wire.stopping) {
          run.end = 'process-exited'
          notes.push(`${this.host.runAccountName(run)} 在等待后台任务返回结果时退出了。`)
          return 'failed'
        }
        const currentTask = this.host.state.tasks[run.taskId]
        if (!currentTask) return 'idle'
        const unavailable = place && (await this.syncAntigravitySubagents(currentTask, live, run, place))
        const parentTurn =
          place && currentTask.acp.acpSessionId ? await readAntigravityParentTurnProgress(place, currentTask.acp.acpSessionId) : undefined
        if (this.host.closed || run.cancelRequested || this.host.lives.get(run.taskId) !== live || live.wire.stopping) continue

        const active = activeAsyncChildren(currentTask, live)
        const pendingBg = run.awaitingBackgroundTools
        const hasPendingBg = Boolean(pendingBg && pendingBg.size > 0)
        const nextCount = active.length || undefined
        if (run.awaitingSubagents !== nextCount) {
          run.awaitingSubagents = nextCount
          if (nextCount && run.wakeupEventAt === undefined && !this.host.requests.openApprovals(run.taskId).length) {
            run.runningTool = undefined
            this.host.phase(run, 'tool', 'subagent')
          }
          this.host.notify(run.taskId)
        } else if (hasPendingBg && !nextCount && run.wakeupEventAt === undefined && !this.host.requests.openApprovals(run.taskId).length) {
          const label = pendingBg!.values().next().value?.label
          if (label && (run.activity.phase !== 'tool' || run.activity.toolName !== label)) {
            run.runningTool = undefined
            this.host.phase(run, 'tool', label)
            this.host.notify(run.taskId)
          }
        }

        const parentTranscriptMoved =
          parentTurn !== undefined
          && (baselineParent === undefined
            ? parentTurn.lastAtMs !== undefined
              && run.reactiveBaselineMs !== undefined
              && parentTurn.lastAtMs >= run.reactiveBaselineMs - 2_000
            : parentTurn.byteSize > baselineParent.byteSize
              || parentTurn.entryCount > baselineParent.entryCount
              || (parentTurn.entryCount === baselineParent.entryCount && parentTurn.tailKey !== baselineParent.tailKey)
              || (run.reactiveOnly === true
                && parentTurn.lastAtMs !== undefined
                && run.reactiveBaselineMs !== undefined
                && parentTurn.lastAtMs >= run.reactiveBaselineMs - 2_000))
        const parentTranscriptBusy = Boolean(parentTurn?.midTurn && parentTranscriptMoved)
        const parentBusy = this.host.requests.hasOpenInteraction(run) || this.hasRunningParentTool(run) || parentTranscriptBusy
        const now = this.context.clock()

        if (run.wakeupEventAt !== undefined) {
          allSettledSince = undefined
          const quietNeededMs = run.wakeupTurnEnded
            ? Math.min(this.context.limits.subagentWakeupIdleMs, 400)
            : run.lastWakeupKind === 'tool' || run.lastWakeupKind === 'thought'
              ? this.context.limits.subagentWakeupIdleMs * 4
              : this.context.limits.subagentWakeupIdleMs
          // Time spent waiting for a tool, a person, or an unfinished parent wakeup step on disk is not end-of-turn silence.
          if (parentBusy) run.wakeupEventAt = now
          else if (now - run.wakeupEventAt >= quietNeededMs) {
            if (run.segment) this.host.updateAppliers.settleSegment(run, currentTask, 'completed')
            const wave = run.wakeupWave ?? 1
            if (pendingBg) {
              for (const [id, entry] of pendingBg) {
                if (entry.wave < wave) pendingBg.delete(id)
              }
            }
            let changed = false
            for (const child of active) {
              if (!childRow(currentTask, child)?.subagent || (child.spawnWave ?? 0) >= wave) continue
              const row = editableChildRow(currentTask, child)!
              if (row.subagent!.observability === 'envelope') {
                patchSubagent(
                  row,
                  { sessionId: child.acpSessionId, state: { state: 'idle', stopReason: 'end_turn' } },
                  this.context.redact,
                  this.host.now(),
                )
                child.status = 'done'
                changed = true
              } else if (unavailable?.has(child)) {
                // The parent resumed but the log stopped being readable. Keep its last steps, without inventing a result.
                changed = settleSubagent(row, this.host.now()) || changed
                child.status = 'unknown'
              }
            }
            if (changed) {
              this.host.touch(currentTask)
              this.host.mark(currentTask.summary.id)
            }
            const remaining = activeAsyncChildren(currentTask, live)
            const remainingBg = Boolean(pendingBg && pendingBg.size > 0)
            if (remaining.length === 0 && !remainingBg) {
              if (parentTurn) live.lastParentTurn = parentTurn
              else if (baselineParent) live.lastParentTurn = baselineParent
              this.host.quotaReads.askQuota(live, true)
              return this.host.terminatedReply(run, notes) ? 'failed' : 'idle'
            }
            if (parentTurn) baselineParent = parentTurn
            run.wakeupEventAt = undefined
            delete run.lastWakeupKind
            delete run.wakeupTurnEnded
            run.awaitingSubagents = remaining.length || undefined
            const nextLabel = remaining.length ? 'subagent' : (pendingBg?.values().next().value?.label ?? 'subagent')
            run.runningTool = undefined
            this.host.phase(run, 'tool', nextLabel)
            this.host.notify(run.taskId)
          }
        } else if (active.length === 0 && !hasPendingBg && !parentBusy) {
          allSettledSince ??= now
          if (now - allSettledSince >= this.context.limits.subagentWakeupIdleMs * 3) {
            if (parentTurn) live.lastParentTurn = parentTurn
            else if (baselineParent) live.lastParentTurn = baselineParent
            return 'idle'
          }
        } else {
          allSettledSince = undefined
        }

        // Without a local transcript only a wire event, a stop or an exit can advance a waiting child or background tool.
        const waitMs =
          run.wakeupEventAt !== undefined
            ? Math.max(20, Math.min(250, Math.ceil(this.context.limits.subagentWakeupIdleMs / 3)))
            : (active.length || hasPendingBg) && !place
              ? undefined
              : this.context.limits.subagentPollMs
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer)
            delete run.wakeReactiveWait
            resolve()
          }
          const timer = waitMs === undefined ? undefined : setTimeout(wake, waitMs).unref()
          run.wakeReactiveWait = wake
        })
      }
    } finally {
      delete run.reactivePhase
      delete run.reactiveOnly
      delete run.reactiveBaselineMs
      delete run.awaitingSubagents
      delete run.awaitingBackgroundTools
      delete run.wakeupEventAt
      delete run.wakeupWave
      delete run.lastWakeupKind
      delete run.wakeupTurnEnded
      delete run.wakeReactiveWait
    }
  }
}
