import { useMemo, useRef } from 'react'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { projectTurns, sameData, type TranscriptProjection } from '../conversation.ts'
import { useLocale, type Locale } from '../core/i18n.ts'

const EMPTY_PROJECTION = projectTurns([])

/**
 * Reuses exact previous `Message` object identities for unchanged messages across fresh HTTP/SSE snapshots so memoized
 * rows (`ToolCard`, `MessageRow`, `TurnView`) and `WeakMap` caches hit O(1) reference equality during long runs.
 */
function stabilizeMessages(
  previousById: ReadonlyMap<string, Message>,
  next: Message[],
): { messages: Message[]; byId: Map<string, Message> } {
  const byId = new Map<string, Message>()
  let reused = false
  const out = next.map(message => {
    const prior = previousById.get(message.id)
    if (prior !== undefined && sameData(prior, message)) {
      reused = true
      byId.set(prior.id, prior)
      return prior
    }
    byId.set(message.id, message)
    return message
  })
  return { messages: reused ? out : next, byId }
}

/** Both the transcript and its navigation read the same committed turns. */
export function useTranscriptProjection(detail: TaskDetail | null): TranscriptProjection {
  const sessionId = detail?.summary.id
  const messages = detail?.messages
  const locale = useLocale()
  const last = useRef<{
    sessionId: string
    messages: Message[]
    byId: Map<string, Message>
    locale: Locale
    projection: TranscriptProjection
  } | null>(null)
  return useMemo(() => {
    if (sessionId === undefined || !messages) {
      last.current = null
      return EMPTY_PROJECTION
    }
    const previous = last.current?.sessionId === sessionId ? last.current : undefined
    // Old Hosts can send the whole history with each fragment. Keep the projection if only the live tail changed.
    if (previous && previous.locale === locale && sameData(previous.messages, messages)) return previous.projection
    const stabilized = previous
      ? stabilizeMessages(previous.byId, messages)
      : { messages, byId: new Map(messages.map(message => [message.id, message])) }
    const projection = projectTurns(stabilized.messages, previous?.projection.turns)
    last.current = { sessionId, messages: stabilized.messages, byId: stabilized.byId, locale, projection }
    return projection
  }, [locale, messages, sessionId])
}
