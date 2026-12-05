import { useId, useMemo, useState, type ReactNode } from 'react'

import type { TaskSummary } from '@latch-code/protocol'
import {
  Button,
  Count,
  ChevronRightGlyph,
  Hint,
  Icon,
  MessageGlyph,
  OverviewGlyph,
  PlusGlyph,
  RunningGlyph,
  ScheduleGlyph,
  Skeleton,
  StatusWord,
  WaitingGlyph,
} from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { DelegatedAttention, delegatedAttention } from './DelegatedAttention.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { agentOpening } from './AgentChat.tsx'
import { AgentsSpaceList, shellRoster } from './AgentsSpaceList.tsx'
import { readsAgents, RUN_WORDS } from './model.ts'
import { isPersonalChat, personalChat, topicOwner } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { LockedAgents } from './parts.tsx'
import { addressable, agentsOverview, defaultAddressee, OVERVIEW_ROWS, rowFor, type RosterRow } from './roster.ts'
import { scheduleOverview, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY as COPY } from './spaceCopy.ts'

/** A topic's row is signed by its helper: the face and the name, never a project, Harness or model. */
const personOf = (rows: readonly RosterRow[], task: TaskSummary) => {
  const row = rowFor(rows, task)
  return { name: row?.name ?? 'Agent', avatar: row?.avatar ?? ('unknown' as const) }
}

/** 「还有 N 件」 under a group that holds more than it shows. */
function More({ total, open, onToggle }: { total: number; open: boolean; onToggle: () => void }) {
  if (total <= OVERVIEW_ROWS) return null
  return (
    <Button variant="ghost" className="work-overview-more" aria-expanded={open} onClick={onToggle}>
      {open ? COPY.collapse : COPY.more(total - OVERVIEW_ROWS)}
    </Button>
  )
}

function WorkRow({
  title,
  agent,
  at,
  now,
  action,
  status,
  link,
}: {
  title: string
  agent: RosterRow | undefined
  at: string
  now: number
  action?: () => void
  status?: ReactNode
  link?: string
}) {
  const content = (
    <>
      <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={22} />
      <span className="agents-home-schedule-text">
        <span className="work-overview-row-title">
          <VisibleText text={title} />
        </span>
        <span className="work-overview-row-context">
          {agent && (
            <span>
              <VisibleText text={agent.name} />
            </span>
          )}
          {agent?.workComputer && <span>{COPY.workComputer}</span>}
          <time dateTime={at}>{whenWords(at, now)}</time>
        </span>
      </span>
      {status}
      {link && (
        <span className="agents-home-link">
          {link}
          <Icon icon={ChevronRightGlyph} size={14} />
        </span>
      )}
    </>
  )
  return action ? (
    <Button variant="ghost" className="agents-home-schedule-row" onClick={action}>
      {content}
    </Button>
  ) : (
    <div className="agents-home-schedule-row">{content}</div>
  )
}

/** Only the Host's current chat can be resumed. A recent scheduled run or retired chat has its own destination. */
export function agentsHomeData({ snapshot, stopping }: Pick<ShellState, 'snapshot' | 'stopping'>) {
  const delegated = delegatedAttention(snapshot, stopping)
  const { attention, running } = agentsOverview(snapshot.tasks, stopping, delegated)
  const { results, upcoming } = scheduleOverview(snapshot.automations, attention)
  const recent = snapshot.tasks
    .filter(task => !task.archived && !task.automationId && isPersonalChat(snapshot, task))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))[0]
  return { attention, delegated, running, results, upcoming, recent }
}

/** A Host with no Agents: the one way on is to create one. */
export function NoAgents({ shell }: { shell: Pick<ShellState, 'access' | 'connection' | 'openMyAgent'> }) {
  const canCreate = shell.access.scopes.has('run')
  const title = useId()
  return (
    <section className="agents-first-task" aria-labelledby={title} data-empty="agents">
      <AgentAvatar avatar="unknown" size={40} />
      <h2 id={title}>{COPY.noAgents}</h2>
      {canCreate ? (
        <Button
          variant="primary"
          icon={PlusGlyph}
          disabled={shell.connection === 'offline'}
          onClick={() => {
            shell.openMyAgent({ id: 'new' })
          }}>
          {COPY.newAgent}
        </Button>
      ) : (
        <div className="agents-first-state">{COPY.viewOnly}</div>
      )}
    </section>
  )
}

