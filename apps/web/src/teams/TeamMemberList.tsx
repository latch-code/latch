import { createRef, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  BUILTIN_MODES,
  readsProjectFiles,
  TEAM_LIMITS,
  WORK_ITEM_LIMITS,
  type FileMention,
  type HostCatalog,
  type PermissionTier,
  type PromptTemplate,
  type SessionCommand,
  type SessionSkill,
} from '@latch/protocol'
import { Button, ChevronRightGlyph, CloseGlyph, Collapse, ICON_STROKE, IconButton, PlusGlyph, ValuePicker } from '@latch/ui'
import { ComposerPermission } from '../composer/ComposerPermission.tsx'
import { readOnSelect, readsOnPermission } from '../composer/harnessCatalogue.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { MODE_ICONS } from '../composer/PermissionList.tsx'
import { PromptEditor, type PromptInput } from '../composer/PromptEditor.tsx'
import { SlashCommands, useSlashCommands } from '../composer/SlashCommands.tsx'
import { findHarness, readChoice, type ComposerChoice } from '../composerChoice.ts'
import { newRequestId } from '../core/api.ts'
import { MODE_COPY } from '../core/securityCopy.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { useFileMentions } from '../hooks/useFileMentions.tsx'
import { TEAM_COPY } from './copy.ts'
import { HarnessPick } from './HarnessPick.tsx'
import { applyMemberTier, memberChoice, memberPermissionView, withPick } from './memberModel.ts'
import { acceptanceTooLong, nextHarness, rowTooLong, type TeamMode, type TeamRow } from './model.ts'

const TIER_ICONS: Record<PermissionTier, keyof typeof MODE_ICONS> = {
  plan: 'eye',
  ask: 'shield',
  rule: 'list-checks',
  model: 'scale',
  never: 'shield-alert',
}

export const makeTeamRow = (harnessId: string | undefined): TeamRow => ({
  id: newRequestId(),
  text: '',
  harnessId: harnessId ?? '',
})

export interface TeamCompletionScope {
  sessionId?: string | undefined
  workspaceId?: string | undefined
  dataScope?: 'work' | 'files' | 'all' | undefined
  commands?: readonly SessionCommand[] | undefined
  skills?: readonly SessionSkill[] | undefined
  skillsTruncated?: boolean | undefined
  templates?: readonly PromptTemplate[] | undefined
  deviceId: string
}

/**
 * Collapsible `▸ 验收要求` row (`PromptEditor`, max 4,000 chars). Shows a subtle `已写` badge when collapsed with content,
 * and never shows preset snippet buttons.
 */
export function AcceptanceField({
  value,
  onChange,
  disabled = false,
  completion,
  onSubmitKey,
}: {
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  completion?: TeamCompletionScope | undefined
  onSubmitKey?: (() => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const [caret, setCaret] = useState<{ text: string; at: number | null }>()
  const [refs, setRefs] = useState<FileMention[]>([])
  const inputRef = useRef<PromptInput>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const activeCaret = caret?.text === value ? caret.at : null
  const fileChoice = useMemo(
    () =>
      completion && (completion.sessionId || completion.workspaceId)
        ? {
            enabled: readsProjectFiles(completion.dataScope ?? 'all'),
            ...(readsProjectFiles(completion.dataScope ?? 'all') ? {} : { hidden: true as const }),
            ...(completion.sessionId ? { sessionId: completion.sessionId } : {}),
            ...(completion.workspaceId ? { workspaceId: completion.workspaceId } : {}),
            harnessId: 'standard',
            refs,
            onRefs: setRefs,
          }
        : undefined,
    [completion, refs],
  )
  const editValue = (next: string, selection?: { start: number; end: number }) => {
    const input = inputRef.current
    if (input && !input.disabled) input.edit(next, selection)
    else onChange(next)
  }
  const mentions = useFileMentions(value, open ? activeCaret : null, editValue, inputRef, fileChoice, boxRef)
  const slash = useSlashCommands({
    draft: value,
    caret: open ? activeCaret : null,
    commands: completion?.commands,
    skills: completion?.skills,
    skillsTruncated: completion?.skillsTruncated,
    templates: completion?.templates,
    enabled: open && !disabled,
    ...(completion ? { historyScope: { deviceId: completion.deviceId } } : {}),
    onDraft: (next, selection) => {
      editValue(next, selection)
      inputRef.current?.focus({ preventScroll: true })
    },
  })
  const over = acceptanceTooLong(value)
  const filled = value.trim().length > 0
  return (
    <div className="team-acceptance" data-open={open ? '' : undefined} ref={boxRef}>
      <button
        type="button"
        className="team-acceptance-toggle"
        aria-expanded={open}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
        }}>
        <ChevronRightGlyph
          className="team-acceptance-chevron"
          size={12}
          nonScalingStroke
          strokeWidth={ICON_STROKE[12]}
          aria-hidden="true"
        />
        <span className="team-acceptance-label">{TEAM_COPY.acceptance}</span>
        {!open && filled && <span className="team-acceptance-filled">{TEAM_COPY.acceptanceFilled}</span>}
      </button>
      <Collapse open={open}>
        <div className="team-acceptance-body" data-invalid={over ? '' : undefined}>
          {open && !disabled && mentions.menu}
          {open && !disabled && <SlashCommands menu={slash} anchorRef={boxRef} />}
          <div className="team-prompt-box team-acceptance-editor">
            <PromptEditor
              inputRef={inputRef}
              value={value}
              onChange={(next, at) => {
                setCaret({ text: next, at })
                onChange(next)
              }}
              onCaret={(at, next) => setCaret({ text: next, at })}
              catalogue={{ commands: completion?.commands, skills: completion?.skills }}
              refs={refs}
              attributes={{
                label: TEAM_COPY.acceptance,
                autocomplete: slash.open || mentions.open ? 'list' : undefined,
                controls: slash.open ? slash.id : mentions.open ? mentions.listId : undefined,
                activeDescendant:
                  slash.open && slash.options[slash.active] ? `${slash.id}-${slash.active}` : !slash.open ? mentions.activeId : undefined,
              }}
              placeholder={TEAM_COPY.acceptancePlaceholder}
              disabled={disabled}
              onKeyDown={event => {
                if (event.isComposing || event.keyCode === 229) return false
                if (slash.keydown(event)) return true
                if (mentions.keydown(event)) return true
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onSubmitKey) {
                  event.preventDefault()
                  onSubmitKey()
                  return true
                }
                return false
              }}
            />
          </div>
          {over && (
            <p className="team-acceptance-error" role="alert">
              {TEAM_COPY.acceptanceTooLong}
            </p>
          )}
        </div>
      </Collapse>
    </div>
  )
}

