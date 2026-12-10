import { useSyncExternalStore } from 'react'
import type { QuotaResetOutcome, QuotaResetReceipt } from '@latch-code/protocol'
import { ApiError, api, errorMessage, isUncertain, newRequestId } from '../core/api.ts'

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
export async function refreshLimits(ids?: readonly string[], retry = false): Promise<string[]> {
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

let reads: Promise<unknown> = Promise.resolve()

/**
 * One read of the usage records. The Host reads them one at a time and tells a second to come back a second later, so
 * the page queues its own: the limits' recent use and the usage view's first read, asked together on opening, both
 * land at once. A read aborted while it waits is never sent.
 */
export function readUsage<T>(route: 'usage' | 'model-usage', body: object, signal?: AbortSignal): Promise<T> {
  const read = reads.then(() => {
    signal?.throwIfAborted()
    return api<T>(route, { method: 'POST', body, ...(signal ? { signal } : {}) })
  })
  reads = read.catch(() => {})
  return read
}

let current: UsageRequest | null = null
const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}

/** Opens the surface (or points the open one at another scope); every entry, the chip and the shortcut call this. */
export function openUsage(request: UsageRequest = { view: 'limits' }): void {
  current = request
  if (request.armReset && request.harnessId) armQuotaReset(request.harnessId)
  notify()
}

/** Consumes `armReset` once the target card has taken focus, so switching tabs does not re-open confirmation. */
export function clearUsageArmReset(harnessId: string): void {
  if (!current?.armReset || current.harnessId !== harnessId) return
  const { armReset: _arm, ...rest } = current
  current = rest
  notify()
}

export function closeUsage(): void {
  if (current === null) return
  current = null
  notify()
}

/** The shortcut: opens it on every Harness's limits, or closes it when it is open. */
export function toggleUsage(): void {
  if (current) closeUsage()
  else openUsage()
}

export function useUsageRequest(): UsageRequest | null {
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

let resetAuthority: string | null = null
let resetEpoch = 0
const resetStates = new Map<string, QuotaResetViewState>()
const resetTimers = new Map<string, ReturnType<typeof setTimeout>>()
const resetListeners = new Set<() => void>()

function notifyResets(): void {
  for (const listener of resetListeners) listener()
}

function clearDoneTimer(harnessId: string): void {
  const timer = resetTimers.get(harnessId)
  if (timer !== undefined) {
    clearTimeout(timer)
    resetTimers.delete(harnessId)
  }
}

function setResetState(harnessId: string, next: QuotaResetViewState): void {
  clearDoneTimer(harnessId)
  if (next.phase === 'idle') resetStates.delete(harnessId)
  else resetStates.set(harnessId, next)
  notifyResets()
}

/** Clears per-Harness reset-pass redemption states when the connected Host, device or scope changes. */
export function bindQuotaResetAuthority(authority: string | null): void {
  if (resetAuthority === authority) return
  resetAuthority = authority
  resetEpoch++
  for (const timer of resetTimers.values()) clearTimeout(timer)
  resetTimers.clear()
  if (resetStates.size > 0) {
    resetStates.clear()
    notifyResets()
  }
}

export function getQuotaResetState(harnessId: string): QuotaResetViewState {
  return resetStates.get(harnessId) ?? IDLE_RESET_STATE
}

export function useQuotaResetState(harnessId: string): QuotaResetViewState {
  return useSyncExternalStore(
    listener => {
      resetListeners.add(listener)
      return () => {
        resetListeners.delete(listener)
      }
    },
    () => getQuotaResetState(harnessId),
    () => IDLE_RESET_STATE,
  )
}

export function armQuotaReset(harnessId: string): void {
  const existing = getQuotaResetState(harnessId)
  if (existing.phase === 'submitting' || existing.phase === 'unknown') return
  setResetState(harnessId, { phase: 'confirm' })
}

export function cancelQuotaReset(harnessId: string): void {
  const existing = getQuotaResetState(harnessId)
  if (existing.phase === 'submitting' || existing.phase === 'unknown') return
  setResetState(harnessId, IDLE_RESET_STATE)
}

/** Discards an unknown receipt only when the person explicitly gives up on checking it. */
export function abandonQuotaReset(harnessId: string): void {
  const existing = getQuotaResetState(harnessId)
  if (existing.phase === 'submitting') return
  setResetState(harnessId, IDLE_RESET_STATE)
}

function settleDone(harnessId: string, epoch: number, receipt: QuotaResetReceipt): void {
  if (epoch !== resetEpoch || !receipt.outcome) return
  const remaining = receipt.quota?.resetCredits?.availableCount
  setResetState(harnessId, {
    phase: 'done',
    outcome: receipt.outcome,
    ...(remaining !== undefined ? { remaining } : {}),
  })
  const timer = setTimeout(() => {
    resetTimers.delete(harnessId)
    if (epoch === resetEpoch && getQuotaResetState(harnessId).phase === 'done') {
      setResetState(harnessId, IDLE_RESET_STATE)
    }
  }, DONE_HOLD_MS)
  resetTimers.set(harnessId, timer)
}

/**
 * Redeems one rate-limit reset pass for `harnessId`, or verifies and replays an earlier unknown attempt under its
 * original `requestId` so a dropped response never spends a second pass.
 */
export async function submitQuotaReset(harnessId: string): Promise<void> {
  const existing = getQuotaResetState(harnessId)
  if (existing.phase === 'submitting') return
  const fromUnknown = existing.phase === 'unknown' && existing.requestId !== undefined
  const requestId = fromUnknown ? existing.requestId! : newRequestId()
  const epoch = resetEpoch
  setResetState(harnessId, { phase: 'submitting', requestId })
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
      if (epoch !== resetEpoch) return
      if (checked && checkStatus === 200 && checked.state === 'done' && checked.outcome) {
        settleDone(harnessId, epoch, checked)
        return
      }
    }
    const receipt = await api<QuotaResetReceipt>(`agents/${encodedId}/quota/reset`, {
      method: 'POST',
      body: { requestId },
      timeoutMs: RESET_TIMEOUT_MS,
    })
    if (epoch !== resetEpoch) return
    if (receipt.state === 'done' && receipt.outcome) {
      settleDone(harnessId, epoch, receipt)
      return
    }
    setResetState(harnessId, { phase: 'unknown', requestId })
  } catch (cause) {
    if (epoch !== resetEpoch) return
    if (isUncertain(cause)) {
      setResetState(harnessId, { phase: 'unknown', requestId, error: errorMessage(cause) })
    } else {
      setResetState(harnessId, { phase: 'error', error: errorMessage(cause) })
    }
  }
}
