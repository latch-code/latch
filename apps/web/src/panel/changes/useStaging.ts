import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  readsProjectFiles,
  type AppSnapshot,
  type GitDeliveryState,
  type GitHunkBase,
  type GitHunkDiff,
  type GitStageLinesResult,
  type GitStagingView,
  type TaskSummary,
} from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { useMounted } from '../../hooks/useMounted.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import { deliveryStateCache } from '../../core/sessionCache.ts'
import { useGitWrites } from '../gitWrites.tsx'
import { lineRefusal, retryEnds, selectionOf, STALE_CODES, type LinePick } from './staging.ts'

/** The Host gives a staging write two minutes; the page waits a little longer. */
const WAIT_MS = 150_000
/** 5xx answers that say the write never ran. */
const NOT_RUN = new Set(['git-receipt-unsaved', 'host-closing'])

export type StagingRead =
  | { kind: 'loading' }
  | { kind: 'ready'; state: GitDeliveryState }
  | { kind: 'denied' }
  | { kind: 'failed'; text: string }

/** A write whose answer never came: the retry sends the same request, body and all. */
export interface UnknownStaging {
  versioned?: true
  path: string
  url: string
  body: Record<string, unknown>
}

export interface StagingNote {
  path: string
  text: string
  tone: 'muted' | 'amber'
}

export type StagingEnd = 'done' | 'stale' | 'refused' | 'unknown'

export interface StagingWriteState {
  busy?: string
  unknown?: UnknownStaging
  note?: StagingNote
}

/** The signed-in shell owns unanswered writes, so closing a panel cannot discard the request. */
export function useStagingWrites(summary: TaskSummary | undefined, { host, device }: Pick<AppSnapshot, 'host' | 'device'>) {
  const api = useApi()
  const { staging, lines } = useGitWrites()
  const owner = JSON.stringify([host?.hostId, device.id])

  const sessionId = summary?.id
  const root = summary?.folders?.[0]?.path ?? summary?.cwd
  const key = readsProjectFiles(device.dataScope) && sessionId && root ? JSON.stringify([owner, sessionId, root]) : undefined
  const local = useSyncExternalStore(staging.subscribe, () => (key ? staging.get(key) : undefined))
  const selection = useSyncExternalStore(lines.subscribe, () => (key ? lines.get(key) : undefined))
  const state = selection ?? local
  const { busy, unknown } = state ?? {}
  const note = local?.note
  const mounted = useMounted()
  const currentScope = useStableCallback((group: typeof staging, target: string) => mounted.current && group === staging && target === key)
  const base = `tasks/${encodeURIComponent(sessionId ?? '')}/git`
  const send = async (write: UnknownStaging, retrying = false): Promise<StagingEnd> => {
    if (!key || !currentScope(staging, key)) return 'refused'
    const current = lines.get(key) ?? staging.get(key)
    if (current?.busy || (retrying ? current?.unknown !== write : !!current?.unknown)) return 'refused'
    const pending = write.versioned ? lines : staging
    const finish = (next: StagingWriteState) => {
      if (write.versioned) {
        // Feedback belongs to this grant only. A reply arriving after the panel closed
        // can still resolve its one request, never start a new operation.
        staging.put(key, next.note ? { note: next.note } : undefined)
        lines.put(key, next.unknown ? { unknown: next.unknown } : undefined)
      } else staging.put(key, next.unknown || next.note ? next : undefined)
    }
    if (write.versioned && staging.get(key)?.note) staging.put(key, undefined)
    pending.put(key, { busy: write.path, ...(retrying ? { unknown: write } : {}) })
    try {
      await api<GitStageLinesResult | { files: number }>(write.url, { method: 'POST', body: write.body, timeoutMs: WAIT_MS })
      finish({})
      return 'done'
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : ''
      if (!NOT_RUN.has(code) && (isUncertain(cause) || code === 'git-result-unknown')) {
        finish({ unknown: write })
        return 'unknown'
      }
      const details = cause instanceof ApiError ? cause.details : {}
      const stale = STALE_CODES.has(code)
      const keep = retrying && !retryEnds(code, details)
      finish({
        ...(keep ? { unknown: write } : {}),
        note: { path: write.path, text: lineRefusal(code, details) ?? errorMessage(cause), tone: stale ? 'muted' : 'amber' },
      })
      return stale ? 'stale' : 'refused'
    }
  }

  return {
    busy,
    unknown,
    note,
    writeLines: (kind: 'stage' | 'unstage', path: string, hunkBase: GitHunkBase, pick: LinePick) =>
      send({
        versioned: true,
        path,
        url: `${base}/${kind}-lines`,
        body: { requestId: newRequestId(), path, base: hunkBase, ...selectionOf(pick) },
      }),
    writeWhole: (kind: 'stage' | 'unstage', path: string) =>
      send({ path, url: `${base}/${kind}`, body: { requestId: newRequestId(), paths: [path] } }),
    retry: () => (unknown ? send(unknown, true) : Promise.resolve<StagingEnd>('done')),
    abandon: () => {
      if (!key || !currentScope(staging, key) || !unknown || busy || (lines.get(key) ?? staging.get(key)) !== state) return
      staging.put(key, undefined)
      if (unknown.versioned) lines.put(key, undefined)
    },
  }
}

