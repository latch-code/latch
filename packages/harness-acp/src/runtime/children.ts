/**
 * The subagents a session started, as rows of its own: announced, updated and ended from the agent's reports on their own
 * sessions or from the parent's calls, never wider than the session's mode; and the record of each call the harness's own
 * model decided. All of it runs synchronously, in the order the reports came.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { maskKnownSecretsIn, sha256Hex } from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import type { HarnessSecurityEvent } from '@latch-code/sdk'
import type { AntigravityStorePlace } from '../antigravity-store.ts'
import {
  afterEnd,
  blockText,
  clip,
  configFromOptions,
  reportedToolFields,
  settleTool,
  toolKind,
  toolMessage,
  truncateUnits,
  type ToolState,
} from '../mapping.ts'
import { classifyMode, modeAnswer } from '../permission.ts'
import type { ChildEnd, ProjectedChild, SubagentCallAction, ToolDenial } from '../profiles/index.ts'
import {
  chunkUpdate,
  configUpdate,
  modeUpdate,
  sessionMessage,
  sessionMessageChunk,
  toolFields,
  type PermissionOption,
  type ToolFields,
} from '../protocol.ts'
import { editableSubagent, type RowDraft } from '../rows.ts'
import {
  childCall,
  childMessage,
  childText,
  collectRecordedSubagentUserSteps,
  findStep,
  MAX_DEPTH,
  patchSubagent,
  subagentRow,
  subagentTitle,
  subagentUpdate,
  upsertStep,
  type Child,
  type SubagentUpdate,
} from '../subagents.ts'
import { expectedMode, hiddenConfig, latchMarks, modeOption, modeTier, type RuntimeContext } from './context.ts'
import { activeAsyncChildren, childRow, editableChildRow, outputOnly, reportedRow, reviewVerdict, streaming } from './helpers.ts'
import { codexMemberTurnHash } from './route-check.ts'
import { LOOKING_KINDS, type AcpState, type AcpTask, type Live, type ModeChange, type Run } from './types.ts'
import { sessionReferences, type UpdateAppliers } from './update-appliers.ts'
import type { WritePump } from './write-pump.ts'

export function antigravityPlace(ctx: RuntimeContext, task: AcpTask): AntigravityStorePlace | undefined {
  const home = ctx.limits.cliStore?.home
  const uid = process.getuid?.()
  if (ctx.selection.profile?.presetId !== 'antigravity' || task.acp.route || !home || uid === undefined) return undefined
  return { home, uid, args: ctx.agent.args, redact: ctx.redact }
}

function addTeamEvidence(
  ctx: RuntimeContext,
  row: RowDraft,
  evidence: SubagentUpdate['team'],
  memberId: string | undefined,
  task: AcpTask,
  run: Run | undefined,
): void {
  if (!row.subagent || !evidence || !memberId) return
  const subagent = editableSubagent(row)
  if (!subagent.team && evidence.parentTurnId)
    subagent.team = {
      id: sha256Hex(JSON.stringify([task.summary.id, evidence.rootThreadId, evidence.parentTurnId])),
      memberId,
      ...(run?.userMessageId ? { userMessageId: run.userMessageId } : {}),
    }
  if (!evidence.childTurnId) return
  if (!subagent.team) {
    const report = evidence.result ?? evidence.failure
    if (report)
      upsertStep(row, {
        id: `result:${codexMemberTurnHash(memberId, evidence.childTurnId)}`,
        role: 'assistant',
        text: clip(ctx.redact(report), 16_000),
        state: evidence.failure ? 'failed' : 'completed',
      })
    return
  }
  const team = { ...subagent.team }
  subagent.team = team
  const turns = (task.acp.codexMemberTurns ??= {})
  const work = codexMemberTurnHash(memberId, evidence.childTurnId)
  if (!evidence.recovered && turns[memberId] !== work) {
    turns[memberId] = work
    delete team.result
    delete team.failure
    delete subagent.result
    delete subagent.error
  }
  if (evidence.result && (!evidence.recovered || team.result === undefined)) {
    const clipped = truncateUnits(ctx.redact(evidence.result), 16_000)
    team.result = clipped
    subagent.result = clipped
  }
  if (evidence.failure && (!evidence.recovered || team.failure === undefined)) {
    const clipped = truncateUnits(ctx.redact(evidence.failure), 2_000)
    team.failure = clipped
    subagent.error = clipped
  }
}

/**
 * In 只看不改, the session's own agent changes nothing; a subagent asking for anything but a look is asking for more
 * than the session has. A mode switch is judged by the mode it switches to (`childOffer`).
 */
