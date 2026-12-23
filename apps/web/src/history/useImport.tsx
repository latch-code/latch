import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { AppSnapshot, HistoryImportResult, HostCatalog } from '@latch-code/protocol'
import { Button } from '@latch-code/ui'
import { type HostApi, ApiError, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { harnessName } from '../composerChoice.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { importOutcome, type ImportOutcome } from './model.ts'

const COPY = defineCopy(
  {
    unknown: '结果未确认',
    otherUnknown: '上次接入结果未确认，请在接入列表中处理',
    otherSending: '上次接入还在进行中',
    sending: '正在接入',
    rebuilding: '正在重建',
    retry: '重试',
    abandon: '放弃等待',
    rebuild: '按文字重建',
    imported: '原样接入',
  },
  {
    unknown: 'Outcome unconfirmed',
    otherUnknown: 'The previous import is unconfirmed. Return to the import list to resolve it.',
    otherSending: 'The previous import is still in progress.',
    sending: 'Importing',
    rebuilding: 'Rebuilding',
    retry: 'Retry',
    abandon: 'Stop waiting',
    rebuild: 'Rebuild from text',
    imported: 'Import with full history',
  },
)

type Source = { kind: 'preview' | 'task'; projectId: string; from: string }
type Request = Source & { source: string; requestId: string; harnessId: string }
type Pending = { request: Request; sending: boolean }
type Refusal = Exclude<ImportOutcome, { kind: 'open' | 'unknown' }>

/** Only IDs survive a reload. In particular, never store a private session's title, folder or preview. */
function restore(key: string): Pending | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Partial<Request> | null
    if (!value) return null
    const { kind, projectId, from, harnessId, requestId, source } = value
    const harness = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
    if (
      (kind === 'preview' || kind === 'task')
      && typeof projectId === 'string'
      && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(projectId)
      && typeof from === 'string'
      && harness.test(from)
      && typeof harnessId === 'string'
      && harness.test(harnessId)
      && typeof requestId === 'string'
      && /^[A-Za-z0-9_-]{8,128}$/u.test(requestId)
      && typeof source === 'string'
      && (kind === 'preview' ? /^hp_[a-f0-9]{32}$/u : /^[a-zA-Z0-9_-]{1,256}$/u).test(source)
    )
      return { request: { kind, projectId, from, harnessId, requestId, source }, sending: false }
  } catch {
    // Storage may be unavailable. The current window still holds its unfinished request in memory.
  }
  return null
}

export function closePreview(api: HostApi, id: string): void {
  void api(`history/previews/${id}`, { method: 'DELETE' }).catch(() => {})
}

interface Writes {
  pending: Pending | null
  holds: (id: string) => boolean
  send: (request: Request) => Promise<ImportOutcome | undefined>
  abandon: () => void
}

const HistoryWrites = createContext<Writes | null>(null)

/** The shell remounts this provider on a Host or device change. Only one preview can be held on that device. */
export function HistoryWritesProvider({ snapshot, children }: { snapshot: AppSnapshot; children: ReactNode }) {
  const api = useApi()
  const key = `latch.history-import.${JSON.stringify([snapshot.host?.hostId, snapshot.device.id])}`
  const [pending, setPending] = useState(() => restore(key))
  const current = useRef(pending)
  const lastAccepted = useRef<string | undefined>(undefined)
  const authority = useRef<AbortController | undefined>(undefined)
  const enabled =
    snapshot.device.dataScope === 'all'
    && Array.isArray(snapshot.device.scopes)
    && snapshot.device.scopes.includes('run')
    && snapshot.catalog?.features?.historyImport === 1
  useLayoutEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    authority.current = controller
    return () => {
      authority.current = undefined
      controller.abort()
    }
  }, [enabled])
  const update = (next: Pending | null) => {
    current.current = next
    setPending(next)
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify(next.request))
      else sessionStorage.removeItem(key)
    } catch {
      // An in-memory retry is still available.
    }
  }
  const send = async (request: Request) => {
    const held = current.current
    const signal = authority.current?.signal
    if (!signal || held !== pending || held?.sending || (held && held.request !== request)) return
    update({ request, sending: true })
    const { source, requestId, harnessId, kind } = request
    let outcome: ImportOutcome
    try {
      const result = await api<HistoryImportResult>('history/imports', {
        method: 'POST',
        body: { requestId, harnessId, ...(kind === 'preview' ? { previewId: source } : { fromTaskId: source }) },
        timeoutMs: 90_000,
        signal,
      })
      outcome =
        result?.requestId === requestId && typeof result.taskId === 'string' && result.taskId
          ? { kind: 'open', taskId: result.taskId }
          : { kind: 'unknown' }
      if (kind === 'preview' && outcome.kind === 'open') lastAccepted.current = source
    } catch (error) {
      outcome = importOutcome(error)
      // Authentication, authorization and throttling can refuse a retry before the Host reads its receipt.
      if (held && error instanceof ApiError && [401, 403, 429].includes(error.status)) outcome = { kind: 'unknown' }
    }
    if (current.current?.request !== request) return
    // Losing access may unmount the provider and let another one restore this device's saved request.
    // A stale reply must not remove or overwrite the newer provider's storage.
    if (signal.aborted) {
      current.current = { request, sending: false }
      setPending(current.current)
      return
    }
    update(outcome.kind === 'unknown' ? { request, sending: false } : null)
    return outcome
  }
  const abandon = () => {
    if (pending && current.current === pending && !pending.sending) update(null)
  }
  const holds = (id: string) =>
    lastAccepted.current === id || (current.current?.request.kind === 'preview' && current.current.request.source === id)
  return <HistoryWrites value={{ pending, send, abandon, holds }}>{children}</HistoryWrites>
}

