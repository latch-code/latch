import type { DispatchCatalog, DispatchChoice, DispatchProfile } from '@latch-code/protocol'
import { ChevronDownGlyph, Icon } from '@latch-code/ui'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    harness: 'Harness',
    model: '模型',
    effort: '思考强度',
    permission: '权限档位',
    codeDefault: 'Code 默认',
    default: '默认',
    safe: '安全默认',
    unavailable: '已不可用，请重选',
  },
  {
    harness: 'Harness',
    model: 'Model',
    effort: 'Reasoning effort',
    permission: 'Permissions',
    codeDefault: 'Code default',
    default: 'Default',
    safe: 'Safe default',
    unavailable: 'Unavailable. Choose again.',
  },
)

function choices(catalog: DispatchCatalog, profile: DispatchProfile) {
  const harness = catalog.harnesses.find(item => item.id === profile.harnessId)
  const model = profile.modelId === undefined ? undefined : harness?.models.find(item => item.id === profile.modelId)
  // The default model's effort levels are not a fallback for an explicitly selected model.
  const efforts = profile.modelId === undefined ? harness?.efforts : model?.efforts
  return { harness, model, efforts }
}

export function isDispatchProfileValid(catalog: DispatchCatalog, profile: DispatchProfile): boolean {
  const { harness, model, efforts } = choices(catalog, profile)
  return (
    !!harness
    && (profile.modelId === undefined || !!model)
    && (profile.effort === undefined || !!efforts?.some(item => item.id === profile.effort))
    && (profile.permission === undefined || harness.permissions.some(item => item.id === profile.permission))
  )
}

export function changeDispatchModel(profile: DispatchProfile, modelId: string): DispatchProfile {
  return {
    harnessId: profile.harnessId,
    ...(modelId ? { modelId } : {}),
    ...(profile.permission ? { permission: profile.permission } : {}),
  }
}

export function DispatchPick({
  label,
  items,
  value,
  fallback,
  disabled,
  onPick,
}: {
  label: string
  items: readonly DispatchChoice[]
  value: string | undefined
  fallback?: string
  disabled: boolean
  onPick: (id: string) => void
}) {
  const selected = items.find(item => item.id === value)
  const missing = value !== undefined && !selected
  return (
    <label className="ui-field">
      <span className="ui-field-label">{label}</span>
      <span className="agent-select-wrap">
        <select
          className="ui-input"
          aria-label={label}
          title={missing ? COPY.unavailable : selected ? escapeHiddenCharacters(selected.label) : fallback}
          disabled={disabled || (!items.length && !missing)}
          value={value ?? ''}
          aria-invalid={missing || undefined}
          onChange={event => onPick(event.target.value)}>
          {missing && (
            <option value={value} disabled>
              {COPY.unavailable}
            </option>
          )}
          {fallback && <option value="">{fallback}</option>}
          {items.map(item => (
            <option key={item.id} value={item.id}>
              {escapeHiddenCharacters(item.label)}
            </option>
          ))}
        </select>
        <Icon icon={ChevronDownGlyph} size={12} className="agent-select-chevron" />
      </span>
    </label>
  )
}

/** Used both for the Agent's saved choices and for one role in a dispatch. */
export function DispatchProfileFields({
  catalog,
  profile,
  onChange,
  disabled = false,
}: {
  catalog: DispatchCatalog
  profile: DispatchProfile
  onChange: (profile: DispatchProfile) => void
  disabled?: boolean
}) {
  const { harness, efforts } = choices(catalog, profile)
  const showEffort = !!efforts?.length || profile.effort !== undefined
  const modelDefault = harness?.defaultModelLabel
    ? `${COPY.default} · ${escapeHiddenCharacters(harness.defaultModelLabel)}`
    : COPY.codeDefault
  return (
    <div className="dispatch-profile-fields" data-no-effort={showEffort ? undefined : ''}>
      <DispatchPick
        label={COPY.harness}
        items={catalog.harnesses}
        value={profile.harnessId}
        disabled={disabled}
        onPick={harnessId => onChange({ harnessId })}
      />
      <DispatchPick
        label={COPY.model}
        items={harness?.models ?? []}
        value={profile.modelId}
        disabled={disabled || !harness}
        fallback={modelDefault}
        onPick={id => onChange(changeDispatchModel(profile, id))}
      />
      {showEffort && (
        <DispatchPick
          label={COPY.effort}
          items={efforts ?? []}
          value={profile.effort}
          disabled={disabled || !harness}
          fallback={COPY.default}
          onPick={id => {
            const next = { ...profile }
            if (id) next.effort = id
            else delete next.effort
            onChange(next)
          }}
        />
      )}
      <DispatchPick
        label={COPY.permission}
        items={harness?.permissions ?? []}
        value={profile.permission}
        disabled={disabled || !harness}
        fallback={COPY.safe}
        onPick={id => {
          const next = { ...profile }
          const permission = harness?.permissions.find(item => item.id === id)
          if (permission) next.permission = permission.id
          else delete next.permission
          onChange(next)
        }}
      />
    </div>
  )
}