export function childBlockedByPlan(ctx: RuntimeContext, task: AcpTask, kind: string | undefined): boolean {
  const expected = expectedMode(ctx, task)
  if (expected === undefined || ctx.profile?.modeTiers?.[expected]?.tier !== 'plan') return false
  return kind !== 'switch_mode' && !LOOKING_KINDS.has(kind ?? '')
}

/**
 * What a subagent's request may offer the person: never more than the session's own mode. Latch cannot set or read a
 * subagent's mode, so an answer that would switch it is offered only when the profile names the mode it switches to
 * and that mode is not wider than the session's.
 */
export function childOffer(ctx: RuntimeContext, task: AcpTask, kind: string | undefined, visible: PermissionOption[]): PermissionOption[] {
  const blocked = childBlockedByPlan(ctx, task, kind)
  const expected = expectedMode(ctx, task)
  return visible.filter(option => {
    if (option.kind !== 'allow_once') return true
    if (blocked) return false
    const mode = modeAnswer(ctx.profile, option.optionId, kind)?.mode
    if (mode !== undefined) return classifyMode(ctx.profile, expected, mode) !== 'wider'
    return kind !== 'switch_mode'
  })
}

/** What the rows of subagents use of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface SubagentRowsHost {
  readonly state: AcpState
  readonly runs: ReadonlyMap<string, Run>
  /** Sessions being set up, and the mode changes Latch asked for and has not seen answered: `childMode` reads both. */
  readonly quiet: ReadonlyMap<string, number>
  readonly changes: ReadonlyMap<string, ReadonlySet<ModeChange>>
  readonly writePump: Pick<WritePump, 'markProgress'>
  readonly updateAppliers: Pick<UpdateAppliers, 'settleSegment' | 'hasCall'>
  /** `SubagentWaits` and `Requests`, spelled out: their files import this one. */
  readonly subagentWaits: { startInPromptSubagentPoll(run: Run, live: Live): void }
  readonly requests: { hasOpenInteraction(run: Run): boolean; withdraw(tool: ToolState): void }
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  recordOutput(run: Run): void
  working(run: Run): void
  requestCancel(run: Run, withGrace: boolean): void
  /** Wider than the session's mode: the session takes no more input. */
  drift(task: AcpTask, expected: string | undefined, observed: string, subagent?: string): void
  scheduleIdle(key: string): void
  /** Running output that only waits to be announced; `dropLag` for a caller that announces the session itself. */
  batchable(run: Run | undefined): run is Run
  lag(task: AcpTask, dirty: boolean, row?: Message): void
  dropLag(taskId: string): void
}

export class SubagentRows {
  constructor(
    private readonly context: RuntimeContext,
    private readonly host: SubagentRowsHost,
  ) {}

