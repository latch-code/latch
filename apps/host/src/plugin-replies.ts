import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, containsSecret, redactKnownSecrets, sha256Hex, type AtomicWriteFs } from '@latch-code/core/node-kit'
import type { LarkConversationPreview, PluginReplySummary, PluginReplyView } from '@latch-code/protocol'
import { AppError, type PluginReplyResult, type PluginReplySource } from '@latch-code/sdk'
import { AgentJournal } from './agent-journal.ts'

const uuid = z.string().uuid()
const stamp = z.string().datetime()
const requestHash = z.string().regex(/^[0-9a-f]{64}$/u)
const digest = (value: unknown) => sha256Hex(canonicalJson(value))
const safeText = (text: string) => !containsSecret(text) && redactKnownSecrets(text) === text
const visible = (text: string) =>
  text.trim().length > 0 && !/[\p{Surrogate}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)
const line = z
  .string()
  .min(1)
  .max(256)
  .refine(text => visible(text) && !/[\n\t]/u.test(text))
const displayText = (value: string) => {
  const redacted = redactKnownSecrets(value)
  return containsSecret(redacted) ? '［已隐藏］' : redacted
}
const chat = z.strictObject({
  kind: z.enum(['private', 'group']),
  title: line.transform(displayText).optional(),
  sender: line.transform(displayText).optional(),
  body: z.string().min(1).max(2_000).refine(visible).transform(displayText),
  truncated: z.literal(true).optional(),
})
const source = z.strictObject({
  chat: chat.optional(),
  account: line,
  destination: line,
  message: z.string().min(1).max(500).refine(visible),
  receivedAt: stamp.optional(),
  conversation: z.strictObject({ key: requestHash, kind: z.enum(['private', 'group-mention']) }).optional(),
  target: z
    .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u), line)
    .refine(target => Object.keys(target).length > 0 && Object.keys(target).length <= 16),
})
const senderName = z
  .string()
  .min(1)
  .max(80)
  .refine(text => visible(text) && !/[\n\t]/u.test(text))
  .transform(displayText)
/** A reply source as a record keeps it: no sender key, and no check that depends on the secrets known right now. */
export const storedReplySourceSchema = source
/** What a plugin hands in. The sender's key is hashed before anything is stored; only `source` reaches a row. */
export const pluginReplySourceSchema = source
  .extend({ sender: z.strictObject({ key: requestHash, name: senderName.optional() }).optional() })
  .refine(
    value =>
      Object.entries(value.target).every(([key, text]) => safeText(key) && safeText(text))
      && [value.account, value.destination, value.message].every(safeText),
    '回复来源含有凭据。',
  )

/**
 * Retries may carry another bridge observation of the same original message. Keep the first binding's evidence. The
 * sender's name is presentation like `chat`; who sent it is identity.
 */
export function replySourceIdentity({ receivedAt: _receivedAt, chat: _chat, sender, ...identity }: PluginReplySource) {
  return sender ? { ...identity, sender: { key: sender.key } } : identity
}

/** A verified sender is kept only as this hash: which plugin installation saw them, on which account, under which key. */
const senderHash = (binding: Pick<Binding, 'pluginId' | 'ownerKey' | 'source'>, key: string) =>
  digest(['plugin-sender', binding.pluginId, binding.ownerKey, binding.source.account, key])
/** How many choices made in the conversation one turn keeps for the timeline. */
const MAX_DECIDED = 8

const text = z.string().min(1).max(4_000).refine(visible)
const replyFormat = z.enum(['text', 'markdown'])
export function validPluginReplyText(value: string): boolean {
  return text.safeParse(value).success && safeText(value)
}
const triggerReceipt = z.strictObject({ key: requestHash, thread: requestHash.optional() })
const rowSchema = z.strictObject({
  id: uuid,
  pluginId: line,
  ownerKey: line,
  pluginRevision: line,
  settingsRevision: requestHash.optional(),
  /** Only this live Host may send the newly accepted turn under this particular grant. */
  direct: z.strictObject({ epoch: uuid, revision: z.number().int().nonnegative() }).optional(),
  triggerHash: requestHash,
  promptHash: requestHash.optional(),
  agentId: line,
  turnRequestId: uuid,
  sessionId: line.optional(),
  continuedSessionId: line.optional(),
  /** Until the inbound journal has committed this accepted event. Older bindings lack these keys. */
  triggerReceipt: triggerReceipt.optional(),
  source,
  expiresAt: stamp,
  revision: z.number().int().positive(),
  status: z.enum(['available', 'draft', 'sending', 'unknown', 'sent', 'unavailable', 'rejected']),
  text: text.optional(),
  operationId: uuid.optional(),
  automatic: z.literal(true).optional(),
  receipt: line.optional(),
  format: replyFormat.optional(),
  requests: z.record(uuid, requestHash),
  /** The verified author of this event, as `senderHash` and a masked name. Absent: the plugin named none. */
  sender: z.strictObject({ hash: requestHash, name: line.optional() }).optional(),
  /** Choices the permitted person made in the conversation during this turn; the newest last. */
  decided: z
    .array(z.strictObject({ at: stamp, choice: line }))
    .max(MAX_DECIDED)
    .optional(),
})
type Row = z.infer<typeof rowSchema>
const MAX_ROWS = 512
const MAX_RETIRED = 4_096
const ruleSchema = z.strictObject({
  grantedAt: stamp.optional(),
  sessionId: line.optional(),
  revision: z.number().int().positive(),
  deviceId: line.optional(),
  deviceEpoch: uuid.optional(),
  requestId: uuid,
  requestHash,
})
/** Who may answer this Agent's questions in one conversation of one topic. Without `deviceId` it was taken back. */
const deciderSchema = ruleSchema.extend({ sender: requestHash, name: line.optional() })
const schema = z
  .strictObject({
    version: z.literal(1),
    rows: z.array(rowSchema).max(MAX_ROWS),
    /** No conversation, body or routing data survives removal. */
    retired: z.array(uuid).max(MAX_RETIRED),
    rules: z.record(requestHash, ruleSchema).default({}),
    /** Keyed like `rules`. Absent until the first permission is given, so an untouched file reads as before. */
    deciders: z.record(requestHash, deciderSchema).optional(),
    larkOverrides: z.record(requestHash, z.union([z.literal('review'), requestHash])).optional(),
  })
  .transform(saved => {
    if (saved.larkOverrides) return { ...saved, larkOverrides: saved.larkOverrides }
    // Older policy keys include the settings and executable revisions. Preserve the user's choice across an upgrade.
    const larkOverrides: Record<string, string> = {}
    for (const row of saved.rows) {
      const scope = conversationKey(row, row.sessionId)
      const chat = larkConversation(row)
      const rule = scope && saved.rules[scope]
      if (scope && chat && rule) {
        const prior = larkOverrides[chat]
        larkOverrides[chat] = rule.deviceId && (!prior || prior === scope) ? scope : 'review'
      }
    }
    return { ...saved, larkOverrides }
  })
