import { useEffect, useMemo, useRef, useState } from 'react'
import {
  readsProjectFiles,
  TASK_HISTORY_QUERY,
  TASK_HISTORY_TAIL,
  type AppSnapshot,
  type TaskDetail,
  type TaskSummary,
  type WorkbenchDelivery,
  type WorkbenchDeliveryEntry,
} from '@latch-code/protocol'
import { ApiError, errorMessage, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { describeFailure } from '../core/securityCopy.ts'
import { SessionLru, workbenchDeliveryCache } from '../core/sessionCache.ts'
import { sameJson } from '../core/structuralShare.ts'
import { spaceOf } from '../sessions.ts'
import { snapshotAuthority, type ConnectionStatus } from '../core/useHarness.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    merged: '已合并',
    draft: '草稿 PR',
    noChecks: '没有检查结果',
    stale: '检查对应旧提交',
    passed: (count: number, skipped: string) => `${count} 项通过${skipped}`,
    skipped: (count: number) => ` · ${count} 项跳过`,
    failed: (count: number) => `${count} 项检查失败`,
    pending: (count: number) => `${count} 项检查中`,
    allPassed: (passed: number, total: number) => `检查通过 ${passed}/${total}`,
  },
  {
    merged: 'Merged',
    draft: 'Draft PR',
    noChecks: 'No check results',
    stale: 'Checks for an earlier commit',
    passed: (count: number, skipped: string) => `${formatNumber(count)} passed${skipped}`,
    skipped: (count: number) => ` · ${formatNumber(count)} skipped`,
    failed: (count: number) => plural(count, { one: '{n} check failed', other: '{n} checks failed' }),
    pending: (count: number) => plural(count, { one: '{n} check running', other: '{n} checks running' }),
    allPassed: (passed: number, total: number) => `Checks passed ${passed}/${total}`,
  },
)

export type { WorkbenchDeliveryEntry } from '@latch-code/protocol'
const EMPTY_ENTRIES: ReadonlyMap<string, WorkbenchDeliveryEntry> = new Map()

/** Stamps are shown to the minute (「上次看到」), so a read a few seconds newer with the same facts is no change. */
const minuteOf = (at: string | undefined) => at?.slice(0, 16)

/** Whether a read says what the shown one says: a running session is read every 1.5 s, and usually nothing moved. */
export function sameDelivery(
  before: ReadonlyMap<string, WorkbenchDeliveryEntry>,
  after: ReadonlyMap<string, WorkbenchDeliveryEntry>,
): boolean {
  if (before.size !== after.size) return false
  for (const [id, next] of after) {
    const previous = before.get(id)
    if (!previous) return false
    const { observedAt, prObservedAt, ...facts } = previous
    const { observedAt: nextAt, prObservedAt: nextPrAt, ...nextFacts } = next
    if (minuteOf(observedAt) !== minuteOf(nextAt) || minuteOf(prObservedAt) !== minuteOf(nextPrAt) || !sameJson(facts, nextFacts))
      return false
  }
  return true
}

/**
 * How long after a read of a running session the next one goes: 1.5 s, and longer the more reads in a row came back
 * with nothing new (up to 10 s). A change of run state, a refresh or a return to the window starts at 1.5 s again.
 */
export function liveDeliveryDelay(unchanged: number): number {
  if (unchanged < 2) return 1500
  return Math.min(10_000, 1500 * 2 ** (unchanged - 1))
}

export interface DeliveryRead {
  entries: ReadonlyMap<string, WorkbenchDeliveryEntry>
  loading: boolean
  ready: boolean
  error?: string
  refresh: () => void
}

/** A link can show the same observation as the workbench only under the exact same Host and device authority. */
export function workbenchDeliveryScope(snapshot: AppSnapshot): string | undefined {
  return snapshot.catalog?.features?.gitDelivery === true
    && readsProjectFiles(snapshot.device.dataScope)
    && snapshot.device.scopes.includes('view')
    ? snapshotAuthority(snapshot)
    : undefined
}

