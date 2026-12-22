import { useSyncExternalStore } from 'react'
import { shellComputers, type PendingCloudHandoffSnapshot } from '../core/shell.ts'

export type PendingCloudHandoff = PendingCloudHandoffSnapshot
export type HandoffMode = PendingCloudHandoff['mode']
export type AgentDeliveryStatus = NonNullable<PendingCloudHandoff['status']>

const pendingBySource = new Map<string, PendingCloudHandoff>()
const activeRequests = new WeakSet<PendingCloudHandoff>()
const listeners = new Set<() => void>()
let unsubMainPending: (() => void) | undefined

function emit(): void {
  for (const listener of listeners) listener()
}

function applyMainPending(sourceKey: string, next: PendingCloudHandoff | null): void {
  if (!next) {
    if (pendingBySource.delete(sourceKey)) emit()
    return
  }
  const current = pendingBySource.get(sourceKey)
  if (
    current
    && current.requestId === next.requestId
    && current.state === next.state
    && current.error === next.error
    && current.sessionId === next.sessionId
    && current.status === next.status
    && current.failure === next.failure
    && current.canRetry === next.canRetry
  ) {
    return
  }
  pendingBySource.set(sourceKey, next)
  emit()
}

function ensureMainPendingSubscription(): void {
  if (unsubMainPending) return
  const api = shellComputers()
  if (!api?.subscribeCloudHandoffPending) return
  unsubMainPending = api.subscribeCloudHandoffPending(({ sourceKey, pending }) => {
    applyMainPending(sourceKey, pending)
  })
}

function subscribeCloudHandoff(listener: () => void): () => void {
  ensureMainPendingSubscription()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && unsubMainPending) {
      unsubMainPending()
      unsubMainPending = undefined
    }
  }
}

export function getPendingCloudHandoff(sourceKey: string): PendingCloudHandoff | undefined {
  return pendingBySource.get(sourceKey)
}

function setPendingCloudHandoff(entry: PendingCloudHandoff): void {
  pendingBySource.set(entry.sourceKey, entry)
  emit()
}

export function clearPendingCloudHandoff(sourceKey: string): void {
  const entry = pendingBySource.get(sourceKey)
  if (!entry) return
  pendingBySource.delete(sourceKey)
  emit()
  void shellComputers()
    ?.discardCloudHandoff?.(sourceKey, entry.requestId)
    ?.catch(() => {})
}

/**
 * Hydrates any active/unconfirmed/done Cloud Handoff record held in Electron main-process memory so a full page reload
 * (`Cmd+R`) restores the locked `requestId` and observes live completion without ever writing briefs to browser storage.
 */
export async function hydratePendingCloudHandoff(sourceKey: string): Promise<PendingCloudHandoff | undefined> {
  const existing = pendingBySource.get(sourceKey)
  if (existing && existing.state !== 'submitting') return existing
  const api = shellComputers()
  if (!api?.pendingCloudHandoff) return existing
  try {
    const recovered = await api.pendingCloudHandoff(sourceKey)
    const latest = pendingBySource.get(sourceKey)
    // Ignore an IPC read overtaken by a live push, a new submission or an explicit discard.
    if (latest !== existing) return latest
    if (recovered) applyMainPending(sourceKey, recovered)
    else if (existing && !activeRequests.has(existing)) applyMainPending(sourceKey, null)
    return pendingBySource.get(sourceKey)
  } catch {
    return pendingBySource.get(sourceKey)
  }
}

export function usePendingCloudHandoff(sourceKey: string): PendingCloudHandoff | undefined {
  return useSyncExternalStore(
    subscribeCloudHandoff,
    () => pendingBySource.get(sourceKey),
    () => undefined,
  )
}

/**
 * Executes a Cloud Handoff request OUTSIDE React component lifecycle so pressing Esc while submitting and reopening
 * the dialog immediately reflects live progress and settlement without losing `requestId` or sticking in `submitting`.
 */
