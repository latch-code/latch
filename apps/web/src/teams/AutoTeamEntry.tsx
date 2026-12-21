import type { CustomAgentSummary } from '@latch-code/protocol'
import { useState } from 'react'
import { ensureTeamStyles } from './loadTeamStyles.ts'
import { Button, InlineNotice, Popover, useLayerClose, useLayerOpen } from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLocale } from '../core/i18n.ts'
import { AutoTeamEdits } from './AutoTeamEdits.tsx'
import { TEAM_COPY } from './copy.ts'
import { acceptanceTooLong, autoTeamTooLong } from './model.ts'
import { AcceptanceField, type TeamCompletionScope } from './TeamMemberList.tsx'
import { TeamSpecialists } from './TeamSpecialists.tsx'

export interface AutoTeamSelection {
  acceptance?: string
  autoTeamAgents?: string[]
  autoTeamEdits?: true
}

interface AutoTeamEntryProps {
  draft: string
  open: boolean
  projectReady: boolean
  editsOffered: boolean
  hasOutsideContent: boolean
  completion: TeamCompletionScope
  specialists: readonly CustomAgentSummary[]
  onSend: (selection: AutoTeamSelection) => Promise<boolean>
}

function AutoTeamPanel({
  draft,
  open,
  projectReady,
  editsOffered,
  hasOutsideContent,
  completion,
  specialists,
  onSend,
}: AutoTeamEntryProps) {
  const close = useLayerClose()
  const [acceptance, setAcceptance] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [edits, setEdits] = useState(false)
  const [sending, setSending] = useState(false)
  const reason = !projectReady
    ? TEAM_COPY.autoTeamProject
    : hasOutsideContent
      ? TEAM_COPY.autoTeamTextOnly
      : draft.trimStart().startsWith('/')
        ? TEAM_COPY.slashInInput
        : !draft.trim()
          ? TEAM_COPY.writeInComposerFirst
          : autoTeamTooLong(draft)
            ? TEAM_COPY.tooLong
            : acceptanceTooLong(acceptance)
              ? TEAM_COPY.acceptanceTooLong
              : undefined
  const submit = async () => {
    if (!open || sending || reason) return
    setSending(true)
    const current = picked.filter(id => specialists.some(agent => agent.id === id))
    try {
      if (
        await onSend({
          ...(acceptance.trim() ? { acceptance: acceptance.trim() } : {}),
          ...(current.length ? { autoTeamAgents: current } : {}),
          ...(editsOffered && edits ? { autoTeamEdits: true } : {}),
        })
      )
        close()
    } finally {
      setSending(false)
    }
  }
  return (
    <form
      className="team-panel"
      onSubmit={event => {
        event.preventDefault()
        void submit()
      }}>
      {draft.trim() && (
        <div className="team-auto-task" role="group" aria-label={TEAM_COPY.leadTaskLabel}>
          <VisibleText text={draft.trim()} />
        </div>
      )}
      <p className="team-consent">{TEAM_COPY.autoTeamConsent}</p>
      <AcceptanceField value={acceptance} onChange={setAcceptance} disabled={sending} completion={completion} />
      {editsOffered && <AutoTeamEdits checked={edits} locked={sending || !open} onChange={setEdits} />}
      <TeamSpecialists agents={specialists} picked={picked} locked={sending} onChange={setPicked} />
      {reason && <InlineNotice tone="neutral">{reason}</InlineNotice>}
      <footer className="team-panel-foot team-auto-foot">
        <Button size="sm" variant="primary" type="submit" disabled={!open || !!reason} loading={sending}>
          {TEAM_COPY.sendAutoTeam}
        </Button>
      </footer>
    </form>
  )
}

function AutoTeamContent(props: AutoTeamEntryProps) {
  return useLayerOpen() ? <AutoTeamPanel {...props} /> : null
}

export function AutoTeamEntry(props: AutoTeamEntryProps) {
  useLocale()
  return (
    <div className="codex-team-control" onPointerEnter={ensureTeamStyles} onFocus={ensureTeamStyles}>
      <Popover
        label={TEAM_COPY.useAutoTeam}
        size="md"
        side="top"
        align="start"
        anchor={trigger => trigger.closest('.composer')?.querySelector<HTMLElement>('.composer-box') ?? trigger}
        trigger={trigger => (
          <Button {...trigger} variant="ghost" size="xs" className="codex-team-entry" aria-label={TEAM_COPY.useAutoTeam}>
            <AgentsGlyph size={14} />
            <span className="codex-team-label">{TEAM_COPY.autoSplit}</span>
          </Button>
        )}>
        <AutoTeamContent {...props} />
      </Popover>
    </div>
  )
}
