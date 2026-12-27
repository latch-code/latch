import { useEffect, useMemo, useState } from 'react'
import {
  canPropose,
  type CustomAgentSummary,
  type HostCatalog,
  type PromptTemplate,
  type SessionCommand,
  type SessionSkill,
  type TaskSummary,
  type TeamPreset,
} from '@latch-code/protocol'
import { Button, InlineNotice, Popover, SegmentedControl, Tooltip, useLayerClose, useLayerOpen } from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import type { PermissionView } from '../composer/permission.ts'
import { findHarness, harnessName, readChoice } from '../composerChoice.ts'
import { useLocale } from '../core/i18n.ts'
import { useApi } from '../core/hostScope.tsx'
import type { DeviceAccess } from '../core/permissions.ts'
import { AutoTeamEdits } from './AutoTeamEdits.tsx'
import { TEAM_COPY } from './copy.ts'
import { autoPickHarnesses, memberChoice, memberStart, withPick } from './memberModel.ts'
import {
  acceptanceTooLong,
  autoTeamTooLong,
  canHostAutoTeam,
  nextHarness,
  supportsAutoTeam,
  supportsAutoTeamEdits,
  type TeamSplitWay,
} from './model.ts'
import {
  blueprintToPresetInput,
  presetToTeamRows,
  resolveTeamTasks,
  rowsToPresetInput,
  useRememberedTeamPreset,
  type TeamStarterBlueprint,
} from './presets.ts'
import { draftKey, useTeamAcceptanceDraft, useTeamDraft, useTeamSplitWay, useTeamStart } from './start.ts'
import { AcceptanceField, makeTeamRow, TeamMemberList } from './TeamMemberList.tsx'
import { RoleMentionChips, SaveTeamPresetDialog, TeamPresetBar } from './TeamPresetBar.tsx'
import { TeamSpecialists } from './TeamSpecialists.tsx'

/** State of the open session's input for 「带队起草」 (an execution-side drafting turn; nothing is put into the input). */
interface TeamPrepare {
  draft: string
  hasAttachments?: boolean | undefined
  figureIssue?: string | undefined
  hasFileRefs?: boolean | undefined
  open: boolean
  insertDraft?: ((text: string) => void) | undefined
  sendSplit: (
    acceptance?: string,
    autoTeam?: { autoTeam: true; autoTeamAgents?: string[]; autoTeamEdits?: true },
    teamPresetId?: string,
  ) => Promise<boolean>
}

export interface TeamEntryProps {
  summary: TaskSummary
  catalog: HostCatalog
  deviceId: string
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'>
  leadModelLabel?: string | undefined
  leadPermission?: PermissionView | undefined
  dataScope?: 'work' | 'files' | 'all' | undefined
  commands?: readonly SessionCommand[] | undefined
  skills?: readonly SessionSkill[] | undefined
  skillsTruncated?: boolean | undefined
  templates?: readonly PromptTemplate[] | undefined
  refresh: () => Promise<void>
  prepare: TeamPrepare
  specialists?: readonly CustomAgentSummary[] | undefined
  teamPresets?: readonly TeamPreset[] | undefined
  personalAgents?: readonly CustomAgentSummary[] | undefined
  onManageModels?: ((providerId?: string) => void) | undefined
  onManagePresets?: (() => void) | undefined
  computer?: string | undefined
}

