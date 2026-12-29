import { CUSTOM_AGENT_ID, GENERAL_AGENT_ID } from '@latch-code/protocol'
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { withConfirmation } from '../core/confirmations.ts'
import { newRequestId } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { storageDeviceCurrent, storageDeviceKey } from '../core/deviceStorageScope.ts'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { useApi } from '../core/hostScope.tsx'
import { useMounted } from '../hooks/useMounted.ts'
import { writeOutcome } from './model.ts'
import type { AgentWrite, AgentWrites, WriteState } from './useAgentWrites.ts'

export const isWriteId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value)

export interface RetainedWritePolicy {
  bucket: 'learning' | 'schedule' | 'execution' | 'dispatch' | 'auto-memory' | 'memory-suggestion' | `result-run.${string}`
  emptyKey: string
  copy: { pending: string; lost?: string; unread: string; storage: string; invalid: string }
  /** Only these fixed operations can be sent. Never read a path or method from storage. */
  build(owner: string, key: unknown, body: unknown): AgentWrite | null
  /** A schedule is always private. Only explicitly allowlisted fields without private text can survive a reload. */
  memoryOnly: boolean
  /** How long the Host may take before the answer counts as lost; the page's usual time otherwise. */
  timeoutMs?: number
}

// At most one private request per Host, device, owner and operation. A different marker never reuses its body.
const privateBodies = new Map<string, { marker: string; body: AgentWrite['body'] }>()
registerAuthorityCleanup(() => privateBodies.clear())
function encode(policy: RetainedWritePolicy, scope: string, { key, body }: AgentWrite) {
  const { correction, ...publicFields } = body
  return JSON.stringify({
    scope,
    key,
    body: policy.memoryOnly ? { requestId: body.requestId } : publicFields,
    ...(policy.memoryOnly || correction !== undefined ? { privateNote: true } : {}),
  })
}

function decode(policy: RetainedWritePolicy, scope: string, owner: string, raw: string) {
  if (raw.length > 1024) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !('scope' in value) || value.scope !== scope || !('key' in value) || !('body' in value))
      return null
    const { key, body } = value
    const privateNote = 'privateNote' in value && value.privateNote === true
    const privateBody = privateBodies.get(scope)
    const retained = privateBody?.marker === raw ? privateBody.body : undefined
    const write = policy.build(owner, key, privateNote || policy.memoryOnly ? retained : body)
    if (write && encode(policy, scope, write) === raw) return { write }
    if (privateNote && body && typeof body === 'object' && 'requestId' in body && isWriteId(body.requestId))
      return { lostId: body.requestId }
  } catch {
    // Invalid or stale markers cannot authorize another request.
  }
  return null
}

const listeners = new Map<string, Set<() => void>>()
const announce = (key: string) => listeners.get(key)?.forEach(listener => listener())

function writeSlot(policy: RetainedWritePolicy, origin: string, deviceId: string, owner: string, allowed: boolean) {
  const key = `latch.agent-${policy.bucket}.${origin}.${deviceId}.${owner}`
  const enabled =
    allowed
    && /^dev_[A-Za-z0-9_-]{22}$/u.test(deviceId)
    && (owner === GENERAL_AGENT_ID || (CUSTOM_AGENT_ID.test(owner) && isWriteId(owner.slice(4))))
  const read = () => {
    try {
      return enabled && storageDeviceCurrent(origin, deviceId) ? localStorage.getItem(key) : undefined
    } catch {
      return false
    }
  }
  return {
    key,
    read,
    subscribe: (listener: () => void) => {
      if (!enabled) return () => {}
      const changed = (event: StorageEvent) => {
        if (event.key === null || (event.key === key && privateBodies.get(key)?.marker === event.oldValue)) privateBodies.delete(key)
        if (event.key === null || event.key === key || event.key === storageDeviceKey(origin)) listener()
      }
      const group = listeners.get(key) ?? new Set<() => void>()
      listeners.set(key, group)
      group.add(listener)
      window.addEventListener('storage', changed)
      return () => {
        group.delete(listener)
        if (!group.size) listeners.delete(key)
        window.removeEventListener('storage', changed)
      }
    },
    async exclusive<T>(work: () => Promise<T>) {
      return navigator.locks?.request ? navigator.locks.request(key, work) : work()
    },
    remove(expected: string) {
      if (read() !== expected) return false
      localStorage.removeItem(key)
      privateBodies.delete(key)
      announce(key)
      return true
    },
  }
}

type RetainedWrites = AgentWrites & { storageBlocked: boolean; abandonPending(): Promise<boolean> }

