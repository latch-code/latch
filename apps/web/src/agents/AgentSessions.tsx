import { useId, useMemo, useRef, useState } from 'react'
import { BranchGlyph, Button, CodeGlyph, Count, Icon, PlusGlyph, SearchField, StatusWord, ValuePicker } from '@latch-code/ui'
import { harnessName, runningHarness } from '../composerChoice.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import { composerGate } from '../core/permissions.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { projectName } from '../projects.tsx'
import { outsideProjects, rowStatus, sessionBranch } from '../sessions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { endWords } from '../teams/copy.ts'
import { endMark } from '../teams/model.ts'
import { agentIndex, codeTime } from './agentIndex.ts'
import { supportsDelegation } from './helpers.ts'
import { EvidenceActions } from './collaboration/EvidenceActions.tsx'
import { AgentProjectHeading, openableProjects } from './AgentProject.tsx'
import { AgentSessionResult } from './AgentSessionResult.tsx'
import { agentSessionGroups, INITIAL_SESSION_VIEW, SESSION_BATCH, sessionActions, type AgentSessionView } from './agentSessionList.ts'
import { KeepListPlace } from './KeepListPlace.tsx'
import { agentDeliveryWords, findAgent } from './model.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { UnaskedStop, UnaskedWord } from './UnaskedMark.tsx'
import { workbenchDraftState, type AgentCodeSession, type agentWork } from './workbench.ts'

const COPY = defineCopy(
  {
    code: '派出的代码会话',
    search: '搜索代码会话',
    searchHint: '标题、项目或分支',
    filter: '会话状态',
    all: '全部',
    attention: '需要你',
    running: '进行中',
    settled: '已结束',
    noMatches: '没有符合条件的代码会话',
    more: '查看更多',
    returned: '已交回',
    dispatch: '派发任务',
    continue: '追问',
    result: '查看结果',
    followUp: (id: string) => `请继续追问你派出的原代码会话（会话 ID ${id}），不要另开会话。我的问题是：`,
    draft: '带到这位 Agent 的对话草稿，由你发送',
    contactPending: '请先处理对话里的收件人、提问或待确认消息',
    busy: '等当前对话空闲后再派发，排队的消息无法派发任务',
    empty: '还没有派出的代码会话',
    enable: '前往设置',
    off: '要在对话里派发任务，请开启「允许派出代码会话」。',
    unsupported: '当前运行方式不能派出代码会话。',
    count: (n: number) => `${formatNumber(n)} 次派发`,
    idle: '空闲',
    archived: '已归档',
    stopping: '正在停止',
    failed: '失败',
    ready: '待交付',
    unavailable: '上次状态',
  },
  {
    code: 'Dispatched code sessions',
    search: 'Search code sessions',
    searchHint: 'Title, project or branch',
    filter: 'Session status',
    all: 'All',
    attention: 'Needs you',
    running: 'In progress',
    settled: 'Finished',
    noMatches: 'No matching code sessions',
    more: 'Show more',
    returned: 'Returned',
    dispatch: 'New task',
    continue: 'Follow up',
    result: 'View result',
    followUp: (id: string) =>
      `Follow up with the original code session you dispatched (session ID ${id}). Do not start a new one. My question is: `,
    draft: 'Open a draft in this Agent’s chat for you to send',
    contactPending: 'Resolve the recipient, question or pending message in chat first',
    busy: 'Wait for this chat to finish. Queued messages cannot dispatch work.',
    empty: 'No code sessions dispatched yet',
    enable: 'Go to settings',
    off: 'Turn on “Allow dispatching code sessions” to assign work in chat.',
    unsupported: 'This setup can’t dispatch code sessions.',
    count: (n: number) => plural(n, { one: '{n} dispatch', other: '{n} dispatches' }),
    idle: 'Idle',
    archived: 'Archived',
    stopping: 'Stopping',
    failed: 'Failed',
    ready: 'Ready to deliver',
    unavailable: 'Last known',
  },
)

type Props = { onDispatch: () => void; shell: ShellState; owner: string; work: ReturnType<typeof agentWork>; frozen: boolean }