  /**
   * Coalesces a parent session's (or subagent's) delegation, follow-up message or termination tool call into its
   * `Subagent` row. Returns false when a message/manage call names no tracked subagent, leaving it as a normal tool row.
   */
  applySubagentCall(
    live: Live,
    task: AcpTask,
    run: Run | undefined,
    parent: Child | undefined,
    fields: ToolFields,
    action: Exclude<SubagentCallAction, { kind: 'undecided' }>,
  ): boolean {
    const wave = run?.wakeupWave ?? 0
    const childrenOfParent = () =>
      [...new Set(live.children.values())].filter(item => item.taskId === task.summary.id && item.parent === parent)

    if (action.kind === 'spawn') {
      const ownerSessionId = parent ? parent.acpSessionId : task.acp.acpSessionId
      const expectedSessionId =
        action.childSessionId
        ?? (action.childSessionSuffix && ownerSessionId ? `${ownerSessionId}${action.childSessionSuffix}` : undefined)
        ?? (ownerSessionId && live.wire.childStreamId?.(ownerSessionId, fields.toolCallId))
      const existing =
        childrenOfParent().find(item => item.parentCallId === fields.toolCallId)
        ?? (expectedSessionId ? live.children.get(expectedSessionId) : undefined)
        ?? (action.childSessionId ? childrenOfParent().find(item => item.nativeSessionId === action.childSessionId) : undefined)

      if (existing && action.childSessionId && existing.nativeSessionId !== action.childSessionId) {
        existing.nativeSessionId = action.childSessionId
        live.children.set(action.childSessionId, existing)
        if (existing.acpSessionId.startsWith('call:') && existing.tools.size === 0) {
          existing.acpSessionId = action.childSessionId
        }
      }
      const sessionId = existing?.acpSessionId ?? expectedSessionId ?? `call:${task.acp.turnSeq}:${fields.toolCallId}`
      const existingRow = existing ? childRow(task, existing) : undefined
      const streamedAlready = existingRow?.subagent?.observability === 'streamed'
      const cancelled = action.status === 'failed' && this.host.runs.get(task.summary.id)?.cancelRequested === true
      const mappedState: SubagentUpdate['state'] =
        action.status === 'done'
          ? { state: 'idle', stopReason: 'end_turn' }
          : action.status === 'failed'
            ? cancelled
              ? { state: 'idle', stopReason: 'cancelled' }
              : { state: 'idle', ...(action.error ? { error: { message: action.error } } : { error: 'failed' }) }
            : action.status === 'cancelled'
              ? { state: 'idle', stopReason: 'cancelled' }
              : action.status === 'running'
                  && !(streamedAlready && (existingRow?.subagent?.status === 'waiting' || existingRow?.subagent?.status === 'cancelled'))
                ? { state: 'running' }
                : undefined

      this.announceChild(
        live,
        task,
        run,
        parent,
        {
          sessionId,
          // Keep a title already streamed from the child session itself (`projectedChild` / `subagent_update`).
          ...(action.title !== undefined && (!streamedAlready || !existingRow?.subagent?.title) ? { title: action.title } : {}),
          ...(action.role !== undefined ? { role: action.role } : {}),
          ...(action.model !== undefined ? { model: action.model } : {}),
          ...(action.workspaceMode !== undefined ? { workspaceMode: action.workspaceMode } : {}),
          observability: 'envelope',
          ...(action.async ? { async: true } : {}),
          ...(action.description !== undefined ? { description: action.description } : {}),
          ...(action.prompt !== undefined ? { prompt: action.prompt } : {}),
          ...(action.continuationOf !== undefined ? { continuationOf: action.continuationOf } : {}),
          ...(action.result !== undefined ? { result: action.result } : {}),
          ...(action.error !== undefined ? { error: action.error } : {}),
          ...(mappedState ? { state: mappedState } : {}),
        },
        {
          parentCallId: fields.toolCallId,
          ...(action.childSessionSuffix ? { expectedChildSuffix: action.childSessionSuffix } : {}),
          ...(action.childSessionId ? { nativeSessionId: action.childSessionId } : {}),
          ...(action.async ? { async: true, spawnWave: wave } : {}),
        },
      )
      if (action.async && action.status === 'running' && run && !run.reactivePhase) {
        run.subagentLastParentAt = this.context.clock()
        if (run.awaitingSubagents !== undefined) run.awaitingSubagents = activeAsyncChildren(task, live).length || undefined
        this.host.subagentWaits.startInPromptSubagentPoll(run, live)
      }
      return true
    }

    if (action.kind === 'message') {
      const directTarget = childrenOfParent().find(
        item => item.nativeSessionId === action.targetId || item.acpSessionId.toLowerCase() === action.targetId,
      )
      const nestedMatch = !directTarget && !parent ? live.nestedAntigravityChildren?.get(action.targetId) : undefined
      const target = directTarget ?? (nestedMatch && nestedMatch.parent.taskId === task.summary.id ? nestedMatch.parent : undefined)
      if (!target || !childRow(task, target)?.subagent) return false
      const row = editableChildRow(task, target)!
      const callKey = `${task.acp.turnSeq}:${fields.toolCallId}`
      const text = clip(this.context.redact(action.prompt), 8_000)
      target.textStep = undefined
      if (action.failed) {
        target.pendingFollowUps?.delete(callKey)
        upsertStep(row, {
          id: `followup:${callKey}`,
          role: 'user',
          text,
          state: 'failed',
          createdAt: this.host.now(),
        })
        return true
      }
      const pending = (target.pendingFollowUps ??= new Map())
      const isNested = !directTarget
      if (!pending.has(callKey)) {
        const knownIds = new Set(collectRecordedSubagentUserSteps(row.subagent!.steps).map(step => step.id))
        pending.set(callKey, {
          text,
          knownIds,
          sentAtMs: this.context.clock(),
          ...(isNested ? { nested: true as const } : {}),
        })
        while (pending.size > 64) pending.delete(pending.keys().next().value!)
      }
      if (!isNested) {
        upsertStep(row, {
          id: `followup:${callKey}`,
          role: 'user',
          text,
          createdAt: this.host.now(),
        })
      }
      target.async = true
      target.spawnWave = wave
      delete target.ended
      const subagent = editableSubagent(row)
      delete subagent.result
      delete subagent.error
      if (subagent.stats?.completedAt) {
        const { completedAt: _cleared, ...restStats } = subagent.stats
        subagent.stats = restStats
      }
      patchSubagent(row, { sessionId: target.acpSessionId, async: true, state: { state: 'running' } }, this.context.redact, this.host.now())
      target.status = 'running'
      if (run && !run.reactivePhase) {
        run.subagentLastParentAt = this.context.clock()
        if (run.awaitingSubagents !== undefined) run.awaitingSubagents = activeAsyncChildren(task, live).length || undefined
        this.host.subagentWaits.startInPromptSubagentPoll(run, live)
      }
      return true
    }

    const targets =
      action.action === 'kill_all'
        ? childrenOfParent()
        : (action.targetIds ?? []).flatMap(id =>
            childrenOfParent().filter(item => item.nativeSessionId === id || item.acpSessionId.toLowerCase() === id),
          )
    if (!targets.length) return false
    for (const target of targets) {
      if (!action.settled) {
        target.stopping = true
        continue
      }
      const row = editableChildRow(task, target)
      delete target.stopping
      target.ended = true
      target.status = 'cancelled'
      if (row)
        patchSubagent(
          row,
          { sessionId: target.acpSessionId, state: { state: 'idle', stopReason: 'cancelled' } },
          this.context.redact,
          this.host.now(),
        )
    }
    if (action.settled && run && !run.reactivePhase && run.awaitingSubagents && !activeAsyncChildren(task, live).length) {
      delete run.awaitingSubagents
      if (run.activity.phase === 'tool' && run.activity.toolName === 'subagent' && !this.host.requests.hasOpenInteraction(run)) {
        this.host.working(run)
      }
    }
    return true
  }

