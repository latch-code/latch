import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import { withConfirmation } from '../core/confirmations.ts'
import type { AppSnapshot, CustomAgentCreate, HostCatalog } from '@latch-code/protocol'
import type { ComposerChoice } from '../composerChoice.ts'
import {
  ApiError,
  ClientError,
  newRequestId,
  readPendingMap,
  removePendingEntry,
  submissionRequest,
  writePendingEntry,
  type PendingSubmission,
} from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { AgentCreation, type AgentCreationToken } from '../core/agentCreation.ts'
import { abandonSubmission, unconfirmedReason } from '../core/sendingMessage.ts'
import { clearAttachmentTray, discardAttachmentTray } from '../hooks/useAttachments.ts'
import { listedAgents, readsAgents, refusalChangesList, writeOutcome, type WriteOutcome } from './model.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    storageUnavailable: '暂时读不到此设备保存的待确认记录，不能开始另一项创建。请恢复浏览器存储后再确认。',
    storageInvalid: '此设备保存的待确认创建记录无法读取。请查看已有 Agent 后，再决定是否放弃等待。',
    creationUnknown: '上一次创建的结果尚未确认。',
    unknownSensitive: '上一次创建的结果尚未确认。敏感内容只保留在原页面内存中，当前页面不能重发；请查看已有 Agent 后再决定是否放弃等待。',
    invalid: '创建请求无效。',
    couldNotHold: '无法保留创建请求，这次没有发送。',
    cannotClearAfterReply: 'Mac 已回复，但此设备无法清除待确认记录。请重试同一请求。',
    storageFailed: '浏览器无法安全保留创建请求，这次没有发送。',
    receiptMissing: '仍未取得原请求的回执。',
    cannotClear: '此设备无法清除待确认记录，请重试同一请求。',
    couldNotSave: '无法保存待发送内容。请允许浏览器存储后重试。',
  },
  {
    storageUnavailable:
      'The saved pending request on this device cannot be read right now. Restore browser storage before creating another Agent.',
    storageInvalid:
      'The saved creation request on this device could not be read. Check the list of Agents before deciding whether to stop waiting.',
    creationUnknown: 'The previous creation request has an unknown result.',
    unknownSensitive:
      'The previous creation request has an unknown result. Its sensitive content is held only in memory on the original page, so this page cannot resend it. Check the list of Agents before deciding whether to stop waiting.',
    invalid: 'Invalid creation request.',
    couldNotHold: 'Latch couldn’t save the creation request, so it was unsent.',
    cannotClearAfterReply: 'The Mac replied. This device couldn’t clear the pending record. Retry the same request.',
    storageFailed: 'The browser couldn’t safely save the creation request, so it was unsent.',
    receiptMissing: 'The original request still has no receipt.',
    cannotClear: 'This device couldn’t clear the pending record. Retry the same request.',
    couldNotSave: 'Couldn’t save the content to send. Allow browser storage and try again.',
  },
)

/** One write to 我的 Agent, as sent: a retry repeats it with the same requestId. */
export interface AgentWrite {
  /** What on the page it belongs to, such as `agent`, `memory:<id>` or `memory:new`. */
  key: string
  path: string
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body: Record<string, unknown> & { requestId: string }
}

export type WriteState =
  | { write: AgentWrite; phase: 'saving' }
  | { write: AgentWrite; phase: 'done' }
  | ({ write: AgentWrite; unreplayable?: true; creationToken?: AgentCreationToken } & WriteOutcome)

function retainedCreation(store: AgentCreation): Extract<WriteState, { kind: 'unknown' }> | null {
  const pending = store.read()
  return pending
    ? {
        write: {
          key: 'agent:new',
          path: 'custom-agents',
          method: 'POST',
          body: pending.body ? { ...pending.body } : { requestId: pending.requestId },
        },
        kind: 'unknown',
        message: pending.unavailable
          ? COPY.storageUnavailable
          : pending.unread
            ? COPY.storageInvalid
            : pending.body
              ? COPY.creationUnknown
              : COPY.unknownSensitive,
        ...(!pending.body ? { unreplayable: true as const } : {}),
        ...(pending.token ? { creationToken: pending.token } : {}),
      }
    : null
}