/** At most twelve authorized Code sessions; the Host deduplicates shared repositories and checks every read. */
export function useWorkbenchDelivery(
  snapshot: AppSnapshot,
  connection: ConnectionStatus,
  active: boolean,
  ids?: readonly string[],
): DeliveryRead {
  const api = useApi()
  const [readState, setReadState] = useState<{ scope: string; entries: ReadonlyMap<string, WorkbenchDeliveryEntry>; error?: string }>()
  const [loading, setLoading] = useState(false)
  const [showLoading, setShowLoading] = useState(false)
  useEffect(() => {
    if (!loading) {
      setShowLoading(false)
      return
    }
    const timer = setTimeout(() => setShowLoading(true), 300)
    return () => clearTimeout(timer)
  }, [loading])
  const [revision, setRevision] = useState(0)
  const scope = workbenchDeliveryScope(snapshot)
  const idFilter = ids ? ids.join('\0') : null
  const candidates = useMemo(
    () =>
      snapshot.tasks
        .filter(task => !task.archived && spaceOf(task) === 'code' && (!ids || ids.includes(task.id)))
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 12),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `idFilter` captures `ids` by value across inline arrays.
    [snapshot.tasks, idFilter],
  )
  const candidatesRef = useRef(candidates)
  candidatesRef.current = candidates
  const signature = useMemo(
    () =>
      candidates
        .toSorted((a, b) => a.id.localeCompare(b.id))
        .map(
          task =>
            `${task.id}:${task.status}:${task.status === 'running' || task.status === 'waiting-approval' ? task.runId : task.updatedAt}`,
        )
        .join('|'),
    [candidates],
  )
  const enabled = active && connection === 'connected' && scope !== undefined
  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let busy = false
    let shown: ReadonlyMap<string, WorkbenchDeliveryEntry> | undefined
    let unchanged = 0
    /** A read that says nothing new keeps the state shown, so nothing draws again. */
    const settle = (entries: ReadonlyMap<string, WorkbenchDeliveryEntry>) =>
      setReadState(previous =>
        previous?.scope === scope && previous.error === undefined && sameDelivery(previous.entries, entries)
          ? previous
          : { scope, entries },
      )
    // `background`: the follow-up poll. Only the first read of a scope, a return to the page or a refresh may show loading.
    const read = async (background = false) => {
      clearTimeout(timer)
      timer = undefined
      if (busy || controller.signal.aborted || document.visibilityState === 'hidden') return
      const currentCandidates = candidatesRef.current
      if (!currentCandidates.length) {
        settle(EMPTY_ENTRIES)
        return
      }
      busy = true
      if (!background) setLoading(true)
      try {
        const response = await api<WorkbenchDelivery>('workbench/delivery', {
          method: 'POST',
          body: { ids: currentCandidates.map(task => task.id) },
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        const nextEntries = new Map(response.entries.map(entry => [entry.sessionId, entry]))
        for (const [sessionId, entry] of nextEntries) workbenchDeliveryCache.set(`${scope}\0${sessionId}`, entry)
        settle(nextEntries)
        unchanged = shown && sameDelivery(shown, nextEntries) ? unchanged + 1 : 0
        shown = nextEntries
        const live =
          currentCandidates.some(task => task.status === 'running' || task.status === 'waiting-approval')
          || response.entries.some(entry => entry.state?.running)
        const prs = response.entries.some(entry => entry.pr?.pr?.state === 'open')
        if (live || prs)
          timer = setTimeout(
            () => {
              void read(true)
            },
            live ? liveDeliveryDelay(unchanged) : 30_000,
          )
      } catch (cause) {
        if (!controller.signal.aborted) {
          const authRefusal = cause instanceof ApiError && (cause.status === 401 || cause.status === 403)
          if (authRefusal) {
            for (const task of currentCandidates) workbenchDeliveryCache.delete(`${scope}\0${task.id}`)
          }
          setReadState(previous => ({
            scope,
            entries: previous?.scope === scope && !authRefusal ? previous.entries : EMPTY_ENTRIES,
            get error() {
              return errorMessage(cause)
            },
          }))
        }
      } finally {
        busy = false
        if (!background && !controller.signal.aborted) setLoading(false)
      }
    }
    const foreground = () => {
      unchanged = 0
      if (document.visibilityState !== 'hidden') void read()
      else clearTimeout(timer)
    }
    // Back at the window: a poll that had slowed down reads at once and goes on at the quick rate.
    const focused = () => {
      if (timer === undefined || unchanged < 2) {
        unchanged = 0
        return
      }
      unchanged = 0
      void read(true)
    }
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('focus', focused)
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', foreground)
      window.removeEventListener('focus', focused)
    }
  }, [api, enabled, scope, signature, revision])
  // A narrower device scope must not expose the previous read for even one render.
  const scopeAllowed = scope !== undefined
  const stateAuthorized = scopeAllowed && readState?.scope === scope
  const entries = useMemo(() => {
    if (!scopeAllowed) return EMPTY_ENTRIES
    const next = new Map<string, WorkbenchDeliveryEntry>()
    const erroredEmpty = stateAuthorized && !!readState.error && readState.entries.size === 0
    for (const task of candidates) {
      const live = stateAuthorized ? readState.entries.get(task.id) : undefined
      if (live) next.set(task.id, live)
      else if (!erroredEmpty) {
        const cached = workbenchDeliveryCache.get(`${scope}\0${task.id}`)
        if (cached) next.set(task.id, cached)
      }
    }
    return next
  }, [scopeAllowed, stateAuthorized, readState, candidates, scope])
  const hasWarmAll = scopeAllowed && candidates.length > 0 && candidates.every(task => entries.has(task.id))
  const errored = stateAuthorized && !!readState.error
  return {
    entries,
    loading: loading && showLoading && !hasWarmAll,
    ready: !errored && (stateAuthorized || hasWarmAll),
    ...(errored ? { error: readState.error } : {}),
    refresh: () => setRevision(value => value + 1),
  }
}