  /**
   * Marks and records a call no person was asked about while the session's mode leaves decisions to the harness's own
   * model: each review the harness reports, with its verdict, each call its model denied, or, for a harness that reports
   * no verdicts, each call that ran in such a mode with no ask. One audit row per call, once it settled. A call the
   * harness says it refused itself is marked so in any mode; only its model's refusals in such a mode are recorded.
   */
  judge(task: AcpTask, state: ToolState, toolCallId: string, denial?: ToolDenial): void {
    const by = this.context.agent.name
    // A call a person was asked about is theirs, and one that started ran: what the harness says after either is no
    // refusal of its own.
    if (denial && !state.blocked && state.awaiting === 0 && !state.decision && state.startedAt === undefined)
      // Its reason may quote the command it refused, with a key expanded into it.
      state.blocked = { by, source: denial.source, ...(denial.reason ? { reason: clip(this.context.redact(denial.reason), 1000) } : {}) }
    if (state.judged?.recorded) return
    const prefix = this.context.profile?.reviewCallPrefix
    const settled = state.status === 'completed' || state.status === 'failed'
    if (prefix !== undefined && toolCallId.startsWith(prefix)) {
      const verdict = reviewVerdict(state)
      state.judged = { by, outcome: verdict === 'approved' || verdict === 'denied' ? verdict : 'none' }
      if (settled) this.recordJudgement(task, state, verdict ?? 'unknown', 'agent-report')
      return
    }
    if (prefix !== undefined || state.judged || state.awaiting > 0 || state.decision) return
    if (state.blocked) {
      if (state.blocked.source !== 'model' || modeTier(this.context, task)?.tier !== 'model') return
      state.judged = { by, outcome: 'denied' }
      this.recordJudgement(task, state, 'denied', 'agent-report')
      return
    }
    const ran = state.status === 'completed' || (state.status === 'failed' && state.startedAt !== undefined)
    if (!ran || modeTier(this.context, task)?.tier !== 'model') return
    state.judged = { by, outcome: 'unasked' }
    this.recordJudgement(task, state, 'ran-unasked', 'no-ask-seen')
  }

  /** The record of one judged call. The turn stops when it cannot be written: such a call never goes unrecorded. */
  private recordJudgement(
    task: AcpTask,
    state: ToolState,
    outcome: Extract<HarnessSecurityEvent, { type: 'tool-judged' }>['outcome'],
    source: 'agent-report' | 'no-ask-seen',
  ): void {
    state.judged = { ...state.judged!, recorded: true }
    const taskId = task.summary.id
    const event: HarnessSecurityEvent = {
      type: 'tool-judged',
      sessionId: taskId,
      callHash: sha256Hex(state.id),
      modeHash: sha256Hex(modeOption(task)?.currentValue ?? expectedMode(this.context, task) ?? ''),
      kind: toolKind(state.kind) ?? 'other',
      outcome,
      source,
    }
    let written: void | Promise<void>
    try {
      written = this.context.options.securityEvent?.(event)
    } catch (error) {
      written = Promise.reject(error)
    }
    void Promise.resolve(written).catch(() => {
      this.unrecorded(taskId)
    })
  }

