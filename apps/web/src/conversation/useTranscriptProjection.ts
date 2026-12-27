import { useLayoutEffect, useMemo, useState } from 'react'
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
    if (unchanged && (kept !== prior || previousMessages[index]?.id !== message.id)) unchanged = false
    byId.set(kept.id, kept)
    return kept
  })
  return { messages: reused ? out : next, byId, unchanged }
}

interface CachedProjection {
  sessionId: string
  rawMessages: Message[]
  byId: Map<string, Message>
  locale: Locale
  projection: TranscriptProjection
}

// The detail store owns the memory budget. Each entry lives as long as its exact HTTP or stream body.
// Only the committed transcript has a strong reference, to stabilize rows across successive deltas.
class ProjectionCache {
  private readonly entries = new WeakMap<Message[], CachedProjection>()
  private last: CachedProjection | undefined

  read(sessionId: string | undefined, messages: Message[] | undefined, locale: Locale): CachedProjection | undefined {
    if (sessionId === undefined || !messages) return undefined
    const hit = this.entries.get(messages)
    if (hit?.sessionId === sessionId && hit.locale === locale) return hit
    const previous = this.last?.sessionId === sessionId ? this.last : undefined
    const stabilized = previous
      ? stabilizeMessages(previous.byId, previous.rawMessages, messages)
      : { messages, byId: new Map(messages.map(message => [message.id, message])), unchanged: false }
    const projection =
      previous && previous.locale === locale && stabilized.unchanged
        ? previous.projection
        : projectTurns(stabilized.messages, previous?.projection.turns)
    return { sessionId, rawMessages: messages, byId: stabilized.byId, locale, projection }
  }

  commit(next: CachedProjection | undefined) {
    this.last = next
    if (next) this.entries.set(next.rawMessages, next)
  }
}

/** Both the transcript and its navigation read the same committed turns. */
export function useTranscriptProjection(detail: TaskDetail | null, messages = detail?.messages): TranscriptProjection {
  const sessionId = detail?.summary.id
  const locale = useLocale()
  const [cache] = useState(() => new ProjectionCache())
  const next = useMemo(() => cache.read(sessionId, messages, locale), [cache, locale, messages, sessionId])
  useLayoutEffect(() => cache.commit(next), [cache, next])
  return next?.projection ?? EMPTY_PROJECTION
}
