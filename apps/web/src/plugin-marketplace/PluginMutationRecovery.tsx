import { useRef, useState } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { Button, InlineNotice } from '@latch-code/ui'
import { ClientError, inlineError, type ApiOptions, type HostApi } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import {
  dataObject,
  digest,
  forgetReceipt,
  marketRequest,
  readPending,
  receiptUnsettled,
  rememberPending,
  useMarketWriteScope,
} from './marketReceipts.ts'

const COPY = defineCopy(
  {
    apply: (id: string, computer: string) => `在 ${computer} 上应用插件 ${id} 的结果未知。`,
    rollback: (id: string, computer: string) => `在 ${computer} 上回退插件 ${id} 的结果未知。`,
    enable: (id: string, computer: string) => `在 ${computer} 上启用插件 ${id} 的结果未知。`,
    disable: (id: string, computer: string) => `在 ${computer} 上停用插件 ${id} 的结果未知。`,
    remove: (id: string, computer: string) => `在 ${computer} 上卸载插件 ${id} 的结果未知。插件数据会保留。`,
    removeData: (id: string, computer: string) => `在 ${computer} 上卸载插件 ${id} 并删除插件数据的结果未知。重试也会删除数据。`,
    revision: (hash: string) => `修订 ${hash}。`,
    retry: '重试同一请求',
    abandon: '放弃查询',
    consequence: '放弃查询不会撤销已提交的操作。',
    kept: '暂时无法读取插件列表，已保留原请求。请重试同一请求。',
    storage: '无法保存用于重试的请求。请检查这台 Mac 的存储空间后再试。',
  },
  {
    apply: (id: string, computer: string) => `Could not confirm whether ${id} was applied on ${computer}.`,
    rollback: (id: string, computer: string) => `Could not confirm whether ${id} was rolled back on ${computer}.`,
    enable: (id: string, computer: string) => `Could not confirm whether ${id} was enabled on ${computer}.`,
    disable: (id: string, computer: string) => `Could not confirm whether ${id} was disabled on ${computer}.`,
    remove: (id: string, computer: string) => `Could not confirm whether ${id} was uninstalled on ${computer}. Plugin data will be kept.`,
    removeData: (id: string, computer: string) =>
      `Could not confirm whether ${id} was uninstalled and its data deleted on ${computer}. Retrying includes data deletion.`,
    revision: (hash: string) => `Revision ${hash}.`,
    retry: 'Retry same request',
    abandon: 'Stop checking',
    consequence: 'Stopping the check does not undo a submitted change.',
    kept: 'The plugin list is unavailable. Your original request was kept. Retry the same request.',
    storage: 'Could not save the request for retries. Check the storage on this Mac and try again.',
  },
)

type Change = {
  id: string
  requestId: string
  reviewedInstallId: string
} & (
  | { operation: 'apply' | 'rollback'; baseAppliedRevision: string | null; revision: string; reviewedWiringHash?: string }
  | { operation: 'enabled'; enabled: true; baseAppliedRevision: string }
  | { operation: 'enabled'; enabled: false }
  | { operation: 'delete'; baseRevision: string; deleteData?: true }
)

function describe(change: Change, computer: string, showRevision: boolean) {
  if (change.operation === 'enabled') return (change.enabled ? COPY.enable : COPY.disable)(change.id, computer)
  const label = change.operation === 'delete' ? (change.deleteData ? COPY.removeData : COPY.remove) : COPY[change.operation]
  const revision = change.operation === 'delete' ? change.baseRevision : change.revision
  return label(change.id, computer) + (showRevision ? ' ' + COPY.revision(revision.slice(0, 12)) : '')
}

export function sshMutationScope(api: HostApi, snapshot: AppSnapshot, access: DeviceAccess, editableOverSsh: boolean) {
  const host = snapshot.host?.hostId
  if (
    !editableOverSsh
    || !host
    || (!api.own && api.hostId !== host)
    || access.device?.status !== 'active'
    || snapshot.device.id !== access.device.id
  )
    return undefined
  // The unified workbench purges keys under this origin when the computer is removed.
  return `latch.ssh-plugin-change.${storageScope(api)}.${JSON.stringify([host, snapshot.device.id])}.`
}