  private unrecorded(taskId: string): void {
    const task = this.host.state.tasks[taskId]
    if (!task) return
    const note = `Latch 没能记下一次由 ${this.context.agent.name} 的模型代你决定的调用，已取消本轮。`
    const run = this.host.runs.get(taskId)
    if (run && !run.cancelRequested) {
      run.notes.push(note)
      this.host.requestCancel(run, true)
    } else if (!run) {
      task.messages.push({ id: randomUUID(), role: 'system', text: note, state: 'failed', createdAt: this.host.now() })
      this.host.touch(task)
      this.host.mark(task.summary.id)
    }
    this.host.notify(taskId)
  }

  /**
   * A subagent the agent announced, or a later report about it: its row is placed where the announcement arrived, in the
   * session's own messages or, for a subagent's own subagent, among that subagent's steps.
   */
  announceChild(
    live: Live,
    task: AcpTask,
    run: Run | undefined,
    parent: Child | undefined,
    update: SubagentUpdate,
    meta?: Pick<Child, 'parentCallId' | 'expectedChildSuffix' | 'nativeSessionId' | 'async' | 'spawnWave'>,
  ): void {
    const codexRoot = this.context.selection.profile?.wire === 'codex' ? task.acp.acpSessionId : undefined
    const evidence = update.team
    if (evidence && (evidence.rootThreadId !== codexRoot || live.sessions.get(evidence.rootThreadId) !== task.summary.id)) return
    // A call or approval can arrive before its delegation. The same native thread keeps the same Latch row.
    const memberId = codexRoot ? sha256Hex(JSON.stringify([task.summary.id, codexRoot, update.sessionId])) : undefined
    const rowId = memberId ? `subagent:${memberId}` : undefined
    // Keep the true parent for routing, even when a deep delegation is displayed at the top level.
    const holder = parent && parent.depth < MAX_DEPTH ? childRow(task, parent) : undefined
    const siblings = holder?.subagent?.steps ?? task.messages
    let child = live.children.get(update.sessionId)
    const callId = meta?.parentCallId ?? update.toolCallId
    const existingRow = memberId
      ? child
        ? childRow(task, child)
        : siblings.find(item => item.id === rowId || item.subagent?.team?.memberId === memberId)
      : undefined
    if (evidence && !existingRow && !evidence.parentTurnId && (!evidence.childTurnId || evidence.recovered)) return
    if (
      evidence?.recovered
      && (!memberId
        || !evidence.childTurnId
        || task.acp.codexMemberTurns?.[memberId] !== codexMemberTurnHash(memberId, evidence.childTurnId))
    )
      return
    if (!child && !codexRoot && !meta?.parentCallId && !update.sessionId.startsWith('call:')) {
      // Match an open parent delegation row (`call:<seq>:<toolCallId>`) whose native child session ID was not yet reported.
      const pending = [...new Set(live.children.values())].filter(
        item =>
          item.taskId === task.summary.id
          && item.parent === parent
          && !item.ended
          && !item.nativeSessionId
          && item.acpSessionId.startsWith('call:'),
      )
      const incomingTitle = update.title ? subagentTitle(update.title, this.context.redact) : undefined
      const matched =
        update.toolCallId !== undefined
          ? pending.find(item => item.parentCallId === update.toolCallId)
          : (pending.find(item => item.expectedChildSuffix && update.sessionId.endsWith(item.expectedChildSuffix))
            ?? (incomingTitle ? pending.find(item => item.title === incomingTitle) : undefined)
            ?? pending[0])
      if (matched) {
        child = matched
        child.nativeSessionId = update.sessionId
        if (child.tools.size === 0) child.acpSessionId = update.sessionId
        live.children.set(update.sessionId, child)
      }
    }
    if (child) {
      // A session is never re-parented, and one Latch already serves is no subagent.
      if (child.parent !== parent || child.taskId !== task.summary.id) return
      child.heardAt = this.context.clock()
      delete child.ended
      if (callId) child.parentCallId = callId
      if (meta?.expectedChildSuffix) child.expectedChildSuffix = meta.expectedChildSuffix
      if (meta?.nativeSessionId) child.nativeSessionId = meta.nativeSessionId
      if (meta?.async || update.async) child.async = true
      if (meta?.spawnWave !== undefined) child.spawnWave = meta.spawnWave
      if (update.capabilities !== undefined) child.cancellable = !!update.capabilities?.cancel
      const idle = update.state?.state === 'idle'
      // With no turn left to settle them, the calls it leaves end with it too.
      if (child.stopping ? idle || update.state?.state === 'unknown' : idle && !run) this.childStopped(task, child, idle)
      const shown = editableChildRow(task, child)
      if (shown) {
        if (evidence?.recovered && shown.subagent?.status && shown.subagent.status !== 'unknown') delete update.state
        const effectiveUpdate = update.observability === undefined ? { ...update, observability: 'streamed' as const } : update
        patchSubagent(shown, effectiveUpdate, this.context.redact, this.host.now())
        addTeamEvidence(this.context, shown, evidence, memberId, task, run)
        child.title = shown.subagent!.title
        const nextStatus = shown.subagent!.status
        if (nextStatus) {
          child.status = nextStatus
          if (nextStatus === 'done' || nextStatus === 'failed' || nextStatus === 'cancelled') child.ended = true
        }
        return
      }
    } else {
      if (live.sessions.has(update.sessionId) || update.sessionId === parent?.acpSessionId) return
      child = {
        acpSessionId: update.sessionId,
        taskId: task.summary.id,
        title: subagentTitle(update.title, this.context.redact),
        depth: (parent?.depth ?? 0) + 1,
        heardAt: this.context.clock(),
        tools: new Map(),
        loose: new Map(),
        ...(existingRow ? { messageId: existingRow.id } : {}),
        ...(parent ? { parent } : {}),
        ...(update.capabilities?.cancel ? { cancellable: true } : {}),
        ...(callId ? { parentCallId: callId } : {}),
        ...(meta?.expectedChildSuffix ? { expectedChildSuffix: meta.expectedChildSuffix } : {}),
        ...(meta?.nativeSessionId ? { nativeSessionId: meta.nativeSessionId } : {}),
        ...(meta?.async || update.async ? { async: true } : {}),
        ...(meta?.spawnWave !== undefined ? { spawnWave: meta.spawnWave } : {}),
      }
      live.children.set(update.sessionId, child)
    }
    if (existingRow) {
      const row = editableChildRow(task, child)!
      if (evidence?.recovered && row.subagent?.status && row.subagent.status !== 'unknown') delete update.state
      patchSubagent(row, update, this.context.redact, this.host.now())
      addTeamEvidence(this.context, row, evidence, memberId, task, run)
      const nextStatus = row.subagent?.status
      if (nextStatus) {
        child.status = nextStatus
        if (nextStatus === 'done' || nextStatus === 'failed' || nextStatus === 'cancelled') child.ended = true
      }
      return
    }
    const row = subagentRow(rowId ?? `subagent:${randomUUID()}`, update, this.context.redact, this.host.now(), child)
    addTeamEvidence(this.context, row, evidence, memberId, task, run)
    child.title = row.subagent!.title
    if (row.subagent!.status) {
      child.status = row.subagent!.status
      if (child.status === 'done' || child.status === 'failed' || child.status === 'cancelled') child.ended = true
    } else delete child.status
    child.rowIndex = siblings.length
    child.messageId = row.id
    if (holder) {
      parent!.textStep = undefined
      upsertStep(editableChildRow(task, parent!)!, row)
    } else {
      if (run?.segment) this.host.updateAppliers.settleSegment(run, task, 'completed')
      task.messages.push(row)
    }
    if (run) this.host.recordOutput(run)
  }