type State = z.infer<typeof schema>

interface Binding {
  pluginId: string
  ownerKey: string
  pluginRevision: string
  settingsRevision?: string
  triggerHash: string
  /** Hash of the complete framed input, for recovering an accepted turn. */
  promptHash?: string
  agentId: string
  turnRequestId: string
  source: PluginReplySource
  expiresAt: string
}
interface Mutation {
  id: string
  sessionId: string
  requestId: string
  baseRevision: number
  deviceId?: string
}
interface ReplyPolicyMutation extends Mutation {
  deviceId: string
  mode: 'direct' | 'review'
}
interface DeciderMutation extends Mutation {
  deviceId: string
  mode: 'on' | 'off'
}
/** One accepted outside event as the decision relay reads it. `sender` is its verified author's hash. */
export interface OpenReplyEvent extends Binding {
  id: string
  sender?: string
}
/** The permission one turn's verified sender holds right now. `sender` is the hash a reported choice must match. */
export interface ConversationDecider {
  deviceId: string
  key: string
  revision: number
  sender: string
  conversation: string
}
export interface PluginReplyDelivery extends Binding {
  id: string
  sessionId: string
  operationId: string
  text: string
}
interface DecisionEffects {
  /** Rechecked under the journal lock, after audit, and immediately before dispatch. */
  authorize(): void
  beforeReject?(): Promise<void>
  beforeSend(binding: PluginReplyDelivery): Promise<void>
  send(binding: PluginReplyDelivery): Promise<PluginReplyResult>
}
const unavailable = () => new AppError(404, 'plugin-reply-not-found', '找不到这条原消息的回复。')
const conflict = () => new AppError(409, 'request-conflict', '同一个请求标识不能用于不同操作。')
const settled = () => new AppError(409, 'plugin-reply-settled', '这条回复已结束或正在发送，请查看原操作的结果。')
const ruleChanged = () => new AppError(409, 'plugin-reply-policy-changed', '回复方式已变化，请重新读取。')
const deciderChanged = () => new AppError(409, 'plugin-decider-changed', '这项许可已变化，请重新读取。')

type Conversation = Pick<Binding, 'pluginId' | 'ownerKey' | 'pluginRevision' | 'settingsRevision' | 'agentId' | 'source'>
export interface ReplyGrantTicket {
  key: string
  revision: number
  device?: { deviceId: string; deviceEpoch?: string }
}

type LarkDefaults = (binding: Conversation) => { since: number; deviceId: string; deviceEpoch?: string; ssh?: true } | undefined

/** Review follows the bot and platform chat across routing changes. A direct rule still belongs to its Agent and Latch topic. */
function larkConversation(binding: Conversation): string | undefined {
  const { conversation, target } = binding.source
  if (binding.pluginId !== 'lark' || !conversation || !target.app || !target.bot || !target.chat) return undefined
  return digest(['lark-chat', binding.ownerKey, target.app, target.bot, target.chat])
}

/** Group only confirmed platform identities. The private conversation key also binds the verified peer. */
function inboxConversationId(binding: Conversation): string | undefined {
  const scope = larkConversation(binding)
  const { conversation, chat } = binding.source
  if (!scope || !conversation) return undefined
  const direct = conversation.kind === 'private'
  if (chat && (chat.kind === 'private') !== direct) return undefined
  return digest(['lark-inbox', scope, binding.agentId, conversation.kind, direct ? conversation.key : null])
}

function conversationKey(binding: Conversation, sessionId: string | undefined): string | undefined {
  const { source, settingsRevision } = binding
  if (!sessionId || !source.conversation || !settingsRevision) return undefined
  return digest([
    binding.pluginId,
    binding.ownerKey,
    binding.pluginRevision,
    settingsRevision,
    binding.agentId,
    sessionId,
    source.conversation,
    source.account,
    source.destination,
  ])
}

function retire(state: State, ids: Set<string>, replacementKey?: string): void {
  for (const row of state.rows) {
    if (ids.has(row.id)) state.retired.push(row.turnRequestId)
  }
  state.rows = state.rows.filter(row => !ids.has(row.id))
  state.retired = state.retired.slice(-MAX_RETIRED)
  const remaining = new Set(state.rows.map(row => conversationKey(row, row.sessionId ?? row.continuedSessionId)))
  for (const key of Object.keys(state.rules)) if (key !== replacementKey && !remaining.has(key)) delete state.rules[key]
  dropDeciders(state, key => key !== replacementKey && !remaining.has(key))
}