export interface TeamMemberListProps {
  rows: TeamRow[]
  onRows: (rows: TeamRow[]) => void
  catalog: HostCatalog
  deviceId: string
  projectId?: string | undefined
  leadHarnessId?: string | undefined
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'>
  mode?: TeamMode | undefined
  codexMessage?: { text: string; tooLong: boolean } | undefined
  maxRows?: number | undefined
  minRows?: number | undefined
  locked: boolean
  refresh: () => Promise<void>
  onManageModels?: (() => void) | undefined
  computer?: string | undefined
  completion?: TeamCompletionScope | undefined
  onSubmitKey?: (() => void) | undefined
}

/**
 * Shared member list (`3.3`): used by Start Page (`我来分`), Existing Session (`我来分`), Inline Split Card (`分工卡`), and
 * TeamGraph (`加成员`). Every row uses `PromptEditor` (`@` files, `$` skills, paste), while all rows share a single
 * `@` file / `$` skill completion popover that follows only the focused row.
 */
export function TeamMemberList({
  rows,
  onRows,
  catalog,
  deviceId,
  projectId,
  leadHarnessId,
  access,
  mode = 'sessions',
  codexMessage,
  maxRows = TEAM_LIMITS.members,
  minRows = 1,
  locked,
  refresh,
  onManageModels,
  computer,
  completion,
  onSubmitKey,
}: TeamMemberListProps) {
  const ready = useMemo(() => catalog.harnesses.filter(harness => harness.status === 'ready'), [catalog.harnesses])
  const remembered = useMemo(() => readChoice(deviceId), [deviceId])
  const place = { projectId, access }
  const choiceOf = (row: TeamRow): ComposerChoice | undefined => {
    const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
    return base && withPick(catalog, base, row.pick)
  }

  // Refs per row for PromptInput & DOM anchors, plus one shared completion state following only the focused row.
  const inputRefs = useRef(new Map<string, RefObject<PromptInput | null>>())
  const rowDomRefs = useRef(new Map<string, HTMLLIElement | null>())
  const focusedAnchorRef = useRef<HTMLElement | null>(null)
  const focusedInputRef = useRef<PromptInput | null>(null)
  const [focused, setFocused] = useState<{ rowId: string; text: string; caret: number | null }>()
  const [focusAt, setFocusAt] = useState<number>()

  const getInputRef = (id: string): RefObject<PromptInput | null> => {
    let ref = inputRefs.current.get(id)
    if (!ref) {
      ref = createRef<PromptInput | null>()
      inputRefs.current.set(id, ref)
    }
    return ref
  }

  useEffect(() => {
    if (focusAt === undefined) return
    const target = rows[focusAt]
    if (target) getInputRef(target.id).current?.focus({ preventScroll: true })
    setFocusAt(undefined)
  }, [focusAt, rows])

  const activeRow = focused ? rows.find(row => row.id === focused.rowId) : undefined
  focusedAnchorRef.current = activeRow ? (rowDomRefs.current.get(activeRow.id) ?? null) : null
  focusedInputRef.current = activeRow ? (getInputRef(activeRow.id).current ?? null) : null

  const editRow = (id: string, change: Partial<TeamRow>) => {
    onRows(rows.map(row => (row.id === id ? { ...row, ...change } : row)))
  }

  const editFocusedDraft = (next: string, selection?: { start: number; end: number }) => {
    if (!activeRow) return
    const input = getInputRef(activeRow.id).current
    if (input && !input.disabled) input.edit(next, selection)
    else editRow(activeRow.id, { text: next })
  }

  const activeCaret = activeRow && focused?.text === activeRow.text ? focused.caret : null
  const fileChoice = useMemo(
    () =>
      activeRow && completion && (completion.sessionId || completion.workspaceId)
        ? {
            enabled: readsProjectFiles(completion.dataScope ?? 'all'),
            ...(readsProjectFiles(completion.dataScope ?? 'all') ? {} : { hidden: true as const }),
            ...(completion.sessionId ? { sessionId: completion.sessionId } : {}),
            ...(completion.workspaceId ? { workspaceId: completion.workspaceId } : {}),
            harnessId: activeRow.harnessId || leadHarnessId || 'standard',
            refs: activeRow.refs ?? [],
            onRefs: (refs: FileMention[]) => {
              onRows(rows.map(item => (item.id === activeRow.id ? { ...item, refs } : item)))
            },
          }
        : undefined,
    [activeRow, completion, leadHarnessId, onRows, rows],
  )

  const mentions = useFileMentions(activeRow?.text ?? '', activeCaret, editFocusedDraft, focusedInputRef, fileChoice, focusedAnchorRef)
  const slash = useSlashCommands({
    draft: activeRow?.text ?? '',
    caret: activeCaret,
    commands: completion?.commands,
    skills: completion?.skills,
    skillsTruncated: completion?.skillsTruncated,
    templates: completion?.templates,
    enabled: Boolean(activeRow) && !locked,
    ...(completion ? { historyScope: { deviceId: completion.deviceId, harnessId: activeRow?.harnessId } } : {}),
    onDraft: (next, selection) => {
      editFocusedDraft(next, selection)
      focusedInputRef.current?.focus({ preventScroll: true })
    },
  })

  const [batchTier, setBatchTier] = useState<PermissionTier | undefined>(undefined)
  const applyAllPermissions = (tier: PermissionTier) => {
    setBatchTier(tier)
    onRows(
      rows.map(row => {
        const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
        const choice = base && withPick(catalog, base, row.pick)
        const nextPick = applyMemberTier(catalog, choice, row.pick, tier, access.scopes)
        return nextPick ? { ...row, pick: nextPick } : row
      }),
    )
  }

  const removeButton = (row: TeamRow, index: number) => (
    <IconButton
      size="xs"
      icon={CloseGlyph}
      className="team-task-remove"
      label={TEAM_COPY.remove(index + 1)}
      disabled={locked}
      onClick={() => {
        onRows(rows.filter(item => item.id !== row.id))
        setFocusAt(Math.min(index, rows.length - 2))
      }}
    />
  )

  return (
    <div className="team-member-list-wrap">
      {!locked && activeRow && mentions.menu}
      {!locked && activeRow && <SlashCommands menu={slash} anchorRef={focusedAnchorRef} />}
      <ol className="team-tasks">
        {rows.map((row, index) => {
          const choice = mode === 'sessions' ? choiceOf(row) : undefined
          const harness = choice ? findHarness(catalog, choice.harnessId) : undefined
          const permView = choice ? memberPermissionView(catalog, choice, access) : undefined
          const isActive = activeRow?.id === row.id
          const over = mode === 'sessions' && rowTooLong(row)
          return (
            <li
              key={row.id}
              ref={node => {
                if (node) rowDomRefs.current.set(row.id, node)
                else rowDomRefs.current.delete(row.id)
              }}
              className="team-task"
              data-invalid={over ? '' : undefined}
              onFocusCapture={() => {
                setFocused(prev => (prev?.rowId === row.id ? prev : { rowId: row.id, text: row.text, caret: row.text.length }))
              }}
              onBlurCapture={event => {
                const next = event.relatedTarget
                if (next instanceof Node && event.currentTarget.contains(next)) return
                setFocused(prev => (prev?.rowId === row.id ? undefined : prev))
              }}>
              <div className="team-prompt-box team-task-editor">
                <PromptEditor
                  inputRef={getInputRef(row.id)}
                  value={row.text}
                  onChange={(value, caret) => {
                    setFocused({ rowId: row.id, text: value, caret })
                    editRow(row.id, { text: value })
                  }}
                  onCaret={(caret, value) => {
                    setFocused(prev => (prev?.rowId === row.id ? { rowId: row.id, text: value, caret } : prev))
                  }}
                  catalogue={{ commands: completion?.commands, skills: completion?.skills }}
                  refs={row.refs}
                  attributes={{
                    label: TEAM_COPY.task(index + 1),
                    autocomplete: isActive && (slash.open || mentions.open) ? 'list' : undefined,
                    controls: isActive ? (slash.open ? slash.id : mentions.open ? mentions.listId : undefined) : undefined,
                    activeDescendant:
                      isActive && slash.open && slash.options[slash.active]
                        ? `${slash.id}-${slash.active}`
                        : isActive && !slash.open
                          ? mentions.activeId
                          : undefined,
                  }}
                  placeholder={TEAM_COPY.taskPlaceholder}
                  disabled={locked}
                  onKeyDown={event => {
                    if (event.isComposing || event.keyCode === 229) return false
                    if (isActive && slash.keydown(event)) return true
                    if (isActive && mentions.keydown(event)) return true
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onSubmitKey) {
                      event.preventDefault()
                      onSubmitKey()
                      return true
                    }
                    return false
                  }}
                />
              </div>
              {mode === 'sessions' ? (
                <div className="team-task-foot">
                  <HarnessPick
                    value={row.harnessId}
                    ready={ready}
                    listed={catalog.harnesses}
                    disabled={locked}
                    onChange={harnessId => {
                      setBatchTier(undefined)
                      editRow(row.id, { harnessId, pick: undefined })
                    }}
                  />
                  {choice && (
                    <span className="team-agent-model">
                      <DraftModelControl
                        withLevel
                        catalog={catalog}
                        choice={choice}
                        access={access}
                        disabled={locked}
                        onManageModels={onManageModels}
                        onProvidersChanged={() => {
                          void refresh()
                        }}
                        onRead={refresh}
                        computer={computer}
                        onChoice={patch => {
                          const { model, config } = patch
                          editRow(row.id, {
                            pick: {
                              ...row.pick,
                              ...('model' in patch ? { model } : {}),
                              ...('config' in patch ? { config } : {}),
                            },
                          })
                        }}
                      />
                    </span>
                  )}
                  {choice && permView && (
                    <span className="team-member-permission">
                      <ComposerPermission
                        permission={{
                          view: permView,
                          onChoose: value => {
                            const optionId = permView.option?.id ?? '~mode'
                            setBatchTier(undefined)
                            editRow(row.id, {
                              pick: {
                                ...row.pick,
                                config: { ...choice.config, ...row.pick?.config, [optionId]: value },
                              },
                            })
                          },
                          ...(!locked
                            ? {
                                onOpen: () => {
                                  if (readsOnPermission(harness, access)) readOnSelect(harness, refresh)
                                },
                              }
                            : {}),
                        }}
                      />
                    </span>
                  )}
                  <span className="team-task-end">
                    {over && <span className="team-task-count">{TEAM_COPY.count(row.text.trim().length, TEAM_LIMITS.promptChars)}</span>}
                    {rows.length > minRows && removeButton(row, index)}
                  </span>
                </div>
              ) : (
                rows.length > minRows && <span className="team-task-corner">{removeButton(row, index)}</span>
              )}
            </li>
          )
        })}
      </ol>
      <div className="team-panel-add">
        <Button
          size="xs"
          variant="ghost"
          icon={PlusGlyph}
          disabled={locked || rows.length >= maxRows}
          onClick={() => {
            onRows([...rows, makeTeamRow(nextHarness(rows, ready, leadHarnessId))])
            setFocusAt(rows.length)
          }}>
          {TEAM_COPY.add}
        </Button>
        <div className="team-panel-add-end">
          {mode === 'sessions' && (
            <ValuePicker<PermissionTier>
              label={TEAM_COPY.allPermissions}
              value={batchTier}
              placeholder={TEAM_COPY.allPermissions}
              size="xs"
              width="md"
              align="end"
              disabled={locked || rows.length === 0}
              options={BUILTIN_MODES.map(tier => {
                const Glyph = MODE_ICONS[TIER_ICONS[tier]]
                return {
                  value: tier,
                  label: MODE_COPY.tierTitles[tier],
                  media: <Glyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />,
                }
              })}
              onValueChange={applyAllPermissions}
            />
          )}
          {codexMessage?.tooLong ? (
            <span className="team-panel-count" data-over="">
              {TEAM_COPY.count(codexMessage.text.length, WORK_ITEM_LIMITS.promptChars)}
            </span>
          ) : (
            <span className="team-panel-count">{TEAM_COPY.count(rows.length, maxRows)}</span>
          )}
        </div>
      </div>
    </div>
  )
}