/**
 * The newest page each card's session was last read at, for `If-None-Match` only: nothing of it is shown before the Host
 * confirms it. Keyed by computer, device scope and session.
 */
const sessionPages = new SessionLru<{ detail: TaskDetail; etag: string }>(12, { sessionKey: key => key.slice(key.lastIndexOf('\0') + 1) })
const sessionReads = new Map<string, { promise: Promise<TaskDetail>; controller: AbortController; readers: number }>()

/**
 * The newest whole turns hold what a card shows: the running turn's request and its tool row, the questions, and the
 * last turn's prompt and failure.
 */
async function readSessionPage(api: HostApi, key: string, id: string, signal: AbortSignal): Promise<TaskDetail> {
  const held = sessionPages.get(key)
  let meta: { status: number; headers: Headers } | undefined
  try {
    const detail = await api<TaskDetail | undefined>(`tasks/${encodeURIComponent(id)}?${TASK_HISTORY_QUERY}=${TASK_HISTORY_TAIL}`, {
      signal,
      ...(held ? { ifNoneMatch: held.etag, allowNotModified: true } : {}),
      onMeta: value => {
        meta = value
      },
    })
    if (!held || meta?.status !== 304) {
      const etag = meta?.headers.get('etag')
      if (detail && etag) sessionPages.set(key, { detail, etag })
      return detail as TaskDetail
    }
    if (meta.headers.get('x-latch-instance') === held.detail.sync?.instanceId) return held.detail
  } catch (cause) {
    if (cause instanceof ApiError) sessionPages.delete(key)
    throw cause
  }
  // A 304 from another Host instance says nothing of what is held.
  sessionPages.delete(key)
  return readSessionPage(api, key, id, signal)
}

/** Cards of one session at one `version` share a read, which stops with the last of them; `fresh` starts another. */
function shareSessionPage(
  api: HostApi,
  scope: string,
  id: string,
  version: string,
  fresh: boolean,
  signal: AbortSignal,
): Promise<TaskDetail> {
  const page = `${api.scope}${scope}\0${id}`
  const key = `${page}\0${version}`
  let read = fresh ? undefined : sessionReads.get(key)
  if (!read) {
    const controller = new AbortController()
    const started = {
      controller,
      readers: 0,
      promise: readSessionPage(api, page, id, controller.signal).finally(() => {
        if (sessionReads.get(key) === started) sessionReads.delete(key)
      }),
    }
    sessionReads.set(key, started)
    read = started
  }
  const joined = read
  joined.readers++
  signal.addEventListener(
    'abort',
    () => {
      if (--joined.readers > 0) return
      // An effect's next run asks again in the same commit: it must not join the read ending here.
      if (sessionReads.get(key) === joined) sessionReads.delete(key)
      joined.controller.abort()
    },
    { once: true },
  )
  return joined.promise
}

export function useOutputSettlement(task: TaskSummary) {
  // The text may arrive before the Host finishes projecting this turn's file observations.
  // That final projection need not change the session's updatedAt.
  return useMemo(() => {
    if (task.status !== 'idle' || task.runOutcome !== 'completed') return
    let attempts = 0
    return (view: TaskDetail) => ++attempts < 8 && view.messages.some(m => m.outputsPending || m.state === 'running')
  }, [task.status, task.runOutcome, task.runId, task.updatedAt])
}

