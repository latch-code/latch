import { useLayoutEffect, useSyncExternalStore } from 'react'
import { containsSecret, type AppSnapshot } from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain } from '../../core/api.ts'
import { storageDeviceCurrent } from '../../core/deviceStorageScope.ts'
import { registerAgentDataCache } from '../useAgentData.ts'
import { AGENT_ROOM_LIMITS, createAgentRoom, ensureWorkComputerAgent, type DirectRemoteRoomAgent } from './roomsModel.ts'

export interface FrozenRoomCreateAttempt {
  requestId: string
  title: string
  workspaceId: string
  worktree: boolean
  memberIds: string[]
  syncRemoteReplies?: boolean
}

export interface RoomCreateDraftState {
  selected: string[] | null
  title: string
  workspaceId: string
  worktree: boolean
  syncRemoteReplies: boolean
  saving: boolean
  error: string
  needsAccess?: boolean
  resolvedProxyIds: ReadonlySet<string>
  frozenAttempt: FrozenRoomCreateAttempt | null
}

function initialState(): RoomCreateDraftState {
  return {
    selected: null,
    title: '',
    workspaceId: '',
    worktree: false,
    syncRemoteReplies: true,
    saving: false,
    error: '',
    resolvedProxyIds: new Set(),
    frozenAttempt: null,
  }
}

let state: RoomCreateDraftState = initialState()
// Stable per-target request IDs & resolved local proxy IDs kept outside component lifecycle so partial-failure
// retries and modal close/reopen reuse bindings idempotently without duplicating remote proxies or rooms.
const bindingRequestIds = new Map<string, string>()
let generation = 0
let resolvedBindings = new Map<string, string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function setState(updater: (current: RoomCreateDraftState) => RoomCreateDraftState): void {
  state = updater(state)
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetRoomCreateStore(): void {
  generation++
  bindingRequestIds.clear()
  resolvedBindings = new Map()
  state = initialState()
  emit()
}

registerAgentDataCache(() => {
  resetRoomCreateStore()
})

function storageOwner(snapshot?: AppSnapshot) {
  const device = snapshot?.device
  if (!snapshot?.host?.hostId || device?.status !== 'active' || device.dataScope !== 'all' || !device.scopes.includes('view')) return
  return { hostId: snapshot.host.hostId, deviceId: device.id, key: `latch.room-create.${location.origin}.${device.id}` }
}

function saveAttempt(snapshot: AppSnapshot | undefined, attempt: FrozenRoomCreateAttempt | null) {
  const owner = storageOwner(snapshot)
  if (!owner) return
  try {
    if (!storageDeviceCurrent(location.origin, owner.deviceId)) return
    const encoded = attempt && JSON.stringify({ ...attempt, hostId: owner.hostId })
    if (encoded && !containsSecret(encoded) && !containsSecret(attempt.title.trim().replace(/\s+/gu, ' '))) {
      sessionStorage.setItem(owner.key, encoded)
    } else {
      sessionStorage.removeItem(owner.key)
    }
  } catch {
    // Storage may be disabled. The in-memory attempt remains retryable.
  }
}

function readAttempt(deviceId: string, key: string, hostId: string): FrozenRoomCreateAttempt | null {
  try {
    if (!storageDeviceCurrent(location.origin, deviceId)) return null
    const raw = sessionStorage.getItem(key)
    if (!raw || raw.length > 8192 || containsSecret(raw)) return null
    const value = JSON.parse(raw) as FrozenRoomCreateAttempt & { hostId: string }
    if (value?.hostId !== hostId) return null
    const { requestId, title, memberIds, workspaceId, worktree, syncRemoteReplies } = value
    if (
      typeof requestId !== 'string'
      || !/^[a-f0-9-]{36}$/u.test(requestId)
      || typeof title !== 'string'
      || !title.trim()
      || title.length > AGENT_ROOM_LIMITS.titleChars * 2
      || containsSecret(title.trim().replace(/\s+/gu, ' '))
      || !Array.isArray(memberIds)
      || !memberIds.length
      || memberIds.length > AGENT_ROOM_LIMITS.members
      || !memberIds.every(id => typeof id === 'string' && /^(general|agt_[a-f0-9-]{36})$/u.test(id))
      || typeof workspaceId !== 'string'
      || workspaceId.length > 128
      || typeof worktree !== 'boolean'
      || (syncRemoteReplies !== undefined && typeof syncRemoteReplies !== 'boolean')
    )
      return null
    return { requestId, title, memberIds, workspaceId, worktree, ...(syncRemoteReplies !== undefined ? { syncRemoteReplies } : {}) }
  } catch {
    return null
  }
}

export function useRoomCreateDraft(snapshot?: AppSnapshot): RoomCreateDraftState {
  const owner = storageOwner(snapshot)
  const deviceId = owner?.deviceId
  const key = owner?.key
  const hostId = owner?.hostId
  useLayoutEffect(() => {
    if (!deviceId || !key || !hostId || state.saving || state.frozenAttempt) return
    const attempt = readAttempt(deviceId, key, hostId)
    if (!attempt) return
    setState(current => ({
      ...current,
      frozenAttempt: attempt,
      selected: attempt.memberIds,
      title: attempt.title,
      workspaceId: attempt.workspaceId,
      worktree: attempt.worktree,
      syncRemoteReplies: attempt.syncRemoteReplies ?? true,
    }))
  }, [deviceId, key, hostId, snapshot?.instanceId])
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  )
}

export function updateRoomCreateDraft(
  patch: Partial<Pick<RoomCreateDraftState, 'selected' | 'title' | 'workspaceId' | 'worktree' | 'syncRemoteReplies' | 'error'>>,
): void {
  setState(current => ({ ...current, ...patch }))
}

