import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CUSTOM_AGENT_ID,
  GENERAL_AGENT_ID,
  type ProjectGovernanceChange,
  type ProjectGovernanceDetail,
  type ProjectGovernanceWrite,
} from '@latch-code/protocol'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { withConfirmation } from '../core/confirmations.ts'
import { storageScope } from '../core/apiHost.ts'
import { defineCopy } from '../core/i18n.ts'
import { NOTICE_COPY } from '../core/securityCopy.ts'
import { projectRequestStorage } from '../core/projectRequestStorage.ts'
import { safeToKeep } from './projectOperations.ts'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    changed: '项目治理设置已更新，请核对后再试。',
    unknown: '结果还没确认，请用原请求重试。',
    failed: '暂时无法读取项目治理设置。',
    saved: '治理设置已保存。',
    proposed: '已生成待办提议，可到项目总览核对。',
  },
  {
    changed: 'Project safeguards have changed. Review them before retrying.',
    unknown: 'The outcome is uncertain. Retry the original request.',
    failed: 'Unable to read project safeguards.',
    saved: 'Project safeguards saved.',
    proposed: 'Proposal ready to review in the project overview.',
  },
)

/** Browser storage is untrusted. Reconstruct a typed operation, never POST arbitrary persisted fields. */
export function readGovernanceRequest(raw: string | null): ProjectGovernanceWrite | undefined {
  if (!raw || !safeToKeep(raw)) return
  let row: Record<string, unknown>
  try {
    row = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return
  }
  if (!row || typeof row !== 'object') return
  const { operation, agentId, resultId, requestId, baseRevision, maxRunning, limitUsd, practice } = row
  if (
    typeof requestId !== 'string'
    || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(requestId)
    || typeof baseRevision !== 'number'
    || !Number.isSafeInteger(baseRevision)
    || baseRevision < 0
  )
    return
  const key = { requestId, baseRevision }
  if (operation === 'disable-hook') return { ...key, operation }
  if (
    operation === 'approve-hook'
    && typeof row.sha256 === 'string'
    && /^[a-f0-9]{64}$/u.test(row.sha256)
    && typeof row.commit === 'string'
    && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(row.commit)
  )
    return { ...key, operation, sha256: row.sha256, commit: row.commit }
  if (operation === 'limits') {
    if (typeof maxRunning !== 'number' || !Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > 8) return
    if (limitUsd !== undefined && (typeof limitUsd !== 'number' || !(limitUsd >= 0.000001 && limitUsd <= 1_000_000))) return
    return { ...key, operation, maxRunning, ...(typeof limitUsd === 'number' ? { limitUsd } : {}) }
  }
  if (operation === 'propose' && typeof resultId === 'string' && /^res_[a-f0-9]{40}$/u.test(resultId))
    return { ...key, operation, resultId }
  if (typeof agentId !== 'string' || (!CUSTOM_AGENT_ID.test(agentId) && agentId !== GENERAL_AGENT_ID)) return
  if (operation === 'rollback') return { ...key, operation, agentId }
  if ((operation === 'adopt' || operation === 'rehearse') && (practice === 'recovery' || practice === 'verification'))
    return { ...key, operation, agentId, practice }
  return
}

export function useGovernance(shell: ShellState, id: string) {
  const { api, snapshot } = shell
  const path = 'workspaces/' + encodeURIComponent(id) + '/governance'
  const storage = useMemo(
    () => projectRequestStorage(storageScope(api), snapshot.device, 'governance:' + id),
    [api, snapshot.device.id, snapshot.device.dataScope, id],
  )
  const [pending, setPending] = useState<ProjectGovernanceWrite | undefined>(() => {
    try {
      return readGovernanceRequest(storage.read())
    } catch {
      return undefined
    }
  })
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const [error, setError] = useState('')
  const [info, setInfo] = useState<ProjectGovernanceDetail>()
  const [refresh, setRefresh] = useState(0)
  const [message, setMessage] = useState('')
  const alert = snapshot.projectCoordinators?.find(p => p.projectId === id)?.governancePending
  const confirmation = useRef<AbortController | undefined>(undefined)
  const current = useRef(true)
  useEffect(() => {
    current.current = true
    return () => {
      current.current = false
      confirmation.current?.abort()
    }
  }, [])
  const epoch = useRef(0)
  useEffect(() => {
    const seq = ++epoch.current
    const abort = new AbortController()
    void api<ProjectGovernanceDetail>(path, { signal: abort.signal })
      .then(data => {
        if (abort.signal.aborted || seq !== epoch.current) return
        if (data.projectId !== id) {
          setError(COPY.failed)
          return
        }
        setInfo(data)
      })
      .catch((cause: unknown) => {
        if (!abort.signal.aborted && seq === epoch.current) setError(errorMessage(cause))
      })
    return () => abort.abort()
  }, [path, api, refresh, alert])
  const remember = (value?: ProjectGovernanceWrite, completed = pending?.requestId) => {
    if (current.current) setPending(value)
    try {
      if (value) storage.save(JSON.stringify(value))
      else if (readGovernanceRequest(storage.read())?.requestId === completed) storage.save(null)
    } catch {
      /* This view still holds the original in memory. */
    }
  }
  const send = async (change: ProjectGovernanceChange) => {
    if (!info || lock.current || !shell.access.scopes.has('run') || shell.connection !== 'connected') return
    const request = pending ?? { ...change, requestId: newRequestId(), baseRevision: info.revision }
    lock.current = true
    setBusy(true)
    ++epoch.current
    setMessage('')
    setError('')
    remember(request)
    try {
      const approve = request.operation === 'approve-hook'
      const submit = (ticket?: string) =>
        api<{ requestId: string; auditMissing?: boolean }>(approve ? path + '/approve-hook' : path, {
          method: 'POST',
          body: request,
          ...(ticket ? { confirmation: ticket } : {}),
        })
      confirmation.current = new AbortController()
      const receipt = approve ? await withConfirmation(submit, { signal: confirmation.current.signal }) : await submit()
      if (receipt?.requestId !== request.requestId) throw new Error('Unconfirmed governance write')
      remember(undefined, request.requestId)
      if (current.current) {
        setMessage(request.operation === 'propose' ? COPY.proposed : COPY.saved)
        if (receipt.auditMissing) shell.setToast({ tone: 'error', text: NOTICE_COPY.auditNotRecorded })
        setRefresh(value => value + 1)
        void shell.refresh()
      }
    } catch (cause) {
      const uncertain = isUncertain(cause) || (pending && cause instanceof ApiError && [401, 403, 429].includes(cause.status))
      if (!uncertain) remember(undefined, request.requestId)
      if (current.current) {
        const changed = cause instanceof ApiError && cause.code === 'project-coordinator-changed'
        setError(uncertain ? COPY.unknown : changed ? COPY.changed : errorMessage(cause))
        if (changed) setRefresh(value => value + 1)
      }
    } finally {
      lock.current = false
      if (current.current) setBusy(false)
    }
  }
  return {
    pending,
    busy,
    info,
    error,
    message,
    send,
    reload: () => {
      setError('')
      setMessage('')
      setRefresh(value => value + 1)
    },
    drop: () => {
      remember()
      setError('')
      setRefresh(value => value + 1)
    },
  }
}
