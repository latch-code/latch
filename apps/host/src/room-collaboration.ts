import { z } from 'zod'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import {
  AGENT_ROOM_LIMITS,
  roomQuestions,
  type AgentRoomMessage,
  type AgentRoomPlan,
  type AgentRoomQuestionControl,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'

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

/** A status report that merely addresses the person must not create a new decision. */
export function asksPerson(text: string, addressed: boolean) {
  return (
    addressed
    && /[?？]|(?:请|需要|等).{0,15}(?:确认|决[定策]|选择|拍板|回复|答复|批准|选一)|怎么(?:做|处理)|\b(?:decide|choose|confirm|which one)\b/iu.test(
      text,
    )
  )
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
    if (plan.mode === 'decision' || plan.mode === 'clarify' || plan.mode === 'answer') {
      const question = roomQuestions(room.messages).find(m => m.id === replyToId && !m.questionState?.ignored)
      if (!question || question.author.kind !== 'agent')
        throw new AppError(409, 'room-question-changed', '原问题已处理或不可用，请查看最新讨论。')
      if (plan.mode === 'answer') {
        const authorId = question.author.agentId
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
  if (reply.author.kind !== 'agent' || reply.asksPerson) return []
  const agent = reply.author.agentId
  idx = roomInstructionIndex(messages, idx)
  if (idx < 0) return []
  // A newer human turn supersedes even a late unplanned reply. Never resume a superseded local chain.
  if (!reply.remote && messages.slice(idx + 1).some(m => m.author.kind === 'person' || m.asksPerson)) return []
  const plan = messages[idx].plan
  if (!plan) return mentions
  if (!sameAudience(plan, room)) return []
  // An answer starts a new, member-led discussion inside the room the person saw.
  if (plan.mode === 'answer') return mentions.filter(id => id !== agent && plan.audience.includes(id) && isLocal(id))
  if (plan.mode !== 'relay') return []
  const pos = plan.responders.indexOf(agent)
  const next = plan.responders[pos + 1]
  if (pos === -1 || !next || !isLocal(next)) return []
  return [next]
}