function dropDeciders(state: State, gone: (key: string, rule: z.infer<typeof deciderSchema>) => boolean): void {
  if (!state.deciders) return
  for (const [key, rule] of Object.entries(state.deciders)) if (gone(key, rule)) delete state.deciders[key]
  if (!Object.keys(state.deciders).length) delete state.deciders
}

/** Each accepted event keeps its own destination and the permission in effect when it arrived. */
export class PluginReplies {
  private readonly epoch = randomUUID()
  private readonly active = new Set<string>()
  private closing = false

  private constructor(
    private readonly journal: AgentJournal<State>,
    private readonly changed: () => void,
    private readonly now: () => number,
    private readonly grantCurrent: (deviceId: string, epoch?: string, ssh?: true) => boolean,
    private readonly bindingCurrent: (binding: Conversation) => boolean,
    private readonly larkDefaults?: LarkDefaults,
    private readonly decisionsOffered: (binding: Conversation) => boolean = () => false,
  ) {}

  static async open(options: {
    dataDir: string
    changed?: () => void
    now?: () => number
    atomicFs?: AtomicWriteFs
    grantCurrent?: (deviceId: string, epoch?: string, ssh?: true) => boolean
    bindingCurrent?: (binding: Conversation) => boolean
    larkDefaults?: LarkDefaults
    /** Whether the plugin generation behind this binding can show a decision in its conversation. Absent: never. */
    decisionsOffered?: (binding: Conversation) => boolean
  }): Promise<PluginReplies> {
    const journal = await AgentJournal.open<State>(
      options.dataDir,
      'plugin-replies.json',
      schema,
      { version: 1, rows: [], retired: [], rules: {}, larkOverrides: {} },
      {
        directory: 'agents',
        retryMs: 1_000,
        ...(options.atomicFs ? { atomicFs: options.atomicFs } : {}),
      },
    )
    return new PluginReplies(
      journal,
      options.changed ?? (() => {}),
      options.now ?? Date.now,
      options.grantCurrent ?? (() => false),
      options.bindingCurrent ?? (() => true),
      options.larkDefaults,
      options.decisionsOffered,
    )
  }

  async close(): Promise<void> {
    this.closing = true
    // A platform write can outlive shutdown. Its committed intent remains unknown on reopen.
    await this.journal.close()
  }

  private readonly requireOpen = (): void => {
    if (this.closing) throw new AppError(503, 'host-closing', '运行节点正在关闭。')
  }

  private async recover(): Promise<void> {
    this.requireOpen()
    await this.journal.recover()
    this.requireOpen()
  }

  private grantingDevice(rule?: Pick<z.infer<typeof ruleSchema>, 'grantedAt' | 'deviceId' | 'deviceEpoch'>): string | undefined {
    return rule?.grantedAt && rule.deviceId && this.grantCurrent(rule.deviceId, rule.deviceEpoch) ? rule.deviceId : undefined
  }

  private manualDevice(state: Readonly<State>, binding: Conversation, key: string) {
    const chat = larkConversation(binding)
    const override = chat && state.larkOverrides[chat]
    return !override || override === key ? this.grantingDevice(state.rules[key]) : undefined
  }

  private defaultGrant(state: Readonly<State>, binding: Conversation, requireArrival: boolean) {
    const key = larkConversation(binding)
    if (!key || state.larkOverrides[key] || !binding.settingsRevision) return undefined
    const grant = this.larkDefaults?.(binding)
    if (!grant || !this.grantCurrent(grant.deviceId, grant.deviceEpoch, grant.ssh)) return undefined
    const received = Date.parse(binding.source.receivedAt ?? '')
    if (requireArrival && !(grant.since < received && received <= this.now())) return undefined
    return { key, revision: 0, device: { deviceId: grant.deviceId, deviceEpoch: grant.deviceEpoch } }
  }

  /** Freeze the rule before an inbound event waits for an earlier turn on its thread. */
  ticket(binding: Conversation, sessionId: string | undefined): ReplyGrantTicket | undefined {
    const key = conversationKey(binding, sessionId)
    return this.journal.read(state => {
      const rule = key ? state.rules[key] : undefined
      if (!key || !rule) return this.defaultGrant(state, binding, true)
      const received = Date.parse(binding.source.receivedAt ?? '')
      if (!rule.grantedAt || !this.manualDevice(state, binding, key) || !(Date.parse(rule.grantedAt) < received && received <= this.now()))
        return undefined
      return { key, revision: rule.revision }
    })
  }