/**
 * The space before anything has happened: the Agent the input would address and what it can be handed here. A starter
 * fills its draft and opens the chat; nothing is sent until the person sends it.
 */
function FirstTask({ shell, row }: { shell: ShellState; row: RosterRow }) {
  const { snapshot, access, connection } = shell
  const owner = row.id
  const chat = personalChat(snapshot, owner)
  const canRun = access.scopes.has('run')
  const online = connection === 'connected'
  const pending = shell.delegation.pending?.customAgentId === owner
  const canAddress = chat?.state === 'ready' || pending || (online && canRun && chat?.state === 'empty' && !row.unavailable)
  const blocked = !pending && chat?.state === 'empty' && row.unavailable
  const starters = canAddress && canRun && online && chat?.state !== 'starting' && !pending ? agentOpening(shell, owner) : []
  const repair = shell.owner && online ? () => shell.openSettings('engines') : undefined
  let state: ReactNode = null
  if (!canRun) state = COPY.viewOnly
  else if (blocked) state = <Hint label={COPY.cannotStart}>{blocked}</Hint>
  else if (shell.catalog && !shell.catalog.features?.singleAgentChat) state = COPY.updateChat
  else if (!chat || chat.state === 'starting') state = COPY.confirming
  return (
    <section className="agents-first-task" aria-labelledby="agents-first-title">
      <AgentAvatar avatar={row.avatar} size={40} />
      <h2 id="agents-first-title">
        <VisibleText text={row.name} />
      </h2>
      {state && <div className="agents-first-state">{state}</div>}
      {starters.length > 0 && (
        <div className="agents-first-starters" role="group" aria-label={COPY.starters}>
          {starters.map(action => (
            <Button
              key={action.id}
              size="sm"
              className="agent-opening-action"
              data-starter={action.id}
              disabled={shell.delegation.sending}
              onClick={() => {
                shell.fillAgentDraft(owner, action.text)
              }}>
              {action.label}
            </Button>
          ))}
        </div>
      )}
      {canAddress && (
        <Button
          variant={starters.length ? 'ghost' : 'primary'}
          icon={MessageGlyph}
          onClick={() => {
            if (chat?.state === 'empty' && !pending) askDelegateFocus()
            shell.openMyAgent({ id: owner })
          }}>
          {COPY.startChat}
        </Button>
      )}
      {blocked && canRun && repair && <Button onClick={repair}>{COPY.configureHarness}</Button>}
    </section>
  )
}

