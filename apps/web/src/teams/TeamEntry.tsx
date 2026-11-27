import { useMemo, useState } from 'react'
import {
  canPropose,
  type HostCatalog,
  type PromptTemplate,
  type SessionCommand,
  type SessionSkill,
  type TaskSummary,
} from '@latch/protocol'
import { Button, InlineNotice, Popover, SegmentedControl, Tooltip, useLayerClose } from '@latch/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import type { PermissionView } from '../composer/permission.ts'
import { findHarness, harnessName, readChoice } from '../composerChoice.ts'
import { useLocale } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { TEAM_COPY } from './copy.ts'
import { autoPickHarnesses, memberChoice, memberStart, withPick } from './memberModel.ts'
import { acceptanceTooLong, codexTeamMessage, nextHarness, tasksOf, type TeamMode, type TeamSplitWay } from './model.ts'
import { draftKey, useTeamAcceptanceDraft, useTeamDraft, useTeamMode, useTeamSplitWay, useTeamStart } from './start.ts'
import { AcceptanceField, makeTeamRow, TeamMemberList } from './TeamMemberList.tsx'

/** State of the open session's input for `让带队 Agent 拆` (execution-side split turn, never stuffing text into the input). */
interface TeamPrepare {
  draft: string
  hasAttachments?: boolean | undefined
  open: boolean
  sendSplit: (acceptance?: string) => Promise<boolean>
}

/** One message to this session, through the input's own send (its checks, queue and receipts), leaving the input as it is. */
interface TeamSend {
  open: boolean
  go: (text: string) => Promise<boolean>
}

export interface TeamEntryProps {
  codexAvailable: boolean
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
  send: TeamSend
  onManageModels?: (() => void) | undefined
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
  send,
  onManageModels,
  computer,
  codexAvailable,
}: TeamEntryProps) {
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
  const [pickedWay, setWay] = useTeamSplitWay(key, 'manual')
  const splitWay: TeamSplitWay = splitSupported ? pickedWay : 'manual'

  const [pickedMode, setMode] = useTeamMode(key)
  const mode: TeamMode = codexAvailable ? pickedMode : 'sessions'
  const { status, start, forget } = useTeamStart(key, summary.id, refresh)
  const remembered = useMemo(() => readChoice(deviceId), [deviceId])
  const place = { projectId: summary.workspaceId, access }

  const [delivering, setDelivering] = useState(false)
  const [splitting, setSplitting] = useState(false)
  const locked = status.state === 'sending' || status.state === 'unknown' || delivering || splitting

  const tasks = tasksOf(rows, row => {
    const base = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
    return memberStart(catalog, base && withPick(catalog, base, row.pick))
  })
  const message = mode === 'codex' ? codexTeamMessage(rows) : undefined
  const acceptOver = acceptanceTooLong(acceptance)
  const slash = prepare.draft.trimStart().startsWith('/')
  const emptyComposer = !prepare.draft.trim() && !prepare.hasAttachments

  const go = async () => {
    if (status.state === 'sending' || acceptOver || (!tasks && status.state !== 'unknown')) return
    const goal = prepare.draft.trim()
    const team = await start({
      tasks: tasks ?? [],
      ...(goal ? { goal } : {}),
      ...(acceptance.trim() ? { acceptance: acceptance.trim() } : {}),
    })
    if (!team) return
    setRows(undefined)
    setAcceptance(undefined)
    close()
  }

  const deliverCodex = async () => {
    if (delivering || !message || message.tooLong || !send.open) return
    setDelivering(true)
    let sent = false
    try {
      sent = await send.go(message.text)
    } finally {
      setDelivering(false)
    }
    if (!sent) return
    setRows(undefined)
    close()
  }

  const deliverSplit = async () => {
    if (splitting || !prepare.open || slash || emptyComposer || acceptOver || !splitSupported) return
    setSplitting(true)
    let sent = false
    try {
      sent = await prepare.sendSplit(acceptance.trim() || undefined)
    } finally {
      setSplitting(false)
    }
    if (!sent) return
    setAcceptance(undefined)
    close()
  }

  const submit = () => {
    if (splitWay === 'agent') void deliverSplit()
    else if (mode === 'codex') void deliverCodex()
    else void go()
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
      : slash
        ? TEAM_COPY.slashInInput
        : emptyComposer
          ? TEAM_COPY.writeInComposerFirst
          : acceptOver
            ? TEAM_COPY.acceptanceTooLong
            : undefined

  return (
    <form
      className="team-panel"
      data-mode={mode}
      data-way={splitWay}
      onSubmit={event => {
        event.preventDefault()
        submit()
      }}>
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
              ]}
              onValueChange={next => {
                if (next === 'agent' && !splitSupported) return
                setWay(next)
              }}
            />
          </span>
        </Tooltip>
      </header>

      <AcceptanceField value={acceptance} onChange={setAcceptance} disabled={locked} completion={completionScope} onSubmitKey={submit} />

      {splitWay === 'manual' && (
        <>
          {codexAvailable && (
            <div className="team-panel-head">
              <SegmentedControl<TeamMode>
                size="sm"
                label={TEAM_COPY.modes}
                value={mode}
                disabled={locked}
                options={[
                  { value: 'sessions', label: TEAM_COPY.sessionsMode, title: TEAM_COPY.sessionsModeHint },
                  { value: 'codex', label: TEAM_COPY.codexMode, title: TEAM_COPY.codexModeHint },
                ]}
                onValueChange={setMode}
              />
            </div>
          )}
          <TeamMemberList
            rows={rows}
            onRows={next => setRows(next)}
            catalog={catalog}
            deviceId={deviceId}
            projectId={summary.workspaceId}
            leadHarnessId={summary.harnessId}
            access={access}
            mode={mode}
            codexMessage={message}
            locked={locked}
            refresh={refresh}
            onManageModels={onManageModels}
            computer={computer}
            completion={completionScope}
            onSubmitKey={submit}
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

      <footer className="team-panel-foot">
        {splitWay === 'manual' ? (
          <span className="team-panel-split-hint" />
        ) : (
          <span className="team-panel-split-hint">
            {emptyComposer ? TEAM_COPY.writeInComposerFirst : <VisibleText text={prepare.draft.trim()} />}
          </span>
        )}
        {splitWay === 'agent' ? (
          <Tooltip content={splitBlockReason} describe={splitBlockReason !== undefined}>
            <span>
              <Button
                size="sm"
                variant="primary"
                type="submit"
                disabled={!prepare.open || splitBlockReason !== undefined || locked}
                loading={splitting}>
                {TEAM_COPY.sendSplit}
              </Button>
            </span>
          </Tooltip>
        ) : mode === 'codex' ? (
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!message || message.tooLong || !send.open || status.state === 'unknown'}
            loading={delivering}>
            {TEAM_COPY.start}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            type="submit"
            disabled={!tasks || acceptOver || status.state === 'unknown'}
            loading={status.state === 'sending'}>
            {TEAM_COPY.start}
          </Button>
        )}
      </footer>
    </form>
  )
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
        <TeamPanel {...props} />
      </Popover>
    </div>
  )
}
