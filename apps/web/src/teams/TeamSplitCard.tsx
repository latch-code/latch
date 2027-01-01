import { useEffect, useMemo, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import {
  escapeSecurityText,
  type TaskDetail,
  type TeamPreset,
  type WorkProposal,
  type WorkProposalAnswer,
  type WorkProposalEntryEdit,
} from '@latch-code/protocol'
import { Button, InlineNotice, Loading } from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { listedAgents } from '../agents/model.ts'
import type { ProposalWrites, TodoProposal } from '../board/proposals.ts'
import { ExternalMark } from '../board/WorkBoardProposalCard.tsx'
import { ItemWriteLine } from '../board/WriteLine.tsx'
import { readChoice } from '../composerChoice.ts'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { computerName } from '../core/securityCopy.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { TEAM_COPY } from './copy.ts'
import { autoPickHarnesses, memberChoice, memberStart, withPick } from './memberModel.ts'
import { acceptanceTooLong, afterOf, nextHarness, proposalStart, rowTooLong, taskOf, type TeamRow } from './model.ts'
import { draftKey, useSplitDraft, useTeamAcceptanceDraft, useTeamStart } from './start.ts'
import { AcceptanceField, TeamMemberList } from './TeamMemberList.tsx'
import { SaveTeamPresetDialog, TeamPresetBar } from './TeamPresetBar.tsx'
import { applyPresetToProposalRows, rowsToPresetInput } from './presets.ts'

/**
 * Inline editable Split Card (`分工卡`, §3.1 & §3.3): rendered right below the turn where a Lead Agent called
 * `propose_todos`, using the exact same `TeamMemberList` as manual splitting so the person can edit prompts, Harnesses,
 * models, permissions, add/remove items, adjust `验收要求`, and press `开始`.
 */
export function TeamSplitCard({
  proposal,
  detail,
  writes,
  shell,
}: {
  proposal: TodoProposal
  detail: TaskDetail
  writes: ProposalWrites
  shell: ShellState
}) {
  const api = useApi()
  const catalog = shell.catalog
  const [read, setRead] = useState<WorkProposal | null>(null)
  const [maxRunning, setMaxRunning] = useState<number>()
  const [notesShared, setNotesShared] = useState<boolean>()
  const [selectedPresetId, setSelectedPresetId] = useState<string | undefined>(proposal.teamPresetId)
  const [savingPreset, setSavingPreset] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useMounted()

  const deviceId = shell.snapshot.device.id
  const key = draftKey(deviceId, `split:${proposal.id}`)
  const [rows, setRows, fillRows] = useSplitDraft(key)
  const [acceptance, setAcceptance] = useTeamAcceptanceDraft(key, proposal.acceptance ?? '')
  const teamStart = useTeamStart(key, detail.summary.id, shell.refresh)
  const remembered = useMemo(() => readChoice(api, deviceId), [api, deviceId])
  const ready = useMemo(() => (catalog ? autoPickHarnesses(catalog) : []), [catalog])

  const [reread, setReread] = useState(0)
  const startRefusal = teamStart.status.state === 'refused' ? teamStart.status.code : undefined
  useEffect(() => {
    if (startRefusal === 'proposal-changed') setReread(count => count + 1)
  }, [startRefusal])

  // Read again when the proposal changes, not when a Harness does: the person may be in the middle of a row.
  const loaded = catalog !== undefined
  useEffect(() => {
    let live = true
    api<WorkProposalAnswer>(`work/proposals/${encodeURIComponent(proposal.id)}`)
      .then(({ proposal: full }) => {
        if (!live) return
        setRead(full)
        if (full.acceptance && !acceptance) setAcceptance(full.acceptance)
        const pending = (full.entries ?? []).filter(entry => entry.state === 'pending')
        const built: TeamRow[] = []
        for (const entry of pending) {
          const suggested = entry.harnessId && ready.some(h => h.id === entry.harnessId) ? entry.harnessId : undefined
          const harnessId = suggested ?? nextHarness(built, ready, detail.summary.harnessId) ?? detail.summary.harnessId
          built.push({
            id: `${proposal.id}-${entry.index}`,
            text: entry.prompt,
            harnessId,
            ...(entry.name ? { name: entry.name } : {}),
            ...(entry.owns?.length ? { owns: entry.owns.join(' ') } : {}),
            proposalEntry: {
              index: entry.index,
              read: { title: entry.title, prompt: entry.prompt, ...(entry.owns ? { owns: entry.owns } : {}) },
            },
          })
        }
        // Whom the agent said each waits for, by name: the rows of those names, where exactly one has it.
        for (const [at, entry] of pending.entries()) {
          const after = (entry.after ?? []).flatMap(name => {
            const named = built.filter(row => row.name === name)
            return named.length === 1 && named[0] !== built[at] ? [named[0]!.id] : []
          })
          if (after.length) built[at] = { ...built[at]!, after }
        }
        const initialPreset =
          (full.teamPresetId ?? proposal.teamPresetId)
            ? shell.snapshot.teamPresets?.find(item => item.id === (full.teamPresetId ?? proposal.teamPresetId))
            : undefined
        if (initialPreset) {
          setSelectedPresetId(initialPreset.id)
          if (initialPreset.acceptance && !full.acceptance && !acceptance) setAcceptance(initialPreset.acceptance)
          if (initialPreset.maxRunning) setMaxRunning(initialPreset.maxRunning)
          if (initialPreset.notesShared) setNotesShared(true)
        }
        fillRows(
          initialPreset && catalog
            ? applyPresetToProposalRows(
                built,
                initialPreset,
                catalog,
                remembered,
                { projectId: detail.summary.workspaceId, access: shell.access },
                shell.access.scopes,
              )
            : built,
        )
      })
      .catch((cause: unknown) => {
        if (live) setError(errorMessage(cause))
      })
    return () => {
      live = false
    }
  }, [api, proposal.id, proposal.revision, detail.summary.harnessId, loaded, reread])

  if (!catalog) return null
  const write = writes.states.get(proposal.id)
  const unknown = write?.state === 'unknown'
  const starting = teamStart.status.state === 'sending'
  const startUnknown = teamStart.status.state === 'unknown'
  const locked = busy || unknown || starting || startUnknown
  const acceptOver = acceptanceTooLong(acceptance)

  const place = { projectId: detail.summary.workspaceId, access: shell.access }
  const startChoicesOf = (row: TeamRow) => {
    const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
    return memberStart(catalog, base && withPick(catalog, base, row.pick))
  }

  // If the user kept only original proposal entries (without adding brand-new rows), we can accept+start the proposal
  // atomically; if they added extra rows beyond what the agent proposed, we start the edited list as `tasks` and dismiss the proposal.
  const hasAddedRows = rows.some(row => !row.proposalEntry)
  const parsedRows = rows.flatMap(row => {
    const task = taskOf(row)
    return task ? [{ row, task, choices: startChoicesOf(row) }] : []
  })
  const kept = parsedRows.map(item => item.row)
  const canStart =
    read !== null
    && parsedRows.length > 0
    && parsedRows.length <= 8
    && !acceptOver
    && !rows.some(rowTooLong)
    && parsedRows.every(item => Boolean(item.task.harnessId))

  const startTeam = async () => {
    if (!read || locked || (!canStart && !startUnknown)) return
    setError('')
    const trimmedAcceptance = acceptance.trim() || undefined
    if (!hasAddedRows) {
      const started = await teamStart.start({
        proposal: proposalStart(
          read,
          parsedRows.map(({ row, task, choices }) => ({
            index: row.proposalEntry!.index,
            title: task.title,
            prompt: task.prompt,
            harnessId: task.harnessId,
            ...(task.name ? { name: task.name } : {}),
            ...(task.roleId ? { roleId: task.roleId } : {}),
            ...(task.roleDuty ? { roleDuty: task.roleDuty } : {}),
            owns: task.owns ?? [],
            // By the proposal's own indexes: the Host never has to match the agent's names.
            after: (afterOf(row, kept) ?? []).map(position => kept[position]!.proposalEntry!.index),
            ...choices,
            read: row.proposalEntry!.read,
          })),
        ),
        ...(trimmedAcceptance ? { acceptance: trimmedAcceptance } : {}),
        ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
        ...(notesShared ? { notesShared: true } : {}),
        ...(maxRunning ? { maxRunning } : {}),
      })
      if (started) setAcceptance(undefined)
      return
    }
    const started = await teamStart.start({
      tasks: parsedRows.map(({ row, task, choices }) => {
        const after = afterOf(row, kept)
        return { ...task, ...(after ? { after } : {}), ...choices }
      }),
      ...(read.goal ? { goal: read.goal } : {}),
      ...(trimmedAcceptance ? { acceptance: trimmedAcceptance } : {}),
      ...(selectedPresetId ? { presetId: selectedPresetId } : {}),
      ...(notesShared ? { notesShared: true } : {}),
      ...(maxRunning ? { maxRunning } : {}),
    })
    if (started) {
      setAcceptance(undefined)
      void writes.dismiss(read).catch(() => {})
    }
  }

  const keepTodosOrDismiss = async (action: 'accept' | 'dismiss') => {
    if (!read || locked) return
    setBusy(true)
    setError('')
    const edits: WorkProposalEntryEdit[] = parsedRows
      .filter(item => item.row.proposalEntry !== undefined)
      .map(({ row, task }) => {
        const entry: WorkProposalEntryEdit = { index: row.proposalEntry!.index }
        if (task.title !== row.proposalEntry!.read.title) entry.title = task.title
        if (task.prompt !== row.proposalEntry!.read.prompt) entry.prompt = task.prompt
        return entry
      })
    const result = action === 'accept' ? await writes.accept(read, edits) : await writes.dismiss(read)
    if (!mounted.current) return
    if (!result.ok && !result.unknown) {
      writes.forget(read.id)
      setError(result.reason ?? '')
    }
    setBusy(false)
  }

  const computer = shell.access.local ? undefined : computerName(shell.snapshot.hostName)
  const completionScope = {
    sessionId: detail.summary.id,
    workspaceId: detail.summary.workspaceId,
    dataScope: shell.snapshot.device.dataScope,
    commands: detail.commands,
    skills: detail.skills,
    skillsTruncated: detail.skillsTruncated,
    deviceId,
  }

  const applyPickedPreset = (preset: TeamPreset | undefined) => {
    setSelectedPresetId(preset?.id)
    if (!preset) {
      setNotesShared(undefined)
      return
    }
    if (preset.acceptance && !acceptance.trim()) setAcceptance(preset.acceptance)
    setMaxRunning(preset.maxRunning)
    setNotesShared(preset.notesShared)
    setRows(applyPresetToProposalRows(rows, preset, catalog, remembered, place, shell.access.scopes))
  }

  return (
    <section className="team-split-card" data-work-proposal={proposal.id} aria-label={TEAM_COPY.splitCardHeading}>
      <header className="team-split-card-head">
        <AgentsGlyph size={14} />
        <span className="team-split-card-title">{escapeSecurityText(proposal.goal || TEAM_COPY.splitCardHeading)}</span>
        {proposal.external && <ExternalMark />}
      </header>
      {catalog.features?.teamPresets && (
        <TeamPresetBar
          presets={shell.snapshot.teamPresets}
          selectedId={selectedPresetId}
          locked={locked}
          canSave={rows.length > 0 && shell.access.scopes.has('run')}
          onSelectPreset={applyPickedPreset}
          onSaveCurrent={() => setSavingPreset(true)}
          onManage={() => shell.openSettings('teams')}
        />
      )}
      {savingPreset && (
        <SaveTeamPresetDialog
          open={savingPreset}
          onClose={() => setSavingPreset(false)}
          initialName={proposal.goal ?? ''}
          buildInput={(name, description) =>
            rowsToPresetInput(rows, catalog, remembered, place, {
              name,
              description,
              splitWay: 'agent',
              leadHarnessId: detail.summary.harnessId,
              acceptance,
              maxRunning,
              notesShared,
            })
          }
          refresh={shell.refresh}
          onSaved={saved => setSelectedPresetId(saved.id)}
        />
      )}
      {read === null && !error ? (
        <Loading label={TEAM_COPY.reading} />
      ) : (
        <>
          <AcceptanceField
            value={acceptance}
            onChange={setAcceptance}
            disabled={locked}
            completion={completionScope}
            onSubmitKey={() => void startTeam()}
          />
          <TeamMemberList
            rows={rows}
            onRows={setRows}
            catalog={catalog}
            deviceId={deviceId}
            projectId={detail.summary.workspaceId}
            leadHarnessId={detail.summary.harnessId}
            access={shell.access}
            locked={locked}
            refresh={shell.refresh}
            onManageModels={shell.manageProviders}
            computer={computer}
            completion={completionScope}
            onSubmitKey={() => void startTeam()}
            maxRunning={{ value: maxRunning, onChange: setMaxRunning }}
            presetMode={Boolean(selectedPresetId)}
            personalAgents={listedAgents(shell.snapshot)}
          />
        </>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {teamStart.status.state === 'refused' && <InlineNotice tone="error">{teamStart.status.reason}</InlineNotice>}
      {teamStart.status.state === 'unknown' && (
        <InlineNotice
          tone="warn"
          action={
            <>
              <Button size="xs" variant="ghost" onClick={teamStart.forget}>
                {TEAM_COPY.giveUp}
              </Button>
              <Button size="xs" variant="outline" onClick={() => void startTeam()}>
                {TEAM_COPY.retry}
              </Button>
            </>
          }>
          {teamStart.status.reason || TEAM_COPY.unanswered}
        </InlineNotice>
      )}
      {unknown && (
        <ItemWriteLine
          state={write}
          onRetry={() => {
            setBusy(true)
            void writes.retry(proposal.id).finally(() => {
              if (mounted.current) setBusy(false)
            })
          }}
          onDismiss={() => writes.forget(proposal.id)}
        />
      )}
      <footer className="team-split-card-foot">
        <div className="team-split-card-secondary">
          <Button size="xs" variant="ghost" disabled={locked || read === null} onClick={() => void keepTodosOrDismiss('dismiss')}>
            {TEAM_COPY.dismissSplit}
          </Button>
          {!hasAddedRows && (
            <Button
              size="xs"
              variant="ghost"
              disabled={locked || read === null || parsedRows.length === 0}
              loading={busy}
              onClick={() => void keepTodosOrDismiss('accept')}>
              {TEAM_COPY.keepAsTodos}
            </Button>
          )}
        </div>
        <Button size="sm" variant="primary" disabled={!canStart || locked} loading={starting} onClick={() => void startTeam()}>
          {TEAM_COPY.start}
        </Button>
      </footer>
    </section>
  )
}