export function useImportWrite(
  onOpen: (taskId: string) => void,
  kind: 'list' | Source['kind'],
  page: string,
  onImported?: (taskId: string) => void,
) {
  const api = useApi()
  const writes = useContext(HistoryWrites)
  if (!writes) throw new Error('Missing history writes provider')
  const [failure, setFailure] = useState<Refusal>()
  const active = useRef<object | null>(null)
  useLayoutEffect(() => {
    active.current = {}
    setFailure(undefined)
    return () => {
      active.current = null
    }
  }, [kind, page])
  const send = async (request: Request) => {
    const view = active.current
    setFailure(undefined)
    const outcome = await writes.send(request)
    if (!outcome || outcome.kind === 'unknown') return
    // A response belongs to the originating page. It may settle the request after that page has gone.
    if (request.kind === 'preview' && (request.source !== page || active.current !== view) && !writes.holds(request.source))
      closePreview(api, request.source)
    if (!view || active.current !== view) {
      if (outcome.kind === 'open') onImported?.(outcome.taskId)
      return
    }
    if (outcome.kind === 'open') onOpen(outcome.taskId)
    else setFailure(outcome)
  }
  const { pending } = writes
  // List recovery is explicit. A particular preview or lost session may only act on its own request.
  const canResume = kind === 'list' || (pending?.request.kind === kind && pending.request.source === page)
  return {
    pending,
    canResume,
    failure,
    clearFailure: () => setFailure(undefined),
    holds: writes.holds,
    start: (source: Source, id: string, harnessId: string) => {
      if (!pending) void send({ ...source, source: id, requestId: newRequestId(), harnessId })
    },
    retry: () => {
      if (canResume && pending) void send(pending.request)
    },
    abandon: () => {
      if (!canResume || !pending || pending.sending) return
      writes.abandon()
      const { kind, source } = pending.request
      if (kind === 'preview' && source !== page) closePreview(api, source)
    },
  }
}

type ImportWrite = ReturnType<typeof useImportWrite>

export function PendingImport({ write, catalog }: { write: ImportWrite; catalog: HostCatalog }) {
  if (!write.pending) return null
  const { request, sending } = write.pending
  if (!write.canResume)
    return (
      <footer className="history-footer">
        <span className="history-result" data-tint={sending ? undefined : 'warn'} role="status">
          {sending ? COPY.otherSending : COPY.otherUnknown}
        </span>
      </footer>
    )
  const label = (id: string) => {
    const harness = catalog.harnesses.find(item => item.id === id)
    return harness ? harnessName(harness) : id
  }
  const project = catalog.workspaces.find(item => item.id === request.projectId)?.name ?? request.projectId
  const via = request.from === request.harnessId ? label(request.from) : `${label(request.from)} → ${label(request.harnessId)}`
  const rebuild = request.kind === 'task' || request.from !== request.harnessId
  return (
    <footer className="history-footer">
      <span className="history-result">
        <VisibleText text={`${project} · ${via}`} /> · {rebuild ? COPY.rebuild : COPY.imported}
      </span>
      <div className="history-actions">
        {sending ? (
          <span className="history-result" role="status">
            {request.kind === 'task' ? COPY.rebuilding : COPY.sending}
          </span>
        ) : (
          <>
            <span className="history-result" data-tint="warn" role="status">
              {COPY.unknown}
            </span>
            <Button variant="ghost" onClick={write.abandon}>
              {COPY.abandon}
            </Button>
            <Button variant="primary" onClick={write.retry}>
              {COPY.retry}
            </Button>
          </>
        )}
      </div>
    </footer>
  )
}
