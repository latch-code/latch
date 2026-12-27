import { useLayoutEffect, useSyncExternalStore } from 'react'
import { containsSecret, type AppSnapshot } from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, type HostApi } from '../../core/api.ts'
import { storageScope, type HostRef } from '../../core/apiHost.ts'
import { storageDeviceCurrent } from '../../core/deviceStorageScope.ts'
import { useApi } from '../../core/hostScope.tsx'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { currentAgentDataAuthority, registerAgentDataCache } from '../useAgentData.ts'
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

/**
 * One Host's dialog (by `api.scope`): a group being made on one computer is never shown, retried or dropped by
 * another's. Its request IDs and resolved local proxy IDs are kept outside the component's lifecycle so retries after a
 * partial failure and closing and reopening the dialog reuse them without duplicating remote proxies or rooms.
 */
interface RoomCreateStore {
  state: RoomCreateDraftState
  generation: number
  /** Whose attempt this is there (Host process, device, scopes); another's starts clean. */
  authority: string | null | undefined
  bindingRequestIds: Map<string, string>
  resolvedBindings: Map<string, string>
}

const stores = new Map<string, RoomCreateStore>()
const listeners = new Set<() => void>()

function storeOf(api: HostRef): RoomCreateStore {
  const scope = storageScope(api)
  let store = stores.get(scope)
  if (!store) {
    store = { state: initialState(), generation: 0, authority: undefined, bindingRequestIds: new Map(), resolvedBindings: new Map() }
    stores.set(scope, store)
  }
  return store
}

function emit(): void {
  for (const listener of listeners) listener()
}