function codeState(shell: ShellState, { task, handoff, team }: AgentCodeSession, frozen: boolean, decision: boolean) {
  if (task.archived) return <StatusWord>{COPY.archived}</StatusWord>
  if (handoff.status === 'returned') {
    const delivery = agentDeliveryWords(handoff)
    if (frozen && delivery?.tone === 'running') return <StatusWord>{COPY.unavailable}</StatusWord>
    if (handoff.hasDeliveryDraft && (!delivery || delivery.tone === 'done')) return <StatusWord tone="warn">{COPY.ready}</StatusWord>
    return <StatusWord tone={delivery?.tone ?? 'done'}>{delivery?.word ?? COPY.returned}</StatusWord>
  }
  const row = rowStatus(task, { stopping: shell.stopping.has(task.id), frozen })
  if (row.kind === 'frozen' || (frozen && (team || decision))) return <StatusWord>{COPY.unavailable}</StatusWord>
  if (row.kind === 'waiting' || decision) return <StatusWord tone="waiting">{AGENT_SPACE_COPY.needsYou}</StatusWord>
  if (row.kind === 'stopping') return <StatusWord>{COPY.stopping}</StatusWord>
  if (team) {
    const { mark, tone } = endMark(team)
    return <StatusWord tone={tone}>{endWords(mark)}</StatusWord>
  }
  if (row.kind === 'running') return <StatusWord tone="running">{AGENT_SPACE_COPY.running}</StatusWord>
  if (row.kind === 'failed') return <StatusWord tone="failed">{COPY.failed}</StatusWord>
  if (row.kind === 'ended') return <StatusWord>{row.word}</StatusWord>
  if (handoff.hasDeliveryDraft) return <StatusWord tone="warn">{COPY.ready}</StatusWord>
  return <StatusWord>{COPY.idle}</StatusWord>
}

function SessionMeta({ shell, item, frozen }: { shell: ShellState; item: AgentCodeSession; frozen: boolean }) {
  const now = useMinuteClock()
  const { task, handoff, dispatches } = item
  const harness = runningHarness(shell.catalog ?? undefined, task)
  const branch = sessionBranch(task)
  const updatedAt = codeTime(item)
  return (
    <span className="agent-wb-row-meta">
      <UnaskedWord handoff={handoff} target={task} frozen={frozen} />
      {harness && <span>{harnessName(harness)}</span>}
      {branch && (
        <span className="is-mono">
          <VisibleText text={branch} />
        </span>
      )}
      {dispatches > 1 && <span>{COPY.count(dispatches)}</span>}
      <time dateTime={updatedAt}>{whenWords(updatedAt, now)}</time>
    </span>
  )
}

