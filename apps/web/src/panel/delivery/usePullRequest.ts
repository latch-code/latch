import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { GitCheckLog, GitPrResult, GitPrState } from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { prStateCache } from '../../core/sessionCache.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { useGitRequest, useGitWrites } from '../gitWrites.tsx'
import { writeEnd, type WriteEnd } from './model.ts'

/** The Host gives `gh pr create` 60 s; its reads 30 s each, two of them for a pull request with its comments. */
const CREATE_WAIT_MS = 90_000
const READ_WAIT_MS = 75_000
/** Only while a check is still running and the tab is on screen. */
const PENDING_MS = 30_000
const NOT_RUN = new Set(['git-receipt-unsaved', 'host-closing'])
const uncertainWrite = (cause: unknown) =>
  !(cause instanceof ApiError && NOT_RUN.has(cause.code))
  && (isUncertain(cause) || (cause instanceof ApiError && cause.code === 'git-result-unknown'))

export type PrRead =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; state: GitPrState }
  | { kind: 'failed'; code: string; text: string }

export interface PrCreateInput {
  title: string
  body: string
  base: string
  draft: boolean
}

export interface PrFailure {
  code: string
  text: string
  tail?: string
}

/** A creation whose answer never came: the retry sends the same request with the same content. */
export interface PrUnknown {
  requestId: string
  body: PrCreateInput
}

export type LogRead = { kind: 'loading' } | { kind: 'ready'; log: GitCheckLog } | { kind: 'failed'; code: string; text: string }

function prMetadata({ pr, checks, draft }: GitPrState): GitPrState {
  return {
    ...(pr ? { pr } : {}),
    checks: checks.map(({ job: _job, ...check }) => check),
    ...(draft?.base ? { draft: { base: draft.base } } : {}),
  }
}

/**
 * The pull request step: read when the tab opens or comes back, after a push, on 刷新 and after a creation; every 30 s
 * only while a check is still running and the tab is on screen. No other background reads.
 */
