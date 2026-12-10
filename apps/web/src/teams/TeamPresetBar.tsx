import { useState, type ReactNode } from 'react'
import { TEAM_PRESET_LIMITS, type HostCatalog, type TeamPreset, type TeamPresetCreate } from '@latch-code/protocol'
import { Button, Dialog, ICON_STROKE, InlineNotice, Menu, PlusGlyph, SettingsGlyph, TextField, Tooltip } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLocale } from '../core/i18n.ts'
import { TEAM_COPY } from './copy.ts'
import type { TeamRow } from './model.ts'
import { PRESET_WORDS, starterBlueprints, useTeamPresetWrites, type TeamStarterBlueprint } from './presets.ts'

export function SaveTeamPresetDialog({
  open,
  onClose,
  initialName = '',
  initialDescription = '',
  buildInput,
  refresh,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  initialName?: string
  initialDescription?: string
  buildInput: (name: string, description: string) => Omit<TeamPresetCreate, 'requestId'>
  refresh: () => void | Promise<void>
  onSaved?: (preset: TeamPreset) => void
}) {
  useLocale()
  const [name, setName] = useState(initialName)
  const [description, setDescription] = useState(initialDescription)
  const writes = useTeamPresetWrites(refresh)
  const saving = writes.status.state === 'saving'
  const unknown = writes.status.state === 'unknown'
  const trimmedName = name.trim()
  const valid = [...trimmedName].length >= 1 && [...trimmedName].length <= TEAM_PRESET_LIMITS.nameChars

  const submit = async () => {
    if ((!valid && !unknown) || saving) return
    const saved = unknown
      ? ((await writes.retry()) as { preset?: TeamPreset } | undefined)?.preset
      : await writes.create(buildInput(trimmedName, description.trim()))
    if (!saved) return
    onSaved?.(saved)
    onClose()
  }

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (saving || unknown) return
        onClose()
      }}
      dismissible={!saving && !unknown}
      size="md"
      title={TEAM_COPY.presetSaveTitle}
      subtitle={TEAM_COPY.presetSaveDesc}
      footer={
        <div className="team-preset-dialog-foot">
          <Button
            size="sm"
            variant="ghost"
            disabled={saving || unknown}
            onClick={() => {
              if (!saving && !unknown) onClose()
            }}>
            {TEAM_COPY.cancelEdit}
          </Button>
          <Button size="sm" variant="primary" disabled={!valid && !unknown} loading={saving} onClick={() => void submit()}>
            {TEAM_COPY.presetSaveAction}
          </Button>
        </div>
      }>
      <form
        className="team-preset-dialog-form"
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}>
        <TextField
          label={TEAM_COPY.presetNameLabel}
          placeholder={TEAM_COPY.presetNamePlaceholder}
          value={name}
          maxLength={TEAM_PRESET_LIMITS.nameChars}
          disabled={saving || unknown}
          data-autofocus=""
          onChange={event => {
            writes.clearError()
            setName(event.target.value)
          }}
        />
        <TextField
          label={TEAM_COPY.presetDescLabel}
          placeholder={TEAM_COPY.presetDescPlaceholder}
          value={description}
          maxLength={TEAM_PRESET_LIMITS.descriptionChars}
          disabled={saving || unknown}
          onChange={event => {
            writes.clearError()
            setDescription(event.target.value)
          }}
        />
        {writes.status.state === 'error' && <InlineNotice tone="error">{writes.status.reason}</InlineNotice>}
        {writes.status.state === 'unknown' && (
          <InlineNotice
            tone="warn"
            action={
              <>
                <Button size="xs" variant="ghost" onClick={writes.abandon}>
                  {TEAM_COPY.giveUp}
                </Button>
                <Button size="xs" variant="outline" onClick={() => void submit()}>
                  {TEAM_COPY.retry}
                </Button>
              </>
            }>
            {writes.status.reason || TEAM_COPY.unanswered}
          </InlineNotice>
        )}
      </form>
    </Dialog>
  )
}