/**
 * Writes to the Agent routes. Each carries a requestId; one whose result is unknown is kept, and retrying sends the
 * identical request, which the Host answers from its receipt. Nothing is shown as saved until the Host says so.
 */
export function useAgentWrites(
  onSettled: () => void,
  creation?: { origin: string; deviceId: string; allowed: boolean },
  scope?: { deviceId: string; allowed: boolean; localConfirmation?: boolean },
) {
  const api = useApi()
  const retained = useMemo(
    () => (creation ? new AgentCreation(creation.origin, creation.deviceId, creation.allowed) : undefined),
    [creation?.origin, creation?.deviceId, creation?.allowed],
  )
  const currentStore = useRef(retained)
  const stateStore = useRef(retained)
  currentStore.current = retained
  const owner = useMemo(() => ({ deviceId: scope?.deviceId }), [scope?.deviceId])
  const currentOwner = useRef(owner)
  const stateOwner = useRef(owner)
  const allowed = useRef(scope?.allowed ?? true)
  currentOwner.current = owner
  allowed.current = scope?.allowed ?? true
  const [state, setState] = useState<WriteState | null>(() => (retained ? retainedCreation(retained) : null))
  const visibleState =
    !allowed.current || stateOwner.current !== owner
      ? null
      : retained && (stateStore.current !== retained || !retained.current())
        ? retainedCreation(retained)
        : state
  const busy = useRef<symbol | undefined>(undefined)
  const busyStore = useRef({ retained, owner })
  if (busyStore.current.retained !== retained || busyStore.current.owner !== owner) {
    busyStore.current = { retained, owner }
    busy.current = undefined
  }
  const mounted = useMounted()
  useEffect(() => {
    if (!retained) return undefined
    const read = () => {
      if (currentStore.current === retained && (!busy.current || !retained.current())) {
        stateStore.current = retained
        setState(retainedCreation(retained))
      }
    }
    read()
    return retained.subscribe(read)
  }, [retained])
  const localConfirmation = scope?.localConfirmation === true
  const send = useCallback(
    async <T>(write: AgentWrite, retrying = false): Promise<T | undefined> => {
      if (busy.current || !allowed.current) return undefined
      const attempt = Symbol()
      busy.current = attempt
      const store = write.key === 'agent:new' ? retained : undefined
      const current = () => currentOwner.current === owner && (!store || (currentStore.current === store && store.current()))
      let dispatched = false
      let replaying = false
      try {
        if (!current() || (store && !mounted.current)) return undefined
        stateOwner.current = owner
        setState({ write, phase: 'saving' })
        const execute = async () => {
          if (!current() || (store && !mounted.current)) return undefined
          if (store) {
            if (write.path !== 'custom-agents' || write.method !== 'POST')
              throw new ClientError(() => COPY.invalid, 'agent-creation-invalid')
            replaying = store.read() !== null
            try {
              store.begin(write.body as unknown as CustomAgentCreate)
            } catch (error) {
              throw new ClientError(error instanceof Error ? error.message : COPY.couldNotHold, 'agent-creation-unavailable')
            }
          }
          dispatched = true
          const submit = (confirmation?: string) => {
            if (localConfirmation && (!mounted.current || !current())) throw new DOMException('Aborted', 'AbortError')
            return api<T>(write.path, { method: write.method, body: write.body, confirmation })
          }
          const result = localConfirmation ? await withConfirmation(submit) : await submit()
          if (!current()) return undefined
          if (store) {
            try {
              if (!store.finish(write.body.requestId)) {
                setState(retainedCreation(store))
                return undefined
              }
            } catch {
              setState({
                ...retainedCreation(store),
                write,
                kind: 'unknown',
                message: COPY.cannotClearAfterReply,
              })
              return undefined
            }
          }
          if (store && !mounted.current) return undefined
          setState({ write, phase: 'done' })
          onSettled()
          return result
        }
        return store ? await store.exclusive(execute) : await execute()
      } catch (error) {
        if (!current() || (store && !mounted.current)) return undefined
        const outcome = writeOutcome(error)
        const pending = store?.read()
        if (store && !dispatched) {
          setState(
            pending
              ? retainedCreation(store)
              : {
                  write,
                  kind: 'refused',
                  message: error instanceof ClientError ? error.message : COPY.storageFailed,
                },
          )
        } else if (pending && (pending.requestId !== write.body.requestId || error instanceof ClientError)) {
          setState(retainedCreation(store!))
        } else if ((store && replaying) || (owner.deviceId && retrying)) {
          setState({
            write,
            kind: 'unknown',
            ...(pending?.token ? { creationToken: pending.token } : {}),
            message: error instanceof ApiError ? error.message : COPY.receiptMissing,
          })
        } else {
          if (store && outcome.kind !== 'unknown') {
            try {
              store.finish(write.body.requestId)
            } catch {
              setState({ ...retainedCreation(store), write, kind: 'unknown', message: COPY.cannotClear })
              return undefined
            }
          }
          setState({ write, ...outcome, ...(outcome.kind === 'unknown' && pending?.token ? { creationToken: pending.token } : {}) })
          if (outcome.kind === 'conflict') onSettled()
        }
        return undefined
      } finally {
        if (busy.current === attempt) busy.current = undefined
      }
    },
    [api, onSettled, owner, retained, localConfirmation],
  )
  const run = useCallback(
    <T>(key: string, path: string, method: AgentWrite['method'], body: Record<string, unknown>) =>
      send<T>({ key, path, method, body: { ...body, requestId: newRequestId() } }),
    [send],
  )
  const retry = useCallback(
    <T>() =>
      visibleState && 'kind' in visibleState && visibleState.kind === 'unknown' && !visibleState.unreplayable
        ? send<T>(visibleState.write, true)
        : Promise.resolve(undefined),
    [send, visibleState],
  )
  const clear = useCallback(() => {
    setState(previous => (retained && previous && 'kind' in previous && previous.kind === 'unknown' ? previous : null))
  }, [retained])
  /** A write whose result is unknown holds every other change back, as the Host does. */
  const held = visibleState !== null && 'kind' in visibleState && visibleState.kind === 'unknown'
  return {
    state: visibleState,
    run,
    retry,
    clear,
    held,
    saving: visibleState !== null && 'phase' in visibleState && visibleState.phase === 'saving',
    ...(retained
      ? {
          creationAvailable: retained.current(),
          abandon: async (expected: AgentCreationToken) =>
            retained.exclusive(async () => {
              if (busy.current) return false
              const cleared = retained.abandon(expected)
              if (cleared && currentStore.current === retained) setState(null)
              return cleared
            }),
        }
      : {}),
  }
}

