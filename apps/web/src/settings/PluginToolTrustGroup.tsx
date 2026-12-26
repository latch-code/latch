import { useCallback, useEffect, useState } from 'react'
import type { HostView, PluginToolTrust, PluginToolTrustItem } from '@latch-code/protocol'
import { Badge, Button, InlineNotice, Menu, SelectButton, StatusWord, type MenuItem } from '@latch-code/ui'
import { ApiError, auditFailed, ClientError, errorMessage, inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { NOTICE_COPY, presenceUnavailableText } from '../core/securityCopy.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { SettingsGroup, SettingsRow } from './common.tsx'
import { useIsRemoteManaged } from './pluginAssets.ts'

const RANK: Record<PluginToolTrust, number> = { ask: 0, session: 1, auto: 2 }
const LEVELS: readonly PluginToolTrust[] = ['ask', 'session', 'auto']
const toolTrustPath = (id: string) => `plugins/${encodeURIComponent(id)}/tool-trust`

const COPY = defineCopy(
  {
    title: '工具权限',
    resetAll: '全部恢复每次确认',
    defaultBadge: '默认',
    autoStatus: '不先问你',
    unregistered: '当前版本未注册这个工具，可恢复为默认。',
    captionLocal: '默认每次确认（高风险兜底）。放宽权限需在这台 Mac 上确认，收紧权限随时生效。',
    captionSsh: '默认每次确认（高风险兜底）。经 SSH 调整工具权限立即生效并记录审计。',
    captionRemote: '默认每次确认（高风险兜底）。在这台设备上只能收紧权限，放宽需在 Mac 上确认。',
    widenOnMac: '放宽权限只能在这台 Mac 上确认',
    cannotWidenUnregistered: '当前版本未注册这个工具',
    menuLabel: (name: string) => `${name} 的执行权限`,
    level: {
      ask: '每次确认',
      session: '按会话',
      auto: '不再询问',
    } satisfies Record<PluginToolTrust, string>,
    description: {
      ask: '每次调用前都先问你',
      session: '对话可始终允许，后台仍询问',
      auto: '对话和后台都直接执行，仍留记录',
    } satisfies Record<PluginToolTrust, string>,
  },
  {
    title: 'Tool approvals',
    resetAll: 'Reset all to ask',
    defaultBadge: 'Default',
    autoStatus: 'No prompt',
    unregistered: 'Not registered by this version; you can reset it to default.',
    captionLocal: 'Plugin tools ask every time by default. Widening requires confirming on this Mac; tightening applies immediately.',
    captionSsh: 'Plugin tools ask every time by default. Changes over SSH apply immediately and are recorded.',
    captionRemote: 'Plugin tools ask every time by default. You can tighten here; widening must be confirmed on the Mac.',
    widenOnMac: 'Confirm on this Mac to widen',
    cannotWidenUnregistered: 'Not registered by the current version',
    menuLabel: (name: string) => `Approval setting for ${name}`,
    level: {
      ask: 'Ask every time',
      session: 'Per session',
      auto: 'Don’t ask',
    },
    description: {
      ask: 'Ask before every call',
      session: 'Session-wide in chat; unattended still asks',
      auto: 'Runs in chat and unattended; still recorded',
    },
  },
)

/**
 * Per-tool approval trust for a third-party plugin, under its page in 设置 › 插件.
 * Every tool defaults to R2 (`ask`); widening requires local confirmation on this Mac, while tightening applies from any admin device.
 */
export function PluginToolTrustGroup({
  pluginId,
  local,
  presence,
  revision,
  disabled,
  onChanged,
}: {
  pluginId: string
  local: boolean
  presence: HostView['presence'] | undefined
  revision: number | string | undefined
  disabled: boolean
  onChanged?: () => void
}) {
  const api = useApi()
  useLocale()
  const isRemoteManaged = useIsRemoteManaged()
  const [tools, setTools] = useState<PluginToolTrustItem[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [auditMissing, setAuditMissing] = useState(false)

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await api<{ tools: PluginToolTrustItem[] }>(toolTrustPath(pluginId), signal ? { signal } : undefined)
        if (signal?.aborted) return
        setTools(result.tools)
        setError('')
      } catch (cause) {
        if (signal?.aborted) return
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 400)) setTools([])
        else setError(errorMessage(cause))
      }
    },
    [api, pluginId],
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, revision])

  if (!tools) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
  if (tools.length === 0 && !auditMissing) return null

  const hasRelaxed = tools.some(tool => tool.trust !== 'ask')
  const presenceDown = !isRemoteManaged && presence?.status === 'unavailable'

  const send = async (key: string, body: { toolName: string; trust: PluginToolTrust } | { reset: true }) => {
    if (busy !== null || disabled) return
    setBusy(key)
    setError('')
    setAuditMissing(false)
    let missingAudit = false
    try {
      const next = await withConfirmation(confirmation =>
        api<{ tools: PluginToolTrustItem[] }>(toolTrustPath(pluginId), {
          method: 'PUT',
          body,
          ...(confirmation ? { confirmation } : {}),
          onHeaders: headers => {
            missingAudit = auditFailed(headers)
          },
        }),
      )
      setTools(next.tools)
      setAuditMissing(missingAudit)
      onChanged?.()
    } catch (cause) {
      if (!(cause instanceof ClientError && cause.handled)) setError(inlineError(cause))
    } finally {
      setBusy(null)
    }
  }

  const menuItems = (tool: PluginToolTrustItem): MenuItem[] =>
    LEVELS.map(level => {
      const widening = RANK[level] > RANK[tool.trust]
      let disabledReason: string | undefined
      if (widening) {
        if (!tool.registered) disabledReason = COPY.cannotWidenUnregistered
        else if (!local) disabledReason = COPY.widenOnMac
        else if (presenceDown) disabledReason = presenceUnavailableText(presence?.message)
      }
      return {
        id: level,
        label: COPY.level[level],
        description: COPY.description[level],
        ...(level === 'ask' ? { tag: <Badge>{COPY.defaultBadge}</Badge> } : {}),
        checked: tool.trust === level,
        ...(disabledReason ? { disabledReason } : {}),
        onSelect: () => {
          if (level !== tool.trust) void send(tool.name, { toolName: tool.name, trust: level })
        },
      }
    })

  return (
    <SettingsGroup
      title={COPY.title}
      locked
      meta={
        hasRelaxed && (
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || busy !== null}
            onClick={() => {
              void send('__reset__', { reset: true })
            }}>
            {COPY.resetAll}
          </Button>
        )
      }
      caption={isRemoteManaged ? COPY.captionSsh : local ? COPY.captionLocal : COPY.captionRemote}
      captionIcon={local ? 'info' : 'lock'}>
      {tools.map(tool => {
        const displayName = tool.title ?? tool.name
        const subtitle = !tool.registered ? COPY.unregistered : tool.title ? tool.name : tool.description
        return (
          <SettingsRow
            key={tool.name}
            className="plugin-tool-trust-row"
            title={
              tool.title ? (
                <VisibleText text={tool.title} />
              ) : (
                <code className="plugin-tool-name">
                  <VisibleText text={tool.name} />
                </code>
              )
            }
            description={
              subtitle
              && (tool.title && tool.registered ? (
                <code className="plugin-tool-name">
                  <VisibleText text={subtitle} />
                </code>
              ) : (
                <VisibleText text={subtitle} />
              ))
            }
            trailing={
              <div className="plugin-tool-trust-control">
                {tool.trust === 'auto' && <StatusWord tone="warn">{COPY.autoStatus}</StatusWord>}
                <Menu
                  label={COPY.menuLabel(displayName)}
                  align="end"
                  size="md"
                  selection
                  sections={[{ id: 'trust', items: menuItems(tool) }]}
                  trigger={menu => (
                    <SelectButton {...menu} disabled={disabled || busy !== null}>
                      {COPY.level[tool.trust]}
                    </SelectButton>
                  )}
                />
              </div>
            }
          />
        )
      })}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {auditMissing && <InlineNotice tone="error">{NOTICE_COPY.auditNotRecorded}</InlineNotice>}
      <InlineConfirm active={busy !== null} rank={1} reveal />
    </SettingsGroup>
  )
}
