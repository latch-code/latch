import { useState } from 'react'
import type { HarnessInfo } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Count, Icon, Skeleton, StatusWord } from '@latch-code/ui'
import { SUBAGENT_STATUS } from '../components/SubagentRow.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { subagentTicker } from '../conversation.ts'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { memberWords } from '../teams/copy.ts'
import { MEMBER_TONE } from '../teams/model.ts'
import { MemberTile } from '../teams/teamPrimitives.tsx'
import { agentState, type OverviewAgent } from './overviewAgents.ts'

const COPY = defineCopy(
  {
    members: '团队成员',
    children: '子 Agent',
    parent: (name: string) => `由 ${name} 派出`,
    lastSeen: (status: string) => `上次：${status}`,
    more: (n: number) => `显示其余 ${formatNumber(n)} 个`,
    less: '收起列表',
    stopping: '正在停止…',
    unreported: '未报告状态',
    active: (count: number) => `${formatNumber(count)} 个运行中`,
    waiting: (count: number) => `${formatNumber(count)} 个在等你`,
  },
  {
    members: 'Team members',
    children: 'Subagents',
    parent: (name: string) => `Started by ${name}`,
    lastSeen: (status: string) => `Last seen: ${status}`,
    more: (n: number) => `Show ${formatNumber(n)} more`,
    less: 'Show fewer',
    stopping: 'Stopping…',
    unreported: 'No status reported',
    active: (count: number) => `${formatNumber(count)} running`,
    waiting: (count: number) => plural(count, { one: '{n} is waiting for you', other: '{n} are waiting for you' }),
  },
)

interface AgentActions {
  openSession: (id: string) => void
  inspect: (id: string, opener?: HTMLElement) => void
}

function AgentRow({
  row,
  harnesses,
  connected,
  actions,
}: {
  row: OverviewAgent
  harnesses: readonly HarnessInfo[]
  connected: boolean
  actions: AgentActions
}) {
  const sessionId = row.kind === 'session' ? row.member.sessionId : undefined
  const name = row.kind === 'session' ? row.member.name || row.member.title : row.agent.title
  const subtitle =
    row.kind === 'session'
      ? row.member.refusal || (row.member.title !== name ? row.member.title : row.member.said)
      : subagentTicker(row.agent, row.approval) || row.agent.description || (row.parent ? COPY.parent(row.parent) : undefined)
  const state = agentState(row)
  const status =
    row.kind === 'session'
      ? { tone: MEMBER_TONE[row.member.state], words: memberWords(row.member.state) }
      : state === 'stopping'
        ? { tone: 'neutral' as const, words: COPY.stopping }
        : row.approval || row.agent.status
          ? SUBAGENT_STATUS[row.approval ? 'waiting' : row.agent.status!]
          : { tone: 'neutral' as const, words: COPY.unreported }
  const stale = !connected && (status.tone === 'running' || status.tone === 'waiting' || state === 'stopping')
  const body = (
    <>
      {row.kind === 'session' ? <MemberTile harnessId={row.member.harnessId} harnesses={harnesses} /> : <KindGlyph kind="agent" />}
      <span className="overview-agent-name">
        <VisibleText text={name} />
      </span>
      <StatusWord tone={stale ? 'neutral' : status.tone}>{stale ? COPY.lastSeen(status.words) : status.words}</StatusWord>
      {(row.kind === 'subagent' || sessionId) && <Icon className="overview-agent-chevron" icon={ChevronRightGlyph} size={12} />}
      {subtitle && (
        <span className="overview-agent-task">
          <VisibleText text={subtitle} />
        </span>
      )}
    </>
  )
  return (
    <li className="overview-agent">
      {row.kind === 'session' && !sessionId ? (
        <div className="overview-agent-line">{body}</div>
      ) : (
        <button
          type="button"
          className="overview-agent-line"
          onClick={event => (sessionId ? actions.openSession(sessionId) : actions.inspect(row.id, event.currentTarget))}>
          {body}
        </button>
      )}
    </li>
  )
}

/** How many agents stand there before the rest is asked for. */
export const AGENT_PREVIEW_ROWS = 4

export function OverviewAgentSection({
  team,
  rows,
  unread = 0,
  onShowAll,
  harnesses,
  connected,
  actions,
}: {
  team?: boolean
  rows: readonly OverviewAgent[]
  /** Agents of older turns not read yet: counted, and their rows' places kept, so nothing below moves as they come. */
  unread?: number
  onShowAll?: () => void
  harnesses: readonly HarnessInfo[]
  connected: boolean
  actions: AgentActions
}) {
  const [open, setOpen] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const total = rows.length + unread
  if (total === 0) return null
  const waiting = rows.filter(row => agentState(row) === 'waiting').length
  const active = rows.filter(row => ['starting', 'running'].includes(agentState(row) ?? '')).length
  const activity = waiting ? COPY.waiting(waiting) : active ? COPY.active(active) : undefined
  const title = team ? COPY.members : COPY.children
  return (
    <section className="session-overview-section overview-agents" aria-label={title}>
      <h3>
        <button type="button" className="overview-agents-heading" aria-expanded={open} onClick={() => setOpen(!open)}>
          {title}
          <Count value={total} />
          <span className="overview-agents-activity">{connected && activity}</span>
          <Icon icon={ChevronRightGlyph} size={12} />
        </button>
      </h3>
      {open && (
        <>
          <ul>
            {(showAll ? rows : rows.slice(0, AGENT_PREVIEW_ROWS)).map(row => (
              <AgentRow key={row.id} row={row} connected={connected} harnesses={harnesses} actions={actions} />
            ))}
            {Array.from({ length: Math.min(AGENT_PREVIEW_ROWS, total) - rows.length }, (_, index) => (
              <li key={index} className="overview-agent" aria-hidden="true">
                <div className="overview-agent-line">
                  <Skeleton width={14} height={14} />
                  <span className="overview-agent-name">{'\u00A0'}</span>
                  <span className="overview-agent-task">{'\u00A0'}</span>
                </div>
              </li>
            ))}
          </ul>
          {total > AGENT_PREVIEW_ROWS && (
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={showAll}
              onClick={() => {
                if (!showAll) onShowAll?.()
                setShowAll(!showAll)
              }}>
              {showAll ? COPY.less : COPY.more(total - AGENT_PREVIEW_ROWS)}
            </Button>
          )}
        </>
      )}
    </section>
  )
}
