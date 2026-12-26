import { CUSTOM_AGENT_ID, GENERAL_AGENT_ID, SKILL_HISTORY_LIMITS, looksSecret } from '@latch-code/protocol'
import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { newRequestId } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { storageDeviceCurrent, storageDeviceKey } from '../core/deviceStorageScope.ts'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { useMounted } from '../hooks/useMounted.ts'
import { writeOutcome } from './model.ts'
import type { AgentWrite, AgentWrites, WriteState } from './useAgentWrites.ts'

const COPY = defineCopy(
  {
    pending: '上一次技能更改的结果尚未确认。',
    lost: '原来的修改建议只保留在发送页面。请回原页面重试，或核对技能记录后放弃等待。',
    unread: '无法读取待确认的技能更改。请核对技能记录后再决定是否放弃等待。',
    storage: '浏览器无法保留待确认记录。请允许浏览器存储后重试。',
    invalid: '技能更改无效，请刷新后重试。',
  },
  {
    pending: 'The last skill change is still unconfirmed.',
    lost: 'The correction was kept only in the original page. Retry there, or review the skill history before you stop waiting.',
    unread: 'The pending skill change is unreadable. Check the skill history before deciding whether to stop waiting.',
    storage: 'The browser couldn’t keep the pending request. Allow browser storage and try again.',
    invalid: 'Invalid skill change. Refresh and try again.',
  },
)

const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value)
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** Only two fixed operations can cross this boundary. Never persist a URL, skill content or arbitrary request fields. */
function learningWrite(owner: string, key: unknown, body: unknown): AgentWrite | null {
  if (!body || typeof body !== 'object') return null
  const corrected = Object.hasOwn(body, 'correction')
  if (Object.keys(body).length !== (corrected ? 5 : 4)) return null
  const { requestId, baseRevision, useId, assessment, skillId, version, correction } = body as Record<string, unknown>
  if (!uuid(requestId) || !revision(baseRevision)) return null
  if (
    corrected
    && (key !== 'learning:assess'
      || (assessment !== 'reworked' && assessment !== 'failed')
      || typeof correction !== 'string'
      || !correction.trim()
      || correction.length > SKILL_HISTORY_LIMITS.correction
      || /[\r\n]/u.test(correction)
      || looksSecret(correction))
  )
    return null
  const path = `custom-agents/${encodeURIComponent(owner)}/learning/`
  if (
    key === 'learning:assess'
    && uuid(useId)
    && (assessment === 'passed'
      || assessment === 'reworked'
      || assessment === 'failed'
      || assessment === 'unrelated'
      || assessment === null)
  )
    return {
      key,
      method: 'POST',
      path: path + 'assess',
      body: { requestId, baseRevision, useId, assessment, ...(corrected ? { correction } : {}) },
    }
  if (key === 'learning:restore' && uuid(skillId) && revision(version))
    return { key, method: 'POST', path: path + 'restore', body: { requestId, baseRevision, skillId, version } }
  return null
}

// A private note never enters browser storage. Persist only the marker so a reload cannot silently issue a new write.
const privateNotes = new Map<string, string>()
registerAuthorityCleanup(() => privateNotes.clear())
function encode(scope: string, { key, body }: AgentWrite) {
  const { correction, ...publicFields } = body
  return JSON.stringify({ scope, key, body: publicFields, ...(correction === undefined ? {} : { privateNote: true }) })
}
function privateMarker(raw: string) {
  try {
    return JSON.parse(raw)?.privateNote === true
  } catch {
    return false
  }
}

function decode(scope: string, owner: string, raw: string): AgentWrite | null {
  if (raw.length > 1024) return null
  try {
    const { key, body } = JSON.parse(raw)
    const note = privateNotes.get(raw)
    const write = learningWrite(owner, key, note === undefined ? body : { ...body, correction: note })
    return write && encode(scope, write) === raw ? write : null
  } catch {
    return null
  }
}

const listeners = new Set<() => void>()
const announce = () => listeners.forEach(listener => listener())
const emptyWrite: AgentWrite = { key: 'learning', method: 'POST', path: '', body: { requestId: '' } }

function learningSlot(origin: string, deviceId: string, owner: string, allowed: boolean) {
  const key = `latch.agent-learning.${origin}.${deviceId}.${owner}`
  const enabled =
    allowed
    && /^dev_[A-Za-z0-9_-]{22}$/u.test(deviceId)
    && (owner === GENERAL_AGENT_ID || (CUSTOM_AGENT_ID.test(owner) && uuid(owner.slice(4))))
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
    subscribe(listener: () => void) {
      if (!enabled) return () => {}
      const changed = (event: StorageEvent) => {
        if (event.key === key && event.oldValue) privateNotes.delete(event.oldValue)
        if (event.key === null || event.key === key || event.key === storageDeviceKey(origin)) listener()
      }
      listeners.add(listener)
      window.addEventListener('storage', changed)
      return () => {
        listeners.delete(listener)
        window.removeEventListener('storage', changed)
      }
    },
    async exclusive<T>(work: () => Promise<T>) {
      return navigator.locks?.request ? navigator.locks.request(key, work) : work()
    },
    remove(expected: string) {
      if (read() !== expected) return false
      localStorage.removeItem(key)
      privateNotes.delete(expected)
      announce()
      return true
    },
  }
}

