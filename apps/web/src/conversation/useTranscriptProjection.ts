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

const PROJECTION_CACHE_LIMIT = 16

interface CachedProjection {
  rawMessages: Message[]
  messages: Message[]
  byId: Map<string, Message>
  locale: Locale
  projection: TranscriptProjection
}

/** Both the transcript and its navigation read the same committed turns. */
export function useTranscriptProjection(detail: TaskDetail | null): TranscriptProjection {
  const sessionId = detail?.summary.id
  const messages = detail?.messages
  const locale = useLocale()
  const cache = useRef<Map<string, CachedProjection>>(new Map())
  return useMemo(() => {
    if (sessionId === undefined || !messages) return EMPTY_PROJECTION
    const previous = cache.current.get(sessionId)
    // Fast O(1) hit when returning to a warm session with the exact cached messages array, or unchanged history on live ticks.
    if (previous && previous.locale === locale && (previous.rawMessages === messages || sameData(previous.messages, messages))) {
      previous.rawMessages = messages
      cache.current.delete(sessionId)
      cache.current.set(sessionId, previous)
      return previous.projection
    }
    const stabilized = previous
      ? stabilizeMessages(previous.byId, messages)
      : { messages, byId: new Map(messages.map(message => [message.id, message])) }
    const projection = projectTurns(stabilized.messages, previous?.projection.turns)
    cache.current.delete(sessionId)
    cache.current.set(sessionId, {
      rawMessages: messages,
      messages: stabilized.messages,
      byId: stabilized.byId,
      locale,
      projection,
    })
    while (cache.current.size > PROJECTION_CACHE_LIMIT) {
      const oldest = cache.current.keys().next().value
      if (oldest === undefined) break
      cache.current.delete(oldest)
    }
    return projection
  }, [locale, messages, sessionId])
}