/** A row's removal remains pending on this page even when its roster is no longer mounted. */
export function useAgentRemoval(snapshot: AppSnapshot, allowed: boolean, refresh: () => Promise<void>) {
  const onSettled = useCallback(() => void refresh(), [refresh])
  const writes = useAgentWrites(onSettled, undefined, { deviceId: snapshot.device.id, allowed })
  const agents = useMemo(() => listedAgents(snapshot), [snapshot.customAgents, snapshot.generalAgent])
  const { state, clear } = writes
  useEffect(() => {
    if (state && 'kind' in state && state.kind === 'unknown' && agents?.every(agent => `agent:${agent.id}` !== state.write.key)) clear()
  }, [state, agents, clear])
  return writes
}

export type AgentWrites = ReturnType<typeof useAgentWrites>

/** What a write's state says on the page about one key. */
export function writeFor(state: WriteState | null, key: string): WriteState | null {
  return state?.write.key === key ? state : null
}

const delegationSlot = (submission: PendingSubmission): string => submission.customAgentId ?? submission.requestId

/**
 * The delegations this device sent and has no answer for, tracked independently per Agent: stored before each is sent
 * and cleared only on the Host's definitive answer, so one slow or unconfirmed Agent never blocks another Agent or the
 * new-session draft.
 */
