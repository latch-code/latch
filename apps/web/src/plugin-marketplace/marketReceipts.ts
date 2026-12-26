import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiError, isUncertain, type ApiOptions, type HostApi } from '../core/api.ts'
import { ConfirmationError } from '../core/confirmations.ts'
import { useLasting } from '../hooks/useMounted.ts'

export const dataObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const digest = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
export const receipt = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-z_-]{8,128}$/iu.test(value)

export function receiptUnsettled(cause: unknown, retrying: boolean): boolean {
  return (
    isUncertain(cause)
    || (retrying && cause instanceof ConfirmationError && cause.reason === 'blocked')
    || (cause instanceof ApiError
      // Rate limits, SSH gestures and device rechecks can reject a retry before the Host reads its original receipt.
      && ((retrying && cause.status === 429)
        || (retrying && (cause.status === 403 || cause.code === 'device-scope-changed' || cause.code === 'presence-blocked'))
        || cause.status === 401
        || cause.code === 'scope-required'
        || cause.code === 'plugin-package-scope'
        || cause.code === 'local-only'))
  )
}

export function useMarketWriteScope(key: string, enabled: boolean) {
  const current = useRef<{ key: string; signal: AbortSignal } | null>(null)
  useLasting(() => {
    if (!enabled) return
    const controller = new AbortController()
    current.current = { key, signal: controller.signal }
    return () => {
      current.current = null
      controller.abort()
    }
  }, [enabled, key])
  return () => (current.current?.key === key ? current.current.signal : null)
}

export async function marketRequest<T>(api: HostApi, signal: AbortSignal, path: string, options?: ApiOptions): Promise<T> {
  signal.throwIfAborted()
  const result = await api<T>(path, { ...options, signal, noRenew: true, rateRetried: true })
  signal.throwIfAborted()
  return result
}

/** Keep legacy and private requests in the tab. Only strictly checked SSH requests may outlive it. */
function receiptStore<T extends { requestId: string }>(
  key: string,
  valid: (value: unknown) => value is T,
  sshOrigin?: string,
  persist?: (value: T) => boolean,
) {
  const durable = sshOrigin ? `latch.ssh-plugin-market.${sshOrigin}.${key}` : undefined
  const eligible = (value: unknown): value is T => valid(value) && (!persist || persist(value))
  return {
    read: () => (durable && readPending(durable, eligible, 'localStorage')) || readPending(key, valid),
    save(value: T) {
      if (durable && eligible(value) && rememberPending(durable, value, 'localStorage')) forgetReceipt(key, value.requestId)
      else rememberPending(key, value)
    },
    forget(requestId: string) {
      if (durable) forgetReceipt(durable, requestId, 'localStorage')
      forgetReceipt(key, requestId)
    },
  }
}

/** An unauthorized view hides the receipt. The same Host and device can recover it when editing becomes available. */
export function useMarketReceipt<T extends { requestId: string }>(
  key: string,
  editable: boolean,
  valid: (value: unknown) => value is T,
  sshOrigin?: string,
  persist?: (value: T) => boolean,
) {
  const store = useMemo(() => receiptStore(key, valid, sshOrigin, persist), [key, valid, sshOrigin, persist])
  const [stored, setStored] = useState<{ key: string; value: T | null }>(() => ({
    key,
    value: editable ? store.read() : null,
  }))
  useLayoutEffect(() => {
    if (!editable) return
    const value = store.read()
    setStored(current => (current.key === key && current.value !== null ? current : { key, value }))
  }, [key, editable, store])
  const pending = editable && stored.key === key ? stored.value : null
  const setPending = (value: T | null) => setStored(current => (current.key === key ? { key, value } : current))
  return [pending, setPending, store] as const
}

type ReceiptStorage = 'sessionStorage' | 'localStorage'

export function readPending<T>(key: string, valid: (value: unknown) => value is T, storage: ReceiptStorage = 'sessionStorage'): T | null {
  try {
    const text = globalThis[storage].getItem(key)
    if (text === null) return null
    const value: unknown = JSON.parse(text)
    if (valid(value)) return value
  } catch {
    // Drop malformed data written by a previous build or a damaged browser store.
  }
  rememberPending(key, null, storage)
  return null
}

export function rememberPending(key: string, value: { requestId: string } | null, storage: ReceiptStorage = 'sessionStorage'): boolean {
  try {
    if (value) globalThis[storage].setItem(key, JSON.stringify(value))
    else globalThis[storage].removeItem(key)
    return true
  } catch {
    // In-memory retry is still available while this tab is open.
    return false
  }
}

export function forgetReceipt(key: string, requestId: string, storage: ReceiptStorage = 'sessionStorage'): void {
  try {
    const current: unknown = JSON.parse(globalThis[storage].getItem(key) ?? 'null')
    if (dataObject(current) && current.requestId === requestId) globalThis[storage].removeItem(key)
  } catch {
    // A later mount discards malformed stored data.
  }
}
