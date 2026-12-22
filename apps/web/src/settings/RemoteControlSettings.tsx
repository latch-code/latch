import { useCallback, useEffect, useState } from 'react'
import { KeyRound, Trash2 } from 'lucide-react'
import { AGENT_PRESETS, PROVIDER_PRESETS, type RemoteHarnessEntry, type RemoteProviderSummary } from '@latch-code/protocol'
import { Badge, Button, Checkbox, CopyButton, Dialog, InlineNotice, PlusGlyph, RefreshGlyph, StatusPill } from '@latch-code/ui'
import type { ShellRemoteControl } from '../core/shell.ts'
import { MessageError } from '../core/api.ts'
import { useSurfaceVisibility } from '../core/attend.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { MarkTile } from '../components/BrandTile.tsx'
import { RemoteProviderForm } from '../components/RemoteProviderForm.tsx'
import { ConfirmDialog } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { Loading, MiddleEllipsis, ObjectRow, SettingsGroup, SettingsRow } from './common.tsx'

const COPY = defineCopy(
  {
    harnessesTitle: '远端 Harness',
    harnessesCaption: '经 SSH 在远端主机上检测并启停官方 CLI Harness；自定义命令请在远端本地配置。',
    recheck: '重新检测',
    enable: '启用',
    disable: '停用',
    enabled: '已启用',
    detected: '已安装',
    notInstalled: '未安装',
    outdated: '需要升级',
    copyInstall: (name: string) => `复制 ${name} 的安装命令`,
    copyUpgrade: (name: string) => `复制 ${name} 的升级命令`,
    providersTitle: '远端模型服务',
    providersCaption: '密钥仅经 SSH 发送到远端 0600 文件，不在本机保存，也不会返回页面。',
    addProvider: '添加模型服务',
    noProviders: '还没有模型服务',
    noProvidersDesc: '添加模型服务后即可在远端使用 Latch 内置或作为外部 Harness 的转发模型。',
    keySet: '已配置密钥',
    keyMissing: '未配置密钥',
    setKey: '更新密钥',
    remove: '移除',
    removeProviderTitle: (name: string) => `移除「${name}」？`,
    removeProviderMessage: '远端保存的该服务配置和密钥会被一起移除。',
    updateKeyTitle: (name: string) => `更新「${name}」的 API 密钥`,
    apiKeyPlaceholder: '输入新的 API 密钥',
    confirmOrigin: (origin: string) => `确认允许远端 Latch 向 ${origin} 发送密钥`,
    cancel: '取消',
    save: '保存',
    saving: '保存中…',
    modelsCount: (kind: string, count: number) => `${kind} · ${formatNumber(count)} 个模型`,
  },
  {
    harnessesTitle: 'Remote Harnesses',
    harnessesCaption: 'Detect and toggle official CLI Harnesses on the remote machine over SSH.',
    recheck: 'Check again',
    enable: 'Enable',
    disable: 'Disable',
    enabled: 'Enabled',
    detected: 'Installed',
    notInstalled: 'Not installed',
    outdated: 'Upgrade needed',
    copyInstall: (name: string) => `Copy ${name} install command`,
    copyUpgrade: (name: string) => `Copy ${name} upgrade command`,
    providersTitle: 'Remote model services',
    providersCaption: 'API keys are sent write-only over SSH to the remote 0600 file and never returned to this page.',
    addProvider: 'Add model service',
    noProviders: 'No model services yet',
    noProvidersDesc: 'Add a model service to use Latch built-in or forward models on the remote machine.',
    keySet: 'Key saved',
    keyMissing: 'No key',
    setKey: 'Update key',
    remove: 'Remove',
    removeProviderTitle: (name: string) => `Remove “${name}”?`,
    removeProviderMessage: 'Its remote configuration and stored key will be removed.',
    updateKeyTitle: (name: string) => `Update API key for “${name}”`,
    apiKeyPlaceholder: 'Enter new API key',
    confirmOrigin: (origin: string) => `Confirm allowing remote Latch to send the key to ${origin}`,
    cancel: 'Cancel',
    save: 'Save',
    saving: 'Saving…',
    modelsCount: (kind: string, count: number) => `${kind} · ${formatNumber(count)} models`,
  },
)

const PRESET_ORIGINS = new Set(
  PROVIDER_PRESETS.flatMap(preset => {
    if (!preset.baseURL) return []
    try {
      return [new URL(preset.baseURL).origin]
    } catch {
      return []
    }
  }),
)

function originOf(baseURL: string): string | undefined {
  try {
    return new URL(baseURL).origin
  } catch {
    return undefined
  }
}

