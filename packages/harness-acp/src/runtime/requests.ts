/**
 * What an agent asks while it works: permission for a call, a question for the person, or something Latch does not
 * offer. Each ask is recorded, shown, answered or refused here, and a waiting one is claimed synchronously, so that it is
 * answered once.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isoTime, maskKnownSecrets, maskKnownSecretsIn } from '@latch-code/core/node-kit'
import {
  looksSecret,
  rejectionNote,
  simulatorInputOptions,
  type Approval,
  type ApprovalOptionKind,
  type DriverTaskDetail,
  type Message,
  type QuestionResult,
  type TaskStatus,
  type ToolDecision,
} from '@latch-code/protocol'
import { AppError, type DecideOptions, type HarnessSecurityEvent } from '@latch-code/sdk'
import {
  clip,
  mergeTool,
  pretty,
  reportedToolFields,
  settleAskedTool,
  toolDetail,
  toolKind,
  toolLabel,
  toolMessage,
  type ToolState,
} from '../mapping.ts'
import { classifyMode, filterPermissionOptions, isVisibleOption, modeAnswer } from '../permission.ts'
import type { ExtensionRequest, ModeAnswer, PlanForm } from '../profiles/index.ts'
import { permissionRequest, RPC, RpcError, toolFields, type PermissionOption, type RpcId } from '../protocol.ts'
import {
  CURSOR_DECLINE_REPLY,
  CURSOR_QUESTION_METHOD,
  cursorAsk,
  cursorDeclineNote,
  ELICITATION_METHOD,
  elicitationAsk,
  privateQuestion,
  type AgentAsk,
} from '../questions.ts'
import { childCall, upsertStep } from '../subagents.ts'
import type { Telemetry } from '../telemetry.ts'
import { childBlockedByPlan, childOffer, type SubagentRows } from './children.ts'
import { accountName, chooseMode, expectedMode, modeOption, type RuntimeContext } from './context.ts'
import { childRow, chosenOption, isObject, reportedRow, selected } from './helpers.ts'
import {
  CANCELLED_OUTCOME,
  UNRECOGNIZED_METHOD_LIMIT,
  UNRECOGNIZED_METHODS,
  UNRECOGNIZED_PARAMS_LIMIT,
  type AcpState,
  type AcpTask,
  type Live,
  type Permission,
  type Run,
} from './types.ts'
import { upsert, type UpdateAppliers } from './update-appliers.ts'

function waitingForAnswer(run: Run): boolean {
  for (const ask of run.asking ?? []) if (!ask.nonBlocking) return true
  return false
}

export function rejection(visible: PermissionOption[]): unknown {
  const option = visible.find(item => item.kind === 'reject_once')
  return option ? selected(option.optionId) : CANCELLED_OUTCOME
}

/** Never upgrades a plain allow or reject to a choice that stores a rule inside the agent. */
function chooseOption(
  ctx: RuntimeContext,
  permission: Permission,
  decision: 'allow' | 'reject',
  optionId: string | undefined,
): PermissionOption | undefined {
  if (optionId !== undefined) {
    const option = permission.options.find(item => item.optionId === optionId)
    if (!option) throw new AppError(400, 'approval-option-invalid', '该审批选项不存在')
    if (!isVisibleOption(ctx.profile, option)) throw new AppError(400, 'approval-option-hidden', '该选项会持久保存授权，Latch 不提供')
    // `visible` is also what the subagent ceiling left, so an option it dropped is refused here too.
    if (!permission.visible.some(item => item.optionId === optionId))
      throw new AppError(400, 'approval-option-hidden', '该选项超出会话的权限模式，Latch 不提供')
    if (!option.kind.startsWith(decision)) throw new AppError(400, 'approval-option-mismatch', '审批选项与决定不一致')
    return option
  }
  const option = permission.visible.find(item => item.kind === `${decision}_once`)
  if (option) return option
  // Rejecting always works: without a one-time reject the request is answered as cancelled.
  if (decision === 'reject') return undefined
  throw new AppError(400, 'approval-option-required', '请选择具体的审批选项')
}

/** The fields a question tool's input may hold; anything else could be the input of a call that does something. */
const QUESTION_INPUT = new Set(['questions', 'metadata'])

/**
 * Whether the asked call can do nothing but ask: no kind that acts, no file, change or terminal shown with it, and
 * nothing in its input besides questions. Only such a call is read as a question (`HarnessProfile.readQuestion`).
 */
function asksOnly(call: Record<string, unknown>): boolean {
  if (call.kind != null && call.kind !== 'other' && call.kind !== 'think') return false
  if (Array.isArray(call.locations) && call.locations.length) return false
  if (Array.isArray(call.content) && call.content.some(item => !isObject(item) || (item as { type?: unknown }).type !== 'content'))
    return false
  const input = call.rawInput
  return input == null || (isObject(input) && Object.keys(input).every(key => QUESTION_INPUT.has(key)))
}

/** Whether a form is the harness's own ask to approve its plan: how it begins, and exactly its choices in one field. */
function asksPlanForm(form: PlanForm, params: unknown): boolean {
  if (!isObject(params)) return false
  const { message, requestedSchema } = params as {
    message?: unknown
    requestedSchema?: { properties?: Record<string, { enum?: unknown }> }
  }
  const fields = Object.values(requestedSchema?.properties ?? {})
  return (
    typeof message === 'string'
    && message.startsWith(form.message)
    && fields.length === 1
    && isDeepStrictEqual(fields[0]!.enum, form.choices)
  )
}

