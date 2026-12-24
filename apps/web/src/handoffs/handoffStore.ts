import { useEffect, useSyncExternalStore } from 'react'
import { shellComputers, type CloudHandoffTrail, type CloudHandoffVerdict, type PendingCloudHandoffSnapshot } from '../core/shell.ts'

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
    const had = pendingBySource.delete(sourceKey)
    // The request is gone from the desktop app, which took its mark off before saying so.
    if (dropMark(sourceKey) || had) emit()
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
  // The desktop app pushes `done` before it answers the request, so the source's trail is set from whichever arrives.
  noteHandedOff(next)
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

/**
 * Where each source was last handed off, as the desktop app keeps it across restarts. `null` is a source that was read
 * and has none, so a session that was never handed off costs one IPC read for the life of the page.
 */
const trailBySource = new Map<string, CloudHandoffTrail | null>()
const trailReads = new Map<string, Promise<void>>()
const MAX_TRAILS = 256

function setTrail(sourceKey: string, trail: CloudHandoffTrail | null): void {
  const previous = trailBySource.get(sourceKey)
  if (
    previous === trail
    // The same record read again. Where it went is part of that: two handoffs to one computer can share a millisecond.
    || (previous
      && trail
      && previous.at === trail.at
      && previous.hostId === trail.hostId
      && previous.unconfirmed === trail.unconfirmed
      && previous.mode === trail.mode
      && previous.sessionId === trail.sessionId
      && previous.agentId === trail.agentId)
  )
    return
  trailBySource.delete(sourceKey)
  trailBySource.set(sourceKey, trail)
  // Oldest read first: a long-lived window that visits many sessions keeps the recent ones.
  if (trailBySource.size > MAX_TRAILS) trailBySource.delete(trailBySource.keys().next().value!)
  emit()
}

/**
 * A request of this page that got no answer and may have started there, by source. Kept beside the trail and shown in
 * front of it, as the desktop app keeps its own: the confirmed handoff under it shows again once the request is settled
 * or let go.
 */
const marksBySource = new Map<string, { requestId: string; view: CloudHandoffTrail }>()

/**
 * Takes this page's mark off a source. What the page read from the desktop app may itself be an older request's mark,
 * which the app replaced when this request was marked: that is read again rather than kept or guessed at.
 */
function dropMark(sourceKey: string): boolean {
  const had = marksBySource.delete(sourceKey)
  if (had && trailBySource.get(sourceKey)?.unconfirmed) {
    trailBySource.delete(sourceKey)
    readTrail(sourceKey)
  }
  return had
}

/** Mirrors what the desktop app writes when a destination confirms: nothing for a delivery its Agent never took. */
function noteHandedOff(record: PendingCloudHandoff): void {
  // No answer yet: the desktop app marks the source the same way, and that mark is what a restart still shows.
  if (record.state === 'unknown' || record.state === 'sending') {
    if (marksBySource.get(record.sourceKey)?.requestId === record.requestId) return
    marksBySource.set(record.sourceKey, {
      requestId: record.requestId,
      view: {
        sourceKey: record.sourceKey,
        hostId: record.hostId,
        hostName: record.hostName,
        mode: record.mode,
        ...(record.mode === 'agent' && record.agentId ? { agentId: record.agentId } : {}),
        unconfirmed: true,
        at: new Date().toISOString(),
      },
    })
    emit()
    return
  }
  // Settled either way: refused, failed there or handed off, it is no longer "may have started".
  if (record.state !== 'done' && record.state !== 'rejected') return
  if (marksBySource.get(record.sourceKey)?.requestId === record.requestId && dropMark(record.sourceKey)) emit()
  if (record.state !== 'done') return
  // Refused before the Agent took it: no session is named. A turn that ran there and then failed was handed off.
  if ((record.status === 'failed' || record.status === 'cancelled' || record.status === 'interrupted') && !record.sessionId) return
  if (record.mode === 'agent' && !record.agentId) return
  const known = trailBySource.get(record.sourceKey)
  // The same handoff seen again (a reload, a late push) keeps its first time.
  if (
    known
    && !known.unconfirmed
    && known.hostId === record.hostId
    && known.sessionId === record.sessionId
    && known.agentId === (record.mode === 'agent' ? record.agentId : undefined)
  )
    return
  setTrail(record.sourceKey, {
    sourceKey: record.sourceKey,
    hostId: record.hostId,
    hostName: record.hostName,
    mode: record.mode,
    ...(record.mode === 'code' && record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.mode === 'agent' && record.agentId ? { agentId: record.agentId } : {}),
    at: new Date().toISOString(),
  })
}

function readTrail(sourceKey: string): void {
  if (trailBySource.has(sourceKey) || trailReads.has(sourceKey)) return
  const read = shellComputers()?.cloudHandoffTrail?.(sourceKey)
  if (!read) return
  const pending = read
    .then(trail => {
      // A handoff that finished while the read was in flight is newer than the file.
      if (!trailBySource.has(sourceKey)) setTrail(sourceKey, trail ?? null)
    })
    .catch(() => {})
    .finally(() => {
      trailReads.delete(sourceKey)
    })
  trailReads.set(sourceKey, pending)
}

