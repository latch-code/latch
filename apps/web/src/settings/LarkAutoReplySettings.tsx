import { useEffect, useRef, useState } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { Button, InlineNotice, Switch } from '@latch-code/ui'
import { ApiError, auditFailed, errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { canManagePluginsOverSsh, type DeviceAccess } from '../core/permissions.ts'
import { NOTICE_COPY } from '../core/securityCopy.ts'
import {
  dataObject,
  digest,
  forgetReceipt,
  marketRequest,
  receiptUnsettled,
  rememberPending,
  useMarketReceipt,
  useMarketWriteScope,
} from '../plugin-marketplace/marketReceipts.ts'
import { SettingsGroup, SettingsRow } from './common.tsx'
import { pluginAudienceKey } from './pluginCache.ts'

const COPY = defineCopy(
  {
    title: '允许飞书自动回复',
    changed: '插件或授权已变化。请核对当前状态后再操作。',
    consequence: (computer: string) =>
      `开启时绑定这台设备。${computer} 上的 Agent 可直接回复符合条件的飞书私聊和群内 @ 消息，无需逐条审阅。仍受会话设置和无人值守限制。关闭后可在其他设备上重新授权。`,
    unknown: (computer: string, enabled: boolean) =>
      `在 ${computer} 上${enabled ? '开启' : '关闭'}飞书自动回复的结果未知，请重试同一次修改。`,
    retry: '重试',
    retrySame: '重试同一请求',
  },
  {
    title: 'Allow automatic Lark replies',
    changed: 'The plugin or its grant has changed. Check the current state before trying again.',
    consequence: (computer: string) =>
      `Turning this on binds the grant to this device. Agents on ${computer} can reply to eligible Lark direct messages and group mentions without individual review. Conversation settings and unattended limits still apply. Turn it off to grant access from another device.`,
    unknown: (computer: string, enabled: boolean) =>
      `Could not verify whether automatic Lark replies on ${computer} were turned ${enabled ? 'on' : 'off'}. Retry the same change.`,
    retry: 'Retry',
    retrySame: 'Retry same request',
  },
)

const path = 'plugins/lark/auto-reply'
type Grant = { available: boolean; enabled: boolean }
type Installation = { installId: string; appliedRevision: string }
type Change = Installation & { enabled: boolean; requestId: string }

function canAuthorizeLarkAutoReply(snapshot: AppSnapshot, access: DeviceAccess): boolean {
  const device = access.device
  return (
    canManagePluginsOverSsh(snapshot, access)
    && access.scopes.has('approve:elevated')
    && device?.status === 'active'
    && device.pairedBy?.method === 'invitation'
    && ['loopback-tcp', 'lan-tls', 'tailnet-tls'].includes(device.listener)
  )
}

function validChange(value: unknown): value is Change {
  return (
    dataObject(value)
    && Object.keys(value).length === 4
    && typeof value.installId === 'string'
    && /^[A-Za-z0-9_-]{22}$/u.test(value.installId)
    && digest(value.appliedRevision)
    && typeof value.enabled === 'boolean'
    && typeof value.requestId === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.requestId)
  )
}

interface Props {
  snapshot: AppSnapshot
  access: DeviceAccess
  computer: string
  disabled: boolean
  installation?: Installation | undefined
  onRecovered: () => void
}

/** The Host verifies the release. Without a package read, only an exact unresolved write can be retried. */
export function LarkAutoReplySettings(props: Props) {
  const { snapshot, access, installation } = props
  const api = useApi()
  if (
    !canAuthorizeLarkAutoReply(snapshot, access)
    || !snapshot.host?.hostId
    || snapshot.device.id !== access.device?.id
    || (!api.own && snapshot.host.hostId !== api.hostId)
  )
    return null
  return (
    <GrantControl
      key={JSON.stringify([pluginAudienceKey(snapshot, access, true), installation?.installId, installation?.appliedRevision])}
      {...props}
    />
  )
}