  /**
   * A subagent whose work arrives on the session's own session, marked as its (`readProjectedChild`): announced when first
   * seen, as working when that is during a turn, since it sends work. One whose parent never reported is shown where the
   * session's own subagents are.
   */
  projectedChild(live: Live, task: AcpTask, acpSessionId: string, ref: ProjectedChild): Child | undefined {
    const candidate = this.host.runs.get(task.summary.id)
    const run = candidate?.sent && candidate.live === live ? candidate : undefined
    // A call says whose it is, not who started them: that of a subagent's own subagent goes to the row they work under.
    const under = ref.callId === undefined ? undefined : live.nestedAntigravityChildren?.get(ref.sessionId)?.parent
    const known = live.children.get(ref.sessionId) ?? under
    if (ref.callId !== undefined && (!known || this.host.updateAppliers.hasCall(task, ref.callId))) return undefined
    if (known) {
      if (known.taskId !== task.summary.id) return undefined
      if (ref.title !== undefined && subagentTitle(ref.title, this.context.redact) !== known.title)
        this.announceChild(live, task, run, known.parent, { sessionId: ref.sessionId, title: ref.title })
      return known
    }
    const parent = ref.parentSessionId === acpSessionId ? undefined : live.children.get(ref.parentSessionId)
    if (parent && parent.taskId !== task.summary.id) return undefined
    this.announceChild(live, task, run, parent, {
      sessionId: ref.sessionId,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      ...(run ? { state: { state: 'running' } } : {}),
    })
    return live.children.get(ref.sessionId)
  }