function TeamPanel({
  summary,
  catalog,
  deviceId,
  access,
  leadModelLabel,
  leadPermission,
  dataScope,
  commands,
  skills,
  skillsTruncated,
  templates,
  refresh,
  prepare,
  specialists = [],
  teamPresets,
  personalAgents,
  onManageModels,
  onManagePresets,
  computer,
}: TeamEntryProps) {
  const api = useApi()
  const close = useLayerClose()
  const ready = useMemo(() => autoPickHarnesses(catalog), [catalog])
  const key = draftKey(deviceId, summary.id)
  const [rows, setRows] = useTeamDraft(key, () => {
    const first = makeTeamRow(nextHarness([], ready, summary.harnessId))
    return [first, makeTeamRow(nextHarness([first], ready, summary.harnessId))]
  })
  const [acceptance, setAcceptance] = useTeamAcceptanceDraft(key)
  const leadHarness = findHarness(catalog, summary.harnessId)
  const splitSupported = !leadHarness || canPropose(leadHarness)
  const [pickedWay, setWay, discardAuto] = useTeamSplitWay(key, 'manual')
  const [pickedSpecialists, setPickedSpecialists] = useState<string[]>([])
  const [edits, setEdits] = useState(false)
  const layerOpen = useLayerOpen()
  useEffect(() => {
    if (layerOpen !== false) return
    discardAuto()
    setPickedSpecialists(previous => (previous.length ? [] : previous))
    setEdits(false)
  }, [layerOpen, discardAuto])
  const autoOffered = supportsAutoTeam(catalog, leadHarness) && summary.mode !== 'chat'
  const splitWay: TeamSplitWay = splitSupported && (pickedWay !== 'auto' || autoOffered) ? pickedWay : 'manual'
  const autoTeam = splitWay === 'auto'
  const editsOffered = supportsAutoTeamEdits(catalog, access.scopes, leadHarness)

  const { status, start, forget } = useTeamStart(key, summary.id, refresh)
  const remembered = useMemo(() => readChoice(api, deviceId), [api, deviceId])
  const place = { projectId: summary.workspaceId, access }

  const [splitting, setSplitting] = useState(false)
  const [maxRunning, setMaxRunning] = useState<number>()
  const [notesShared, setNotesShared] = useState<boolean>()
  const [activeBlueprintId, setActiveBlueprintId] = useState<string>()
  const [savingPreset, setSavingPreset] = useState(false)
  const [selectedPresetId, choosePresetId] = useRememberedTeamPreset(deviceId, teamPresets)
  const activePreset = useMemo(
    () => (selectedPresetId ? teamPresets?.find(item => item.id === selectedPresetId) : undefined),
    [selectedPresetId, teamPresets],
  )
  const presetMode = Boolean(activePreset || activeBlueprintId)
  const locked = status.state === 'sending' || status.state === 'unknown' || splitting

  const selectSavedPreset = (preset: TeamPreset | undefined) => {
    if (!preset) {
      choosePresetId(undefined)
      setActiveBlueprintId(undefined)
      setNotesShared(undefined)
      setMaxRunning(undefined)
      setRows(undefined)
      return
    }
    choosePresetId(preset.id)
    setActiveBlueprintId(undefined)
    if (preset.splitWay === 'agent' && !splitSupported) setWay('manual')
    else setWay(preset.splitWay)
    setAcceptance(preset.acceptance ?? '')
    setMaxRunning(preset.maxRunning)
    setNotesShared(preset.notesShared)
    setRows(presetToTeamRows(preset, catalog, remembered, place, access.scopes))
  }

  const selectBlueprint = (bp: TeamStarterBlueprint) => {
    const built = blueprintToPresetInput(bp, catalog, summary.harnessId)
    choosePresetId(undefined)
    setActiveBlueprintId(bp.id)
    if (built.splitWay === 'agent' && !splitSupported) setWay('manual')
    else setWay(built.splitWay)
    setAcceptance(built.acceptance ?? '')
    setMaxRunning(built.maxRunning)
    setNotesShared(built.notesShared)
    setRows(
      presetToTeamRows(
        { roles: built.roles.map((r, idx) => ({ ...r, id: r.id ?? `rol_bp_${idx}` })) },
        catalog,
        remembered,
        place,
        access.scopes,
      ),
    )
  }

  const tasks = resolveTeamTasks(
    rows,
    prepare.draft.trim(),
    row => {
      const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
      return memberStart(catalog, base && withPick(catalog, base, row.pick))
    },
    [],
    presetMode,
  )
  const acceptOver = acceptanceTooLong(acceptance)
  const slash = prepare.draft.trimStart().startsWith('/')
  const emptyComposer = !prepare.draft.trim() && !prepare.hasAttachments

  const go = async () => {
    if (status.state === 'sending' || acceptOver || ((!tasks || prepare.figureIssue) && status.state !== 'unknown')) return
    const goal = prepare.draft.trim()
    const team = await start({
      tasks: tasks ?? [],
      ...(goal ? { goal } : {}),
      ...(acceptance.trim() ? { acceptance: acceptance.trim() } : {}),
      ...(activePreset ? { presetId: activePreset.id } : {}),
      ...(notesShared ? { notesShared: true } : {}),
      ...(maxRunning ? { maxRunning } : {}),
    })
    if (!team) return
    if (!activePreset) {
      setRows(undefined)
      setAcceptance(undefined)
    } else {
      setRows(rows.map(row => ({ ...row, text: '', skipped: undefined })))
    }
    close()
  }

  const deliverSplit = async () => {
    if (splitting || prepare.figureIssue || !prepare.open || splitBlockReason !== undefined) return
    setSplitting(true)
    let sent = false
    try {
      const selected = pickedSpecialists.filter(id => specialists.some(agent => agent.id === id))
      sent = await prepare.sendSplit(
        acceptance.trim() || undefined,
        autoTeam
          ? {
              autoTeam: true,
              ...(selected.length ? { autoTeamAgents: selected } : {}),
              ...(editsOffered && edits ? { autoTeamEdits: true } : {}),
            }
          : undefined,
        !autoTeam ? activePreset?.id : undefined,
      )
    } finally {
      setSplitting(false)
    }
    if (!sent) return
    setAcceptance(undefined)
    close()
  }

  const submit = () => {
    if (splitWay === 'manual') void go()
    else void deliverSplit()
  }

  const completionScope = useMemo(
    () => ({
      sessionId: summary.id,
      workspaceId: summary.workspaceId,
      dataScope,
      commands,
      skills,
      skillsTruncated,
      templates,
      deviceId,
    }),
    [summary.id, summary.workspaceId, dataScope, commands, skills, skillsTruncated, templates, deviceId],
  )

  const splitBlockReason =
    !splitSupported && leadHarness
      ? TEAM_COPY.cannotPropose(harnessName(leadHarness))
      : autoTeam && !canHostAutoTeam(catalog, summary.workspaceId)
        ? TEAM_COPY.autoTeamProject
        : autoTeam && (prepare.hasAttachments || prepare.hasFileRefs)
          ? TEAM_COPY.autoTeamTextOnly
          : slash
            ? TEAM_COPY.slashInInput
            : emptyComposer || (autoTeam && !prepare.draft.trim())
              ? TEAM_COPY.writeInComposerFirst
              : autoTeam && autoTeamTooLong(prepare.draft)
                ? TEAM_COPY.tooLong
                : acceptOver
                  ? TEAM_COPY.acceptanceTooLong
                  : undefined

  return (
    <form
      className="team-panel"
      data-way={splitWay}
      onSubmit={event => {
        event.preventDefault()
        submit()
      }}>
      {catalog.features?.teamPresets && (
        <TeamPresetBar
          presets={teamPresets}
          selectedId={activePreset?.id}
          activeBlueprintId={activeBlueprintId}
          locked={locked}
          canSave={rows.length > 0 && access.scopes.has('run')}
          onSelectPreset={selectSavedPreset}
          onSelectBlueprint={selectBlueprint}
          onSaveCurrent={() => setSavingPreset(true)}
          onManage={
            onManagePresets
              ? () => {
                  close()
                  onManagePresets()
                }
              : undefined
          }
        />
      )}
      <header className="team-panel-lead-bar">
        <div className="team-panel-lead-facts">
          <span className="team-start-lead-label">{TEAM_COPY.lead}</span>
          <span className="team-panel-readonly-chip">
            {leadHarness ? <HarnessTile harness={leadHarness} size={16} /> : <MarkTile mark={undefined} size={16} />}
            <VisibleText text={leadHarness ? harnessName(leadHarness) : summary.harnessId} />
          </span>
          {(leadModelLabel || summary.model) && (
            <span className="team-panel-readonly-chip is-muted">
              <VisibleText text={leadModelLabel ?? summary.model ?? ''} />
            </span>
          )}
          {leadPermission && (
            <span className="team-panel-readonly-chip is-muted" data-amber={leadPermission.amber ? '' : undefined}>
              <VisibleText text={leadPermission.label} />
            </span>
          )}
        </div>
        <Tooltip content={!splitSupported && leadHarness ? TEAM_COPY.cannotPropose(harnessName(leadHarness)) : undefined}>
          <span>
            <SegmentedControl<TeamSplitWay>
              size="xs"
              label={TEAM_COPY.splitHow}
              value={splitWay}
              disabled={locked}
              options={[
                { value: 'agent', label: TEAM_COPY.letLeadSplit, disabled: !splitSupported },
                { value: 'manual', label: TEAM_COPY.manualSplit },
                ...(autoOffered ? [{ value: 'auto' as const, label: TEAM_COPY.autoSplit }] : []),
              ]}
              onValueChange={next => {
                if (next === 'agent' && !splitSupported) return
                if (next !== 'auto') setEdits(false)
                setWay(next)
              }}
            />
          </span>
        </Tooltip>
      </header>

      {autoTeam && <p className="team-consent">{TEAM_COPY.autoTeamConsent}</p>}
      <AcceptanceField value={acceptance} onChange={setAcceptance} disabled={locked} completion={completionScope} onSubmitKey={submit} />

      {autoTeam && editsOffered && <AutoTeamEdits checked={edits} locked={locked || !prepare.open} onChange={setEdits} />}

      {autoTeam && <TeamSpecialists agents={specialists} picked={pickedSpecialists} locked={locked} onChange={setPickedSpecialists} />}

      {splitWay === 'manual' && (
        <>
          {prepare.insertDraft && (
            <RoleMentionChips rows={rows} catalog={catalog} disabled={locked} onMention={handle => prepare.insertDraft!(`@${handle} `)} />
          )}
          <TeamMemberList
            rows={rows}
            goal={prepare.draft.trim()}
            onRows={next => setRows(next)}
            catalog={catalog}
            deviceId={deviceId}
            projectId={summary.workspaceId}
            leadHarnessId={summary.harnessId}
            access={access}
            locked={locked}
            refresh={refresh}
            onManageModels={onManageModels}
            computer={computer}
            completion={completionScope}
            onSubmitKey={submit}
            maxRunning={{ value: maxRunning, onChange: setMaxRunning }}
            presetMode={presetMode}
            personalAgents={personalAgents}
          />
        </>
      )}

      {status.state === 'refused' && <InlineNotice tone="error">{status.reason}</InlineNotice>}
      {status.state === 'unknown' && (
        <InlineNotice
          tone="warn"
          action={
            <>
              <Button size="xs" variant="ghost" onClick={forget}>
                {TEAM_COPY.giveUp}
              </Button>
              <Button size="xs" variant="outline" onClick={() => void go()}>
                {TEAM_COPY.retry}
              </Button>
            </>
          }>
          {status.reason || TEAM_COPY.unanswered}
        </InlineNotice>
      )}

      {prepare.figureIssue && (
        <InlineNotice
          tone="warn"
          action={
            <Button size="xs" onClick={() => close()}>
              {TEAM_COPY.backToDraft}
            </Button>
          }>
          {prepare.figureIssue}
        </InlineNotice>
      )}
      <footer className="team-panel-foot">
        {splitWay === 'manual' ? (
          <span className="team-panel-split-hint" />
        ) : (
          <span className="team-panel-split-hint">
            {emptyComposer ? TEAM_COPY.writeInComposerFirst : <VisibleText text={prepare.draft.trim()} />}
          </span>
        )}
        {splitWay !== 'manual' ? (
          <Tooltip content={splitBlockReason} describe={splitBlockReason !== undefined}>
            <span>
              <Button
                size="sm"
                variant="primary"
                type="submit"
                disabled={!!prepare.figureIssue || !prepare.open || splitBlockReason !== undefined || locked}
                loading={splitting}>
                {autoTeam ? TEAM_COPY.sendAutoTeam : TEAM_COPY.sendSplit}
              </Button>
            </span>
          </Tooltip>
        ) : (
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!!prepare.figureIssue || !tasks || acceptOver || status.state === 'unknown'}
            loading={status.state === 'sending'}>
            {TEAM_COPY.start}
          </Button>
        )}
      </footer>
      {savingPreset && (
        <SaveTeamPresetDialog
          open={savingPreset}
          onClose={() => setSavingPreset(false)}
          buildInput={(name, description) =>
            rowsToPresetInput(rows, catalog, remembered, place, {
              name,
              description,
              splitWay: splitWay === 'manual' ? 'manual' : 'agent',
              leadHarnessId: summary.harnessId,
              acceptance,
              maxRunning,
              notesShared,
            })
          }
          refresh={refresh}
          onSaved={saved => {
            choosePresetId(saved.id)
            setActiveBlueprintId(undefined)
          }}
        />
      )}
    </form>
  )
}

// A session can stream and accept typing without ever opening the team editor. Once opened, keep
// the editor and its submission state across closes, including a still-unconfirmed team start.
function TeamContent(props: TeamEntryProps) {
  const open = useLayerOpen()
  const [visited, setVisited] = useState(false)
  if (open && !visited) setVisited(true)
  return visited ? <TeamPanel {...props} /> : null
}

/** Open the composer-width team panel on desktop/tablet, or bottom sheet on phone. */
export function TeamEntry(props: TeamEntryProps) {
  useLocale()
  return (
    <div className="codex-team-control">
      <Popover
        label={TEAM_COPY.team}
        size="xl"
        side="top"
        align="start"
        anchor={trigger => trigger.closest('.composer')?.querySelector<HTMLElement>('.composer-box') ?? trigger}
        trigger={trigger => (
          <Button {...trigger} variant="ghost" size="xs" className="codex-team-entry">
            <AgentsGlyph size={14} />
            <span className="codex-team-label">{TEAM_COPY.useTeam}</span>
          </Button>
        )}>
        <TeamContent {...props} />
      </Popover>
    </div>
  )
}
