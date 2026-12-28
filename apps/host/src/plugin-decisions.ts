import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AgentQuestion } from '@latch-code/protocol'
import {
  AppError,
  type PluginDecisionHandler,
  type PluginDecisionOption,
  type PluginDecisionResult,
  type PluginDecisionSettledHandler,
  type PluginDecisionSettlement,
} from '@latch-code/sdk'
import { canonicalJson, containsSecret, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import type { AuditLog } from './audit.ts'
import type { ConversationDecider, OpenReplyEvent } from './plugin-replies.ts'

/** A question with more choices than this is answered in Latch. */
const MAX_OPTIONS = 6
const MAX_LABEL = 80
const MAX_LINE = 200
/** How long a plugin has to show one decision, or to hear that it settled. */
const PLUGIN_TIMEOUT_MS = 30_000
const RATE_WINDOW_MS = 60_000
/** Choices one plugin installation may report in a minute, whatever comes of them. */
const MAX_REPORTS_PER_WINDOW = 30
/** Choices the permitted person of one conversation may put to the Host in a minute. */
const MAX_CHOICES_PER_WINDOW = 6
/** Settled decisions kept so that a late choice is told why it was not taken. */
const MAX_SETTLED = 256
/** Questions remembered as considered; each leaves when it stops waiting. */
const MAX_SEEN = 512
const MAX_RATE_KEYS = 256

const hex = z.string().regex(/^[0-9a-f]{64}$/u)
const inputSchema = z.strictObject({
  decisionId: z.string().uuid(),
  optionId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
  sender: z.strictObject({ key: hex }),
  conversation: z.strictObject({ key: hex }),
})

type Refusal = Extract<PluginDecisionResult, { status: 'refused' }>['reason']
type Outcome = PluginDecisionSettlement['outcome']
interface DecisionLease {
  handler: PluginDecisionHandler
  settled?: PluginDecisionSettledHandler
  isCurrent(): boolean
  release(): void
}

export interface PluginDecisionsOptions {
  now?: () => number
  /** Whether any permission is on record. While none is, nothing here reads a session or calls a plugin. */
  anyDecider(): boolean
  /** Install identity of an active plugin; undefined when it is not active. */
  ownerKey(pluginId: string): string | undefined
  /** The questions of one session that wait for an answer or are being answered. */
  questions(sessionId: string): AgentQuestion[]
  /** Where a question that no longer waits ended. */
  questionState(questionId: string): 'pending' | 'answering' | 'answered' | 'closed' | undefined
  /** The request ID of the input that owns the tail of this session's transcript. */
  turn(sessionId: string): Promise<string | undefined>
  /** The newest outside event of this topic that still waits for its reply. */
  event(sessionId: string): OpenReplyEvent | undefined
  /** The permission that event's verified sender holds right now (`PluginReplies.decider`). */
  decider(sessionId: string, eventId: string): ConversationDecider | undefined
  senderOf(event: OpenReplyEvent, key: string): string
  /**
   * Everything else that must hold right now, or it throws: the topic still belongs to this Agent, plugin installation
   * and settings, nobody has spoken in it from Latch, and the device that gave the permission may still stand behind an
   * unattended turn of this Agent.
   */
  verify(sessionId: string, event: OpenReplyEvent, deviceId: string): void
  agentName(agentId: string): string
  acquire(pluginId: string, revision: string): DecisionLease
  /**
   * Answers as the device that gave the permission, through the path a person's answer takes. `authorize` runs at each
   * of that path's checks, `audit` before the answer is accepted and `accepted` once, as it is handed to the Agent.
   */
  answer(input: {
    sessionId: string
    questionId: string
    innerId: string
    optionId: string
    deviceId: string
    requestId: string
    authorize(): void
    audit(): Promise<void>
    accepted(): void
  }): Promise<void>
  /** `tolerant`: a failed write is noted and the caller goes on. Otherwise it throws and nothing is done. */
  audit(event: Parameters<AuditLog['append']>[0], tolerant?: true): Promise<unknown>
  /** Keeps the accepted choice on its turn for the timeline. */
  record(sessionId: string, eventId: string, decisionId: string, choice: string): Promise<void>
  log(text: string): void
}

interface Relay {
  decisionId: string
  /** The one request ID every attempt to answer this decision carries. */
  requestId: string
  sessionId: string
  questionId: string
  innerId: string
  event: OpenReplyEvent
  grant: ConversationDecider
  options: PluginDecisionOption[]
  state: 'offering' | 'shown' | 'settled'
  receipt?: string
  /** A choice made in the conversation is on its way through the answer path; how it ends is not known yet. */
  answering?: true
  accepted?: PluginDecisionOption
  outcome?: Outcome
}

const safe = (text: string) => !containsSecret(text) && redactKnownSecrets(text) === text
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1).replace(/\p{Surrogate}$/u, '') + '…' : flat
}
const plain = (text: string) => text.length > 0 && !/[\p{Surrogate}\p{Cc}\p{Cf}]/u.test(text)