  /** Keep the chosen thread across a crash between dispatch, attachment and the inbound receipt. */
  /** `heldSender`: the verified sender of an event that was held first, already hashed by `senderOf` when it arrived. */
  async bind(
    input: Binding,
    continuedSessionId?: string,
    receipt?: z.infer<typeof triggerReceipt>,
    ticket?: ReplyGrantTicket,
    heldSender?: { hash: string; name?: string },
  ): Promise<{ continueId?: string; attachedId?: string }> {
    const { expiresAt, ...identity } = structuredClone(input)
    const parsed = pluginReplySourceSchema.safeParse(identity.source)
    if (!parsed.success) throw new AppError(400, 'plugin-reply-source', '原消息来源无效。')
    const { sender: from, ...stored } = parsed.data
    identity.source = stored
    const sender = from
      ? { hash: senderHash(identity, from.key), ...(from.name ? { name: from.name } : {}) }
      : heldSender && { hash: heldSender.hash, ...(heldSender.name ? { name: heldSender.name } : {}) }
    await this.recover()
    return this.journal.change<{ continueId?: string; attachedId?: string }>(
      `bind:${identity.turnRequestId}`,
      digest({ ...identity, source: replySourceIdentity(identity.source), ...(sender ? { sender: sender.hash } : {}) }),
      state => {
        const prior = state.rows.find(row => row.turnRequestId === identity.turnRequestId)
        if (prior) {
          if (
            prior.pluginId !== identity.pluginId
            || prior.ownerKey !== identity.ownerKey
            || prior.pluginRevision !== identity.pluginRevision
            || prior.settingsRevision !== identity.settingsRevision
            || prior.triggerHash !== identity.triggerHash
            || (prior.promptHash !== undefined && prior.promptHash !== identity.promptHash)
            || prior.agentId !== identity.agentId
            || digest(replySourceIdentity(prior.source)) !== digest(replySourceIdentity(identity.source))
            || prior.sender?.hash !== sender?.hash
          )
            throw conflict()
          return { value: { continueId: prior.continuedSessionId, attachedId: prior.sessionId }, changed: false }
        }
        if (state.retired.includes(identity.turnRequestId)) throw settled()
        const key = conversationKey(input, continuedSessionId)
        if (state.rows.length >= MAX_ROWS) {
          const anchors = new Map<string, string>()
          for (const row of state.rows) {
            const topic = conversationKey(row, row.sessionId)
            if (topic && topic !== key && this.manualDevice(state, row, topic) && this.bindingCurrent(row)) anchors.set(topic, row.id)
          }
          const protectedIds = new Set(anchors.values())
          // Under pressure only retire records past their deadline with a known, settled outcome (or never approved).
          const old = state.rows.find(
            row =>
              !protectedIds.has(row.id) && Date.parse(row.expiresAt) <= this.now() && row.status !== 'sending' && row.status !== 'unknown',
          )
          if (!old) throw new AppError(409, 'plugin-replies-full', '原消息回复记录已满，请整理旧话题。')
          retire(state, new Set([old.id]), key)
        }
        const rule = key && state.rules[key]
        let direct: number | undefined
        if (rule && key && ticket?.key === key && ticket.revision === rule.revision && this.manualDevice(state, input, key)) {
          direct = rule.revision
        } else if (!rule && ticket?.device) {
          const grant = this.defaultGrant(state, input, true)
          if (
            grant
            && grant.key === ticket.key
            && grant.device.deviceId === ticket.device.deviceId
            && grant.device.deviceEpoch === ticket.device.deviceEpoch
          )
            direct = 0
        }
        state.rows.push({
          ...identity,
          ...(direct !== undefined ? { direct: { epoch: this.epoch, revision: direct } } : {}),
          ...(continuedSessionId ? { continuedSessionId } : {}),
          ...(receipt ? { triggerReceipt: receipt } : {}),
          ...(sender ? { sender } : {}),
          expiresAt,
          id: randomUUID(),
          status: 'available',
          revision: 1,
          requests: {},
        })
        return { value: { continueId: continuedSessionId } }
      },
      this.requireOpen,
    )
  }

  /** The Host checked the original history and confirmed that this pending input never reached the previous topic. */
  async releaseContinuation(turnRequestId: string, sessionId: string): Promise<void> {
    await this.recover()
    await this.journal.change(
      `release-continuation:${turnRequestId}`,
      digest(sessionId),
      state => {
        const row = state.rows.find(item => item.turnRequestId === turnRequestId)
        if (!row || row.sessionId || row.continuedSessionId !== sessionId) throw conflict()
        delete row.continuedSessionId
        // A manual grant belongs to the previous topic. The default belongs to the verified original platform message.
        if (row.direct?.revision !== 0) delete row.direct
        return { value: undefined }
      },
      this.requireOpen,
    )
  }

  hasPendingTriggerReceipts(): boolean {
    return this.journal.read(state => state.rows.some(row => row.triggerReceipt !== undefined))
  }

  pendingTriggerReceipts() {
    return this.journal.read(state =>
      state.rows
        .flatMap(row =>
          row.sessionId && row.triggerReceipt
            ? [
                {
                  turnRequestId: row.turnRequestId,
                  receiptKey: row.triggerReceipt.key,
                  threadKeyHash: row.triggerReceipt.thread,
                  payload: row.triggerHash,
                  agentId: row.agentId,
                  sessionId: row.sessionId,
                  created: !row.continuedSessionId,
                },
              ]
            : [],
        )
        .reverse(),
    )
  }

  async finishTriggerReceipt(turnRequestId: string): Promise<void> {
    await this.recover()
    await this.journal.change(
      `receipt:${turnRequestId}`,
      digest(turnRequestId),
      state => {
        const row = state.rows.find(item => item.turnRequestId === turnRequestId)
        if (!row?.triggerReceipt) return { value: undefined, changed: false }
        delete row.triggerReceipt
        return { value: undefined }
      },
      this.requireOpen,
    )
  }

  unattached(): { agentId: string; requestId: string; promptHash: string; continuedSessionId?: string }[] {
    return this.journal.read(state =>
      state.rows.flatMap(row =>
        !row.sessionId && row.promptHash && this.status(row) === 'available'
          ? [{ agentId: row.agentId, requestId: row.turnRequestId, promptHash: row.promptHash, continuedSessionId: row.continuedSessionId }]
          : [],
      ),
    )
  }

  /** Called only with the session that accepted this exact Host-generated request ID. */
  async attach(turnRequestId: string, sessionId: string): Promise<void> {
    await this.recover()
    await this.journal.change(
      `attach:${turnRequestId}`,
      digest(sessionId),
      state => {
        const row = state.rows.find(item => item.turnRequestId === turnRequestId)
        if (!row) return { value: undefined, changed: false }
        if ((row.sessionId && row.sessionId !== sessionId) || (row.continuedSessionId && row.continuedSessionId !== sessionId))
          throw conflict()
        if (row.sessionId) return { value: undefined, changed: false }
        row.sessionId = sessionId
        return { value: undefined, afterPublish: this.changed }
      },
      this.requireOpen,
    )
  }