/** Held until a receipt or an explicit abandonment, even across profile changes and reloads. */
export function useRetainedAgentWrites(
  policy: RetainedWritePolicy,
  owner: string,
  deviceId: string,
  allowed: boolean,
  onSettled: () => void,
  localConfirmation = false,
): RetainedWrites {
  const api = useApi()
  const slot = useMemo(() => writeSlot(policy, storageScope(api), deviceId, owner, allowed), [api, policy, deviceId, owner, allowed])
  const mounted = useMounted()
  const active = useRef(slot)
  useLayoutEffect(() => {
    active.current = slot
  }, [slot])
  const busy = useRef<typeof slot | null>(null)
  const [local, setLocal] = useState<{ slot: typeof slot; state: WriteState } | null>(null)
  const raw = useSyncExternalStore(slot.subscribe, slot.read, () => undefined)
  const status = local?.slot === slot ? local.state : null
  return useMemo<RetainedWrites>(() => {
    const current = () => mounted.current && active.current === slot
    const recorded = typeof raw === 'string' ? decode(policy, slot.key, owner, raw) : null
    const pending = recorded?.write
    const emptyWrite: AgentWrite = { key: policy.emptyKey, method: 'POST', path: '', body: { requestId: recorded?.lostId ?? '' } }
    let state: WriteState | null = status
    if (raw === undefined) state = null
    // Storage denial prevents this operation. It cannot establish a pending request or block unrelated profile edits.
    else if (raw === false) state = { write: emptyWrite, kind: 'refused', message: policy.copy.storage }
    else if (raw !== null && !pending)
      state = {
        write: emptyWrite,
        kind: 'unknown',
        message: recorded?.lostId ? (policy.copy.lost ?? policy.copy.unread) : policy.copy.unread,
        unreplayable: true,
      }
    else if (pending && (!status || encode(policy, slot.key, status.write) !== raw))
      state = { write: pending, kind: 'unknown', message: policy.copy.pending }
    else if (!pending && status && ('kind' in status ? status.kind === 'unknown' : status.phase === 'saving')) state = null

    const send = async <T>(write: AgentWrite, retrying: boolean): Promise<T | undefined> => {
      if (!current() || busy.current === slot) return undefined
      const encoded = encode(policy, slot.key, write)
      busy.current = slot
      try {
        return await slot.exclusive(async () => {
          if (!current() || slot.read() !== (retrying ? encoded : null)) return undefined
          if (!retrying) {
            localStorage.setItem(slot.key, encoded)
            if (policy.memoryOnly || typeof write.body.correction === 'string')
              privateBodies.set(slot.key, { marker: encoded, body: write.body })
            announce(slot.key)
          }
          if (slot.read() !== encoded) return undefined
          setLocal({ slot, state: { write, phase: 'saving' } })
          let result: T
          try {
            if (localConfirmation && write.key === 'switchHarness') {
              result = await withConfirmation(confirmation => {
                if (!current() || slot.read() !== encoded) throw new DOMException('Aborted', 'AbortError')
                return api<T>(write.path, { method: write.method, body: write.body, confirmation })
              })
            } else
              result = await api<T>(write.path, {
                method: write.method,
                body: write.body,
                ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
              })
          } catch (error) {
            const outcome = writeOutcome(error)
            if (retrying || outcome.kind === 'unknown') {
              if (current()) setLocal({ slot, state: { write, kind: 'unknown', message: outcome.message } })
            } else if (slot.remove(encoded) && current()) {
              setLocal({ slot, state: { write, ...outcome } })
              if (outcome.kind === 'conflict') onSettled()
            }
            return undefined
          }
          if (!slot.remove(encoded) || !current()) return undefined
          setLocal({ slot, state: { write, phase: 'done' } })
          onSettled()
          return result
        })
      } catch {
        if (current())
          setLocal({ slot, state: { write, kind: slot.read() === encoded ? 'unknown' : 'refused', message: policy.copy.storage } })
        return undefined
      } finally {
        if (busy.current === slot) busy.current = null
      }
    }

    const held = state !== null && 'kind' in state && state.kind === 'unknown'
    return {
      state,
      held,
      storageBlocked: raw === false || (allowed && raw === undefined),
      clear() {
        if (active.current !== slot) return
        setLocal(last => (last?.slot === slot && 'phase' in last.state && last.state.phase === 'saving' ? last : null))
      },
      saving: state !== null && 'phase' in state && state.phase === 'saving',
      run: async <T>(key: string, path: string, method: AgentWrite['method'], body: Record<string, unknown>) => {
        if (!current() || busy.current === slot || slot.read() !== null) return undefined
        const write = policy.build(owner, key, { ...body, requestId: newRequestId() })
        if (!write || write.path !== path || method !== write.method || Object.hasOwn(body, 'requestId')) {
          setLocal({ slot, state: { write: emptyWrite, kind: 'refused', message: policy.copy.invalid } })
          return undefined
        }
        return send<T>(write, false)
      },
      retry: async <T>() => {
        const write = held && typeof raw === 'string' && decode(policy, slot.key, owner, raw)?.write
        return write ? send<T>(write, true) : undefined
      },
      async abandonPending() {
        if (!current() || !held || typeof raw !== 'string' || busy.current === slot) return false
        try {
          return await slot.exclusive(async () => {
            if (!current() || !slot.remove(raw)) return false
            setLocal(null)
            return true
          })
        } catch {
          if (current()) setLocal({ slot, state: { write: pending ?? emptyWrite, kind: 'unknown', message: policy.copy.storage } })
          return false
        }
      },
    }
  }, [allowed, api, localConfirmation, mounted, onSettled, owner, policy, raw, slot, status])
}