export interface AcceptedDelegation {
  owner: string
  submission: PendingSubmission
  startedAt: number
  choice?: ComposerChoice
  catalog?: HostCatalog
}

export function useDelegation(
  snapshot: Pick<AppSnapshot, 'device'> & Partial<Pick<AppSnapshot, 'customAgents' | 'generalAgent'>>,
  refresh: () => Promise<void>,
  /** The start went through but its 「记住…」 was not kept: the Host's reason, never the text. */
  onMemoryRefused?: (reason: string) => void,
) {
  const api = useApi()
  const key = `latch.delegation.${storageScope(api)}.${snapshot.device.id}`
  const [pendingByOwner, setPendingByOwner] = useState<ReadonlyMap<string, PendingSubmission>>(() => readPendingMap(key, delegationSlot))
  const [sendingOwners, setSendingOwners] = useState<ReadonlySet<string>>(() => new Set())
  const [outgoingByOwner, setOutgoingByOwner] = useState<ReadonlyMap<string, { submission: PendingSubmission; startedAt: number }>>(
    () => new Map(),
  )
  const [acceptedBySession, setAcceptedBySession] = useState<ReadonlyMap<string, AcceptedDelegation>>(() => new Map())
  const [refusedByOwner, setRefusedByOwner] = useState<ReadonlyMap<string, { customAgentId: string; message: string; code?: string }>>(
    () => new Map(),
  )
  /** Why each pending start is still unconfirmed after this page's last try, keyed by owner. */
  const [reasonsByOwner, setReasonsByOwner] = useState<ReadonlyMap<string, string>>(() => new Map())
  const busyOwners = useRef(new Set<string>())
  const loadedKey = useRef(key)
  useEffect(() => {
    if (loadedKey.current === key) return
    loadedKey.current = key
    busyOwners.current.clear()
    setPendingByOwner(readPendingMap(key, delegationSlot))
    setSendingOwners(new Set())
    setOutgoingByOwner(new Map())
    setAcceptedBySession(new Map())
    setRefusedByOwner(new Map())
    setReasonsByOwner(new Map())
  }, [key])
  // No longer allowed the private chats: a first message shown ahead of its chat goes with them.
  const readable = readsAgents(snapshot)
  useEffect(() => {
    if (!readable) setAcceptedBySession(previous => (previous.size > 0 ? new Map() : previous))
  }, [readable])
  const agents = useMemo(
    () => (snapshot.customAgents !== undefined ? listedAgents(snapshot as Pick<AppSnapshot, 'customAgents' | 'generalAgent'>) : undefined),
    [snapshot.customAgents, snapshot.generalAgent],
  )
  useEffect(() => {
    if (!agents) return
    const liveIds = new Set(agents.map(agent => agent.id))
    setPendingByOwner(previous => {
      let next: Map<string, PendingSubmission> | undefined
      for (const [owner, submission] of previous) {
        if (!liveIds.has(owner) && !busyOwners.current.has(owner)) {
          removePendingEntry(key, submission.requestId, delegationSlot)
          discardAttachmentTray(api, `topic:${owner}`)
          if (!next) next = new Map(previous)
          next.delete(owner)
        }
      }
      return next ?? previous
    })
    setRefusedByOwner(previous => {
      let next: Map<string, { customAgentId: string; message: string; code?: string }> | undefined
      for (const owner of previous.keys()) {
        if (!liveIds.has(owner)) {
          if (!next) next = new Map(previous)
          next.delete(owner)
        }
      }
      return next ?? previous
    })
    setReasonsByOwner(previous => {
      let next: Map<string, string> | undefined
      for (const owner of previous.keys()) {
        if (!liveIds.has(owner)) {
          if (!next) next = new Map(previous)
          next.delete(owner)
        }
      }
      return next ?? previous
    })
    setAcceptedBySession(previous => {
      let next: Map<string, AcceptedDelegation> | undefined
      for (const [sid, entry] of previous) {
        if (!liveIds.has(entry.owner)) {
          if (!next) next = new Map(previous)
          next.delete(sid)
        }
      }
      return next ?? previous
    })
  }, [api, agents, key])
  const setSendingOwner = useCallback((owner: string, on: boolean) => {
    if (on) busyOwners.current.add(owner)
    else busyOwners.current.delete(owner)
    setSendingOwners(previous => {
      if (on ? previous.has(owner) : !previous.has(owner)) return previous
      const next = new Set(previous)
      if (on) next.add(owner)
      else next.delete(owner)
      return next
    })
  }, [])
  const send = async (
    submission: PendingSubmission,
    onAccepted?: (sessionId: string | undefined) => void,
    startDisplay?: { choice: ComposerChoice; catalog: HostCatalog },
  ): Promise<string | undefined> => {
    const owner = delegationSlot(submission)
    if (busyOwners.current.has(owner)) return undefined
    setSendingOwner(owner, true)
    try {
      writePendingEntry(key, submission, delegationSlot)
    } catch {
      setSendingOwner(owner, false)
      setRefusedByOwner(previous =>
        new Map(previous).set(owner, { customAgentId: submission.customAgentId ?? '', message: COPY.couldNotSave }),
      )
      return undefined
    }
    const startedAt = Date.now()
    setPendingByOwner(previous => new Map(previous).set(owner, submission))
    setOutgoingByOwner(previous => new Map(previous).set(owner, { submission, startedAt }))
    setRefusedByOwner(previous => {
      if (!previous.has(owner)) return previous
      const next = new Map(previous)
      next.delete(owner)
      return next
    })
    setReasonsByOwner(previous => {
      if (!previous.has(owner)) return previous
      const next = new Map(previous)
      next.delete(owner)
      return next
    })
    try {
      const { path, body } = submissionRequest(submission)
      const result = await api<{ sessionId?: string; memoryRefused?: string }>(path, { method: 'POST', body })
      removePendingEntry(key, submission.requestId, delegationSlot)
      if (submission.customAgentId) clearAttachmentTray(api, `topic:${submission.customAgentId}`)
      setPendingByOwner(previous => {
        if (previous.get(owner)?.requestId !== submission.requestId) return previous
        const next = new Map(previous)
        next.delete(owner)
        return next
      })
      if (result.sessionId) {
        const sid = result.sessionId
        setAcceptedBySession(previous => {
          const next = new Map(previous)
          next.delete(sid)
          next.set(sid, {
            owner,
            submission,
            startedAt,
            ...(startDisplay ? { choice: startDisplay.choice, catalog: startDisplay.catalog } : {}),
          })
          while (next.size > 8) next.delete(next.keys().next().value!)
          return next
        })
      }
      if (result.memoryRefused) onMemoryRefused?.(result.memoryRefused)
      onAccepted?.(result.sessionId)
      await refresh()
      return result.sessionId
    } catch (error) {
      const outcome = writeOutcome(error)
      const reasonText = unconfirmedReason(error) ?? (outcome.kind === 'unknown' ? outcome.message : '')
      setReasonsByOwner(previous => {
        if (!reasonText) {
          if (!previous.has(owner)) return previous
          const next = new Map(previous)
          next.delete(owner)
          return next
        }
        return new Map(previous).set(owner, reasonText)
      })
      if (outcome.kind !== 'unknown') {
        removePendingEntry(key, submission.requestId, delegationSlot)
        setPendingByOwner(previous => {
          if (previous.get(owner)?.requestId !== submission.requestId) return previous
          const next = new Map(previous)
          next.delete(owner)
          return next
        })
        setRefusedByOwner(previous =>
          new Map(previous).set(owner, {
            customAgentId: submission.customAgentId ?? '',
            message: outcome.message,
            ...(outcome.kind === 'refused' && outcome.code ? { code: outcome.code } : {}),
          }),
        )
        if (outcome.kind === 'refused' && refusalChangesList(outcome.code)) void refresh()
      }
      return undefined
    } finally {
      setOutgoingByOwner(previous => {
        if (previous.get(owner)?.submission.requestId !== submission.requestId) return previous
        const next = new Map(previous)
        next.delete(owner)
        return next
      })
      setSendingOwner(owner, false)
    }
  }
  const firstPending = pendingByOwner.values().next().value ?? null
  const firstRefused = refusedByOwner.values().next().value ?? null
  const pendingFor = useCallback((owner: string) => pendingByOwner.get(owner) ?? null, [pendingByOwner])
  const outgoingFor = useCallback((owner: string) => outgoingByOwner.get(owner) ?? null, [outgoingByOwner])
  const sendingFor = useCallback((owner: string) => sendingOwners.has(owner), [sendingOwners])
  const isBusy = useCallback((owner: string) => sendingOwners.has(owner) || pendingByOwner.has(owner), [sendingOwners, pendingByOwner])
  const refusedFor = useCallback((owner: string) => refusedByOwner.get(owner) ?? null, [refusedByOwner])
  const reasonFor = useCallback((owner: string) => reasonsByOwner.get(owner) ?? '', [reasonsByOwner])
  const acceptedForSession = useCallback(
    (sessionId: string | null) => (sessionId ? acceptedBySession.get(sessionId) : undefined),
    [acceptedBySession],
  )
  return {
    pending: firstPending,
    sending: sendingOwners.size > 0,
    refused: firstRefused,
    pendingFor,
    outgoingFor,
    acceptedForSession,
    sendingFor,
    isBusy,
    refusedFor,
    reasonFor,
    dismissRefused: (owner?: string) => {
      if (owner === undefined) {
        setRefusedByOwner(new Map())
        return
      }
      setRefusedByOwner(previous => {
        if (!previous.has(owner)) return previous
        const next = new Map(previous)
        next.delete(owner)
        return next
      })
    },
    start: (
      submission: Omit<PendingSubmission, 'requestId'> & { customAgentId: string },
      onAccepted?: (sessionId: string | undefined) => void,
      startDisplay?: { choice: ComposerChoice; catalog: HostCatalog },
    ) => send({ ...submission, requestId: newRequestId() }, onAccepted, startDisplay),
    retry: (
      ownerOrAccepted?: string | ((sessionId: string | undefined) => void),
      onAccepted?: (sessionId: string | undefined) => void,
      startDisplay?: { choice: ComposerChoice; catalog: HostCatalog },
    ) => {
      const target = typeof ownerOrAccepted === 'string' ? (pendingByOwner.get(ownerOrAccepted) ?? null) : firstPending
      const callback = typeof ownerOrAccepted === 'string' ? onAccepted : ownerOrAccepted
      return target ? send(target, callback, startDisplay) : Promise.resolve(undefined)
    },
    reason: firstPending ? (reasonsByOwner.get(delegationSlot(firstPending)) ?? '') : '',
    /**
     * 放弃这次提交: this device stops waiting for the start's answer and gets its text back. A start the Host did get
     * appears as the Agent's chat. Its draft remains separate until the person opens that chat.
     */
    abandon: (owner?: string): { customAgentId: string | undefined; text: string } | null => {
      const target = owner !== undefined ? (pendingByOwner.get(owner) ?? null) : firstPending
      if (target === null) return null
      const slot = delegationSlot(target)
      if (busyOwners.current.has(slot)) return null
      const home = abandonSubmission(key, target, delegationSlot)
      setPendingByOwner(previous => {
        if (previous.get(slot)?.requestId !== target.requestId) return previous
        const next = new Map(previous)
        next.delete(slot)
        return next
      })
      setReasonsByOwner(previous => {
        if (!previous.has(slot)) return previous
        const next = new Map(previous)
        next.delete(slot)
        return next
      })
      return { customAgentId: target.customAgentId, text: home.text }
    },
  }
}

export type Delegation = ReturnType<typeof useDelegation>
