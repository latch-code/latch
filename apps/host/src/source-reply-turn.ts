import { z } from 'zod'
import { parsePluginReplyFence, type TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { sha256Hex } from '@latch-code/core/node-kit'
import { workPostTurn } from './work-threads.ts'
import { validPluginReplyText, type PluginReplies } from './plugin-replies.ts'

const mutation = z.strictObject({
  requestId: z.string().uuid(),
  baseRevision: z.number().int().nonnegative(),
})
export const sourceReplyDraftSchema = mutation.extend({ text: z.string().min(1).max(4000) })
export const sourceReplyDecisionSchema = mutation.extend({ decision: z.enum(['allow', 'reject']) })
export const sourceReplyPolicySchema = mutation.extend({ mode: z.enum(['review', 'direct']) })
export const sourceReplyDeciderSchema = mutation.extend({ mode: z.enum(['on', 'off']) })

/** Only a whole, explicitly marked final answer is offered for review. Ordinary assistant prose stays in Latch. */
export async function collectSourceReplyDrafts(
  store: PluginReplies,
  sessionId: string,
  readDetail: () => Promise<TaskDetail>,
  isNativeCodex: (harnessId: string) => boolean,
  offer: (
    input: { id: string; sessionId: string; requestId: string; baseRevision: number; text: string },
    reviewOnly: boolean,
  ) => Promise<void>,
): Promise<void> {
  const available = store.summaries(sessionId).filter(reply => reply.status === 'available')
  if (!available.length) return
  const detail = await readDetail()
  for (const reply of available) {
    const turn = workPostTurn(detail, reply.turnRequestId)
    if (!turn || turn.live || turn.rows.some(row => row.interrupted || (row.role === 'system' && row.errorCode))) continue
    // Some drivers do not report a turn ID. The most recent input still owns the running tail of the transcript.
    if (
      detail.messages.findLast(row => row.role === 'user' && !row.steered)?.requestId === reply.turnRequestId
      && detail.summary.status !== 'idle'
    )
      continue
    const answer = turn.rows.findLast(row => row.role === 'assistant')
    if (!answer || answer.imported || answer.clipped?.includes('text') || (answer.state && answer.state !== 'completed')) continue
    if (answer.codexPhase === 'commentary' || answer.codexPhase === 'partial_answer' || answer.codexPhase === 'unconfirmed') continue
    const text = parsePluginReplyFence(answer.text)
    if (!text || !validPluginReplyText(text)) continue
    try {
      await offer(
        { id: reply.id, sessionId, requestId: reply.turnRequestId, baseRevision: reply.revision, text },
        answer.codexPhase === 'unknown'
          || (answer.codexPhase === undefined && isNativeCodex(detail.summary.account ?? detail.summary.harnessId)),
      )
    } catch (error) {
      // An edit or decision in another window wins over a suggestion.
      if (!(error instanceof AppError && error.status === 409)) throw error
    }
  }
}

/** A partial listing or unreadable candidate must not make a new topic look unique. Continuations
 * already have one Host-chosen session. An old binding without a prompt hash stays unassociated. */
export async function recoverSourceReplyBindings(
  store: PluginReplies,
  list: (owners: ReadonlySet<string>) => Promise<{ complete: boolean; topics: { id: string; agentId: string }[] }>,
  detail: (id: string) => Promise<Pick<TaskDetail, 'messages'>>,
): Promise<void> {
  const pending = store.unattached()
  if (!pending.length) return
  const { complete, topics } = await list(new Set(pending.map(row => row.agentId)))
  const matches = new Map<string, string | null>()
  for (const topic of topics) {
    const candidates = pending.filter(
      row => row.agentId === topic.agentId && (row.continuedSessionId ? row.continuedSessionId === topic.id : complete),
    )
    if (!candidates.length) continue
    const history = await detail(topic.id).catch(() => undefined)
    const inputs = history?.messages.filter(message => message.role === 'user' && !message.steered)
    for (const row of candidates) {
      if (!inputs) {
        matches.set(row.requestId, null)
        continue
      }
      const seen = inputs.filter(message => message.requestId === row.requestId)
      if (!seen.length) continue
      const input = seen[0]!
      if (
        matches.has(row.requestId)
        || seen.length !== 1
        || input.imported
        || input.clipped?.includes('text')
        || (!row.continuedSessionId && input !== inputs[0])
        || sha256Hex(input.text) !== row.promptHash
      ) {
        matches.set(row.requestId, null)
      } else {
        matches.set(row.requestId, topic.id)
      }
    }
  }
  for (const [requestId, id] of matches) if (id) await store.attach(requestId, id)
}
