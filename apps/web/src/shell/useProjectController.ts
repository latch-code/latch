import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  readsProjectFiles,
  type ProjectCoordinatorDetail,
  type ProjectCoordinatorProgress,
  type ProjectCoordinatorSummary,
  type ProjectCoordinatorUpdate,
  type ProjectWrite,
  type CustomAgentCreate,
} from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { NOTICE_COPY } from '../core/securityCopy.ts'
import { defineCopy } from '../core/i18n.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { projectRequestStorage } from '../core/projectRequestStorage.ts'
import {
  chiefCreation,
  confirmedChief,
  confirmsProjectWrite,
  restoreOperation,
  safeToKeep,
  type Action,
  type Operation,
} from './projectOperations.ts'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    uncertain: (operation: string) => '「' + operation + '」的结果还没确认。可用原请求重试，不会重复发送。',
    message: '发送给统筹',
    update: '更新统筹设置',
    chief: '创建统筹',
    unbind: '解除统筹',
    retire: '结束本期',
    add: '添加记忆',
    remove: '移除记忆',
    locked: '这台设备看不到本期统筹。请在拥有全部数据权限的设备上打开。',
    changed: '项目刚刚更新了。请核对后重试。',
    created: '统筹 Agent 已创建，项目尚未绑定。可在列表中选择它。',
    manual: '尚未发送，请检查连接后重试。',
  },
  {
    uncertain: (operation: string) => 'The result of “' + operation + '” is unconfirmed. Retry the original request.',
    message: 'Message coordinator',
    update: 'Update coordinator',
    chief: 'Create coordinator',
    unbind: 'Unlink coordinator',
    retire: 'End milestone',
    add: 'Add memory',
    remove: 'Remove memory',
    locked: 'This conversation requires a device with full data access.',
    changed: 'The project changed. Check the latest state and try again.',
    created: 'The coordinator was created. Select it from the list to finish linking it.',
    manual: 'Not sent. Check your connection and try again.',
  },
)

interface LocalState {
  draft: string
  milestone: number
  pending?: Operation
  busy?: true
  error?: string
  uncertain?: true
}

/** One tab, computer, device and project. Unsent private text stays in memory; only the exact safe outstanding
 * request can survive a reload. No callbacks from an old project change which project is on screen. */
class ProjectBuffer {
  private value: LocalState
  private listeners = new Set<() => void>()
  constructor(
    private readonly storage: ReturnType<typeof projectRequestStorage>,
    full: boolean,
  ) {
    this.value = { draft: '', milestone: 0 }
    try {
      const input = restoreOperation(storage.read(), full)
      if (!input) return
      this.value = {
        draft: typeof input.payload.prompt === 'string' ? input.payload.prompt : '',
        milestone: input.payload.milestone ?? 0,
        pending: input,
        uncertain: true,
      }
    } catch {
      /* A missing or invalid recovery entry never starts work by itself. */
    }
  }
  sameWindow() {
    return this.storage.sameWindow()
  }
  read = () => this.value
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  update(next: LocalState) {
    const persist = next.pending !== this.value.pending
    this.value = next
    if (persist)
      try {
        const raw = next.pending ? JSON.stringify(next.pending) : ''
        this.storage.save(raw && safeToKeep(raw) ? raw : null)
      } catch {
        /* Keep the request in this window when storage is unavailable. */
      }
    for (const notify of this.listeners) notify()
  }
}

export type ProjectBuffers = Map<string, ProjectBuffer>

