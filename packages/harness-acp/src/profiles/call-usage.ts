import { z } from 'zod'
import type { TurnTokens } from '../protocol.ts'
import type { SessionUpdate } from './types.ts'

/** A whole count a sum of them can still hold exactly; anything else is not a count. */
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const more = count.optional().catch(undefined)
const callMeta = z.object({
  _meta: z.object({
    usage: z.object({ inputTokens: count, outputTokens: count, cachedReadTokens: more, cachedWriteTokens: more, thoughtTokens: more }),
  }),
})

/** The tokens of one model call, as the `_meta.usage` of an empty `agent_message_chunk`: the cached input counted in. */
export function metaCallUsage(update: SessionUpdate): TurnTokens | undefined {
  if (update.sessionUpdate !== 'agent_message_chunk') return undefined
  const usage = callMeta.safeParse(update).data?._meta.usage
  return usage && (Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined)) as TurnTokens)
}
