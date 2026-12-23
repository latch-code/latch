import { useEffect, useRef, useState } from 'react'
import type { PluginInfo, PluginPackageSummary } from '@latch-code/protocol'
import { Button, InlineNotice, Switch } from '@latch-code/ui'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { inlineError, type ApiOptions } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import { defineCopy } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { pluginInUseReason } from '../settings/pluginAssets.ts'
import { invalidatePluginCache, peekPluginList, readPluginList } from '../settings/pluginCache.ts'
import { pluginEnabledBody, PluginMutationDialog, type PluginMutationTarget } from '../settings/PluginMutationReview.tsx'
import {
  dataObject,
  digest,
  forgetReceipt,
  marketRequest,
  receipt,
  receiptUnsettled,
  rememberPending,
  useMarketReceipt,
  useMarketWriteScope,
} from './marketReceipts.ts'

const COPY = defineCopy(
  {
    enable: (name: string) => `启用 ${name}`,
    enabled: '已启用',
    disabled: '已停用',
    retry: '重试',
    unknown: '暂时无法确认插件是否已切换。可重试同一请求。',
    retrySame: '重试同一请求',
  },
  {
    enable: (name: string) => `Enable ${name}`,
    enabled: 'Enabled',
    disabled: 'Disabled',
    retry: 'Retry',
    unknown: 'The plugin change has an unknown outcome. You can retry the same request.',
    retrySame: 'Retry same request',
  },
)

type Change = { id: string } & ReturnType<typeof pluginEnabledBody>

function validChange(value: unknown): value is Change {
  if (!dataObject(value) || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(value.id) || !receipt(value.requestId))
    return false
  return value.enabled === false
    ? Object.keys(value).length === 3
    : value.enabled === true
        && Object.keys(value).length === 5
        && digest(value.baseAppliedRevision)
        && typeof value.reviewedInstallId === 'string'
        && /^[A-Za-z0-9_-]{22}$/u.test(value.reviewedInstallId)
}

export function useInstalledPluginSwitch({
  active,
  editable,
  connected,
  storageKey,
  audience,
  revision,
  onChanged,
}: {
  active: boolean
  editable: boolean
  connected: boolean
  storageKey: string
  /** Optional audience key to share the in-memory plugins cache with detail pages. */
  audience?: string | undefined
  revision: number | string | undefined
  onChanged: () => void
}) {
  const api = useApi()
  const available = active && editable && connected
  const key = 'latch:market-enabled:' + storageKey
  const writeSignal = useMarketWriteScope(key, available)
  const [pending, setPending] = useMarketReceipt(key, editable, validChange)
  const [target, setTarget] = useState<PluginMutationTarget | null>(null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const [error, setError] = useState('')
  const [runtimeState, setRuntimeState] = useState<{ key: string; plugins: PluginInfo[] } | null>(() => {
    const cached = editable && audience ? peekPluginList(audience) : undefined
    return cached ? { key, plugins: cached } : null
  })
  const runtime = editable && runtimeState?.key === key ? runtimeState.plugins : null
  const [readError, setReadError] = useState('')
  const [retry, setRetry] = useState(0)

  // Keep the last runtime list across tab switches on the same Host/device so switches do not flash disabled.
  useLasting(() => {
    setTarget(null)
    setReadError('')
    setError('')
  }, [available, key])
  useEffect(() => {
    if (!editable) setRuntimeState(null)
  }, [editable, key])
  useEffect(() => {
    if (!available) return
    const abort = new AbortController()
    const request = audience
      ? readPluginList(api, audience, { signal: abort.signal, fresh: true })
      : api<{ plugins: PluginInfo[] }>('plugins', { signal: abort.signal }).then(result => result.plugins)
    void request.then(
      plugins => {
        if (abort.signal.aborted) return
        setRuntimeState({ key, plugins })
        setReadError('')
      },
      cause => {
        if (abort.signal.aborted) return
        setRuntimeState(null)
        setReadError(inlineError(cause))
      },
    )
    return () => abort.abort()
  }, [api, audience, available, key, revision, retry])

  const send = async (change: Change) => {
    const signal = writeSignal()
    if (!signal || running.current || (pending && pending.requestId !== change.requestId)) return
    running.current = true
    setBusy(true)
    setError('')
    rememberPending(key, change)
    setPending(change)
    const { id, ...body } = change
    const request = <T,>(path: string, options?: ApiOptions) => marketRequest<T>(api, signal, path, options)
    try {
      await withConfirmation(
        confirmation =>
          request('plugin-packages/' + encodeURIComponent(id) + '/enabled', {
            method: 'POST',
            body,
            ...(confirmation ? { confirmation } : {}),
          }),
        { signal, api: request },
      )
      forgetReceipt(key, change.requestId)
      invalidatePluginCache(audience, id)
      setPending(null)
      setTarget(null)
      onChanged()
    } catch (cause) {
      if (signal.aborted) return
      if (!receiptUnsettled(cause, pending?.requestId === change.requestId)) {
        forgetReceipt(key, change.requestId)
        setPending(null)
        onChanged()
      }
      setError(inlineError(cause))
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const locked = busy || pending !== null || target !== null
  const control = (record: PluginPackageSummary, name: string) => {
    const reason = record.unavailableReason ?? pluginInUseReason(runtime?.find(plugin => plugin.id === record.id))
    return (
      <div className="plugin-installed-switch">
        <Switch
          label={COPY.enable(name)}
          checked={record.enabled}
          disabled={!available || !record.appliedRevision || !runtime || locked || reason !== undefined}
          title={reason}
          onCheckedChange={enabled => {
            setError('')
            if (enabled && record.appliedRevision) setTarget({ id: record.id, name, revision: record.appliedRevision, operation: 'enable' })
            else if (!enabled) void send({ id: record.id, ...pluginEnabledBody(false) })
          }}
        />
        <span>{record.enabled ? COPY.enabled : COPY.disabled}</span>
      </div>
    )
  }
  const feedback = active && editable && (
    <>
      {readError && (
        <InlineNotice
          tone="error"
          action={
            <Button disabled={!connected} onClick={() => setRetry(current => current + 1)}>
              {COPY.retry}
            </Button>
          }>
          {readError}
        </InlineNotice>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {pending && !busy && (
        <InlineNotice
          tone="warn"
          action={
            <Button disabled={!connected} onClick={() => void send(pending)}>
              {COPY.retrySame}
            </Button>
          }>
          {COPY.unknown}
        </InlineNotice>
      )}
      {target && available && (
        <PluginMutationDialog
          target={target}
          busy={busy}
          failure={error}
          retryRequest={pending ? () => void send(pending) : undefined}
          onClose={() => setTarget(null)}
          onConfirm={review => {
            void send({ id: target.id, ...pluginEnabledBody(review) })
          }}
        />
      )}
      <InlineConfirm active={busy && available} rank={1} />
    </>
  )
  return { control, feedback, locked, busy: busy || target !== null }
}