/** A conditional read can replace the provisional text only in the exact authorized page it came from. */
export function resolveProjectRead(
  previous: ProjectCoordinatorDetail | undefined,
  incoming: ProjectCoordinatorDetail | ProjectCoordinatorProgress | undefined,
): ProjectCoordinatorDetail | undefined {
  if (!incoming) return previous?.readTag ? previous : undefined
  if (!('progress' in incoming)) return incoming
  const lead = incoming.coordinator
  const prior = previous?.coordinator
  if (
    !previous?.readTag
    || !/^"pj-[a-f0-9]{32}-[a-f0-9]{32}"$/u.test(incoming.readTag)
    || previous.readTag.slice(0, 36) !== incoming.readTag.slice(0, 36)
    || incoming.projectId !== previous.projectId
    || incoming.milestone !== previous.milestone
    || incoming.revision !== previous.revision
    || !lead?.sessionId
    || lead.sessionId !== prior?.sessionId
    || lead.agentId !== prior.agentId
    || lead.runId !== prior.runId
    || lead.sharePersonalMemory !== prior.sharePersonalMemory
    || incoming.messages.length > 1
    || incoming.messages.some(message => !message.streaming || message.role !== 'assistant')
  )
    return undefined
  const settled = previous.messages.at(-1)?.streaming ? previous.messages.slice(0, -1) : previous.messages
  return { ...previous, readTag: incoming.readTag, coordinator: lead, messages: [...settled, ...incoming.messages] }
}

/**
 * Whether an answer still belongs on the page. A newer revision in the list only makes it out of date: it stays, and cannot
 * be written on, until the project has been read again. Another lead, conversation or milestone makes it a different page.
 */
export function projectAnswerState(
  answer: ProjectCoordinatorDetail,
  summary: ProjectCoordinatorSummary | undefined,
): 'current' | 'outdated' | 'gone' {
  if (!summary) return answer.revision === 0 ? 'current' : 'gone'
  if (answer.revision > summary.revision) return 'current'
  const lead = summary.coordinator
  if (
    answer.milestone !== summary.milestone
    || answer.coordinator?.agentId !== lead?.agentId
    || (lead?.sessionId && lead.sessionId !== answer.coordinator?.sessionId)
  )
    return 'gone'
  return answer.revision === summary.revision ? 'current' : 'outdated'
}

