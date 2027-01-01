/**
 * What each kind of `session/update` does to a session's rows: its open reply, tools and pictures, plans, retries,
 * compactions and the harness's queue. `AgentRuntime.onUpdate` reads the update and calls these, synchronously and in
 * the order the updates came; a row that is new ends the reply before it.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isoTime, ReasoningTimer, sha256Hex, type SessionNotifications } from '@latch-code/core/node-kit'
import {
  CONTEXT_EVENT_LIMIT,
  opensTurn,
  type Approval,
  type AttachmentRef,
  type ContextCompactionEvent,
  type DriverTaskDetail,
  type Message,
  type PlanEntry,
  BACKGROUND_LIMIT,
} from '@latch-code/protocol'
import type { z } from 'zod'
import { compactionStatus } from '../context-telemetry.ts'
import {
  append,
  blockText,
  clip,
  KEPT_PICTURE,
  LOST_PICTURE,
  afterEnd,
  mergeTool,
  modelName,
  pictureIn,
  thinkingName,
  TOOL_TEXT_LIMIT,
  toolLabel,
  toolMessage,
  toolPlanEntries,
  truncateUnits,
  type ToolState,
} from '../mapping.ts'
import type { RetryReport, SubagentCallAction, ToolDenial } from '../profiles/index.ts'
import { antigravityStandingTaskChange, isAntigravityBackgroundToolCall } from '../profiles/subagent-calls.ts'
import {
  contentBlock,
  harnessQueueStatus,
  IMAGE_GENERATION_META,
  toolContent,
  type compactionUpdate,
  type ContentBlock,
  type messageReplaced,
  type ToolFields,
} from '../protocol.ts'
import { editableRow, type RowDraft, type StoredRow } from '../rows.ts'
import { namedSessionReferences, type Child } from '../subagents.ts'
import { workLabel } from './background.ts'
import type { RuntimeContext } from './context.ts'
import { digest, isSettledPlanStep, outputOnly, previousTurnPlan, streaming } from './helpers.ts'
import { boardTool } from './own-tools.ts'
import type { Proposals } from './proposals.ts'
import { IMAGE_BACKLOG, PENDING_IMAGE_BYTES, QUEUE_MESSAGE_LIMIT, type AcpState, type AcpTask, type Live, type Run } from './types.ts'
import type { WritePump } from './write-pump.ts'

/**
 * The queue the Harness reports at the path its plugin's offer declares, for the turn's own session only; whether what
 * the turn shows changed. A report without that path, or with no string `state`, leaves it as it was.
 */
export function readQueue(ctx: RuntimeContext, run: Run | undefined, sessionId: string, update: object): boolean {
  const path = ctx.agent.queue?.meta
  if (!path || !run || run.cancelRequested || run.acpSessionId !== sessionId) return false
  let value: unknown = Reflect.get(update, '_meta')
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return false
    value = Reflect.get(value, key)
  }
  const status = harnessQueueStatus.safeParse(value)
  if (!status.success) return false
  const { state, position, message } = status.data
  // The program's own words: plain text on one line, masked, never markup.
  const words = message
    ? truncateUnits(
        ctx
          .redact(message.slice(0, 2000))
          .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim(),
        QUEUE_MESSAGE_LIMIT,
      )
    : ''
  const next =
    state === 'queued' || state === 'waiting'
      ? { ...(typeof position === 'number' ? { position } : {}), ...(words ? { message: words } : {}) }
      : undefined
  if (isDeepStrictEqual(run.queue, next)) return false
  run.queue = next
  return true
}

function retryText(state: NonNullable<Run['retry']>, accountName: string): string {
  const title = state.interrupted ? `回复中途中断${state.reason ? `（${state.reason}）` : ''}，从头重新生成` : (state.reason ?? '请求失败')
  // A record that stays true after the turn: the agent never says whether a retry worked, and output that follows may
  // come after a retry of one of its own helper calls.
  return `${accountName} 重试：${title}${state.attempt ? `\n第 ${state.attempt.attempt} 次重试，最多 ${state.attempt.of} 次` : ''}`
}

function messageId(task: AcpTask, acpMessageId: string | undefined): string {
  if (acpMessageId) {
    const id = `msg:${acpMessageId}`
    return task.messages.some(item => item.id === id) ? `${id}#${randomUUID()}` : id
  }
  return randomUUID()
}

/** Replaces the row with the same ID (rows are appended, so it is searched from the end) and returns the one replaced. */
export function upsert(task: AcpTask, item: Message): StoredRow | undefined {
  const index = task.messages.findLastIndex(existing => existing.id === item.id)
  if (index < 0) {
    task.messages.push(item)
    return undefined
  }
  const replaced = task.messages[index]
  task.messages[index] = item
  return replaced
}