export async function submitCloudHandoff(input: {
  sourceKey: string
  requestId: string
  hostId: string
  hostName: string
  mode: HandoffMode
  workspaceId: string
  folderId?: string
  expectedCommit?: string
  harnessId: string
  agentId: string
  useWorktree: boolean
  brief: string
  retryExisting: boolean
  previousState?: 'sending' | 'unknown'
  previousError?: string
  previousCanRetry?: boolean
  previousSessionId?: string
  fallbackError: string
}): Promise<void> {
  const api = shellComputers()
  if (pendingBySource.get(input.sourceKey)?.state === 'submitting') return
  const inFlight: PendingCloudHandoff = {
    sourceKey: input.sourceKey,
    requestId: input.requestId,
    hostId: input.hostId,
    hostName: input.hostName,
    mode: input.mode,
    workspaceId: input.workspaceId,
    ...(input.folderId ? { folderId: input.folderId } : {}),
    ...(input.expectedCommit ? { expectedCommit: input.expectedCommit } : {}),
    harnessId: input.harnessId,
    agentId: input.agentId,
    useWorktree: input.useWorktree,
    brief: input.brief,
    state: 'submitting',
    error: '',
    ...(input.previousCanRetry !== undefined ? { canRetry: input.previousCanRetry } : {}),
    ...(input.previousSessionId ? { sessionId: input.previousSessionId } : {}),
  }
  if (!api?.cloudHandoff) {
    if (!input.retryExisting) setPendingCloudHandoff({ ...inFlight, state: 'rejected', error: input.fallbackError })
    return
  }
  activeRequests.add(inFlight)
  setPendingCloudHandoff(inFlight)
  const stillMine = () => {
    const current = pendingBySource.get(input.sourceKey)
    return current?.requestId === input.requestId && current.state === 'submitting'
  }
  try {
    const res = await api.cloudHandoff({
      hostId: input.hostId,
      hostName: input.hostName,
      sourceKey: input.sourceKey,
      mode: input.mode,
      requestId: input.requestId,
      text: input.brief,
      ...(input.mode === 'code' && input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.mode === 'code' && input.folderId ? { expectedFolderId: input.folderId } : {}),
      ...(input.mode === 'code' && input.expectedCommit ? { expectedCommit: input.expectedCommit } : {}),
      ...(input.mode === 'code' && input.harnessId ? { harnessId: input.harnessId } : {}),
      ...(input.mode === 'code' && input.workspaceId && input.useWorktree ? { useWorktree: true } : {}),
      ...(input.mode === 'agent' && input.agentId ? { agentId: input.agentId } : {}),
      ...(input.retryExisting ? { retry: true } : {}),
    })
    if (!stillMine()) return
    if (!res.ok) {
      if (res.error === 'cancelled') {
        if (!input.retryExisting) {
          clearPendingCloudHandoff(input.sourceKey)
        } else {
          setPendingCloudHandoff({
            ...inFlight,
            state: input.previousState ?? 'unknown',
            error: input.previousError ?? '',
          })
        }
        return
      }
      if (res.error === 'handoff-sending' || res.deliveryStatus === 'sending') {
        setPendingCloudHandoff({
          ...inFlight,
          state: 'sending',
          error: res.message || input.fallbackError,
          errorCode: 'handoff-sending',
          ...(res.canRetry !== undefined ? { canRetry: res.canRetry } : {}),
          ...(res.sessionId ? { sessionId: res.sessionId } : {}),
          status: 'sending',
        })
        return
      }
      // On ANY retry failure (network error, harness unavailable, project missing, unknown) OR unknown outcome on first
      // attempt, preserve the original `requestId` & target lock until Host proves outcome or user explicitly discards.
      if (res.unknown || input.retryExisting) {
        setPendingCloudHandoff({
          ...inFlight,
          state: input.previousState === 'sending' && res.error === 'unavailable' ? 'sending' : 'unknown',
          error: res.message || input.fallbackError,
          errorCode: res.error,
          ...(res.canRetry !== undefined ? { canRetry: res.canRetry } : {}),
          ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        })
        return
      }
      setPendingCloudHandoff({
        ...inFlight,
        state: 'rejected',
        error: res.message || input.fallbackError,
        errorCode: res.error,
      })
      return
    }
    setPendingCloudHandoff({
      ...inFlight,
      state: 'done',
      error: '',
      ...(res.sessionId ? { sessionId: res.sessionId } : {}),
      ...(res.agentId ? { agentId: res.agentId } : {}),
      ...(res.status ? { status: res.status } : {}),
      ...(res.failure ? { failure: res.failure } : {}),
    })
    return
  } catch {
    if (!stillMine()) return
    setPendingCloudHandoff({
      ...inFlight,
      state: input.previousState === 'sending' ? 'sending' : 'unknown',
      error: input.fallbackError,
      errorCode: 'handoff-unknown',
    })
  } finally {
    activeRequests.delete(inFlight)
  }
}
