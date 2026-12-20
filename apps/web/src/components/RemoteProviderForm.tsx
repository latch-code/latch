import { useMemo, useState, type FormEvent } from 'react'
import { PROVIDER_PRESETS, type ModelRef, type ProviderKind, type ProviderPreset } from '@latch-code/protocol'
import { Button, Checkbox, InlineNotice, SegmentedControl } from '@latch-code/ui'
import type { ShellRemoteControl } from '../core/shell.ts'
import { defineCopy } from '../core/i18n.ts'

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

const COPY = defineCopy(
  {
    choosePreset: '选择服务商',
    custom: '自定义地址',
    name: '名称',
    namePlaceholder: '如 OpenAI / DeepSeek / 内部网关',
    protocol: '协议',
    baseUrl: '服务地址 (Base URL)',
    baseUrlPlaceholder: 'https://api.example.com/v1',
    models: '模型列表（逗号分隔）',
    modelsPlaceholder: '如 gpt-4.1, o4-mini',
    apiKey: 'API 密钥',
    apiKeyPlaceholder: '密钥仅经 SSH 发送至远端 0600 文件，不保存在本机或页面',
    apiKeyOptional: '本地或免密钥服务可留空',
    confirmOrigin: (origin: string) => `确认允许远端 Latch 访问并发送密钥至 ${origin}`,
    save: '保存并启用',
    saving: '保存中…',
    cancel: '取消',
    invalidUrl: '请输入有效的 http:// 或 https:// 地址。',
    needOriginConfirm: '自定义地址需要先勾选确认。',
    needName: '请填写服务名称。',
  },
  {
    choosePreset: 'Choose provider',
    custom: 'Custom URL',
    name: 'Name',
    namePlaceholder: 'e.g. OpenAI / DeepSeek / Custom gateway',
    protocol: 'Protocol',
    baseUrl: 'Base URL',
    baseUrlPlaceholder: 'https://api.example.com/v1',
    models: 'Models (comma-separated)',
    modelsPlaceholder: 'e.g. gpt-4.1, o4-mini',
    apiKey: 'API key',
    apiKeyPlaceholder: 'Sent write-only over SSH to the remote 0600 store; never saved here',
    apiKeyOptional: 'Leave blank for local or keyless services',
    confirmOrigin: (origin: string) => `Confirm sending requests and key from remote Latch to ${origin}`,
    save: 'Save & enable',
    saving: 'Saving…',
    cancel: 'Cancel',
    invalidUrl: 'Enter a valid http:// or https:// URL.',
    needOriginConfirm: 'Confirm the custom address before saving.',
    needName: 'Enter a service name.',
  },
)

function originOfUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export interface RemoteProviderFormProps {
  remote: ShellRemoteControl
  onCancel?: () => void
  onSaved: (model?: ModelRef) => void | Promise<void>
}