function GrantControl({ snapshot, computer, disabled, installation, onRecovered }: Props) {
  const api = useApi()
  useLocale()
  const [grant, setGrant] = useState<Grant | null>(null)
  const [busy, setBusy] = useState(false)
  const key = 'latch:lark-auto-reply:' + JSON.stringify([snapshot.host.hostId, snapshot.device.id])
  const [pending, setPending] = useMarketReceipt(key, true, validChange)
  const writeSignal = useMarketWriteScope(key, true)
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [auditMissing, setAuditMissing] = useState(false)
  const [retry, setRetry] = useState(0)
  const currentRead = useRef<AbortController | null>(null)
  const writing = useRef(false)
  const readAfterWrite = useRef(false)
  const shouldRead = !!installation || pending !== null

  useEffect(() => {
    if (!shouldRead) return undefined
    if (writing.current) {
      readAfterWrite.current = true
      return undefined
    }
    const controller = new AbortController()
    currentRead.current = controller
    const { signal } = controller
    void api<Grant>(path, { signal }).then(
      result => {
        if (signal.aborted) return
        setReadError('')
        setGrant(result)
      },
      cause => {
        if (signal.aborted) return
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          setGrant({ available: false, enabled: false })
          return
        }
        setGrant(null)
        setReadError(errorMessage(cause))
      },
    )
    return () => controller.abort()
  }, [api, retry, snapshot.sourceReplyRevision, shouldRead])

  const save = async (body: Change) => {
    const signal = writeSignal()
    if (disabled || writing.current || !signal || (pending ? pending !== body : !installation)) return
    writing.current = true
    currentRead.current?.abort()
    setBusy(true)
    setError('')
    setAuditMissing(false)
    rememberPending(key, body)
    try {
      const result = await marketRequest<Grant>(api, signal, path, {
        method: 'PUT',
        body,
        onHeaders: headers => setAuditMissing(auditFailed(headers)),
      })
      forgetReceipt(key, body.requestId)
      setReadError('')
      setGrant(result)
      setPending(null)
      if (pending && !installation) onRecovered()
    } catch (cause) {
      if (signal.aborted) return
      // The SSH bridge checks the gesture and paired device before the Host looks up the original receipt.
      const refused = cause instanceof ApiError && (cause.status === 403 || cause.code === 'device-scope-changed')
      if (receiptUnsettled(cause, pending !== null) || (pending && refused)) setPending(body)
      else {
        forgetReceipt(key, body.requestId)
        setPending(null)
      }
      if (cause instanceof ApiError && cause.status === 409 && cause.code === 'plugin-package-changed') {
        setGrant(null)
        setError(COPY.changed)
        readAfterWrite.current = true
        if (!installation) onRecovered()
      } else if (cause instanceof ApiError && [401, 403].includes(cause.status) && cause.code !== 'gesture-required') {
        setGrant({ available: false, enabled: false })
      } else setError(errorMessage(cause))
    } finally {
      writing.current = false
      setBusy(false)
      if (!signal.aborted && readAfterWrite.current) {
        readAfterWrite.current = false
        setRetry(value => value + 1)
      }
    }
  }

  if (grant && grant.available !== true) return null
  const recovery = pending && (grant || readError) && (
    <InlineNotice tone="warn">
      {COPY.unknown(computer, pending.enabled)}
      <Button size="sm" disabled={disabled || busy} onClick={() => void save(pending)}>
        {COPY.retrySame}
      </Button>
    </InlineNotice>
  )
  if (!installation || !grant) {
    if (recovery)
      return (
        <SettingsGroup locked>
          {recovery}
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
        </SettingsGroup>
      )
    if (!installation) {
      if (auditMissing) return <InlineNotice tone="error">{NOTICE_COPY.auditNotRecorded}</InlineNotice>
      return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
    }
    return readError ? (
      <InlineNotice tone="error">
        {COPY.title} · {readError}
        <Button
          size="sm"
          onClick={() => {
            setReadError('')
            setRetry(value => value + 1)
          }}>
          {COPY.retry}
        </Button>
      </InlineNotice>
    ) : null
  }
  if (typeof grant.enabled !== 'boolean') return null
  return (
    <SettingsGroup locked>
      <SettingsRow
        title={COPY.title}
        description={COPY.consequence(computer)}
        trailing={
          <Switch
            label={COPY.title}
            checked={grant.enabled}
            disabled={disabled || busy || pending !== null}
            onCheckedChange={enabled => void save({ ...installation, enabled, requestId: newRequestId() })}
          />
        }
      />
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {auditMissing && <InlineNotice tone="error">{NOTICE_COPY.auditNotRecorded}</InlineNotice>}
      {recovery}
    </SettingsGroup>
  )
}
