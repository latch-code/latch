import { useSyncExternalStore } from 'react'
import { errorMessage, isUncertain, newRequestId, storageScope } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AGENT_DELIVERY_COPY } from './model.ts'

/**
 * One hand-over per Agent chat, for every row that offers it and across the rows leaving and coming back: which chat
 * has a send on its way, and the request ID of a send whose outcome is unknown, so pressing again on any row repeats
 * that same request. Kept per computer, device and chat; an ID goes when the Host answered, either way.
 */
const inFlight = new Set<string>()
const unknownRequests = new Map<string, string>()
const UNKNOWN_LIMIT = 32
const listeners = new Set<() => void>()
const changed = () => {
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Test seam: what a page reload does to this module. */
export function resetHandNow(): void {
  inFlight.clear()
  unknownRequests.clear()
  changed()
}

/**
 * Hands a held result to its Agent now: one press sends the person's own message to the chat the result waits in, and
 * the Host passes the result on with it. The chat's input is left as it is. `sessionId` is that chat, and undefined
 * when a press could not do this (the caller then offers to open the chat instead).
 */
export function useHandNow(shell: ShellState, sessionId: string | undefined): { sending: boolean; hand: () => Promise<void> } {
  const api = useApi()
  const key = sessionId === undefined ? undefined : `${storageScope(api)}\u0000${shell.snapshot.device.id}\u0000${sessionId}`
  const sending = useSyncExternalStore(
    subscribe,
    () => key !== undefined && inFlight.has(key),
    () => false,
  )
  const hand = async () => {
    if (key === undefined || sessionId === undefined || inFlight.has(key)) return
    inFlight.add(key)
    changed()
    const requestId = unknownRequests.get(key) ?? newRequestId()
    try {
      await api(`tasks/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        body: { prompt: AGENT_DELIVERY_COPY.handNowDraft, requestId },
      })
      unknownRequests.delete(key)
      shell.setToast({ text: AGENT_DELIVERY_COPY.handNowSent, tone: 'ok' })
    } catch (cause) {
      if (isUncertain(cause)) {
        unknownRequests.delete(key)
        unknownRequests.set(key, requestId)
        if (unknownRequests.size > UNKNOWN_LIMIT) {
          const oldest = unknownRequests.keys().next()
          if (!oldest.done) unknownRequests.delete(oldest.value)
        }
        shell.setToast({ text: AGENT_DELIVERY_COPY.handNowUnknown, tone: 'error' })
      } else {
        unknownRequests.delete(key)
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      }
    } finally {
      inFlight.delete(key)
      changed()
      void shell.refresh()
    }
  }
  return { sending, hand }
}