/**
 * The desktop app deletes a removed computer's records from its file and does not tell the page. What the page already
 * read would keep saying "handed to X" until a reload, so the page drops it when X leaves the list of paired computers.
 */
function dropTrailsOfUnpaired(paired: ReadonlySet<string>): void {
  let changed = false
  for (const [sourceKey, trail] of trailBySource) {
    if (!trail || paired.has(trail.hostId)) continue
    trailBySource.set(sourceKey, null)
    changed = true
  }
  for (const [sourceKey, mark] of marksBySource) {
    if (paired.has(mark.view.hostId)) continue
    marksBySource.delete(sourceKey)
    changed = true
  }
  if (changed) emit()
}

/**
 * The last successful handoff of this source, or undefined while unknown or when there is none. `paired` is the ids of
 * the other computers this Mac is paired with, undefined until that list has loaded.
 */
export function useCloudHandoffTrail(sourceKey: string | undefined, paired: readonly string[] | undefined): CloudHandoffTrail | undefined {
  useEffect(() => {
    if (sourceKey) readTrail(sourceKey)
  }, [sourceKey])
  const pairedKey = paired?.join('\0')
  useEffect(() => {
    if (pairedKey !== undefined) dropTrailsOfUnpaired(new Set(pairedKey ? pairedKey.split('\0') : []))
    // A record read after this ran is checked by the next change of the list; `sourceKey` covers a new read.
  }, [pairedKey, sourceKey])
  return (
    useSyncExternalStore(
      subscribeCloudHandoff,
      () => (sourceKey ? (marksBySource.get(sourceKey)?.view ?? trailBySource.get(sourceKey)) : undefined),
      () => undefined,
    ) ?? undefined
  )
}

/**
 * Forgets the record here and in the desktop app. The work on the other computer is untouched. A refusal puts the
 * record back: hidden here and still on disk, it would return after a restart without a word.
 */
export function forgetCloudHandoffTrail(sourceKey: string): void {
  const previous = trailBySource.get(sourceKey) ?? null
  const mark = marksBySource.get(sourceKey)
  marksBySource.delete(sourceKey)
  if (previous === null && mark) emit()
  setTrail(sourceKey, null)
  const forget = shellComputers()?.forgetCloudHandoffTrail?.(sourceKey)
  if (!forget) return
  const restore = () => {
    if (mark && !marksBySource.has(sourceKey)) marksBySource.set(sourceKey, mark)
    if (previous && trailBySource.get(sourceKey) === null) setTrail(sourceKey, previous)
    else if (mark) emit()
  }
  forget.then(result => {
    if (!result?.ok) restore()
  }, restore)
}

const verifying = new Map<string, Promise<CloudHandoffVerdict['outcome']>>()

/**
 * Asks the destination about this source's unanswered handoff and takes the answer into what the page shows: where it
 * went, or nothing when the destination never got it. One question at a time per source.
 */
export function verifyCloudHandoff(sourceKey: string): Promise<CloudHandoffVerdict['outcome']> {
  const running = verifying.get(sourceKey)
  if (running) return running
  const ask = shellComputers()?.verifyCloudHandoff?.(sourceKey)
  if (!ask) return Promise.resolve('unreachable')
  const settledAsk = ask
    .then(
      (verdict): CloudHandoffVerdict['outcome'] => {
        if (!verdict) return 'unreachable'
        if (verdict.outcome === 'arrived') {
          marksBySource.delete(sourceKey)
          trailBySource.delete(sourceKey)
          setTrail(sourceKey, verdict.trail)
        } else if (verdict.outcome === 'absent' || verdict.outcome === 'not-started') {
          // The mark is off in the desktop app; what shows now is whatever was confirmed before it.
          marksBySource.delete(sourceKey)
          trailBySource.delete(sourceKey)
          readTrail(sourceKey)
          emit()
        }
        return verdict.outcome
      },
      (): CloudHandoffVerdict['outcome'] => 'unreachable',
    )
    .finally(() => {
      verifying.delete(sourceKey)
    })
  verifying.set(sourceKey, settledAsk)
  return settledAsk
}

/** Tests start from an empty page. */
export function resetCloudHandoffTrails(): void {
  trailBySource.clear()
  trailReads.clear()
  marksBySource.clear()
  verifying.clear()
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
  const marked = marksBySource.get(sourceKey)?.requestId === entry.requestId
  if (marked) marksBySource.delete(sourceKey)
  emit()
  const reread = () => {
    // The app has taken the mark off by now; what the page read earlier may be an older mark it replaced.
    if (!marked || !trailBySource.get(sourceKey)?.unconfirmed) return
    trailBySource.delete(sourceKey)
    readTrail(sourceKey)
  }
  const discard = shellComputers()?.discardCloudHandoff?.(sourceKey, entry.requestId)
  if (discard) void discard.then(reread, () => {})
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
    const finished: PendingCloudHandoff = {
      ...inFlight,
      state: 'done',
      error: '',
      ...(res.sessionId ? { sessionId: res.sessionId } : {}),
      ...(res.agentId ? { agentId: res.agentId } : {}),
      ...(res.status ? { status: res.status } : {}),
      ...(res.failure ? { failure: res.failure } : {}),
    }
    noteHandedOff(finished)
    setPendingCloudHandoff(finished)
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