export function discardFrozenRoomCreateAttempt(snapshot?: AppSnapshot): void {
  if (state.saving) return
  saveAttempt(snapshot, null)
  setState(current => ({
    ...current,
    frozenAttempt: null,
    needsAccess: false,
    error: '',
  }))
}

/**
 * Resets transient form inputs when the user closes a clean dialog, while ALWAYS preserving any in-flight or
 * unconfirmed `frozenAttempt` (and resolved remote proxy IDs) across Esc / Cancel / reopen.
 */
export function closeRoomCreateDialog(): void {
  if (state.saving || state.frozenAttempt) return
  setState(current => ({
    ...initialState(),
    resolvedProxyIds: current.resolvedProxyIds,
  }))
}

function migrateBoundMember(remoteKey: string, proxyId: string): void {
  resolvedBindings.set(remoteKey, proxyId)
  setState(current => {
    const nextResolved = new Set(current.resolvedProxyIds)
    nextResolved.add(proxyId)
    const nextSelected = current.selected ? [...new Set(current.selected.map(item => (item === remoteKey ? proxyId : item)))] : null
    return {
      ...current,
      resolvedProxyIds: nextResolved,
      selected: nextSelected,
    }
  })
}

export async function submitRoomCreate(input: {
  snapshot: AppSnapshot | undefined
  effectiveSelected: readonly string[]
  directRemoteByKey: ReadonlyMap<string, DirectRemoteRoomAgent>
  title: string
  autoTitle: string
  workspaceId: string
  worktree: boolean
  hasRemoteSelected: boolean
  syncRemoteReplies: boolean
  refresh: () => Promise<void>
}): Promise<{ ok: true; roomId: string } | { ok: false }> {
  if (state.saving) return { ok: false }
  const epoch = generation
  const retrying = state.frozenAttempt !== null
  let attempt = state.frozenAttempt
  if (!attempt && input.effectiveSelected.length === 0) return { ok: false }
  setState(current => ({
    ...current,
    selected: current.selected ?? [...input.effectiveSelected],
    saving: true,
    error: '',
  }))
  try {
    if (!attempt) {
      const resolvedMemberIds: string[] = []
      for (const id of input.effectiveSelected) {
        const direct = input.directRemoteByKey.get(id)
        if (direct) {
          if (!direct.deliverable) continue
          let reqId = bindingRequestIds.get(direct.key)
          if (!reqId) {
            reqId = crypto.randomUUID()
            bindingRequestIds.set(direct.key, reqId)
          }
          const proxyId = await ensureWorkComputerAgent(input.snapshot ?? { customAgents: [] }, direct, {
            requestId: reqId,
            resolvedCache: resolvedBindings,
          })
          if (epoch !== generation) return { ok: false }
          // Migrate immediately after EACH remote binding succeeds so if a subsequent binding fails,
          // already-created proxy members stay selected and never duplicate on retry.
          migrateBoundMember(direct.key, proxyId)
          resolvedMemberIds.push(proxyId)
        } else {
          resolvedMemberIds.push(id)
        }
      }
      const memberIds = [...new Set(resolvedMemberIds)]
      const finalTitle = input.title.trim() || input.autoTitle
      attempt = {
        requestId: crypto.randomUUID(),
        title: finalTitle,
        workspaceId: input.workspaceId,
        worktree: input.worktree,
        memberIds,
        ...(input.hasRemoteSelected ? { syncRemoteReplies: input.syncRemoteReplies } : {}),
      }
      saveAttempt(input.snapshot, attempt)
      setState(current => ({
        ...current,
        title: finalTitle,
        selected: memberIds,
        frozenAttempt: attempt,
      }))
    }
    const created = await createAgentRoom({
      requestId: attempt.requestId,
      title: attempt.title,
      ...(attempt.workspaceId ? { workspaceId: attempt.workspaceId, worktree: attempt.worktree } : {}),
      memberIds: attempt.memberIds,
      autoRelay: true,
      ...(attempt.syncRemoteReplies !== undefined ? { syncRemoteReplies: attempt.syncRemoteReplies } : {}),
      relayLimit: AGENT_ROOM_LIMITS.relayLimitDefault,
    })
    if (epoch !== generation) return { ok: false }
    const roomId = created?.room?.room?.id
    // An incomplete success body cannot identify the created room. Keep its request ID for reconciliation.
    if (typeof roomId !== 'string' || !/^rm_[A-Za-z0-9_-]+$/u.test(roomId)) throw new Error('Missing room receipt')
    saveAttempt(input.snapshot, null)
    resetRoomCreateStore()
    // Navigation uses the receipt directly. Never block it on a second network round trip.
    void input.refresh().catch(() => {})
    return { ok: true, roomId }
  } catch (cause) {
    if (epoch !== generation) return { ok: false }
    // A later refusal says nothing about a previous POST whose response was lost.
    const definitiveRefusal = !retrying && !isUncertain(cause)
    if (definitiveRefusal) saveAttempt(input.snapshot, null)
    setState(current => {
      const keepFrozen = !definitiveRefusal && current.frozenAttempt !== null
      return {
        ...current,
        saving: false,
        needsAccess: keepFrozen && cause instanceof ApiError && cause.status === 403,
        frozenAttempt: keepFrozen ? current.frozenAttempt : null,
        // Never show a contradictory red "refresh page" alert underneath the amber frozen retry notice.
        error: keepFrozen ? '' : errorMessage(cause),
      }
    })
    return { ok: false }
  }
}