  private status(row: Row): PluginReplyView['status'] {
    if (row.status === 'sending') return this.active.has(row.id) ? 'sending' : 'unknown'
    if ((row.status === 'available' || row.status === 'draft') && this.now() >= Date.parse(row.expiresAt)) return 'expired'
    return row.status
  }

  private summary(row: Row, sessionId: string): PluginReplySummary {
    const { id, turnRequestId, expiresAt, revision } = row
    return {
      id,
      sessionId,
      turnRequestId,
      expiresAt,
      revision,
      status: this.status(row),
      ...(row.pluginId === 'lark' ? { pluginId: row.pluginId } : {}),
      ...(row.automatic ? { automatic: true } : {}),
      destination: redactKnownSecrets(row.source.destination),
    }
  }

  /** What the reply setting of this conversation reads right now, for a turn yet to come. */
  private repliesDirectly(state: Readonly<State>, row: Row, key: string): boolean {
    return (state.rules[key] ? this.manualDevice(state, row, key) : this.defaultGrant(state, row, false)) !== undefined
  }

  private view(state: State, row: Row, sessionId: string): PluginReplyView {
    const key = conversationKey(row, sessionId)
    const rule = key ? state.rules[key] : undefined
    const current = key && this.bindingCurrent(row)
    const decider = key ? state.deciders?.[key] : undefined
    return {
      ...this.summary(row, sessionId),
      pluginId: row.pluginId,
      account: redactKnownSecrets(row.source.account),
      message: redactKnownSecrets(row.source.message),
      ...(row.source.chat
        ? {
            chat: {
              ...row.source.chat,
              ...(row.source.chat.title ? { title: displayText(row.source.chat.title) } : {}),
              ...(row.source.chat.sender ? { sender: displayText(row.source.chat.sender) } : {}),
              body: displayText(row.source.chat.body),
            },
          }
        : {}),
      ...(current && row.source.conversation
        ? {
            policy: {
              mode: this.repliesDirectly(state, row, key) ? ('direct' as const) : ('review' as const),
              revision: rule?.revision ?? 0,
              audience: row.source.conversation.kind,
            },
          }
        : {}),
      ...(current && row.source.conversation && row.sender && this.decisionsOffered(row)
        ? {
            decider: {
              ...(row.sender.name ? { name: displayText(row.sender.name) } : {}),
              granted: decider?.sender === row.sender.hash && this.grantingDevice(decider) !== undefined,
              revision: decider?.revision ?? 0,
            },
          }
        : {}),
      ...(row.decided?.length
        ? {
            decided: row.decided.map(item => ({
              at: item.at,
              choice: displayText(item.choice),
              ...(row.sender?.name ? { by: displayText(row.sender.name) } : {}),
            })),
          }
        : {}),
      ...(row.text !== undefined ? { text: redactKnownSecrets(row.text) } : {}),
      ...(row.receipt !== undefined ? { receipt: redactKnownSecrets(row.receipt) } : {}),
      ...(row.status === 'sent' && row.receipt && row.format ? { format: row.format } : {}),
    }
  }

  conversations(latest: ReadonlyMap<string, string>, visible: (session: string, owner: string) => boolean): LarkConversationPreview[] {
    return this.journal.read(state => {
      const seen = new Set<string>()
      const previews: LarkConversationPreview[] = []
      const unknown = new Map<string, number>()
      for (const row of state.rows) {
        if (row.sessionId && row.pluginId === 'lark' && this.status(row) === 'unknown') {
          unknown.set(row.sessionId, (unknown.get(row.sessionId) ?? 0) + 1)
        }
      }
      for (let i = state.rows.length - 1; i >= 0; i--) {
        const row = state.rows[i]!
        const sessionId = row.sessionId
        if (
          !sessionId
          || row.pluginId !== 'lark'
          || latest.get(sessionId) !== row.triggerHash
          || seen.has(sessionId)
          || !visible(sessionId, row.agentId)
        )
          continue
        seen.add(sessionId)
        const { chat } = row.source
        const kind = chat?.kind ?? (row.source.conversation?.kind === 'group-mention' ? 'group' : row.source.conversation?.kind)
        const status = this.status(row)
        const outgoing = status === 'sent' && !!row.text
        const body = displayText(outgoing ? row.text! : (chat?.body ?? row.source.message))
          .replace(/\s+/gu, ' ')
          .trim()
        const preview = body.length > 100 ? body.slice(0, 99).replace(/\p{Surrogate}$/u, '') + '…' : body
        const conversationId = inboxConversationId(row)
        const unknownCount = unknown.get(sessionId)
        previews.push({
          sessionId,
          ...(conversationId ? { conversationId } : {}),
          ...(unknownCount ? { unknownCount } : {}),
          ...(kind ? { kind } : {}),
          ...(chat?.title ? { title: displayText(chat.title) } : {}),
          ...(chat?.sender ? { sender: displayText(chat.sender) } : {}),
          preview,
          outgoing,
          status,
        })
      }
      return previews
    })
  }

  summaries(sessionId: string): PluginReplySummary[] {
    return this.journal.read(state =>
      state.rows
        .filter(row => row.sessionId === sessionId)
        .reverse()
        .map(row => this.summary(row, sessionId)),
    )
  }

  get(sessionId: string, id: string): PluginReplyView {
    return this.journal.read(state => {
      const row = state.rows.find(item => item.id === id && item.sessionId === sessionId)
      if (!row) throw unavailable()
      return this.view(state, row, sessionId)
    })
  }

