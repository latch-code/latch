import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  GitAbortResult,
  GitCommitResult,
  GitDeliveryState,
  GitFetchResult,
  GitPullResult,
  GitPushResult,
  GitStageResult,
} from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { deliveryStateCache, workbenchDeliveryCache } from '../../core/sessionCache.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { useGitWrites, useGitRequest } from '../gitWrites.tsx'
import { failureDetails, writeEnd, type FailureDetails, type WriteEnd } from './model.ts'

/** The Host gives a commit with its hooks 10 minutes, a push and a stage 2; the page waits a little longer than that. */
const WAIT_MS = { stage: 150_000, commit: 630_000, push: 150_000, fetch: 150_000, pull: 300_000, abort: 150_000 } as const
/** Only while a write is under way and the tab is on screen: the hook Git is running changes without an event. */
const FOLLOW_MS = 1_500
const ACTIVE = new Set(['running', 'waiting-approval'])
/** 5xx answers that say the write never ran. */
const NOT_RUN = new Set(['git-receipt-unsaved', 'host-closing'])
const uncertainWrite = (cause: unknown) =>
  !(cause instanceof ApiError && NOT_RUN.has(cause.code))
  && (isUncertain(cause) || (cause instanceof ApiError && cause.code === 'git-result-unknown'))

export type DeliveryRead =
  | { kind: 'loading' }
  | { kind: 'ready'; state: GitDeliveryState }
  /** The device's data scope does not cover the session's files: the list is locked, a commit and a push are not. */
  | { kind: 'denied' }
  | { kind: 'failed'; code: string; text: string }

/** A refusal or failure of the last write, by its fixed reason. */
export interface DeliveryFailure extends FailureDetails {
  code: string
  text: string
  kind: 'stage' | 'unstage' | 'commit' | 'push' | SyncKind
}

/** The writes that are safe to repeat: no receipt, and an answer that never came is settled by reading the state again. */
export type SyncKind = 'fetch' | 'pull' | 'abort'

/** A commit or push whose answer never came: the retry sends the same request, body and all. */
export interface UnknownWrite {
  /** Only the originating one-press action can continue to another step after a retry. */
  origin?: symbol
  kind: 'commit' | 'push'
  requestId: string
  body: Record<string, unknown>
}

/** `at`: when the answer came, so a later edit of a file can mark it 「需要复验」. */
export type DeliveryOutcome =
  | { kind: 'committed'; result: GitCommitResult; at: number }
  | { kind: 'pushed'; result: GitPushResult; at: number }
  | { kind: 'fetched'; result: GitFetchResult; at: number }
  | { kind: 'pulled'; result: GitPullResult; at: number }
  | { kind: 'aborted'; result: GitAbortResult; at: number }

export interface DeliveryWrites {
  stage(paths: string[]): void
  unstage(paths: string[]): void
  commit(message: string, skipHooks: boolean): Promise<WriteEnd>
  push(): Promise<WriteEnd>
  fetch(): Promise<'done' | 'failed'>
  pull(): Promise<'done' | 'failed'>
  abort(operation: GitAbortResult['operation']): Promise<'done' | 'failed'>
  /** Undefined when nothing was pending. */
  retry(): Promise<WriteEnd | undefined>
  abandon(): void
}

interface Queued {
  kind: 'stage' | 'unstage'
  paths: string[]
  requestId: string
}

/**
 * The session repository's state and its writes. The state is read when the tab opens, after each write, when a turn
 * ends, when the window comes back and when the Host says the session changed; while a write is under way it is read
 * again every 1.5 s for the hook it runs. Nothing is read while the tab is hidden.
 */
