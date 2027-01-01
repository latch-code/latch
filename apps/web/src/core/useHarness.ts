import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { publishAppData, publishAppUpdated } from './appEvents.ts'
import { publishAgentRoomLive } from './roomEvents.ts'
import {
  GENERAL_AGENT_ID,
  type AppSnapshot,
  type ChangeEvent,
  type CustomAgent,
  type TaskDetail,
  type TaskHistoryPage,
} from '@latch-code/protocol'
import { ApiError, errorMessage, pageApi, setAuthHooks, storageScope, type HostApi } from './api.ts'
import { browserRenewal, RenewalScheduler } from './credentials.ts'
import type { EnrolledResult } from './enrollment.ts'
import { backoffDelay, connectEventStream, STREAM_STALE_MS, type EventStreamConnection } from './eventStream.ts'
import { frameGate } from './frameGate.ts'
import { bodyOnlyChange, LiveDetail, sameRunningListing } from './liveDetail.ts'
import { noteStreamLost, noteStreamOpen, noteSynced, noteTranscriptLive } from './reconnectTimings.ts'
import { connectionFailure, noticeOf, parseHostState, refusesOnlySession, type ConnectionFailure, type HostNotice } from './hostState.ts'
import { hostView } from './permissions.ts'
import { observeHostTime } from './hostClock.ts'
import {
  detailOwnsSummary,
  dropCustomAgentSnapshot,
  listedAgentMap,
  retiredAgentChat,
  mergeCustomAgentSnapshot,
  mergeTaskSnapshot,
  needsChatPreview,
  ProjectionGuard,
  shareSnapshot,
  type AheadTicket,
  type ProjectionTicket,
} from './projection.ts'
import { mergeTaskActivity } from './task-list-activity.ts'
import { TaskStreamProjection } from './taskStream.ts'
import { announceOlderRows, holdsMessage, registerHistoryLoader, setHistoryLoad } from './sessionHistory.ts'
import { describeFailure, type EnrollmentReason } from './securityCopy.ts'
import { currentShell } from './shell.ts'
import { readStorage } from './storageKeys.ts'
import { bindProjectRequests } from './projectRequestStorage.ts'
import { bindPrivateQuestionDrafts } from './privateQuestionDrafts.ts'
import { forgetStoredDrafts } from './sessionDrafts.ts'

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline'
type SyncMode = 'list' | 'poll' | 'probe' | 'refresh' | 'all'
const PROBE_DELAY_MS = 150
const PROBE_INTERVAL_MS = 10_000

/** A probe can be aborted and a refresh satisfied by an opening read only if no other work was queued with it. */
function queueSync(pending: SyncMode | null, mode: SyncMode): SyncMode {
  if (pending === null || pending === mode) return mode
  if ((pending === 'list' && mode === 'poll') || (pending === 'poll' && mode === 'list')) return 'poll'
  return 'all'
}

function streamIsFresh(stream: EventStreamConnection | undefined): boolean {
  return stream?.open === true && stream.lastActivityAt !== undefined && Date.now() - stream.lastActivityAt < STREAM_STALE_MS
}
/**
 * Whether many clients may lose this Host at once and must not all come back in the same instant: another computer's
 * window, or a browser reaching the Host over the network rather than this computer's loopback.
 */
function sharedReconnect(isRemoteHost = false): boolean {
  if (isRemoteHost) return true
  const shell = currentShell()
  if (shell) return shell.remote === true
  if (typeof location === 'undefined' || location.protocol !== 'https:') return false
  const host = location.hostname.toLowerCase()
  return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1' || /^127\./u.test(host))
}

const scopeParts = (snapshot: AppSnapshot) => [
  snapshot.host?.hostId,
  snapshot.device.id,
  snapshot.device.status,
  snapshot.device.listener,
  snapshot.device.dataScope,
  snapshot.device.scopes.toSorted(),
]
export const snapshotAuthority = (snapshot: AppSnapshot) => JSON.stringify([snapshot.instanceId, ...scopeParts(snapshot)])
/**
 * The authority without the Host process: the same Host, device, permission projection and data scope. When only the
 * instance changed (a restart or a crash), what this device was shown is still its own to see until the new instance
 * answers; see `DetailView.retained`.
 */
export const snapshotScope = (snapshot: AppSnapshot) => JSON.stringify(scopeParts(snapshot))

/**
 * `cached`: a warm detail read earlier under this authority, awaiting its first confirmed read. `retained`: the last
 * detail the previous Host instance gave, kept on screen (not live, its record actions paused) until the new instance's
 * detail replaces it whole. Neither is ever merged into a listing, joined with a newer page or kept in a cache.
 */
type DetailView = { detail: TaskDetail | null; cached: boolean; retained: boolean }
const EMPTY_DETAIL: DetailView = { detail: null, cached: false, retained: false }
/** The detail accepted under the current authority, if any. */
const acceptedOf = (view: DetailView) => (view.cached || view.retained ? null : view.detail)

/** Why the page needs (re-)enrollment, plus the old device name for the legacy re-confirmation page. */
export interface AuthState {
  reason: EnrollmentReason
  legacyName?: string
}

/** The Host no longer has this session, e.g. another device deleted it; this is not a connection failure. */
/** A session the Host answers 404 for is gone only when the same answer's listing was whole (`tasksComplete`). */
export const missingMeansDeleted = (snapshot: Pick<AppSnapshot, 'tasksComplete'>): boolean => snapshot.tasksComplete === true
export const isMissingTask = (cause: unknown) => cause instanceof ApiError && cause.status === 404 && cause.code === 'task-not-found'
/** The Host refuses a session that holds private content to a device whose data scope no longer covers it. */
const withheldFromDevice = (cause: unknown) => cause instanceof ApiError && cause.status === 403 && cause.code === 'agent-scope-required'

async function readSnapshot(
  api: HostApi,
  signal: AbortSignal,
  conditional?: { etag: string; raw: AppSnapshot },
): Promise<{ snapshot: AppSnapshot; etag?: string }> {
  let meta: { status: number; headers: Headers } | undefined
  const data = await api<AppSnapshot | undefined>('snapshot', {
    signal,
    ...(conditional ? { ifNoneMatch: conditional.etag, allowNotModified: true } : {}),
    onMeta: value => {
      meta = value
    },
  })
  const etag = meta?.headers.get('etag') ?? undefined
  if (meta?.status === 304) {
    const headerInstance = meta.headers.get('x-latch-instance')
    const rawRevision = meta.headers.get('x-latch-revision')
    const headerRevision = rawRevision !== null && /^\d+$/u.test(rawRevision) ? Number(rawRevision) : NaN
    const headerHostTime = meta.headers.get('x-latch-host-time') ?? undefined
    const headerTasksAsOf = meta.headers.get('x-latch-tasks-as-of') ?? undefined
    if (
      conditional
      && headerInstance
      && headerInstance === conditional.raw.instanceId
      && Number.isSafeInteger(headerRevision)
      && headerRevision >= 0
    ) {
      return {
        snapshot: {
          ...conditional.raw,
          revision: headerRevision,
          ...(headerHostTime ? { hostTime: headerHostTime } : {}),
          ...(headerTasksAsOf ? { tasksAsOf: headerTasksAsOf } : {}),
        },
        etag: etag ?? conditional.etag,
      }
    }
    return await readSnapshot(api, signal)
  }
  if (data === undefined) throw new ApiError(502, 'empty-snapshot', () => describeFailure(502, 'empty-snapshot'))
  return { snapshot: data, ...(etag ? { etag } : {}) }
}

async function readTaskDetail(
  api: HostApi,
  id: string,
  signal: AbortSignal,
  conditional?: { detail: TaskDetail; etag: string },
): Promise<{ detail: TaskDetail; etag?: string } | null> {
  try {
    let meta: { status: number; headers: Headers } | undefined
    const data = await api<TaskDetail | undefined>(`tasks/${encodeURIComponent(id)}?history=tail`, {
      signal,
      ...(conditional ? { ifNoneMatch: conditional.etag, allowNotModified: true } : {}),
      onMeta: value => {
        meta = value
      },
    })
    const etag = meta?.headers.get('etag') ?? undefined
    if (meta?.status === 304) {
      const headerInstance = meta.headers.get('x-latch-instance')
      const rawRevision = meta.headers.get('x-latch-revision')
      const headerRevision = rawRevision !== null && /^\d+$/u.test(rawRevision) ? Number(rawRevision) : NaN
      if (
        conditional
        && headerInstance
        && headerInstance === conditional.detail.sync?.instanceId
        && Number.isSafeInteger(headerRevision)
        && headerRevision >= 0
      ) {
        return {
          detail: {
            ...conditional.detail,
            sync: { ...conditional.detail.sync, instanceId: headerInstance, revision: headerRevision },
          },
          etag: etag ?? conditional.etag,
        }
      }
      return await readTaskDetail(api, id, signal)
    }
    if (data === undefined) return null
    return { detail: data, ...(etag ? { etag } : {}) }
  } catch (cause) {
    if (isMissingTask(cause)) return null
    throw cause
  }
}

const ENROLLMENT_CODES = new Set<string>(['unauthorized', 'device-revoked', 'credential-expired', 'listener-mismatch', 'legacy-reconfirm'])

export { renewalFailureOf } from './credentials.ts'

/** A 401 from the Host mapped to the enrollment page it leads to. Renewal failures map to their cause. */
export function authStateFor(error: ApiError, renewalFailure: EnrollmentReason | null): AuthState {
  if (error.code === 'legacy-reconfirm') {
    const name = typeof error.details.legacyName === 'string' ? error.details.legacyName : undefined
    return { reason: 'legacy-reconfirm', ...(name ? { legacyName: name } : {}) }
  }
  if (error.code === 'renewal-required') return { reason: renewalFailure ?? 'unauthorized' }
  return { reason: ENROLLMENT_CODES.has(error.code) ? (error.code as EnrollmentReason) : 'unauthorized' }
}

/** How often, at most, text-only frames redraw the page around the transcript (the list's times, the head's clocks). */
const BODY_LIST_PACE_MS = 1000
/** How long a session read ahead of its opening counts as read with it: a press, and the way to it. */
const JUST_READ_MS = 1000