  private policyChange(state: State, input: ReplyPolicyMutation) {
    const row = state.rows.find(item => item.id === input.id && item.sessionId === input.sessionId)
    const key = row && conversationKey(row, row.sessionId)
    if (!row || !key) throw unavailable()
    const rule = state.rules[key]
    const hash = digest(['policy', input])
    if (rule?.requestId === input.requestId) {
      if (rule.requestHash !== hash) throw conflict()
      return { row, key, hash, changed: false }
    } else if ((rule?.revision ?? 0) !== input.baseRevision) throw ruleChanged()
    const chat = larkConversation(row)
    const direct = rule ? this.manualDevice(state, row, key) : this.defaultGrant(state, row, false)
    // A blocked grant can still be explicitly set to review before a device or connector becomes available again.
    const rememberReview = !!(chat && state.larkOverrides[chat] !== 'review' && this.larkDefaults?.(row))
    return { row, key, hash, changed: input.mode === 'direct' ? !direct : !!rule?.deviceId || rememberReview }
  }

  policyPlan(input: ReplyPolicyMutation) {
    return this.journal.read(state => {
      const { row, key, changed } = this.policyChange(state, input)
      const { agentId, pluginId, ownerKey, pluginRevision, settingsRevision, source } = row
      return { binding: { agentId, pluginId, ownerKey, pluginRevision, settingsRevision, source }, key, changed }
    })
  }

  async setPolicy(
    input: ReplyPolicyMutation,
    authorize: () => void,
    audit: (key: string) => Promise<void>,
    deviceEpoch?: string,
  ): Promise<PluginReplyView> {
    await this.recover()
    await this.journal.change(
      'policy:' + input.requestId,
      digest(input),
      async state => {
        const { row, key, hash, changed } = this.policyChange(state, input)
        if (!changed) return { value: undefined, changed: false }
        await audit(key)
        const manual = larkConversation(row)
        if (manual) state.larkOverrides[manual] = input.mode === 'direct' ? key : 'review'
        state.rules[key] = {
          sessionId: input.sessionId,
          revision: input.baseRevision + 1,
          requestId: input.requestId,
          requestHash: hash,
          ...(input.mode === 'direct' ? { deviceId: input.deviceId, deviceEpoch, grantedAt: new Date(this.now()).toISOString() } : {}),
        }
        return { value: undefined, afterPublish: this.changed }
      },
      () => {
        this.requireOpen()
        authorize()
      },
    )
    return this.get(input.sessionId, input.id)
  }

  /** Re-read the granting device each time, including at the plugin's final platform write. */
  directDevice(sessionId: string, id: string): string | undefined {
    return this.journal.read(state => {
      const row = state.rows.find(item => item.id === id && item.sessionId === sessionId)
      if (row?.direct?.epoch !== this.epoch) return undefined
      if (row.direct.revision === 0) return this.defaultGrant(state, row, true)?.device.deviceId
      const key = conversationKey(row, sessionId)
      const rule = key && state.rules[key]
      return key && rule && rule.revision === row.direct.revision ? this.manualDevice(state, row, key) : undefined
    })
  }

  private deciderChange(state: State, input: DeciderMutation) {
    const row = state.rows.find(item => item.id === input.id && item.sessionId === input.sessionId)
    const key = row && conversationKey(row, row.sessionId)
    if (!row || !key || !row.sender) throw unavailable()
    const rule = state.deciders?.[key]
    const hash = digest(['decider', input])
    if (rule?.requestId === input.requestId) {
      if (rule.requestHash !== hash) throw conflict()
      return { row, sender: row.sender, key, hash, changed: false }
    } else if ((rule?.revision ?? 0) !== input.baseRevision) throw deciderChanged()
    const granted = rule?.sender === row.sender.hash && this.grantingDevice(rule) !== undefined
    // Taking it back ends whoever holds it in this conversation, also a person another device named.
    return { row, sender: row.sender, key, hash, changed: input.mode === 'on' ? !granted : !!rule?.deviceId }
  }

  deciderPlan(input: DeciderMutation) {
    return this.journal.read(state => {
      const { row, sender, key, changed } = this.deciderChange(state, input)
      const { agentId, pluginId, ownerKey, pluginRevision, settingsRevision, source } = row
      return {
        binding: { agentId, pluginId, ownerKey, pluginRevision, settingsRevision, source },
        key,
        changed,
        senderHash: sender.hash,
        ...(sender.name ? { senderName: displayText(sender.name) } : {}),
        // Whatever the Agent asks there is its own wording, so the conversation must already take its replies unreviewed.
        direct: this.repliesDirectly(state, row, key),
      }
    })
  }

  /** One verified sender per conversation of a topic: naming another replaces the first. */
  async setDecider(
    input: DeciderMutation,
    authorize: () => void,
    audit: (key: string, senderHash: string) => Promise<void>,
    deviceEpoch?: string,
  ): Promise<PluginReplyView> {
    await this.recover()
    await this.journal.change(
      'decider:' + input.requestId,
      digest(input),
      async state => {
        const { sender, key, hash, changed } = this.deciderChange(state, input)
        if (!changed) return { value: undefined, changed: false }
        await audit(key, sender.hash)
        state.deciders = {
          ...state.deciders,
          [key]: {
            sender: sender.hash,
            ...(sender.name ? { name: sender.name } : {}),
            sessionId: input.sessionId,
            revision: input.baseRevision + 1,
            requestId: input.requestId,
            requestHash: hash,
            ...(input.mode === 'on' ? { deviceId: input.deviceId, deviceEpoch, grantedAt: new Date(this.now()).toISOString() } : {}),
          },
        }
        return { value: undefined, afterPublish: this.changed }
      },
      () => {
        this.requireOpen()
        authorize()
      },
    )
    return this.get(input.sessionId, input.id)
  }

  /** Whether any permission is on record at all: the whole decision relay stays asleep until one is. */
  hasDeciders(): boolean {
    return this.journal.read(state => Object.values(state.deciders ?? {}).some(rule => rule.deviceId !== undefined))
  }