/** Decisions come first, then a way back to the work represented by the snapshot. */
export function AgentsHome({ shell, compact = false }: { shell: ShellState; compact?: boolean }) {
  const { snapshot, now } = shell
  const { attention, delegated, running, results, upcoming, recent } = useMemo(
    () => agentsHomeData({ snapshot, stopping: shell.stopping }),
    [snapshot, shell.stopping],
  )
  const frozen = useLastConfirmed(shell.connection, snapshot)
  const locked = !readsAgents(snapshot)
  const rows = locked ? [] : shellRoster(shell)
  const [opened, setOpened] = useState<string>()
  const [expanded, setExpanded] = useState(false)
  const [allRunning, setAllRunning] = useState(false)
  if (locked)
    return (
      <div className="workbench-home agents-home">
        <LockedAgents />
      </div>
    )
  const firstId = defaultAddressee(rows)
  const first = rows.find(row => row.id === firstId)
  const activeDecision = attention.some(task => task.id === opened) ? opened : attention.find(task => !delegated.has(task.id))?.id
  const agentOf = (automation: { customAgentId?: string }) => rows.find(row => row.id === automation.customAgentId)
  return (
    <div className={compact ? 'agents-home agents-home-compact' : 'workbench-home agents-home'}>
      <div className="agents-home-content">
        {!compact && <ConnectionBanners shell={shell} />}
        {attention.length > 0 && (
          <section className="work-overview work-overview-group agents-home-waiting" data-group="attention" aria-label={COPY.needsYou}>
            <header className="work-overview-group-heading">
              <Icon icon={WaitingGlyph} size={16} />
              <h3>{COPY.needsYou}</h3>
              <Count value={attention.length} />
            </header>
            <ul className="work-overview-list">
              {(expanded ? attention : attention.slice(0, OVERVIEW_ROWS)).map(task => {
                const child = delegated.get(task.id)
                return (
                  <li key={task.id}>
                    {child ? (
                      <DelegatedAttention shell={shell} task={child} />
                    ) : (
                      <WorkbenchDecision
                        task={task}
                        shell={shell}
                        person={personOf(rows, task)}
                        emphasis={task.id === activeDecision}
                        expanded={task.id === activeDecision}
                        onExpand={() => setOpened(task.id)}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
            <More total={attention.length} open={expanded} onToggle={() => setExpanded(value => !value)} />
          </section>
        )}
        {running.length > 0 && (
          <section aria-label={COPY.working} className="agents-home-working">
            <header className="work-overview-group-heading">
              <Icon icon={RunningGlyph} size={16} />
              <h3>{COPY.working}</h3>
              <Count value={running.length} />
            </header>
            <ul className="work-overview-list">
              {(allRunning ? running : running.slice(0, OVERVIEW_ROWS)).map(task => (
                <li key={task.id}>
                  <WorkRow
                    title={task.title || COPY.untitled}
                    agent={rowFor(rows, task)}
                    at={task.updatedAt}
                    now={now}
                    action={() => shell.choose(task.id)}
                    status={frozen && <span>{frozen}</span>}
                  />
                </li>
              ))}
            </ul>
            <More total={running.length} open={allRunning} onToggle={() => setAllRunning(value => !value)} />
          </section>
        )}
        {results.length > 0 && (
          <section aria-label={COPY.scheduledResults}>
            <header className="work-overview-group-heading">
              <Icon icon={OverviewGlyph} size={16} />
              <h3>{COPY.scheduledResults}</h3>
            </header>
            <ul className="work-overview-list">
              {results.slice(0, OVERVIEW_ROWS).map(({ automation, run }) => {
                const session = snapshot.tasks.find(task => task.id === run.sessionId && task.automationId === automation.id)
                const tone =
                  run.state === 'failed' ? 'failed' : run.state === 'unknown' ? 'warn' : run.state === 'completed' ? 'done' : 'neutral'
                return (
                  <li key={automation.id}>
                    <WorkRow
                      title={automation.name}
                      agent={session ? (rowFor(rows, session) ?? agentOf(automation)) : agentOf(automation)}
                      at={run.at}
                      now={now}
                      {...(session ? { action: () => shell.choose(session.id), link: COPY.openResult } : {})}
                      status={<StatusWord tone={tone}>{RUN_WORDS[run.state]}</StatusWord>}
                    />
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {attention.length === 0
          && running.length === 0
          && (recent
            ? !compact && (
                <section aria-label={COPY.recentChat} className="agents-home-resume">
                  <header className="work-overview-group-heading">
                    <Icon icon={MessageGlyph} size={16} />
                    <h3>{COPY.recentChat}</h3>
                  </header>
                  <WorkRow
                    title={recent.title || COPY.untitled}
                    agent={rowFor(rows, recent)}
                    at={recent.updatedAt}
                    now={now}
                    action={() => {
                      const owner = topicOwner(recent)
                      if (owner && shell.delegation.pending?.customAgentId === owner) shell.openMyAgent({ id: owner })
                      else shell.choose(recent.id)
                    }}
                    link={COPY.continueChat}
                  />
                </section>
              )
            : snapshot.customAgents === undefined
              ? !results.length
                && !upcoming.length && (
                  <ul className="work-overview-list agents-home-loading" aria-busy="true" aria-label={COPY.reading}>
                    {[0, 1, 2].map(row => (
                      <li key={row}>
                        <Skeleton width={36} height={36} />
                        <Skeleton width="40%" height={16} />
                      </li>
                    ))}
                  </ul>
                )
              : !results.length && !upcoming.length && (first ? <FirstTask shell={shell} row={first} /> : <NoAgents shell={shell} />))}
        {upcoming.length > 0 && (
          <section aria-label={COPY.nextRun}>
            <header className="work-overview-group-heading">
              <Icon icon={ScheduleGlyph} size={16} />
              <h3>{COPY.nextRun}</h3>
            </header>
            <ul className="work-overview-list">
              {upcoming.slice(0, OVERVIEW_ROWS).map(({ automation, at }) => {
                const agent = agentOf(automation)
                return (
                  <li key={automation.id}>
                    <WorkRow
                      title={automation.name}
                      agent={agent}
                      at={at}
                      now={now}
                      {...(agent && addressable(agent) ? { action: () => shell.openMyAgent({ id: agent.id, tab: 'schedules' }) } : {})}
                    />
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {compact && <AgentsSpaceList shell={shell} page resume={!attention.length && !running.length ? recent : undefined} />}
      </div>
    </div>
  )
}