/** Read limits and open diffs only while a staging view is active. */
export function useStaging(
  sessionId: string,
  poke: string,
  offline: boolean,
  active: boolean,
  writes: ReturnType<typeof useStagingWrites>,
) {
  const api = useApi()
  const base = `tasks/${encodeURIComponent(sessionId)}/git`
  const [readState, setReadState] = useState<{ sessionId: string; read: StagingRead }>(() => {
    const cached = deliveryStateCache.get(sessionId)
    return { sessionId, read: cached ? { kind: 'ready', state: cached } : { kind: 'loading' } }
  })
  const cachedState = deliveryStateCache.get(sessionId)
  const read: StagingRead =
    readState.sessionId === sessionId ? readState.read : cachedState ? { kind: 'ready', state: cachedState } : { kind: 'loading' }
  const setRead = useCallback(
    (next: StagingRead | ((previous: StagingRead) => StagingRead)) => {
      setReadState(current => {
        const previous =
          current.sessionId === sessionId
            ? current.read
            : (() => {
                const hit = deliveryStateCache.get(sessionId)
                return hit ? ({ kind: 'ready', state: hit } as const) : ({ kind: 'loading' } as const)
              })()
        return { sessionId, read: typeof next === 'function' ? next(previous) : next }
      })
    },
    [sessionId],
  )
  const [revision, setRevision] = useState(0)
  const reading = useRef(0)
  const inflight = useRef<AbortController | null>(null)
  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const mine = ++reading.current
      if (!signal) {
        inflight.current?.abort()
        inflight.current = new AbortController()
      }
      const activeSignal = signal ?? inflight.current?.signal
      try {
        const state = await api<GitDeliveryState>(base, activeSignal ? { signal: activeSignal } : {})
        if (mine !== reading.current || activeSignal?.aborted) return
        deliveryStateCache.set(sessionId, state)
        setRead({ kind: 'ready', state })
      } catch (cause) {
        if (mine !== reading.current || activeSignal?.aborted) return
        if (cause instanceof ApiError && cause.code === 'file-scope') {
          deliveryStateCache.delete(sessionId)
          setRead({ kind: 'denied' })
        } else
          setRead(current =>
            current.kind === 'ready' || current.kind === 'denied' ? current : { kind: 'failed', text: errorMessage(cause) },
          )
      } finally {
        if (mine === reading.current && !activeSignal?.aborted) setRevision(value => value + 1)
      }
    },
    [api, base, sessionId, setRead],
  )

  useEffect(() => {
    if (!active || offline || writes.busy) return undefined
    const controller = new AbortController()
    let lastBackAt = 0
    const back = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastBackAt < 1_500) return
      lastBackAt = now
      void reload(controller.signal)
    }
    void reload(controller.signal)
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    return () => {
      reading.current++
      controller.abort()
      inflight.current?.abort()
      inflight.current = null
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('focus', back)
    }
  }, [reload, poke, offline, active, writes.busy])

  const diff = useCallback(
    (view: GitStagingView, path: string, signal: AbortSignal) =>
      api<GitHunkDiff>(`${base}/diff?${new URLSearchParams({ view, path }).toString()}`, { signal }),
    [api, base],
  )
  return {
    ...writes,
    read,
    revision,
    reload,
    diff,
    abandon: () => {
      writes.abandon()
      if (active && !offline && !writes.busy) void reload()
    },
  }
}
