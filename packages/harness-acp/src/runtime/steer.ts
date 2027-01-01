/**
 * Text added to a running turn: its receipt, what the agent is sent, and the row once the agent took it. An addition
 * whose answer never came stays unknown and is not sent again.
 */
import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { opensTurn, type AttachmentRef, type Message } from '@latch-code/protocol'
import { AppError, type QueuedSteerOptions, type SteerOptions, type SteerOutcome } from '@latch-code/sdk'
import { checkedAttachments, promptBlocks } from '../attachments.ts'
import { clip } from '../mapping.ts'
import { harnessPromptSource } from '../prompt-source.ts'
import { codexQuestionReply } from '../questions.ts'
import { addTurnTokens, promptResult, STEER_METHOD, steerResult } from '../protocol.ts'
import { editableRow, type RowDraft } from '../rows.ts'
import { ConnectionClosed, ConnectionStopping, RequestTimeout } from '../wires/process.ts'
import type { AgentWire } from '../wires/types.ts'
import type { CatalogueReads } from './catalogue-reads.ts'
import { accountName, type RuntimeContext } from './context.ts'
import { cancelledBeforeSend, message, steerUnknown } from './errors.ts'
import { digest } from './helpers.ts'
import type { LoadedRows } from './loaded-rows.ts'
import type { Requests } from './requests.ts'
import type { CommandReads } from './commands.ts'
import { assertPrompt } from './route-check.ts'
import { STEER_TIMEOUT_MS, type AcpState, type AcpTask, type Live, type PromptTurn, type Run, type Settled } from './types.ts'
import type { UpdateAppliers } from './update-appliers.ts'
import { promptAnswerTokens, promptErrorTokens } from './usage.ts'
import type { WritePump } from './write-pump.ts'

/** Attachment input is about to go to this process: its stderr is no longer logged, and its trace ends here. */
export function attachmentsReach(live: Live): void {
  live.receivedAttachments = true
  live.trace?.stop('attachments')
}

export async function awaitPromptTurn(state: PromptTurn): Promise<unknown> {
  for (;;) {
    const active = state.current
    let settled: Settled
    try {
      settled = { ok: true, value: await active }
    } catch (error) {
      settled = { ok: false, error }
    }
    if (state.handoff) await state.handoff
    if (state.current !== active) continue
    state.settled = true
    if (settled.ok) return settled.value
    throw settled.error
  }
}

/** What adding to a turn uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface TurnSteeringHost {
  readonly state: AcpState
  readonly runs: ReadonlyMap<string, Run>
  /** Prompts being recorded: a request identifier serves one of the two. */
  readonly inflight: ReadonlyMap<string, unknown>
  readonly writePump: Pick<WritePump, 'changeReceipt'>
  readonly rows: Pick<LoadedRows, 'using'>
  readonly catalogueReads: Pick<CatalogueReads, 'routedCapabilities'>
  readonly commandReads: Pick<CommandReads, 'actsInTurn' | 'assertSendable' | 'ownCommandThat' | 'waitsForTurn'>
  readonly updateAppliers: Pick<UpdateAppliers, 'settleSegment'>
  readonly requests: Pick<Requests, 'hasOpenInteraction'>
  now(): string
  ready(): Promise<void>
  task(id: string): AcpTask
  assertUsable(task: AcpTask): void
  assertNotChecking(sessionId: string): void
  touch(task: AcpTask, write?: 'soon' | 'progress', options?: { messagesUnchanged?: boolean; staticUnchanged?: boolean }): void
  mark(taskId: string, options?: { keepCaches?: boolean }): void
  notify(sessionId?: string): void
  flush(taskId?: string): Promise<void>
  runAccountName(run: Run): string
  onPromptResult(run: Run, request: Promise<unknown>, result: unknown): void
}

export function setDelivery(row: RowDraft, state: NonNullable<Message['steerDelivery']>): void {
  row.steerDelivery = state
  delete row.steerWaitsFor
}