/** ACP replies and Codex image rows share the same pending bytes and write order. */
export function queueImage(ctx: RuntimeContext, run: Run, data: string, mime: string, publish: (ref?: AttachmentRef) => void): boolean {
  const bytes = Buffer.byteLength(data)
  const pending = (run.pendingImageBytes ?? 0) + bytes
  if (pending > PENDING_IMAGE_BYTES) return false
  run.pendingImageBytes = pending
  run.imageChain = (run.imageChain ?? Promise.resolve()).then(async () => {
    let ref: AttachmentRef | undefined
    try {
      ref = await ctx.options.saveAttachment!({ sessionId: run.taskId, mime, data })
    } catch {
      // Only a generic failure is shown. The storage error may contain private data.
    } finally {
      run.pendingImageBytes! -= bytes
    }
    publish(ref)
  })
  return true
}

/** Pictures of one call's results that are kept, as the built-in harness keeps its tools'. */
const TOOL_PICTURES = 4
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
/** What the Host takes of one picture, in base64. */
const PICTURE_LENGTH = 7_000_000

/** A row Latch's own Codex wire marks as its image tool's (`IMAGE_GENERATION_META`); any other agent's mark is ignored. */
export function imageTool(ctx: RuntimeContext, update: Record<string, unknown>): boolean {
  if (ctx.selection.profile?.wire !== 'codex') return false
  const meta = update._meta
  return typeof meta === 'object' && meta !== null && Reflect.get(meta, IMAGE_GENERATION_META) === true
}

/** Moves a legacy session-only `task.plan` onto the previous turn before a new turn clears `task.plan`. */
export function preserveLegacyPlan(task: AcpTask): void {
  if (!task.plan?.length) return
  if (task.messages.some(row => opensTurn(row) && row.turn?.plan?.length)) return
  const index = task.messages.findLastIndex(opensTurn)
  if (index < 0) return
  const previous = editableRow(task.messages, index)
  previous.turn = { ...previous.turn, plan: structuredClone(task.plan) }
}

/**
 * A tool call's references to other sessions (`session` content), named in its output for the subagents of `parent`
 * (the session itself when undefined) that it points at, and remembered as the call each of those was first tied to.
 */
export function sessionReferences(live: Live, task: AcpTask, parent: Child | undefined, fields: ToolFields): ToolFields {
  return namedSessionReferences(fields, sessionId => {
    const child = live.children.get(sessionId)
    if (!child || child.taskId !== task.summary.id) return undefined
    if (child.parent === parent) child.parentCallId ??= fields.toolCallId
    return child
  })
}

/** What the appliers use of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface UpdateAppliersHost {
  readonly state: AcpState
  readonly runs: ReadonlyMap<string, Run>
  /** Each session's calls of its current turn; the runtime begins and clears them with the turn. */
  readonly tools: Map<string, { seq: number; calls: Map<string, ToolState>; left?: Map<string, ToolState> }>
  readonly writePump: Pick<WritePump, 'markDraft'>
  readonly proposals: Pick<Proposals, 'collectProposals' | 'collectRounds' | 'watchProposals'>
  readonly notifications: Pick<SessionNotifications, 'stream'>
  /** `SubagentRows`, `SubagentWaits` and `Requests`, spelled out: their files import this one. */
  readonly subagentRows: {
    judge(task: AcpTask, state: ToolState, toolCallId: string, denial?: ToolDenial): void
    applySubagentCall(
      live: Live,
      task: AcpTask,
      run: Run | undefined,
      parent: Child | undefined,
      fields: ToolFields,
      action: SubagentCallAction,
    ): boolean
  }
  readonly subagentWaits: { noteParentPromptOutput(run: Run, kind: 'text' | 'thought' | 'tool'): void }
  readonly requests: { openApprovals(taskId: string): Approval[]; withdraw(tool: ToolState): void }
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  recordOutput(run: Run): void
  phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void
  working(run: Run): void
  runAccountName(run: Run): string
  /** Running output that only waits to be announced; `dropLag` for a caller that announces the session itself. */
  batchable(run: Run | undefined): run is Run
  lag(task: AcpTask, dirty: boolean): void
  dropLag(taskId: string): void
}