  /**
   * The permission the verified sender of this turn's event holds, re-read each time: given for this very conversation
   * of this topic before the event arrived, by a device that still may, to a plugin and settings that have not changed,
   * and only while the conversation still takes this turn's replies unreviewed.
   */
  decider(sessionId: string, id: string): ConversationDecider | undefined {
    return this.journal.read(state => {
      const row = state.rows.find(item => item.id === id && item.sessionId === sessionId)
      const key = row && conversationKey(row, sessionId)
      const rule = key ? state.deciders?.[key] : undefined
      const deviceId = this.grantingDevice(rule)
      const received = Date.parse(row?.source.receivedAt ?? '')
      if (
        !row?.sender
        || !row.source.conversation
        || !key
        || !rule?.grantedAt
        || !deviceId
        || rule.sender !== row.sender.hash
        || !(Date.parse(rule.grantedAt) < received && received <= this.now())
        || this.now() >= Date.parse(row.expiresAt)
        || !this.bindingCurrent(row)
        || !this.decisionsOffered(row)
        || this.directDevice(sessionId, id) === undefined
      )
        return undefined
      return { deviceId, key, revision: rule.revision, sender: row.sender.hash, conversation: row.source.conversation.key }
    })
  }

  /** The newest event of a topic that still waits for its answer: the turn a pending question can belong to. */
  latestOpen(sessionId: string): OpenReplyEvent | undefined {
    return this.openTurns(sessionId).at(-1)
  }

  /** Every outside event of a topic that still waits for its reply, oldest first. */
  openTurns(sessionId: string): OpenReplyEvent[] {
    return this.journal.read(state =>
      state.rows.flatMap(row => {
        if (row.sessionId !== sessionId || this.status(row) !== 'available') return []
        const { id, pluginId, ownerKey, pluginRevision, settingsRevision, triggerHash, agentId, turnRequestId, source, expiresAt } = row
        return [
          {
            id,
            pluginId,
            ownerKey,
            pluginRevision,
            settingsRevision,
            triggerHash,
            agentId,
            turnRequestId,
            source,
            expiresAt,
            ...(row.sender ? { sender: row.sender.hash } : {}),
          },
        ]
      }),
    )
  }

  /** Current reply state of one bound outside event, for turn-feedback reconciliation. */
  replyState(sessionId: string, id: string): { status: PluginReplyView['status']; receipt?: string } | undefined {
    return this.journal.read(state => {
      const row = state.rows.find(item => item.id === id && item.sessionId === sessionId)
      if (!row) return undefined
      return { status: this.status(row), ...(row.receipt ? { receipt: redactKnownSecrets(row.receipt) } : {}) }
    })
  }

  /** What a reported sender key hashes to for this plugin installation and account. */
  senderOf(binding: Pick<Binding, 'pluginId' | 'ownerKey' | 'source'>, key: string): string {
    return senderHash(binding, key)
  }

