import { z } from 'zod'
import { readsProjectFiles, type CollaborationCheck, type CollaborationReceipt, type HostFeatures } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { MSG_ID_RE, ROOM_ID_RE, type AgentRoomStore } from '../agent-rooms.ts'
import { roomQuestionPayloadHash } from '../room-collaboration.ts'
import { itemIsPrivate, type WorkItemStore } from '../work-items.ts'
import type { SessionReviews } from '../session-reviews.ts'
import type { SessionFollows } from '../session-follows.ts'
import { json, jsonBody } from '../http-util.ts'
import type { RouteContext, RouteModule } from './registry.ts'

const requestId = z.string().uuid()
const roomId = z.string().regex(ROOM_ID_RE)
const messageId = z.string().regex(MSG_ID_RE)
const check = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('follow'), requestId }),
  z.strictObject({ kind: z.literal('task'), requestId, roomId, messageId }),
  z.strictObject({ kind: z.literal('proofReview'), requestId, itemId: z.string().regex(/^itm_[A-Za-z0-9_-]{22}$/u) }),
  z.strictObject({ kind: z.literal('rework'), requestId, itemId: z.string().regex(/^itm_[A-Za-z0-9_-]{22}$/u) }),
  z.strictObject({ kind: z.enum(['ignore-question', 'restore-question']), requestId, roomId, messageId }),
  z.strictObject({ kind: z.literal('review'), requestId, itemId: z.string().regex(/^itm_[A-Za-z0-9_-]{22}$/u) }),
  z.strictObject({
    kind: z.literal('post'),
    requestId,
    roomId,
    replyToId: messageId.optional(),
    mode: z.enum(['single', 'parallel', 'relay', 'clarify', 'decision', 'answer']),
  }),
])

interface Deps {
  rooms: () => AgentRoomStore
  work: WorkItemStore
  follows: SessionFollows
  reviews: () => SessionReviews
}

/** A reload can read this device's published receipt only. No replay, background dispatch, or private content. */
export function collaborationReceipts(context: RouteContext, deps: Deps): RouteModule {
  function recorded(deviceId: string, query: CollaborationCheck, full: boolean) {
    if (query.kind === 'follow') return deps.follows.recorded(deviceId, query.requestId)
    if (query.kind === 'post' || query.kind === 'ignore-question' || query.kind === 'restore-question') {
      const room = deps.rooms().get(query.roomId)
      const result = room?.receipts.find(r => r.deviceId === deviceId && r.requestId === query.requestId)
      if (query.kind !== 'post')
        return result?.resultId === query.messageId && result.payloadHash === roomQuestionPayloadHash(query.kind, query.messageId)
      const message = result?.resultId ? room?.messages.find(m => m.id === result.resultId) : undefined
      return (
        message?.author.kind === 'person'
        && message.requestId === query.requestId
        && message.plan?.mode === query.mode
        && message.replyToId === query.replyToId
      )
    }
    if (query.kind === 'proofReview') {
      const item = deps.work.get(query.itemId)
      if (!item || (!full && itemIsPrivate(item, id => context.hub.agentPrivate(id)))) return false
      return item.sessionIds.some(session => deps.reviews().recordedStart(session, deviceId, query.requestId, full))
    }
    const receipt = deps.work.receipt(query.kind === 'task' ? 'create' : query.kind, deviceId, query.requestId)
    if (!receipt?.itemId || receipt.state !== 'done') return false
    const item = deps.work.get(receipt.itemId)
    if (!item || (!full && itemIsPrivate(item, id => context.hub.agentPrivate(id)))) return false
    return 'itemId' in query
      ? item.id === query.itemId
      : item.roomSource?.roomId === query.roomId && item.roomSource.messageId === query.messageId
  }
  return {
    features: caller =>
      (caller.device?.scopes.includes('run') && readsProjectFiles(caller.device.dataScope)
        ? { collaborationReceipts: true }
        : {}) satisfies HostFeatures,
    async route({ req, res, caller, path, method }) {
      if (method !== 'POST' || path !== '/link/api/agent-context/receipt') return false
      context.requireScope(caller, 'view')
      context.requireScope(caller, 'run')
      const deviceId = caller.device.id
      context.limits.classC.take(deviceId)
      const query = check.parse(await jsonBody(req, 1024))
      context.recheck(caller, 'view')
      context.recheck(caller, 'run')
      const scope = context.devices.get(deviceId)?.dataScope
      if (!readsProjectFiles(scope) || (!('itemId' in query) && scope !== 'all'))
        throw new AppError(403, 'agent-scope-required', '需要对应的数据权限才能核对原操作。')
      json(res, {
        requestId: query.requestId,
        kind: query.kind,
        recorded: recorded(deviceId, query, scope === 'all'),
      } satisfies CollaborationReceipt)
      return true
    },
  }
}