/**
 * What of a question may leave for the conversation: one question, one choice among two to six, and no word of it
 * a secret. A dispatch review, several questions, several choices or an answer in the person's own words stay in Latch.
 */
function presentable(question: AgentQuestion): { innerId: string; lines: string[]; options: PluginDecisionOption[] } | undefined {
  const [only] = question.questions
  if (
    question.nonBlocking
    || question.dispatch
    || question.state !== 'pending'
    || question.questions.length !== 1
    || !only
    || only.multiple
  )
    return undefined
  if (only.options.length < 2 || only.options.length > MAX_OPTIONS) return undefined
  const words = [question.prompt, only.label, ...only.options.flatMap(option => [option.label, option.description ?? ''])]
  if (!words.every(safe)) return undefined
  const options = only.options.map(option => ({ id: option.id, label: oneLine(option.label, MAX_LABEL) }))
  const lines = [...new Set([oneLine(question.prompt, MAX_LINE), oneLine(only.label, MAX_LINE)])]
  if (![...lines, ...options.map(option => option.label)].every(plain)) return undefined
  return { innerId: only.id, lines, options }
}

/** Resolves undefined when the plugin throws or takes longer than its time. A late result is never used. */
async function within<T>(signal: AbortSignal, run: Promise<T>): Promise<T | undefined> {
  let stop!: () => void
  const aborted = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined)
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([run.catch(() => undefined), aborted])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

function refusalOf(error: unknown): Refusal {
  if (!(error instanceof AppError)) return 'unavailable'
  if (error.code === 'question-answered') return 'already-answered'
  if (error.code === 'question-closed' || error.code === 'question-not-found') return 'expired'
  if (error.code === 'plugin-decider-inactive') return 'not-allowed'
  return error.status < 500 ? 'confirm-in-latch' : 'unavailable'
}

/**
 * Shows an Agent's pending question in the outside conversation whose event started the turn, and takes the choice made
 * there, only while the owner's permission for that conversation and that verified sender holds. Everything is in
 * memory: after a restart no decision is known, every question is answered in Latch, and a late choice is refused.
 * There is no timer; each entry point returns at once while no permission is on record.
 */
export class PluginDecisions {
  private readonly relays = new Map<string, Relay>()
  /** Question ID to its session: put to a plugin once, or never fit to leave. */
  private readonly seen = new Map<string, string>()
  private readonly recent = new Map<string, number[]>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private closed = false

  constructor(private readonly options: PluginDecisionsOptions) {}

  /** A question of this session appeared, was answered or closed, or an outside event was bound to it. */
  touch(sessionId: string): void {
    if (this.closed || (!this.relays.size && !this.anyDecider())) return
    void this.serial(sessionId, () => this.reconcile(sessionId)).catch(() => this.options.log('对话里的提问暂未同步。'))
  }

  /** A permission, a reply setting or a plugin changed: a shown decision that lost its footing ends now. */
  sweep(): void {
    if (this.closed || !this.relays.size) return
    for (const relay of [...this.relays.values()]) {
      if (relay.state !== 'shown') continue
      void this.serial(relay.sessionId, async () => {
        if (relay.state === 'shown' && !this.holds(relay)) await this.settle(relay, 'expired')
      }).catch(() => undefined)
    }
  }

