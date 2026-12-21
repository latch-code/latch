import '../styles/lazy/teams.css'
import '../styles/lazy/team-rounds.css'
import { useState } from 'react'
import { waitKindOf, type TaskSummary, type TeamMember, type TeamSummary, type WaitKind } from '@latch-code/protocol'
import { BranchGlyph, Button, ChevronDownGlyph, ChevronRightGlyph, Count, Icon, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { TEAM_COPY, endWords, keptWords, memberWords } from '../teams/copy.ts'
import { endMark, memberAtWork, memberEnded, teamOpen } from '../teams/model.ts'
import { blockerOf, MemberDiffBadge, MemberState, MemberTile, waitWords } from '../teams/TeamGraph.tsx'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import type { agentWork } from './workbench.ts'

const COPY = defineCopy(
  {
    team: '团队',
    lead: '查看带队会话',
    unavailable: '上次状态',
    progress: (count: string) => `已结束 ${count}`,
    more: (n: number) => `查看另外 ${formatNumber(n)} 个已结束的团队`,
    limit: (n: number) => `等空位，同时最多运行 ${formatNumber(n)} 个成员`,
    review: '待审批',
    question: '待回答',
  },
  {
    team: 'Team',
    lead: 'Open lead chat',
    unavailable: 'Last known',
    progress: (count: string) => `${count} finished`,
    more: (n: number) => plural(n, { one: 'Show {n} more past team', other: 'Show {n} more past teams' }),
    limit: (n: number) => `Waiting for a slot. Up to ${formatNumber(n)} can run at once.`,
    review: 'Approval needed',
    question: 'Answer needed',
  },
)

type Props = { shell: ShellState; work: ReturnType<typeof agentWork>; frozen: boolean }

function MemberDetail({ team, member, waiting }: { team: TeamSummary; member: TeamMember; waiting: WaitKind | undefined }) {
  const wait = waitWords(
    member,
    team.members.filter(other => other.state !== 'done' || other.held),
  )
  const blocker = blockerOf(team, member)
  const stuck = member.state === 'running' && member.stuck
  const limit = team.maxRunning
  const previous = (member.after ?? []).flatMap(id => {
    const before = team.members.find(other => other.itemId === id)
    return before ? [before.name || before.title] : []
  })
  const reason =
    member.refusal
    || wait?.text
    || (blocker && `${TEAM_COPY.needsDecision} · ${blocker.text}`)
    || (stuck && `${TEAM_COPY.stuck} · ${stuck === 'failing' ? TEAM_COPY.stuckFailing : TEAM_COPY.stuckQuiet}`)
    || (member.state === 'queued' && limit && team.members.filter(other => memberAtWork(other.state)).length >= limit && COPY.limit(limit))
  return (
    <>
      <span className="agent-wb-row-meta">
        {member.name && member.title !== member.name && (
          <span>
            <VisibleText text={member.title} />
          </span>
        )}
        {!wait && previous.length > 0 && (
          <span>
            <VisibleText text={TEAM_COPY.afterRows(previous.join('、'))} />
          </span>
        )}
        {(waiting === 'question' || waiting === 'approval') && (
          <span className="agent-team-warn">{waiting === 'question' ? COPY.question : COPY.review}</span>
        )}
        {memberEnded(member.state) && <MemberDiffBadge diff={member.diff} />}
      </span>
      {reason ? (
        <span className="agent-team-detail" data-warn={wait?.hold || blocker || stuck || member.held ? '' : undefined}>
          <VisibleText text={reason} />
        </span>
      ) : memberEnded(member.state) && member.said ? (
        <span className="agent-team-detail">
          <VisibleText text={member.said} />
        </span>
      ) : null}
    </>
  )
}

function TeamCard({
  team,
  lead,
  tasks,
  shell,
  frozen,
}: {
  team: TeamSummary
  lead: TaskSummary
  tasks: ReadonlyMap<string, TaskSummary>
  shell: ShellState
  frozen: boolean
}) {
  const now = useMinuteClock()
  const [expanded, setExpanded] = useState<boolean | undefined>(shell.restoringTeam === team.id ? true : undefined)
  const live = teamOpen(team)
  const show = expanded ?? live
  const { mark, tone } = endMark(team)
  const ended = team.members.filter(member => memberEnded(member.state)).length
  const kept = team.state === 'kept' && keptWords(team.kept)
  return (
    <section className="agent-wb-card agent-team-card" data-agent-team={team.id}>
      <header className="agent-wb-card-head">
        <button type="button" className="agent-wb-row-main agent-team-toggle" aria-expanded={show} onClick={() => setExpanded(!show)}>
          <Icon icon={show ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
          <span className="agent-wb-row-text">
            <span className="agent-wb-row-title">
              <VisibleText text={team.goal || team.presetName || lead.title || COPY.team} />
            </span>
            <span className="agent-wb-row-meta">
              <StatusWord tone={frozen ? 'neutral' : tone}>{frozen && live ? COPY.unavailable : endWords(mark)}</StatusWord>
              {kept && <span>{kept}</span>}
              {team.round !== undefined && team.round > 1 && <span>{TEAM_COPY.round(team.round)}</span>}
              <span>{COPY.progress(TEAM_COPY.ended(ended, team.members.length))}</span>
              <time dateTime={team.updatedAt}>{whenWords(team.updatedAt, now)}</time>
            </span>
          </span>
        </button>
        <Button
          size="xs"
          variant="ghost"
          data-agent-session={lead.id}
          onClick={event => shell.openAgentSession(lead.id, event.currentTarget, live ? 'request' : 'session')}>
          {COPY.lead}
        </Button>
      </header>
      {show && (
        <ul className="work-overview-list">
          {team.members.map(member => {
            const task = member.sessionId ? tasks.get(member.sessionId) : undefined
            const current = task?.teamOf?.teamId === team.id && task.teamOf.leadSessionId === team.leadSessionId ? task : undefined
            const waiting =
              current && !frozen && memberAtWork(member.state)
                ? waitKindOf(current, { approval: shell.snapshot.approvals.some(row => row.sessionId === current.id) })
                : undefined
            const content = (
              <>
                <MemberTile harnessId={member.harnessId} harnesses={shell.catalog?.harnesses ?? []} />
                <span className="agent-wb-row-text">
                  <span className="agent-wb-row-title">
                    <VisibleText text={member.name || member.title} />
                  </span>
                  <MemberDetail team={team} member={member} waiting={waiting} />
                </span>
                {frozen ? (
                  <StatusWord>{live ? COPY.unavailable : memberWords(member.state, member.held)}</StatusWord>
                ) : (
                  <MemberState member={member} />
                )}
              </>
            )
            return (
              <li key={member.itemId} data-state={member.state}>
                {current ? (
                  <button
                    type="button"
                    className="agent-wb-row-main"
                    data-agent-session={current.id}
                    onClick={event => shell.openAgentSession(current.id, event.currentTarget, live && waiting ? 'request' : 'session')}>
                    {content}
                  </button>
                ) : (
                  <div className="agent-wb-row-main">{content}</div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

export function AgentTeams({ shell, work, frozen }: Props) {
  useLocale()
  const { teams, leads } = work
  // Open teams come first. Keep the originating row in reach when returning from an older team.
  const limit = teams.filter(teamOpen).length || 2
  const [all, setAll] = useState(() => teams.findIndex(team => team.id === shell.restoringTeam) >= limit)
  if (!teams.length) return null
  const tasks = new Map(shell.snapshot.tasks.map(task => [task.id, task]))
  return (
    <section aria-label={TEAM_COPY.team}>
      <header className="work-overview-group-heading">
        <Icon icon={BranchGlyph} size={16} />
        <h3>{TEAM_COPY.team}</h3>
        <Count value={teams.length} />
      </header>
      <div className="agent-wb-teams">
        {(all ? teams : teams.slice(0, limit)).map(team => (
          <TeamCard key={team.id} team={team} lead={leads.get(team.leadSessionId)!} shell={shell} frozen={frozen} tasks={tasks} />
        ))}
      </div>
      {teams.length > limit && (
        <Button variant="ghost" className="work-overview-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? AGENT_SPACE_COPY.collapse : COPY.more(teams.length - limit)}
        </Button>
      )}
    </section>
  )
}
