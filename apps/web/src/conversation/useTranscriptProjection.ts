import { useMemo, useRef } from 'react'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { projectTurns, sameData, type TranscriptProjection } from '../conversation.ts'
import { useLocale, type Locale } from '../core/i18n.ts'

const EMPTY_PROJECTION = projectTurns([])

/**
 * Reuses exact previous `Message` (and nested `subagent.steps`) object identities across fresh HTTP/SSE snapshots so
 * memoized rows (`ToolCard`, `SubagentRow`, `MessageRow`, `TurnView`) and `WeakMap` caches hit O(1) identity checks
 * even when a 100+-step subagent updates only its tail step.
 */
function stabilizeMessage(prior: Message, next: Message): Message {
  if (prior === next || sameData(prior, next)) return prior
  if (!prior.subagent || !next.subagent || prior.subagent.steps.length === 0 || next.subagent.steps.length === 0) return next
  const priorSteps = new Map<string, Message>()
  for (const step of prior.subagent.steps) priorSteps.set(step.id, step)
  let reusedStep = false
  let sameSteps = prior.subagent.steps.length === next.subagent.steps.length
  const steps = next.subagent.steps.map((step, index) => {
    const before = priorSteps.get(step.id)
    const kept = before !== undefined ? stabilizeMessage(before, step) : step
    if (kept !== step) reusedStep = true
    if (sameSteps && kept !== prior.subagent!.steps[index]) sameSteps = false
    return kept
  })
  if (!reusedStep) return next
  return { ...next, subagent: { ...next.subagent, steps: sameSteps ? prior.subagent.steps : steps } }
}

function stabilizeMessages(
  previousById: ReadonlyMap<string, Message>,
  previousMessages: readonly Message[],
  next: Message[],
): { messages: Message[]; byId: Map<string, Message>; unchanged: boolean } {
  const byId = new Map<string, Message>()
  let reused = false
  let unchanged = previousMessages.length === next.length
  const out = next.map((message, index) => {
    const prior = previousById.get(message.id)
    const kept = prior !== undefined ? stabilizeMessage(prior, message) : message
    if (kept !== message) reused = true
    if (unchanged && kept !== previousMessages[index]) unchanged = false
    byId.set(kept.id, kept)
    return kept
  })
  return { messages: unchanged ? (previousMessages as Message[]) : reused ? out : next, byId, unchanged }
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
export function useTranscriptProjection(detail: TaskDetail | null, messages = detail?.messages): TranscriptProjection {
  const sessionId = detail?.summary.id
  const locale = useLocale()
  const cache = useRef<Map<string, CachedProjection>>(new Map())
  return useMemo(() => {
    if (sessionId === undefined || !messages) return EMPTY_PROJECTION
    const previous = cache.current.get(sessionId)
    // Fast O(1) hit when returning to a warm session with the exact cached messages array.
    if (previous && previous.locale === locale && previous.rawMessages === messages) {
      cache.current.delete(sessionId)
      cache.current.set(sessionId, previous)
      return previous.projection
    }
    const stabilized = previous
      ? stabilizeMessages(previous.byId, previous.messages, messages)
      : { messages, byId: new Map(messages.map(message => [message.id, message])), unchanged: false }
    if (previous && previous.locale === locale && stabilized.unchanged) {
      previous.rawMessages = messages
      cache.current.delete(sessionId)
      cache.current.set(sessionId, previous)
      return previous.projection
    }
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