export function TeamPresetBar({
  presets,
  selectedId,
  activeBlueprintId,
  locked = false,
  canSave = false,
  onSelectPreset,
  onSelectBlueprint,
  onSaveCurrent,
  onManage,
}: {
  presets: readonly TeamPreset[] | undefined
  selectedId: string | undefined
  activeBlueprintId?: string | undefined
  locked?: boolean
  canSave?: boolean
  onSelectPreset: (preset: TeamPreset | undefined) => void
  onSelectBlueprint?: ((blueprint: TeamStarterBlueprint) => void) | undefined
  onSaveCurrent?: (() => void) | undefined
  onManage?: (() => void) | undefined
}): ReactNode {
  useLocale()
  const list = presets ?? []
  const blueprints = starterBlueprints()
  const adHocActive = !selectedId && !activeBlueprintId

  return (
    <div className="team-preset-bar" role="region" aria-label={TEAM_COPY.presetsLabel}>
      <div className="team-preset-pills">
        <button
          type="button"
          className="team-preset-pill"
          aria-pressed={adHocActive}
          disabled={locked}
          onClick={() => onSelectPreset(undefined)}>
          {TEAM_COPY.adHocRoster}
        </button>
        {list.map(preset => {
          const active = selectedId === preset.id
          const summary = preset.roles.map(role => `@${role.name}`).join(' · ')
          return (
            <Tooltip key={preset.id} content={preset.description ? `${preset.description}（${summary}）` : summary} describe={false}>
              <button
                type="button"
                className="team-preset-pill"
                aria-pressed={active}
                disabled={locked}
                onClick={() => onSelectPreset(active ? undefined : preset)}>
                <VisibleText text={preset.name} />
              </button>
            </Tooltip>
          )
        })}
        {onSelectBlueprint && (
          <Menu
            label={TEAM_COPY.applyTemplate}
            sections={[
              {
                id: 'blueprints',
                items: blueprints.map(bp => ({
                  id: bp.id,
                  label: bp.name,
                  meta: <span className="team-menu-state">{bp.tagline}</span>,
                  onSelect: () => onSelectBlueprint(bp),
                })),
              },
            ]}
            trigger={props => (
              <Button
                {...props}
                size="xs"
                variant="ghost"
                className="team-preset-template-btn"
                data-active={activeBlueprintId ? '' : undefined}
                disabled={locked}>
                {activeBlueprintId
                  ? (blueprints.find(b => b.id === activeBlueprintId)?.name ?? TEAM_COPY.applyTemplate)
                  : TEAM_COPY.applyTemplate}
              </Button>
            )}
          />
        )}
      </div>
      <div className="team-preset-actions">
        {canSave && onSaveCurrent && (
          <Button size="xs" variant="ghost" icon={PlusGlyph} disabled={locked} onClick={onSaveCurrent}>
            {TEAM_COPY.saveAsPreset}
          </Button>
        )}
        {onManage && (
          <Button size="xs" variant="ghost" disabled={locked} onClick={onManage}>
            <SettingsGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
            <span>{TEAM_COPY.managePresets}</span>
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * 1-tap `@角色` quick-mention chips shown beside the task input when the active roster has named roles, so the user can
 * address `@前端`, `@后端` or `@安全审阅` directly in a single message without opening individual member editors.
 */
export function RoleMentionChips({
  rows,
  catalog,
  disabled = false,
  onMention,
}: {
  rows: readonly TeamRow[]
  catalog?: HostCatalog | undefined
  disabled?: boolean
  onMention: (handle: string) => void
}): ReactNode {
  useLocale()
  const named = rows.filter(row => !row.skipped && Boolean(row.name?.trim()))
  if (!named.length) return null
  return (
    <div className="team-role-mentions">
      <span className="team-role-mentions-label">{TEAM_COPY.roleMentionBar}</span>
      {named.map(row => {
        const handle = row.name!.trim()
        const harness = catalog?.harnesses.find(item => item.id === row.harnessId)
        const compute = [
          harness?.capabilities.display.label,
          row.thinking ? PRESET_WORDS.thinkingShort[row.thinking] : undefined,
          row.speed === 'fast' ? PRESET_WORDS.speedShort.fast : undefined,
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <Tooltip key={row.id} content={[compute, row.roleDuty].filter(Boolean).join(' — ') || undefined} describe={false}>
            <button
              type="button"
              className="team-role-chip"
              aria-label={TEAM_COPY.insertRoleMention(handle)}
              disabled={disabled}
              onClick={() => onMention(handle)}>
              <span className="team-role-at" aria-hidden="true">
                @
              </span>
              <VisibleText text={handle} />
              {row.thinking && <span className="team-role-meta">{PRESET_WORDS.thinkingShort[row.thinking]}</span>}
              {row.speed === 'fast' && <span className="team-role-meta">{PRESET_WORDS.speedShort.fast}</span>}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}
