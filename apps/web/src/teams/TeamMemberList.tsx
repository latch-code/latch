import { createRef, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  BUILTIN_MODES,
  readsProjectFiles,
  TEAM_LIMITS,
  type CustomAgentSummary,
  type FileContext,
  type FileMention,
  type HostCatalog,
  type PermissionTier,
  type PromptTemplate,
  type SessionCommand,
  type SessionSkill,
} from '@latch-code/protocol'
import { Button, ChevronRightGlyph, CloseGlyph, Collapse, ICON_STROKE, IconButton, Menu, PlusGlyph, ValuePicker } from '@latch-code/ui'
import { ComposerPermission } from '../composer/ComposerPermission.tsx'
import { readOnSelect, readsOnPermission } from '../composer/harnessCatalogue.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { MODE_ICONS } from '../composer/PermissionList.tsx'
import { PromptEditor, type PromptInput } from '../composer/PromptEditor.tsx'
import { SlashCommands, useSlashCommands } from '../composer/SlashCommands.tsx'
import { findHarness, readChoice, type ComposerChoice } from '../composerChoice.ts'
import { newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { MODE_COPY } from '../core/securityCopy.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { useFileMentions } from '../hooks/useFileMentions.tsx'
import { useHarnessCommands } from '../hooks/useHarnessCommands.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { harnessName } from '../core/harnessName.ts'
import { TEAM_COPY } from './copy.ts'
import { HarnessPick } from './HarnessPick.tsx'
import { OwnsPick, ScopeOverlapNotice } from './OwnsPick.tsx'
import { assignedTeamRows, PRESET_WORDS } from './presets.ts'
import { applyMemberTier, memberChoice, memberPermissionView, withPick } from './memberModel.ts'
import { acceptanceTooLong, nextHarness, rowTooLong, wouldCircle, type TeamRow } from './model.ts'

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

/** Of a row's first line, what 「在…之后」's menu shows beside its number. */
const WAIT_LINE_CHARS = 48

/** A row's first line, cut for one menu line; its place when it has no words yet. */
function lineOf(row: TeamRow): string {
  const line = row.name?.trim() || row.text.trim().split('\n', 1)[0]?.trim() || ''
  const points = Array.from(line)
  return points.length > WAIT_LINE_CHARS ? `${points.slice(0, WAIT_LINE_CHARS - 1).join('')}…` : line
}

/**
 * Whom a row waits for, as its chip says it: the rows by their numbers, in order, then the team's members by name
 * (「在 1、3 之后」, 「在 2、「接口」之后」). Numbers never read alike, however alike two tasks begin.
 */
export function afterRefs(
  after: readonly string[],
  rows: ReadonlyArray<Pick<TeamRow, 'id'>>,
  existing: ReadonlyArray<{ id: string; label: string }>,
): string {
  const numbers = rows.flatMap((one, at) => (after.includes(one.id) ? [String(at + 1)] : []))
  const named = existing.flatMap(one => (after.includes(one.id) ? [`「${one.label}」`] : []))
  return [...numbers, ...named].join('、')
}

/**
 * 「在…之后」: which other rows, or members the team already has, this one waits for; none by default. A row that would
 * close a circle cannot be chosen; a member the team has waits for none of these rows, so it never closes one. Unset,
 * the chip shows only while the row is pointed at or focused (always on touch): a row that waits says so beside its
 * number, the rest stay quiet.
 */
function WaitPick({
  row,
  rows,
  index,
  existing,
  locked,
  onChange,
}: {
  row: TeamRow
  rows: readonly TeamRow[]
  index: number
  existing: ReadonlyArray<{ id: string; label: string }>
  locked: boolean
  onChange: (after: string[] | undefined) => void
}) {
  const known = new Set([...rows.map(one => one.id), ...existing.map(one => one.id)])
  const after = (row.after ?? []).filter(id => known.has(id) && id !== row.id)
  const refs = afterRefs(after, rows, existing)
  const toggle = (id: string) => {
    const next = after.includes(id) ? after.filter(one => one !== id) : [...after, id]
    onChange(next.length ? next : undefined)
  }
  return (
    <Menu
      label={TEAM_COPY.waitLabel(index + 1)}
      selection
      sections={[
        {
          id: 'wait',
          items: [
            { id: 'none', label: TEAM_COPY.waitNone, checked: after.length === 0, onSelect: () => onChange(undefined) },
            ...existing.map(one => ({ id: one.id, label: one.label, checked: after.includes(one.id), onSelect: () => toggle(one.id) })),
            ...rows.flatMap((other, at) =>
              other.id === row.id
                ? []
                : [
                    {
                      id: other.id,
                      label: lineOf(other) ? `${at + 1} · ${lineOf(other)}` : String(at + 1),
                      checked: after.includes(other.id),
                      ...(wouldCircle(rows, row.id, other.id) ? { disabledReason: TEAM_COPY.waitCircle } : {}),
                      onSelect: () => toggle(other.id),
                    },
                  ],
            ),
          ],
        },
      ]}
      trigger={props => (
        <Button
          {...props}
          size="xs"
          variant="ghost"
          className="team-task-wait"
          data-set={after.length ? '' : undefined}
          title={after.length ? TEAM_COPY.afterRows(refs) : undefined}
          disabled={locked}>
          <span className="team-task-chip-text">{after.length ? TEAM_COPY.afterRows(refs) : TEAM_COPY.afterPick}</span>
        </Button>
      )}
    />
  )
}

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
  goal?: string
  onRows: (rows: TeamRow[]) => void
  catalog: HostCatalog
  deviceId: string
  projectId?: string | undefined
  leadHarnessId?: string | undefined
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'>
  maxRows?: number | undefined
  minRows?: number | undefined
  locked: boolean
  refresh: () => Promise<void>
  onManageModels?: ((providerId?: string) => void) | undefined
  computer?: string | undefined
  completion?: TeamCompletionScope | undefined
  onSubmitKey?: (() => void) | undefined
  /** 「同时运行」: at most this many members at work at once, the rest queued; shown where a team is started. */
  maxRunning?: { value: number | undefined; onChange: (value: number | undefined) => void } | undefined
  /** Members the team already has, which a row being added may wait for (`加成员`). */
  existing?: ReadonlyArray<{ id: string; label: string }> | undefined
  /** Active Team Preset mode: displays `@角色` handle chips, bound Agent avatars, and 1-click skip toggles. */
  presetMode?: boolean | undefined
  personalAgents?: readonly CustomAgentSummary[] | undefined
}

