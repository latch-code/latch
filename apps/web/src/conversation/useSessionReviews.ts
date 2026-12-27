import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppSnapshot,
  HostCatalog,
  SessionReview,
  SessionReviewList,
  SessionReviewScope,
  SessionReviewerRequest,
  TaskDetail,
} from '@latch-code/protocol'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useLasting } from '../hooks/useMounted.ts'
import { listReviewerOptions, parseReviewCommandArgument } from './sessionReviewModel.ts'

type CommandStarter = (argument?: string) => void
const commandStarters = new Map<string, CommandStarter>()

export function registerSessionReviewCommand(sessionId: string, starter: CommandStarter): () => void {
  commandStarters.set(sessionId, starter)
  return () => {
    if (commandStarters.get(sessionId) === starter) commandStarters.delete(sessionId)
  }
}

export function triggerSessionReviewCommand(sessionId: string | null | undefined, argument?: string): boolean {
  if (!sessionId) return false
  const starter = commandStarters.get(sessionId)
  if (!starter) return false
  starter(argument)
  return true
}

export interface StartSessionReviewOptions {
  scope?: SessionReviewScope
  turnMessageId?: string
  reviewer?: SessionReviewerRequest
  focus?: string
}

export function useSessionReviews({
  sessionId,
  detail,
  snapshot,
  catalog,
  enabled,
  onToast,
}: {
  sessionId: string | undefined
  detail: TaskDetail | null
  snapshot: AppSnapshot
  catalog: HostCatalog | null | undefined
  enabled: boolean
  onToast: (text: string, tone?: 'ok' | 'error') => void
}) {
  const api = useApi()
  const [reviews, setReviews] = useState<SessionReview[]>([])
  const [starting, setStarting] = useState(false)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const latestSessionRef = useRef<string | undefined>(sessionId)
  latestSessionRef.current = sessionId

  const summaries = useMemo(
    () => (sessionId ? (snapshot.sessionReviews ?? []).filter(item => item.sourceSessionId === sessionId) : []),
    [snapshot.sessionReviews, sessionId],
  )

  const summarySignature = useMemo(() => summaries.map(item => `${item.id}:${item.revision}:${item.status}`).join('|'), [summaries])

  const hasCompleted = summaries.some(item => item.status === 'completed' || item.status === 'applied')
  const settleTrigger = hasCompleted ? (detail?.summary.updatedAt ?? '') : ''

  useLasting(() => {
    setReviews([])
    setStarting(false)
    setBusyIds(new Set())
  }, [sessionId])

  useEffect(() => {
    if (!enabled || !sessionId) return
    if (!summaries.length) {
      setReviews(prev => (prev.length ? [] : prev))
      return
    }
    const controller = new AbortController()
    const targetId = sessionId
    void api<SessionReviewList>(`tasks/${encodeURIComponent(targetId)}/reviews`, { signal: controller.signal })
      .then(list => {
        if (latestSessionRef.current === targetId) setReviews(list.reviews)
      })
      .catch(() => {
        /* Transient disconnect or permission shift; next snapshot revision retries cleanly. */
      })
    return () => controller.abort()
  }, [enabled, sessionId, summarySignature, settleTrigger, summaries.length, api])

  const upsert = useCallback((next: SessionReview) => {
    setReviews(prev => {
      const idx = prev.findIndex(item => item.id === next.id)
      if (idx < 0) return [...prev, next]
      const copy = [...prev]
      copy[idx] = next
      return copy
    })
  }, [])

  const withBusy = useCallback(async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    setBusyIds(prev => new Set([...prev, id]))
    try {
      return await work()
    } finally {
      setBusyIds(prev => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [])

  const startReview = useCallback(
    async (options: StartSessionReviewOptions = {}): Promise<SessionReview | undefined> => {
      if (!sessionId || starting) return undefined
      setStarting(true)
      const targetId = sessionId
      try {
        const response = await api<{ review: SessionReview }>(`tasks/${encodeURIComponent(targetId)}/reviews`, {
          method: 'POST',
          timeoutMs: 60_000,
          body: {
            requestId: newRequestId(),
            ...(options.scope ? { scope: options.scope } : {}),
            ...(options.turnMessageId ? { turnMessageId: options.turnMessageId } : {}),
            ...(options.reviewer ? { reviewer: options.reviewer } : {}),
            ...(options.focus?.trim() ? { focus: options.focus.trim() } : {}),
          },
        })
        if (latestSessionRef.current === targetId) upsert(response.review)
        return response.review
      } catch (error) {
        onToast(errorMessage(error), 'error')
        return undefined
      } finally {
        if (latestSessionRef.current === targetId) setStarting(false)
      }
    },
    [sessionId, starting, upsert, onToast, api],
  )

  const stopReview = useCallback(
    async (reviewId: string): Promise<void> => {
      if (!sessionId) return
      const targetId = sessionId
      await withBusy(reviewId, async () => {
        try {
          const response = await api<{ review: SessionReview }>(
            `tasks/${encodeURIComponent(targetId)}/reviews/${encodeURIComponent(reviewId)}/stop`,
            {
              method: 'POST',
              body: { requestId: newRequestId() },
            },
          )
          if (latestSessionRef.current === targetId) upsert(response.review)
        } catch (error) {
          onToast(errorMessage(error), 'error')
        }
      })
    },
    [sessionId, withBusy, upsert, onToast, api],
  )

  const applyReview = useCallback(
    async (
      reviewId: string,
      options: { findingIds: string[]; note?: string; queue?: true },
    ): Promise<{ review: SessionReview; messageId?: string; queueId?: string } | undefined> => {
      if (!sessionId) return undefined
      const targetId = sessionId
      return withBusy(reviewId, async () => {
        try {
          const response = await api<{ review: SessionReview; messageId?: string; queueId?: string }>(
            `tasks/${encodeURIComponent(targetId)}/reviews/${encodeURIComponent(reviewId)}/apply`,
            {
              method: 'POST',
              timeoutMs: 30_000,
              body: {
                requestId: newRequestId(),
                findingIds: options.findingIds,
                ...(options.note?.trim() ? { note: options.note.trim() } : {}),
                ...(options.queue ? { queue: true } : {}),
              },
            },
          )
          if (latestSessionRef.current === targetId) upsert(response.review)
          return response
        } catch (error) {
          onToast(errorMessage(error), 'error')
          return undefined
        }
      })
    },
    [sessionId, withBusy, upsert, onToast, api],
  )

  const [previousOptions, rememberOptions] = useState<ReturnType<typeof listReviewerOptions>>([])
  const reviewerOptions = useMemo(
    () => listReviewerOptions(snapshot, catalog, detail?.summary, previousOptions),
    [snapshot, catalog, detail?.summary, previousOptions],
  )
  if (reviewerOptions !== previousOptions) rememberOptions(reviewerOptions)

  useEffect(() => {
    if (!enabled || !sessionId) return undefined
    return registerSessionReviewCommand(sessionId, argument => {
      const parsed = parseReviewCommandArgument(argument, reviewerOptions)
      void startReview(parsed)
    })
  }, [enabled, sessionId, reviewerOptions, startReview])

  // Merge lightweight snapshot summaries for any review whose full detail has not loaded yet so the live card mounts instantly.
  const mergedReviews = useMemo<SessionReview[]>(() => {
    if (!summaries.length && !reviews.length) return []
    const byId = new Map(reviews.map(item => [item.id, item]))
    const ordered: SessionReview[] = []
    for (const summary of summaries) {
      const full = byId.get(summary.id)
      if (full && full.revision >= summary.revision) {
        ordered.push(full)
      } else {
        ordered.push({
          ...summary,
          upToMessageId: full?.upToMessageId ?? summary.turnMessageId,
          findings: full?.findings ?? [],
          ...(full?.appliedFindingIds ? { appliedFindingIds: full.appliedFindingIds } : {}),
          ...(full?.skippedFindingIds ? { skippedFindingIds: full.skippedFindingIds } : {}),
        })
      }
    }
    for (const local of reviews) {
      if (!summaries.some(item => item.id === local.id)) ordered.push(local)
    }
    return ordered
  }, [summaries, reviews])

  return {
    reviews: mergedReviews,
    starting,
    busyIds,
    reviewerOptions,
    startReview,
    stopReview,
    applyReview,
  }
}