const UNSHOWN: Record<NonNullable<AgentAsk['unshown']>, string> = {
  long: '这个提问超出 Latch 能显示的长度',
  secret: '提问标有敏感字段，Latch 不代收这类回答',
  form: '这个提问的形式 Latch 还不能显示',
}

/** What answering an agent uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface RequestsHost {
  readonly state: AcpState
  readonly closed: boolean
  readonly runs: ReadonlyMap<string, Run>
  readonly lives: ReadonlyMap<string, Live>
  readonly telemetry: Pick<Telemetry, 'approval'>
  readonly updateAppliers: Pick<UpdateAppliers, 'settleSegment' | 'toolState'>
  readonly subagentRows: Pick<SubagentRows, 'projectedChild'>
  now(): string
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
  recordOutput(run: Run): void
  phase(run: Run, phase: NonNullable<DriverTaskDetail['activity']>['phase'], toolName?: string, since?: string): void
  working(run: Run): void
  securityEvent(event: HarnessSecurityEvent): void
  holdIdle(live: Live): void
  scheduleIdle(key: string): void
  /** Every permission request enters through the runtime's own method, those of an extension too. */
  onPermission(live: Live, params: unknown, rpcId: RpcId, asked?: string): Promise<unknown>
}

/** How many allowances are kept for a harness to say the answer came too late; it does so within one round trip. */
const LAST_ALLOWED = 16