  /** Remembered on the turn so the timeline can say where its question was answered. */
  async recordDecision(sessionId: string, id: string, decisionId: string, choice: string): Promise<void> {
    const shown = displayText(choice)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 80)
      .replace(/\p{Surrogate}$/u, '')
    await this.recover()
    await this.journal.change(
      `decided:${decisionId}`,
      digest([sessionId, id, shown]),
      state => {
        const row = state.rows.find(item => item.id === id && item.sessionId === sessionId)
        if (!row || !line.safeParse(shown).success) return { value: undefined, changed: false }
        row.decided = [...(row.decided ?? []), { at: new Date(this.now()).toISOString(), choice: shown }].slice(-MAX_DECIDED)
        return { value: undefined, afterPublish: this.changed }
      },
      this.requireOpen,
    )
  }

  list(sessionId: string): PluginReplyView[] {
    return this.journal.read(state =>
      state.rows
        .filter(row => row.sessionId === sessionId)
        .reverse()
        .map(row => this.view(state, row, sessionId)),
    )
  }

  attention(): Array<{ agentId: string; sessionId: string; turnRequestId: string; id: string; revision: number }> {
    return this.journal.read(state =>
      state.rows.flatMap(row =>
        row.sessionId && this.status(row) === 'draft'
          ? [{ agentId: row.agentId, sessionId: row.sessionId, turnRequestId: row.turnRequestId, id: row.id, revision: row.revision }]
          : [],
      ),
    )
  }

  sessionIds(): string[] {
    return this.journal.read(state => [
      ...new Set(state.rows.flatMap(row => (row.sessionId && this.status(row) === 'available' ? [row.sessionId] : []))),
    ])
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.recover()
    await this.journal.change(
      `remove:${sessionId}`,
      digest(sessionId),
      state => {
        const ids = new Set(
          state.rows.filter(row => row.sessionId === sessionId || row.continuedSessionId === sessionId).map(row => row.id),
        )
        const rules = Object.entries(state.rules).filter(([, rule]) => rule.sessionId === sessionId)
        const deciders = Object.values(state.deciders ?? {}).some(rule => rule.sessionId === sessionId)
        if (!ids.size && !rules.length && !deciders) return { value: undefined, changed: false }
        for (const [key] of rules) delete state.rules[key]
        dropDeciders(state, (_key, rule) => rule.sessionId === sessionId)
        retire(state, ids)
        return { value: undefined, afterPublish: this.changed }
      },
      this.requireOpen,
    )
  }

  private checkMutation(state: State, input: Mutation, hash: string): { row: Row; replay: boolean } {
    const row = state.rows.find(item => item.id === input.id && item.sessionId === input.sessionId)
    if (!row) throw unavailable()
    uuid.parse(input.requestId)
    if (Object.hasOwn(row.requests, input.requestId)) {
      if (row.requests[input.requestId] !== hash) throw conflict()
      return { row, replay: true }
    }
    const status = this.status(row)
    if (status === 'expired') throw new AppError(409, 'plugin-reply-expired', '回复已过期。')
    if (status !== 'available' && status !== 'draft') throw settled()
    if (row.revision !== input.baseRevision) throw new AppError(409, 'plugin-reply-changed', '回复草稿已修改，请重新查看。')
    return { row, replay: false }
  }

  private remember(row: Row, requestId: string, hash: string): void {
    row.requests[requestId] = hash
    // A retried older edit still carries its stale base revision.
    const ids = Object.keys(row.requests)
    if (ids.length > 32) delete row.requests[ids[0]!]
    row.revision++
  }

  async saveDraft(input: Mutation & { text: string }, authorize: () => void, beforeSave?: () => Promise<void>): Promise<PluginReplyView> {
    if (!validPluginReplyText(input.text))
      throw new AppError(422, 'plugin-reply-text', '请填写不含凭据或不可见控制字符的回复正文，最多 4000 字。')
    const hash = digest(['draft', input])
    await this.recover()
    return this.journal.change(
      input.requestId,
      hash,
      async state => {
        const { row, replay } = this.checkMutation(state, input, hash)
        if (!replay) {
          await beforeSave?.()
          row.text = input.text
          row.status = 'draft'
          this.remember(row, input.requestId, hash)
        }
        return { value: this.view(state, row, input.sessionId), changed: !replay, afterPublish: this.changed }
      },
      () => {
        this.requireOpen()
        authorize()
      },
    )
  }

  async decide(
    input: Mutation & ({ decision: 'allow' | 'reject' } | { decision: 'direct'; text: string }),
    effects: DecisionEffects,
  ): Promise<PluginReplyView> {
    const hash = digest(['decide', input])
    const authorize = () => {
      this.requireOpen()
      effects.authorize()
    }
    // Finish an ambiguous storage write before claiming a send. Recovery alone must never start plugin code.
    await this.recover()
    const delivery = await this.journal.change<PluginReplyDelivery | undefined>(
      input.requestId,
      hash,
      async state => {
        const { row, replay } = this.checkMutation(state, input, hash)
        if (replay) return { value: undefined, changed: false }
        if (input.decision === 'reject') {
          await effects.beforeReject?.()
          row.status = 'rejected'
          this.remember(row, input.requestId, hash)
          return { value: undefined, afterPublish: this.changed }
        }
        const direct = input.decision === 'direct'
        if (direct && (row.status !== 'available' || !this.directDevice(input.sessionId, row.id))) throw ruleChanged()
        const body = direct ? input.text : row.text
        if ((!direct && row.status !== 'draft') || !body || !validPluginReplyText(body))
          throw new AppError(409, 'plugin-reply-no-draft', '请先保存并核对回复草稿。')
        if (!pluginReplySourceSchema.safeParse(row.source).success) throw new AppError(409, 'plugin-reply-source', '原消息来源已不可用。')
        const binding: PluginReplyDelivery = {
          id: row.id,
          pluginId: row.pluginId,
          ownerKey: row.ownerKey,
          pluginRevision: row.pluginRevision,
          settingsRevision: row.settingsRevision,
          triggerHash: row.triggerHash,
          agentId: row.agentId,
          turnRequestId: row.turnRequestId,
          sessionId: input.sessionId,
          source: structuredClone(row.source),
          operationId: randomUUID(),
          text: body,
          expiresAt: row.expiresAt,
        }
        await effects.beforeSend(structuredClone(binding))
        if (this.now() >= Date.parse(row.expiresAt)) throw new AppError(409, 'plugin-reply-expired', '回复已过期。')
        row.status = 'sending'
        row.text = body
        if (direct) row.automatic = true
        row.operationId = binding.operationId
        this.remember(row, input.requestId, hash)
        return { value: binding }
      },
      authorize,
    )
    if (delivery) await this.dispatch(delivery, effects, input.decision === 'direct')
    authorize()
    return this.get(input.sessionId, input.id)
  }

  private async dispatch(binding: PluginReplyDelivery, effects: DecisionEffects, direct: boolean): Promise<void> {
    // In memory only: after a crash a durable 'sending' must be shown as unknown and never redispatched.
    this.active.add(binding.id)
    try {
      if (this.closing) return
      this.changed()
      let result: PluginReplyResult
      if (
        this.now() >= Date.parse(binding.expiresAt)
        || !safeText(binding.text)
        || !pluginReplySourceSchema.safeParse(binding.source).success
      )
        result = { status: 'unavailable' }
      else {
        try {
          effects.authorize()
          result = await effects.send(structuredClone(binding))
        } catch {
          result = { status: 'unknown' }
        }
      }
      const receipt =
        result?.status === 'sent' && line.safeParse(result.receipt).success && safeText(result.receipt) ? result.receipt : undefined
      const status = receipt ? 'sent' : result?.status === 'unavailable' ? 'unavailable' : 'unknown'
      const format = receipt && result.status === 'sent' ? replyFormat.safeParse(result.format).data : undefined
      if (this.closing) return
      await this.journal.recover()
      if (this.closing) return
      await this.journal.change(`result:${binding.operationId}`, digest([status, receipt ?? null, format ?? null]), state => {
        const row = state.rows.find(item => item.id === binding.id && item.operationId === binding.operationId)
        // Deleting a session during a send removes its private copy. A late answer cannot recreate it.
        if (!row || row.status !== 'sending') return { value: undefined, changed: false }
        row.status = direct && status === 'unavailable' && !this.directDevice(binding.sessionId, row.id) ? 'draft' : status
        if (row.status === 'draft') delete row.automatic
        if (receipt) row.receipt = receipt
        if (format) row.format = format
        row.revision++
        return { value: undefined, afterPublish: this.changed }
      })
    } finally {
      this.active.delete(binding.id)
    }
  }
}