export interface UseHarnessOptions {
  /** The Host this harness reads and follows for its whole life; the page's own when omitted. Never changes. */
  api?: HostApi
  /**
   * False while nothing on screen shows this Host: after a short absence its event stream is suspended (drafts and
   * writes under way are kept) and resumes in place when it is shown again. True when omitted.
   */
  active?: boolean
}

/**
 * HTTP establishes authority; streamed state replaces only the selected slice. A tab opens on the session it last showed
 * (a reload); a cold start opens on 新会话.
 */
export function useHarness(startAtHome = false, options: UseHarnessOptions = {}) {
  // One Host for the life of the hook: every read, the event stream and the stored selection are that Host's.
  const [api] = useState(() => options.api ?? pageApi)
  const isRemoteTarget = !api.own
  const storageName = storageScope(api)
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null)
  const [detailView, setDetailView] = useState(EMPTY_DETAIL)
  const [confirmedDetailRead, setConfirmedDetailRead] = useState<{ sessionId: string; pass: number } | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** The session read ahead last, and when: what is held of it is as new as that read. */
  const readAhead = useRef<{ id: string; at: number } | null>(null)
  const [openedJustRead, setOpenedJustRead] = useState(false)
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [pageError, setPageError] = useState<{ cause: unknown } | null>(null)
  const [failure, setFailure] = useState<ConnectionFailure | null>(null)
  /** The Host refused or failed one session's read while answering the rest: shown at that session, not as the connection. */
  const [sessionRefusal, setSessionRefusal] = useState<{ sessionId: string; cause: unknown } | null>(null)
  const settleSessionRead = useCallback((sessionId: string) => {
    setSessionRefusal(refusal => (refusal?.sessionId === sessionId ? null : refusal))
  }, [])
  const [loading, setLoading] = useState(true)
  const [connection, setConnectionState] = useState<ConnectionStatus>('connecting')
  const connectionRef = useRef<ConnectionStatus>('connecting')
  const setConnection = useCallback((next: ConnectionStatus) => {
    connectionRef.current = next
    setConnectionState(next)
  }, [])
  /** Local Electron windows talk to this Mac's Host over host.sock and do not depend on OS network interfaces. */
  const isLocalShell = () => {
    if (isRemoteTarget) return false
    const shell = currentShell()
    return shell != null && shell.remote !== true
  }
  const isOnline = () => isLocalShell() || navigator.onLine
  const lastHostStatusRef = useRef<string | undefined>(undefined)
  const shown = options.active ?? true
  const workspaceActiveRef = useRef(shown)
  const workspaceStream = useRef<((active: boolean) => void) | undefined>(undefined)
  useEffect(() => {
    workspaceActiveRef.current = shown
    workspaceStream.current?.(shown)
  }, [shown])
  /** The Host said it is stopping or the computer is going to sleep; cleared once the Host answers again. */
  const [hostNotice, setHostNotice] = useState<HostNotice | null>(null)
  const noticeRef = useRef<HostNotice | null>(null)
  const publishNotice = useCallback((next: HostNotice | null) => {
    noticeRef.current = next
    setHostNotice(next)
  }, [])
  /** Set when the selected session disappears from this device's projection. */
  const [removed, setRemoved] = useState<{ sessionId: string; deleted: boolean } | null>(null)
  /**
   * Counts the snapshots that replaced the state wholesale (the first load, a reconnect, a tab shown again) rather than
   * bringing a change as it happened. The page plays its one-shot indicators only for changes made in neither.
   */
  const [resyncs, setResyncs] = useState(0)
  const [refreshHints, setRefreshHints] = useState(0)
  const guard = useRef(new ProjectionGuard())
  const latestSnapshot = useRef<AppSnapshot | null>(null)
  /** Last HTTP entity tag + raw Host snapshot under the current authority, for conditional `GET /snapshot` (`304`). */
  const snapshotEtag = useRef<{ etag: string; authority: string; raw: AppSnapshot } | null>(null)
  /** An accepted HTTP listing; the selected slice can add rows to the published snapshot. */
  const listedTaskIds = useRef<ReadonlySet<string> | null>(null)
  const latestDetail = useRef(EMPTY_DETAIL)
  /** The one read of older history under way, for the session it was asked for. */
  const olderRead = useRef<{
    ticket: ProjectionTicket
    publish: boolean
    controller: AbortController
    promise: Promise<boolean>
  } | null>(null)
  const cancelOlderRead = useCallback((sessionId: string | null) => {
    const pending = olderRead.current
    pending?.controller.abort()
    olderRead.current = null
    if (pending && pending.ticket.sessionId !== sessionId)
      setHistoryLoad({ sessionId: pending.ticket.sessionId, loading: false, failed: false })
    setHistoryLoad({ sessionId, loading: false, failed: false })
  }, [])
  const restoredDevice = useRef<string | null>(null)
  const [restoredRoomId, setRestoredRoomId] = useState<string>()
  const skipInitialSelection = useRef(startAtHome)
  const alive = useRef(true)
  const running = useRef<Promise<boolean> | null>(null)
  const syncPass = useRef(0)
  const currentSyncPass = useCallback(() => syncPass.current, [])
  const pending = useRef<SyncMode | null>(null)
  /** Whether a queued synchronization re-establishes state instead of following a change; merged requests keep it. */
  const pendingResync = useRef(false)
  const request = useRef<AbortController | null>(null)
  const probeRequest = useRef<AbortController | null>(null)
  /** A listed session just selected, whose read overlaps the listing; `onRead` gets its detail as it arrives. */
  const readSelection = useRef<{ ticket: ProjectionTicket; onRead?: ((detail: TaskDetail) => void) | undefined } | null>(null)
  /** In-flight prefetch adopted by `select(id)` so pointerdown/hover clicks reuse the same HTTP request instead of restarting it. */
  const adoptedAhead = useRef<{
    ticket: ProjectionTicket
    controller: AbortController
    promise: Promise<{ detail: TaskDetail; etag?: string } | null>
  } | null>(null)
  /** Fresh detail returned inline with `POST /tasks` or `POST /tasks/:id/prompt`; cleared on any global refresh or re-select. */
  const seededDetail = useRef<{ sessionId: string; instanceId: string; revision: number } | null>(null)
  /** Newly created/imported Agents confirmed by HTTP, retained over older in-flight listings until a fresh pass settles. */
  const seededAgents = useRef(new Map<string, { agent: CustomAgent; afterPass: number; instanceId: string; deviceId: string }>())
  const deletedAgents = useRef(new Map<string, { afterPass: number; instanceId: string; deviceId: string }>())
  const selectionSync = useRef<{ ticket: ProjectionTicket; done: Promise<boolean> } | null>(null)
  const detailRequest = useRef<AbortController | null>(null)
  const globalInvalidations = useRef(0)
  /** The newest global refresh counted in `globalInvalidations`. The revision counter restarts with the Host process. */
  const newestRefresh = useRef<{ instanceId: string; revision: number } | null>(null)
  const activeStream = useRef<{
    stream: EventStreamConnection
    ticket: ProjectionTicket
    clear: () => void
    ready: () => boolean
    /** True only for the first confirmation of the same opening the read began on. */
    confirmRead: () => () => boolean
  } | null>(null)
  /** Renews and then reloads state; set once synchronize exists. */
  const retryRenewal = useRef<() => void>(() => {})
  /** `failure`: why the latest renewal attempt failed, when only re-enrollment fixes it; every snapshot clears it. */
  const [renewal] = useState(
    () =>
      new RenewalScheduler({
        renew: identity => browserRenewal().renew(identity),
        retry: () => {
          retryRenewal.current()
        },
      }),
  )
  const signedOut = useRef(false)
  const lastSyncFailure = useRef<unknown>(null)
  const syncRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncRetryAttempt = useRef(0)
  const clearSyncRetry = useCallback(() => {
    if (syncRetryTimer.current !== null) {
      clearTimeout(syncRetryTimer.current)
      syncRetryTimer.current = null
    }
  }, [])

  /** The newest accepted detail for the transcript: set with every publication, and with every drawn text-only frame. */
  const [liveDetail] = useState(() => new LiveDetail())
  /** The detail last handed to the root state, and the one its last render committed. */
  const rootDetail = useRef(EMPTY_DETAIL)
  const committedDetail = useRef(EMPTY_DETAIL)
  const committedSnapshot = useRef<AppSnapshot | null>(null)
  useLayoutEffect(() => {
    committedSnapshot.current = snapshot
  }, [snapshot])
  useLayoutEffect(() => {
    committedDetail.current = detailView
  }, [detailView])
  const drawRoot = useCallback(() => {
    rootDetail.current = latestDetail.current
    setDetailView(latestDetail.current)
  }, [])
  const publishDetail = useCallback(
    (next: TaskDetail | null, cached = false, retained = false) => {
      if (!next || retained) cancelOlderRead(guard.current.sessionId)
      const previous = latestDetail.current.detail
      // Rows can be added above the reader or trimmed by a refresh. Capture the visible row before either commit.
      if (next && previous?.summary.id === next.summary.id) {
        const change = (next.history?.start ?? 0) - (previous.history?.start ?? 0)
        if (change !== 0) announceOlderRows(next.summary.id, change > 0)
      }
      latestDetail.current = next === null ? EMPTY_DETAIL : { detail: next, cached, retained }
      if (next && !cached && !retained && activeStream.current?.stream.open) noteTranscriptLive(api)
      // Quietly: the transcript takes it with the root's render, never before it, so it cannot show a body with a stale history.
      liveDetail.set(next, false)
      drawRoot()
    },
    [liveDetail, drawRoot, cancelOlderRead, api],
  )
  const publishSnapshot = useCallback(
    (next: AppSnapshot | null, resync: boolean, listingPass?: number) => {
      let resolved = next
      if (resolved !== null && listingPass !== undefined && seededAgents.current.size > 0) {
        for (const [id, entry] of seededAgents.current) {
          if (resolved.instanceId !== entry.instanceId || resolved.device.id !== entry.deviceId) {
            seededAgents.current.delete(id)
            continue
          }
          if (resolved.customAgents === undefined) continue
          if (resolved.customAgents.some(item => item.id === id) || listingPass > entry.afterPass) {
            seededAgents.current.delete(id)
            continue
          }
          resolved = mergeCustomAgentSnapshot(resolved, entry.agent)
        }
      }
      if (resolved !== null && listingPass !== undefined && deletedAgents.current.size > 0) {
        for (const [id, entry] of deletedAgents.current) {
          if (resolved.instanceId !== entry.instanceId || resolved.device.id !== entry.deviceId) {
            deletedAgents.current.delete(id)
            continue
          }
          if (resolved.customAgents === undefined) continue
          const stillPresent =
            id === GENERAL_AGENT_ID ? resolved.generalAgent !== undefined : resolved.customAgents.some(item => item.id === id)
          if (!stillPresent || listingPass > entry.afterPass) {
            deletedAgents.current.delete(id)
            continue
          }
          resolved = dropCustomAgentSnapshot(resolved, id)
        }
      }
      const shared = resolved === null ? null : shareSnapshot(latestSnapshot.current, resolved)
      latestSnapshot.current = shared
      liveDetail.flushReading()
      setSnapshot(shared)
      if (resync) setResyncs(count => count + 1)
    },
    [liveDetail],
  )
  /**
   * A frame in which only the reply's text grew is accepted at once and drawn at most once per animation frame: several
   * that arrive within one frame draw as the last of them, and a hidden page draws none until it is shown again. What is
   * drawn is always the newest accepted state, so a drawing can never bring an older one back. Such a frame changes
   * nothing but the transcript's text and some times, so only the transcript draws it (`LiveDetail`); the rest of the page
   * (the list's times, the head) takes the newest state at most once a second while they come. A reply or thinking that
   * starts, or a root render still on its way, goes to the root at once. Every other frame (a status, a tool, an approval,
   * a settled turn) is published at once, list and all: notices and counts depend on it while hidden.
   */
  const paceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pacedBehind = useRef(false)
  const [drawBody] = useState(() => {
    const catchUp = () => {
      if (!alive.current || signedOut.current) return
      liveDetail.set(latestDetail.current.detail, false)
      drawRoot()
      setSnapshot(latestSnapshot.current)
    }
    const drawAll = () => {
      const root = rootDetail.current
      const next = latestDetail.current.detail
      // A timer tick, never a structural publication. The transcript already painted this
      // body. Its running clock ticks independently and the row need not move.
      const visible =
        pacedBehind.current
        && root === committedDetail.current
        && root.detail
        && !root.cached
        && !root.retained
        && next
        && next !== root.detail
        && bodyOnlyChange(root.detail, next)
        && committedSnapshot.current
        && latestSnapshot.current
        && sameRunningListing(committedSnapshot.current, latestSnapshot.current, next.summary)
        && liveDetail.recordReading(next, catchUp)
      pacedBehind.current = false
      if (!visible) catchUp()
      paceTimer.current = setTimeout(() => {
        paceTimer.current = null
        if (alive.current && pacedBehind.current) drawAll()
      }, BODY_LIST_PACE_MS)
    }
    return frameGate(() => {
      if (!alive.current) return
      const next = latestDetail.current
      const root = rootDetail.current
      const transcriptOnly =
        paceTimer.current !== null
        && root === committedDetail.current
        && root.detail !== null
        && next.detail !== null
        && root.cached === next.cached
        && root.retained === next.retained
        && bodyOnlyChange(root.detail, next.detail)
      liveDetail.set(next.detail, transcriptOnly)
      if (paceTimer.current === null) drawAll()
      else {
        pacedBehind.current = true
        if (!transcriptOnly) drawRoot()
      }
    })
  })
  const publishBody = useCallback(
    (next: TaskDetail, merged: AppSnapshot | null) => {
      latestDetail.current = { detail: next, cached: false, retained: false }
      if (merged) latestSnapshot.current = merged
      drawBody()
    },
    [drawBody],
  )
  const storeSelection = useCallback(
    (id: string | null) => {
      if (restoredDevice.current === null) return
      const key = `latch.selected.${storageName}.${restoredDevice.current}`
      try {
        if (id === null) sessionStorage.removeItem(key)
        else sessionStorage.setItem(key, id)
      } catch {
        /* Selection stays functional when storage is unavailable. */
      }
    },
    [storageName],
  )
  const publishRemoval = useCallback(
    (sessionId: string, deleted: boolean) => {
      activeStream.current?.clear()
      activeStream.current?.stream.close()
      publishDetail(null)
      setSelectedId(null)
      storeSelection(null)
      setRemoved({ sessionId, deleted })
    },
    [publishDetail, storeSelection],
  )

  const signOut = useCallback(
    (state: AuthState) => {
      // A retry left over from before must not replace the reason shown on the enrollment page.
      signedOut.current = true
      if (paceTimer.current !== null) {
        clearTimeout(paceTimer.current)
        paceTimer.current = null
      }
      pacedBehind.current = false
      clearSyncRetry()
      syncRetryAttempt.current = 0
      // Signed out, removed or no longer accepted: what this origin's devices were writing goes now.
      forgetStoredDrafts(storageName)
      renewal.stop()
      setAuth(state)
      setSessionRefusal(null)
      listedTaskIds.current = null
      snapshotEtag.current = null
      publishSnapshot(null, true)
      publishDetail(null)
      restoredDevice.current = null
      guard.current.invalidate()
      idleAhead.current?.controller.abort()
      idleAhead.current = null
      seededDetail.current = null
      seededAgents.current.clear()
      deletedAgents.current.clear()
      guard.current.bind(null)
      guard.current.select(null)
      setSelectedId(null)
    },
    [clearSyncRetry, publishDetail, publishSnapshot, renewal],
  )

  /**
   * Browsers rotate their own credential; the desktop shell renews in its main process. True when the page should
   * reload state: renewed here, by another tab, or no longer due. Concurrent triggers share one attempt, and during the
   * wait after a transient failure they leave the renewal to the scheduled retry.
   */
  const renew = useCallback(async (): Promise<boolean> => {
    if (currentShell()) return false
    const current = latestSnapshot.current
    const host = current ? hostView(current) : undefined
    if (current && !host) return false
    const renewed = await renewal.renew(host ? { hostId: host.hostId, deviceId: current!.device.id } : {})
    if (renewed && activeStream.current?.stream.open === true) {
      activeStream.current.stream.reconnect({ force: true })
    }
    return renewed
  }, [renewal])

  /** `resync`: the request re-establishes state (first load, reconnect) rather than following a change. */
  const synchronize = useCallback(
    (mode: SyncMode, resync = false): Promise<boolean> => {
      pendingResync.current = (pending.current !== null && pendingResync.current) || resync
      pending.current = queueSync(pending.current, mode)
      if (running.current) return running.current
      const sync = async () => {
        let synchronized = false
        let readAgain = false
        while (pending.current && alive.current) {
          clearSyncRetry()
          const pass = ++syncPass.current
          const invalidationsAtStart = globalInvalidations.current
          // A list read may have been queued while the previous pass was still healthy.
          const currentMode = pending.current === 'list' && connectionRef.current !== 'connected' ? 'all' : pending.current
          if (currentMode !== 'list') synchronized = false
          const currentResync = pendingResync.current
          pending.current = null
          pendingResync.current = false
          const ticket = guard.current.capture()
          let readTicket = ticket
          const confirmRead = activeStream.current?.confirmRead()
          let coveredRefresh = false
          const finishSync = () => {
            synchronized = true
            readAgain = false
            syncRetryAttempt.current = 0
            lastSyncFailure.current = null
            setPageError(null)
            setFailure(null)
            const confirmedOpening = confirmRead?.()
            if (coveredRefresh && (!currentResync || confirmedOpening) && pending.current === 'refresh') pending.current = null
          }
          const controller = new AbortController()
          request.current = controller
          if (currentMode === 'probe') probeRequest.current = controller
          let listingSucceeded = false
          let detailSession: string | null = null
          try {
            // Overlap a listed session's read with the listing. Only the fresh listing can authorize publication.
            const prefetch = readSelection.current
            readSelection.current = null
            const adopted = adoptedAhead.current
            adoptedAhead.current = null
            let earlyDetail: Promise<{ detail: TaskDetail; etag?: string } | null> | undefined
            if (prefetch && ticket.sessionId !== null && guard.current.current(prefetch.ticket) && !currentResync) {
              if (adopted && adopted.ticket === prefetch.ticket) {
                // A newer selection or invalidation must release this pass even while it awaits the adopted read.
                controller.signal.addEventListener('abort', () => adopted.controller.abort(), { once: true })
                earlyDetail = adopted.promise.catch(() => null)
              } else {
                adopted?.controller.abort()
                earlyDetail = readTaskDetail(api, ticket.sessionId, controller.signal, guard.current.conditionalOf(ticket.sessionId)).catch(
                  () => null,
                )
              }
              // Nothing is drawn before the listing answers, but what the drawing will need can be asked for.
              void earlyDetail.then(read => {
                if (read && !controller.signal.aborted && guard.current.current(ticket)) prefetch.onRead?.(read.detail)
              })
            } else {
              adopted?.controller.abort()
            }
            const currentAuthority = latestSnapshot.current !== null ? snapshotAuthority(latestSnapshot.current) : null
            const conditionalSnapshot =
              lastSyncFailure.current === null
              && snapshotEtag.current !== null
              && currentAuthority !== null
              && snapshotEtag.current.authority === currentAuthority
                ? snapshotEtag.current
                : undefined
            const listing = readSnapshot(api, controller.signal, conditionalSnapshot)
            const { snapshot: next, etag: nextSnapshotEtag } = await listing
            // What this page keeps of a Host goes by the ID its snapshot states: another computer speaks only for itself.
            if (api.hostId !== null && next.host?.hostId !== api.hostId)
              throw new ApiError(502, 'wrong-host', () => describeFailure(502, 'wrong-host'))
            listingSucceeded = true
            observeHostTime(api, next.hostTime)
            if (!alive.current || controller.signal.aborted || !guard.current.current(ticket)) continue
            snapshotEtag.current = nextSnapshotEtag ? { etag: nextSnapshotEtag, authority: snapshotAuthority(next), raw: next } : null
            listedTaskIds.current = next.tasksComplete === true ? new Set(next.tasks.map(task => task.id)) : null
            const previous = latestSnapshot.current
            const sameAuthority = previous !== null && snapshotAuthority(previous) === snapshotAuthority(next)
            if (!sameAuthority) {
              bindProjectRequests(storageName, next.device)
              bindPrivateQuestionDrafts(storageName, next.device)
            }
            const recovering = lastSyncFailure.current !== null
            guard.current.bind(next.instanceId)
            if (previous && !sameAuthority) {
              // Revoke the old reader/shadow before React commits the new permission projection and runs effect cleanup.
              guard.current.invalidate()
              seededDetail.current = null
              seededAgents.current.clear()
              deletedAgents.current.clear()
              activeStream.current?.clear()
              activeStream.current?.stream.close()
              // Only the Host process changed and the session is still listed: what was shown stays, not live, until this
              // pass reads the new instance's detail and replaces it whole. Anything else withdraws it at once.
              const held = latestDetail.current.detail
              const keep =
                held !== null
                && snapshotScope(previous) === snapshotScope(next)
                && held.summary.id === guard.current.sessionId
                && next.tasks.some(task => task.id === held.summary.id)
              publishDetail(keep ? held : null, false, keep)
            }
            signedOut.current = false
            setAuth(null)
            // A successful listing proves reachability; a failed sync clears only after its selected detail is settled.
            if (recovering) setFailure({ kind: 'sync-failed' })
            if (noticeRef.current !== null) publishNotice(null)
            renewal.failure = null
            if (restoredDevice.current !== next.device.id) {
              guard.current.invalidate()
              restoredDevice.current = next.device.id
              // Selection still works without browser storage, which reads as nothing selected.
              const skip = skipInitialSelection.current
              skipInitialSelection.current = false
              if (skip) storeSelection(null)
              const restored = skip ? null : readStorage('sessionStorage', `latch.selected.${storageName}.${next.device.id}`)
              const saved = restored ? next.tasks.find(task => task.id === restored) : undefined
              // A stored selection is not authority to open an internal chat as a standalone session.
              const initial =
                saved && !saved.roomOf && !saved.projectCoordinatorOf && !retiredAgentChat(saved, listedAgentMap(next)) ? saved.id : null
              const roomId = saved?.roomOf?.roomId
              setRestoredRoomId(roomId && next.agentRooms?.some(room => room.id === roomId && !room.archived) ? roomId : undefined)
              if (saved && !initial) storeSelection(null)
              guard.current.select(initial)
              setSelectedId(initial)
              publishDetail(null)
            }
            const unlisted = guard.current.retain(next)
            if (unlisted !== null) publishRemoval(unlisted, next.device.dataScope === 'all')
            const id = guard.current.sessionId
            const listed = id !== null && next.tasks.some(task => task.id === id)
            const activeDetail = acceptedOf(latestDetail.current)
            // When the open session's summary moved ahead of its already-shown detail, hold the listing until the matching
            // detail arrives so summary and config/messages commit in one render instead of a split frame.
            const holdForDetail =
              currentMode !== 'list'
              && unlisted === null
              && sameAuthority
              && listed
              && activeDetail !== null
              && activeDetail.summary.id === id
              && !detailOwnsSummary(next, activeDetail)
            if (!holdForDetail) publishSnapshot(mergeTaskSnapshot(next, activeDetail), currentResync, pass)
            // An incomplete or older listing still leaves the detail to confirm the selection.
            if (currentMode === 'list' && id !== null && !listed) pending.current = 'all'
            if (currentMode !== 'list') {
              const detailTicket = guard.current.capture()
              readTicket = detailTicket
              const { cached, detail } = latestDetail.current
              const tracked = activeStream.current
              const seeded = seededDetail.current
              const seededCurrent =
                seeded !== null
                && !currentResync
                && !recovering
                && earlyDetail === undefined
                && sameAuthority
                && listed
                && invalidationsAtStart === globalInvalidations.current
                && next.revision !== undefined
                && !cached
                && detail?.summary.id === id
                && seeded.sessionId === id
                && seeded.instanceId === next.instanceId
                && detail.sync?.instanceId === next.instanceId
                && detail.sync.revision >= next.revision
              // A periodic listing may confirm exactly the already-accepted revision, and a freshly seeded inline detail
              // already holds the state for that revision (cleared on any global refresh).
              const unchanged =
                seededCurrent
                || (currentMode === 'poll'
                  && !currentResync
                  && !recovering
                  && earlyDetail === undefined
                  && sameAuthority
                  && tracked?.ready() === true
                  && isOnline()
                  && guard.current.current(tracked.ticket)
                  && listed
                  && previous.tasksComplete === true
                  && next.tasksComplete === true
                  && next.revision !== undefined
                  && previous.revision === next.revision
                  && !cached
                  && detail?.summary.id === id
                  && detail.sync?.instanceId === next.instanceId
                  && detail.sync.revision === next.revision)
              if (seeded && seeded.sessionId === id) seededDetail.current = null
              // The first refresh can arrive while the opening snapshot is in flight. It can only be covered by
              // this opening's own read, on the same authority, with the selected detail at least as new.
              const refreshed = newestRefresh.current
              const answered =
                refreshed !== null
                && refreshed.instanceId === next.instanceId
                && next.revision !== undefined
                && next.revision >= refreshed.revision
              const openingRefresh = currentResync && sameAuthority && invalidationsAtStart !== globalInvalidations.current
              if (openingRefresh && !answered) continue
              if (detailTicket.sessionId !== null && !unchanged) {
                // The queued full sync will read this detail after rechecking that the device can still see it. A listing
                // at least as new as the refresh has already rechecked: a subscription that opens while its selection's
                // listing is still read would otherwise discard that listing's parallel read every time.
                if (invalidationsAtStart !== globalInvalidations.current && !answered) continue
                detailRequest.current = controller
                const early = earlyDetail && guard.current.current(ticket) ? await earlyDetail : null
                if (controller.signal.aborted || !guard.current.current(detailTicket)) continue
                const earlyUsable =
                  early !== null
                  && sameAuthority
                  && listed
                  && early.detail.summary.id === detailTicket.sessionId
                  && early.detail.sync?.instanceId === next.instanceId
                if (earlyUsable && !detailOwnsSummary(next, early.detail)) {
                  // Show the authorized parallel read immediately as warm state while revalidating via 304/200: when
                  // nothing of this session is drawn yet, and over a held detail it is newer than (the revision gate
                  // decides), so a session that moved on is not left as it was for a second round trip.
                  if (latestDetail.current.detail?.summary.id !== detailTicket.sessionId || latestDetail.current.cached) {
                    const shown = guard.current.admitRead(detailTicket, early)
                    if (shown) publishDetail(shown, true)
                  }
                }
                const conditional = sameAuthority
                  ? earlyUsable && early.etag
                    ? { detail: early.detail, etag: early.etag }
                    : guard.current.conditionalOf(detailTicket.sessionId)
                  : undefined
                // Older Hosts, an earlier revision, a missing task, or changed authority need a read after the listing.
                let nextRead: { detail: TaskDetail; etag?: string } | null
                detailSession = detailTicket.sessionId
                try {
                  nextRead =
                    early && detailOwnsSummary(next, early.detail) && listed
                      ? early
                      : await readTaskDetail(api, detailTicket.sessionId, controller.signal, conditional)
                } catch (cause) {
                  if (holdForDetail && alive.current && !controller.signal.aborted && guard.current.current(detailTicket))
                    publishSnapshot(mergeTaskSnapshot(next, acceptedOf(latestDetail.current)), currentResync, pass)
                  throw cause
                }
                if (!alive.current || controller.signal.aborted || !guard.current.current(detailTicket)) continue
                settleSessionRead(detailTicket.sessionId)
                const nextDetail = nextRead?.detail ?? null
                // A selection's parallel detail or the opening's authoritative pass can cover an in-flight refresh.
                coveredRefresh =
                  (earlyUsable || openingRefresh)
                  && answered
                  && listed
                  && nextDetail?.summary.id === detailTicket.sessionId
                  && detailOwnsSummary(next, nextDetail)
                let shownRead: TaskDetail | undefined
                // Missing while a Harness is off, starting or failed to list is not a deletion: only a whole listing
                // proves the session is gone. Until then it stays selected with what was last read.
                if (nextRead === null || nextDetail === null) {
                  // Nothing of the new instance's stands behind what the previous one showed.
                  if (latestDetail.current.retained) publishDetail(null)
                  if (holdForDetail) publishSnapshot(mergeTaskSnapshot(next, acceptedOf(latestDetail.current)), currentResync, pass)
                  if (missingMeansDeleted(next)) {
                    guard.current.forget(detailTicket.sessionId)
                    guard.current.select(null)
                    publishRemoval(detailTicket.sessionId, true)
                  }
                } else if ((shownRead = guard.current.admitRead(detailTicket, nextRead))) {
                  publishDetail(shownRead)
                  setConfirmedDetailRead({ sessionId: detailTicket.sessionId, pass })
                  publishSnapshot(
                    mergeTaskSnapshot(holdForDetail ? next : (latestSnapshot.current ?? next), shownRead),
                    currentResync,
                    pass,
                  )
                } else {
                  // Authoritative HTTP/304 confirmed an equal-revision warm cached detail: clear `cached` so 30s polls
                  // use the `unchanged` fast path instead of re-fetching forever.
                  if (
                    latestDetail.current.cached
                    && latestDetail.current.detail?.summary.id === detailTicket.sessionId
                    && latestDetail.current.detail.sync?.instanceId === nextDetail.sync?.instanceId
                    && (latestDetail.current.detail.sync?.revision ?? -1) >= (nextDetail.sync?.revision ?? -1)
                  ) {
                    publishDetail(latestDetail.current.detail, false)
                    setConfirmedDetailRead({ sessionId: detailTicket.sessionId, pass })
                  }
                  if (holdForDetail) publishSnapshot(mergeTaskSnapshot(next, acceptedOf(latestDetail.current)), currentResync, pass)
                }
              } else {
                if (holdForDetail) publishSnapshot(mergeTaskSnapshot(next, acceptedOf(latestDetail.current)), currentResync, pass)
                if (detailTicket.sessionId === null) {
                  coveredRefresh = openingRefresh
                  publishDetail(null)
                } else if (unchanged) {
                  setConfirmedDetailRead({ sessionId: detailTicket.sessionId, pass })
                  settleSessionRead(detailTicket.sessionId)
                }
              }
              finishSync()
            }
          } catch (cause) {
            if (!alive.current || controller.signal.aborted || !guard.current.current(readTicket)) continue
            // What this device may see changed while the Host was answering: it is there, and what it says now counts.
            if (!readAgain && cause instanceof ApiError && cause.code === 'device-scope-changed') {
              snapshotEtag.current = null
              readAgain = true
              pending.current = 'all'
              pendingResync.current ||= currentResync
              continue
            }
            if (detailSession !== null && refusesOnlySession(cause, listingSucceeded)) {
              // The Host answered this pass: the connection holds, and the session says why. One this device may no longer
              // see, left out of the whole listing as well, is closed instead: nothing of it stays on the page.
              if (withheldFromDevice(cause) && listedTaskIds.current?.has(detailSession) === false) {
                guard.current.forget(detailSession)
                guard.current.select(null)
                publishRemoval(detailSession, false)
              } else {
                if (latestDetail.current.retained) publishDetail(null)
                setSessionRefusal({ sessionId: detailSession, cause })
              }
              finishSync()
              continue
            }
            synchronized = false
            lastSyncFailure.current = cause
            const renewalPending = cause instanceof ApiError && cause.code === 'renewal-required' && renewal.failure === null
            if (cause instanceof ApiError && cause.status === 401 && !renewalPending) signOut(authStateFor(cause, renewal.failure))
            else {
              // Includes a renewal that failed for a transient reason: retry with the connection, not re-enrollment.
              setPageError({ cause })
              const active = activeStream.current
              const hostAnswered =
                listingSucceeded || (active !== null && guard.current.current(active.ticket) && streamIsFresh(active.stream))
              setFailure(connectionFailure(cause, hostAnswered))
              setConnection(isOnline() ? 'reconnecting' : 'offline')
              // Retry with bounded backoff when no closed SSE reconnect loop is already driving recovery:
              // during initial load (before a stream exists) or after a transient read error while SSE stays open.
              if (
                isOnline()
                && noticeRef.current === null
                && !signedOut.current
                && (latestSnapshot.current === null || activeStream.current?.stream.open === true)
              ) {
                clearSyncRetry()
                syncRetryTimer.current = setTimeout(
                  () => {
                    syncRetryTimer.current = null
                    if (!alive.current || signedOut.current || !isOnline() || noticeRef.current !== null) return
                    if (latestSnapshot.current === null || activeStream.current?.stream.open === true) void synchronize('all', true)
                  },
                  backoffDelay(syncRetryAttempt.current++),
                )
              }
            }
          } finally {
            controller.abort() // Also cancel an unused prefetched detail if the listing failed or removed the selection.
            if (detailRequest.current === controller) detailRequest.current = null
            if (probeRequest.current === controller) probeRequest.current = null
            if (request.current === controller) request.current = null
            if (alive.current) setLoading(false)
          }
        }
        return synchronized
      }
      running.current = sync().finally(() => {
        running.current = null
      })
      return running.current
    },
    [
      clearSyncRetry,
      publishDetail,
      publishNotice,
      publishRemoval,
      publishSnapshot,
      setConnection,
      signOut,
      renewal,
      storeSelection,
      settleSessionRead,
    ],
  )

  /** Reloads state after something this page did, as a change it follows. */
  const refresh = useCallback(async (): Promise<void> => {
    await synchronize('all')
  }, [synchronize])
  /** Waits for the sync already started by `select` (or runs one if none is running) without queuing a second pass. */
  const waitSync = useCallback(async (): Promise<void> => {
    if (running.current) await running.current
    else await synchronize('all')
  }, [synchronize])
  /** Retry a failed read on a healthy stream; a stalled connection also needs a new reader. */
  const resync = useCallback(async (): Promise<void> => {
    clearSyncRetry()
    syncRetryAttempt.current = 0
    request.current?.abort()
    const active = activeStream.current
    if (active && (lastSyncFailure.current === null || !guard.current.current(active.ticket) || !streamIsFresh(active.stream)))
      active.stream.reconnect({ force: true })
    await synchronize('all', true)
  }, [clearSyncRetry, synchronize])
  // A cause that needs re-enrollment is acted on by the snapshot, which then signs out.
  useEffect(() => {
    retryRenewal.current = () => {
      if (signedOut.current) return
      void renew().then(ok => {
        if (!signedOut.current && (ok || renewal.failure !== null)) void synchronize('all', true)
      })
    }
  }, [renew, synchronize, renewal])
  /** The first snapshot after `complete`: a 401 then means the browser did not keep the new cookie. */
  const confirmEnrollment = useCallback(async (): Promise<EnrolledResult> => {
    if (await synchronize('all', true)) return { status: 'connected' }
    const cause = lastSyncFailure.current
    if (cause instanceof ApiError && cause.status === 401 && cause.code === 'unauthorized') {
      signOut({ reason: 'credential-not-stored' })
      return { status: 'credential-not-stored' }
    }
    return {
      status: 'failed',
      get message() {
        return errorMessage(cause)
      },
    }
  }, [synchronize, signOut])
  /**
   * Reads the whole turns just before what the open session shows and puts them in front (docs/STREAMING.md#分段读取历史).
   * One read at a time; a failure keeps every row held and the next ask reads again. A cursor the Host no longer knows
   * means the history changed: the session is read again from its newest page. A page that a change after it was read
   * covers is read again, at most twice.
   */
  const loadOlder = useCallback(
    (sessionId: string, attempt = 0, publish = true): Promise<boolean> => {
      const running = olderRead.current
      if (running) {
        if (running.ticket.sessionId === sessionId && guard.current.current(running.ticket)) {
          if (publish) running.publish = true
          return running.promise
        }
        if (!guard.current.current(running.ticket)) {
          running.controller.abort()
          olderRead.current = null
          if (running.ticket.sessionId && running.ticket.sessionId !== sessionId)
            setHistoryLoad({ sessionId: running.ticket.sessionId, loading: false, failed: false })
        }
      }
      const ticket = guard.current.capture()
      const history = guard.current.shown(ticket)?.history
      if (ticket.sessionId !== sessionId || !history?.hasOlder || history.cursor === undefined) {
        if (ticket.sessionId === sessionId && olderRead.current === null) setHistoryLoad({ sessionId, loading: false, failed: false })
        return Promise.resolve(false)
      }
      if (olderRead.current && guard.current.current(olderRead.current.ticket)) {
        if (publish) olderRead.current.publish = true
        return olderRead.current.promise
      }
      const controller = new AbortController()
      const cursor = history.cursor
      setHistoryLoad({ sessionId, loading: true, failed: false })
      const entry = { ticket, publish, controller, promise: Promise.resolve(false) }
      entry.promise = api<TaskHistoryPage>(`tasks/${encodeURIComponent(sessionId)}/history?before=${encodeURIComponent(cursor)}`, {
        signal: controller.signal,
      })
        .then(page => {
          if (!alive.current || !guard.current.current(ticket)) return false
          const shouldPublish = entry.publish
          const shown = guard.current.prepend(ticket, page)
          if (shown === 'stale' && attempt < 2) {
            olderRead.current = null
            return loadOlder(sessionId, attempt + 1, shouldPublish)
          }
          if (shown && shown !== 'stale') {
            // A reader of every page shows them once, unless an interactive reader asked to draw now.
            if (shouldPublish) publishDetail(shown, latestDetail.current.cached)
            setHistoryLoad({ sessionId, loading: false, failed: false })
            return true
          }
          // What is shown moved on while the page was read (it now starts elsewhere): read the replacement page at once.
          const nextHistory = guard.current.shown(ticket)?.history
          const moved = nextHistory?.cursor !== cursor
          if (moved && nextHistory?.hasOlder && nextHistory.cursor !== undefined && attempt < 2) {
            olderRead.current = null
            return loadOlder(sessionId, attempt + 1, shouldPublish)
          }
          setHistoryLoad({ sessionId, loading: false, failed: !moved })
          return moved
        })
        .catch(async (cause: unknown) => {
          if (!alive.current || !guard.current.current(ticket)) return false
          let moved = false
          if (cause instanceof ApiError && cause.status === 409 && cause.code === 'history-cursor-stale') {
            // Keep this cursor's read pending until the Host has supplied its replacement.
            guard.current.distrustHistory()
            const refreshed = await synchronize('all', true)
            if (!alive.current || !guard.current.current(ticket)) return false
            const shown = guard.current.shown(ticket)
            moved = refreshed && shown !== undefined && shown.history?.cursor !== cursor
          }
          setHistoryLoad({ sessionId, loading: false, failed: !moved })
          return moved
        })
        .finally(() => {
          if (olderRead.current?.controller !== controller) return
          olderRead.current = null
          // A permission refresh can invalidate this reader while leaving the same session selected.
          if (alive.current && !guard.current.current(ticket) && guard.current.sessionId === sessionId)
            setHistoryLoad({ sessionId, loading: false, failed: false })
        })
      olderRead.current = entry
      return entry.promise
    },
    [publishDetail, synchronize],
  )
  /**
   * Older pages until `until` (a message ID) is held, or all of them for `'all'`. Fast local reads batch into a single
   * layout when the reading stops, while slower multi-page `'all'` reads publish progressively so an open transcript
   * never stalls behind a background full-history scan.
   */
  const loadUntil = useCallback(
    async (sessionId: string, until: string): Promise<boolean> => {
      const ticket = guard.current.capture()
      let read = false
      let lastPublishedAt = performance.now()
      const show = () => {
        if (!read || !alive.current || !guard.current.current(ticket)) return
        const shown = guard.current.shown(ticket)
        if (!shown || shown.summary.id !== sessionId || shown === latestDetail.current.detail) return
        publishDetail(shown, latestDetail.current.cached)
        lastPublishedAt = performance.now()
      }
      try {
        for (;;) {
          const shown = guard.current.shown(ticket)
          if (!shown || shown.summary.id !== sessionId) return false
          if (until !== 'all' && holdsMessage(shown, until)) return true
          if (!shown.history?.hasOlder) return until === 'all'
          if (!(await loadOlder(sessionId, 0, false))) return false
          read = true
          if (until === 'all' && performance.now() - lastPublishedAt >= 80) show()
        }
      } finally {
        show()
      }
    },
    [loadOlder, publishDetail],
  )
  useEffect(() => registerHistoryLoader({ older: loadOlder, until: loadUntil }), [loadOlder, loadUntil])
  const ahead = useRef<{
    id: string
    ticket: AheadTicket
    controller: AbortController
    promise: Promise<{ detail: TaskDetail; etag?: string } | null>
  } | null>(null)
  /** Low-priority background warming of top recent sessions; yields immediately to hover `prefetch` or `select`. */
  const idleAhead = useRef<{
    id: string
    ticket: AheadTicket
    controller: AbortController
    promise: Promise<{ detail: TaskDetail; etag?: string } | null>
  } | null>(null)
  /**
   * Reads a session's detail before it is opened, so opening it draws at once (`ProjectionGuard.keepAhead`); `null`
   * stops the read under way. One at a time, only for a listed session, never on a hidden page. The caller decides
   * which sessions this device may read ahead; the Host checks the read as any other.
   */
  const prefetch = useCallback((id: string | null, onLoaded?: (detail: TaskDetail) => void) => {
    const running = ahead.current
    if (running && running.id === id) return
    running?.controller.abort()
    ahead.current = null
    if (id === null || !alive.current || document.visibilityState !== 'visible' || !guard.current.wantsAhead(id)) return
    if (!latestSnapshot.current?.tasks.some(task => task.id === id)) return
    // Adopt a matching background idle warm-up instead of duplicating it; abort an unrelated idle warm-up.
    const idle = idleAhead.current
    if (idle) {
      idleAhead.current = null
      if (idle.id === id && guard.current.currentAhead(idle.ticket)) {
        ahead.current = idle
        void idle.promise
          .then(read => {
            if (read && alive.current && !idle.controller.signal.aborted && guard.current.currentAhead(idle.ticket)) onLoaded?.(read.detail)
          })
          .catch(() => {})
          .finally(() => {
            if (ahead.current?.controller === idle.controller) ahead.current = null
          })
        return
      }
      idle.controller.abort()
    }
    const ticket = guard.current.aheadTicket()
    const controller = new AbortController()
    const promise = readTaskDetail(api, id, controller.signal, guard.current.conditionalOf(id))
    ahead.current = { id, ticket, controller, promise }
    void promise
      .then(read => {
        if (!read || !alive.current || controller.signal.aborted) return
        const kept = guard.current.keepAhead(ticket, read.detail)
        if (guard.current.currentAhead(ticket) && guard.current.holdsRevision(read.detail))
          readAhead.current = { id, at: performance.now() }
        if (kept) {
          guard.current.rememberEtag(id, read.etag)
          onLoaded?.(read.detail)
        }
      })
      .catch(() => {})
      .finally(() => {
        if (ahead.current?.controller === controller) ahead.current = null
      })
  }, [])
  /**
   * Warms one cold listed session in the background during browser idle time without ever interrupting hover prefetch.
   * Returns true if a warm read ran and succeeded (or the session was already cached), false if skipped or aborted.
   * `fresh`: the session has moved on since, so what is held of it is read again.
   */
  const warmAhead = useCallback(
    async (id: string, fresh = false): Promise<boolean> => {
      if (!alive.current || document.visibilityState !== 'visible') return false
      if (ahead.current !== null || running.current !== null) return false
      if (!fresh && guard.current.held(id) !== undefined) return true
      if (!guard.current.wantsAhead(id, fresh)) return false
      if (!latestSnapshot.current?.tasks.some(task => task.id === id)) return false
      if (idleAhead.current?.id === id) {
        const result = await idleAhead.current.promise.catch(() => null)
        return result !== null
      }
      idleAhead.current?.controller.abort()
      const ticket = guard.current.aheadTicket()
      const controller = new AbortController()
      const promise = readTaskDetail(api, id, controller.signal, guard.current.conditionalOf(id))
      idleAhead.current = { id, ticket, controller, promise }
      try {
        const read = await promise
        if (!read || !alive.current || controller.signal.aborted) return false
        if (!guard.current.keepAhead(ticket, read.detail)) return guard.current.holdsRevision(read.detail)
        guard.current.rememberEtag(id, read.etag)
        return true
      } catch {
        return false
      } finally {
        if (idleAhead.current?.controller === controller) idleAhead.current = null
      }
    },
    [api],
  )
  /** Whether `id` already has a warm detail in memory (open, recent, fresher, or prefetched). */
  const hasWarmDetail = useCallback((id: string): boolean => guard.current.held(id) !== undefined, [])
  /** The detail this page holds of a session, once the read under way for it has ended. */
  const aheadDetail = useCallback(async (id: string): Promise<TaskDetail | undefined> => {
    if (ahead.current?.id === id) await ahead.current.promise.catch(() => null)
    else if (idleAhead.current?.id === id) await idleAhead.current.promise.catch(() => null)
    return guard.current.held(id)
  }, [])
  const adoptAgent = useCallback(
    (agent: CustomAgent): void => {
      deletedAgents.current.delete(agent.id)
      const current = latestSnapshot.current
      if (!current) return
      const merged = mergeCustomAgentSnapshot(current, agent)
      if (merged !== current || current.customAgents === undefined) {
        seededAgents.current.set(agent.id, {
          agent,
          afterPass: syncPass.current,
          instanceId: current.instanceId,
          deviceId: current.device.id,
        })
      }
      if (merged !== current) publishSnapshot(merged, false)
    },
    [publishSnapshot],
  )
  const dropAgent = useCallback(
    (agentId: string): void => {
      seededAgents.current.delete(agentId)
      const current = latestSnapshot.current
      if (!current) return
      deletedAgents.current.set(agentId, {
        afterPass: syncPass.current,
        instanceId: current.instanceId,
        deviceId: current.device.id,
      })
      const next = dropCustomAgentSnapshot(current, agentId)
      if (next !== current) publishSnapshot(next, false)
    },
    [publishSnapshot],
  )
  const adoptDetail = useCallback(
    (next: TaskDetail): boolean => {
      if (guard.current.sessionId !== next.summary.id) return false
      const shown = guard.current.admitRead(guard.current.capture(), { detail: next })
      if (!shown) return false
      seededDetail.current = next.sync
        ? { sessionId: next.summary.id, instanceId: next.sync.instanceId, revision: next.sync.revision }
        : null
      publishDetail(shown, false)
      if (latestSnapshot.current) publishSnapshot(mergeTaskSnapshot(latestSnapshot.current, shown), false)
      return true
    },
    [publishDetail, publishSnapshot],
  )
  /** `onRead`: called with the detail of a listed session as soon as it is read, before the page renders it. */
  const select = useCallback(
    (id: string | null, initialDetail?: TaskDetail, onRead?: (detail: TaskDetail) => void): void => {
      setRestoredRoomId(undefined)
      // Reuse an in-flight read-ahead for the exact session being opened (e.g. from pointerdown/hover) instead of
      // aborting and starting a duplicate request; cancel any read-ahead targeting another session.
      const pendingAhead = ahead.current
      ahead.current = null
      const pendingIdle = idleAhead.current
      idleAhead.current = null
      const reusableHover = id !== null && pendingAhead?.id === id && guard.current.currentAhead(pendingAhead.ticket) ? pendingAhead : null
      const reusableIdle =
        !reusableHover && id !== null && pendingIdle?.id === id && guard.current.currentAhead(pendingIdle.ticket) ? pendingIdle : null
      const reusableAhead = reusableHover ?? reusableIdle
      if (pendingAhead && pendingAhead !== reusableAhead) pendingAhead.controller.abort()
      if (pendingIdle && pendingIdle !== reusableAhead) pendingIdle.controller.abort()
      if (id !== guard.current.sessionId) {
        adoptedAhead.current?.controller.abort()
        adoptedAhead.current = null
        cancelOlderRead(id)
        const listed = id !== null && latestSnapshot.current?.tasks.some(task => task.id === id) === true
        const cached = guard.current.select(id, listed)
        request.current?.abort()
        const ticket = guard.current.capture()
        const seeded =
          initialDetail !== undefined
          && id !== null
          && initialDetail.summary.id === id
          && guard.current.admitRead(ticket, { detail: initialDetail }) !== undefined
        if (seeded) {
          reusableAhead?.controller.abort()
          seededDetail.current = initialDetail.sync
            ? { sessionId: id, instanceId: initialDetail.sync.instanceId, revision: initialDetail.sync.revision }
            : null
          publishDetail(initialDetail, false)
          if (latestSnapshot.current) publishSnapshot(mergeTaskSnapshot(latestSnapshot.current, initialDetail), false)
        } else {
          seededDetail.current = null
          publishDetail(cached, cached !== null)
        }
        setOpenedJustRead(id !== null && readAhead.current?.id === id && performance.now() - readAhead.current.at < JUST_READ_MS)
        setSelectedId(id)
        if (listed && !seeded) {
          readSelection.current = { ticket, onRead }
          if (reusableAhead) adoptedAhead.current = { ticket, controller: reusableAhead.controller, promise: reusableAhead.promise }
        } else {
          reusableAhead?.controller.abort()
        }
        // A second switch can precede the replacement stream's open event while the Host is still connected.
        const reuse = connectionRef.current === 'connected' && isOnline() && noticeRef.current === null
        const done = synchronize('all')
        selectionSync.current = reuse ? { ticket, done } : null
      } else {
        reusableAhead?.controller.abort()
        if (initialDetail !== undefined) adoptDetail(initialDetail)
        void synchronize('all')
      }
      storeSelection(id)
    },
    [adoptDetail, synchronize, publishDetail, publishSnapshot, storeSelection, cancelOlderRead],
  )
  const forgetSession = useCallback(
    (id: string) => {
      guard.current.forget(id)
      if (guard.current.sessionId === id) publishDetail(null)
    },
    [publishDetail],
  )

  useEffect(() => {
    if (isRemoteTarget) return undefined
    return setAuthHooks({
      renew,
      // Any request can learn that this device lost its credential; the snapshot decides where the page goes.
      unauthorized: () => {
        if (latestSnapshot.current !== null) void synchronize('all', true)
      },
    })
  }, [isRemoteTarget, renew, synchronize])

  useEffect(() => {
    alive.current = true
    void synchronize('all', true)
    const recoverInitialConnection = () => {
      if (latestSnapshot.current === null) {
        syncRetryAttempt.current = 0
        clearSyncRetry()
        request.current?.abort()
        setConnection('connecting')
        void synchronize('all', true)
      }
    }
    const visibleInitial = () => {
      if (document.visibilityState === 'visible' && latestSnapshot.current === null && lastSyncFailure.current !== null && isOnline()) {
        recoverInitialConnection()
      }
    }
    const shell = currentShell()
    const shellLifecycle = shell?.lifecycle
    void Promise.resolve(shellLifecycle?.get?.())
      .then(result => {
        if (result && result.ok) lastHostStatusRef.current = result.lifecycle.host.status
      })
      .catch(() => {})
    const stopResume = (shellLifecycle?.onResume ?? shell?.wake?.onResume)?.(recoverInitialConnection)
    const stopLifecycle = shellLifecycle?.subscribe?.(next => {
      if (next.host.status === 'running' && latestSnapshot.current === null && lastSyncFailure.current !== null) recoverInitialConnection()
    })
    window.addEventListener('online', recoverInitialConnection)
    document.addEventListener('visibilitychange', visibleInitial)
    return () => {
      alive.current = false
      if (paceTimer.current !== null) {
        clearTimeout(paceTimer.current)
        paceTimer.current = null
      }
      pacedBehind.current = false
      clearSyncRetry()
      guard.current.invalidate()
      snapshotEtag.current = null
      cancelOlderRead(null)
      ahead.current?.controller.abort()
      ahead.current = null
      idleAhead.current?.controller.abort()
      idleAhead.current = null
      adoptedAhead.current?.controller.abort()
      adoptedAhead.current = null
      request.current?.abort()
      renewal.stop()
      stopResume?.()
      stopLifecycle?.()
      window.removeEventListener('online', recoverInitialConnection)
      document.removeEventListener('visibilitychange', visibleInitial)
    }
  }, [clearSyncRetry, setConnection, synchronize, renewal, cancelOlderRead])

  // Browsers renew at `renewAfter` (and on any 401 renewal-required); a hidden tab catches up when shown.
  const renewAfter = snapshot && hostView(snapshot) && !currentShell() ? snapshot.device.renewAfter : null
  useEffect(() => {
    if (renewAfter === null) return
    const due = Date.parse(renewAfter)
    if (!Number.isFinite(due)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = () => {
      retryRenewal.current()
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(run, Math.min(Math.max(0, due - Date.now()), 2 ** 31 - 1))
    }
    const visible = () => {
      if (document.visibilityState === 'visible' && Date.now() >= due) run()
    }
    schedule()
    document.addEventListener('visibilitychange', visible)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [renewAfter])

  const identity = snapshot === null ? null : snapshotAuthority(snapshot)
  useEffect(() => {
    if (identity === null) return
    let disposed = false
    let repairing = false
    let openGeneration = 0
    let parked = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let synchronizedOpen = -1
    let lastListSyncAt = 0
    let lastActivityRevision = -1
    let listSyncTimer: ReturnType<typeof setTimeout> | undefined
    const clearListSync = () => {
      if (listSyncTimer !== undefined) {
        clearTimeout(listSyncTimer)
        listSyncTimer = undefined
      }
    }
    const scheduleListSync = () => {
      const elapsed = Date.now() - lastListSyncAt
      if (elapsed >= 200 && listSyncTimer === undefined) {
        lastListSyncAt = Date.now()
        void synchronize('list')
        return
      }
      if (listSyncTimer !== undefined) return
      listSyncTimer = setTimeout(
        () => {
          listSyncTimer = undefined
          if (disposed || !guard.current.current(ticket)) return
          lastListSyncAt = Date.now()
          void synchronize('list')
        },
        Math.max(16, 200 - elapsed),
      )
    }
    const ticket = guard.current.capture()
    const shadow = ticket.sessionId === null ? null : new TaskStreamProjection(guard.current.instanceId!, ticket.sessionId)
    // The selected session's complete states carry only its newest page (docs/STREAMING.md#分段读取历史).
    const query =
      ticket.sessionId === null ? 'activity=1' : `activity=1&sessionId=${encodeURIComponent(ticket.sessionId)}&history=tail&steps=1`
    // Selection already requested a full read. The opening refresh carries the Host revision and will request another
    // if anything changed while the subscription was rotating. Every later reconnect re-establishes state from scratch.
    const reused = selectionSync.current && guard.current.current(selectionSync.current.ticket) ? selectionSync.current.done : undefined
    let openingRead = reused
    let wakeRead: Promise<boolean> | undefined
    selectionSync.current = null
    // Rotating an already-healthy stream for a session switch keeps connection steady so header/composer controls do not flash.
    if (!isOnline()) setConnection('offline')
    else if (!reused) setConnection('connecting')
    let probeTimer: ReturnType<typeof setTimeout> | undefined
    let lastProbe: { at: number; status: number | undefined } | undefined
    const clearProbeTimer = () => {
      clearTimeout(probeTimer)
      probeTimer = undefined
    }
    const probe = (status?: number) => {
      clearProbeTimer()
      if (disposed || parked || stream.open || !guard.current.current(ticket) || !isOnline() || noticeRef.current !== null) return
      // A short-lived 200 does not reset the throttle on repeated failures.
      const now = Date.now()
      if (lastProbe && lastProbe.status === status && now - lastProbe.at < PROBE_INTERVAL_MS) return
      lastProbe = { at: now, status }
      void synchronize('probe', true)
    }
    // A read may finish after a disconnect or a session switch. Only the stream it belongs to can become ready.
    const confirmRead = () => {
      const attempt = stream.open ? openGeneration : -1
      return () => {
        if (!disposed && attempt === openGeneration && guard.current.current(ticket) && stream.open && isOnline()) {
          const first = synchronizedOpen !== attempt
          if (first) noteSynced(api)
          synchronizedOpen = attempt
          setConnection('connected')
          publishNotice(null)
          return first
        }
        return false
      }
    }
    const syncConnection = (done?: Promise<boolean>) => {
      openGeneration++
      const confirm = confirmRead()
      void (done ?? synchronize('all', true)).then(ok => {
        if (ok) confirm()
      })
    }
    /** The Host's own word on why it stops answering decides when to try again and what the page says meanwhile. */
    const hostState = (data: string) => {
      const event = parseHostState(data)
      if (!event || event.instanceId !== guard.current.instanceId) return
      const notice = noticeOf(event)
      if (notice === null) {
        publishNotice(null)
        syncConnection()
        return
      }
      openGeneration++
      wakeRead = undefined
      pending.current = null
      pendingResync.current = false
      request.current?.abort()
      publishNotice(notice)
      setConnection(isOnline() ? 'reconnecting' : 'offline')
      stream.deferReconnect(notice.retryAfter * 1000)
    }
    const applyActivityUpdate = (event: ChangeEvent): boolean => {
      const current = latestSnapshot.current
      if (
        event.activityUpdate === undefined
        || typeof event.sessionId !== 'string'
        || event.sessionId === ticket.sessionId
        || event.revision < lastActivityRevision
        || current === null
        || connectionRef.current !== 'connected'
        || !isOnline()
        || activeStream.current?.ready() !== true
        || noticeRef.current !== null
        || running.current !== null
        || pending.current !== null
        || listSyncTimer !== undefined
        || syncRetryTimer.current !== null
        || lastSyncFailure.current !== null
        || !listedTaskIds.current?.has(event.sessionId)
      )
        return false
      const updated = mergeTaskActivity(current, event)
      if (updated === undefined) return false
      lastActivityRevision = event.revision
      if (updated !== current) {
        latestSnapshot.current = updated
        liveDetail.flushReading()
        setSnapshot(updated)
      }
      return true
    }
    const applyRoomLiveUpdate = (event: ChangeEvent): boolean => {
      const live = event.roomLive
      if (!live) return false
      const current = latestSnapshot.current
      if (!current?.agentRooms?.length) return false
      const idx = current.agentRooms.findIndex(room => room.id === live.roomId)
      if (idx < 0) return false
      const existing = current.agentRooms[idx]!
      if ((existing.liveRevision ?? 0) >= live.liveRevision) return true
      const nextRooms = [...current.agentRooms]
      nextRooms[idx] = { ...existing, liveRevision: live.liveRevision }
      const updated: AppSnapshot = { ...current, agentRooms: nextRooms }
      latestSnapshot.current = updated
      liveDetail.flushReading()
      setSnapshot(updated)
      return true
    }
    const invalidate = (data: string) => {
      if (disposed || !guard.current.current(ticket)) return
      try {
        const event = JSON.parse(data) as ChangeEvent
        if (event.instanceId !== guard.current.instanceId) {
          syncConnection()
          return
        }
        if (!Number.isSafeInteger(event.revision)) return
        if (event.type === 'tasks-invalidated' && event.roomLive !== undefined) {
          if (applyRoomLiveUpdate(event)) return
        }
        if (event.type === 'refresh') setRefreshHints(value => value + 1)
        if (event.revision <= (latestSnapshot.current?.revision ?? -1)) return
        if (event.type === 'tasks-invalidated') {
          if (!applyActivityUpdate(event)) scheduleListSync()
          return
        }
        clearListSync()
        // A global refresh can withdraw private content. A stalled detail cannot delay its newer listing.
        if (event.type === 'refresh') {
          seededDetail.current = null
          globalInvalidations.current++
          const newest = newestRefresh.current
          if (newest?.instanceId !== event.instanceId || newest.revision < event.revision)
            newestRefresh.current = { instanceId: event.instanceId, revision: event.revision }
          detailRequest.current?.abort()
        }
        void synchronize(event.type === 'refresh' ? 'refresh' : 'all')
      } catch {
        /* Malformed events cannot replace browser state. */
      }
    }
    const stream = connectEventStream(
      api.url(`events?${query}`),
      {
        onOpen: () => {
          if (disposed || !guard.current.current(ticket)) return
          clearProbeTimer()
          // Only a fresh pass can confirm this opening. Release an obsolete probe without cancelling unrelated reads.
          probeRequest.current?.abort()
          noteStreamOpen(api)
          setFailure(previous => (previous?.kind === 'unreachable' ? { kind: 'sync-failed' } : previous))
          lastActivityRevision = -1
          shadow?.reset()
          repairing = false
          const selection = wakeRead ?? openingRead
          openingRead = undefined
          syncConnection(selection?.then(ok => (ok || disposed || !guard.current.current(ticket) ? ok : synchronize('all', true))))
        },
        onEvent: message => {
          if (disposed || repairing || !guard.current.current(ticket)) return
          if (message.event === 'task-state' || message.event === 'task-delta' || message.event === 'task-messages') {
            const result = shadow?.receive(message)
            if (result?.kind === 'repair') {
              shadow?.reset()
              if (result.history) guard.current.distrustHistory()
              if (stream.repair()) {
                repairing = true
                // A planned replacement leaves the view in place, but must establish its own state.
                openingRead = undefined
                wakeRead = undefined
                openGeneration++
              } else {
                // Already repaired once on this connection: fall back to authoritative HTTP sync instead of stalling.
                void synchronize('all', true)
              }
              return
            }
            if (result?.kind !== 'detail') return
            observeHostTime(api, result.detail.sync?.hostTime)
            const shown = guard.current.admit(ticket, result.detail, 'stream', result.outside, result.continuous === true)
            if (!shown) return
            const previous = latestSnapshot.current
            const merged = previous ? mergeTaskSnapshot(previous, shown) : null
            if (message.event === 'task-delta') publishBody(shown, merged)
            else {
              publishDetail(shown)
              if (merged) publishSnapshot(merged, false)
            }
            if (previous && needsChatPreview(previous, shown)) scheduleListSync()
          } else if (message.event === 'refresh' || message.event === 'tasks-invalidated') invalidate(message.data)
          else if (message.event === 'host-state') hostState(message.data)
          else if (message.event === 'app.data') publishAppData(api, message.data, guard.current.instanceId ?? undefined)
          else if (message.event === 'agent-room.live') publishAgentRoomLive(api, message.data, guard.current.instanceId ?? undefined)
          // A plugin's pages changed: the snapshot names the new revision and bundle, and open frames rebuild from it.
          else if (message.event === 'app.updated' && publishAppUpdated(api, message.data, guard.current.instanceId ?? undefined))
            void synchronize('all')
        },
        onError: (status, reason) => {
          // An intentional suspension must not start a compensating full snapshot read.
          if (disposed || parked || !guard.current.current(ticket)) return
          noteStreamLost(api, reason, status)
          openingRead = undefined
          shadow?.reset()
          wakeRead = undefined
          openGeneration++
          setFailure(previous => (previous?.kind === 'sync-failed' ? null : previous))
          setConnection(isOnline() ? 'reconnecting' : 'offline')
          // Let the 50 ms fast retry's own sync cover a brief drop. An HTTP refusal needs an immediate read.
          if (!isOnline() || noticeRef.current !== null) return
          if (status !== undefined) probe(status)
          else if (probeTimer === undefined) probeTimer = setTimeout(probe, PROBE_DELAY_MS)
        },
        // Otherwise onError's snapshot decides between re-enrollment and a transient failure, after the backoff. A 401
        // means the Host is answering again, so an announcement it made before no longer holds that snapshot back.
        onUnauthorized: async code => {
          if (disposed) return 'stop'
          if (code === 'renewal-required' && (await renew())) return 'renewed'
          if (!disposed && noticeRef.current !== null) publishNotice(null)
          return 'retry'
        },
      },
      {
        // Other computers' windows too: their proxy passes the header on, and a Host that does not know it sends whole states.
        taskDelta: ticket.sessionId !== null,
        jitter: sharedReconnect(isRemoteTarget),
      },
    )
    activeStream.current = {
      stream,
      ticket,
      clear: () => shadow?.reset(),
      ready: () => !disposed && !repairing && stream.open && synchronizedOpen === openGeneration,
      confirmRead,
    }
    // Offline emulation and some networks keep an open response streaming; the authority is fetched again on reconnect.
    const offline = () => {
      if (isLocalShell()) return
      clearProbeTimer()
      clearListSync()
      clearSyncRetry()
      syncRetryAttempt.current = 0
      openingRead = undefined
      wakeRead = undefined
      openGeneration++
      setConnection('offline')
      request.current?.abort()
      stream.suspend()
    }
    const reconnect = (forceStream = false) => {
      if (parked) return
      clearProbeTimer()
      clearListSync()
      clearSyncRetry()
      syncRetryAttempt.current = 0
      lastProbe = undefined
      if (forceStream) {
        wakeRead = undefined
        request.current?.abort()
      }
      stream.reconnect(forceStream ? { force: true } : undefined)
      const done = wakeRead ?? synchronize('all', true)
      if (!stream.open) {
        // Visibility, online, and opening during the same authority check can share it. Recheck a later opening.
        wakeRead = done
        void done.then(() => {
          if (wakeRead === done) wakeRead = undefined
        })
      }
      syncConnection(done)
    }
    const online = () => {
      if (parked) return
      if (isLocalShell()) {
        if (connectionRef.current !== 'reconnecting' && lastSyncFailure.current === null) return
        reconnect()
        return
      }
      const freshStream =
        streamIsFresh(stream) && connectionRef.current === 'connected' && lastSyncFailure.current === null && noticeRef.current === null
      if (freshStream) {
        void synchronize('poll')
        return
      }
      setConnection('reconnecting')
      reconnect()
    }
    const visible = () => {
      if (document.visibilityState !== 'visible' || !isOnline()) return
      const freshStream =
        streamIsFresh(stream) && connectionRef.current === 'connected' && lastSyncFailure.current === null && noticeRef.current === null
      if (freshStream) {
        // Quick tab/window switch on a live stream: use light conditional poll instead of full state rebuild.
        void synchronize('poll')
        return
      }
      reconnect()
    }
    const shellLifecycle = currentShell()?.lifecycle
    const onResume = shellLifecycle?.onResume ?? currentShell()?.wake?.onResume
    const stopResume = onResume?.(() => {
      if (!disposed && isOnline()) reconnect(true)
    })
    const stopLifecycle = shellLifecycle?.subscribe?.(next => {
      const previous = lastHostStatusRef.current
      lastHostStatusRef.current = next.host.status
      if (!disposed && previous !== undefined && previous !== 'running' && next.host.status === 'running' && isOnline()) reconnect(true)
    })
    // Main keeps the small, authenticated directory stream alive. After a short absence, stop
    // this computer's full transcript stream. Neither drafts nor in-flight writes are torn down.
    const onWorkspace = (active: boolean) => {
      if (active) {
        clearTimeout(idleTimer)
        idleTimer = undefined
        if (!parked) return
        parked = false
        // Resume silently in the background without flashing `reconnecting` or disabling controls;
        // real network failures still transition state via the SSE error handler.
        if (!disposed && isOnline() && guard.current.current(ticket)) {
          reconnect(true)
        }
      } else if (!parked && idleTimer === undefined) {
        idleTimer = setTimeout(() => {
          idleTimer = undefined
          if (disposed || workspaceActiveRef.current || !guard.current.current(ticket)) return
          parked = true
          clearProbeTimer()
          clearListSync()
          clearSyncRetry()
          openGeneration++
          wakeRead = undefined
          openingRead = undefined
          stream.suspend()
        }, 15000)
      }
    }
    workspaceStream.current = onWorkspace
    onWorkspace(workspaceActiveRef.current)
    const metadataTimer = setInterval(() => {
      if (!document.hidden && workspaceActiveRef.current && isOnline() && noticeRef.current === null) void synchronize('poll')
    }, 30_000)
    let lastFocusSyncAt = 0
    const focused = () => {
      const now = Date.now()
      if (now - lastFocusSyncAt < 2_500) return
      if (!document.hidden && workspaceActiveRef.current && isOnline() && noticeRef.current === null) {
        lastFocusSyncAt = now
        void synchronize('poll')
      }
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    window.addEventListener('focus', focused)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      clearProbeTimer()
      clearListSync()
      clearSyncRetry()
      shadow?.reset()
      clearInterval(metadataTimer)
      clearTimeout(idleTimer)
      if (workspaceStream.current === onWorkspace) workspaceStream.current = undefined
      openGeneration++
      stream.close()
      if (activeStream.current?.stream === stream) activeStream.current = null
      stopResume?.()
      stopLifecycle?.()
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
      window.removeEventListener('focus', focused)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [
    clearSyncRetry,
    identity,
    selectedId,
    setConnection,
    synchronize,
    publishDetail,
    publishSnapshot,
    publishBody,
    publishNotice,
    renew,
    liveDetail,
  ])

  return {
    startAtHome,
    restoredRoomId,
    snapshot,
    detail: detailView.detail,
    /** The open session's newest text, ahead of `detail` while a reply streams; only the transcript reads it. */
    liveDetail,
    cachedDetail: detailView.cached,
    /** The open session was read ahead right before it was opened (its row pressed or pointed at). */
    openedJustRead,
    /** `detail` is the previous Host instance's, shown until the new instance's replaces it: not live, not acted on. */
    retainedDetail: detailView.retained,
    confirmedDetailRead,
    currentSyncPass,
    /** The Host this harness follows. */
    api,
    selectedId,
    select,
    adoptAgent,
    dropAgent,
    adoptDetail,
    prefetch,
    warmAhead,
    hasWarmDetail,
    aheadDetail,
    loadOlder,
    loadUntil,
    forgetSession,
    refresh,
    waitSync,
    resync,
    confirmEnrollment,
    auth,
    loading,
    connection,
    hostNotice,
    /** The connection's failure: no answer, or the Host refusing the page as a whole. */
    error: pageError ? errorMessage(pageError.cause) : '',
    /** Why the open session could not be read, while the Host answers otherwise. */
    sessionError: sessionRefusal !== null && sessionRefusal.sessionId === selectedId ? errorMessage(sessionRefusal.cause) : '',
    failure,
    removed,
    resyncs,
    refreshHints,
  }
}