export function useProjectController(shell: ShellState, id: string, buffers: ProjectBuffers) {
  const { api, snapshot } = shell
  const resource = 'workspaces/' + encodeURIComponent(id) + '/'
  const summary = snapshot.projectCoordinators?.find(project => project.projectId === id)
  const enabled =
    shell.onStage && !shell.board && !shell.underSettings && shell.connection === 'connected' && shell.access.scopes.has('view')
  const available =
    !!shell.catalog?.features?.projectCoordinators && readsProjectFiles(snapshot.device.dataScope) && shell.access.scopes.has('view')
  const [buffer] = useState(() => {
    const storage = projectRequestStorage(storageScope(api), snapshot.device, id)
    let found = buffers.get(storage.key)
    if (!found) {
      found = new ProjectBuffer(storage, snapshot.device.dataScope === 'all')
      buffers.set(storage.key, found)
    }
    return found
  })
  const local = useSyncExternalStore(buffer.subscribe, buffer.read)
  const [answer, setAnswer] = useState<ProjectCoordinatorDetail>()
  const [failure, setFailure] = useState<string>()
  const [locked, setLocked] = useState(false)
  if (!available && answer !== undefined) setAnswer(undefined)
  const [pulse, setPulse] = useState(0)
  const retry = useCallback(() => setPulse(n => n + 1), [])
  const request = useRef<AbortController | undefined>(undefined)
  const revision = summary?.revision ?? 0
  const slot = summary?.coordinator
  const authority = slot?.sessionId
  const status = slot?.status
  const changedAt = status === 'running' ? undefined : slot?.updatedAt
  const pendingQuestions = slot?.pendingQuestions
  // The Agent can change without a project edit or a new message. Only stable role and decision
  // fields invalidate a live reader. Text timestamps while running stay on the paced request path.
  const readVersion = JSON.stringify([
    id,
    snapshot.instanceId,
    snapshot.device.dataScope,
    revision,
    authority,
    status,
    slot?.runId,
    changedAt,
    pendingQuestions,
    slot?.name,
    slot?.sharedRole,
    slot?.startPending,
    slot?.canDispatch,
    slot?.unavailable,
    pulse,
  ])
  const isCurrent = useStableCallback((version: string) => version === readVersion && enabled && available && !document.hidden)
  const state =
    available
    && shell.access.scopes.has('view')
    && answer
    && (snapshot.device.dataScope === 'all' || !answer.coordinator?.sharePersonalMemory)
      ? projectAnswerState(answer, summary)
      : 'gone'
  const detail = state === 'gone' ? undefined : answer
  const current = state === 'current' ? answer : undefined
  const read = useStableCallback(async (version: string): Promise<number> => {
    if (!isCurrent(version)) return 0
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const signal = controller.signal
    try {
      const held = current?.readTag ? current : undefined
      const incoming = await api<ProjectCoordinatorDetail | ProjectCoordinatorProgress | undefined>(
        resource + (held ? 'coordinator?live=1' : 'coordinator'),
        { signal, ...(held?.readTag ? { ifNoneMatch: held.readTag, allowNotModified: true } : {}) },
      )
      if (signal.aborted || !isCurrent(version)) return 0
      const data = resolveProjectRead(held, incoming) ?? (await api<ProjectCoordinatorDetail>(resource + 'coordinator', { signal }))
      if (signal.aborted || !isCurrent(version) || data.projectId !== id) return 0
      if (data.coordinator?.sharePersonalMemory && snapshot.device.dataScope !== 'all') {
        setAnswer(undefined)
        setLocked(true)
        setFailure(COPY.locked)
        return 0
      }
      setAnswer(data)
      setLocked(false)
      setFailure(undefined)
      if (data.coordinator?.status === 'waiting-approval' || data.coordinator?.pendingQuestions) return 1600
      return data.coordinator?.status !== 'running' ? 0 : data === held ? 1000 : 420
    } catch (error) {
      if (signal.aborted || !isCurrent(version)) return 0
      const denied = error instanceof ApiError && error.status === 403
      const lost = denied || (error instanceof ApiError && [401, 404, 409].includes(error.status))
      if (lost) setAnswer(undefined)
      setLocked(denied)
      setFailure(denied ? COPY.locked : errorMessage(error))
      return !lost && (status === 'running' || status === 'waiting-approval') ? 2000 : 0
    }
  })
  useEffect(() => {
    if (!available || !enabled) return undefined
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      clearTimeout(timer)
      const delay = await read(readVersion)
      if (delay && !disposed && !document.hidden) timer = setTimeout(() => void poll(), delay)
    }
    const shown = () => {
      if (document.hidden) {
        request.current?.abort()
        clearTimeout(timer)
      } else void poll()
    }
    void poll()
    document.addEventListener('visibilitychange', shown)
    return () => {
      disposed = true
      request.current?.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', shown)
    }
  }, [available, enabled, read, readVersion])

  const refresh = useStableCallback(async () => {
    retry()
    await shell.refresh()
  })
  const perform = useStableCallback(async (op: Operation) => {
    const current = buffer.read()
    if (current.busy || (current.pending && current.pending !== op) || !enabled || !available || locked || !shell.access.scopes.has('run'))
      return false
    const { draft, milestone } = current
    const preserve = { draft, milestone }
    let sent = op
    buffer.update({ ...preserve, pending: op, busy: true })
    let created = false
    try {
      if (sent.action === 'chief') {
        if (!sent.creation || sent.creation.requestId === undefined) throw new ApiError(400, 'invalid-input', COPY.manual)
        const agent = await api<unknown>('custom-agents', { method: 'POST', body: sent.creation })
        if (!confirmedChief(agent, sent.creation)) throw new Error('Unconfirmed coordinator creation')
        created = true
        // Creating a role and releasing its instructions are separate writes. The previous permission
        // window cannot choose the new one’s role, even if this device has already been granted access again.
        if (!buffer.sameWindow()) {
          buffer.update(preserve)
          return false
        }
        if (agent.revision !== 1) throw new ApiError(409, 'project-coordinator-changed', COPY.changed)
        sent = { action: 'update', payload: { ...op.payload, agentId: agent.id, dispatchMode: 'always', roleRevision: 1 } }
        buffer.update({ ...preserve, pending: sent, busy: true })
      }
      const path =
        sent.action === 'add' || sent.action === 'remove'
          ? 'memories'
          : sent.action === 'message'
            ? 'coordinator/messages'
            : sent.action === 'retire'
              ? 'coordinator/retire'
              : 'coordinator'
      const method = sent.action === 'update' ? 'PUT' : sent.action === 'remove' || sent.action === 'unbind' ? 'DELETE' : 'POST'
      const receipt = await api<unknown>(resource + path, { method, body: sent.payload })
      const expectedSession = sent.payload.milestone === detail?.milestone ? detail?.coordinator?.sessionId : undefined
      if (!confirmsProjectWrite(sent, receipt, expectedSession)) throw new Error('Unconfirmed project write')
      if (receipt.auditMissing) shell.setToast({ text: NOTICE_COPY.auditNotRecorded, tone: 'error' })
      buffer.update(sent.action === 'message' ? { draft: '', milestone } : preserve)
      void refresh()
      return true
    } catch (error) {
      if (
        isUncertain(error)
        || (current.uncertain && error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 429))
      )
        buffer.update({ ...preserve, pending: sent, uncertain: true })
      else {
        const changed = error instanceof ApiError && error.code === 'project-coordinator-changed'
        buffer.update({ ...preserve, error: created ? COPY.created : changed ? COPY.changed : errorMessage(error) })
        if (changed || created || (error instanceof ApiError && error.code === 'project-start-pending')) void refresh()
      }
      return false
    }
  })
  const milestone = detail?.milestone ?? summary?.milestone ?? 0
  const draft = local.milestone === milestone ? local.draft : ''
  const setDraft = (text: string) => {
    if (!buffer.read().pending) buffer.update({ draft: text, milestone })
  }
  /** This device may change the project. Its fields stay open while the project is read again or the connection is down. */
  const allowed = available && !locked && shell.access.scopes.has('run')
  const canWrite = allowed && enabled && !!current
  const write = (
    action: Action,
    fields: Partial<Omit<ProjectCoordinatorUpdate, keyof ProjectWrite>> & {
      prompt?: string
      milestone?: number
      text?: string
      outsideMemory?: true
      id?: string
      abandonStart?: true
    } = {},
    creation?: CustomAgentCreate,
  ) => {
    if (!canWrite || !current || buffer.read().pending) return Promise.resolve(false)
    if (!!current.coordinator?.startPending !== !!fields.abandonStart) return Promise.resolve(false)
    if (fields.abandonStart && (action !== 'retire' || snapshot.device.dataScope !== 'all')) return Promise.resolve(false)
    return perform({
      action,
      payload: { requestId: newRequestId(), baseRevision: current.revision, ...fields },
      ...(creation ? { creation } : {}),
    })
  }
  const create = (harnessId: string) => write('chief', {}, chiefCreation(harnessId, newRequestId()))
  const coordinator = current?.coordinator ?? summary?.coordinator
  return {
    id,
    detail,
    milestone,
    coordinator,
    locked,
    available,
    allowed,
    canManage: allowed && !!detail && snapshot.device.dataScope === 'all',
    /** An answer goes to the conversation, whichever revision of the project is on the page. */
    canAnswer: allowed && enabled,
    busy: !!local.busy,
    disabled: !!local.pending || !canWrite,
    readOnly: !!local.pending || !allowed,
    refresh,
    readFailure: failure,
    draft,
    setDraft,
    write,
    create,
    send: () => write('message', { prompt: draft.trim(), milestone }),
    error: local.uncertain && local.pending ? COPY.uncertain(COPY[local.pending.action]) : local.error,
    uncertain: local.uncertain,
    retry: () => (local.pending ? perform(local.pending) : refresh()),
    dismiss: () => {
      if (!buffer.read().busy) buffer.update({ draft, milestone })
    },
  }
}
export type ProjectController = ReturnType<typeof useProjectController>