export function RemoteProviderForm({ remote, onCancel, onSaved }: RemoteProviderFormProps) {
  const defaultPreset = PROVIDER_PRESETS.find(item => Boolean(item.baseURL)) ?? PROVIDER_PRESETS[0]
  const [presetId, setPresetId] = useState<string>(defaultPreset?.id ?? 'custom')
  const [name, setName] = useState(defaultPreset?.name ?? '')
  const [kind, setKind] = useState<ProviderKind>(defaultPreset?.kind ?? 'openai-compatible')
  const [baseURL, setBaseURL] = useState(defaultPreset?.baseURL ?? '')
  const [modelsText, setModelsText] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [confirmOrigin, setConfirmOrigin] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const applyPreset = (preset: ProviderPreset | 'custom') => {
    setError('')
    setConfirmOrigin(false)
    if (preset === 'custom') {
      setPresetId('custom')
      setName('')
      setKind('openai-compatible')
      setBaseURL('')
      setModelsText('')
      return
    }
    setPresetId(preset.id)
    setName(preset.name)
    setKind(preset.kind)
    setBaseURL(preset.baseURL)
    setModelsText('')
  }

  const parsedOrigin = useMemo(() => originOfUrl(baseURL), [baseURL])
  const needsOriginConfirm = parsedOrigin !== undefined && !PRESET_ORIGINS.has(parsedOrigin)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    const trimmedName = name.trim()
    const trimmedUrl = baseURL.trim()
    const origin = originOfUrl(trimmedUrl)
    if (!trimmedName) {
      setError(COPY.needName)
      return
    }
    if (!origin) {
      setError(COPY.invalidUrl)
      return
    }
    if (!PRESET_ORIGINS.has(origin) && !confirmOrigin) {
      setError(COPY.needOriginConfirm)
      return
    }
    const models = modelsText
      .split(/[,\n]+/u)
      .map((item: string) => item.trim())
      .filter(Boolean)
    const secret = apiKey.trim()
    setSaving(true)
    setError('')
    try {
      const res = await remote.addProvider({
        ...(presetId !== 'custom' ? { presetId } : {}),
        name: trimmedName,
        kind,
        baseURL: trimmedUrl,
        ...(secret ? { apiKey: secret } : {}),
        models,
        ...(models[0] ? { defaultModel: models[0] } : {}),
        ...(needsOriginConfirm ? { confirmOrigin: true, expectedOrigin: origin } : {}),
      })
      // Clear key from renderer memory immediately after dispatch.
      setApiKey('')
      if (!res.ok) {
        setError(res.message)
        return
      }
      const saved = res.data.provider
      const chosenModel = saved.defaultModel || saved.models[0]
      await onSaved(chosenModel ? { providerId: saved.id, model: chosenModel } : undefined)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="remote-provider-form" onSubmit={event => void handleSubmit(event)} data-remote-provider-form="">
      <div className="remote-preset-grid" role="group" aria-label={COPY.choosePreset}>
        {PROVIDER_PRESETS.slice(0, 6).map(preset => (
          <button
            key={preset.id}
            type="button"
            className="remote-root-pill"
            data-active={presetId === preset.id ? '' : undefined}
            disabled={saving}
            onClick={() => applyPreset(preset)}>
            {preset.name}
          </button>
        ))}
        <button
          type="button"
          className="remote-root-pill"
          data-active={presetId === 'custom' ? '' : undefined}
          disabled={saving}
          onClick={() => applyPreset('custom')}>
          {COPY.custom}
        </button>
      </div>

      <div className="remote-provider-fields">
        <label className="remote-field">
          <span className="remote-field-label">{COPY.name}</span>
          <input
            type="text"
            className="ui-input"
            maxLength={80}
            value={name}
            placeholder={COPY.namePlaceholder}
            disabled={saving}
            onChange={event => setName(event.currentTarget.value)}
          />
        </label>

        {presetId === 'custom' && (
          <div className="remote-field">
            <span className="remote-field-label">{COPY.protocol}</span>
            <SegmentedControl
              label={COPY.protocol}
              value={kind}
              disabled={saving}
              onValueChange={setKind}
              options={[
                { value: 'openai-compatible', label: 'OpenAI 兼容' },
                { value: 'openai-responses', label: 'Responses' },
                { value: 'anthropic', label: 'Anthropic' },
              ]}
            />
          </div>
        )}

        <label className="remote-field">
          <span className="remote-field-label">{COPY.baseUrl}</span>
          <input
            type="url"
            className="ui-input remote-mono-input"
            value={baseURL}
            placeholder={COPY.baseUrlPlaceholder}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={saving}
            onChange={event => {
              setBaseURL(event.currentTarget.value)
              setConfirmOrigin(false)
            }}
          />
        </label>

        <label className="remote-field">
          <span className="remote-field-label">{COPY.models}</span>
          <input
            type="text"
            className="ui-input remote-mono-input"
            value={modelsText}
            placeholder={COPY.modelsPlaceholder}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={saving}
            onChange={event => setModelsText(event.currentTarget.value)}
          />
        </label>

        <label className="remote-field">
          <span className="remote-field-label">{COPY.apiKey}</span>
          <input
            type="password"
            className="ui-input remote-mono-input"
            value={apiKey}
            placeholder={COPY.apiKeyPlaceholder}
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
            onChange={event => setApiKey(event.currentTarget.value)}
          />
          <span className="remote-field-hint">{COPY.apiKeyOptional}</span>
        </label>

        {needsOriginConfirm && parsedOrigin && (
          <Checkbox
            label={COPY.confirmOrigin(parsedOrigin)}
            checked={confirmOrigin}
            disabled={saving}
            onChange={event => setConfirmOrigin(event.currentTarget.checked)}
          />
        )}
      </div>

      {error && <InlineNotice tone="error">{error}</InlineNotice>}

      <div className="remote-provider-actions">
        {onCancel && (
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
            {COPY.cancel}
          </Button>
        )}
        <Button type="submit" size="sm" variant="primary" loading={saving}>
          {saving ? COPY.saving : COPY.save}
        </Button>
      </div>
    </form>
  )
}