  /** A choice a plugin reports. Throws only for a plugin that is not active or an input that does not read. */
  async decide(pluginId: string, raw: unknown): Promise<PluginDecisionResult> {
    const owner = this.options.ownerKey(pluginId)
    if (!owner || this.closed) throw new AppError(409, 'plugin-disabled', '插件未启用。')
    const parsed = inputSchema.safeParse(raw)
    if (!parsed.success) throw new AppError(400, 'plugin-decision-input', '在对话里作出的选择无效。')
    const input = parsed.data
    // Beyond its allowance a plugin is answered without a record, so it cannot fill the log either.
    if (!this.take(`plugin/${pluginId}/${owner}`, MAX_REPORTS_PER_WINDOW)) return { status: 'refused', reason: 'rate-limited' }
    const relay = this.relays.get(input.decisionId)
    if (!relay || relay.event.pluginId !== pluginId || relay.event.ownerKey !== owner) return this.refuse(pluginId, 'expired')
    return this.serial(`decision/${relay.decisionId}`, async () => {
      const reason = await this.accept(relay, input)
      return reason ? this.refuse(pluginId, reason, relay) : { status: 'accepted' as const }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.queues.values()])
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private anyDecider(): boolean {
    try {
      return this.options.anyDecider()
    } catch {
      return false
    }
  }

  private take(key: string, max: number): boolean {
    const current = this.now()
    const kept = (this.recent.get(key) ?? []).filter(stamp => current - stamp < RATE_WINDOW_MS)
    const allowed = kept.length < max
    if (allowed) kept.push(current)
    this.recent.set(key, kept)
    if (this.recent.size > MAX_RATE_KEYS) {
      for (const [other, stamps] of this.recent) if (stamps.every(stamp => current - stamp >= RATE_WINDOW_MS)) this.recent.delete(other)
    }
    return allowed
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    const settled = next
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.queues.get(key) === settled) this.queues.delete(key)
      })
    this.queues.set(key, settled)
    return next
  }

  private waiting(relay: Relay): boolean {
    return this.options.questions(relay.sessionId).some(item => item.id === relay.questionId && item.state === 'pending')
  }

  /** Whether the permission this decision was shown under is the one in force, unchanged, and its time has not run out. */
  private holds(relay: Relay): boolean {
    if (this.now() >= Date.parse(relay.event.expiresAt)) return false
    const grant = this.options.decider(relay.sessionId, relay.event.id)
    return (
      grant !== undefined
      && grant.key === relay.grant.key
      && grant.revision === relay.grant.revision
      && grant.deviceId === relay.grant.deviceId
      && grant.sender === relay.grant.sender
      && grant.conversation === relay.grant.conversation
    )
  }

  private outcomeOf(relay: Relay): Outcome {
    if (relay.accepted) return 'answered-here'
    const state = this.options.questionState(relay.questionId)
    return state === 'answering' || state === 'answered' ? 'answered-in-latch' : 'closed'
  }

  private async reconcile(sessionId: string): Promise<void> {
    const pending = new Map(this.options.questions(sessionId).flatMap(item => (item.state === 'pending' ? [[item.id, item] as const] : [])))
    for (const relay of [...this.relays.values()]) {
      if (relay.sessionId !== sessionId || relay.state !== 'shown' || relay.answering || pending.has(relay.questionId)) continue
      await this.settle(relay, this.outcomeOf(relay))
    }
    for (const [questionId, owner] of this.seen) if (owner === sessionId && !pending.has(questionId)) this.seen.delete(questionId)
    if (!pending.size || this.closed || !this.anyDecider()) return
    for (const question of pending.values()) if (!this.seen.has(question.id)) await this.offer(sessionId, question)
  }

  private consider(questionId: string, sessionId: string): void {
    this.seen.set(questionId, sessionId)
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.keys().next().value!)
  }

  private async offer(sessionId: string, question: AgentQuestion): Promise<void> {
    const shown = presentable(question)
    if (!shown) {
      this.consider(question.id, sessionId)
      return
    }
    const event = this.options.event(sessionId)
    if (!event?.sender) return
    const grant = this.options.decider(sessionId, event.id)
    if (!grant || grant.sender !== event.sender) return
    // Only the turn this very event started: a question of an earlier or a later turn is not its sender's to answer.
    if ((await this.options.turn(sessionId)) !== event.turnRequestId) return
    const relay: Relay = {
      decisionId: randomUUID(),
      requestId: randomUUID(),
      sessionId,
      questionId: question.id,
      innerId: shown.innerId,
      event,
      grant,
      options: shown.options,
      state: 'offering',
    }
    // The transcript read waited: look again at everything it could have outlived.
    if (this.closed || !this.waiting(relay) || !this.holds(relay)) return
    let lease: DecisionLease
    try {
      this.options.verify(sessionId, event, grant.deviceId)
      lease = this.options.acquire(event.pluginId, event.pluginRevision)
    } catch {
      return
    }
    // From here the question has had its one chance to leave, whatever comes of it.
    this.consider(question.id, sessionId)
    const name = oneLine(redactKnownSecrets(this.options.agentName(event.agentId)), 40)
    const title = plain(name) ? `「${name}」有个问题需要你选` : '有个问题需要你选'
    try {
      await this.options.audit({
        action: 'plugin.decision.offered',
        actor: { listener: 'host' },
        target: event.pluginId,
        detail: {
          sessionId,
          pluginId: event.pluginId,
          questionId: question.id,
          scopeHash: grant.key,
          textHash: sha256Hex(canonicalJson({ title, lines: shown.lines, options: shown.options })),
        },
      })
    } catch {
      lease.release()
      return
    }
    this.relays.set(relay.decisionId, relay)
    const signal = AbortSignal.timeout(PLUGIN_TIMEOUT_MS)
    const authorize = () => {
      signal.throwIfAborted()
      if (this.closed || !lease.isCurrent() || !this.waiting(relay) || !this.holds(relay))
        throw new AppError(409, 'plugin-decision-unavailable', '这个提问已不能在对话里回答。')
      this.options.verify(sessionId, event, grant.deviceId)
    }
    // A plugin may outlive its deadline. Keep the lease until it settles; what it answers late is not used.
    const result = await within(
      signal,
      Promise.resolve()
        .then(() => {
          authorize()
          return lease.handler({
            decisionId: relay.decisionId,
            kind: 'question',
            target: { ...event.source.target },
            title,
            lines: [...shown.lines],
            options: shown.options.map(option => ({ ...option })),
            expiresAt: event.expiresAt,
            signal,
            authorize,
          })
        })
        .finally(lease.release),
    )
    const receipt = result?.status === 'shown' && typeof result.receipt === 'string' ? result.receipt : undefined
    if (!receipt || receipt.length > 256 || !plain(receipt) || !safe(receipt)) {
      // Nothing is known to be on screen, so there is nothing to answer and nothing to settle.
      this.relays.delete(relay.decisionId)
      return
    }
    relay.receipt = receipt
    relay.state = 'shown'
    if (!this.waiting(relay)) await this.settle(relay, this.outcomeOf(relay))
    else if (!this.holds(relay)) await this.settle(relay, 'expired')
  }

  /** Tells the plugin once, for whatever reason a shown decision stopped waiting. */
  private async settle(relay: Relay, outcome: Outcome): Promise<void> {
    if (relay.state !== 'shown' || !relay.receipt) return
    relay.state = 'settled'
    relay.outcome = outcome
    let kept = 0
    for (const other of [...this.relays.values()].reverse())
      if (other.state === 'settled' && ++kept > MAX_SETTLED) this.relays.delete(other.decisionId)
    let lease: DecisionLease
    try {
      lease = this.options.acquire(relay.event.pluginId, relay.event.pluginRevision)
    } catch {
      // Another generation of the plugin never showed this decision and is told nothing about it.
      return
    }
    const told = lease.settled
    if (!told) {
      lease.release()
      return
    }
    const signal = AbortSignal.timeout(PLUGIN_TIMEOUT_MS)
    const settlement: PluginDecisionSettlement = {
      decisionId: relay.decisionId,
      target: { ...relay.event.source.target },
      receipt: relay.receipt,
      outcome,
      ...(outcome === 'answered-here' && relay.accepted ? { option: { ...relay.accepted } } : {}),
      signal,
    }
    await within(
      signal,
      Promise.resolve()
        .then(() => told(settlement))
        .finally(lease.release),
    )
  }

  /** Undefined: the choice answered the question. Otherwise why it did not. Each check is in the order it is listed. */
  private async accept(relay: Relay, input: z.infer<typeof inputSchema>): Promise<Refusal | undefined> {
    // Made in the conversation the decision was shown in, by the person the permission names.
    if (input.conversation.key !== relay.grant.conversation) return 'not-allowed'
    if (this.options.senderOf(relay.event, input.sender.key) !== relay.grant.sender) return 'not-allowed'
    if (!this.take(`conversation/${relay.grant.key}`, MAX_CHOICES_PER_WINDOW)) return 'rate-limited'
    if (relay.state === 'settled') return relay.outcome === 'closed' || relay.outcome === 'expired' ? 'expired' : 'already-answered'
    if (relay.accepted) return 'already-answered'
    if (relay.state !== 'shown') return 'unavailable'
    let holds: boolean
    try {
      holds = this.holds(relay)
    } catch {
      return 'unavailable'
    }
    if (!holds) {
      const late = this.now() >= Date.parse(relay.event.expiresAt)
      await this.settle(relay, 'expired')
      return late ? 'expired' : 'not-allowed'
    }
    const option = relay.options.find(item => item.id === input.optionId)
    if (!option) return 'unknown-option'
    const question = this.options.questions(relay.sessionId).find(item => item.id === relay.questionId)
    if (question?.state !== 'pending') {
      const outcome = this.outcomeOf(relay)
      await this.settle(relay, outcome)
      return outcome === 'closed' ? 'expired' : 'already-answered'
    }
    // What waits now must still be what was shown: the same single question with the same choices.
    const current = presentable(question)
    if (!current || current.innerId !== relay.innerId || canonicalJson(current.options) !== canonicalJson(relay.options))
      return 'confirm-in-latch'
    const fresh = () => {
      if (this.closed) throw new AppError(503, 'host-closing', '运行节点正在关闭。')
      if (!this.holds(relay)) throw new AppError(403, 'plugin-decider-inactive', '这项许可已失效。')
      this.options.verify(relay.sessionId, relay.event, relay.grant.deviceId)
    }
    relay.answering = true
    try {
      fresh()
      if ((await this.options.turn(relay.sessionId)) !== relay.event.turnRequestId) return 'confirm-in-latch'
      await this.options.answer({
        sessionId: relay.sessionId,
        questionId: relay.questionId,
        innerId: relay.innerId,
        optionId: option.id,
        deviceId: relay.grant.deviceId,
        requestId: relay.requestId,
        authorize: fresh,
        audit: async () => {
          await this.options.audit({
            action: 'plugin.decision.accepted',
            actor: { listener: 'host' },
            target: relay.event.pluginId,
            detail: {
              sessionId: relay.sessionId,
              pluginId: relay.event.pluginId,
              questionId: relay.questionId,
              scopeHash: relay.grant.key,
              grantRevision: relay.grant.revision,
              deviceId: relay.grant.deviceId,
            },
          })
        },
        accepted: () => {
          relay.accepted = { ...option }
        },
      })
    } catch (error) {
      // Once handed to the Agent the answer stands, even where its durable result is confirmed only later.
      if (!relay.accepted) return refusalOf(error)
    } finally {
      delete relay.answering
      // Whatever the question did meanwhile was left for this moment: settle it now that the outcome is known.
      this.touch(relay.sessionId)
    }
    await this.options.record(relay.sessionId, relay.event.id, relay.decisionId, option.label).catch(() => undefined)
    return undefined
  }

  private async refuse(pluginId: string, reason: Refusal, relay?: Relay): Promise<PluginDecisionResult> {
    await this.options
      .audit(
        {
          action: 'plugin.decision.refused',
          actor: { listener: 'host' },
          target: pluginId,
          detail: { pluginId, reason, ...(relay ? { sessionId: relay.sessionId, questionId: relay.questionId } : {}) },
        },
        true,
      )
      .catch(() => undefined)
    return { status: 'refused', reason }
  }
}
