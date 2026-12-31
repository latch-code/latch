import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import {
  AGENT_ROOM_LIMITS,
  ROOM_NO_REPLY_TEXT as NO_REPLY_TEXT,
  type AgentRoomMessage,
  type AgentRoomPlan,
  type AgentRoomQuestionControl,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'

const REMOTE_OFFLINE_WINDOW_MS = 10 * 60_000
const NO_REPLY_RE = /^\s*(?:\*\*|`)?\s*\[\[\s*LATCH_NO_REPLY\s*\]\]\s*(?:\*\*|`)?\s*[。.]?\s*$/iu

export type RoomTurnKind = 'direct' | 'call' | 'gather' | 'return'

export interface RoomQueuedTurn {
  agentId: string
  triggerMessageId: string
  relayDepth: number
}

export interface NextRoomStepOptions {
  /** Outward `call` batch cap per root person message (`room.relayLimit`). */
  limit?: number
  /** Explicit outward `call` batches used in the current window (`room.consecutiveBotTurns`); derived from `messages` when omitted. */
  callsUsed?: number
  /** True when the person explicitly pressed 「继续」 (`resume` / `continue-limit`) for this step. */
  resumed?: boolean
  /** In-memory queued turns (`deferredPosts` / `deferredRelays`) waiting behind an active turn. */
  queue?: readonly RoomQueuedTurn[]
  /** Current room member IDs; omitted means every agent referenced in `messages` is still in the room. */
  members?: readonly string[]
  /** Predicate for local available members (defaults to `!msg.remote` when omitted). */
  isLocalMember?: (agentId: string) => boolean
  /** Predicate for active native question tool waits (`questionCount(sessionId) > 0`). */
  isAsking?: (message: AgentRoomMessage) => boolean
  /** Whether remote reply bodies participate in room collaboration (`room.syncRemoteReplies !== false`). */
  syncRemoteReplies?: boolean
  /** Current timestamp in ms for checking the 10-minute remote offline auto-retry window. */
  nowMs?: number
}

export type NextRoomStep =
  | { kind: 'plan' }
  | { kind: 'wait'; waitingAgentIds: string[] }
  | {
      kind: 'wake'
      reason: 'call' | 'gather' | 'return'
      targets: Array<{ agentId: string; relayDepth: number }>
      triggerMessageId: string
      countsTowardLimit: boolean
    }
  | {
      kind: 'hold'
      reason: 'relay-limit' | 'person-spoke'
      wakeReason: 'call' | 'gather' | 'return'
      targets: Array<{ agentId: string; relayDepth: number }>
      triggerMessageId: string
    }
  | {
      kind: 'stop'
      reason: 'cancelled' | 'failed' | 'caller-left' | 'no-local-gatherer'
      failedAgentIds?: string[]
      callerAgentId?: string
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

/** A follow-up to a shared excerpt inherits its limits, including repeated clarification and relay turns. */
export function roomTurnScope(messages: readonly AgentRoomMessage[], triggerId: string) {
  let i = roomInstructionIndex(
    messages,
    messages.findIndex(m => m.id === triggerId),
  )
  const original = messages[i]
  const answer = original?.plan?.mode === 'answer' ? { answer: true as const } : {}
  while (i >= 0) {
    const entry = messages[i]
    if (entry.plan?.excerptOnly) return { reviewed: true, excerptOnly: true, ...answer }
    if (entry.plan?.mode !== 'clarify' && entry.plan?.mode !== 'answer')
      return { reviewed: !!original?.plan, excerptOnly: false, ...answer }
    while (--i >= 0 && messages[i].id !== entry.replyToId) {}
    i = roomInstructionIndex(messages, i)
  }
  // A missing ancestor cannot establish a broader grant.
  return { reviewed: true, excerptOnly: true, ...answer }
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
  const latest = room.messages.findLast(m => m.author.kind === 'person')
  const id = messageId ?? latest?.id
  if (!id) return
  const reviewed = checkReviewedDelivery(room, id, target, isLocal)
  // An earlier, unplanned message must not route the newest answer to an arbitrary member.
  if (!reviewed && latest?.plan?.mode !== 'answer') return
  if (
    !reviewed
    || !messageId
    || !['failed', 'unknown', 'cancelled'].includes(reviewed.entry.status ?? '')
    || room.messages
      .slice(reviewed.index + 1)
      .some(m => m.author.kind === 'person' || (m.author.kind === 'agent' && m.author.agentId === target))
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
  if (!plan) {
    // Only an unaddressed human message after the latest resumed/non-direct turn under this root holds automatic progression.
    if (!reply.remote && hasUnaddressedPersonPostSince(messages, idx, isLocal)) return []
    return mentions
  }
  // A newer human turn supersedes a manually planned round.
  if (!reply.remote && plan.mode !== 'answer' && messages.slice(idx + 1).some(m => m.author.kind === 'person')) return []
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

function isCompletedReply(reply: AgentRoomMessage): boolean {
  if (reply.author.kind !== 'agent') return false
  if (reply.remote) return reply.remote.status === 'completed'
  return reply.status === 'completed'
}

function isSilentReply(reply: AgentRoomMessage): boolean {
  const text = reply.text.trim()
  return text === NO_REPLY_TEXT || (text.length <= 64 && NO_REPLY_RE.test(text))
}

/** Outward hand-off targets on a completed reply: excludes self and upstream callers already waiting for a return. */
export function roomCallsOf(
  messages: readonly AgentRoomMessage[],
  reply: AgentRoomMessage,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): string[] {
  if (!isCompletedReply(reply) || isSilentReply(reply)) return []
  const selfId = reply.author.kind === 'agent' ? reply.author.agentId : undefined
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
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): string[] {
  if (post.author.kind !== 'person') return []
  if (post.mentions?.length) return [...post.mentions]
  if (post.plan?.responders?.length) return [...post.plan.responders]
  if (post.replyToId) {
    const quoted = byId.get(post.replyToId)
    if (quoted?.author.kind === 'agent' && !quoted.remote && (!isLocalMember || isLocalMember(quoted.author.agentId))) {
      return [quoted.author.agentId]
    }
  }
  return []
}

function hasUnaddressedPersonPostSince(
  messages: readonly AgentRoomMessage[],
  rootIdx: number,
  isLocalMember?: (agentId: string) => boolean,
  byId: ReadonlyMap<string, AgentRoomMessage> = indexRoomMessages(messages),
): boolean {
  const root = messages[rootIdx]
  if (!root) return false
  let floor = rootIdx
  for (let i = rootIdx + 1; i < messages.length; i += 1) {
    const entry = messages[i]!
    if (
      entry.author.kind === 'agent'
      && roomRootOf(messages, entry, byId)?.id === root.id
      && roomTurnKind(messages, entry, byId) !== 'direct'
    ) {
      floor = i
    }
  }
  for (let i = floor + 1; i < messages.length; i += 1) {
    const entry = messages[i]!
    if (
      entry.author.kind === 'person'
      && entry.plan?.mode !== 'decision'
      && roomAddressedByPerson(messages, entry, isLocalMember, byId).length === 0
    ) {
      return true
    }
  }
  return false
}

type RoomCollaborationMessage = AgentRoomMessage & {
  remoteDispatch?: { syncReply: boolean } | undefined
}

function classifyBatchMemberState(
  msg: RoomCollaborationMessage,
  options: NextRoomStepOptions,
): 'unsettled' | 'bad' | 'cancelled' | 'completed' | 'ignored' {
  if (msg.remote) {
    const syncOn = options.syncRemoteReplies !== false && msg.remoteDispatch?.syncReply !== false
    const rs = msg.remote.status
    if (rs === 'cancelled') return 'cancelled'
    if (!syncOn) return rs === 'completed' ? 'completed' : 'ignored'
    if (rs === 'completed') return 'completed'
    if (rs === 'failed' || rs === 'interrupted') return 'bad'
    if (rs === 'running' || rs === 'waiting-approval' || rs === 'unknown' || rs === 'prepared') return 'unsettled'
    if (rs === 'offline') {
      const nowMs = options.nowMs ?? Date.now()
      const atMs = Date.parse(msg.at)
      return Number.isFinite(atMs) && nowMs - atMs >= REMOTE_OFFLINE_WINDOW_MS ? 'bad' : 'unsettled'
    }
    return 'unsettled'
  }
  if (options.isAsking?.(msg)) return 'unsettled'
  const st = msg.status
  if (st === 'cancelled') return 'cancelled'
  if (st === 'sending' || st === 'running' || st === 'waiting-approval') return 'unsettled'
  if (st === 'failed' || st === 'unknown') return 'bad'
  return 'completed'
}

/**
 * Pure two-rule room collaboration state machine:
 * 1. A batch (`triggerMessageId` + `relayDepth`, including in-memory queued peers) settles completely before waking the next step.
 * 2. Completed or failed sub-tasks dispatched by an Agent return to the calling Agent; user-addressed ≥2 batches gather once via the first local member.
 */
export function nextRoomStep(
  messages: readonly RoomCollaborationMessage[],
  settledMessageId: string,
  options: NextRoomStepOptions = {},
): NextRoomStep {
  const byId = indexRoomMessages(messages)
  const reply = byId.get(settledMessageId)
  if (!reply || reply.author.kind !== 'agent') return { kind: 'stop', reason: 'cancelled' }
  const root = roomRootOf(messages, reply, byId)
  if (!root) return { kind: 'stop', reason: 'cancelled' }
  if (root.plan && root.plan.mode !== 'answer') return { kind: 'plan' }
  const trigger = reply.triggerMessageId ? byId.get(reply.triggerMessageId) : undefined
  if (!trigger) return { kind: 'stop', reason: 'cancelled' }

  const limit = options.limit ?? AGENT_ROOM_LIMITS.relayLimitDefault
  const resumed = options.resumed === true
  const memberSet = options.members ? new Set(options.members) : undefined
  const inRoom = (agentId: string) => !memberSet || memberSet.has(agentId)
  const isLocal = (msg: AgentRoomMessage) =>
    !msg.remote
    && msg.author.kind === 'agent'
    && inRoom(msg.author.agentId)
    && (!options.isLocalMember || options.isLocalMember(msg.author.agentId))

  const replyDepth = reply.relayDepth ?? 0
  const batchByAgent = new Map<string, AgentRoomMessage>()
  for (const entry of messages) {
    if (entry.author.kind === 'agent' && entry.triggerMessageId === reply.triggerMessageId && (entry.relayDepth ?? 0) === replyDepth) {
      if (classifyBatchMemberState(entry, options) === 'ignored' && entry.id !== reply.id) continue
      batchByAgent.set(entry.author.agentId, entry)
    }
  }
  const batch = [...batchByAgent.values()]
  const queued = [
    ...new Set(
      (options.queue ?? []).filter(q => q.triggerMessageId === reply.triggerMessageId && q.relayDepth === replyDepth).map(q => q.agentId),
    ),
  ].filter(agentId => !batchByAgent.has(agentId) && inRoom(agentId))

  const counted = batch.filter(m => {
    const state = classifyBatchMemberState(m, options)
    return state !== 'cancelled' && state !== 'ignored'
  })
  const waiting = [
    ...counted
      .filter(m => m.author.kind === 'agent' && inRoom(m.author.agentId) && classifyBatchMemberState(m, options) === 'unsettled')
      .map(m => (m.author as Extract<AgentRoomMessage['author'], { kind: 'agent' }>).agentId),
    ...queued,
  ]
  if (waiting.length > 0) return { kind: 'wait', waitingAgentIds: waiting }
  if (counted.length === 0) return { kind: 'stop', reason: 'cancelled' }

  const from = roomAskedBy(messages, reply, byId)
  if (!from) return { kind: 'stop', reason: 'cancelled' }
  const bad = counted.filter(m => classifyBatchMemberState(m, options) === 'bad')
  if (bad.length > 0 && from.author.kind === 'person') {
    return {
      kind: 'stop',
      reason: 'failed',
      failedAgentIds: bad.flatMap(m => (m.author.kind === 'agent' ? [m.author.agentId] : [])),
    }
  }

  // If every member in the batch explicitly replied with only `[[LATCH_NO_REPLY]]` and none failed, nobody added new material to gather or return.
  if (bad.length === 0 && counted.every(isSilentReply)) {
    return {
      kind: 'done',
      responderIds: counted.flatMap(m => (m.author.kind === 'agent' ? [m.author.agentId] : [])),
    }
  }

  const callerAgentId = from.author.kind === 'agent' ? from.author.agentId : undefined
  const back = callerAgentId !== undefined ? [{ agentId: callerAgentId, relayDepth: from.relayDepth ?? 0 }] : undefined
  if (callerAgentId !== undefined && !inRoom(callerAgentId)) {
    return { kind: 'stop', reason: 'caller-left', callerAgentId }
  }

  let wakeReason: 'call' | 'gather' | 'return'
  let targets: Array<{ agentId: string; relayDepth: number }>
  let countsTowardLimit = false

  if (batch.length > 1 || bad.length > 0) {
    if (back) {
      wakeReason = 'return'
      targets = back
    } else {
      const wants = counted.some(m => roomCallsOf(messages, m, byId).filter(inRoom).length > 0)
      const explicitMultiMention = (trigger.mentions?.length ?? 0) > 1 && batch.length > 1
      if (!explicitMultiMention && !wants) {
        return {
          kind: 'done',
          responderIds: counted.flatMap(m => (m.author.kind === 'agent' ? [m.author.agentId] : [])),
        }
      }
      const first = counted.find(isLocal)
      if (!first || first.author.kind !== 'agent') {
        return { kind: 'stop', reason: 'no-local-gatherer' }
      }
      wakeReason = 'gather'
      targets = [{ agentId: first.author.agentId, relayDepth: replyDepth }]
    }
  } else {
    const next = roomCallsOf(messages, reply, byId).filter(inRoom)
    if (next.length > 0) {
      const calls =
        options.callsUsed
        ?? new Set(
          messages
            .filter(
              m =>
                m.author.kind === 'agent'
                && m.triggerMessageId !== undefined
                && roomRootOf(messages, m, byId)?.id === root.id
                && roomTurnKind(messages, m, byId) === 'call',
            )
            .map(m => m.triggerMessageId!),
        ).size
      const callTargets = next.map(agentId => ({ agentId, relayDepth: replyDepth + 1 }))
      if (calls >= limit && !resumed) {
        return {
          kind: 'hold',
          reason: 'relay-limit',
          wakeReason: 'call',
          targets: callTargets,
          triggerMessageId: reply.id,
        }
      }
      wakeReason = 'call'
      targets = callTargets
      countsTowardLimit = true
    } else if (back) {
      wakeReason = 'return'
      targets = back
    } else {
      return { kind: 'done', responderIds: [reply.author.agentId] }
    }
  }

  const rootIdx = messages.findIndex(m => m.id === root.id)
  if (rootIdx >= 0 && !resumed && hasUnaddressedPersonPostSince(messages, rootIdx, options.isLocalMember, byId)) {
    return {
      kind: 'hold',
      reason: 'person-spoke',
      wakeReason,
      targets,
      triggerMessageId: reply.id,
    }
  }

  return {
    kind: 'wake',
    reason: wakeReason,
    targets,
    triggerMessageId: reply.id,
    countsTowardLimit,
  }
}