export function useDelivery(input: {
  sessionId: string
  folderId?: string | undefined
  status: string
  /** The Host's revision of the session: a write from another device moves it. */
  revision?: number | undefined
  open: boolean
  offline: boolean
}) {
  const api = useApi()
  const { sessionId, folderId, status, revision, open, offline } = input
  const query = folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''
  const base = `tasks/${encodeURIComponent(sessionId)}/git`
  const cacheKey = folderId ? `${sessionId}\0${folderId}` : sessionId
  const [readState, setReadState] = useState<{ cacheKey: string; read: DeliveryRead }>(() => {
    const cached = deliveryStateCache.get(cacheKey)
    return { cacheKey, read: cached ? { kind: 'ready', state: cached } : { kind: 'loading' } }
  })
  const cachedState = deliveryStateCache.get(cacheKey)
  const read: DeliveryRead =
    readState.cacheKey === cacheKey ? readState.read : cachedState ? { kind: 'ready', state: cachedState } : { kind: 'loading' }
  const setRead = useCallback(
    (next: DeliveryRead | ((previous: DeliveryRead) => DeliveryRead)) => {
      setReadState(current => {
        const previous =
          current.cacheKey === cacheKey
            ? current.read
            : (() => {
                const hit = deliveryStateCache.get(cacheKey)
                return hit ? ({ kind: 'ready', state: hit } as const) : ({ kind: 'loading' } as const)
              })()
        return { cacheKey, read: typeof next === 'function' ? next(previous) : next }
      })
    },
    [cacheKey],
  )
  const [queue, setQueue] = useState<Queued[]>([])
  const [syncing, setSyncing] = useState<SyncKind>()
  const [origin] = useState(() => Symbol())
  const request = useGitRequest(useGitWrites().delivery, cacheKey)
  const writing = request.sending?.kind ?? syncing
  const unknown = request.unknown
  const [failure, setFailure] = useState<DeliveryFailure>()
  const [outcome, setOutcome] = useState<DeliveryOutcome>()
  const asked = useRef(0)
  const inflight = useRef<AbortController | null>(null)
  const openRef = useRef(open)
  useEffect(() => {
    openRef.current = open
  }, [open])

  useLasting(() => {
    setQueue([])
    setFailure(undefined)
    setOutcome(undefined)
  }, [cacheKey])

  /** The state as read now, for a caller that goes on from it; undefined when the read failed. */
  const load = useCallback(
    async (signal?: AbortSignal): Promise<GitDeliveryState | undefined> => {
      const mine = ++asked.current
      if (!signal) {
        inflight.current?.abort()
        inflight.current = new AbortController()
      }
      const activeSignal = signal ?? inflight.current?.signal
      try {
        const state = await api<GitDeliveryState>(`${base}${query}`, activeSignal ? { signal: activeSignal } : {})
        if (mine === asked.current && !activeSignal?.aborted) {
          deliveryStateCache.set(cacheKey, state)
          setRead({ kind: 'ready', state })
        }
        return state
      } catch (cause) {
        if (mine !== asked.current || activeSignal?.aborted) return undefined
        if (cause instanceof ApiError && cause.code === 'file-scope') {
          deliveryStateCache.delete(cacheKey)
          setRead({ kind: 'denied' })
        }
        // A refresh that failed keeps the state it was refreshing.
        else
          setRead(previous =>
            previous.kind === 'ready' || previous.kind === 'denied'
              ? previous
              : { kind: 'failed', code: cause instanceof ApiError ? cause.code : 'request-failed', text: errorMessage(cause) },
          )
        return undefined
      }
    },
    [api, base, query, cacheKey, setRead],
  )

  // Opening the tab reads it; so does coming back to it.
  useEffect(() => {
    if (!open) return undefined
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
      inflight.current?.abort()
      inflight.current = null
    }
  }, [open, load])

  const running = ACTIVE.has(status)
  const wasRunning = useRef(running)
  useEffect(() => {
    if (wasRunning.current && !running && openRef.current) void load()
    wasRunning.current = running
  }, [running, load])

  const wasOffline = useRef(offline)
  useEffect(() => {
    if (wasOffline.current && !offline && openRef.current) void load()
    wasOffline.current = offline
  }, [offline, load])

  useEffect(() => {
    let lastBackAt = 0
    let later: ReturnType<typeof setTimeout> | undefined
    const back = () => {
      if (document.visibilityState !== 'visible' || !openRef.current) return
      const now = Date.now()
      if (now - lastBackAt < 1_500) {
        // A second return this soon is not dropped: what changed while away is read once the pause is over.
        later ??= setTimeout(
          () => {
            later = undefined
            back()
          },
          lastBackAt + 1_500 - now,
        )
        return
      }
      lastBackAt = now
      void load()
    }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      clearTimeout(later)
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [load])

  // The Host announces each delivery write's start and end as a change of the session; a turn's stream is left alone.
  const seen = useRef(revision)
  useEffect(() => {
    if (revision === seen.current) return
    seen.current = revision
    if (!open || running) return undefined
    const timer = setTimeout(() => void load(), 250)
    return () => {
      clearTimeout(timer)
    }
  }, [revision, open, running, load])

  const hostRunning = read.kind === 'ready' ? read.state.running : undefined
  const following = open && !offline && (hostRunning !== undefined || writing !== undefined || queue.length > 0)
  useEffect(() => {
    if (!following) return undefined
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, FOLLOW_MS)
    return () => {
      clearInterval(timer)
    }
  }, [following, load])

  // Stage and unstage run one at a time, in the order pressed, each with its own request ID: the Host takes one write per
  // repository at a time.
  const draining = useRef(false)
  useEffect(() => {
    const next = queue[0]
    if (!next || draining.current) return
    draining.current = true
    void (async () => {
      try {
        await api<GitStageResult>(`${base}/${next.kind}${query}`, {
          method: 'POST',
          body: { requestId: next.requestId, paths: next.paths },
          timeoutMs: WAIT_MS.stage,
        })
      } catch (cause) {
        // Staging is safe to repeat and the state read next shows what took; a refusal says why.
        if (!uncertainWrite(cause)) setFailure(failureOf(next.kind, cause))
      }
      workbenchDeliveryCache.forgetSession(sessionId)
      await load()
      draining.current = false
      setQueue(previous => previous.filter(item => item !== next))
    })()
  }, [api, queue, base, query, load, sessionId])

  const send = useCallback(
    async (write: UnknownWrite, retry = false) => {
      if (!request.begin(write, retry)) return 'unknown' as const
      setFailure(undefined)
      setOutcome(undefined)
      try {
        const result = await api<GitCommitResult | GitPushResult>(`${base}/${write.kind}${query}`, {
          method: 'POST',
          body: { requestId: write.requestId, ...write.body },
          timeoutMs: WAIT_MS[write.kind],
        })
        request.finish(write, 'done')
        if (request.current())
          setOutcome(
            write.kind === 'commit'
              ? { kind: 'committed', result: result as GitCommitResult, at: Date.now() }
              : { kind: 'pushed', result: result as GitPushResult, at: Date.now() },
          )
        return 'done' as const
      } catch (cause) {
        const uncertain = uncertainWrite(cause)
        const end = writeEnd({
          code: cause instanceof ApiError ? cause.code : undefined,
          uncertain,
          ...(retry
            ? {
                retry: {
                  kind: write.kind,
                  replay: cause instanceof ApiError && (cause.details as Record<string, unknown>).replay === true,
                },
              }
            : {}),
        })
        request.finish(write, end)
        // 「这台电脑正在安装更新」 reads as a neutral line; a retry's unknown stays on screen with it, as does the refusal
        // that kept a retry unknown, under it.
        if (request.current() && (end !== 'unknown' || !uncertain)) setFailure(failureOf(write.kind, cause))
        return end
      } finally {
        if (request.current()) await load()
      }
    },
    [api, base, query, load, request],
  )

  /** 获取, 拉取 and 中止: each a new request; the state read after it shows what took, whatever the answer. */
  const sync = useCallback(
    async (kind: SyncKind, body: Record<string, unknown> = {}): Promise<'done' | 'failed'> => {
      setSyncing(kind)
      setFailure(undefined)
      setOutcome(undefined)
      try {
        const result = await api<GitFetchResult | GitPullResult | GitAbortResult>(`${base}/${kind}${query}`, {
          method: 'POST',
          body: { requestId: newRequestId(), ...body },
          timeoutMs: WAIT_MS[kind],
        })
        const at = Date.now()
        setOutcome(
          kind === 'fetch'
            ? { kind: 'fetched', result: result as GitFetchResult, at }
            : kind === 'pull'
              ? { kind: 'pulled', result: result as GitPullResult, at }
              : { kind: 'aborted', result: result as GitAbortResult, at },
        )
        return 'done'
      } catch (cause) {
        setFailure(uncertainWrite(cause) ? { kind, code: 'sync-unanswered', text: '' } : failureOf(kind, cause))
        return 'failed'
      } finally {
        setSyncing(undefined)
        await load()
      }
    },
    [api, base, query, load],
  )

  const writes: DeliveryWrites = {
    stage(paths) {
      if (paths.length) setQueue(previous => [...previous, { kind: 'stage', paths, requestId: newRequestId() }])
    },
    unstage(paths) {
      if (paths.length) setQueue(previous => [...previous, { kind: 'unstage', paths, requestId: newRequestId() }])
    },
    commit: (message, skipHooks) =>
      send({ origin, kind: 'commit', requestId: newRequestId(), body: { message, ...(skipHooks ? { skipHooks: true } : {}) } }),
    push: () => send({ origin, kind: 'push', requestId: newRequestId(), body: {} }),
    fetch: () => sync('fetch'),
    pull: () => sync('pull'),
    abort: operation => sync('abort', { operation }),
    retry: async () => (unknown ? send(unknown, true) : undefined),
    /** Lets go of the unknown result on this page only, so a new request can be made; the Host's receipt stays unknown. */
    abandon: () => {
      request.abandon()
      setFailure(undefined)
    },
  }

  /** The paths waiting or under way, by what pressing their box asked for. */
  const pending = new Map<string, 'stage' | 'unstage'>()
  for (const item of queue) for (const path of item.paths) pending.set(path, item.kind)

  return {
    read,
    pending,
    writing,
    failure,
    unknown,
    ownsUnknown: unknown?.origin === origin,
    pendingCommit: (request.sending ?? unknown)?.kind === 'commit' ? (request.sending ?? unknown)?.body : undefined,
    outcome,
    writes,
    reload: load,
    dismiss: () => {
      setFailure(undefined)
    },
  }
}

function failureOf(kind: DeliveryFailure['kind'], cause: unknown): DeliveryFailure {
  if (cause instanceof ApiError)
    return { kind, code: cause.code, text: cause.message, ...failureDetails(cause.details as Record<string, unknown>) }
  return { kind, code: 'request-failed', text: errorMessage(cause) }
}