/** Detail stays behind the same endpoint as a conversation, and is read only once its card is visible. */
export function useWorkbenchSession<Element extends HTMLElement = HTMLElement>(
  task: TaskSummary,
  scope: string,
  enabled: boolean,
  refreshMs?: number,
  settling?: (detail: TaskDetail) => boolean,
) {
  const api = useApi()
  const element = useRef<Element>(null)
  const [visible, setVisible] = useState(false)
  const [read, setRead] = useState<{ key: string; detail?: TaskDetail; error?: string }>()
  const [revision, setRevision] = useState(0)
  const key = `${scope}:${task.id}:${refreshMs && !settling ? task.runId : task.updatedAt}:${task.status}`
  const readRevision = useRef(revision)
  const [loadingKey, setLoadingKey] = useState<string>()
  useEffect(() => {
    if (!enabled || !visible || read?.key === key) return
    const timer = setTimeout(() => setLoadingKey(key), 300)
    return () => clearTimeout(timer)
  }, [key, visible, enabled, read?.key])
  useEffect(() => {
    if (!element.current || !enabled) {
      setVisible(false)
      return
    }
    const observer = new IntersectionObserver(items => setVisible(items.some(item => item.isIntersecting)), { rootMargin: '80px' })
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [enabled])
  useEffect(() => {
    if (!enabled || !visible) return
    const controller = new AbortController()
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // Asked again (an answer just given): a read that began before may not have it.
    let fresh = readRevision.current !== revision
    readRevision.current = revision
    const load = () => {
      clearTimeout(timer)
      if (document.visibilityState === 'hidden' || busy) return
      busy = true
      let repeat = !settling
      const reading = shareSessionPage(api, scope, task.id, key, fresh, controller.signal)
      fresh = false
      void reading
        .then(detail => {
          if (controller.signal.aborted || detail.summary.id !== task.id) return
          setRead({ key, detail })
          // Completed runs can report file outputs after their visible summary stops changing.
          repeat = !settling || settling(detail)
        })
        .catch(cause => {
          if (!controller.signal.aborted)
            setRead({
              key,
              get error() {
                return errorMessage(cause)
              },
            })
        })
        .finally(() => {
          busy = false
          if (refreshMs && repeat && !controller.signal.aborted && document.visibilityState !== 'hidden')
            timer = setTimeout(load, refreshMs)
        })
    }
    load()
    document.addEventListener('visibilitychange', load)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', load)
    }
  }, [api, key, visible, enabled, revision, refreshMs, settling])
  return {
    element,
    loading: enabled && visible && read?.key !== key && loadingKey === key,
    ...(read?.key === key ? read : {}),
    retry: () => setRevision(value => value + 1),
  }
}

export function hasDelivery(entry: WorkbenchDeliveryEntry | undefined): boolean {
  return !!entry && (entry.pr?.pr?.state === 'open' || (!!entry.state && (entry.state.files > 0 || entry.state.ahead > 0)))
}

/** Zero checks, a stale head and skipped checks are never described as a successful check run. */
export function deliveryCheckSummary(
  entry: WorkbenchDeliveryEntry,
): { text: string; segments?: { passed: number; failed: number; total: number } } | undefined {
  if (entry.prError) return { text: describeFailure(0, entry.prError.code, { host: entry.prError.message }) }
  const pr = entry.pr?.pr
  if (!pr) return undefined
  if (pr.state === 'merged') return { text: COPY.merged }
  if (pr.draft) return { text: COPY.draft }
  const checks = entry.pr?.checks ?? []
  if (!checks.length) return { text: COPY.noChecks }
  const head = entry.state?.head
  if (pr.headSha && head && pr.headSha !== head) return { text: COPY.stale }

  const counts = { pass: 0, fail: 0, pending: 0, skipped: 0 }
  for (const check of checks) counts[check.state]++
  const { pass: passed, fail: failed, pending, skipped } = counts
  const total = checks.length
  let text = COPY.passed(passed, skipped ? COPY.skipped(skipped) : '')
  if (failed) text = COPY.failed(failed)
  else if (pending) text = COPY.pending(pending)
  else if (passed === total) text = COPY.allPassed(passed, total)
  if (!head || head !== pr.headSha || entry.error) return { text }
  return { text, segments: { passed, failed, total } }
}

export function deliveryChecks(entry: WorkbenchDeliveryEntry): string | undefined {
  return deliveryCheckSummary(entry)?.text
}