/**
 * Shared member list (`3.3`): used by Start Page (`我来分`), Existing Session (`我来分`), Inline Split Card (`分工卡`), and
 * TeamGraph (`加成员`). Every row uses `PromptEditor` (`@` files, `/` skills, paste), while all rows share a single
 * `@` file / `/` skill completion popover that follows only the focused row. A row's `/` offers the skills of its own
 * Harness, as its last session reported them, never the lead's commands: the member runs on its own Harness.
 */
export function TeamMemberList({
  rows,
  goal = '',
  onRows,
  catalog,
  deviceId,
  projectId,
  leadHarnessId,
  access,
  maxRows = TEAM_LIMITS.members,
  minRows = 1,
  locked,
  refresh,
  onManageModels,
  computer,
  completion,
  onSubmitKey,
  maxRunning,
  existing = [],
  presetMode = false,
  personalAgents,
}: TeamMemberListProps) {
  const api = useApi()
  const ready = useMemo(() => catalog.harnesses.filter(harness => harness.status === 'ready'), [catalog.harnesses])
  const assigned = new Set(assignedTeamRows(rows, goal, presetMode).map(item => item.row.id))
  const remembered = useMemo(() => readChoice(api, deviceId), [api, deviceId])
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
  // The focused row's Harness's skills, as its last session reported them; kept by Harness for the rows' tokens.
  const workspaceId = completion?.workspaceId ?? projectId
  const activeChoice = activeRow ? choiceOf(activeRow) : undefined
  const activeHarness = activeChoice?.harnessId ? findHarness(catalog, activeChoice.harnessId) : undefined
  const memberCatalogue = useHarnessCommands(
    !locked && activeHarness?.status === 'ready' && activeHarness.commandCatalogue
      ? {
          harnessId: activeHarness.id,
          ...(workspaceId ? { workspaceId } : {}),
          mode: 'agent',
          ...(activeChoice?.model ? { model: activeChoice.model } : {}),
        }
      : undefined,
    JSON.stringify([deviceId, activeHarness?.id, activeHarness?.commandCatalogue?.generation, workspaceId]),
  )
  const [harnessSkills, setHarnessSkills] = useState<Record<string, { skills: readonly SessionSkill[]; truncated: boolean }>>({})
  useEffect(() => {
    if (!activeHarness || !memberCatalogue?.skills) return
    const next = { skills: memberCatalogue.skills, truncated: memberCatalogue.skillsTruncated === true }
    setHarnessSkills(previous =>
      previous[activeHarness.id]?.skills === next.skills ? previous : { ...previous, [activeHarness.id]: next },
    )
  }, [activeHarness, memberCatalogue])
  /** A row's Harness's skills: the lead session's when it is the lead's Harness, else what its last session reported. */
  const skillsOf = (harnessId: string) =>
    harnessId && harnessId === leadHarnessId && completion?.skills?.length
      ? { skills: completion.skills, truncated: completion.skillsTruncated === true }
      : harnessSkills[harnessId]
  const activeSkills = activeRow ? skillsOf(activeRow.harnessId) : undefined
  /** Where a row's scope paths are searched: the lead's files, only for a device that reads project files. */
  const filesOf = (row: TeamRow): FileContext | undefined =>
    !completion || !readsProjectFiles(completion.dataScope ?? 'all')
      ? undefined
      : completion.sessionId
        ? { kind: 'session', sessionId: completion.sessionId }
        : workspaceId
          ? { kind: 'workspace', workspaceId, harnessId: row.harnessId || leadHarnessId || 'standard' }
          : undefined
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
    commands: [],
    skills: activeSkills?.skills,
    skillsTruncated: activeSkills?.truncated,
    templates: completion?.templates,
    enabled: Boolean(activeRow) && !locked,
    skillsOnly: true,
    // Named after the member's own Harness: the menu is about what that one offers.
    ...(activeHarness ? { harnessName: harnessName(activeHarness), harnessMedia: <HarnessTile harness={activeHarness} size={16} /> } : {}),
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
        // Nobody waits for a row that is gone.
        onRows(
          rows
            .filter(item => item.id !== row.id)
            .map(item => (item.after?.includes(row.id) ? { ...item, after: item.after.filter(id => id !== row.id) } : item)),
        )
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
          const choice = choiceOf(row)
          const harness = choice ? findHarness(catalog, choice.harnessId) : undefined
          const permView = choice ? memberPermissionView(catalog, choice, access) : undefined
          const isActive = activeRow?.id === row.id
          const over = rowTooLong(row)
          const boundAgent = row.customAgentId ? personalAgents?.find(agent => agent.id === row.customAgentId) : undefined
          const roleHandle = row.name?.trim()
          return (
            <li
              key={row.id}
              ref={node => {
                if (node) rowDomRefs.current.set(row.id, node)
                else rowDomRefs.current.delete(row.id)
              }}
              className="team-task"
              data-invalid={over ? '' : undefined}
              data-skipped={row.skipped ? '' : undefined}
              onFocusCapture={() => {
                setFocused(prev => (prev?.rowId === row.id ? prev : { rowId: row.id, text: row.text, caret: row.text.length }))
              }}
              onBlurCapture={event => {
                const next = event.relatedTarget
                if (next instanceof Node && event.currentTarget.contains(next)) return
                setFocused(prev => (prev?.rowId === row.id ? undefined : prev))
              }}>
              <div className="team-task-head">
                <span className="team-task-num" aria-hidden="true">
                  {index + 1}
                </span>
                <label className="team-role-handle-box is-compact">
                  {boundAgent && <AgentAvatar avatar={boundAgent.avatar} size={14} still />}
                  <span className="team-role-at" aria-hidden="true">
                    @
                  </span>
                  <input
                    type="text"
                    className="team-role-handle-input"
                    aria-label={TEAM_COPY.roleHandleLabel(index + 1)}
                    placeholder={TEAM_COPY.roleHandlePlaceholder}
                    value={row.name ?? ''}
                    maxLength={TEAM_LIMITS.nameChars}
                    disabled={locked}
                    onChange={event => editRow(row.id, { name: event.target.value.replace(/^@+/u, '') })}
                  />
                </label>
                <OwnsPick
                  value={row.owns}
                  position={index + 1}
                  locked={locked}
                  files={filesOf(row)}
                  onChange={owns => editRow(row.id, { owns })}
                />
                {(rows.length > 1 || existing.length > 0) && (
                  <WaitPick
                    row={row}
                    rows={rows}
                    index={index}
                    existing={existing}
                    locked={locked}
                    onChange={after => editRow(row.id, { after })}
                  />
                )}
                <span className="team-task-end">
                  {presetMode && roleHandle && rows.length > 1 && (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="team-role-skip-btn"
                      aria-pressed={!row.skipped}
                      aria-label={TEAM_COPY.toggleRoleSkip(roleHandle, Boolean(row.skipped))}
                      disabled={locked}
                      onClick={() => editRow(row.id, { skipped: !row.skipped })}>
                      {row.skipped ? TEAM_COPY.roleSkipped : TEAM_COPY.roleActive}
                    </Button>
                  )}
                  {rows.length > minRows && removeButton(row, index)}
                </span>
              </div>
              <div className="team-prompt-box team-task-editor">
                <PromptEditor
                  inputRef={getInputRef(row.id)}
                  value={row.text}
                  onChange={(value, caret) => {
                    setFocused({ rowId: row.id, text: value, caret })
                    editRow(row.id, { text: value, ...(value.trim() && row.skipped ? { skipped: false } : {}) })
                  }}
                  onCaret={(caret, value) => {
                    setFocused(prev => (prev?.rowId === row.id ? { rowId: row.id, text: value, caret } : prev))
                  }}
                  catalogue={{ commands: [], skills: skillsOf(row.harnessId)?.skills }}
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
                  placeholder={
                    presetMode && roleHandle ? TEAM_COPY.roleTaskPlaceholder(roleHandle, row.roleDuty) : TEAM_COPY.taskPlaceholder
                  }
                  disabled={locked || Boolean(row.skipped)}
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
                                if (readsOnPermission(api, harness, access)) readOnSelect(api, harness, refresh)
                              },
                            }
                          : {}),
                      }}
                    />
                  </span>
                )}
                {row.thinking && <span className="team-role-meta">{PRESET_WORDS.thinkingShort[row.thinking]}</span>}
                {row.speed === 'fast' && <span className="team-role-meta">{PRESET_WORDS.speedShort.fast}</span>}
                {over && (
                  <span className="team-task-end">
                    <span className="team-task-count">{TEAM_COPY.count(row.text.trim().length, TEAM_LIMITS.promptChars)}</span>
                  </span>
                )}
              </div>
            </li>
          )
        })}
      </ol>
      {maxRunning?.value !== 1 && <ScopeOverlapNotice rows={rows.map(row => ({ ...row, skipped: !assigned.has(row.id) }))} />}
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
          {maxRunning && rows.length > 1 && (
            <ValuePicker<string>
              label={TEAM_COPY.maxRunning}
              value={String(maxRunning.value && maxRunning.value < rows.length ? maxRunning.value : 0)}
              size="xs"
              width="md"
              align="end"
              disabled={locked}
              options={[0, ...Array.from({ length: Math.min(rows.length - 1, 4) }, (_, at) => at + 1)].map(count => ({
                value: String(count),
                label: `${TEAM_COPY.maxRunning} · ${count ? TEAM_COPY.maxRunningCount(count) : TEAM_COPY.maxRunningAny}`,
              }))}
              onValueChange={value => maxRunning.onChange(Number(value) || undefined)}
            />
          )}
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
          <span
            className="team-panel-count"
            data-many={existing.length + rows.length > TEAM_LIMITS.suggestedMembers ? '' : undefined}
            title={existing.length + rows.length > TEAM_LIMITS.suggestedMembers ? TEAM_COPY.manyMembers : undefined}>
            {TEAM_COPY.count(rows.length, maxRows)}
          </span>
        </div>
      </div>
    </div>
  )
}