function setState(api: HostRef, updater: (current: RoomCreateDraftState) => RoomCreateDraftState): void {
  const store = storeOf(api)
  store.state = updater(store.state)
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function resetStore(store: RoomCreateStore): void {
  store.generation++
  store.bindingRequestIds.clear()
  store.resolvedBindings = new Map()
  store.state = initialState()
}

/** Forgets one Host's dialog, or every Host's when none is named (signing out of this page). */
export function resetRoomCreateStore(api?: HostRef): void {
  if (api) resetStore(storeOf(api))
  else for (const store of stores.values()) resetStore(store)
  emit()
}

// Another computer joining or leaving this window changes the page's authority too, and must not drop an attempt whose
// outcome is unknown here: each Host's own authority is bound where its dialog reads it (`useRoomCreateDraft`).
registerAgentDataCache(() => {
  if (currentAgentDataAuthority() === null) resetRoomCreateStore()
})

function storageOwner(api: HostRef, snapshot?: AppSnapshot) {
  const device = snapshot?.device
  if (!snapshot?.host?.hostId || device?.status !== 'active' || device.dataScope !== 'all' || !device.scopes.includes('view')) return
  return { hostId: snapshot.host.hostId, deviceId: device.id, key: `latch.room-create.${storageScope(api)}.${device.id}` }
}

function saveAttempt(api: HostRef, snapshot: AppSnapshot | undefined, attempt: FrozenRoomCreateAttempt | null) {
  const owner = storageOwner(api, snapshot)
  if (!owner) return
  try {
    if (!storageDeviceCurrent(storageScope(api), owner.deviceId)) return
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

function readAttempt(api: HostRef, deviceId: string, key: string, hostId: string): FrozenRoomCreateAttempt | null {
  try {
    if (!storageDeviceCurrent(storageScope(api), deviceId)) return null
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

export function useRoomCreateDraft(snapshot?: AppSnapshot, initialWorkspaceId?: string): RoomCreateDraftState {
  const api = useApi()
  const owner = storageOwner(api, snapshot)
  const deviceId = owner?.deviceId
  const key = owner?.key
  const hostId = owner?.hostId
  const authority = snapshot ? snapshotAuthority(snapshot) : null
  useLayoutEffect(() => {
    const store = storeOf(api)
    if (store.authority !== authority) {
      const bound = store.authority !== undefined
      store.authority = authority
      if (bound) resetRoomCreateStore(api)
    }
    if (!deviceId || !key || !hostId || store.state.saving || store.state.frozenAttempt) return
    const attempt = readAttempt(api, deviceId, key, hostId)
    if (!attempt) {
      // A pending create, including one recovered after a reload, owns its original destination.
      const current = store.state
      if (initialWorkspaceId && !current.workspaceId && !current.title && current.selected === null)
        updateRoomCreateDraft(api, { workspaceId: initialWorkspaceId })
      return
    }
    setState(api, current => ({
      ...current,
      frozenAttempt: attempt,
      selected: attempt.memberIds,
      title: attempt.title,
      workspaceId: attempt.workspaceId,
      worktree: attempt.worktree,
      syncRemoteReplies: attempt.syncRemoteReplies ?? true,
    }))
  }, [api, authority, deviceId, key, hostId, initialWorkspaceId])
  return useSyncExternalStore(
    subscribe,
    () => storeOf(api).state,
    () => storeOf(api).state,
  )
}

export function updateRoomCreateDraft(
  api: HostRef,
  patch: Partial<Pick<RoomCreateDraftState, 'selected' | 'title' | 'workspaceId' | 'worktree' | 'syncRemoteReplies' | 'error'>>,
): void {
  setState(api, current => ({ ...current, ...patch }))
}

export function discardFrozenRoomCreateAttempt(api: HostRef, snapshot?: AppSnapshot): void {
  if (storeOf(api).state.saving) return
  saveAttempt(api, snapshot, null)
  setState(api, current => ({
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
export function closeRoomCreateDialog(api: HostRef): void {
  const { state } = storeOf(api)
  if (state.saving || state.frozenAttempt) return
  setState(api, current => ({
    ...initialState(),
    resolvedProxyIds: current.resolvedProxyIds,
  }))
}

function migrateBoundMember(api: HostApi, remoteKey: string, proxyId: string): void {
  storeOf(api).resolvedBindings.set(api.scope + remoteKey, proxyId)
  setState(api, current => {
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

export async function submitRoomCreate(
  api: HostApi,
  input: {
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
  },
): Promise<{ ok: true; roomId: string } | { ok: false }> {
  const store = storeOf(api)
  if (store.state.saving) return { ok: false }
  const epoch = store.generation
  const retrying = store.state.frozenAttempt !== null
  let attempt = store.state.frozenAttempt
  if (!attempt && input.effectiveSelected.length === 0) return { ok: false }
  setState(api, current => ({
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
          let reqId = store.bindingRequestIds.get(api.scope + direct.key)
          if (!reqId) {
            reqId = crypto.randomUUID()
            store.bindingRequestIds.set(api.scope + direct.key, reqId)
          }
          const proxyId = await ensureWorkComputerAgent(api, input.snapshot ?? { customAgents: [] }, direct, {
            requestId: reqId,
            resolvedCache: store.resolvedBindings,
          })
          if (epoch !== store.generation) return { ok: false }
          // Migrate immediately after EACH remote binding succeeds so if a subsequent binding fails,
          // already-created proxy members stay selected and never duplicate on retry.
          migrateBoundMember(api, direct.key, proxyId)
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
      saveAttempt(api, input.snapshot, attempt)
      setState(api, current => ({
        ...current,
        title: finalTitle,
        selected: memberIds,
        frozenAttempt: attempt,
      }))
    }
    const created = await createAgentRoom(api, {
      requestId: attempt.requestId,
      title: attempt.title,
      ...(attempt.workspaceId ? { workspaceId: attempt.workspaceId, worktree: attempt.worktree } : {}),
      memberIds: attempt.memberIds,
      autoRelay: true,
      ...(attempt.syncRemoteReplies !== undefined ? { syncRemoteReplies: attempt.syncRemoteReplies } : {}),
      relayLimit: AGENT_ROOM_LIMITS.relayLimitDefault,
    })
    if (epoch !== store.generation) return { ok: false }
    const roomId = created?.room?.room?.id
    // An incomplete success body cannot identify the created room. Keep its request ID for reconciliation.
    if (typeof roomId !== 'string' || !/^rm_[A-Za-z0-9_-]+$/u.test(roomId)) throw new Error('Missing room receipt')
    saveAttempt(api, input.snapshot, null)
    resetRoomCreateStore(api)
    // Navigation uses the receipt directly. Never block it on a second network round trip.
    void input.refresh().catch(() => {})
    return { ok: true, roomId }
  } catch (cause) {
    if (epoch !== store.generation) return { ok: false }
    // A later refusal says nothing about a previous POST whose response was lost.
    const definitiveRefusal = !retrying && !isUncertain(cause)
    if (definitiveRefusal) saveAttempt(api, input.snapshot, null)
    setState(api, current => {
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
