import { useCallback, useEffect, useState } from 'react'
import { findWebSearchPreset, type WebSearchPresetId, type WebSearchSettingsView } from '@latch-code/protocol'
import { Button, InlineNotice, Switch, ValuePicker } from '@latch-code/ui'
import { errorMessage, inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import { defineCopy } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { keyScopeOf, SERVICE_FORM, shownAddress } from '../core/providerSetup.ts'
import { PROVIDER_COPY } from '../core/securityCopy.ts'
import { NoteLine, SettingsGroup, SettingsRow } from './common.tsx'
import { FieldDialog } from './dialogs.tsx'

const COPY = defineCopy(
  {
    title: '联网搜索服务',
    caption: {
      label: '供开启「允许使用 Latch 联网搜索与读取网页」的 Agent 调用',
      detail: '搜索密钥只保存在这台电脑（0600），不返回任何设备；返回结果标记为外部资料，不作为指令。',
    },
    provider: '搜索服务',
    providerHint: '用于内置 Harness 或额外开启 Latch 联网工具的会话',
    enabled: '已启用',
    disabled: '已停用',
    needsKey: '需要 Key',
    unconfirmed: '地址待确认',
    address: '服务地址',
    editAddress: '修改地址…',
    addressPlaceholder: 'http://127.0.0.1:8080',
    key: 'API Key',
    keySet: '已填写',
    keyEmpty: '未填写',
    keyLocalOnly: '在这台电脑上设置密钥',
    keySentTo: (address: string) => `密钥只发往 ${address}`,
    setKey: '设置密钥…',
    updateKey: '更新密钥…',
    clearKey: '清除密钥',
    enterKey: '输入 API Key',
    save: '保存',
    saveConfirm: '确认并保存',
    retry: '重试',
    enableLabel: '启用联网搜索服务',
  },
  {
    title: 'Web search service',
    caption: {
      label: 'Used by Agents with “Allow Latch web search and page reading” enabled',
      detail: 'API keys are stored only on this Mac (0600) and never returned to devices. Results are marked as external material.',
    },
    provider: 'Search provider',
    providerHint: 'Available to the built-in Harness or sessions that opt into Latch web tools',
    enabled: 'Enabled',
    disabled: 'Disabled',
    needsKey: 'Needs key',
    unconfirmed: 'Unconfirmed address',
    address: 'Service address',
    editAddress: 'Edit address…',
    addressPlaceholder: 'http://127.0.0.1:8080',
    key: 'API key',
    keySet: 'Saved',
    keyEmpty: 'Not set',
    keyLocalOnly: 'Set API key on this Mac',
    keySentTo: (address: string) => `The key goes only to ${address}`,
    setKey: 'Set key…',
    updateKey: 'Update key…',
    clearKey: 'Clear key',
    enterKey: 'Enter API key',
    save: 'Save',
    saveConfirm: 'Confirm and save',
    retry: 'Retry',
    enableLabel: 'Enable web search service',
  },
)

export function WebSearchSettings({
  access,
  canConfirm,
  onChanged,
}: {
  access: DeviceAccess
  canConfirm: boolean
  onChanged?: () => void
}) {
  const api = useApi()
  const [view, setView] = useState<WebSearchSettingsView | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [editingKey, setEditingKey] = useState(false)
  const [editingAddress, setEditingAddress] = useState(false)

  const load = useCallback(async () => {
    setError('')
    try {
      const response = await api<{ webSearch: WebSearchSettingsView }>('web-search')
      setView(response.webSearch)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (patch: { enabled?: boolean; presetId?: WebSearchPresetId; baseURL?: string; apiKey?: string }): Promise<string> => {
    if (!view) return ''
    const nextPresetId = patch.presetId ?? view.presetId
    const preset = findWebSearchPreset(nextPresetId)
    const nextBaseURL =
      patch.baseURL !== undefined
        ? patch.baseURL.trim()
        : patch.presetId && patch.presetId !== view.presetId
          ? (preset?.baseURL ?? '')
          : view.baseURL
    const nextEnabled =
      patch.enabled !== undefined
        ? patch.enabled
        : patch.presetId && patch.presetId !== view.presetId && preset?.requiresKey
          ? false
          : view.enabled
    const requestId = crypto.randomUUID()
    const body = {
      requestId,
      enabled: nextEnabled,
      presetId: nextPresetId,
      baseURL: nextBaseURL,
      ...(patch.apiKey !== undefined ? { apiKey: patch.apiKey } : {}),
    }
    setSaving(true)
    setError('')
    try {
      const result = await withConfirmation(confirmation =>
        api<{ webSearch: WebSearchSettingsView }>('web-search', {
          method: 'PUT',
          body,
          ...(confirmation ? { confirmation } : {}),
        }),
      )
      setView(result.webSearch)
      onChanged?.()
      return ''
    } catch (cause) {
      const msg = inlineError(cause)
      setError(msg)
      return msg
    } finally {
      setSaving(false)
    }
  }

  if (error && !view) {
    return (
      <SettingsGroup title={COPY.title} bare>
        <InlineNotice tone="error" action={<Button onClick={() => void load()}>{COPY.retry}</Button>}>
          {error}
        </InlineNotice>
      </SettingsGroup>
    )
  }
  if (!view) return null

  const preset = findWebSearchPreset(view.presetId)
  const canEdit = access.admin && !saving
  const canEnterKey = access.admin && access.local && access.scopes.has('secrets')
  const needsKey = Boolean(preset?.requiresKey && !view.hasKey)
  const unconfirmed = Boolean(view.baseURL && view.destination === 'unconfirmed')
  const statusWord = !view.enabled
    ? { text: COPY.disabled, warn: false }
    : needsKey
      ? { text: COPY.needsKey, warn: true }
      : unconfirmed
        ? { text: COPY.unconfirmed, warn: true }
        : { text: COPY.enabled, warn: false }
  const keyScope = view.baseURL ? keyScopeOf(view.baseURL) : undefined

  return (
    <>
      <SettingsGroup title={COPY.title} note={<NoteLine brief={COPY.caption} />}>
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <SettingsRow
          title={
            <span className="settings-row-name">
              {COPY.provider}
              <span className="service-status" data-tone={statusWord.warn ? 'warn' : undefined}>
                {statusWord.text}
              </span>
            </span>
          }
          description={COPY.providerHint}
          trailing={
            <>
              <ValuePicker
                label={COPY.provider}
                value={view.presetId}
                disabled={!canEdit}
                options={view.presets.map(item => ({ value: item.id, label: item.name }))}
                onValueChange={presetId => {
                  void save({ presetId })
                }}
              />
              <Switch
                aria-label={COPY.enableLabel}
                checked={view.enabled}
                disabled={!canEdit || (!view.enabled && (needsKey || !view.baseURL))}
                onCheckedChange={enabled => {
                  void save({ enabled })
                }}
              />
            </>
          }
        />
        {(view.presetId === 'searxng' || view.destination !== 'preset') && (
          <SettingsRow
            title={COPY.address}
            description={view.baseURL || COPY.addressPlaceholder}
            trailing={
              <Button variant="outline" disabled={!canEdit || (!access.local && unconfirmed)} onClick={() => setEditingAddress(true)}>
                {COPY.editAddress}
              </Button>
            }
          />
        )}
        {(preset?.requiresKey || view.hasKey) && (
          <SettingsRow
            title={
              <span className="settings-row-name">
                {COPY.key}
                <span className="settings-row-note">{view.hasKey ? COPY.keySet : COPY.keyEmpty}</span>
              </span>
            }
            description={
              canEnterKey ? (keyScope ? COPY.keySentTo(shownAddress(keyScope)) : PROVIDER_COPY.keyHeld.label) : COPY.keyLocalOnly
            }
            trailing={
              canEnterKey ? (
                <>
                  {view.hasKey && (
                    <Button variant="ghost" disabled={!canEdit} onClick={() => void save({ apiKey: '', enabled: false })}>
                      {COPY.clearKey}
                    </Button>
                  )}
                  <Button variant="outline" disabled={!canEdit || !view.baseURL} onClick={() => setEditingKey(true)}>
                    {view.hasKey ? COPY.updateKey : COPY.setKey}
                  </Button>
                </>
              ) : undefined
            }
          />
        )}
      </SettingsGroup>
      <FieldDialog
        open={editingAddress}
        title={COPY.address}
        label={SERVICE_FORM.address}
        placeholder={COPY.addressPlaceholder}
        initial={view.baseURL}
        confirmLabel={canConfirm ? COPY.saveConfirm : COPY.save}
        onSubmit={async value => {
          const text = await save({ baseURL: value, enabled: Boolean(value.trim()) && (!preset?.requiresKey || view.hasKey) })
          return text
        }}
        onClose={() => setEditingAddress(false)}
      />
      <FieldDialog
        open={editingKey}
        title={view.hasKey ? COPY.updateKey : COPY.setKey}
        subtitle={keyScope ? COPY.keySentTo(shownAddress(keyScope)) : undefined}
        label={SERVICE_FORM.key}
        type="password"
        placeholder={COPY.enterKey}
        hint={PROVIDER_COPY.keyHeld.label}
        confirmLabel={unconfirmed && canConfirm ? COPY.saveConfirm : COPY.save}
        onSubmit={async value => {
          const text = await save({ apiKey: value, enabled: true })
          return text
        }}
        onClose={() => setEditingKey(false)}
      />
    </>
  )
}