export function AgentSessions({ shell, owner, work, frozen, onDispatch }: Props) {
  const { snapshot, access } = shell
  const view = shell.agentSessionView(owner) ?? INITIAL_SESSION_VIEW
  const [activeId, setActiveId] = useState(shell.restoringAgentSession)
  const workspaces = shell.catalog?.workspaces
  const projects = useMemo(() => openableProjects(workspaces), [workspaces])
  const approvals = agentIndex(snapshot).asking
  const { groups, count, showFilters } = useMemo(() => {
    const names = new Map(Array.from(projects, ([id, project]) => [id, projectName(project)] as const))
    return agentSessionGroups(work.code, names, outsideProjects(workspaces), view, activeId)
  }, [work.code, projects, workspaces, view, activeId])
  const headings = useId()
  const changeFilter = (query: string, filter: AgentSessionView['filter']) => {
    setActiveId(undefined)
    shell.setAgentSessionView(owner, { ...INITIAL_SESSION_VIEW, query, filter })
  }
  const list = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  const authority = snapshotAuthority(snapshot)
  const connected = shell.connection === 'connected'
  const agent = findAgent(snapshot, owner)
  const harness = shell.catalog?.harnesses.find(item => item.id === agent?.harnessId)
  const supported = agent && supportsDelegation(agent.mode, agent.harnessId, harness?.skills)
  const local = agent && !agent.workComputer
  const canWrite = local && access.scopes.has('run')
  const enabled = canWrite && agent.canDispatchCode && supported
  const { held, available, busy } = workbenchDraftState(shell, owner)
  const blocked = !available || busy || shell.connection !== 'connected' || !agent?.available
  const hint = held ? COPY.contactPending : busy ? COPY.busy : blocked ? AGENT_SPACE_COPY.cannotStart : COPY.draft
  return (
    <section className="agent-wb-sessions" aria-label={COPY.code}>
      <EvidenceActions shell={shell} owner={owner} compact />
      <header className="work-overview-group-heading">
        <Icon icon={CodeGlyph} size={16} />
        <h3>{COPY.code}</h3>
        {count > 0 && <Count value={count} />}
        {enabled && (
          <Button size="xs" variant="outline" icon={PlusGlyph} disabled={blocked} tooltip={hint} onClick={onDispatch}>
            {COPY.dispatch}
          </Button>
        )}
        {canWrite && supported && !agent.canDispatchCode && (
          <Button size="xs" variant="ghost" onClick={() => shell.openProfile(owner, 'dispatch')}>
            {COPY.enable}
          </Button>
        )}
      </header>
      {canWrite && !enabled ? (
        <p className="agent-profile-quiet">{supported ? COPY.off : COPY.unsupported}</p>
      ) : (
        work.code.length === 0 && <p className="agent-profile-quiet">{COPY.empty}</p>
      )}
      {showFilters && (
        <div className="agent-session-filters">
          <SearchField
            label={COPY.search}
            placeholder={COPY.searchHint}
            value={view.query}
            onValueChange={query => changeFilter(query, view.filter)}
          />
          <ValuePicker<AgentSessionView['filter']>
            label={COPY.filter}
            value={view.filter}
            options={[
              { value: 'all', label: COPY.all },
              { value: 'attention', label: COPY.attention },
              { value: 'running', label: COPY.running },
              { value: 'settled', label: COPY.settled },
            ]}
            align="end"
            onValueChange={filter => changeFilter(view.query, filter)}
          />
        </div>
      )}
      {work.code.length > 0 && count === 0 && (
        <p className="agent-profile-quiet" role="status">
          {COPY.noMatches}
        </p>
      )}
      <KeepListPlace list={list} content={groups} view={view}>
        <div ref={list} className="agent-session-groups">
          {groups.map(group => (
            <section key={group.id} data-agent-project={group.id} aria-labelledby={`${headings}-${group.id}`}>
              <AgentProjectHeading id={`${headings}-${group.id}`} shell={shell} project={projects.get(group.id)} name={group.name} />
              <ul className="work-overview-list">
                {group.rows.map(item => {
                  const { task, handoff, team } = item
                  const { decision, follow } = sessionActions(item, approvals.has(task.id), shell.stopping.has(task.id))
                  const result = handoff.status === 'returned'
                  const show = result && connected && activeId === task.id && view.expanded === handoff.id
                  return (
                    <li key={task.id}>
                      <div className="agent-wb-row">
                        <button
                          type="button"
                          className="agent-wb-row-main"
                          ref={show ? anchor : undefined}
                          data-agent-session={task.id}
                          onClick={event => shell.openAgentSession(task.id, event.currentTarget, decision ? 'request' : 'session')}>
                          <span className="agent-wb-row-icon">
                            <Icon icon={team && !result ? BranchGlyph : CodeGlyph} size={16} />
                          </span>
                          <span className="agent-wb-row-text">
                            <span className="agent-wb-row-title">
                              <VisibleText text={task.title || AGENT_SPACE_COPY.untitled} />
                            </span>
                            <SessionMeta shell={shell} item={item} frozen={frozen} />
                          </span>
                          {codeState(shell, item, frozen, decision)}
                        </button>
                        <UnaskedStop shell={shell} handoff={handoff} target={task} />
                        {result && (
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-expanded={show}
                            disabled={!connected}
                            onClick={() => {
                              setActiveId(task.id)
                              shell.setAgentSessionView(owner, { ...view, expanded: show ? undefined : handoff.id })
                            }}>
                            {show ? AGENT_SPACE_COPY.collapse : COPY.result}
                          </Button>
                        )}
                        {enabled && follow && composerGate({ summary: task, access }).kind === 'open' && (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={blocked}
                            tooltip={hint}
                            onClick={() => shell.fillAgentDraft(owner, COPY.followUp(task.id))}>
                            {COPY.continue}
                          </Button>
                        )}
                      </div>
                      {decision && connected && (
                        <WorkbenchDecision key={authority} task={task} shell={shell} onOpenSession={shell.openAgentSession} />
                      )}
                      {show && (
                        <AgentSessionResult
                          key={JSON.stringify([authority, owner, handoff.id, handoff.updatedAt, handoff.hasDeliveryDraft, task.id])}
                          summary={handoff}
                          onRefresh={() => void shell.refresh()}
                          onOpenMessage={id => {
                            if (anchor.current) shell.openAgentSession(task.id, anchor.current, { messageId: id })
                          }}
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
              {group.next !== undefined && (
                <Button
                  className="agent-session-more"
                  block
                  size="sm"
                  variant="ghost"
                  onClick={event => {
                    const { next } = group
                    shell.setAgentSessionView(owner, { ...view, limits: { ...view.limits, [group.id]: group.limit + SESSION_BATCH } })
                    if (event.detail === 0 && next) {
                      requestAnimationFrame(() =>
                        list.current?.querySelector<HTMLElement>(`[data-agent-session="${CSS.escape(next)}"]`)?.focus(),
                      )
                    }
                  }}>
                  {COPY.more}
                  <span>
                    {formatNumber(group.rows.length)} / {formatNumber(group.count)}
                  </span>
                </Button>
              )}
            </section>
          ))}
        </div>
      </KeepListPlace>
    </section>
  )
}