// Never persist package contents, paths, credentials or a URL to replay. Every retry names one installation.
function validChange(value: unknown): value is Change {
  if (
    !dataObject(value)
    || typeof value.id !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/u.test(value.id)
    || typeof value.requestId !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.requestId)
    || typeof value.reviewedInstallId !== 'string'
    || !/^[A-Za-z0-9_-]{22}$/u.test(value.reviewedInstallId)
  )
    return false
  const size = Object.keys(value).length
  if (value.operation === 'enabled') {
    return value.enabled === false ? size === 5 : value.enabled === true && size === 6 && digest(value.baseAppliedRevision)
  }
  if (value.operation === 'delete') {
    return digest(value.baseRevision) && (value.deleteData === undefined ? size === 5 : value.deleteData === true && size === 6)
  }
  return (
    (value.operation === 'apply' || value.operation === 'rollback')
    && (value.baseAppliedRevision === null || digest(value.baseAppliedRevision))
    && digest(value.revision)
    && (value.reviewedWiringHash === undefined || digest(value.reviewedWiringHash))
    && size === (value.reviewedWiringHash === undefined ? 6 : 7)
  )
}

type Mutation = { path: string; options: ApiOptions }

function changeFor(request: Mutation) {
  const match = /^plugin-packages\/([A-Za-z0-9_-]{1,64})(?:\/(apply|rollback|enabled))?$/u.exec(request.path)
  if (!match || request.options.method !== (match[2] ? 'POST' : 'DELETE')) return undefined
  const change = { ...request.options.body, id: match[1], operation: match[2] ?? 'delete' }
  return validChange(change) ? change : undefined
}

/** The SSH settings tree can disappear between sending a write and receiving the Host's answer. */
export async function withMutationReceipt<T>(scope: string | undefined, request: Mutation, retry: boolean, send: () => Promise<T>) {
  const change = scope && changeFor(request)
  if (!change) return send()
  const key = scope + change.requestId
  if (!rememberPending(key, change, 'localStorage')) {
    throw new ClientError(() => COPY.storage, 'ssh-plugin-receipt', { definitive: !retry })
  }
  try {
    const result = await send()
    forgetReceipt(key, change.requestId, 'localStorage')
    return result
  } catch (error) {
    if (!receiptUnsettled(error, retry)) forgetReceipt(key, change.requestId, 'localStorage')
    throw error
  }
}

function unresolved(scope: string): Change[] {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    return keys.flatMap(key => {
      if (!key?.startsWith(scope)) return []
      const change = readPending(key, validChange, 'localStorage')
      return change && key === scope + change.requestId ? [change] : []
    })
  } catch {
    return []
  }
}

/** Recover even when the Host cannot list any plugin until the original write is settled. Never send automatically. */
export function PluginMutationRecovery({ scope, computer, onRecovered }: { scope: string; computer: string; onRecovered: () => void }) {
  const api = useApi()
  const [pending, setPending] = useState(() => unresolved(scope))
  const writeSignal = useMarketWriteScope(scope, true)
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const [error, setError] = useState('')
  const forget = (change: Change) => {
    forgetReceipt(scope + change.requestId, change.requestId, 'localStorage')
    setPending(list => list.filter(item => item !== change))
  }
  const resolve = async (change: Change, action: 'retry' | 'abandon') => {
    const signal = writeSignal()
    if (!signal || writing.current) return
    if (!readPending(scope + change.requestId, validChange, 'localStorage')) {
      forget(change)
      onRecovered()
      return
    }
    const { id, operation, ...body } = change
    writing.current = true
    setBusy(true)
    setError('')
    try {
      if (action === 'retry') {
        const path = `plugin-packages/${id}`
        if (operation === 'delete') await marketRequest(api, signal, path, { method: 'DELETE', body })
        else await marketRequest(api, signal, `${path}/${operation}`, { method: 'POST', body })
      } else {
        // A pending durable write can lock all reads until this exact request is retried.
        const result = await marketRequest<unknown>(api, signal, 'plugin-packages')
        if (!dataObject(result) || !Array.isArray(result.packages)) {
          setError(COPY.kept)
          return
        }
      }
      forget(change)
      onRecovered()
    } catch (cause) {
      if (signal.aborted) return
      if (action === 'retry' && !receiptUnsettled(cause, true)) forget(change)
      setError(action === 'retry' ? inlineError(cause) : COPY.kept)
    } finally {
      writing.current = false
      setBusy(false)
    }
  }
  return (
    <>
      {pending.map(change => (
        <InlineNotice key={change.requestId} tone="warn" secure>
          {describe(
            change,
            computer,
            pending.some(item => item !== change && item.id === change.id),
          )}{' '}
          {COPY.consequence}
          <Button size="sm" disabled={busy} onClick={() => void resolve(change, 'retry')}>
            {COPY.retry}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void resolve(change, 'abandon')}>
            {COPY.abandon}
          </Button>
        </InlineNotice>
      ))}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}