  /**
   * How a subagent the session started ended, as the session's own call reports it. A call that failed while the person
   * stopped the turn failed because of the stop.
   */
  endChild(live: Live, task: AcpTask, run: Run | undefined, { sessionId, outcome, text }: ChildEnd): void {
    const child = live.children.get(sessionId)
    if (!child || child.parent || child.taskId !== task.summary.id) return
    const stopped = outcome === 'cancelled' || (outcome === 'failed' && this.host.runs.get(task.summary.id)?.cancelRequested === true)
    // The call's word on it shows none of its steps.
    const observability = childRow(task, child)?.subagent?.observability
    this.announceChild(live, task, run, undefined, {
      sessionId,
      ...(observability ? { observability } : {}),
      ...(text && outcome === 'done' ? { result: text } : {}),
      ...(text && !stopped && outcome === 'failed' ? { error: text } : {}),
      state: stopped
        ? { state: 'idle', stopReason: 'cancelled' }
        : outcome === 'done'
          ? { state: 'idle', stopReason: 'end_turn' }
          : { state: 'idle', error: 'failed' },
    })
  }

  /**
   * A subagent said it is no longer working, or that it cannot tell: a stop it was sent is over. When it went idle, the
   * calls it left unfinished are settled as a stopped turn's are; a report it sends later still wins.
   */
  private childStopped(task: AcpTask, child: Child, idle = true): void {
    delete child.stopping
    if (!idle) return
    const at = this.host.now()
    const row = reportedRow(task, child)
    for (const state of child.tools.values()) if (!state.awaiting && settleTool(state, at) && row) upsertStep(row, toolMessage(state))
    for (const state of child.loose.values()) if (!state.awaiting) settleTool(state, at)
  }

  /**
   * A subagent's own mode, when its harness reports one: wider than the session's is the session widening, since the
   * subagent works for it, and is handled as the session's own widening is.
   */
  childMode(task: AcpTask, child: Child, value: string): void {
    const taskId = task.summary.id
    if (task.acp.drift || this.host.quiet.has(taskId)) return
    const expected = expectedMode(this.context, task) ?? modeOption(task)?.currentValue
    const changes = this.host.changes.get(taskId)
    const allowed = changes?.size ? [expected, ...[...changes].flatMap(change => change.allowed)] : [expected]
    if (allowed.some(mode => ['neutral', 'stricter'].includes(classifyMode(this.context.profile, mode, value)))) return
    this.host.drift(task, expected, value, child.title)
  }