export class Requests {
  readonly permissions = new Map<string, Permission>()
  private lastAllowed: Permission[] = []

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: RequestsHost,
  ) {}

  hasOpenInteraction(run: Run): boolean {
    if (waitingForAnswer(run)) return true
    for (const permission of this.permissions.values()) {
      if (permission.taskId === run.taskId && !permission.claimed) return true
    }
    return false
  }

  approvals(): Approval[] {
    return [...this.permissions.values()].filter(item => !item.claimed).map(item => structuredClone(item.approval))
  }

  async decide(approvalId: string, decision: 'allow' | 'reject', options: DecideOptions = {}): Promise<boolean> {
    if (decision !== 'allow' && decision !== 'reject') throw new AppError(400, 'invalid-decision', '无效的审批决定')
    const permission = this.permissions.get(approvalId)
    if (!permission || permission.claimed || this.host.closed) return false
    const option = chooseOption(this.context, permission, decision, options.optionId)
    let note: string | undefined
    if (options.note !== undefined && this.context.selection.profile?.wire === 'claude') {
      if (decision !== 'reject') throw new AppError(400, 'invalid-note', '只有拒绝时可以附上说明')
      const checked = rejectionNote(options.note)
      if (checked === null) throw new AppError(400, 'invalid-note', '说明最多 500 个字，不能包含控制字符、不可见字符或改变文字方向的字符')
      note = checked
    }
    const via = options.via === 'this-mac' || options.via === 'other-device' ? options.via : undefined
    if (option && decision === 'allow' && !permission.child) {
      const moves = modeAnswer(this.context.profile, option.optionId, permission.tool.kind)
      if (moves) this.moveMode(permission.taskId, moves)
      if (moves ? moves.returns : permission.switches) this.allowSwitch(permission.taskId)
    }
    // Claim synchronously. Only the direct SDK's denial can carry text, never an ACP reply or a stored decision.
    this.closePermission(permission, option ? selected(option.optionId, note) : CANCELLED_OUTCOME, {
      outcome: decision === 'allow' ? 'allowed' : 'rejected',
      at: this.host.now(),
      ...(via ? { via } : {}),
    })
    return true
  }

  /** Whether `optionId` may answer a plan with 「按计划执行」 (`HarnessProfile.planAnswers`). */
  private planAnswer(optionId: string, kind: string | undefined): boolean {
    if (!this.context.selection.profile?.planAnswers?.includes(optionId)) return false
    const mode = modeAnswer(this.context.profile, optionId, kind)?.mode
    return mode === undefined || classifyMode(this.context.profile, this.context.profile?.expectedMode, mode) !== 'wider'
  }

  /**
   * An answer that switches the harness's mode is the person choosing that mode: it becomes the session's expected mode
   * before the answer reaches the harness, so the switch it reports next is not taken as the agent widening its own.
   */
  private moveMode(taskId: string, { mode, returns }: Pick<ModeAnswer, 'mode' | 'returns'>): void {
    const { profile } = this.context
    const task = this.host.state.tasks[taskId]
    if (!task || task.acp.drift || !profile?.modeLadder?.includes(mode)) return
    const expected = expectedMode(this.context, task)
    const reachable = task.acp.modeLimit ?? expected
    if (returns ? reachable !== undefined && classifyMode(profile, reachable, mode) !== 'wider' : expected === mode) return
    chooseMode(task, mode, expected)
    this.host.touch(task)
    this.host.mark(task.summary.id)
  }

  /** An answer that lets the harness switch its mode without saying to which: the next change it reports tells. */
  private allowSwitch(taskId: string): void {
    const run = this.host.runs.get(taskId)
    if (run) run.modeAllowed = 'next'
  }

  /** The form a harness asks for its plan's approval with (`AcpPermissionProfile.planForm`): approving it moves the mode. */
  private withPlanForm(taskId: string, params: unknown, ask: AgentAsk): AgentAsk {
    const form = this.context.profile?.planForm
    const task = this.host.state.tasks[taskId]
    if (!form || !task || modeOption(task)?.currentValue !== form.plan || !asksPlanForm(form, params)) return ask
    return {
      ...ask,
      reply: result => {
        const reply = ask.reply(result)
        const { action, content } = (isObject(reply) ? reply : {}) as { action?: unknown; content?: unknown }
        const [choice] = action === 'accept' && isObject(content) ? Object.values(content as object) : []
        if (choice === form.choices[0]) {
          this.moveMode(taskId, { mode: form.mode, returns: true })
          this.allowSwitch(taskId)
        }
        return reply
      },
    }
  }

  openApprovals(taskId: string): Approval[] {
    const task = this.host.state.tasks[taskId]
    return [...this.permissions.values()]
      .filter(item => item.taskId === taskId && !item.claimed)
      .map(({ approval, child, nested }) => {
        const row = task && child ? childRow(task, child) : undefined
        // The pending request names its tracked child. Equal display names can belong to different rows.
        return row?.subagent ? { ...approval, subagent: nested ?? row.subagent.title, subagentId: row.id } : approval
      })
  }

  onRequest(live: Live, method: string, params: unknown, id: RpcId): Promise<unknown> {
    // A turn the agent began by itself asks nothing before Latch has taken it and written its record.
    const waits = live.heldTurn?.answered ?? this.host.runs.get(live.key)?.admission
    return waits ? waits.then(() => this.onRequest(live, method, params, id)) : this.answer(live, method, params, id)
  }

  private answer(live: Live, method: string, params: unknown, id: RpcId): Promise<unknown> {
    if (live.consultationRun) {
      if (method === 'session/request_permission') return Promise.resolve(CANCELLED_OUTCOME)
      return Promise.reject(new RpcError(RPC.invalidParams, 'This consultation accepts a text reply only.'))
    }
    if (method === 'session/request_permission') return this.host.onPermission(live, params, id)
    const meta = method === ELICITATION_METHOD && isObject(params) ? (params as { _meta?: unknown })._meta : undefined
    const form = isObject(meta) ? this.context.selection.profile?.readForm?.(meta as Record<string, unknown>) : undefined
    if (form === 'secret' || ((method === ELICITATION_METHOD || method === CURSOR_QUESTION_METHOD) && privateQuestion(params))) {
      this.noteUnrecognized(live, method, undefined, UNSHOWN.secret)
      return Promise.resolve(method === CURSOR_QUESTION_METHOD ? CURSOR_DECLINE_REPLY : { action: 'decline' })
    }
    if (method === ELICITATION_METHOD && this.context.options.askUser) {
      const ask = elicitationAsk(params, form === 'own-words')
      if (ask) {
        if (
          this.context.selection.profile?.wire === 'codex'
          && params
          && typeof params === 'object'
          && 'nonBlocking' in params
          && params.nonBlocking === true
        )
          ask.nonBlocking = true
        return this.askPerson(live, this.withPlanForm(live.key, params, ask), id)
      }
      // URL mode, or a field or length Latch cannot ask: invalid params, as ACP answers a mode the client did not offer.
      // A URL-mode request's link is never written into the session.
      const url = isObject(params) && ((params as { mode?: unknown }).mode !== 'form' || 'url' in (params as object))
      this.noteUnrecognized(live, method, url ? undefined : params, UNSHOWN.form)
      return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
    }
    // Cursor's own question, from whichever agent sends it.
    if (method === CURSOR_QUESTION_METHOD) {
      const read = cursorAsk(params)
      if (read?.tooLong) {
        this.noteUnrecognized(live, method, params, UNSHOWN.long)
        return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
      }
      if (read?.ask && this.context.options.askUser) return this.askPerson(live, read.ask, id)
      if (read) return Promise.resolve(this.declineQuestion(live, cursorDeclineNote(read.parsed, this.context.agent.name)))
    }
    const requests = this.context.selection.profile?.extensions?.requests
    const extension = requests && Object.hasOwn(requests, method) ? requests[method] : undefined
    const answered = extension && this.onExtension(live, method, extension, params, id)
    if (answered) return answered
    // File system and terminal are not advertised, so agents must not call them.
    this.noteUnrecognized(live, method, params)
    return Promise.reject(new RpcError(RPC.methodNotFound, `Method not found: ${clip(method, 200)}`))
  }

  /**
   * A request outside ACP that this harness's profile reads. These carry no session ID, and a process runs one session,
   * so they belong to the session the process was started for. Undefined: params it cannot read.
   */
  private onExtension(
    live: Live,
    method: string,
    extension: ExtensionRequest,
    params: unknown,
    rpcId: RpcId,
  ): Promise<unknown> | undefined {
    const task = this.host.state.tasks[live.key]
    if ('question' in extension) {
      const question = extension.question(params)
      return question && this.onQuestion(live, method, question, params, rpcId)
    }
    if ('decline' in extension) {
      const declined = extension.decline(params, this.context.agent.name)
      if (!declined) return undefined
      // Recorded whether or not the session is yet: the answer was given either way.
      if (declined.rejected) this.host.securityEvent({ type: 'approval-auto-rejected', sessionId: live.key, reason: 'harness-declined' })
      if (!task) (live.heldNotes ??= []).push(declined.note)
      if (task) {
        const run = this.host.runs.get(live.key)
        if (run?.segment && run.live === live) this.host.updateAppliers.settleSegment(run, task, 'completed')
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: clip(this.context.redact(declined.note), 4000),
          createdAt: this.host.now(),
        })
        this.host.touch(task)
        this.host.mark(task.summary.id)
        this.host.notify(live.key)
      }
      return Promise.resolve(declined.reply)
    }
    const ask = extension.ask(params)
    if (!ask) return undefined
    const sessionId = task?.acp.acpSessionId
    // The harness's reply for 「nobody chose」 may be an error.
    if (!sessionId) return Promise.resolve().then(() => extension.answer(undefined))
    return this.host
      .onPermission(live, { sessionId, toolCall: { ...ask.toolCall, status: 'pending' }, options: ask.options }, rpcId, ask.plan)
      .then(result => {
        const chosen = chosenOption(result)
        // The call is the ask itself, so the answer settles it; the harness sends no update for it.
        const current = this.host.state.tasks[live.key]
        const kind = ask.options.find(option => option.optionId === chosen)?.kind
        if (current && kind && this.host.runs.get(live.key)?.live === live) {
          const state = this.host.updateAppliers.toolState(current, ask.toolCall.toolCallId)
          mergeTool(state, { toolCallId: ask.toolCall.toolCallId, status: kind === 'allow_once' ? 'completed' : 'failed' }, this.host.now())
          upsert(current, toolMessage(state))
          this.host.touch(current)
          this.host.mark(current.summary.id)
          this.host.notify(live.key)
        }
        return extension.answer(chosen)
      })
  }

  /**
   * A question a harness's profile read. One Latch does not put to the person is said to have come, and answered as the
   * harness reads 「nobody answered」, since an error may end its turn.
   */
  private onQuestion(live: Live, method: string, ask: AgentAsk, raw: unknown, rpcId: RpcId): Promise<unknown> {
    const unshown = privateQuestion(raw) ? 'secret' : ask.unshown
    if (!unshown && this.context.options.askUser) return this.askPerson(live, ask, rpcId)
    if (unshown) this.noteUnrecognized(live, method, unshown === 'long' ? raw : undefined, UNSHOWN[unshown])
    else this.noteUnrecognized(live, method, raw)
    return Promise.resolve(ask.reply(undefined))
  }

  /** A question Latch cannot put to the person: written in the session, so they can answer in their next message. */
  private declineQuestion(live: Live, note: string): unknown {
    const task = this.host.state.tasks[live.key]
    if (task) {
      const run = this.host.runs.get(live.key)
      if (run?.segment && run.live === live) this.host.updateAppliers.settleSegment(run, task, 'completed')
      task.messages.push({ id: randomUUID(), role: 'system', text: clip(this.context.redact(note), 4000), createdAt: this.host.now() })
      this.host.touch(task)
      this.host.mark(task.summary.id)
      this.host.notify(live.key)
    }
    return CURSOR_DECLINE_REPLY
  }

  /**
   * Puts an agent's question to the person on a row of its own, as the built-in harness's 向你提问 does, and answers the
   * agent once the answer is in the session's record. Outside a turn that is still going, or once it stops, the agent
   * is answered that nobody did.
   */
  private async askPerson(live: Live, ask: AgentAsk, rpcId?: RpcId): Promise<unknown> {
    const taskId = live.key
    const task = this.host.state.tasks[taskId]
    const run = this.host.runs.get(taskId)
    const askUser = this.context.options.askUser
    if (!task || !run || !askUser || run.live !== live || !run.sent || run.cancelRequested || this.host.closed) return ask.reply(undefined)
    if (!ask.nonBlocking && run.segment) this.host.updateAppliers.settleSegment(run, task, 'completed')
    // A row of its own, never the agent's call of the same ID: that call may still be running, and two asks may share it.
    const callId = `ask-${randomUUID()}`
    const state = this.host.updateAppliers.toolState(task, callId)
    const prompt = clip(this.context.redact(ask.prompt), 2000) || `${accountName(this.context, live.account)} 的提问`
    // The Host refuses a card that proposes a secret, and a masked one is no answer.
    const proposable = (words: string) => !looksSecret(words) && this.context.redact(words) === words && maskKnownSecrets(words) === words
    const questions = ask.questions.map(({ initialText, ...item }) => ({
      ...item,
      label: clip(this.context.redact(item.label), 1000),
      ...(initialText && proposable(initialText) ? { initialText } : {}),
      options: item.options.map(option => ({
        ...option,
        label: clip(this.context.redact(option.label), 500),
        ...(option.description ? { description: this.context.redact(option.description) } : {}),
      })),
    }))
    mergeTool(
      state,
      {
        toolCallId: callId,
        title: prompt,
        name: 'ask_user',
        kind: 'other',
        status: 'in_progress',
        // The agent's own call, only as a link.
        ...(ask.toolCallId ? { rawInput: { forCall: clip(this.context.redact(ask.toolCallId), 256) } } : {}),
      },
      this.host.now(),
    )
    upsert(task, toolMessage(state))
    const controller = new AbortController()
    const entry = { controller, nonBlocking: ask.nonBlocking, ...(rpcId !== undefined ? { rpcId } : {}) }
    ;(run.asking ??= new Set()).add(entry)
    if (!ask.nonBlocking) {
      task.summary.status = 'waiting-approval'
      run.clock.openWait(state.id)
      this.host.phase(run, 'approval', 'ask_user', run.clock.live().runWaitingSince)
    }
    this.host.touch(task)
    this.host.mark(task.summary.id)
    this.host.notify(taskId)
    const sessionId = taskId
    const questionId = state.id.slice('tool:'.length)
    let answer: string | undefined
    try {
      answer = (
        await askUser({
          sessionId,
          callId: questionId,
          prompt,
          questions,
          canDecline: true,
          ...(ask.nonBlocking ? { nonBlocking: true } : {}),
          signal: controller.signal,
        })
      ).text
    } catch {
      answer = undefined
    } finally {
      run.asking.delete(entry)
    }
    const current = this.host.state.tasks[taskId]
    let result: QuestionResult | undefined
    try {
      const parsed = answer === undefined ? undefined : (JSON.parse(answer) as QuestionResult)
      result = parsed?.kind === 'latch.question-result' ? parsed : undefined
    } catch {
      result = undefined
    }
    // The turn's end or the Host's stop already settled the row (unknown, interrupted): that record stands.
    if (state.final) result = undefined
    let durable = false
    if (current && !state.final) {
      if (result)
        mergeTool(
          state,
          { toolCallId: callId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: answer } }] },
          this.host.now(),
        )
      else {
        // Nobody answered: the question is withdrawn, which is no failure. The Host's stop says so on the row.
        state.awaiting = 0
        state.final = { state: 'cancelled', note: `QUESTION_CLOSED: ${this.host.closed ? 'Latch 重启时中断，' : '提问已结束，'}没有回答。` }
        state.completedAt ??= this.host.now()
      }
      upsert(current, this.host.closed && !result ? { ...toolMessage(state), interrupted: true } : toolMessage(state))
      if (!ask.nonBlocking && this.host.runs.get(taskId) === run) {
        run.clock.closeWait(state.id)
        if (!this.openApprovals(taskId).length && !waitingForAnswer(run)) {
          if (current.summary.status === 'waiting-approval') current.summary.status = 'running'
          this.host.working(run)
        }
      }
      this.host.touch(current)
      this.host.mark(current.summary.id)
      durable = await this.host.flush(taskId).then(
        () => true,
        () => false,
      )
    }
    // Only a row on disk confirms the answer to the device that gave it; a failed write is reported as unknown.
    await this.context.options
      .questionSettled?.({ sessionId, callId: questionId, state: !result ? 'cancelled' : durable ? 'completed' : 'unknown' })
      .catch(() => {})
    this.host.notify(taskId)
    return ask.reply(result)
  }

  /**
   * A request Latch cannot act on gets an answer at once, so the agent is not left waiting for one, and stays visible: on
   * the live turn, and as a system message that says what it asked. Agents repeat themselves, so each method is
   * written once per turn and the number of methods is bounded.
   */
  private noteUnrecognized(live: Live, method: string, params: unknown, why = 'Latch 不支持这个请求'): void {
    const shown = clip(this.context.redact(method), UNRECOGNIZED_METHOD_LIMIT)
    const asked = isObject(params) ? (params as { sessionId?: unknown }).sessionId : undefined
    const named = typeof asked === 'string' ? live.sessions.get(asked) : undefined
    const taskId = named ?? live.key
    const task = this.host.state.tasks[taskId]
    if (!task) {
      // Before a session is recorded there is no transcript to write it in.
      this.context.limits.log(`${this.context.agent.name} 在会话建立前发来 Latch 不认识的请求：${shown}`)
      return
    }
    const candidate = this.host.runs.get(taskId)
    const run = candidate && (!candidate.live || candidate.live === live) ? candidate : undefined
    const seen = ((run ?? live).unrecognizedMethods ??= new Set())
    const newMethod = !seen.has(shown) && seen.size < UNRECOGNIZED_METHODS
    if (newMethod && run?.segment) this.host.updateAppliers.settleSegment(run, task, 'completed')
    // The request is the latest event. Give the client one time for both fields, without going behind known output.
    const eventMs = this.context.clock()
    const nowMs = run ? Math.max(eventMs, run.lastEventAt, run.lastOutputAt ?? eventMs) : eventMs
    const at = isoTime(nowMs)
    let messageId: string | undefined
    if (newMethod) {
      seen.add(shown)
      messageId = randomUUID()
      const content =
        live.receivedAttachments
        || run?.sensitiveOutput
        || run?.attachments?.length
        || task.messages.some(item => item.attachments?.length)
        || params === undefined
          ? ''
          : `\n\n${clip(this.context.redact(pretty(params)), UNRECOGNIZED_PARAMS_LIMIT)}`
      task.messages.push({
        id: messageId,
        role: 'system',
        text: `${accountName(this.context, live.account)} 发来请求 ${shown}：${why}，已回复不支持；它可能因此停住，也可能换一种做法。${content}`,
        createdAt: at,
      })
    }
    if (run) {
      run.lastEventAt = nowMs
      const lastMessage = messageId ?? run.unrecognized?.messageId
      run.unrecognized = {
        count: (run.unrecognized?.count ?? 0) + 1,
        at,
        method: shown,
        ...(lastMessage ? { messageId: lastMessage } : {}),
      }
    }
    this.host.touch(task)
    this.host.mark(task.summary.id)
    this.host.notify(taskId)
  }

  /** `asked`: the plan it asks to go on with, where the request itself does not say it is one (`ExtensionAsk.plan`). */
  onPermission(live: Live, params: unknown, rpcId: RpcId, asked?: string): Promise<unknown> {
    const parsed = permissionRequest.safeParse(params)
    if (!parsed.success) {
      // A shape Latch cannot read would otherwise leave an agent waiting on a question nobody was shown.
      this.noteUnrecognized(live, 'session/request_permission', params)
      return Promise.reject(new RpcError(RPC.invalidParams, 'Invalid params'))
    }
    // A subagent asks on its own session, or on the session that started it marked as its; that session is where a
    // person answers.
    let child = live.sessions.has(parsed.data.sessionId) ? undefined : live.children.get(parsed.data.sessionId)
    let taskId = child?.taskId ?? live.sessions.get(parsed.data.sessionId)
    let task = taskId ? this.host.state.tasks[taskId] : undefined
    // On single-session Antigravity processes (`--process-per-session`), a direct or nested subagent can ask with its
    // own conversation UUID before transcript polling binds it (or from depth >= 2): attach it as a child under the
    // owning session's permission ceiling rather than silently dropping the prompt.
    if (!child && !task && this.context.selection.profile?.presetId === 'antigravity' && live.sessions.size === 1) {
      const [ownerSessionId, ownerTaskId] = [...live.sessions.entries()][0]!
      const ownerTask = this.host.state.tasks[ownerTaskId]
      if (ownerTask && parsed.data.sessionId !== ownerSessionId) {
        const knownNested = live.nestedAntigravityChildren?.get(parsed.data.sessionId.toLowerCase())
        child = this.host.subagentRows.projectedChild(live, ownerTask, ownerSessionId, {
          sessionId: parsed.data.sessionId,
          parentSessionId: knownNested ? knownNested.parent.acpSessionId : ownerSessionId,
          ...(knownNested ? { title: knownNested.title } : {}),
        })
        taskId = child?.taskId
        task = taskId ? this.host.state.tasks[taskId] : undefined
      }
    }
    // The call asked about is stored and shown as its updates are (`onUpdate`): masked. The request's session and its
    // options are not, and neither is whose call it is: they say whom to answer and what to answer with.
    let toolCall = maskKnownSecretsIn(parsed.data.toolCall)
    let nested: string | undefined
    let unresolved = false
    if (!child && task) {
      const asked: unknown = Reflect.get(params as object, 'toolCall')
      const projected = isObject(asked) ? this.context.selection.profile?.readProjectedChild?.(asked as Record<string, unknown>) : undefined
      const own = projected && !live.sessions.has(projected.child.sessionId) ? toolFields.safeParse(projected.value) : undefined
      if (projected && own?.success) {
        child = this.host.subagentRows.projectedChild(live, task, parsed.data.sessionId, projected.child)
        if (child) {
          toolCall = maskKnownSecretsIn(own.data)
          nested = live.nestedAntigravityChildren?.get(projected.child.sessionId)?.title
        }
      }
      unresolved = !!projected && !child && projected.child.callId === undefined
    }
    const run = taskId ? this.host.runs.get(taskId) : undefined
    const filtered = filterPermissionOptions(this.context.profile, parsed.data.options)
    // Marked as a subagent's but no subagent of this session can be named: never asked as the session's own.
    if (task?.acp.drift || unresolved) return Promise.resolve(rejection(filtered.visible))
    // A subagent that goes on after its turn ended still asks: the person answers it as during a turn.
    const afterTurn = !!child && !run && this.host.lives.get(child.taskId) === live && !live.wire.stopping
    if (!taskId || !task || this.host.closed || (!afterTurn && (!run?.sent || run.live !== live || run.cancelRequested)))
      return Promise.resolve(CANCELLED_OUTCOME)
    // A subagent that was told to stop asks nothing more of the person, as a stopped turn does not.
    if (child?.stopping) return Promise.resolve(CANCELLED_OUTCOME)
    // The call as the agent sent it, with the fields the parser above leaves out.
    const sent: unknown = Reflect.get(params as object, 'toolCall')
    // Where the harness names a tool its own way in its updates, it does so here.
    const { normalizeUpdate } = this.context.selection.profile ?? {}
    const named = isObject(sent)
      ? normalizeUpdate?.({ ...(sent as Record<string, unknown>), sessionUpdate: 'tool_call_update' }).name
      : undefined
    if (typeof named === 'string') toolCall = { ...toolCall, name: maskKnownSecrets(named) }
    if (!child && isObject(sent) && asksOnly(sent as Record<string, unknown>)) {
      const question = this.context.selection.profile?.readQuestion?.(sent as Record<string, unknown>, parsed.data.options)
      if (question) return this.onQuestion(live, 'session/request_permission', question, (sent as { rawInput?: unknown }).rawInput, rpcId)
    }
    if (run) {
      run.lastEventAt = this.context.clock()
      if (run.segment) this.host.updateAppliers.settleSegment(run, task, 'completed')
    }
    const row = child && reportedRow(task, child)
    // A subagent's own subagent works in the row of the first, and asks under its own name.
    const asker = nested ?? row?.subagent?.title ?? child?.title
    const now = this.host.now()
    toolCall = reportedToolFields(toolCall, this.context.selection.profile?.wire)
    const details = isObject(sent) ? this.context.selection.profile?.readAskDetails?.(sent as Record<string, unknown>) : undefined
    if (details) {
      const { rawInput } = toolCall
      const said = isObject(rawInput) ? (rawInput as Record<string, unknown>) : rawInput == null ? {} : { input: rawInput }
      toolCall = { ...toolCall, rawInput: { ...said, ...maskKnownSecretsIn(details) } }
    }
    const state = child ? childCall(child, row, toolCall, now) : this.host.updateAppliers.toolState(task, toolCall.toolCallId)
    if (!child) mergeTool(state, toolCall, now)
    // A plan the harness asks to go on with is shown as a plan, answered with the harness's own options.
    const plan = asked ? maskKnownSecrets(asked) : this.context.selection.profile?.readPlan?.(toolCall, parsed.data.options)
    if (plan?.trim()) {
      state.plan = plan
      // A plan's allowing answer only from the profile's own list, never by kind: an option the list does not name, or
      // one that would leave the plan for a wider mode, is not offered at all.
      filtered.visible = filtered.visible.filter(option => option.kind !== 'allow_once' || this.planAnswer(option.optionId, state.kind))
    }
    // Not a plan its profile reads: what the answers to that one do is known (`planAnswers`).
    const { tool, option: mark } = this.context.profile?.planAsk ?? {}
    const switches =
      state.kind === 'switch_mode'
      || details?.plan !== undefined
      || (tool !== undefined && (state.name === tool || state.title === tool))
      || (mark !== undefined && parsed.data.options.some(option => option.optionId === mark))
    const record = (item: Message) => {
      if (!child) {
        // Asked about, a call that starts a subagent has a row of its own.
        delete state.coalescedSubagent
        upsert(task, item)
      } else if (row) upsertStep(row, item)
    }
    const detail = toolDetail(state)
    const toolTitle = state.simulatorInput ? detail.title : state.title
    if (child && !filtered.autoReject) {
      const offered = childOffer(this.context, task, state.kind, filtered.visible)
      if (!offered.some(option => option.kind === 'allow_once')) {
        // Wider than the session's own mode: the person is not asked to let a subagent past it.
        record(toolMessage(state))
        task.messages.push({
          id: randomUUID(),
          role: 'system',
          text: `已拒绝：子 Agent「${asker}」请求「${clip(this.context.redact(toolTitle || toolLabel(state)), 200)}」，${
            childBlockedByPlan(this.context, task, state.kind)
              ? '这个会话是「只看不改」'
              : '会把权限换得比这个会话宽，或换到 Latch 认不出的模式'
          }，Latch 没有交给你。`,
          createdAt: this.host.now(),
        })
        this.host.touch(task)
        this.host.mark(task.summary.id)
        this.host.notify(taskId)
        this.host.securityEvent({ type: 'approval-auto-rejected', sessionId: taskId, reason: 'subagent-wider' })
        const reject = offered.find(option => option.kind === 'reject_once')
        return Promise.resolve(reject ? selected(reject.optionId) : CANCELLED_OUTCOME)
      }
      filtered.visible = offered
    }
    if (filtered.autoReject) {
      // Persistent or unknown choices only: nothing Latch could offer, so the request is refused at once.
      record(toolMessage(state))
      task.messages.push({
        id: randomUUID(),
        role: 'system',
        text: `已自动拒绝：${accountName(this.context, live.account)} 只提供会持久保存的选项或未知选项，Latch 不提供。`,
        createdAt: this.host.now(),
      })
      this.host.touch(task)
      this.host.mark(task.summary.id)
      this.host.notify(taskId)
      this.host.securityEvent({ type: 'approval-auto-rejected', sessionId: taskId, reason: filtered.autoReject.reason })
      return Promise.resolve(filtered.autoReject.optionId ? selected(filtered.autoReject.optionId) : CANCELLED_OUTCOME)
    }
    state.awaiting++
    const options = filtered.visible.map(option => ({
      id: option.optionId,
      label: clip(maskKnownSecrets(option.name), 200),
      kind: option.kind as ApprovalOptionKind,
    }))
    const approval: Approval = {
      id: randomUUID(),
      sessionId: taskId,
      toolName: toolLabel(state),
      // A subagent's call is no row of the session's own, so nothing links to it there.
      ...(asker !== undefined ? { subagent: asker } : { toolCallId: state.id.slice('tool:'.length) }),
      reason: clip(toolTitle || `${accountName(this.context, live.account)} 请求执行一项操作`, 1000),
      ...(detail.input !== undefined ? { arguments: detail.input } : {}),
      requestedAt: this.host.now(),
      options: state.simulatorInput ? simulatorInputOptions(options) : options,
      tool: detail,
      ...(detail.plan ? { plan: detail.plan } : {}),
      // The harness asks on its own terms in a full-access session: a prompt, not a security boundary.
      risk: 'R2',
      advisory: true,
    }
    return new Promise((resolve, reject) => {
      const statusAfter = run ? undefined : this.statusAfterTurn(task)
      if (run) run.approvalsAsked = (run.approvalsAsked ?? 0) + 1
      this.permissions.set(approval.id, {
        approval,
        askedAt: this.context.clock(),
        live,
        rpcId,
        taskId,
        tool: state,
        options: parsed.data.options,
        visible: filtered.visible,
        ...(switches && !child ? { switches: true as const } : {}),
        claimed: false,
        answer: resolve,
        fail: reject,
        ...(child ? { child } : {}),
        ...(nested !== undefined ? { nested } : {}),
        ...(statusAfter ? { statusAfter } : {}),
      })
      record(toolMessage(state))
      task.summary.status = 'waiting-approval'
      if (run) {
        run.clock.openWait(approval.id)
        this.host.recordOutput(run)
        this.host.phase(run, 'approval', approval.toolName, run.clock.live().runWaitingSince)
      } else this.host.holdIdle(live)
      this.host.touch(task)
      this.host.mark(task.summary.id)
      this.host.notify(taskId)
    })
  }

  /**
   * `decision`: the record the ask leaves on its call; an agent that withdrew its own ask leaves none. A call the agent
   * asks about more than once keeps an allowance it was given: what it did after that was allowed, so a later
   * rejection must not make the call read as one that never ran.
   */
  closePermission(permission: Permission, result: unknown, decision?: ToolDecision, processEnded = false): void {
    if (!this.permissions.delete(permission.approval.id)) return
    this.host.telemetry.approval(
      permission.taskId,
      toolKind(permission.tool.kind) ?? 'other',
      processEnded ? 'process-ended' : (decision?.outcome ?? 'withdrawn'),
      this.context.clock() - permission.askedAt,
    )
    permission.claimed = true
    permission.tool.awaiting = Math.max(0, permission.tool.awaiting - 1)
    if (decision && permission.tool.decision?.outcome !== 'allowed') {
      permission.tool.decision = decision
      if (decision.outcome === 'allowed') {
        permission.tool.approvalId = permission.approval.id
        this.lastAllowed = [permission, ...this.lastAllowed].slice(0, LAST_ALLOWED)
      }
    }
    const allowed = decision?.outcome === 'allowed'
    // A subagent still at work says itself how an allowed call went.
    const reports = allowed && permission.child && permission.live.wire.hasActiveSubagent?.(permission.child.acpSessionId)
    if (permission.statusAfter && !reports && !this.host.runs.has(permission.taskId)) settleAskedTool(permission.tool, allowed)
    if (result instanceof Error) permission.fail(result)
    else permission.answer(result)
    const task = this.host.state.tasks[permission.taskId]
    this.host.runs.get(permission.taskId)?.clock.closeWait(permission.approval.id)
    if (task) {
      this.showCall(task, permission)
      const run = this.host.runs.get(permission.taskId)
      if (!this.openApprovals(permission.taskId).length && !(run && waitingForAnswer(run))) {
        if (task.summary.status === 'waiting-approval') task.summary.status = run ? 'running' : (permission.statusAfter ?? 'idle')
        if (run && !run.cancelRequested) this.host.working(run)
        if (!run) this.host.scheduleIdle(permission.taskId)
      }
      this.host.touch(task)
      this.host.mark(task.summary.id)
    }
    this.host.notify(permission.taskId)
  }

  /** An allowance that reached nobody: the call was over before it, so its row does not read as one the person allowed. */
  retract(live: Live, rpcId: RpcId): void {
    const permission = this.lastAllowed.find(item => item.live === live && item.rpcId === rpcId)
    const task = permission && this.host.state.tasks[permission.taskId]
    if (!task || permission.tool.approvalId !== permission.approval.id) return
    delete permission.tool.decision
    delete permission.tool.approvalId
    this.showCall(task, permission)
    this.host.touch(task)
    this.host.mark(task.summary.id)
    this.host.notify(permission.taskId)
  }

  private showCall(task: AcpTask, permission: Permission): void {
    const row = permission.child ? reportedRow(task, permission.child) : undefined
    if (row) upsertStep(row, toolMessage(permission.tool))
    else if (!permission.child) upsert(task, toolMessage(permission.tool))
  }

  /** A call that is over asks for nothing any more. */
  withdraw(tool: ToolState): void {
    for (const permission of [...this.permissions.values()])
      if (permission.tool === tool) this.closePermission(permission, CANCELLED_OUTCOME)
  }

  /** What a session that is waiting only on requests that came after its turn returns to once they are answered. */
  private statusAfterTurn(task: AcpTask): TaskStatus {
    if (task.summary.status !== 'waiting-approval') return task.summary.status
    for (const permission of this.permissions.values())
      if (permission.taskId === task.summary.id && permission.statusAfter) return permission.statusAfter
    return 'idle'
  }
}