export function usePullRequest(input: {
  sessionId: string
  folderId?: string | undefined
  /** The branch is on its remote (or a pull request may be bound): only then is there anything to read. */
  enabled: boolean
  open: boolean
  offline: boolean
  canReadFiles: boolean
  /** Changes after each push that went through: the pull request's checks start over. */
  pushed?: string | undefined
}) {
  const api = useApi()
  const { sessionId, folderId, enabled, open, offline, canReadFiles, pushed } = input
  const query = folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''
  const base = `tasks/${encodeURIComponent(sessionId)}/git/pr`
  const scopePrefix = folderId ? `${sessionId}\0${folderId}` : sessionId
  const prKey = `${scopePrefix}\0${canReadFiles ? 'files' : 'meta'}`
  const readCachedPr = (): GitPrState | undefined => {
    const exact = prStateCache.get(prKey)
    if (exact) return exact
    if (!canReadFiles) {
      const full = prStateCache.get(`${scopePrefix}\0files`)
      if (full) return prMetadata(full)
    }
    return undefined
  }
  const [readState, setReadState] = useState<{ scopePrefix: string; read: PrRead }>(() => {
    const cached = enabled ? readCachedPr() : undefined
    return { scopePrefix, read: cached ? { kind: 'ready', state: cached } : { kind: 'idle' } }
  })
  const cachedPr = enabled ? readCachedPr() : undefined
  const read: PrRead =
    readState.scopePrefix === scopePrefix ? readState.read : cachedPr ? { kind: 'ready', state: cachedPr } : { kind: 'idle' }
  const setRead = useCallback(
    (next: PrRead | ((previous: PrRead) => PrRead)) => {
      setReadState(current => {
        const previous =
          current.scopePrefix === scopePrefix
            ? current.read
            : (() => {
                const exact = prStateCache.get(`${scopePrefix}\0${filesAllowed.current ? 'files' : 'meta'}`)
                const full = !exact && !filesAllowed.current ? prStateCache.get(`${scopePrefix}\0files`) : undefined
                const hit = exact ?? (full ? prMetadata(full) : undefined)
                return hit ? ({ kind: 'ready', state: hit } as const) : ({ kind: 'idle' } as const)
              })()
        return { scopePrefix, read: typeof next === 'function' ? next(previous) : next }
      })
    },
    [scopePrefix],
  )
  const receipt = useGitRequest(useGitWrites().pr, scopePrefix)
  const creating = !!receipt.sending
  const unknown = receipt.unknown
  const [failure, setFailure] = useState<PrFailure>()
  const [created, setCreated] = useState<GitPrResult>()
  const [logReads, setLogReads] = useState<{ version: string; entries: Record<string, LogRead> }>()
  const checked = read.kind === 'ready' ? read.state.pr : undefined
  const version = checked && canReadFiles ? JSON.stringify([scopePrefix, checked.url, checked.number, checked.headSha]) : undefined
  const logVersion = useRef(version)
  const logRequests = useRef(new Map<string, AbortController>())
  const asked = useRef(0)
  const inflight = useRef<AbortController | null>(null)
  const filesAllowed = useRef(canReadFiles)
  useLayoutEffect(() => {
    if (filesAllowed.current === canReadFiles) return
    filesAllowed.current = canReadFiles
    ++asked.current
    if (!canReadFiles) {
      prStateCache.delete(`${scopePrefix}\0files`)
      setRead(previous => (previous.kind === 'ready' ? { kind: 'ready', state: prMetadata(previous.state) } : previous))
    }
  }, [canReadFiles, scopePrefix, setRead])
  useLasting(() => {
    setFailure(undefined)
    setCreated(undefined)
  }, [scopePrefix])
  useLasting(() => {
    const requests = logRequests.current
    logVersion.current = version
    setLogReads(undefined)
    return () => {
      logVersion.current = undefined
      for (const request of requests.values()) request.abort()
      requests.clear()
    }
  }, [version])
  const openRef = useRef(open && enabled)
  useEffect(() => {
    openRef.current = open && enabled
  }, [open, enabled])

  /** The pull request as read now, for a caller that goes on from it; undefined when the read failed. */
  const load = useCallback(
    async (signal?: AbortSignal): Promise<GitPrState | undefined> => {
      const mine = ++asked.current
      if (!signal) {
        inflight.current?.abort()
        inflight.current = new AbortController()
      }
      const activeSignal = signal ?? inflight.current?.signal
      setRead(previous => (previous.kind === 'ready' ? previous : { kind: 'loading' }))
      try {
        const nextRead = await api<GitPrState>(`${base}${query}`, {
          timeoutMs: READ_WAIT_MS,
          ...(activeSignal ? { signal: activeSignal } : {}),
        })
        const state = filesAllowed.current ? nextRead : prMetadata(nextRead)
        if (mine === asked.current && !activeSignal?.aborted) {
          prStateCache.set(`${scopePrefix}\0${filesAllowed.current ? 'files' : 'meta'}`, state)
          setRead({ kind: 'ready', state })
        }
        return state
      } catch (cause) {
        if (mine !== asked.current || activeSignal?.aborted) return undefined
        const code = cause instanceof ApiError ? cause.code : 'request-failed'
        const ghDrop = cause instanceof ApiError && cause.code.startsWith('gh-') && cause.code !== 'gh-unreachable'
        if (ghDrop) prStateCache.deleteByPrefix(`${scopePrefix}\0`)
        // gh going away or logging out replaces what was shown; a network hiccup keeps it.
        setRead(previous => (previous.kind === 'ready' && !ghDrop ? previous : { kind: 'failed', code, text: errorMessage(cause) }))
        return undefined
      }
    },
    [api, base, query, scopePrefix, setRead],
  )

  useEffect(() => {
    if (!open || !enabled || offline) return undefined
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
      inflight.current?.abort()
      inflight.current = null
    }
  }, [open, enabled, offline, canReadFiles, load])

  const seenPush = useRef(pushed)
  useEffect(() => {
    if (pushed === seenPush.current) return
    seenPush.current = pushed
    if (openRef.current) void load()
  }, [pushed, load])

  useEffect(() => {
    let lastBackAt = 0
    const back = () => {
      if (document.visibilityState !== 'visible' || !openRef.current) return
      const now = Date.now()
      if (now - lastBackAt < 1_500) return
      lastBackAt = now
      void load()
    }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [load])

  const pending = read.kind === 'ready' && read.state.checks.some(check => check.state === 'pending')
  useEffect(() => {
    if (!pending || !open || !enabled || offline) return undefined
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, PENDING_MS)
    return () => {
      clearInterval(timer)
    }
  }, [pending, open, enabled, offline, load])

  const send = useCallback(
    async (write: PrUnknown, retry = false): Promise<WriteEnd> => {
      if (!receipt.begin(write, retry)) return 'unknown'
      setFailure(undefined)
      try {
        const result = await api<GitPrResult>(`${base}${query}`, {
          method: 'POST',
          body: { requestId: write.requestId, ...write.body },
          timeoutMs: CREATE_WAIT_MS,
        })
        receipt.finish(write, 'done')
        if (receipt.current()) setCreated(result)
        return 'done'
      } catch (cause) {
        const uncertain = uncertainWrite(cause)
        const end = writeEnd({
          code: cause instanceof ApiError ? cause.code : undefined,
          uncertain,
          ...(retry
            ? {
                retry: {
                  kind: 'pr' as const,
                  replay: cause instanceof ApiError && (cause.details as Record<string, unknown>).replay === true,
                },
              }
            : {}),
        })
        receipt.finish(write, end)
        // A refusal that kept a retry unknown shows under it.
        if (receipt.current() && (end !== 'unknown' || !uncertain))
          setFailure(
            cause instanceof ApiError
              ? {
                  code: cause.code,
                  text: cause.message,
                  ...(typeof (cause.details as { tail?: unknown }).tail === 'string'
                    ? { tail: (cause.details as { tail: string }).tail }
                    : {}),
                }
              : { code: 'request-failed', text: errorMessage(cause) },
          )
        return end
      } finally {
        if (receipt.current()) await load()
      }
    },
    [api, base, query, load, receipt],
  )

  const readLog = useCallback(
    async (job: string) => {
      if (!version || logVersion.current !== version) return
      logRequests.current.get(job)?.abort()
      const request = new AbortController()
      logRequests.current.set(job, request)
      const show = (entry: LogRead) => {
        if (request.signal.aborted || logVersion.current !== version || logRequests.current.get(job) !== request) return
        setLogReads(previous => ({ version, entries: { ...(previous?.version === version ? previous.entries : {}), [job]: entry } }))
      }
      show({ kind: 'loading' })
      try {
        const log = await api<GitCheckLog>(`${base}/checks/${encodeURIComponent(job)}/log${query}`, {
          timeoutMs: READ_WAIT_MS,
          signal: request.signal,
        })
        show({ kind: 'ready', log })
      } catch (cause) {
        show({ kind: 'failed', code: cause instanceof ApiError ? cause.code : 'request-failed', text: errorMessage(cause) })
      } finally {
        if (logRequests.current.get(job) === request) logRequests.current.delete(job)
      }
    },
    [api, base, query, version],
  )

  return {
    read: !canReadFiles && read.kind === 'ready' ? ({ kind: 'ready', state: prMetadata(read.state) } as const) : read,
    creating,
    failure,
    unknown,
    created,
    logs: logReads?.version === version ? (logReads?.entries ?? {}) : {},
    reload: load,
    readLog,
    closeLog: (job: string) => {
      logRequests.current.get(job)?.abort()
      logRequests.current.delete(job)
      setLogReads(previous => {
        if (!previous) return previous
        const entries = { ...previous.entries }
        delete entries[job]
        return { ...previous, entries }
      })
    },
    create: (body: PrCreateInput) => send({ requestId: newRequestId(), body }),
    retry: async () => (unknown ? send(unknown, true) : undefined),
    /** Lets go of the unknown result on this page only; the Host's receipt stays unknown, and 创建 PR binds what it finds. */
    abandon: () => {
      receipt.abandon()
      setFailure(undefined)
    },
    dismiss: () => {
      setFailure(undefined)
    },
  }
}