  /** What a subagent reports on its own session: its reply, its calls and its own subagents. Its reasoning is not kept. */
  onChildUpdate(live: Live, child: Child, raw: { sessionUpdate: string }): void {
    const task = this.host.state.tasks[child.taskId]
    if (!task) return
    child.heardAt = this.context.clock()
    const row = reportedRow(task, child)
    // Masked as the session's own updates are (`onUpdate`): a subagent may echo a Latch MCP server's secret too.
    const update = maskKnownSecretsIn(this.context.selection.profile?.normalizeUpdate?.(raw) ?? raw)
    const candidate = this.host.runs.get(child.taskId)
    const run = candidate?.sent && candidate.live === live ? candidate : undefined
    if (run) run.lastEventAt = this.context.clock()
    // Nothing is stopping the turn or this subagent: more of what it is already writing or printing may wait for `lag`.
    // Background subagents after their parent turn ended also coalesce routine steps so long bursts stay bounded.
    const backgroundBatch = !run && !live.wire.stopping && !child.stopping && (child.async === true || row?.subagent?.async === true)
    const batching = (this.host.batchable(run) || (!run && !live.wire.stopping)) && !child.stopping
    /** Set when only routine output came: whether it changed anything. */
    let progress: boolean | undefined
    let printed: Message | undefined
    /** True when the update carries a lifecycle transition or security/approval change that must persist at once. */
    let urgentWrite = false
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const parsed = chunkUpdate.safeParse(update)
        const piece = parsed.success && parsed.data.content.type === 'text' ? (parsed.data.content.text ?? '') : ''
        if (!piece || !row) return
        // A new text step is announced at once during an active turn; continued text and background bursts wait.
        if (backgroundBatch || (batching && child.textStep !== undefined && row.subagent?.steps.at(-1)?.id === child.textStep))
          progress = true
        if (row.subagent) editableSubagent(row).observability = 'streamed'
        childText(child, row, piece, this.host.now())
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const parsed = toolFields.safeParse(update)
        if (!parsed.success) return
        const own = sessionReferences(live, task, child, reportedToolFields(parsed.data, this.context.selection.profile?.wire))
        const denial = this.context.selection.profile?.readDenial?.(update)
        const said = child.delegations?.get(own.toolCallId)
        const news = said && Object.fromEntries(Object.entries(own).filter(([, value]) => value != null))
        const call: ToolFields = { ...said, ...(news ?? own), toolCallId: own.toolCallId }
        const nestedCall = !denial ? this.context.selection.profile?.readSubagentCall?.(call, update) : undefined
        const undecided = nestedCall?.kind === 'undecided'
        const known = child.tools.has(own.toolCallId) || child.loose.has(own.toolCallId)
        if (undecided || (nestedCall && this.applySubagentCall(live, task, run, child, call, nestedCall))) {
          ;(child.delegations ??= new Map()).set(own.toolCallId, call)
          urgentWrite = !undecided
          // One the person was asked about has a step of its own.
          if (!known) break
        }
        const prior =
          batching && !denial && !nestedCall && !child.loose.has(own.toolCallId) && outputOnly(own, update)
            ? child.tools.get(own.toolCallId)
            : undefined
        const shown = row && prior && streaming(prior) ? findStep(row, prior.id) : undefined
        const before = child.tools.get(own.toolCallId) ?? child.loose.get(own.toolCallId)
        const fields = !known ? call : before && update.sessionUpdate === 'tool_call_update' ? afterEnd(before, own) : own
        const state = childCall(child, row, fields, this.host.now())
        // It ended without the answer it asked for: the question goes with it.
        if (state.awaiting > 0 && (fields.status === 'completed' || fields.status === 'failed')) this.host.requests.withdraw(state)
        // Latch knows no mode of a subagent's own, so its calls are judged by the mode of the session that started it.
        this.judge(task, state, parsed.data.toolCallId, denial)
        if (!row) return
        const next = toolMessage(state)
        upsertStep(row, next)
        const attention =
          Boolean(nestedCall ?? denial) || state.awaiting > 0 || Boolean(state.blocked) || state.judged?.outcome === 'denied'
        if (attention) urgentWrite = true
        else if (backgroundBatch) progress = true
        else if (shown && state === prior && streaming(state)) {
          progress = !isDeepStrictEqual(shown, next)
          printed = next
        }
        break
      }
      case 'subagent_update': {
        const parsed = subagentUpdate.safeParse(update)
        if (!parsed.success) return
        this.announceChild(live, task, run, child, parsed.data)
        if (!run) this.host.scheduleIdle(child.taskId)
        urgentWrite = true
        break
      }
      case 'session_message':
      case 'session_message_chunk': {
        // A message between sessions, as this subagent's own transcript has it: on its row, never the session's own reply.
        if (!row?.subagent) return
        let patch: Parameters<typeof childMessage>[2] | undefined
        if (update.sessionUpdate === 'session_message') patch = sessionMessage.safeParse(update).data
        else {
          const chunk = sessionMessageChunk.safeParse(update).data
          const piece = chunk && blockText(chunk.content)
          if (chunk && piece) patch = { messageId: chunk.messageId, piece }
        }
        const parties = {
          parent: (id: string) => (child.parent ? live.children.get(id) === child.parent : live.sessions.get(id) === child.taskId),
          own: (id: string) => live.children.get(id)?.parent === child,
          title: (id: string) => {
            const other = live.children.get(id)
            return other?.taskId === child.taskId ? other.title : undefined
          },
        }
        if (!patch || !childMessage(child, row, patch, parties, this.context.redact, this.host.now())) return
        if (backgroundBatch) progress = true
        break
      }
      case 'current_mode_update': {
        const parsed = modeUpdate.safeParse(update)
        if (parsed.success) this.childMode(task, child, parsed.data.currentModeId)
        return
      }
      case 'config_option_update': {
        const parsed = configUpdate.safeParse(update)
        const mode = parsed.success
          ? configFromOptions(parsed.data.configOptions, latchMarks(this.context), hiddenConfig(this.context)).find(
              option => option.category === 'mode',
            )
          : undefined
        if (mode) this.childMode(task, child, mode.currentValue)
        return
      }
      default:
        return
    }
    if (run) this.host.recordOutput(run)
    if (progress !== undefined) {
      this.host.lag(task, progress, printed)
      return
    }
    this.host.dropLag(task.summary.id)
    if (urgentWrite) {
      this.host.touch(task, 'soon', { staticUnchanged: true })
      this.host.mark(task.summary.id, { keepCaches: true })
    } else {
      this.host.touch(task, 'progress', { staticUnchanged: true })
      this.host.writePump.markProgress(task.summary.id)
    }
    this.host.notify(task.summary.id)
  }
}
