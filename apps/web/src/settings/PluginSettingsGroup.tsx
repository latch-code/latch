import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppPluginSettings, AppSummary, PluginSettingField, PluginSettingValue } from '@latch-code/protocol'
import { Button, InlineNotice, SwitchRow, TextField } from '@latch-code/ui'
import { ApiError, auditFailed, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { NOTICE_COPY } from '../core/securityCopy.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { appPageBase, appRef } from '../plugin-pages/model.ts'
import { Loading, SettingsGroup, SettingsRow } from './common.tsx'
import { onPluginSettingsSaved, pluginSettingsSaved } from './pluginSettingsChanges.ts'

const COPY = defineCopy(
  {
    title: '选项',
    loading: '正在读取选项…',
    save: '保存',
    saved: '已保存',
    set: '已设置',
    unset: '未设置',
    replace: '更换',
    fill: '填写',
    clear: '清除',
    cancel: '取消',
    onThisMac: '只能在这台 Mac 上修改',
    retry: '结果未知，再次保存会重试同一次修改。',
  },
  {
    title: 'Options',
    loading: 'Loading options…',
    save: 'Save',
    saved: 'Saved',
    set: 'Set',
    unset: 'Not set',
    replace: 'Replace',
    fill: 'Fill in',
    clear: 'Clear',
    cancel: 'Cancel',
    onThisMac: 'Change on this Mac only',
    retry: 'Result unknown. Saving again retries the same change.',
  },
)

type Draft = Record<string, string | boolean | null>
const settingsPath = (id: string) => `plugins/${encodeURIComponent(id)}/settings`
const localOnly = (field: PluginSettingField) => field.type === 'secret' || field.type === 'path'

/** What the inputs show: the saved value, else the declared default. Secrets are never shown. */
function shown(view: AppPluginSettings, field: PluginSettingField): string | boolean {
  const value = view.values[field.key] ?? field.default
  if (field.type === 'boolean') return value === true
  return value === undefined ? '' : String(value)
}

/** The change to send: only fields whose input differs from what is saved; an emptied input clears. */
function changes(view: AppPluginSettings, draft: Draft): Record<string, PluginSettingValue | null> | 'invalid' {
  const out: Record<string, PluginSettingValue | null> = {}
  for (const field of view.fields) {
    if (!Object.hasOwn(draft, field.key)) continue
    const input = draft[field.key]!
    if (field.type === 'secret') {
      if (input === null) out[field.key] = null
      else if (typeof input === 'string' && input !== '') out[field.key] = input
      continue
    }
    const saved = view.values[field.key]
    let next: PluginSettingValue | null
    if (field.type === 'boolean') next = input === true
    else if (input === null || input === '') next = null
    else if (field.type === 'number') {
      next = Number(input)
      if (!Number.isFinite(next)) return 'invalid'
    } else next = String(input)
    const before = field.type === 'boolean' ? (saved ?? field.default ?? false) : saved
    if (next === null ? before !== undefined : next !== before) out[field.key] = next
  }
  return out
}

/**
 * The settings a plugin declares, under its page in 设置 › 插件. Secrets and paths are written only on this Mac; a secret
 * shows only whether it is set. A save whose result is unknown keeps its request ID, so saving again is the same request.
 */
export function PluginSettingsGroup({
  pluginId,
  local,
  disabled,
  only,
  fromPage,
  onSaved,
}: {
  pluginId: string
  local: boolean
  disabled: boolean
  /** Just this field, in the editor a plugin page opens (`plugin.settings.edit`). */
  only?: string
  /** An ordinary remote page may open the single-field editor without entering the SSH management channel. */
  fromPage?: Pick<AppSummary, 'appId' | 'revision'>
  onSaved?: () => void
}) {
  const api = useApi()
  useLocale()
  const page = fromPage && { pluginId, appId: fromPage.appId, revision: fromPage.revision }
  const path = page ? `${appPageBase(page)}/settings` : settingsPath(pluginId)
  const readPath = page ? `${path}?revision=${encodeURIComponent(page.revision)}` : path
  const [view, setView] = useState<AppPluginSettings | null>(null)
  const [draft, setDraft] = useState<Draft>({})
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [auditMissing, setAuditMissing] = useState(false)
  const pending = useRef<{ key: string; requestId: string } | null>(null)
  /** The editor a page opened (`only`) starts its secret in edit mode, once, after the first read. */
  const primed = useRef(false)

  const loadRequest = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    loadRequest.current?.abort()
    const controller = new AbortController()
    loadRequest.current = controller
    try {
      const next = await api<AppPluginSettings>(readPath, { signal: controller.signal })
      if (controller.signal.aborted) return
      setView(next)
      setError('')
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause))
    }
  }, [api, readPath])
  useEffect(() => {
    setView(null)
    setDraft({})
    setEditing(new Set())
    pending.current = null
    primed.current = false
    void load()
    return () => {
      loadRequest.current?.abort()
    }
  }, [load])
  useEffect(() => {
    if (!view || only === undefined || primed.current) return
    primed.current = true
    const field = view.fields.find(item => item.key === only)
    if (field?.type !== 'secret' || !local || disabled) return
    setEditing(current => new Set([...current, only]))
    setDraft(current => ({ ...current, [only]: '' }))
  }, [view, only, local, disabled])
  // Saved elsewhere in this shell (the plugin's own page, its editor): read again, keeping what is being typed.
  useEffect(
    () =>
      onPluginSettingsSaved(api, id => {
        if (id === pluginId) void load()
      }),
    [api, pluginId, load],
  )

  if (!view) return error ? <InlineNotice tone="error">{error}</InlineNotice> : <Loading label={COPY.loading} />
  if (view.fields.length === 0) return null
  const change = changes(view, draft)
  const dirty = change !== 'invalid' && Object.keys(change).length > 0
  const edit = (key: string, value: string | boolean | null) => {
    setSaved(false)
    setDraft(current => ({ ...current, [key]: value }))
  }

  const save = async () => {
    if (busy || change === 'invalid' || !dirty) return
    const body = { baseRevision: view.revision, values: change, ...(page ? { via: { app: appRef(page), revision: page.revision } } : {}) }
    const key = JSON.stringify(body)
    const requestId = pending.current?.key === key ? pending.current.requestId : newRequestId()
    pending.current = { key, requestId }
    setBusy(true)
    setError('')
    setAuditMissing(false)
    try {
      const next = await api<AppPluginSettings>(path, {
        method: 'PUT',
        body: { requestId, ...body },
        onHeaders: headers => setAuditMissing(auditFailed(headers)),
      })
      pending.current = null
      setView(next)
      setDraft({})
      setEditing(new Set())
      setSaved(true)
      pluginSettingsSaved(api, pluginId)
      onSaved?.()
    } catch (cause) {
      if (!isUncertain(cause)) pending.current = null
      setError(isUncertain(cause) ? `${errorMessage(cause)} ${COPY.retry}` : errorMessage(cause))
      if (cause instanceof ApiError && cause.code === 'plugin-settings-changed') await load()
    } finally {
      setBusy(false)
    }
  }

  const locked = (field: PluginSettingField) => disabled || busy || (localOnly(field) && !local)
  const label = (field: PluginSettingField) => <VisibleText text={field.title} />
  const hint = (field: PluginSettingField) =>
    localOnly(field) && !local ? COPY.onThisMac : field.description ? <VisibleText text={field.description} /> : undefined

  const fields = only === undefined ? view.fields : view.fields.filter(field => field.key === only)
  return (
    <SettingsGroup {...(only === undefined ? { title: COPY.title } : {})}>
      {fields.map(field => {
        const value = Object.hasOwn(draft, field.key) ? draft[field.key] : shown(view, field)
        if (field.type === 'boolean')
          return (
            <SwitchRow
              key={field.key}
              className="settings-row"
              title={label(field)}
              {...(field.description ? { description: <VisibleText text={field.description} /> } : {})}
              checked={value === true}
              disabled={locked(field)}
              onCheckedChange={checked => edit(field.key, checked)}
            />
          )
        if (field.type === 'secret') {
          const isSet = view.secrets[field.key]?.set === true && draft[field.key] !== null
          if (!editing.has(field.key))
            return (
              <SettingsRow
                key={field.key}
                title={label(field)}
                description={!local ? `${isSet ? COPY.set : COPY.unset} · ${COPY.onThisMac}` : isSet ? COPY.set : COPY.unset}
                trailing={
                  local ? (
                    <div className="plugin-asset-actions">
                      <Button
                        disabled={locked(field)}
                        onClick={() => {
                          setEditing(current => new Set([...current, field.key]))
                          edit(field.key, '')
                        }}>
                        {isSet ? COPY.replace : COPY.fill}
                      </Button>
                      {isSet && !field.required && (
                        <Button variant="ghost" disabled={locked(field)} onClick={() => edit(field.key, null)}>
                          {COPY.clear}
                        </Button>
                      )}
                    </div>
                  ) : undefined
                }
              />
            )
          return (
            <div key={field.key} className="settings-card-body settings-form-row">
              <TextField
                label={label(field)}
                type="password"
                autoFocus={only !== undefined}
                autoComplete="new-password"
                value={typeof value === 'string' ? value : ''}
                disabled={locked(field)}
                hint={hint(field)}
                onChange={event => edit(field.key, event.target.value)}
              />
              {/* In the editor a page opens for one field, closing the dialog is the way back. */}
              {only === undefined && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setEditing(current => new Set([...current].filter(key => key !== field.key)))
                    setDraft(({ [field.key]: _dropped, ...rest }) => rest)
                  }}>
                  {COPY.cancel}
                </Button>
              )}
            </div>
          )
        }
        if (field.type === 'select')
          return (
            <div key={field.key} className="settings-card-body">
              <label className="field">
                <span>{label(field)}</span>
                <select
                  autoFocus={only !== undefined}
                  value={typeof value === 'string' ? value : ''}
                  disabled={locked(field)}
                  onChange={event => edit(field.key, event.target.value === '' ? null : event.target.value)}>
                  {(!field.required || value === '') && <option value="">—</option>}
                  {(field.options ?? []).map(option => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {hint(field) && <small>{hint(field)}</small>}
              </label>
            </div>
          )
        return (
          <div key={field.key} className="settings-card-body">
            <TextField
              label={label(field)}
              type={field.type === 'number' ? 'number' : 'text'}
              autoFocus={only !== undefined}
              inputMode={field.type === 'number' ? 'decimal' : undefined}
              spellCheck={false}
              autoComplete="off"
              placeholder={field.type === 'path' ? '/Users/…' : undefined}
              value={typeof value === 'string' ? value : ''}
              readOnly={localOnly(field) && !local}
              disabled={disabled || busy}
              hint={hint(field)}
              onChange={event => edit(field.key, event.target.value)}
            />
          </div>
        )
      })}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {auditMissing && <InlineNotice tone="error">{NOTICE_COPY.auditNotRecorded}</InlineNotice>}
      <div className="settings-card-body settings-actions">
        {saved && !dirty && <span className="settings-row-value">{COPY.saved}</span>}
        <Button
          variant="primary"
          disabled={disabled || !dirty}
          loading={busy}
          onClick={() => {
            void save()
          }}>
          {COPY.save}
        </Button>
      </div>
    </SettingsGroup>
  )
}
