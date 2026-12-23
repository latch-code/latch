import { useSyncExternalStore } from 'react'
import type { QuotaResetOutcome, QuotaResetReceipt } from '@latch-code/protocol'
import { type HostApi, ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'

export type UsageView = 'limits' | 'usage'

/**
 * What the one 额度与用量 surface is asked to show: a view, and optionally one Harness's limits (from its composer chip) or
 * one model service's usage (from a session on it). Without a scope it shows every Harness and every service.
 */
export interface UsageRequest {
  view: UsageView
  harnessId?: string
  providerId?: string
  /** Opens with this Harness's reset-pass confirmation unfolded and focused. */
  armReset?: boolean
}

/**
 * Someone looks at limits: asks the Host to read those that are missing or old, in the background, for every Harness or
 * for `ids`; what arrives comes with the catalog. The Host keeps the limits on how often; a refusal says nothing here.
 * Resolves with the Harnesses the Host asked.
 */
export async function refreshLimits(api: HostApi, ids?: readonly string[], retry = false): Promise<string[]> {
  try {
    const answer = await api<{ asked?: unknown }>('quota/refresh', {
      method: 'POST',
      body: { ...(ids ? { ids: [...ids] } : {}), ...(retry ? { retry } : {}) },
    })
    return Array.isArray(answer.asked) ? answer.asked.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** The last read of each Host (`api.scope`), which the next one waits for. */
const reads = new Map<string, Promise<unknown>>()

/**
 * One read of the usage records. The Host reads them one at a time and tells a second to come back a second later, so
 * the page queues its own: the limits' recent use and the usage view's first read, asked together on opening, both
 * land at once. A read aborted while it waits is never sent.
 */
export function readUsage<T>(api: HostApi, route: 'usage' | 'model-usage', body: object, signal?: AbortSignal): Promise<T> {
  const read = (reads.get(api.scope) ?? Promise.resolve()).then(() => {
    signal?.throwIfAborted()
    return api<T>(route, { method: 'POST', body, ...(signal ? { signal } : {}) })
  })
  reads.set(
    api.scope,
    read.catch(() => {}),
  )
  return read
}

/** The request, and the Host it is for (`HostApi.scope`): only that computer's shell draws the surface. */
let current: (UsageRequest & { scope: string }) | null = null
const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}

/** Opens the surface (or points the open one at another scope); every entry, the chip and the shortcut call this. */
export function openUsage(api: HostApi, request: UsageRequest = { view: 'limits' }): void {
  current = { ...request, scope: api.scope }
  notify()
}

/** Consumes `armReset` once the target card has taken focus, so switching tabs does not re-open confirmation. */
export function clearUsageArmReset(harnessId: string): void {
  if (!current?.armReset || current.harnessId !== harnessId) return
  const { armReset: _arm, ...rest } = current
  current = rest
  notify()
}

/** Shuts the surface; given a Host, only when it is that Host's, so one computer never shuts another's. */
export function closeUsage(api?: HostApi): void {
  if (current === null || (api && current.scope !== api.scope)) return
  current = null
  notify()
}

/** The shortcut: opens it on every Harness's limits, or closes it when it is open. */
export function toggleUsage(api: HostApi): void {
  if (current?.scope === api.scope) closeUsage(api)
  else openUsage(api)
}

/** The request for this place's Host (`useApi()`), or null while the surface is shut or shows another computer's. */
export function useUsageRequest(): UsageRequest | null {
  const api = useApi()
  const request = useOpenUsage()
  return request?.scope === api.scope ? request : null
}

/** The Host whose limits the window's entries open: the computer on stage. */
export function useStageUsage(): { api: HostApi; open: boolean } {
  const own = useApi()
  const registry = useHostRegistry()
  const api = (registry?.isRemoteStage ? registry.stageEntry?.api : undefined) ?? own
  return { api, open: useOpenUsage()?.scope === api.scope }
}

function useOpenUsage() {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => current,
    () => null,
  )
}

// ---- Rate-limit reset pass redemption state (kept across modal close/reopen so unknown writes retain requestId) ----

const RESET_TIMEOUT_MS = 35_000
const DONE_HOLD_MS = 3_600

export type QuotaResetPhase = 'idle' | 'confirm' | 'submitting' | 'unknown' | 'done' | 'error'

export interface QuotaResetViewState {
  phase: QuotaResetPhase
  requestId?: string
  outcome?: QuotaResetOutcome
  remaining?: number
  error?: string
}

const IDLE_RESET_STATE: QuotaResetViewState = { phase: 'idle' }

/**
 * Per Host (`api.scope`): who the receipts below belong to there, and a count that moves when that changes. Each
 * computer's are its own, so one computer's device or scopes changing never drops another's unknown receipt, which
 * would let a second pass be spent on a retry under a new `requestId`.
 */
const resetAuthorities = new Map<string, { authority: string | null; epoch: number }>()
/** Moves when this page signs out, which no answer still on its way to any Host outlives. */
let resetGeneration = 0
const epochOf = (api: HostApi): string => `${resetGeneration}:${resetAuthorities.get(api.scope)?.epoch ?? 0}`
const resetKey = (api: HostApi, harnessId: string): string => `${api.scope}\n${harnessId}`
/** By Host and Harness (`resetKey`), as the timers below. */
const resetStates = new Map<string, QuotaResetViewState>()
const resetTimers = new Map<string, ReturnType<typeof setTimeout>>()
const resetListeners = new Set<() => void>()

function notifyResets(): void {
  for (const listener of resetListeners) listener()
}

function clearDoneTimer(key: string): void {
  const timer = resetTimers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    resetTimers.delete(key)
  }
}