export function RemoteHarnessesSettings({ remote, onChanged }: { remote: ShellRemoteControl; onChanged: () => void | Promise<void> }) {
  const [items, setItems] = useState<RemoteHarnessEntry[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(
    async (recheck = false) => {
      setChecking(true)
      setError('')
      try {
        const res = await remote.listHarnesses(recheck)
        if (!res.ok) {
          setError(res.message)
          setItems(prev => prev ?? [])
          return
        }
        setItems(res.data.harnesses)
      } finally {
        setChecking(false)
      }
    },
    [remote],
  )

  const { workspace } = useSurfaceVisibility()
  useEffect(() => {
    if (workspace.active) void load(false)
  }, [load, workspace])

  const enable = async (presetId: string) => {
    setBusyId(presetId)
    setError('')
    try {
      const res = await remote.enableHarness(presetId)
      if (!res.ok) {
        setError(res.message)
        return
      }
      await onChanged()
      await load(false)
    } finally {
      setBusyId(null)
    }
  }

  const disable = async (id: string) => {
    setBusyId(id)
    setError('')
    try {
      const res = await remote.disableHarness(id)
      if (!res.ok) {
        setError(res.message)
        return
      }
      await onChanged()
      await load(false)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="remote-settings-section" data-remote-harnesses-settings="">
      {items === null ? (
        <Loading />
      ) : (
        <SettingsGroup
          title={COPY.harnessesTitle}
          caption={COPY.harnessesCaption}
          meta={
            <Button size="sm" variant="outline" icon={RefreshGlyph} loading={checking} onClick={() => void load(true)}>
              {COPY.recheck}
            </Button>
          }>
          {items.map(item => {
            const preset = item.presetId ? AGENT_PRESETS.find(candidate => candidate.id === item.presetId) : undefined
            const outdated = item.status === 'outdated'
            const available = item.status === 'available'
            const command = item.upgrade ?? item.install ?? preset?.install
            const isBusy = busyId === item.id || (item.presetId !== undefined && busyId === item.presetId)
            return (
              <ObjectRow
                key={item.id}
                label={item.name}
                leading={item.presetId ? <MarkTile mark={item.presetId} size={24} /> : undefined}
                title={
                  <span className="settings-row-name">
                    <VisibleText text={item.name} />
                    {item.enabled && <StatusPill tone="ok">{COPY.enabled}</StatusPill>}
                    {!item.enabled && available && <Badge>{COPY.detected}</Badge>}
                    {outdated && <StatusPill tone="warn">{COPY.outdated}</StatusPill>}
                    {!item.enabled && !available && !outdated && <Badge>{COPY.notInstalled}</Badge>}
                  </span>
                }
                description={
                  item.path ? <MiddleEllipsis text={item.path} /> : item.need ? item.need : command ? <code>{command}</code> : undefined
                }
                trailing={
                  <span className="computers-actions">
                    {!item.enabled && (!available || outdated) && command && (
                      <CopyButton size="xs" text={command} label={outdated ? COPY.copyUpgrade(item.name) : COPY.copyInstall(item.name)} />
                    )}
                    {item.enabled ? (
                      <Button size="sm" variant="ghost" loading={isBusy} disabled={busyId !== null} onClick={() => void disable(item.id)}>
                        {COPY.disable}
                      </Button>
                    ) : item.presetId && available ? (
                      <Button
                        size="sm"
                        variant="primary"
                        loading={isBusy}
                        disabled={busyId !== null}
                        onClick={() => void enable(item.presetId!)}>
                        {COPY.enable}
                      </Button>
                    ) : null}
                  </span>
                }
              />
            )
          })}
        </SettingsGroup>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </div>
  )
}

export function RemoteProvidersSettings({ remote, onChanged }: { remote: ShellRemoteControl; onChanged: () => void | Promise<void> }) {
  const [providers, setProviders] = useState<RemoteProviderSummary[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [keyTarget, setKeyTarget] = useState<RemoteProviderSummary | null>(null)
  const [newKey, setNewKey] = useState('')
  const [confirmOrigin, setConfirmOrigin] = useState(false)
  const [savingKey, setSavingKey] = useState(false)
  const [removing, setRemoving] = useState<RemoteProviderSummary | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    const res = await remote.listProviders()
    if (!res.ok) {
      setError(res.message)
      setProviders(prev => prev ?? [])
      return
    }
    setProviders(res.data.providers)
  }, [remote])

  const { workspace } = useSurfaceVisibility()
  useEffect(() => {
    if (workspace.active) void load()
  }, [load, workspace])

  const keyOrigin = keyTarget ? originOf(keyTarget.baseURL) : undefined
  const keyNeedsConfirm = keyOrigin !== undefined && !PRESET_ORIGINS.has(keyOrigin)

  const submitKey = async () => {
    if (!keyTarget || !newKey.trim() || savingKey) return
    if (keyNeedsConfirm && !confirmOrigin) return
    setSavingKey(true)
    setError('')
    try {
      const res = await remote.setProviderKey({
        id: keyTarget.id,
        apiKey: newKey.trim(),
        ...(keyNeedsConfirm && keyOrigin ? { confirmOrigin: true, expectedOrigin: keyOrigin } : {}),
      })
      setNewKey('')
      if (!res.ok) {
        setError(res.message)
        return
      }
      setKeyTarget(null)
      setConfirmOrigin(false)
      await onChanged()
      await load()
    } finally {
      setSavingKey(false)
    }
  }

  return (
    <div className="remote-settings-section" data-remote-providers-settings="">
      {providers === null ? (
        <Loading />
      ) : (
        <SettingsGroup
          title={COPY.providersTitle}
          caption={COPY.providersCaption}
          meta={
            <Button size="sm" variant="primary" icon={PlusGlyph} onClick={() => setAdding(value => !value)}>
              {COPY.addProvider}
            </Button>
          }>
          {providers.length === 0 && <SettingsRow title={COPY.noProviders} description={COPY.noProvidersDesc} />}
          {providers.map(provider => (
            <ObjectRow
              key={provider.id}
              label={provider.name}
              title={
                <span className="settings-row-name">
                  <VisibleText text={provider.name} />
                  <StatusPill tone={provider.hasKey ? 'ok' : 'neutral'}>{provider.hasKey ? COPY.keySet : COPY.keyMissing}</StatusPill>
                </span>
              }
              description={
                <span className="project-row-where">
                  <span>{COPY.modelsCount(provider.kind, provider.models.length)}</span>
                  <MiddleEllipsis text={provider.baseURL} />
                </span>
              }
              trailing={
                <span className="computers-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={KeyRound}
                    onClick={() => {
                      setError('')
                      setNewKey('')
                      setConfirmOrigin(false)
                      setKeyTarget(provider)
                    }}>
                    {COPY.setKey}
                  </Button>
                  <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setRemoving(provider)}>
                    {COPY.remove}
                  </Button>
                </span>
              }
            />
          ))}
        </SettingsGroup>
      )}

      {adding && (
        <SettingsGroup title={COPY.addProvider}>
          <div className="setup-card-panel">
            <RemoteProviderForm
              remote={remote}
              onCancel={() => setAdding(false)}
              onSaved={async () => {
                setAdding(false)
                await onChanged()
                await load()
              }}
            />
          </div>
        </SettingsGroup>
      )}

      {error && <InlineNotice tone="error">{error}</InlineNotice>}

      {keyTarget && (
        <Dialog
          open
          size="md"
          title={COPY.updateKeyTitle(keyTarget.name)}
          onClose={() => {
            if (!savingKey) {
              setNewKey('')
              setKeyTarget(null)
            }
          }}
          footer={
            <>
              <Button
                variant="ghost"
                disabled={savingKey}
                onClick={() => {
                  setNewKey('')
                  setKeyTarget(null)
                }}>
                {COPY.cancel}
              </Button>
              <Button
                variant="primary"
                loading={savingKey}
                disabled={!newKey.trim() || (keyNeedsConfirm && !confirmOrigin)}
                onClick={() => void submitKey()}>
                {savingKey ? COPY.saving : COPY.save}
              </Button>
            </>
          }>
          <div className="remote-provider-fields">
            <input
              type="password"
              className="ui-input remote-mono-input"
              placeholder={COPY.apiKeyPlaceholder}
              value={newKey}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={savingKey}
              onChange={event => setNewKey(event.currentTarget.value)}
            />
            {keyNeedsConfirm && keyOrigin && (
              <Checkbox
                label={COPY.confirmOrigin(keyOrigin)}
                checked={confirmOrigin}
                disabled={savingKey}
                onChange={event => setConfirmOrigin(event.currentTarget.checked)}
              />
            )}
          </div>
        </Dialog>
      )}

      {removing && (
        <ConfirmDialog
          title={COPY.removeProviderTitle(removing.name)}
          message={COPY.removeProviderMessage}
          confirmLabel={COPY.remove}
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            const res = await remote.removeProvider(removing.id)
            if (!res.ok) throw new MessageError(res.message)
            await onChanged()
            await load()
          }}
        />
      )}
    </div>
  )
}