type LearningWrites = AgentWrites & { storageBlocked: boolean; abandonLearning(): void }

/** Held until a receipt or an explicit abandonment, even across profile changes and reloads. */
export function useLearningWrites(owner: string, deviceId: string, allowed: boolean, onSettled: () => void): LearningWrites {
  const api = useApi()
  const slot = useMemo(() => learningSlot(storageScope(api), deviceId, owner, allowed), [api, deviceId, owner, allowed])
  const mounted = useMounted()
  const active = useRef(slot)
  active.current = slot
  const busy = useRef<typeof slot | null>(null)
  const [local, setLocal] = useState<{ slot: typeof slot; state: WriteState } | null>(null)
  const raw = useSyncExternalStore(slot.subscribe, slot.read, () => undefined)
  const status = local?.slot === slot ? local.state : null
  return useMemo<LearningWrites>(() => {
    const current = () => mounted.current && active.current === slot
    const pending = typeof raw === 'string' ? decode(slot.key, owner, raw) : null
    let state: WriteState | null = status
    if (raw === undefined) state = null
    // Storage denial prevents learning writes. It cannot establish a pending request or block unrelated profile edits.
    else if (raw === false) state = { write: emptyWrite, kind: 'refused', message: COPY.storage }
    else if (raw !== null && !pending)
      state = {
        write: emptyWrite,
        kind: 'unknown',
        message: privateMarker(raw) ? COPY.lost : COPY.unread,
        unreplayable: true,
      }
    else if (pending && (!status || encode(slot.key, status.write) !== raw))
      state = { write: pending, kind: 'unknown', message: COPY.pending }
    else if (!pending && status && ('kind' in status ? status.kind === 'unknown' : status.phase === 'saving')) state = null

    const send = async <T>(write: AgentWrite, retrying: boolean): Promise<T | undefined> => {
      if (!current() || busy.current === slot) return undefined
      const encoded = encode(slot.key, write)
      busy.current = slot
      try {
        return await slot.exclusive(async () => {
          if (!current() || slot.read() !== (retrying ? encoded : null)) return undefined
          if (!retrying) {
            localStorage.setItem(slot.key, encoded)
            if (typeof write.body.correction === 'string') privateNotes.set(encoded, write.body.correction)
            announce()
          }
          if (slot.read() !== encoded) return undefined
          setLocal({ slot, state: { write, phase: 'saving' } })
          let result: T
          try {
            result = await api<T>(write.path, { method: write.method, body: write.body })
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
        if (current()) setLocal({ slot, state: { write, kind: slot.read() === encoded ? 'unknown' : 'refused', message: COPY.storage } })
        return undefined
      } finally {
        if (busy.current === slot) busy.current = null
      }
    }

    const held = state !== null && 'kind' in state && state.kind === 'unknown'
    return {
      state,
      held,
      storageBlocked: raw === false,
      clear() {
        if (active.current !== slot) return
        setLocal(last => (last?.slot === slot && 'phase' in last.state && last.state.phase === 'saving' ? last : null))
      },
      saving: state !== null && 'phase' in state && state.phase === 'saving',
      run: async <T>(key: string, path: string, method: AgentWrite['method'], body: Record<string, unknown>) => {
        if (!current() || busy.current === slot || slot.read() !== null) return undefined
        const write = learningWrite(owner, key, { ...body, requestId: newRequestId() })
        if (!write || write.path !== path || method !== write.method || Object.hasOwn(body, 'requestId')) {
          setLocal({ slot, state: { write: emptyWrite, kind: 'refused', message: COPY.invalid } })
          return undefined
        }
        return send<T>(write, false)
      },
      retry: async <T>() => {
        const write = held && typeof raw === 'string' && decode(slot.key, owner, raw)
        return write ? send<T>(write, true) : undefined
      },
      abandonLearning() {
        if (!current() || !held || typeof raw !== 'string' || busy.current === slot) return
        void slot
          .exclusive(async () => {
            if (current() && slot.remove(raw)) setLocal(null)
          })
          .catch(() => {
            if (current()) setLocal({ slot, state: { write: pending ?? emptyWrite, kind: 'unknown', message: COPY.storage } })
          })
      },
    }
  }, [api, mounted, onSettled, owner, raw, slot, status])
}