function setResetState(api: HostApi, harnessId: string, next: QuotaResetViewState): void {
  const key = resetKey(api, harnessId)
  clearDoneTimer(key)
  if (next.phase === 'idle') resetStates.delete(key)
  else resetStates.set(key, next)
  notifyResets()
}

/** Clears that Host's reset-pass redemption states when its device or scopes change. */
export function bindQuotaResetAuthority(api: HostApi, authority: string | null): void {
  const bound = resetAuthorities.get(api.scope)
  if (bound ? bound.authority === authority : authority === null) return
  resetAuthorities.set(api.scope, { authority, epoch: (bound?.epoch ?? 0) + 1 })
  const own = `${api.scope}\n`
  let cleared = false
  for (const key of [...resetStates.keys()]) {
    if (!key.startsWith(own)) continue
    clearDoneTimer(key)
    resetStates.delete(key)
    cleared = true
  }
  for (const key of [...resetTimers.keys()]) if (key.startsWith(own)) clearDoneTimer(key)
  if (cleared) notifyResets()
}

/** Signing out of this page: every computer's receipts go, and answers still on their way are ignored. */
export function forgetQuotaResets(): void {
  resetGeneration += 1
  resetAuthorities.clear()
  for (const key of [...resetTimers.keys()]) clearDoneTimer(key)
  if (resetStates.size === 0) return
  resetStates.clear()
  notifyResets()
}

export function getQuotaResetState(api: HostApi, harnessId: string): QuotaResetViewState {
  return resetStates.get(resetKey(api, harnessId)) ?? IDLE_RESET_STATE
}

export function useQuotaResetState(harnessId: string): QuotaResetViewState {
  const api = useApi()
  return useSyncExternalStore(
    listener => {
      resetListeners.add(listener)
      return () => {
        resetListeners.delete(listener)
      }
    },
    () => getQuotaResetState(api, harnessId),
    () => IDLE_RESET_STATE,
  )
}

export function armQuotaReset(api: HostApi, harnessId: string): void {
  const existing = getQuotaResetState(api, harnessId)
  if (existing.phase === 'submitting' || existing.phase === 'unknown') return
  setResetState(api, harnessId, { phase: 'confirm' })
}

export function cancelQuotaReset(api: HostApi, harnessId: string): void {
  const existing = getQuotaResetState(api, harnessId)
  if (existing.phase === 'submitting' || existing.phase === 'unknown') return
  setResetState(api, harnessId, IDLE_RESET_STATE)
}

/** Discards an unknown receipt only when the person explicitly gives up on checking it. */
export function abandonQuotaReset(api: HostApi, harnessId: string): void {
  const existing = getQuotaResetState(api, harnessId)
  if (existing.phase === 'submitting') return
  setResetState(api, harnessId, IDLE_RESET_STATE)
}

function settleDone(api: HostApi, harnessId: string, epoch: string, receipt: QuotaResetReceipt): void {
  if (epoch !== epochOf(api) || !receipt.outcome) return
  const remaining = receipt.quota?.resetCredits?.availableCount
  setResetState(api, harnessId, {
    phase: 'done',
    outcome: receipt.outcome,
    ...(remaining !== undefined ? { remaining } : {}),
  })
  const timer = setTimeout(() => {
    resetTimers.delete(resetKey(api, harnessId))
    if (epoch === epochOf(api) && getQuotaResetState(api, harnessId).phase === 'done') {
      setResetState(api, harnessId, IDLE_RESET_STATE)
    }
  }, DONE_HOLD_MS)
  resetTimers.set(resetKey(api, harnessId), timer)
}

/**
 * Redeems one rate-limit reset pass for `harnessId`, or verifies and replays an earlier unknown attempt under its
 * original `requestId` so a dropped response never spends a second pass.
 */
export async function submitQuotaReset(api: HostApi, harnessId: string): Promise<void> {
  const existing = getQuotaResetState(api, harnessId)
  if (existing.phase === 'submitting') return
  const fromUnknown = existing.phase === 'unknown' && existing.requestId !== undefined
  const requestId = fromUnknown ? existing.requestId! : newRequestId()
  const epoch = epochOf(api)
  setResetState(api, harnessId, { phase: 'submitting', requestId })
  const encodedId = encodeURIComponent(harnessId)
  try {
    if (fromUnknown) {
      let checkStatus = 0
      const checked = await api<QuotaResetReceipt>(`agents/${encodedId}/quota/resets/${encodeURIComponent(requestId)}`, {
        onMeta: meta => {
          checkStatus = meta.status
        },
      }).catch((cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 404 && cause.code === 'quota-reset-missing') return undefined
        throw cause
      })
      if (epoch !== epochOf(api)) return
      if (checked && checkStatus === 200 && checked.state === 'done' && checked.outcome) {
        settleDone(api, harnessId, epoch, checked)
        return
      }
    }
    const receipt = await api<QuotaResetReceipt>(`agents/${encodedId}/quota/reset`, {
      method: 'POST',
      body: { requestId },
      timeoutMs: RESET_TIMEOUT_MS,
    })
    if (epoch !== epochOf(api)) return
    if (receipt.state === 'done' && receipt.outcome) {
      settleDone(api, harnessId, epoch, receipt)
      return
    }
    setResetState(api, harnessId, { phase: 'unknown', requestId })
  } catch (cause) {
    if (epoch !== epochOf(api)) return
    if (isUncertain(cause)) {
      setResetState(api, harnessId, { phase: 'unknown', requestId, error: errorMessage(cause) })
    } else {
      setResetState(api, harnessId, { phase: 'error', error: errorMessage(cause) })
    }
  }
}
