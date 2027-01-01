import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import {
  AGENT_ROOM_LIMITS,
  ROOM_NO_REPLY_TEXT as NO_REPLY_TEXT,
  type AgentRoomMessage,
  type AgentRoomPlan,
  type AgentRoomQuestionControl,
  type AgentRoomSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'

/** How long a batch waits for another computer that cannot be reached, or for the text of a reply that ended there. */
export const REMOTE_WAIT_MS = 10 * 60_000
const NO_REPLY_RE = /^\s*(?:\*\*|`)?\s*\[\[\s*LATCH_NO_REPLY\s*\]\]\s*(?:\*\*|`)?\s*[。.]?\s*$/iu

export type RoomTurnKind = 'direct' | 'call' | 'gather' | 'return'

export interface RoomQueuedTurn {
  agentId: string
  triggerMessageId: string
  relayDepth: number
  /** Only a stop line offers it. Its batch waits for it, but it has not begun and uses nothing. */
  held?: true
}

/** What the rules read of a stored message beyond what clients see. */
type RoomCollaborationMessage = AgentRoomMessage & {
  remoteDispatch?: { syncReply: boolean; workspaceId?: string | undefined } | undefined
  replySyncPending?: true | undefined
}

type RoomMessageIndex = ReadonlyMap<string, RoomCollaborationMessage>

export interface NextRoomStepOptions {
  /** Outward `call` batches one post may start before the person is asked (`room.relayLimit`). */
  limit?: number
  /** The person pressed 「继续」 for this step: neither the limit nor their later message holds it. */
  resumed?: boolean
  /** What this reply hands over was decided before and waits for its member alone, whoever asked beside it is asked again. */
  callDecided?: boolean
  /** Turns that wait for a busy member (`deferredPosts` / `deferredRelays`), and those a stop line still offers. */
  queue?: readonly RoomQueuedTurn[]
  /** Current members in room order. Omitted means everyone named in `messages` is still here. */
  members?: readonly string[]
  /** Whether that member can answer on this computer (defaults to `!msg.remote`). */
  isLocalMember?: (agentId: string) => boolean
  /** Whether a reply may hand work to a member at all. One it may not reach counts as not named. */
  mayCall?: (reply: AgentRoomMessage, agentId: string) => boolean
  /** Whether replies from other computers take part (`room.syncRemoteReplies !== false`). */
  syncRemoteReplies?: boolean
  /** Now, for the ten minutes another computer may stay unreachable. */
  nowMs?: number
  byId?: RoomMessageIndex
}

export interface RoomStepTarget {
  agentId: string
  relayDepth: number
}

export type RoomWakeReason = Exclude<RoomTurnKind, 'direct'>

export type NextRoomStep =
  | { kind: 'plan' }
  | { kind: 'wait'; waitingAgentIds: string[] }
  | { kind: 'wake'; reason: RoomWakeReason; targets: RoomStepTarget[]; triggerMessageId: string }
  | {
      kind: 'hold'
      /** `unanswered`: everybody who was asked ended without an answer, so whoever asked them may go on only if the person says so. */
      reason: 'relay-limit' | 'person-spoke' | 'unanswered'
      wakeReason: RoomWakeReason
      targets: RoomStepTarget[]
      triggerMessageId: string
    }
  | {
      kind: 'stop'
      /** `superseded` and `next-unavailable` end an order arranged by hand; `origin-gone` is a task whose first post was trimmed. */
      reason:
        | 'cancelled'
        | 'failed'
        | 'caller-left'
        | 'no-local-gatherer'
        | 'audience-changed'
        | 'superseded'
        | 'next-unavailable'
        | 'origin-gone'
      failedAgentIds?: string[]
      callerAgentId?: string
      nextAgentIds?: string[]
    }
  | { kind: 'done'; responderIds: string[] }

const agentId = z.string().regex(/^(general|agt_[a-f0-9-]{36})$/u)
const agents = z
  .array(agentId)
  .max(AGENT_ROOM_LIMITS.members)
  .refine(ids => new Set(ids).size === ids.length)

export const roomAudienceSchema = z.strictObject({
  audience: agents,
  workspaceId: z.string().min(1).max(128).nullable(),
})

export const roomPlanSchema = z
  .strictObject({
    mode: z.enum(['single', 'parallel', 'relay', 'clarify', 'decision', 'answer']),
    audience: agents.refine(ids => ids.length > 0),
    workspaceId: z.string().min(1).max(128).nullable(),
    responders: agents,
    decisionFor: z
      .strictObject({
        milestone: z.number().int().nonnegative(),
        workItemId: z
          .string()
          .regex(/^itm_[A-Za-z0-9_-]{22}$/u)
          .optional(),
      })
      .optional(),
    excerptOnly: z.literal(true).optional(),
  })
  .refine(({ mode, responders, audience, decisionFor, workspaceId }) => {
    if (decisionFor && (mode !== 'decision' || !workspaceId)) return false
    if (!responders.every(id => audience.includes(id))) return false
    if (mode === 'decision') return responders.length === 0
    if (mode === 'answer') return responders.length > 0
    return mode === 'parallel' || mode === 'relay' ? responders.length >= 2 : responders.length === 1
  })

/** Private reminder metadata expires with its message. Legacy questions start at revision one. */
export const roomQuestionStateSchema = z.strictObject({
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  ignored: z.literal(true).optional(),
})

interface Room {
  members: readonly { agentId: string }[]
  workspaceId?: string
  autoRelay: boolean
  archived?: true
  messages: readonly (AgentRoomMessage & { questionState?: z.infer<typeof roomQuestionStateSchema> | undefined })[]
}

export function roomQuestionPayloadHash(action: AgentRoomQuestionControl['action'], messageId: string) {
  return sha256Hex(canonicalJson({ action, messageId }))
}

function sameAudience(plan: Pick<AgentRoomPlan, 'audience' | 'workspaceId'>, room: Room) {
  return (
    !room.archived
    && (room.workspaceId ?? null) === plan.workspaceId
    && room.members.length === plan.audience.length
    && room.members.every(m => plan.audience.includes(m.agentId))
  )
}

export function validateRoomAudience(plan: Pick<AgentRoomPlan, 'audience' | 'workspaceId'>, room: Room | undefined): asserts room is Room {
  if (!room || !sameAudience(plan, room)) throw new AppError(409, 'project-room-changed', '聊天室的项目或成员已变化，请重新打开后核对。')
}

/** A message that waited may still be answered when somebody left: nobody reads the answer who was not there when it was sent. */
export function validateRoomReaders(plan: Pick<AgentRoomPlan, 'audience' | 'workspaceId'>, room: Room): void {
  validateRoomAudience({ ...plan, audience: plan.audience.filter(id => room.members.some(m => m.agentId === id)) }, room)
}

export function validateRoomPlan(
  plan: AgentRoomPlan | Pick<AgentRoomPlan, 'audience' | 'workspaceId' | 'responders'>,
  room: Room | undefined,
  replyToId: string | undefined,
  isLocal: (id: string) => boolean,
  mentions: readonly string[],
) {
  validateRoomAudience(plan, room)
  if ('mode' in plan) {
    if (plan.mode === 'relay' && !room.autoRelay)
      throw new AppError(409, 'room-relay-paused', '接力已暂停。请先恢复接力，或选择其他回应方式。')
    if (plan.mode === 'clarify') throw new AppError(409, 'room-question-changed', '原问题已处理或不可用，请查看最新讨论。')
    if (plan.mode === 'decision' || plan.mode === 'answer') {
      const targetIdx = replyToId ? room.messages.findIndex(m => m.id === replyToId) : -1
      const target = targetIdx >= 0 ? room.messages[targetIdx] : undefined
      const alreadyDecided =
        targetIdx >= 0
        && room.messages
          .slice(targetIdx + 1)
          .some(m => m.author.kind === 'person' && m.replyToId === replyToId && (m.plan?.mode === 'decision' || m.plan?.mode === 'answer'))
      if (!target || target.author.kind !== 'agent' || (target.status !== undefined && target.status !== 'completed') || alreadyDecided)
        throw new AppError(409, 'room-question-changed', '原问题已处理或不可用，请查看最新讨论。')
      if (plan.mode === 'answer') {
        const authorId = target.author.agentId
        const targets = mentions.length ? mentions : [authorId]
        if (
          !plan.audience.includes(authorId)
          || targets.length !== plan.responders.length
          || targets.some((id, i) => plan.responders[i] !== id)
        )
          throw new AppError(409, 'room-responder-changed', '提问人或回应人已变化，请核对原问题和点名后再发。')
      }
    }
  }
  if (!plan.responders.every(id => plan.audience.includes(id) && isLocal(id)))
    throw new AppError(409, 'room-responder-changed', '回应人已不可用。跨电脑投递请从聊天室原输入框发起。')
}

/** Whether the person asks for something. A decision that is only recorded asks nobody anything and starts nothing new. */
export function isRoomRequest(message: AgentRoomMessage): boolean {
  return message.author.kind === 'person' && message.plan?.mode !== 'decision'
}

/** Messages precede their replies. Walk backward only, even for corrupt links. */
function roomInstructionIndex(messages: readonly AgentRoomMessage[], index: number) {
  let idx = index
  while (idx >= 0) {
    const message = messages[idx]
    if (message.author.kind === 'person' || !message.triggerMessageId) break
    while (--idx >= 0 && messages[idx].id !== message.triggerMessageId) {}
  }
  return idx
}

/**
 * A follow-up to a shared excerpt inherits its limits, including repeated clarification, relay turns and a plain quote.
 * A post arranged by hand says itself what it shares; only `answer` and `clarify` go on with what they quote.
 */
export function roomTurnScope(messages: readonly AgentRoomMessage[], triggerId: string) {
  let i = roomInstructionIndex(
    messages,
    messages.findIndex(m => m.id === triggerId),
  )
  const original = messages[i]
  const reviewed = !original || !!original.plan
  const answer = original?.plan?.mode === 'answer' ? { answer: true as const } : {}
  while (i >= 0) {
    const { plan, replyToId } = messages[i]
    if (plan?.excerptOnly) return { reviewed, excerptOnly: true, ...answer }
    const goesOn = plan ? plan.mode === 'clarify' || plan.mode === 'answer' : replyToId !== undefined
    if (!goesOn) return { reviewed, excerptOnly: false, ...answer }
    while (--i >= 0 && messages[i].id !== replyToId) {}
    i = roomInstructionIndex(messages, i)
  }
  // A missing ancestor cannot establish a broader grant.
  return { reviewed, excerptOnly: true, ...answer }
}

/** Recheck the original grant at dispatch, including a queued turn, a retry or a worktree restart. */
export function checkReviewedDelivery(room: Room, messageId: string, target: string, isLocal: (id: string) => boolean) {
  const i = room.messages.findIndex(m => m.id === messageId)
  const entry = room.messages[i]
  const root = room.messages[roomInstructionIndex(room.messages, i)]
  if (!entry || !root) throw new AppError(409, 'room-question-changed', '原发言已不可用，请查看最新讨论。')
  if (!root.plan) return
  const recipients = root.plan.mode === 'answer' && entry.triggerMessageId !== root.id ? root.plan.audience : root.plan.responders
  if (
    entry.author.kind !== 'agent'
    || entry.author.agentId !== target
    || !entry.triggerMessageId
    || !recipients.includes(target)
    || !isLocal(target)
    || !sameAudience(root.plan, room)
  )
    throw new AppError(409, 'project-room-changed', '本轮参与人或发言已变化，请重新核对。')
  return { entry, index: i }
}

/** Retrying a reviewed post can only repeat its failed local reply, within the very same audience. */
export function checkReviewedRetry(room: Room, messageId: string | undefined, target: string, isLocal: (id: string) => boolean) {
  const latest = room.messages.findLast(isRoomRequest)
  const id = messageId ?? latest?.id
  if (!id) return
  const reviewed = checkReviewedDelivery(room, id, target, isLocal)
  // An earlier, unplanned message must not route the newest answer to an arbitrary member.
  if (!reviewed && latest?.plan?.mode !== 'answer') return
  if (
    !reviewed
    || !messageId
    || !['failed', 'unknown', 'cancelled'].includes(reviewed.entry.status ?? '')
    || room.messages.slice(reviewed.index + 1).some(m => isRoomRequest(m) || agentIdOf(m) === target)
  )
    throw new AppError(409, 'project-room-changed', '本轮参与人或发言已变化，请重新核对。')
}

/** Follow the immutable trigger chain. A plan constrains all descendants, even if a reply names another member. */
export function reviewedRoomTargets(room: Room, replyId: string, mentions: string[], isLocal: (id: string) => boolean): string[] {
  const messages = room.messages
  let idx = messages.findIndex(m => m.id === replyId)
  if (idx < 0) return []
  const reply = messages[idx]
  if (reply.author.kind !== 'agent') return []
  const agent = reply.author.agentId
  idx = roomInstructionIndex(messages, idx)
  if (idx < 0) return []
  const plan = messages[idx].plan
  if (!plan) return mentions
  // A newer human turn supersedes a manually planned round.
  if (!reply.remote && plan.mode !== 'answer' && messages.slice(idx + 1).some(isRoomRequest)) return []
  if (!sameAudience(plan, room)) return []
  // An answer starts a new, member-led discussion inside the room the person saw.
  if (plan.mode === 'answer') return mentions.filter(id => id !== agent && plan.audience.includes(id) && isLocal(id))
  if (plan.mode !== 'relay') return []
  const pos = plan.responders.indexOf(agent)
  const next = plan.responders[pos + 1]
  if (pos === -1 || !next || !isLocal(next)) return []
  return [next]
}

export function indexRoomMessages<T extends Pick<AgentRoomMessage, 'id'>>(messages: readonly T[]): Map<string, T> {
  return new Map(messages.map(m => [m.id, m]))
}

/** Derives `'direct' | 'call' | 'gather' | 'return'` purely from stored `triggerMessageId` and `relayDepth`. */
export function roomTurnKind(
  messages: readonly AgentRoomMessage[],
  reply: Pick<AgentRoomMessage, 'triggerMessageId' | 'relayDepth'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): RoomTurnKind {
  const trigger = reply.triggerMessageId ? byId.get(reply.triggerMessageId) : undefined
  if (!trigger || trigger.author.kind !== 'agent') return 'direct'
  const depth = reply.relayDepth ?? 0
  const triggerDepth = trigger.relayDepth ?? 0
  return depth > triggerDepth ? 'call' : depth < triggerDepth ? 'return' : 'gather'
}

/** Nearest message up the trigger chain that sits strictly above `reply.relayDepth` (or the root person message). */
export function roomAskedBy(
  messages: readonly AgentRoomMessage[],
  reply: Pick<AgentRoomMessage, 'id' | 'triggerMessageId' | 'relayDepth'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): AgentRoomMessage | undefined {
  const replyDepth = reply.relayDepth ?? 0
  let at = reply.triggerMessageId ? byId.get(reply.triggerMessageId) : undefined
  const seen = new Set<string>([reply.id])
  while (at && at.author.kind === 'agent' && (at.relayDepth ?? 0) >= replyDepth) {
    if (!at.triggerMessageId || seen.has(at.id)) return undefined
    seen.add(at.id)
    at = byId.get(at.triggerMessageId)
  }
  return at
}

/** All upstream calling Agent IDs currently waiting for this branch to return, nearest caller first. */
export function roomWaitingAbove(
  messages: readonly AgentRoomMessage[],
  reply: Pick<AgentRoomMessage, 'id' | 'triggerMessageId' | 'relayDepth'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): string[] {
  const ids: string[] = []
  for (let up = roomAskedBy(messages, reply, byId); up && up.author.kind === 'agent'; up = roomAskedBy(messages, up, byId)) {
    if (ids.includes(up.author.agentId)) break
    ids.push(up.author.agentId)
  }
  return ids
}

/** Root person message that initiated `reply`'s collaboration tree. */
export function roomRootOf(
  messages: readonly AgentRoomMessage[],
  reply: Pick<AgentRoomMessage, 'id' | 'triggerMessageId'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): AgentRoomMessage | undefined {
  let at: Pick<AgentRoomMessage, 'id' | 'triggerMessageId'> | AgentRoomMessage | undefined = reply
  const seen = new Set<string>()
  while (at && (!('author' in at) || at.author.kind === 'agent')) {
    if (!at.triggerMessageId || seen.has(at.id)) return undefined
    seen.add(at.id)
    at = byId.get(at.triggerMessageId)
  }
  return at && 'author' in at && at.author.kind === 'person' ? at : undefined
}

export function agentIdOf(message: Pick<AgentRoomMessage, 'author'>): string | undefined {
  return message.author.kind === 'agent' ? message.author.agentId : undefined
}

export function isCancelledReply(reply: AgentRoomMessage): boolean {
  return reply.status === 'cancelled' || reply.remote?.status === 'cancelled'
}

function isCompletedReply(reply: AgentRoomMessage): boolean {
  if (reply.author.kind !== 'agent') return false
  if (reply.remote) return reply.remote.status === 'completed'
  return reply.status === 'completed'
}

function isSilentReply(reply: AgentRoomMessage): boolean {
  const text = reply.text.trim()
  return text === NO_REPLY_TEXT || (text.length <= 64 && NO_REPLY_RE.test(text))
}

/** Turns that wait for each other: they answer to the same message at the same depth. */
export function inSameRoomBatch(
  one: Pick<AgentRoomMessage, 'author' | 'triggerMessageId' | 'relayDepth'>,
  other: Pick<AgentRoomMessage, 'author' | 'triggerMessageId' | 'relayDepth'>,
): boolean {
  return (
    one.author.kind === 'agent'
    && other.author.kind === 'agent'
    && one.triggerMessageId !== undefined
    && one.triggerMessageId === other.triggerMessageId
    && (one.relayDepth ?? 0) === (other.relayDepth ?? 0)
  )
}

/** Outward hand-off targets on a completed reply: excludes self and upstream callers already waiting for a return. */
export function roomCallsOf(
  messages: readonly AgentRoomMessage[],
  reply: AgentRoomMessage,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): string[] {
  if (!isCompletedReply(reply) || isSilentReply(reply)) return []
  const selfId = agentIdOf(reply)
  const above = roomWaitingAbove(messages, reply, byId)
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of reply.mentions ?? []) {
    if (id === selfId || above.includes(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Whom a person message explicitly addressed (`@` mentions, plan responders, or quoted local member reply); empty means the room as a whole. */
export function roomAddressedByPerson(
  messages: readonly AgentRoomMessage[],
  post: AgentRoomMessage,
  isLocalMember?: (agentId: string) => boolean,
  byId?: ReadonlyMap<string, AgentRoomMessage>,
): string[] {
  if (post.author.kind !== 'person') return []
  if (post.mentions?.length) return post.mentions
  if (post.plan?.responders?.length) return post.plan.responders
  if (post.replyToId) {
    const quoted = byId ? byId.get(post.replyToId) : messages.find(m => m.id === post.replyToId)
    if (quoted?.author.kind === 'agent' && !quoted.remote && (!isLocalMember || isLocalMember(quoted.author.agentId))) {
      return [quoted.author.agentId]
    }
  }
  return []
}

/** The person said something to the room as a whole, so what was under way waits until they let it go on. */
function isUnaddressedPost(
  messages: readonly AgentRoomMessage[],
  post: AgentRoomMessage,
  isLocalMember?: (agentId: string) => boolean,
  byId?: ReadonlyMap<string, AgentRoomMessage>,
): boolean {
  return isRoomRequest(post) && roomAddressedByPerson(messages, post, isLocalMember, byId).length === 0
}

/** Whether a reply belongs to what the person asked last, rather than to an earlier task still under way beside it. */
export function isLatestRoomTask(
  messages: readonly AgentRoomMessage[],
  reply: Pick<AgentRoomMessage, 'id' | 'triggerMessageId'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): boolean {
  const latest = messages.findLast(isRoomRequest)
  return latest !== undefined && roomRootOf(messages, reply, byId)?.id === latest.id
}

/**
 * Who draws a batch's conclusion: the first who can on this computer, in the order the person named them, or in room
 * order when the whole room was asked. Not the order in which they began: one that was busy begins later.
 */
export function roomGathererOf(
  candidates: readonly string[],
  addressed: readonly string[],
  members: readonly string[],
  isLocal: (agentId: string) => boolean,
): string | undefined {
  const order = addressed.length ? addressed : members
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
  return candidates.filter(isLocal).toSorted((one, other) => rank(one) - rank(other))[0]
}

/** Each member's last attempt in one batch, without what the person stopped. */
export function roomBatchReplies(
  messages: readonly AgentRoomMessage[],
  one: Pick<AgentRoomMessage, 'author' | 'triggerMessageId' | 'relayDepth'>,
): AgentRoomMessage[] {
  const last = new Map<string, AgentRoomMessage>()
  for (const m of messages) if (inSameRoomBatch(m, one) && !isCancelledReply(m)) last.set(agentIdOf(m)!, m)
  return [...last.values()]
}

/** The replies a `gather` or a `return` is given: the batch it takes over. */
export function roomTakenOver(
  messages: readonly AgentRoomMessage[],
  turn: Pick<AgentRoomMessage, 'triggerMessageId' | 'relayDepth'>,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): AgentRoomMessage[] {
  const kind = roomTurnKind(messages, turn, byId)
  let settled = turn.triggerMessageId ? byId.get(turn.triggerMessageId) : undefined
  // Whoever was asked in passing and had nothing to add is skipped: what comes back is the reply that asked them.
  while (kind === 'return' && settled && (settled.relayDepth ?? 0) > (turn.relayDepth ?? 0) + 1) {
    settled = roomAskedBy(messages, settled, byId)
  }
  if ((kind !== 'gather' && kind !== 'return') || !settled) return []
  const replies = roomBatchReplies(messages, settled)
  return replies.length ? replies : messages.filter(m => inSameRoomBatch(m, settled))
}

/**
 * A line the Host wrote because a next step has not begun. Its trigger is the reply that step answers to. No other line in
 * a room carries both this letter and a trigger.
 */
export function isRoomStopLine(message: AgentRoomMessage): message is AgentRoomMessage & { triggerMessageId: string } {
  return message.author.kind === 'system' && message.letter === 'handoff' && message.triggerMessageId !== undefined
}

/**
 * Outward batches one post has started since the person last let a stopped step of it go on, `queue` included: a step that
 * waits for a busy member is decided. One in which nobody had anything to add uses nothing, nor does a cancelled one.
 * `besides` leaves out the batch one reply asked for.
 */
export function roomCallsUsed(
  messages: readonly AgentRoomMessage[],
  rootId: string,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
  { queue = [], besides }: { queue?: readonly RoomQueuedTurn[]; besides?: string } = {},
): number {
  const stopped = new Set<string>()
  const begun = new Map<string, Map<string, boolean>>()
  const count = (turn: Pick<AgentRoomMessage, 'triggerMessageId' | 'relayDepth'>, agentId: string, silent: boolean): void => {
    const { triggerMessageId } = turn
    if (!triggerMessageId || roomTurnKind(messages, turn, byId) !== 'call') return
    begun.set(triggerMessageId, (begun.get(triggerMessageId) ?? new Map<string, boolean>()).set(agentId, silent))
  }
  for (const m of messages) {
    if (isRoomStopLine(m)) stopped.add(m.triggerMessageId)
    if (m.author.kind !== 'agent' || !m.triggerMessageId || roomRootOf(messages, m, byId)?.id !== rootId) continue
    if (stopped.delete(m.triggerMessageId)) begun.clear()
    if (!isCancelledReply(m)) count(m, m.author.agentId, isCompletedReply(m) && isSilentReply(m))
  }
  for (const turn of queue) {
    if (turn.held || roomRootOf(messages, { id: '', triggerMessageId: turn.triggerMessageId }, byId)?.id !== rootId) continue
    if (stopped.delete(turn.triggerMessageId)) begun.clear()
    count(turn, turn.agentId, false)
  }
  if (besides) begun.delete(besides)
  let used = 0
  for (const batch of begun.values()) if (![...batch.values()].every(Boolean)) used += 1
  return used
}

/**
 * The person spoke to the room after this task last went on. A step they let go on and a reply they asked for again both
 * come after what they said, so neither is held by it a second time.
 */
function heldByPersonPost(
  messages: readonly AgentRoomMessage[],
  root: AgentRoomMessage,
  isLocalMember: ((agentId: string) => boolean) | undefined,
  byId: ReadonlyMap<string, AgentRoomMessage>,
): boolean {
  const attempts = new Set<string>()
  let held = false
  for (let i = messages.findIndex(m => m.id === root.id) + 1; i < messages.length; i += 1) {
    const entry = messages[i]!
    if (entry.author.kind === 'agent') {
      if (roomRootOf(messages, entry, byId)?.id !== root.id) continue
      const attempt = `${entry.triggerMessageId}:${entry.relayDepth ?? 0}:${entry.author.agentId}`
      if (attempts.has(attempt) || roomTurnKind(messages, entry, byId) !== 'direct') held = false
      attempts.add(attempt)
    } else if (!held && isUnaddressedPost(messages, entry, isLocalMember, byId)) held = true
  }
  return held
}

/** What one member's turn means to its batch. `ignored` neither holds it up nor adds to it. */
export function roomReplyState(
  msg: RoomCollaborationMessage,
  options: Pick<NextRoomStepOptions, 'syncRemoteReplies' | 'nowMs'>,
): 'unsettled' | 'bad' | 'cancelled' | 'completed' | 'ignored' {
  if (isCancelledReply(msg)) return 'cancelled'
  if (msg.remote) {
    // A reply that is never copied into this room brings nothing to wait for or to hand on.
    if (options.syncRemoteReplies === false || msg.remoteDispatch?.syncReply === false) return 'ignored'
    if (msg.remote.status === 'failed' || msg.remote.status === 'interrupted') return 'bad'
    const ends = remoteWaitEnd(msg)
    const over = ends !== undefined && (options.nowMs ?? Date.now()) >= ends
    if (msg.remote.status === 'completed') return ends === undefined || over ? 'completed' : 'unsettled'
    return over ? 'bad' : 'unsettled'
  }
  if (msg.status === 'sending' || msg.status === 'running' || msg.status === 'waiting-approval') return 'unsettled'
  return msg.status === 'failed' || msg.status === 'unknown' ? 'bad' : 'completed'
}

const OUT_OF_REACH = new Set(['prepared', 'offline', 'unknown'])

/**
 * When waiting for a member on another computer ends by itself: ten minutes after it was asked while nothing says that it
 * got there, or ten minutes after it finished while its text is still missing. Undefined for any other turn.
 */
export function remoteWaitEnd(msg: RoomCollaborationMessage): number | undefined {
  if (!msg.remote || !(OUT_OF_REACH.has(msg.remote.status) || (msg.remote.status === 'completed' && msg.replySyncPending))) return undefined
  const since = Date.parse(msg.at) + (msg.durationMs ?? 0)
  return Number.isFinite(since) ? since + REMOTE_WAIT_MS : 0
}

/**
 * Pure two-rule room collaboration state machine:
 * 1. A batch (`triggerMessageId` + `relayDepth`, including queued peers) settles completely before waking the next step.
 * 2. Completed or failed sub-tasks dispatched by an Agent return to the calling Agent; two or more members the person
 *    addressed together are gathered once by the first of them on this computer.
 */
export function nextRoomStep(
  messages: readonly RoomCollaborationMessage[],
  settledMessageId: string,
  options: NextRoomStepOptions = {},
): NextRoomStep {
  const byId = options.byId ?? indexRoomMessages(messages)
  const reply = byId.get(settledMessageId)
  if (!reply || reply.author.kind !== 'agent') return { kind: 'stop', reason: 'cancelled' }
  const root = roomRootOf(messages, reply, byId)
  const trigger = reply.triggerMessageId ? byId.get(reply.triggerMessageId) : undefined
  if (!root || !trigger) return { kind: 'stop', reason: reply.triggerMessageId ? 'origin-gone' : 'cancelled' }
  if (root.plan && root.plan.mode !== 'answer') return { kind: 'plan' }

  const members = options.members
  const inRoom = (id: string) => !members || members.includes(id)
  const depth = reply.relayDepth ?? 0
  const asked = roomAskedBy(messages, reply, byId)
  if (!asked) return { kind: 'stop', reason: 'origin-gone' }

  // A member asked again answers for the batch with its last attempt. One the person stopped takes back nothing it had answered.
  const lastAttempt = new Map<string, RoomCollaborationMessage>()
  for (const m of messages) {
    if (!inSameRoomBatch(m, reply)) continue
    const agentId = agentIdOf(m)!
    if (options.callDecided && agentId !== agentIdOf(reply)) continue
    const before = lastAttempt.get(agentId)
    if (before && isCompletedReply(before) && isCancelledReply(m)) continue
    lastAttempt.delete(agentId)
    lastAttempt.set(agentId, m)
  }
  const answers: RoomCollaborationMessage[] = []
  const bad: RoomCollaborationMessage[] = []
  const waiting = new Set<string>()
  let unanswered: RoomCollaborationMessage | undefined
  for (const [agentId, m] of lastAttempt) {
    const state = roomReplyState(m, options)
    const here = inRoom(agentId)
    if (state === 'unsettled' && here) waiting.add(agentId)
    // Nobody can try again for a member that is gone, so its failure no longer keeps the others the person asked waiting.
    else if (state === 'completed' || (state === 'bad' && (here || asked.author.kind === 'agent'))) {
      answers.push(m)
      if (state === 'bad') bad.push(m)
    } else if (state !== 'ignored') unanswered = m
  }
  for (const q of options.callDecided ? [] : (options.queue ?? [])) {
    if (q.triggerMessageId !== reply.triggerMessageId || q.relayDepth !== depth) continue
    if (inRoom(q.agentId) && !lastAttempt.has(q.agentId)) waiting.add(q.agentId)
  }
  if (waiting.size > 0) return { kind: 'wait', waitingAgentIds: [...waiting] }
  const last = answers.find(m => m.id === reply.id) ?? answers.at(-1)
  if (!last) {
    const agentId = agentIdOf(asked)
    if (!unanswered || agentId === undefined || !inRoom(agentId)) return { kind: 'stop', reason: 'cancelled' }
    const step = { targets: [{ agentId, relayDepth: asked.relayDepth ?? 0 }], triggerMessageId: reply.id }
    return options.resumed
      ? { kind: 'wake', reason: 'return', ...step }
      : { kind: 'hold', reason: 'unanswered', wakeReason: 'return', ...step }
  }
  if (bad.length > 0 && asked.author.kind === 'person') {
    return { kind: 'stop', reason: 'failed', failedAgentIds: bad.map(m => agentIdOf(m)!) }
  }
  const done = (): NextRoomStep => ({ kind: 'done', responderIds: answers.map(m => agentIdOf(m)!) })

  // Members with nothing to add give whoever asked them no reason to speak again, but whoever waits for that one still does.
  const silent = bad.length === 0 && answers.every(isSilentReply)
  const caller = silent && roomTurnKind(messages, last, byId) === 'call' ? roomAskedBy(messages, asked, byId) : asked
  const callerId = caller && agentIdOf(caller)
  if (callerId !== undefined && !inRoom(callerId)) return { kind: 'stop', reason: 'caller-left', callerAgentId: callerId }
  if (silent && callerId === undefined) return done()

  const mayCall = (id: string) => inRoom(id) && options.mayCall?.(last, id) !== false
  const calls = silent || answers.length > 1 || bad.length > 0 ? [] : roomCallsOf(messages, last, byId).filter(mayCall)
  let wakeReason: RoomWakeReason
  let targets: RoomStepTarget[]
  const speakerId = agentIdOf(last)!
  if (calls.length > 0 && !inRoom(speakerId)) return { kind: 'stop', reason: 'caller-left', callerAgentId: speakerId }
  if (calls.length > 0) {
    wakeReason = 'call'
    targets = calls.map(agentId => ({ agentId, relayDepth: depth + 1 }))
  } else if (callerId !== undefined) {
    wakeReason = 'return'
    targets = [{ agentId: callerId, relayDepth: caller?.relayDepth ?? 0 }]
  } else {
    const addressed = roomAddressedByPerson(messages, trigger, options.isLocalMember, byId)
    const wanted = addressed.length > 1 || answers.some(m => roomCallsOf(messages, m, byId).some(inRoom))
    if (answers.length < 2 || !wanted) return done()
    const local = new Set(answers.filter(m => !m.remote).map(m => agentIdOf(m)!))
    const gatherer = roomGathererOf(
      answers.map(m => agentIdOf(m)!),
      addressed,
      members ?? [],
      id => local.has(id) && inRoom(id) && (!options.isLocalMember || options.isLocalMember(id)),
    )
    if (!gatherer) return { kind: 'stop', reason: 'no-local-gatherer' }
    wakeReason = 'gather'
    targets = [{ agentId: gatherer, relayDepth: depth }]
  }

  const step = { targets, triggerMessageId: last.id }
  if (!options.resumed) {
    const limit = options.limit ?? AGENT_ROOM_LIMITS.relayLimitDefault
    if (wakeReason === 'call' && roomCallsUsed(messages, root.id, byId, { queue: options.queue ?? [] }) >= limit) {
      return { kind: 'hold', reason: 'relay-limit', wakeReason, ...step }
    }
    if (heldByPersonPost(messages, root, options.isLocalMember, byId)) return { kind: 'hold', reason: 'person-spoke', wakeReason, ...step }
  }
  return { kind: 'wake', reason: wakeReason, ...step }
}

/** The person switched automatic replies off themselves, so only they switch them on again. */
export function relaysOffByPerson(room: Pick<AgentRoomSummary, 'autoRelay' | 'pausedReason'>): boolean {
  return !room.autoRelay && (room.pausedReason === undefined || room.pausedReason === 'manual')
}

/** Whether a step the Host takes by itself may begin. */
export function relaysMayRun(room: Pick<AgentRoomSummary, 'autoRelay' | 'pausedReason'>): boolean {
  return room.autoRelay && !room.pausedReason
}

export interface RoomStepOptions extends Omit<NextRoomStepOptions, 'limit' | 'members' | 'syncRemoteReplies'> {
  isLocalMember: (agentId: string) => boolean
}

type RoomInSteps = Omit<Room, 'members' | 'messages'> & {
  members: readonly { agentId: string; addedAt?: string }[]
  messages: readonly RoomCollaborationMessage[]
  relayLimit: number
  pausedReason?: AgentRoomSummary['pausedReason']
  syncRemoteReplies?: boolean | undefined
}

/** `nextRoomStep` for a room. What was arranged by hand keeps its own order and the people it was shown to. */
export function roomStepAfter(room: RoomInSteps, settledMessageId: string, options: RoomStepOptions): NextRoomStep {
  const { messages } = room
  const byId = options.byId ?? indexRoomMessages(messages)
  const settled = byId.get(settledMessageId)
  const root = settled && roomRootOf(messages, settled, byId)
  const step = nextRoomStep(messages, settledMessageId, {
    ...options,
    mayCall: (reply, id) => (!root?.plan || root.plan.audience.includes(id)) && options.mayCall?.(reply, id) !== false,
    byId,
    limit: room.relayLimit,
    members: room.members.map(m => m.agentId),
    syncRemoteReplies: room.syncRemoteReplies !== false,
  })
  if (!root?.plan) return step
  if (step.kind === 'plan') {
    if (!isCompletedReply(settled!) || isSilentReply(settled!) || !settled!.text.trim()) return step
    const targets = reviewedRoomTargets(room, settledMessageId, settled!.mentions ?? [], options.isLocalMember).map(agentId => ({
      agentId,
      relayDepth: (settled!.relayDepth ?? 0) + 1,
    }))
    if (!targets.length) {
      const { mode, responders } = root.plan
      const next = mode === 'relay' ? responders[responders.indexOf(agentIdOf(settled!)!) + 1] : undefined
      if (!next) return step
      if (!sameAudience(root.plan, room)) return { kind: 'stop', reason: 'audience-changed' }
      return { kind: 'stop', reason: options.isLocalMember(next) ? 'superseded' : 'next-unavailable', nextAgentIds: [next] }
    }
    const next = { targets, triggerMessageId: settledMessageId }
    return !options.resumed && roomCallsUsed(messages, root.id, byId, { queue: options.queue ?? [] }) >= room.relayLimit
      ? { kind: 'hold', reason: 'relay-limit', wakeReason: 'call', ...next }
      : { kind: 'wake', reason: 'call', ...next }
  }
  if (step.kind !== 'wake' && step.kind !== 'hold') return step
  return sameAudience(root.plan, room) ? step : { kind: 'stop', reason: 'audience-changed' }
}

/** A stopped step the person can still let go on, and the line in the room that offers it. */
export interface HeldRoomStep {
  lineId: string
  /** The reply it answers to; its batch waits with it. */
  settledMessageId: string
  reason: RoomWakeReason
  targets: RoomQueuedTurn[]
  /** Only the outward limit stops it, so the room counts as having reached that limit. */
  limited: boolean
}

export interface HeldRoomStepOptions extends Omit<RoomStepOptions, 'resumed' | 'byId'> {
  agentExists: (agentId: string) => boolean
  /** Whether a finished reply from another computer may still wake somebody in this room. */
  mayGoOnFrom?: (reply: RoomCollaborationMessage) => boolean
}

/**
 * The stopped steps the person can still let go on, oldest first. A line stops offering its step once that step began, once
 * its batch or one that led to it was tried again, once nobody is left to take it, and once the person says something new to
 * the room as a whole.
 */
export function heldRoomSteps(room: RoomInSteps, options: HeldRoomStepOptions): HeldRoomStep[] {
  const { messages } = room
  if (room.archived || relaysOffByPerson(room) || !messages.some(isRoomStopLine)) return []
  const byId = indexRoomMessages(messages)
  const lines: number[] = []
  const answeredFor = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!
    if (isUnaddressedPost(messages, m, options.isLocalMember, byId)) break
    if (!isRoomStopLine(m) || answeredFor.has(m.triggerMessageId)) continue
    answeredFor.add(m.triggerMessageId)
    lines.push(i)
  }

  const held: HeldRoomStep[] = []
  const queue = [...(options.queue ?? [])]
  for (const index of lines.reverse()) {
    const line = messages[index]!
    const settled = byId.get(line.triggerMessageId!)
    if (settled?.author.kind !== 'agent') continue
    if (settled.remote && options.mayGoOnFrom?.(settled) === false) continue
    // Gone on: a first turn that answers the same reply is the step this line was about.
    const isFirst = (m: AgentRoomMessage) =>
      m.triggerMessageId === settled.id
      && !messages.slice(0, index).some(e => agentIdOf(e) !== undefined && agentIdOf(e) === agentIdOf(m) && inSameRoomBatch(e, m))
    // Tried again: whatever follows from the new attempt takes the place of what this reply led to.
    const ledHere = new Set<AgentRoomMessage>()
    let up: AgentRoomMessage | undefined = settled
    while (up?.author.kind === 'agent' && !ledHere.has(up)) {
      ledHere.add(up)
      up = up.triggerMessageId ? byId.get(up.triggerMessageId) : undefined
    }
    const isAnew = (m: AgentRoomMessage) => !isCancelledReply(m) && [...ledHere].some(up => inSameRoomBatch(m, up))
    if (messages.slice(index + 1).some(m => m.author.kind === 'agent' && (isFirst(m) || isAnew(m)))) continue
    // A call some of its members already began goes on with the others it was for.
    const callDecided = messages.some(m => m.triggerMessageId === settled.id && (m.relayDepth ?? 0) > (settled.relayDepth ?? 0))
    // Its own targets may already wait as queued; they are left out below, not waited for here.
    const step = roomStepAfter(room, settled.id, { ...options, queue, resumed: true, callDecided, byId })
    if (step.kind !== 'wake') continue
    // Someone who left and came back is not the one the line speaks of.
    const stayed = (agentId: string | undefined) => {
      const member = room.members.find(m => m.agentId === agentId)
      return member !== undefined && !(member.addedAt !== undefined && member.addedAt > line.at)
    }
    if (step.reason === 'call' && !stayed(agentIdOf(settled))) continue
    const targets = step.targets
      .filter(
        ({ agentId, relayDepth }) =>
          stayed(agentId)
          && options.agentExists(agentId)
          && !roomTurnBegan(messages, { agentId, relayDepth, triggerMessageId: step.triggerMessageId }, queue),
      )
      .map(target => ({ ...target, triggerMessageId: step.triggerMessageId, held: true as const }))
    if (!targets.length) continue
    const root = roomRootOf(messages, settled, byId)
    held.push({
      lineId: line.id,
      settledMessageId: settled.id,
      reason: step.reason,
      targets,
      limited:
        step.reason === 'call'
        && root !== undefined
        && roomCallsUsed(messages, root.id, byId, { queue, besides: step.triggerMessageId }) >= room.relayLimit,
    })
    queue.push(...targets)
  }
  return held
}

/** Whether a turn has its place in the room or waits for its busy member. Begun once is begun, also when the person stopped it. */
export function roomTurnBegan(messages: readonly AgentRoomMessage[], turn: RoomQueuedTurn, queue: readonly RoomQueuedTurn[]): boolean {
  const same = (t: Pick<AgentRoomMessage, 'triggerMessageId' | 'relayDepth'>) =>
    t.triggerMessageId === turn.triggerMessageId && (t.relayDepth ?? 0) === turn.relayDepth
  return queue.some(q => q.agentId === turn.agentId && same(q)) || messages.some(m => agentIdOf(m) === turn.agentId && same(m))
}

/**
 * Whether a batch already has its next step: a turn begun after its last attempt, also when the person stopped it, or one
 * that waits for a busy member or for the person. `pending` names the replies those answer to. Attempts that came to nothing
 * take nothing back: stopped ones with any failure before them, and failures of a member no longer among `members`.
 */
export function roomBatchWentOn(
  messages: readonly AgentRoomMessage[],
  settled: AgentRoomMessage,
  pending: Iterable<string>,
  members?: readonly { agentId: string }[],
): boolean {
  const ids = new Set<string>()
  const attempts = new Map<string, number>()
  messages.forEach((m, i) => {
    if (!inSameRoomBatch(m, settled)) return
    ids.add(m.id)
    const agentId = agentIdOf(m)!
    const before = messages[attempts.get(agentId) ?? -1]
    if (isCancelledReply(m)) {
      if (before && !isCompletedReply(before)) attempts.delete(agentId)
    } else if (isCompletedReply(m) || !members || members.some(member => member.agentId === agentId)) attempts.set(agentId, i)
  })
  for (const id of pending) if (ids.has(id)) return true
  return messages
    .slice(Math.max(-1, ...attempts.values()) + 1)
    .some(m => m.author.kind === 'agent' && m.triggerMessageId !== undefined && ids.has(m.triggerMessageId))
}