export class UpdateAppliers {
  /** Assistant text that arrived outside a turn and is being appended to a settled message. */
  readonly stray = new Map<string, { id: string; acpMessageId?: string }>()
  /** What each compaction row says so far, by session and compaction ID; the row itself is the record. */
  readonly compactions = new Map<string, { status: string; summary: string; error?: string }>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: UpdateAppliersHost,
  ) {}

  /**
   * One row for a run of retries, patched in place while nothing follows it. A reply that broke off loses the text that
   * arrived of it, since it is generated again from the start under the same ID; its thinking stays, as it happened.
   */
  showRetry(task: AcpTask, run: Run | undefined, accountName: string, report: Exclude<RetryReport, { kind: 'restart' }>): boolean {
    const last = task.messages.at(-1)
    const state: NonNullable<Run['retry']> =
      run?.retry && (run.retry.pending || last?.id === run.retry.id)
        ? run.retry
        : { id: randomUUID(), interrupted: false, ...(run?.segment?.text ? { pending: true } : {}) }
    if (report.kind === 'interrupted') {
      state.interrupted = true
      state.pending = false
      if (run?.segment) {
        run.segment.text = ''
        this.host.writePump.markDraft(task.summary.id)
      }
    } else {
      state.interrupted = false
      // The service's error can echo part of a key.
      state.reason = clip(this.context.redact(report.reason).replace(/\s+/gu, ' ').trim(), 300) || undefined
      state.attempt = { attempt: report.attempt, of: report.of }
    }
    if (run) run.retry = state
    if (state.pending) return false
    const text = retryText(state, accountName)
    if (last?.id === state.id) editableRow(task.messages, task.messages.length - 1).text = text
    else task.messages.push({ id: state.id, role: 'system', text, createdAt: this.host.now() })
    return true
  }

  /**
   * A bounded history of explicit evidence, independent of the transcript and its arbitrary summaries. Returns the state
   * the compaction is in, which a patch need not tell.
   */
  recordCompaction(
    task: AcpTask,
    run: Run | undefined,
    sessionId: string,
    report: z.infer<typeof compactionUpdate>,
  ): ContextCompactionEvent['status'] {
    const id = digest([task.summary.id, sessionId, report.compactionId])
    const wire = this.context.selection.profile?.wire
    const nativeClaude = wire === 'claude' ? report.latchClaudeCompaction : undefined
    const nativeAcp = wire === 'pi' || wire === 'opencode' ? report.latchCompaction : undefined
    const { turnId: nativeTurn, ...claudeMetrics } = nativeClaude ?? {}
    const metrics = nativeClaude ? claudeMetrics : (nativeAcp ?? {})
    const events = (task.contextEvents ??= [])
    const current = events.find(event => event.id === id)
    const status =
      report.status == null ? (current?.status ?? 'in_progress') : (compactionStatus.safeParse(report.status).data ?? 'unknown')
    if (current && current.status !== status && current.status !== 'in_progress' && current.status !== 'unknown') return current.status
    if (status === 'completed' && current?.status !== 'completed') task.acp.contextEpoch = (task.acp.contextEpoch ?? 0) + 1
    if (current) {
      Object.assign(current, metrics, { status })
      return status
    }
    const turnId = run?.userMessageId
    const event: ContextCompactionEvent = {
      id,
      at: this.host.now(),
      source: nativeClaude ? 'claude-sdk' : 'acp',
      status,
      ...(turnId && (!nativeClaude || nativeTurn === turnId) ? { turnId } : {}),
      ...metrics,
    }
    events.push(event)
    if (events.length > CONTEXT_EVENT_LIMIT) events.shift()
    return status
  }

  /**
   * One row per compaction, placed where its first report arrived and patched in place by later ones: its state, and the
   * summary the agent keeps, sent whole or in pieces. Not a failure of the turn when it fails.
   */
  applyCompaction(
    task: AcpTask,
    run: Run | undefined,
    name: string,
    report: { compactionId: string; status?: string | null; summary?: unknown[] | null; error?: string | null; content?: ContentBlock },
  ): void {
    const id = `compaction:${report.compactionId}`
    let index = task.messages.findIndex(item => item.id === id)
    if (index < 0) {
      if (run?.segment) this.settleSegment(run, task, 'completed')
      index = task.messages.length
      task.messages.push({ id, role: 'system', text: '', createdAt: this.host.now() })
    }
    const key = `${task.summary.id}\0${id}`
    const state = this.compactions.get(key) ?? { status: 'in_progress', summary: '' }
    this.compactions.set(key, state)
    if (report.status != null) state.status = report.status
    if (report.error !== undefined) state.error = report.error ?? undefined
    if (report.summary === null) state.summary = ''
    else if (report.summary)
      state.summary = report.summary
        .flatMap(item => {
          const block = contentBlock.safeParse(item)
          return block.success ? [blockText(block.data)] : []
        })
        .join('')
    if (report.content) state.summary = append(state.summary, blockText(report.content), TOOL_TEXT_LIMIT)
    const head =
      state.status === 'completed'
        ? `${name} 已压缩上下文`
        : state.status === 'failed'
          ? `${name} 压缩上下文失败${state.error ? `：${clip(this.context.redact(state.error), 500)}` : ''}`
          : state.status === 'cancelled'
            ? `${name} 已取消压缩上下文`
            : state.status === 'unknown'
              ? `${name} 压缩上下文结果未知`
              : state.status === 'in_progress'
                ? `${name} 正在压缩上下文…`
                : `${name} 压缩上下文：${clip(this.context.redact(state.status), 64)}`
    // What a failed compaction sends may be the service's error rather than a summary.
    const summary = state.status === 'failed' ? this.context.redact(state.summary) : state.summary
    editableRow(task.messages, index).text = summary ? `${head}\n${clip(summary, TOOL_TEXT_LIMIT)}` : head
    if (state.status !== 'in_progress') this.compactions.delete(key)
  }

  appendLive(run: Run, task: AcpTask, kind: 'text' | 'reasoning', piece: string, acpMessageId: string | undefined): void {
    let segment = run.segment
    // A new message, or output after a retry that left the reply before it standing: that reply settles, the retry after it.
    if (segment && (run.retry?.pending || (acpMessageId && segment.acpMessageId && segment.acpMessageId !== acpMessageId))) {
      this.settleSegment(run, task, 'completed')
      segment = undefined
    }
    if (!segment)
      segment = run.segment = {
        id: messageId(task, acpMessageId),
        text: '',
        reasoning: '',
        ...(acpMessageId ? { acpMessageId } : {}),
        createdAt: this.context.clock(),
        reasoningTimer: new ReasoningTimer(this.context.clock),
      }
    else if (acpMessageId && !segment.acpMessageId) segment.acpMessageId = acpMessageId
    if (kind === 'text') {
      // Only a matching completed native item can establish the phase of the whole streamed text.
      if (this.context.selection.profile?.wire === 'codex') segment.codexPhase = 'unconfirmed'
      // A retry after this text is another one, with its own row.
      run.retry = undefined
      segment.text = append(segment.text, piece)
      segment.reasoningTimer.text()
    } else {
      segment.reasoning = append(segment.reasoning, piece)
      segment.reasoningTimer.reasoning()
    }
    this.host.recordOutput(run)
    // The open reply is saved with the session, so a Host that dies mid-stream keeps what it had shown.
    this.host.writePump.markDraft(task.summary.id)
    // Tool transitions already update the activity. Consecutive model chunks need no scan of previous calls.
    if (
      !run.cancelRequested
      && run.activity.phase !== 'approval'
      && run.activity.phase !== 'model'
      && !(run.activity.phase === 'tool' && run.runningTool && streaming(run.runningTool))
    )
      this.host.working(run)
    this.host.notifications.stream(task.summary.id)
  }

  settleSegment(run: Run, task: AcpTask, state: NonNullable<Message['state']>): void {
    const segment = run.segment
    run.segment = undefined
    if (segment && (segment.text || segment.reasoning)) {
      const reasoningMs = segment.reasoningTimer.end()
      const model = modelName(task.config)
      const thinking = thinkingName(task.config)
      task.messages.push({
        id: segment.id,
        role: 'assistant',
        text: segment.text,
        state,
        ...(segment.codexPhase ? { codexPhase: segment.codexPhase } : {}),
        ...(segment.reasoning ? { reasoning: segment.reasoning } : {}),
        createdAt: isoTime(segment.createdAt),
        completedAt: this.host.now(),
        ...(reasoningMs !== undefined ? { reasoningMs } : {}),
        ...(model ? { model: clip(model, 200) } : {}),
        ...(thinking ? { thinking: clip(thinking, 200) } : {}),
      })
      if (segment.acpMessageId && segment.codexPhase === 'unconfirmed' && state === 'completed') {
        run.openCodexRows ??= new Map()
        run.openCodexRows.set(segment.acpMessageId, { index: task.messages.length - 1, id: segment.id })
      }
    } else if (!run.retry?.pending && !run.heldNotices) return
    if (run.heldNotices) {
      task.messages.push(...run.heldNotices)
      delete run.heldNotices
    }
    if (run.retry?.pending) {
      run.retry.pending = false
      task.messages.push({
        id: run.retry.id,
        role: 'system',
        text: retryText(run.retry, this.host.runAccountName(run)),
        createdAt: this.host.now(),
      })
    }
    this.host.touch(task, 'soon', { staticUnchanged: true })
    this.host.mark(task.summary.id, { keepCaches: true })
  }

  /** Text outside a turn is settled at once, extending the previous stray message while it stays last. */
  appendStray(task: AcpTask, kind: 'text' | 'reasoning', piece: string, acpMessageId: string | undefined): void {
    const taskId = task.summary.id
    const open = this.stray.get(taskId)
    const last = task.messages.at(-1)
    let target: RowDraft
    if (open && last?.id === open.id && (!acpMessageId || !open.acpMessageId || open.acpMessageId === acpMessageId))
      target = editableRow(task.messages, task.messages.length - 1)
    else {
      target = { id: messageId(task, acpMessageId), role: 'assistant', text: '', state: 'completed', createdAt: this.host.now() }
      if (this.context.selection.profile?.wire === 'codex') target.codexPhase = 'unconfirmed'
      task.messages.push(target)
      this.stray.set(taskId, { id: target.id, ...(acpMessageId ? { acpMessageId } : {}) })
    }
    if (kind === 'text') target.text = append(target.text, piece)
    else target.reasoning = append(target.reasoning ?? '', piece)
    this.host.touch(task, 'soon', { staticUnchanged: true })
    this.host.mark(task.summary.id, { keepCaches: true })
    this.host.notify(taskId)
  }

  /**
   * Puts what the agent now says of a message in place of what it said before: in the open reply, or in the row of the
   * last turn that holds it. A message shown in several rows, with calls between them, stands in the last one after that.
   */
  replaceMessage(task: AcpTask, run: Run | undefined, message: z.infer<typeof messageReplaced>): void {
    const id = `msg:${message.messageId}`
    for (const [field, next] of [
      ['text', message.text],
      ['reasoning', message.thought],
    ] as const) {
      if (next === undefined) continue
      let rest = append('', next)
      if (run?.segment?.acpMessageId === message.messageId) {
        run.segment[field] = rest
        rest = ''
        this.host.writePump.markDraft(task.summary.id)
        this.host.notifications.stream(task.summary.id)
      }
      for (let index = task.messages.length - 1; index >= 0 && !opensTurn(task.messages[index]!); index--) {
        const row = task.messages[index]!
        if ((row.id !== id && !row.id.startsWith(`${id}#`)) || (row[field] ?? '') === rest) continue
        if (rest || field === 'text') editableRow(task.messages, index)[field] = rest
        else delete editableRow(task.messages, index).reasoning
        rest = ''
      }
    }
    if (run) this.host.recordOutput(run)
    this.host.touch(task, 'soon', { staticUnchanged: true })
    this.host.mark(task.summary.id, { keepCaches: true })
    this.host.notify(task.summary.id)
  }

  toolState(task: AcpTask, toolCallId: string): ToolState {
    const taskId = task.summary.id
    let tools = this.host.tools.get(taskId)
    if (!tools) {
      tools = { seq: task.acp.turnSeq, calls: new Map() }
      this.host.tools.set(taskId, tools)
    }
    let state = tools.calls.get(toolCallId)
    if (!state) {
      // Agents reuse IDs such as `call_1` in every turn, so the turn number scopes them.
      state = { id: `tool:${tools.seq}:${toolCallId}`, content: [], locations: [], awaiting: 0 }
      tools.calls.set(toolCallId, state)
    }
    return state
  }

  /** Whether the session's current turn has a call of this ID. */
  hasCall(task: AcpTask, toolCallId: string): boolean {
    return this.host.tools.get(task.summary.id)?.calls.has(toolCallId) === true
  }

  /**
   * The calls of the turn that is ending its hold on `taskId`'s calls, for the turn `seq` that begins: those the agent
   * never finished, which Latch closed with that turn, and those of any turn that still go on. Of the others only the
   * turn just before, so an ID an agent uses again later is a new call's.
   */
  leftTools(taskId: string, seq: number): { left?: Map<string, ToolState> } {
    const before = this.host.tools.get(taskId)
    if (!before) return {}
    const calls = [...before.calls]
    const closed = calls.filter(([, state]) => state.final !== undefined && state.status !== 'cancelled' && !state.coalescedSubagent)
    const left = new Map([
      ...(before.seq === seq - 1 ? closed.slice(0, 256) : []),
      ...[...(before.left ?? []), ...calls].filter(([, state]) => state.goesOn),
    ])
    return left.size ? { left } : {}
  }

  /**
   * A report of a call the turn before left unfinished, arriving in this turn: an update (never a `tool_call`, which
   * begins a call) that names an ID this turn has not used. It describes what happened then, so it goes to that call's
   * own row, as it does when it arrives between two turns; this turn gets no row for it and its reply is not ended.
   * Returns whether the report was one. A `tool_call` with such an ID begins a call of this turn, and the earlier one is
   * no longer waited for.
   */
  lateToolReport(task: AcpTask, fields: ToolFields, created: boolean, raw?: Record<string, unknown>): boolean {
    const tools = this.host.tools.get(task.summary.id)
    const state = tools?.left?.get(fields.toolCallId)
    if (!tools || !state || tools.calls.has(fields.toolCallId)) return false
    if (created) {
      tools.left!.delete(fields.toolCallId)
      return false
    }
    const printed = state.goesOn && streaming(state) && outputOnly(fields, raw)
    mergeTool(state, fields, this.host.now())
    this.keepPictures(task, this.host.runs.get(task.summary.id), state)
    if (printed) {
      const index = task.messages.findLastIndex(existing => existing.id === state.id)
      if (index >= 0) {
        task.messages[index] = toolMessage(state)
        this.host.lag(task, true)
      }
      return true
    }
    // Settled by the agent itself: an ID used again from here on is another call.
    if (['completed', 'failed', 'cancelled'].includes(state.status ?? '')) tools.left!.delete(fields.toolCallId)
    this.refreshToolRow(task, state)
    return true
  }

  /** Brings a call's row up to date and nothing else. A row that is gone (the session was cut back) stays gone. */
  refreshToolRow(task: AcpTask, state: ToolState): void {
    const index = task.messages.findLastIndex(existing => existing.id === state.id)
    if (index < 0) return
    task.messages[index] = toolMessage(state)
    this.host.touch(task, 'soon', { staticUnchanged: true })
    this.host.mark(task.summary.id, { keepCaches: true })
    this.host.notify(task.summary.id)
  }

  /**
   * Takes the pictures out of a call's result: the Host keeps them as attachments of the row, which has them as soon as
   * they are stored. One that cannot be kept, or that came with no turn running, leaves its placeholder.
   */
  private keepPictures(task: AcpTask, run: Run | undefined, state: ToolState): void {
    if (!state.content.some(pictureIn)) return
    const taskId = task.summary.id
    const pictures = (state.pictures ??= new Map())
    const kept = (key: string) => ({ type: KEPT_PICTURE, key })
    state.content = state.content.map(item => {
      const picture = pictureIn(item)
      if (!picture) return item
      const { data, mime } = picture
      if (!data || data.length > PICTURE_LENGTH || !mime || !PICTURE_TYPES.has(mime)) return LOST_PICTURE
      const key = sha256Hex(data)
      if (!pictures.has(key)) {
        const given =
          run !== undefined
          && this.context.options.saveAttachment !== undefined
          && pictures.size < TOOL_PICTURES
          && queueImage(this.context, run, data, mime, ref => {
            if (this.host.state.tasks[taskId] !== task) return
            if (ref) state.attachments = [...(state.attachments ?? []), ref]
            else {
              pictures.set(key, 'lost')
              state.content = state.content.map(other => (isDeepStrictEqual(other, kept(key)) ? LOST_PICTURE : other))
            }
            this.refreshToolRow(task, state)
          })
        if (!given) return LOST_PICTURE
        pictures.set(key, 'given')
      }
      return pictures.get(key) === 'given' ? kept(key) : LOST_PICTURE
    })
  }

  /**
   * A call's row, made or brought up to date. A row that is new ends the reply written so far, which then stands before
   * it: so a call first heard of through an update (or a picture's row made by one) is placed as one announced by a
   * `tool_call` is, which `applyTool` ends the reply for itself. An update that makes no row (more of a call already
   * shown, a subagent's call folded into the subagent's own row) leaves the reply open.
   */
  private placeToolRow(task: AcpTask, run: Run | undefined, item: Message): StoredRow | undefined {
    const index = task.messages.findLastIndex(existing => existing.id === item.id)
    if (index < 0) {
      if (run?.segment) this.settleSegment(run, task, 'completed')
      task.messages.push(item)
      return undefined
    }
    const replaced = task.messages[index]
    task.messages[index] = item
    return replaced
  }

  /**
   * The image tool's row. It is the picture's place: an image block in its content is the picture, kept by the Host as
   * the row's attachment, never in the row's content. The row stays running until the picture is stored, then settles
   * with it, so a client never sees it finished without its picture. A picture that cannot be kept leaves a short
   * line on the row. Returns false for an ordinary update without a picture.
   */
  applyImageTool(task: AcpTask, run: Run | undefined, fields: ToolFields, created: boolean): boolean {
    // Asked before the state is made below: whether this report is the first heard of the call.
    const first = !this.host.tools.get(task.summary.id)?.calls.has(fields.toolCallId)
    this.toolState(task, fields.toolCallId).imageGeneration = true
    const pictureOf = (item: unknown) => {
      const parsed = toolContent.safeParse(item)
      return parsed.success && parsed.data.type === 'content' && parsed.data.content?.type === 'image' ? parsed.data.content : undefined
    }
    const image = fields.content?.map(pictureOf).find(Boolean)
    if (!image) return false
    const rest: ToolFields = { ...fields, content: fields.content!.filter(item => !pictureOf(item)) }
    const noted = (note: string) => ({
      ...rest,
      content: [...(rest.content ?? []), { type: 'content', content: { type: 'text', text: note } }],
    })
    if (run) run.sensitiveOutput = true
    const { data, mimeType: mime } = image
    if (!run || !this.context.options.saveAttachment || !data || !mime) {
      this.applyTool(task, run, noted('图片未保存：内容无效或附件存储不可用'), created)
      return true
    }
    const taskId = task.summary.id
    const state = this.toolState(task, fields.toolCallId)
    const queued = queueImage(this.context, run, data, mime, ref => {
      if (this.host.state.tasks[taskId] !== task) return
      if (ref) state.attachments = [ref]
      this.applyTool(task, run, ref ? rest : noted('图片未保存：图片类型、大小或附件存储不可用'), false)
    })
    if (!queued) {
      this.applyTool(task, run, noted(IMAGE_BACKLOG), created)
      return true
    }
    // Running until its picture is kept: the update that settles it is applied with the picture. A call first heard of
    // through that very update gets its row now too, where the picture belongs among what the turn has said.
    const { status, ...waiting } = rest
    if (created || first || status === 'in_progress') this.applyTool(task, run, waiting, created)
    return true
  }

  recordPlan(task: AcpTask, run: Run | undefined, entries: PlanEntry[]): { changed: boolean; shown?: true } {
    if (!run) {
      // A stray plan update while the next turn is being attached or flushed must never attach to the unsent turn.
      const pending = this.host.runs.get(task.summary.id)
      if (pending && !pending.sent) return { changed: false }
    }
    const promptIndex = run?.userMessageId
      ? task.messages.findLastIndex(message => message.id === run.userMessageId)
      : task.messages.findLastIndex(opensTurn)
    const prompt = promptIndex >= 0 ? task.messages[promptIndex] : undefined
    if (prompt && !prompt.turn?.plan?.length && entries.length && entries.every(isSettledPlanStep)) {
      const priorPlan = previousTurnPlan(task.messages, prompt.id)
      if (priorPlan && isDeepStrictEqual(entries, priorPlan)) return { changed: false }
    }
    const sameTask = entries.length ? isDeepStrictEqual(task.plan, entries) : task.plan === undefined
    const sameTurn = !prompt || (entries.length ? isDeepStrictEqual(prompt.turn?.plan, entries) : prompt.turn?.plan === undefined)
    if (sameTask && sameTurn) return { changed: false }
    if (entries.length) task.plan = entries
    else delete task.plan
    if (!prompt) return { changed: true }
    const row = editableRow(task.messages, promptIndex)
    if (entries.length) row.turn = { ...row.turn, plan: structuredClone(entries) }
    else if (row.turn?.plan) {
      const { plan: _removed, ...rest } = row.turn
      if (Object.keys(rest).length) row.turn = rest
      else delete row.turn
    }
    return { changed: true, shown: true }
  }

  applyTool(
    task: AcpTask,
    run: Run | undefined,
    sent: ToolFields,
    created: boolean,
    denial?: ToolDenial,
    live?: Live,
    rawUpdate?: Record<string, unknown> & { sessionUpdate: string },
  ): void {
    // A `tool_call` begins a step of the turn, so the reply said before it ends here, as it always has; also for a
    // subagent's call that is shown on the subagent's row. An update ends it only by making a row (`placeToolRow`).
    if (created && run?.segment) this.settleSegment(run, task, 'completed')
    const state = this.toolState(task, sent.toolCallId)
    const fields = created ? sent : afterEnd(state, sent)
    // More output of a call already running, and nothing else, as a command prints: see `lag`.
    const progress = !created && (state.goesOn || this.host.batchable(run)) && streaming(state) && outputOnly(fields, rawUpdate)
    const activity = run?.activity
    let replaced: StoredRow | undefined
    let row: Message | undefined
    let staticUnchanged = true
    mergeTool(state, fields, this.host.now())
    this.keepPictures(task, run, state)
    this.host.subagentRows.judge(task, state, fields.toolCallId, denial)
    if (state.awaiting > 0 && (fields.status === 'completed' || fields.status === 'failed')) this.host.requests.withdraw(state)
    if (!state.checklistReported && !state.blocked && state.status !== 'failed' && state.awaiting === 0) {
      const plan = toolPlanEntries(state.name, state.rawInput)
      if (plan !== undefined) {
        const planResult = this.recordPlan(task, run, plan)
        if (planResult.changed) staticUnchanged = false
        state.checklistReported = true
      }
    }
    const mergedFields: ToolFields = {
      ...fields,
      ...(state.title !== undefined ? { title: state.title } : {}),
      ...(state.name !== undefined ? { name: state.name } : {}),
      ...(state.kind !== undefined ? { kind: state.kind } : {}),
      ...(state.status !== undefined ? { status: state.status } : {}),
      ...(state.rawInput !== undefined ? { rawInput: state.rawInput } : {}),
      ...(state.rawOutput !== undefined ? { rawOutput: state.rawOutput } : {}),
      ...(state.content.length ? { content: state.content } : {}),
    }
    const subCall =
      !state.blocked && live && rawUpdate ? this.context.selection.profile?.readSubagentCall?.(mergedFields, rawUpdate) : undefined
    const applied =
      subCall !== undefined
      && live !== undefined
      && subCall.kind !== 'undecided'
      && this.host.subagentRows.applySubagentCall(live, task, run, undefined, mergedFields, subCall)
    // The person was asked about it, or it was another tool's call at first: that row stays beside the subagent's.
    const rowed = subCall !== undefined && task.messages.some(message => message.id === state.id)
    if (applied && !rowed) state.coalescedSubagent = true
    else if (rowed || (!state.coalescedSubagent && subCall?.kind !== 'undecided')) {
      if (!applied && run && !run.reactivePhase) this.host.subagentWaits.noteParentPromptOutput(run, 'tool')
      row = toolMessage(state)
      replaced = this.placeToolRow(task, run, row)
    }
    if (this.context.selection.profile?.reactiveSubagentWakeup && live && !state.blocked && !subCall && state.status === 'completed') {
      const standing = antigravityStandingTaskChange(mergedFields)
      if (standing?.kind === 'start') {
        const set = (live.standingBackgroundTasks ??= new Map())
        set.delete(standing.taskId)
        set.set(standing.taskId, {
          id: standing.taskId,
          kind: standing.work,
          label: workLabel(standing.label, this.context.redact),
          since: this.host.now(),
          messageId: state.id,
        })
        while (set.size > BACKGROUND_LIMIT) set.delete(set.keys().next().value!)
      } else if (standing?.kind === 'stop' && live.standingBackgroundTasks) {
        if (!live.standingBackgroundTasks.delete(standing.taskId)) {
          // If the initial `schedule` output omitted the native task ID, clear the oldest synthetic `call:` placeholder.
          const placeholder = [...live.standingBackgroundTasks.keys()].find(id => id.startsWith('call:'))
          if (placeholder) live.standingBackgroundTasks.delete(placeholder)
        }
      }
    }
    if (
      this.context.selection.profile?.reactiveSubagentWakeup
      && run
      && !state.blocked
      && !subCall
      && state.status === 'completed'
      && isAntigravityBackgroundToolCall(mergedFields)
    ) {
      ;(run.awaitingBackgroundTools ??= new Map()).set(fields.toolCallId, {
        wave: run.wakeupWave ?? 0,
        label: toolLabel(state),
      })
    }
    if ((task.acp.proposals || task.acp.workProposals) && (state.status === 'completed' || state.status === 'failed')) {
      this.host.proposals.collectProposals(task.summary.id)
      if (task.acp.workProposals) this.host.proposals.collectRounds(task.summary.id)
    }
    // A board proposal in flight waits for the Host's answer: read its lines while it runs, not only when it ends.
    else if (task.acp.workProposals && !state.coalescedSubagent && boardTool(toolMessage(state)))
      this.host.proposals.watchProposals(task.summary.id)
    if (run) this.host.recordOutput(run)
    const asked = run !== undefined && this.host.requests.openApprovals(task.summary.id).length > 0
    if (run && !run.cancelRequested && !asked) {
      // Output of one of several running calls says nothing new of what the turn does: the call shown stays, or two
      // printing in turn would move the phase, and announce the session, with every chunk (see `lag`).
      const shown = run.activity.phase === 'tool' ? run.runningTool : undefined
      const another = progress && shown !== undefined && shown !== state && streaming(shown)
      if (state.status === 'in_progress' && !state.coalescedSubagent) {
        if (!another) {
          run.runningTool = state
          this.host.phase(run, 'tool', toolLabel(state))
        }
      } else if (['completed', 'failed', 'cancelled'].includes(state.status ?? '') && !(state.coalescedSubagent && run.awaitingSubagents)) {
        this.host.working(run)
      }
    }
    // Still running, still the turn's phase, nobody asked: the row is current, the notice waits.
    if (progress && row && !subCall && !denial && !asked && streaming(state) && run?.activity === activity) {
      this.host.lag(task, !isDeepStrictEqual(replaced, row))
      return
    }
    // Recorded and announced now, with any output that was waiting.
    this.host.dropLag(task.summary.id)
    this.host.touch(task, 'soon', { staticUnchanged })
    this.host.mark(task.summary.id, { keepCaches: true })
    this.host.notify(task.summary.id)
  }
}