export class TurnSteering {
  private readonly steering = new Map<string, { payloadHash: string; promise: Promise<SteerOutcome> }>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: TurnSteeringHost,
  ) {}

  async steerWithAttachments(
    sessionId: string,
    prompt: string,
    requestId: string,
    refs: AttachmentRef[],
    options?: QueuedSteerOptions | SteerOptions,
  ): Promise<SteerOutcome> {
    await this.host.ready()
    const attachments = checkedAttachments(refs)
    assertPrompt(prompt, requestId, attachments)
    const userText = harnessPromptSource({ method: 'steer', sessionId, requestId }, prompt)
    const key = digest(['steer', sessionId, requestId])
    if (options?.questionReply && attachments.length) throw new AppError(400, 'question-invalid', '请单独提交回答。')
    const input = options?.questionReply
      ? { prompt, questionReply: options.questionReply }
      : attachments.length
        ? { prompt, attachments }
        : prompt
    const queued = options && 'runId' in options ? options : undefined
    // Metadata may come back from storage in a different key order. Old text-only receipts hash the same JSON.
    const payloadHash = sha256Hex(canonicalJson(queued ? [input, queued.runId, queued.queuedAt] : input))
    const receipt = this.host.state.receipts[key]
    const pending = this.steering.get(key)
    if (receipt || pending) {
      if ((receipt ?? pending)!.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
      if (pending) return pending.promise
      if (receipt!.steer === 'injected' || receipt!.steer === 'prompt-required') {
        await this.host.flush(sessionId)
        if (receipt.steer === 'injected') {
          const row = this.host.task(sessionId).messages.findLast(item => item.steered && item.requestId === requestId)
          if (row?.steerDelivery === 'not-delivered')
            throw new AppError(409, 'steer-failed', '这条追加已被撤回或拒绝。若仍需要，请重新发送。')
          if (row?.steerDelivery === 'unknown') throw steerUnknown()
        }
        return receipt!.steer
      }
      throw steerUnknown()
    }
    const promptKey = digest(['prompt', sessionId, requestId])
    if (this.host.state.receipts[promptKey] || this.host.inflight.has(promptKey))
      throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同输入')
    const task = this.host.task(sessionId)
    this.host.assertUsable(task)
    this.host.assertNotChecking(sessionId)
    const run = this.host.runs.get(sessionId)
    const binding = run?.live && run.acpSessionId ? { live: run.live, acpSessionId: run.acpSessionId } : undefined
    // An answer is worded by Latch, so whatever it starts with is no command.
    if (!options?.questionReply) this.host.commandReads.assertSendable(prompt, task, binding)
    if (
      !run
      || !this.steerable(run)
      || (binding && !options?.questionReply && this.host.commandReads.waitsForTurn(binding, task, prompt))
      || (attachments.length && !run.live?.capabilities.steerAttachments)
      || (queued && run.id !== queued.runId)
      || (options?.questionReply && run.id !== options.questionReply.target)
    ) {
      // The caller now sends or queues the text as a turn; a retry must get that answer, not steer it into the turn.
      this.host.writePump.changeReceipt(key, { taskId: sessionId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      await this.host.flush(sessionId)
      return 'prompt-required'
    }
    const promise = this.steerOnce(run, key, payloadHash, prompt, requestId, attachments, userText, options).finally(() =>
      this.steering.delete(key),
    )
    this.steering.set(key, { payloadHash, promise })
    return promise
  }

  steerable(run: Run): boolean {
    return (
      run.sent
      && !run.authorizeConsultation
      && !run.cancelRequested
      && run.live?.initialized === true
      && run.live.capabilities.steer
      && !!run.acpSessionId
      && (!this.context.selection.profile?.promptSteer
        || (!run.promptTurn?.settled && !run.reactivePhase && !this.host.requests.hasOpenInteraction(run)))
    )
  }

  inputBlocks(run: Run, live: Live, prompt: string, attachments: AttachmentRef[]): Promise<unknown[]> {
    const task = this.host.state.tasks[run.taskId]
    const routed = task && this.host.catalogueReads.routedCapabilities(task, live)
    return promptBlocks(
      prompt,
      attachments,
      { ...live.capabilities, images: live.capabilities.images && routed?.vision !== false },
      this.context.options.readAttachment,
      this.context.options.attachmentPath
        && (ref => {
          if (run.cancelRequested) throw cancelledBeforeSend()
          const controller = (run.attachmentController ??= new AbortController())
          return this.context.options.attachmentPath!(ref, run.taskId, controller.signal)
        }),
    )
  }

  /** The Harness dropped the message a turn was to begin with, unread. */
  openerDropped(run: Run): void {
    const task = this.host.state.tasks[run.taskId]
    const index = task?.messages.findLastIndex(row => row.id === run.userMessageId) ?? -1
    if (!task || index < 0) return
    setDelivery(editableRow(task.messages, index), 'not-delivered')
    this.changed(task)
  }

  async moveToBackground(task: AcpTask, messageId: string): Promise<boolean> {
    const wire = this.host.runs.get(task.summary.id)?.live?.wire
    if (!wire?.moveToBackground || wire.stopping) return false
    const waits = task.messages.some(row => row.id === messageId && row.steerDelivery === 'pending' && row.steerWaitsFor === 'command')
    return waits && (await wire.moveToBackground())
  }

  /** The last turn was cut off with additions in it: whether the agent had read them stands in its own record. */
  lookUp(task: AcpTask, wire: AgentWire): void {
    const rows = task.messages.slice(task.messages.findLastIndex(opensTurn) + 1)
    const open = rows.filter(row => row.steered && row.steerDelivery === 'unknown')
    if (!wire.deliveries || !open.length) return
    wire
      .deliveries(open.map(({ id, createdAt }) => ({ id, at: createdAt ?? '' })))
      .then(found =>
        this.host.rows.using(task.summary.id, () => {
          if (!found.size || this.host.state.tasks[task.summary.id] !== task) return
          for (const [index, row] of task.messages.entries()) {
            const known = row.steerDelivery === 'unknown' && found.get(row.id)
            if (known) setDelivery(editableRow(task.messages, index), known)
          }
          this.changed(task)
        }),
      )
      .catch(() => {})
  }

  private changed(task: AcpTask): void {
    this.host.touch(task, 'soon', { staticUnchanged: true })
    this.host.mark(task.summary.id, { keepCaches: true })
    this.host.notify(task.summary.id)
  }

  private async steerOnce(
    run: Run,
    key: string,
    payloadHash: string,
    prompt: string,
    requestId: string,
    attachments: AttachmentRef[],
    userText?: string,
    options?: QueuedSteerOptions | SteerOptions,
  ): Promise<SteerOutcome> {
    const live = run.live!
    const queued = options && 'runId' in options ? options : undefined
    const wireText = options?.questionReply
      ? codexQuestionReply(this.context, this.host.task(run.taskId), options.questionReply, run.id, prompt, userText)
      : prompt
    this.host.writePump.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'sending' })
    await this.host.flush(run.taskId).catch((error: unknown) => {
      // Not recorded, so not sent: the same request may send it again.
      this.host.writePump.changeReceipt(key)
      throw error
    })
    let blocks: unknown[] | undefined
    try {
      blocks = await this.inputBlocks(run, live, wireText, attachments).catch((error: unknown) => {
        // A cancelled copy missed the turn, just like one that finished after the turn ended.
        if (run.cancelRequested && error instanceof AppError && error.code === 'cancelled-before-send') return undefined
        throw error
      })
      await options?.authorize?.()
      this.host.assertNotChecking(run.taskId)
    } catch (error) {
      this.host.writePump.changeReceipt(key)
      await this.host.flush(run.taskId)
      throw error
    }
    // Writing the receipt and rechecking the devices may outlast the turn the person saw.
    if (!blocks || this.host.runs.get(run.taskId) !== run || !this.steerable(run)) {
      this.host.writePump.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      await this.host.flush(run.taskId)
      return 'prompt-required'
    }
    let outcome = 'unknown'
    let added = false
    const steersSinceOutput = (run.steersSinceOutput ??= new Set())
    steersSinceOutput.add(requestId)
    const finishAuthority = options?.beforeSteer?.(run.id)
    const messageId = randomUUID()
    let rowIndex = -1
    let delivery: Message['steerDelivery']
    const steerDelivery = (status: NonNullable<Message['steerDelivery']>) => {
      if (delivery !== undefined && delivery !== 'pending') return
      delivery = status
      // For wires reporting a native receipt, later output from a different step is not evidence of consumption.
      steersSinceOutput.delete(requestId)
      if (!added || this.host.runs.get(run.taskId) !== run) return
      const task = this.host.state.tasks[run.taskId]
      if (!task) return
      if (task.messages[rowIndex]?.id !== messageId) return
      setDelivery(editableRow(task.messages, rowIndex), status)
      this.changed(task)
    }
    let forCommand = false
    const steerWaits = (waits: boolean) => {
      if (waits === forCommand) return
      forCommand = waits
      const task = this.host.state.tasks[run.taskId]
      if (delivery !== 'pending' || !added || this.host.runs.get(run.taskId) !== run || task?.messages[rowIndex]?.id !== messageId) return
      const row = editableRow(task.messages, rowIndex)
      if (waits) row.steerWaitsFor = 'command'
      else delete row.steerWaitsFor
      this.changed(task)
    }
    // The agent may stream its reply to the text right behind its answer, in the same read: the turn splits before it.
    const add = (result: unknown): void => {
      if (added || steerResult.safeParse(result).data?.outcome !== 'injected') return
      added = true
      if (this.host.commandReads.actsInTurn(live, prompt)) steersSinceOutput.delete(requestId)
      finishAuthority?.(true)
      const task = this.host.state.tasks[run.taskId]
      if (!task) return
      const active = this.host.runs.get(run.taskId) === run
      if (active && run.segment) this.host.updateAppliers.settleSegment(run, task, 'completed')
      if (!active && delivery === 'pending') delivery = 'unknown'
      rowIndex = task.messages.length
      task.messages.push({
        id: messageId,
        role: 'user',
        text: prompt,
        requestId,
        steered: true,
        ...(options?.questionReply ? { questionReplyTo: options.questionReply.messageId } : {}),
        ...(delivery ? { steerDelivery: delivery } : {}),
        ...(delivery === 'pending' && forCommand ? { steerWaitsFor: 'command' as const } : {}),
        ...(attachments.length ? { attachments } : {}),
        createdAt: this.host.now(),
        ...(queued ? { queuedAt: queued.queuedAt } : {}),
      })
      this.host.writePump.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'injected' })
      this.host.touch(task, 'soon', { staticUnchanged: true })
      this.host.mark(task.summary.id, { keepCaches: true })
    }
    // A refusal known only after the answer timed out: nothing reached the turn, so the same request may send it again.
    const refused = (): void => {
      if (added || this.host.state.receipts[key]?.steer !== 'sending') return
      this.host.writePump.changeReceipt(key)
      steersSinceOutput.delete(requestId)
      void this.host.flush(run.taskId).catch(() => {})
    }
    // The name the person gives with one is reported while it is carried out, and is theirs as with a turn that begins so.
    const names =
      !run.renames
      && !options?.questionReply
      && run.acpSessionId !== undefined
      && this.host.commandReads.ownCommandThat('renames', { live, acpSessionId: run.acpSessionId }, this.host.task(run.taskId), prompt)
    if (names) run.renames = true
    try {
      if (attachments.length) {
        run.sensitiveOutput = true
        attachmentsReach(live)
      }
      const timeoutMs = Math.min(this.context.limits.requestTimeoutMs, STEER_TIMEOUT_MS)
      const result = this.context.selection.profile?.promptSteer
        ? await this.steerPromptTurn(run, live, blocks, timeoutMs, add, refused, userText)
        : await live.wire.request(
            STEER_METHOD,
            {
              sessionId: run.acpSessionId,
              prompt: blocks,
              _meta: { steering: { idleBehavior: 'promptRequired' } },
            },
            timeoutMs,
            undefined,
            add,
            { userText: options?.questionReply ? undefined : userText, messageId, steerDelivery, steerWaits },
          )
      const answer = steerResult.safeParse(result)
      outcome = answer.success ? answer.data.outcome : 'unknown'
      if (outcome === 'injected') add(result)
    } catch (error) {
      // No answer, or the process went away: the agent may have taken it. The receipt stays `sending`.
      if (error instanceof RequestTimeout || error instanceof ConnectionClosed || error instanceof ConnectionStopping) throw steerUnknown()
      outcome = 'failed'
      this.context.limits.log(
        run.sensitiveOutput || run.attachments?.length
          ? `${this.context.agent.name} 没有接受追加，含附件的错误输出未写入日志。`
          : `${this.context.agent.name} 没有接受追加：${clip(this.context.redact(message(error)), 300)}`,
      )
    } finally {
      if (names) delete run.renames
      finishAuthority?.(added || outcome === 'unknown')
    }
    if (outcome === 'unknown') throw steerUnknown()
    if (outcome !== 'injected') {
      steersSinceOutput.delete(requestId)
      if (outcome === 'promptRequired')
        this.host.writePump.changeReceipt(key, { taskId: run.taskId, payloadHash, kind: 'steer', steer: 'prompt-required' })
      else this.host.writePump.changeReceipt(key)
    }
    await this.host.flush(run.taskId)
    this.host.notify(run.taskId)
    if (outcome === 'injected') return 'injected'
    if (outcome === 'promptRequired') return 'prompt-required'
    throw new AppError(
      409,
      'steer-failed',
      `${accountName(this.context, live.account)} 没有接受这条追加，内容没有发出；可以等本轮结束后再发送`,
    )
  }

  /**
   * Sends a concurrent `session/prompt` to steer an `agy acp` turn. When agy takes it, it answers the prior request with
   * `end_turn` and the turn's usage so far, then streams the reply to the addition for the new request, which owns the
   * rest of the turn. When it refuses (an interaction waits), the new request fails first and the prior one runs on.
   *
   * The turn splits on the wire's callback for the prior answer: the reply may follow it in the same read. A prior
   * request that ended on its own at that moment cannot be told apart; agy then runs the addition as a new turn of its
   * own, which still answers it within this Latch turn. After the steer timeout the handoff goes on, and what it shows
   * settles the receipt: `add` records the addition late, `refused` withdraws it.
   */
  private async steerPromptTurn(
    run: Run,
    live: Live,
    blocks: unknown[],
    timeoutMs: number,
    add: (result: unknown) => void,
    refused: () => void,
    userText?: string,
  ): Promise<unknown> {
    const state = run.promptTurn
    if (!state) return { outcome: 'promptRequired' }
    while (state.handoff) await state.handoff
    if (this.host.runs.get(run.taskId) !== run || !this.steerable(run) || state.settled) return { outcome: 'promptRequired' }
    let release!: () => void
    const handoff = new Promise<void>(resolve => {
      release = resolve
    })
    state.handoff = handoff
    const previous = state.current
    const injected = { outcome: 'injected' as const }
    let late = false
    let taken = false
    const take = (prior: Settled): void => {
      if (taken) return
      taken = true
      this.supersededEnd(run, prior)
      add(injected)
      if (!late) return
      void this.host.flush(run.taskId).catch(() => {})
      this.host.notify(run.taskId)
    }
    state.superseded = value => {
      state.superseded = undefined
      if (run.cancelRequested && promptResult.safeParse(value).data?.stopReason === 'cancelled') return
      take({ ok: true, value })
    }
    const next: Promise<unknown> = live.wire.request(
      'session/prompt',
      { sessionId: run.acpSessionId, prompt: blocks },
      undefined,
      undefined,
      result => this.host.onPromptResult(run, next, result),
      userText === undefined ? undefined : { userText },
    )
    const settle = (request: Promise<unknown>): Promise<Settled> =>
      request.then(
        value => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error }),
      )
    const transition = (async (): Promise<unknown> => {
      try {
        const first = await Promise.race([
          settle(previous).then(result => ({ ...result, next: false })),
          settle(next).then(result => ({ ...result, next: true })),
        ])
        if (first.next && !first.ok) {
          state.superseded = undefined
          if (late) refused()
          // agy ended the prior request in the same read as it refused the addition, which it does not do: say so.
          if (taken) run.notes.push(`${this.host.runAccountName(run)} 没有接受最后一条追加，它没有读到这条内容；需要的话请重新发送。`)
          throw first.error
        }
        const prior = first.next ? await settle(previous) : first
        state.superseded = undefined
        // The process went away: whether agy took the addition, nobody can say.
        if (!prior.ok && (prior.error instanceof ConnectionClosed || prior.error instanceof ConnectionStopping)) throw prior.error
        state.usage = addTurnTokens(state.usage, prior.ok ? promptAnswerTokens(this.context, prior.value) : promptErrorTokens(prior.error))
        const priorCancelled = run.cancelRequested && (!prior.ok || promptResult.safeParse(prior.value).data?.stopReason === 'cancelled')
        if (!priorCancelled) take(prior)
        state.current = next
        if (run.cancelRequested && run.acpSessionId) live.wire.notify('session/cancel', { sessionId: run.acpSessionId })
        if (priorCancelled && !taken) return { outcome: 'unknown' }
        return injected
      } finally {
        if (state.handoff === handoff) state.handoff = undefined
        release()
      }
    })()
    transition.catch(() => {})
    if (!timeoutMs) return transition
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        transition,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            late = true
            reject(new RequestTimeout(STEER_METHOD))
          }, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The request a steer superseded ended otherwise than by handing off (`end_turn`): it failed, or stopped for its own
   * reason. agy runs the addition all the same, so the turn goes on; the part that ended is marked failed and said why.
   */
  private supersededEnd(run: Run, prior: Settled): void {
    if (run.cancelRequested) return
    const stopReason = prior.ok ? promptResult.safeParse(prior.value).data?.stopReason : undefined
    if (stopReason === 'end_turn') return
    const task = this.host.state.tasks[run.taskId]
    if (task && this.host.runs.get(run.taskId) === run && run.segment) this.host.updateAppliers.settleSegment(run, task, 'failed')
    const hideOutput = run.sensitiveOutput || run.attachments?.length
    const said = (reason: string): string => `${this.host.runAccountName(run)} 接上追加之前的那段回复${reason}。`
    if (!prior.ok)
      run.notes.push(said(hideOutput ? '出错了，含附件的错误输出未显示' : `出错：${clip(this.context.redact(message(prior.error)), 300)}`))
    else if (stopReason === 'max_tokens') run.notes.push(said('达到模型输出长度上限，可能不完整'))
    else if (stopReason === 'refusal') run.notes.push(said('被模型拒绝继续处理'))
    else run.notes.push(said(`以 ${clip(this.context.redact(stopReason ?? '无效响应'), 64)} 结束`))
  }
}
