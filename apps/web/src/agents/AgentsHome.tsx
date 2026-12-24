import { useId, useMemo, useState, type ReactNode } from 'react'

import { needsOwnWindow, type TaskSummary } from '@latch-code/protocol'
import {
  Button,
  CodeGlyph,
  CommitGlyph,
  Count,
  ChevronRightGlyph,
  Hint,
  Icon,
  MessageGlyph,
  OverviewGlyph,
  PinGlyph,
  PlusGlyph,
  RunningGlyph,
  ScheduleGlyph,
  Skeleton,
  StatusWord,
  Tooltip,
  WaitingGlyph,
} from '@latch-code/ui'
import { HarnessTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { harnessName } from '../composerChoice.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { SHELL_COPY } from '../shell/copy.ts'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { topicSourceChip } from './TopicSourceChip.tsx'
import { useMinuteClock } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { DelegatedAttention, delegatedAttention } from './DelegatedAttention.tsx'
import { UnaskedWord } from './UnaskedMark.tsx'
import { BatchApprovalAction } from './BatchApprovalAction.tsx'
import { AgentAvatar, AgentsGlyph } from './AgentAvatar.tsx'
import { RemoteAgentAvatar } from './ComputerAgents.tsx'
import { currentShell } from '../core/shell.ts'
import { BotWords } from './BotWords.tsx'
import { ExternalMessages } from './ExternalMessages.tsx'
import { agentOpening } from './AgentChat.tsx'
import { AgentsSpaceList, shellRoster } from './AgentsSpaceList.tsx'
import { agentIndex, newestFirst } from './agentIndex.ts'
import { AGENT_DELIVERY_COPY, findAgent, listedAgentMap, readsAgents, RUN_WORDS } from './model.ts'
import { personalChat, topicOwner } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { LockedAgents } from './parts.tsx'
import { addressable, agentsOverview, defaultAddressee, OVERVIEW_ROWS, rowFor, type RosterRow } from './roster.ts'
import { scheduleOverview, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY as COPY } from './spaceCopy.ts'
import { agentTemplates, templateAvatar, templateBadges } from './templates.ts'
import { agentWorkbenchData } from './workbench.ts'
import { unreachableWords } from './connection.ts'
import { AgentRoomCreateDialog } from './rooms/AgentRoomCreateDialog.tsx'
import { activeSpeakersOf, localAgentsOf, ROOM_COPY, roomInboxItems, roomsEnabled } from './rooms/roomsModel.ts'

const HOME_COPY = defineCopy(
  {
    onboardLead: '替你统筹项目、派发独立工作树代码会话、跟进 PR 与定时汇报，结果全部回到这里由你确认交付。',
    onboardTemplates: '选一个常见场景直接开始',
    yourAgents: '你的 Agent',
    openChat: '对话',
    openHome: '主页',
    pendingProposals: (count: number) => `${formatNumber(count)} 条待确认提议`,
    pendingReplies: (count: number) => `${formatNumber(count)} 条待审回复`,
    pendingReach: (count: number) => `${formatNumber(count)} 条外面来的消息等你决定接不接`,
    reviewInHome: '去主页处理',
    deliveryReady: '交付草稿就绪',
    goDeliver: '去交付',
    startFailed: '代码会话启动失败',
    startUnknown: '代码会话结果未知',
    runningCode: '代码会话运行中',
    codeTask: '代码会话',
    goChat: '去对话',
    needsBadge: (count: number) => `${formatNumber(count)} 项等你`,
    runningBadge: '运行中',
    capCode: '代码派发',
    capGitHub: 'GitHub',
    capWeb: '联网',
    remoteWaiting: '等你处理',
    remoteFailed: '运行失败',
    remoteRunning: '运行中',
  },
  {
    onboardLead:
      'Coordinate projects, dispatch isolated worktree code tasks, follow PRs, and schedule updates — everything returns here for your confirmation.',
    onboardTemplates: 'Start with a common role',
    yourAgents: 'Your Agents',
    openChat: 'Chat',
    openHome: 'Home',
    pendingProposals: (count: number) => plural(count, { one: '{n} pending proposal', other: '{n} pending proposals' }),
    pendingReplies: (count: number) => plural(count, { one: '{n} reply to review', other: '{n} replies to review' }),
    pendingReach: (count: number) => plural(count, { one: '{n} outside request to decide', other: '{n} outside requests to decide' }),
    reviewInHome: 'Review in Home',
    deliveryReady: 'Delivery draft ready',
    goDeliver: 'Deliver',
    startFailed: 'Code task failed to start',
    startUnknown: 'Code task start unknown',
    runningCode: 'Code task running',
    codeTask: 'Code task',
    goChat: 'Open chat',
    needsBadge: (count: number) => plural(count, { one: '{n} needs you', other: '{n} need you' }),
    runningBadge: 'Running',
    capCode: 'Code tasks',
    capGitHub: 'GitHub',
    capWeb: 'Web',
    remoteWaiting: 'Needs you',
    remoteFailed: 'Run failed',
    remoteRunning: 'Running',
  },
)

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
  const agents = listedAgentMap(snapshot)
  const { attention, running } = agentsOverview(snapshot.tasks, stopping, delegated, agents)
  const { results, upcoming } = scheduleOverview(snapshot.automations, attention, agents)
  let recent: TaskSummary | undefined
  if (agents && snapshot.agentChats) {
    const { tasks } = agentIndex(snapshot)
    for (const owner of agents.keys()) {
      const chat = personalChat(snapshot, owner)
      if (chat?.state !== 'ready') continue
      const task = tasks.get(chat.sessionId)
      if (!task || task.archived || task.automationId || topicOwner(task) !== owner) continue
      if (!recent || newestFirst(task, recent) < 0) recent = task
    }
  }
  // An outstanding draft outlives its Agent's home and inbox. Its original topic still owns the review.
  const drafts = new Map<TaskSummary, Set<string>>()
  if (agents && snapshot.sourceReplyAttention?.length && readsAgents(snapshot) && snapshot.device.scopes.includes('view')) {
    const { tasks, replies } = agentIndex(snapshot)
    for (const [owner, items] of replies) {
      if (agents.has(owner)) continue
      for (const item of items) {
        const task = tasks.get(item.sessionId)
        if (!task) continue
        const ids = drafts.get(task)
        if (ids) ids.add(item.id)
        else drafts.set(task, new Set([item.id]))
      }
    }
  }
  const orphanReplies = Array.from(drafts, ([task, ids]) => ({ task, count: ids.size }))
  return { attention, delegated, running, results, upcoming, recent, orphanReplies }
}

/** The empty state offers the first few roles as pills; the creation page's gallery has every template. */
const ONBOARD_PILLS = 5

/** A Host with no Agents: clear onboarding with quick-start role templates and explicit creation. */
export function NoAgents({ shell }: { shell: Pick<ShellState, 'access' | 'connection' | 'openMyAgent' | 'snapshot'> }) {
  const canCreate = shell.access.scopes.has('run')
  const unreachable = unreachableWords(shell.connection, shell.snapshot.hostName)
  const offline = unreachable !== undefined
  const title = useId()
  const templates = agentTemplates().slice(0, ONBOARD_PILLS)
  return (
    <section className="agents-first-task agents-no-agents" aria-labelledby={title} data-empty="agents">
      <AgentAvatar avatar="unknown" size={40} />
      <h2 id={title}>{COPY.noAgents}</h2>
      <p className="agents-onboard-lead">{HOME_COPY.onboardLead}</p>
      {canCreate ? (
        <>
          <div className="agents-onboard-actions">
            <Button
              variant="primary"
              icon={PlusGlyph}
              disabled={offline}
              onClick={() => {
                shell.openMyAgent({ id: 'new' })
              }}>
              {COPY.newAgent}
            </Button>
            {unreachable && (
              <StatusWord tone="warn" role="status">
                {unreachable}
              </StatusWord>
            )}
          </div>
          <div className="agents-onboard-templates" role="group" aria-label={HOME_COPY.onboardTemplates}>
            <h3>{HOME_COPY.onboardTemplates}</h3>
            <ul className="agents-onboard-pills">
              {templates.map(template => {
                const badges = templateBadges(template)
                const tip = badges.length ? `${template.tagline}（${badges.join(' · ')}）` : template.tagline
                return (
                  <li key={template.id}>
                    <Tooltip content={tip} describe={false}>
                      <button
                        type="button"
                        className="agents-onboard-pill"
                        data-onboard-template={template.id}
                        disabled={offline}
                        onClick={() => {
                          shell.openMyAgent({ id: 'new', template: template.id })
                        }}>
                        <AgentAvatar avatar={templateAvatar(template)} size={20} />
                        <span>{template.name}</span>
                      </button>
                    </Tooltip>
                  </li>
                )
              })}
            </ul>
          </div>
        </>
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
  const pending = shell.delegation.pendingFor(owner) !== null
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
              disabled={shell.delegation.sendingFor(owner)}
              onClick={() => {
                shell.fillAgentDraft(owner, action.text)
              }}>
              {action.label}
            </Button>
          ))}
        </div>
      )}
      {(canAddress || (online && shell.catalog?.features?.teamPresets)) && (
        <div className="agents-first-actions">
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
          {online && shell.catalog?.features?.teamPresets && (
            <Button variant="ghost" icon={AgentsGlyph} onClick={() => shell.openSettings('teams')}>
              {SHELL_COPY.teamPresets}
            </Button>
          )}
        </div>
      )}
      {blocked && canRun && repair && <Button onClick={repair}>{COPY.configureHarness}</Button>}
    </section>
  )
}

/** Decisions come first, then a way back to the work represented by the snapshot. */
export function AgentsHome({ shell, compact = false }: { shell: ShellState; compact?: boolean }) {
  const { snapshot } = shell
  const now = useMinuteClock()
  const online = shell.connection === 'connected' && shell.access.scopes.has('run')
  const { attention, delegated, running, results, upcoming, recent, orphanReplies } = useMemo(
    () => agentsHomeData({ snapshot, stopping: shell.stopping }),
    [snapshot, shell.stopping],
  )
  const incoming = shell.external?.groups ?? []
  const frozen = useLastConfirmed(shell.connection, snapshot)
  const locked = !readsAgents(snapshot)
  const locale = useLocale()
  const rows = useMemo(() => (locked ? [] : shellRoster({ snapshot })), [locked, snapshot, locale])
  const [opened, setOpened] = useState<string>()
  const [expanded, setExpanded] = useState(false)
  const [allRunning, setAllRunning] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const canCreateRoom = online && roomsEnabled(snapshot) && localAgentsOf(snapshot).length > 0
  const activeRooms = useMemo(
    () =>
      roomsEnabled(snapshot) && !locked
        ? (snapshot.agentRooms ?? [])
            .filter(r => !r.archived)
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        : [],
    [snapshot, locked],
  )
  const roomInbox = useMemo(() => (roomsEnabled(snapshot) && !locked ? roomInboxItems(snapshot) : []), [snapshot, locked])
  const runningRooms = useMemo(() => activeRooms.filter(room => activeSpeakersOf(room).length > 0), [activeRooms])
  const rawLiveAgents = useMemo(() => rows.filter(addressable), [rows])
  const workbenches = useMemo(
    () =>
      locked
        ? new Map<string, ReturnType<typeof agentWorkbenchData>>()
        : new Map(rawLiveAgents.map(row => [row.id, agentWorkbenchData(snapshot, row.id, shell.stopping)])),
    [locked, rawLiveAgents, snapshot, shell.stopping],
  )
  const extraAttention = useMemo(() => {
    if (locked) return { proposals: [], deliveries: [], failedStarts: [], held: [], runningDelegated: [] }
    const proposals = rawLiveAgents.flatMap(row => {
      const bench = workbenches.get(row.id)
      if (!bench) return []
      return [
        ...(bench.pendingProposals ? [{ row, kind: 'proposal', title: HOME_COPY.pendingProposals(bench.pendingProposals) }] : []),
        ...(bench.replyDrafts.length ? [{ row, kind: 'reply', title: HOME_COPY.pendingReplies(bench.replyDrafts.length) }] : []),
        ...(bench.heldRequests ? [{ row, kind: 'reach', title: HOME_COPY.pendingReach(bench.heldRequests) }] : []),
      ]
    })
    const deliveries = rawLiveAgents.flatMap(row => (workbenches.get(row.id)?.readyDeliveries ?? []).map(item => ({ row, item })))
    const failedStarts = rawLiveAgents.flatMap(row =>
      (workbenches.get(row.id)?.attentionDelegated ?? [])
        .filter(item => item.handoff.status === 'start-failed' || item.handoff.status === 'start-unknown')
        .map(item => ({ row, item })),
    )
    // Results back from a Code task that wait for the person's next message before the Agent has them.
    const held = rawLiveAgents.flatMap(row =>
      (workbenches.get(row.id)?.attentionDelegated ?? [])
        .filter(item => item.handoff.status === 'returned' && item.handoff.agentDelivery?.state === 'carry')
        .map(item => ({ row, item })),
    )
    const runningDelegated = rawLiveAgents.flatMap(row => (workbenches.get(row.id)?.runningDelegated ?? []).map(item => ({ row, item })))
    return { proposals, deliveries, failedStarts, held, runningDelegated }
  }, [locked, rawLiveAgents, workbenches])
  const batchApprovalTasks = useMemo(
    () => (locked ? [] : attention.filter(task => !delegated.get(task.id)?.member)),
    [locked, attention, delegated],
  )
  // Aggregate online remote computers' waiting/failed/running Agents & Rooms into the unified command center on this Mac.
  const remoteActivity = useMemo(() => {
    const computerList = shell.desktopComputers?.computers ?? []
    if (locked || currentShell()?.remote || !computerList.length) {
      return { attention: [], running: [], agents: [], upcoming: [] }
    }
    const remoteAttention: Array<{
      key: string
      hostId: string
      computerName: string
      kind: 'agent' | 'room'
      id: string
      name: string
      avatar?: Exclude<import('@latch-code/protocol').AgentAvatar, { kind: 'image' }>
      status: 'waiting' | 'failed'
      at: string
    }> = []
    const remoteRunning: Array<{
      key: string
      hostId: string
      computerName: string
      kind: 'agent' | 'room'
      id: string
      name: string
      avatar?: Exclude<import('@latch-code/protocol').AgentAvatar, { kind: 'image' }>
      at: string
    }> = []
    for (const computer of computerList) {
      if (computer.local || computer.state !== 'online') continue
      for (const agent of computer.agents ?? []) {
        if (agent.status === 'waiting' || agent.status === 'failed') {
          remoteAttention.push({
            key: `remote-agent:${computer.hostId}:${agent.id}`,
            hostId: computer.hostId,
            computerName: computer.name,
            kind: 'agent',
            id: agent.id,
            name: agent.name,
            ...(agent.avatar ? { avatar: agent.avatar } : {}),
            status: agent.status,
            at: agent.updatedAt ?? computer.lastSeenAt ?? '',
          })
        } else if (agent.status === 'running') {
          remoteRunning.push({
            key: `remote-agent:${computer.hostId}:${agent.id}`,
            hostId: computer.hostId,
            computerName: computer.name,
            kind: 'agent',
            id: agent.id,
            name: agent.name,
            ...(agent.avatar ? { avatar: agent.avatar } : {}),
            at: agent.updatedAt ?? computer.lastSeenAt ?? '',
          })
        }
      }
      for (const room of computer.rooms ?? []) {
        if (room.status === 'waiting' || room.status === 'failed') {
          remoteAttention.push({
            key: `remote-room:${computer.hostId}:${room.id}`,
            hostId: computer.hostId,
            computerName: computer.name,
            kind: 'room',
            id: room.id,
            name: room.title,
            status: room.status,
            at: room.updatedAt,
          })
        } else if (room.status === 'running') {
          remoteRunning.push({
            key: `remote-room:${computer.hostId}:${room.id}`,
            hostId: computer.hostId,
            computerName: computer.name,
            kind: 'room',
            id: room.id,
            name: room.title,
            at: room.updatedAt,
          })
        }
      }
    }
    const remoteAgents: Array<{
      key: string
      hostId: string
      computerName: string
      agent: NonNullable<(typeof computerList)[number]['agents']>[number]
    }> = []
    const remoteUpcoming: Array<{
      key: string
      hostId: string
      computerName: string
      timezone?: string
      scheduleId: string
      name: string
      agentId?: string
      agentName?: string
      at: string
    }> = []
    for (const computer of computerList) {
      if (computer.local || computer.state !== 'online') continue
      for (const agent of computer.agents ?? []) {
        remoteAgents.push({
          key: `remote-card:${computer.hostId}:${agent.id}`,
          hostId: computer.hostId,
          computerName: computer.name,
          agent,
        })
      }
      for (const sched of computer.schedules ?? []) {
        if (!sched.enabled || !sched.nextRunAt) continue
        remoteUpcoming.push({
          key: `remote-sched:${computer.hostId}:${sched.id}`,
          hostId: computer.hostId,
          computerName: computer.name,
          ...(computer.timezone ? { timezone: computer.timezone } : {}),
          scheduleId: sched.id,
          name: sched.name,
          ...(sched.customAgentId ? { agentId: sched.customAgentId } : {}),
          ...(sched.agentName ? { agentName: sched.agentName } : {}),
          at: sched.nextRunAt,
        })
      }
    }
    remoteUpcoming.sort((a, b) => a.at.localeCompare(b.at))
    return { attention: remoteAttention, running: remoteRunning, agents: remoteAgents, upcoming: remoteUpcoming }
  }, [locked, shell.desktopComputers?.computers])
  // Deduplicate empty local workComputer proxy bindings when the live Cloud Agent card is already rendered directly.
  const liveAgents = useMemo(() => {
    if (!remoteActivity.agents.length) return rawLiveAgents
    const remoteTargets = new Set(remoteActivity.agents.map(item => `${item.hostId}:${item.agent.id}`))
    const agentById = listedAgentMap(snapshot)
    return rawLiveAgents.filter(row => {
      if (!row.workComputer) return true
      const target = agentById?.get(row.id)?.workComputer
      if (!target || !remoteTargets.has(`${target.hostId}:${target.agentId}`)) return true
      const slot = snapshot.agentChats?.[row.id]
      if (slot?.state === 'ready' || row.topics.length > 0) return true
      return false
    })
  }, [rawLiveAgents, remoteActivity.agents, snapshot])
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
  const attentionTotal =
    attention.length
    + roomInbox.length
    + orphanReplies.length
    + extraAttention.proposals.length
    + extraAttention.deliveries.length
    + extraAttention.failedStarts.length
    + extraAttention.held.length
    + remoteActivity.attention.length
  const runningTotal = running.length + runningRooms.length + extraAttention.runningDelegated.length + remoteActivity.running.length
  const totalAgentsCount = liveAgents.length + remoteActivity.agents.length
  const showAgentCards =
    !compact
    && totalAgentsCount > 0
    && (totalAgentsCount > 1
      || activeRooms.length > 0
      || attentionTotal > 0
      || runningTotal > 0
      || Boolean(recent)
      || incoming.length > 0
      || results.length > 0
      || upcoming.length > 0
      || remoteActivity.upcoming.length > 0)
  return (
    <div className={compact ? 'agents-home agents-home-compact' : 'workbench-home agents-home'}>
      <div className="agents-home-content">
        {!compact && shell.route.entry === 'agents' && <ConnectionBanners shell={shell} />}
        {attentionTotal > 0 && (
          <section className="work-overview work-overview-group agents-home-waiting" data-group="attention" aria-label={COPY.needsYou}>
            <header className="work-overview-group-heading">
              <Icon icon={WaitingGlyph} size={16} />
              <h3>{COPY.needsYou}</h3>
              <Count value={attentionTotal} />
              <BatchApprovalAction shell={shell} tasks={batchApprovalTasks} agentNameFor={task => rowFor(rows, task)?.name} />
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
                        origin={topicSourceChip(shell, task.id)}
                        emphasis={task.id === activeDecision}
                        expanded={task.id === activeDecision}
                        onExpand={() => setOpened(task.id)}
                      />
                    )}
                  </li>
                )
              })}
              {extraAttention.deliveries.map(({ row, item }) => (
                <li key={`delivery:${item.handoff.id}`}>
                  <WorkRow
                    title={item.target?.title || COPY.untitled}
                    agent={row}
                    at={item.handoff.updatedAt}
                    now={now}
                    action={() => shell.choose(item.handoff.sourceSessionId)}
                    status={<StatusWord tone="warn">{HOME_COPY.deliveryReady}</StatusWord>}
                    link={HOME_COPY.goDeliver}
                  />
                </li>
              ))}
              {extraAttention.failedStarts.map(({ row, item }) => (
                <li key={`failed:${item.handoff.id}`}>
                  <WorkRow
                    title={item.handoff.status === 'start-failed' ? HOME_COPY.startFailed : HOME_COPY.startUnknown}
                    agent={row}
                    at={item.handoff.updatedAt}
                    now={now}
                    action={() => shell.choose(item.handoff.sourceSessionId)}
                    status={
                      <StatusWord tone={item.handoff.status === 'start-failed' ? 'failed' : 'warn'}>
                        {item.handoff.status === 'start-failed' ? RUN_WORDS.failed : RUN_WORDS.unknown}
                      </StatusWord>
                    }
                    link={HOME_COPY.reviewInHome}
                  />
                </li>
              ))}
              {extraAttention.held.map(({ row, item }) => (
                <li key={`held:${item.handoff.id}`}>
                  <WorkRow
                    title={item.target?.title || HOME_COPY.codeTask}
                    agent={row}
                    at={item.handoff.agentDelivery?.since ?? item.handoff.updatedAt}
                    now={now}
                    action={() =>
                      online ? shell.fillAgentDraft(row.id, AGENT_DELIVERY_COPY.handNowDraft) : shell.choose(item.handoff.sourceSessionId)
                    }
                    status={<StatusWord tone="warn">{AGENT_DELIVERY_COPY.carry}</StatusWord>}
                    link={online ? AGENT_DELIVERY_COPY.handInChat : HOME_COPY.goChat}
                  />
                </li>
              ))}
              {extraAttention.proposals.map(({ row, kind, title }) => (
                <li key={`${kind}:${row.id}`}>
                  <Button
                    variant="ghost"
                    className="agents-home-schedule-row"
                    onClick={() => shell.openMyAgent({ id: row.id, tab: 'home' })}>
                    <AgentAvatar avatar={row.avatar} size={22} />
                    <span className="agents-home-schedule-text">
                      <span className="work-overview-row-title">{title}</span>
                      <span className="work-overview-row-context">
                        <VisibleText text={row.name} />
                      </span>
                    </span>
                    <Icon icon={PinGlyph} size={14} />
                    <span className="agents-home-link">
                      {HOME_COPY.reviewInHome}
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </span>
                  </Button>
                </li>
              ))}
              {orphanReplies.map(({ task, count }) => (
                <li key={`replies:${task.id}`}>
                  <WorkRow
                    title={task.title || COPY.untitled}
                    agent={undefined}
                    at={task.updatedAt}
                    now={now}
                    action={() => shell.choose(task.id)}
                    status={<StatusWord tone="warn">{HOME_COPY.pendingReplies(count)}</StatusWord>}
                    link={HOME_COPY.goChat}
                  />
                </li>
              ))}
              {roomInbox.map(item => {
                const targetRoom = activeRooms.find(r => r.id === item.roomId)
                const firstMember = targetRoom ? rows.find(r => r.id === targetRoom.memberIds[0]) : undefined
                return (
                  <li key={`room-inbox:${item.roomId}:${item.kind}`}>
                    <WorkRow
                      title={item.roomTitle}
                      agent={firstMember}
                      at={item.updatedAt}
                      now={now}
                      action={() => shell.openAgentRoom(item.roomId)}
                      status={<StatusWord tone={item.kind === 'failed' ? 'failed' : 'warn'}>{item.label}</StatusWord>}
                      link={ROOM_COPY.rooms}
                    />
                  </li>
                )
              })}
              {remoteActivity.attention.map(item => (
                <li key={item.key}>
                  <Button
                    variant="ghost"
                    className="agents-home-schedule-row"
                    onClick={() =>
                      shell.navigateComputer(
                        item.hostId,
                        item.kind === 'room' ? { kind: 'room', roomId: item.id } : { kind: 'agent', agentId: item.id },
                      )
                    }>
                    <RemoteAgentAvatar
                      agent={{ name: item.name, ...(item.avatar ? { avatar: item.avatar } : {}) }}
                      size={22}
                      state={item.status}
                    />
                    <span className="agents-home-schedule-text">
                      <span className="work-overview-row-title">
                        <VisibleText text={item.name} />
                      </span>
                      <span className="work-overview-row-context">
                        <span className="agents-home-computer-chip">{item.computerName}</span>
                        {item.at && <time dateTime={item.at}>{whenWords(item.at, now)}</time>}
                      </span>
                    </span>
                    <StatusWord tone={item.status === 'failed' ? 'failed' : 'warn'}>
                      {item.status === 'failed' ? HOME_COPY.remoteFailed : HOME_COPY.remoteWaiting}
                    </StatusWord>
                    <span className="agents-home-link">
                      {HOME_COPY.goChat}
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
            <More total={attention.length} open={expanded} onToggle={() => setExpanded(value => !value)} />
          </section>
        )}
        {runningTotal > 0 && (
          <section aria-label={COPY.working} className="agents-home-working">
            <header className="work-overview-group-heading">
              <Icon icon={RunningGlyph} size={16} />
              <h3>{COPY.working}</h3>
              <Count value={runningTotal} />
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
              {runningRooms.map(room => {
                const speakers = activeSpeakersOf(room)
                const firstSpeaker = rows.find(r => r.id === speakers[0]?.agentId) ?? rows.find(r => r.id === room.memberIds[0])
                return (
                  <li key={`run-room:${room.id}`}>
                    <WorkRow
                      title={room.title}
                      agent={firstSpeaker}
                      at={room.updatedAt}
                      now={now}
                      action={() => shell.openAgentRoom(room.id)}
                      status={<StatusWord tone="running">{HOME_COPY.runningBadge}</StatusWord>}
                      link={ROOM_COPY.rooms}
                    />
                  </li>
                )
              })}
              {extraAttention.runningDelegated.map(({ row, item }) => (
                <li key={`run-code:${item.handoff.id}`}>
                  <WorkRow
                    title={item.target?.title || HOME_COPY.runningCode}
                    agent={row}
                    at={item.handoff.updatedAt}
                    now={now}
                    action={() => shell.choose(item.handoff.targetSessionId ?? item.handoff.sourceSessionId)}
                    status={
                      <>
                        <UnaskedWord handoff={item.handoff} target={item.target} />
                        <span className="agents-home-code-tag">
                          <Icon icon={item.handoff.hasDeliveryDraft ? CommitGlyph : CodeGlyph} size={12} />
                          {item.target?.worktree?.branch ?? HOME_COPY.runningCode}
                        </span>
                      </>
                    }
                  />
                </li>
              ))}
              {remoteActivity.running.map(item => (
                <li key={item.key}>
                  <Button
                    variant="ghost"
                    className="agents-home-schedule-row"
                    onClick={() =>
                      shell.navigateComputer(
                        item.hostId,
                        item.kind === 'room' ? { kind: 'room', roomId: item.id } : { kind: 'agent', agentId: item.id },
                      )
                    }>
                    <RemoteAgentAvatar
                      agent={{ name: item.name, ...(item.avatar ? { avatar: item.avatar } : {}) }}
                      size={22}
                      state="running"
                    />
                    <span className="agents-home-schedule-text">
                      <span className="work-overview-row-title">
                        <VisibleText text={item.name} />
                      </span>
                      <span className="work-overview-row-context">
                        <span className="agents-home-computer-chip">{item.computerName}</span>
                        {item.at && <time dateTime={item.at}>{whenWords(item.at, now)}</time>}
                      </span>
                    </span>
                    <StatusWord tone="running">{HOME_COPY.remoteRunning}</StatusWord>
                    <span className="agents-home-link">
                      {HOME_COPY.goChat}
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
            <More total={running.length} open={allRunning} onToggle={() => setAllRunning(value => !value)} />
          </section>
        )}
        {showAgentCards && (
          <section className="agents-home-roster" aria-label={HOME_COPY.yourAgents}>
            <header className="work-overview-group-heading">
              <Icon icon={OverviewGlyph} size={16} />
              <h3>{HOME_COPY.yourAgents}</h3>
              <Count value={totalAgentsCount} />
              {online && (
                <div className="agents-roster-head-actions">
                  {shell.catalog?.features?.teamPresets && (
                    <Button size="xs" variant="ghost" icon={AgentsGlyph} onClick={() => shell.openSettings('teams')}>
                      {SHELL_COPY.teamPresets}
                    </Button>
                  )}
                  {canCreateRoom && (
                    <Button size="xs" variant="outline" icon={PlusGlyph} onClick={() => setCreatingRoom(true)}>
                      {ROOM_COPY.newRoom}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={PlusGlyph}
                    className="agents-roster-add"
                    onClick={() => shell.openMyAgent({ id: 'new' })}>
                    {COPY.newAgent}
                  </Button>
                </div>
              )}
            </header>
            <ul className="agents-roster-cards">
              {liveAgents.map(row => {
                const summary = findAgent(snapshot, row.id)
                const workTarget = summary?.workComputer
                const boundComputer = workTarget
                  ? shell.desktopComputers?.computers.find(item => !item.local && item.hostId === workTarget.hostId)
                  : undefined
                const canDirectRemote = Boolean(
                  workTarget
                  && boundComputer
                  && boundComputer.state === 'online'
                  && !needsOwnWindow(boundComputer)
                  && snapshot.agentChats?.[row.id]?.state !== 'ready'
                  && row.topics.length === 0,
                )
                const cardHarness =
                  summary && !workTarget ? shell.catalog?.harnesses.find(item => item.id === summary.harnessId) : undefined
                const wb = workbenches.get(row.id)
                const needs = wb?.needsYouCount ?? 0
                const caps = workTarget
                  ? []
                  : [
                      ...(summary?.canDispatchCode ? [HOME_COPY.capCode] : []),
                      ...(summary?.canUseGitHub ? [HOME_COPY.capGitHub] : []),
                      ...(summary?.canSearchWeb ? [HOME_COPY.capWeb] : []),
                    ]
                return (
                  <li key={row.id} className="agent-overview-card" data-overview-agent={row.id}>
                    <div className="agent-overview-card-head">
                      <AgentAvatar avatar={row.avatar} size={32} state={row.state} />
                      <div className="agent-overview-card-info">
                        <strong className="agent-overview-card-name">
                          <VisibleText text={row.name} />
                        </strong>
                        {workTarget ? (
                          <span className="agent-overview-card-duty">
                            <span className="agents-home-computer-chip">{boundComputer?.name ?? COPY.workComputer}</span>
                          </span>
                        ) : (
                          row.duty && (
                            <span className="agent-overview-card-duty">
                              <VisibleText text={row.duty} />
                            </span>
                          )
                        )}
                      </div>
                      {needs > 0 ? (
                        <StatusWord tone="warn">{HOME_COPY.needsBadge(needs)}</StatusWord>
                      ) : row.state === 'running' ? (
                        <StatusWord tone="running">{HOME_COPY.runningBadge}</StatusWord>
                      ) : null}
                    </div>
                    {(cardHarness || caps.length > 0) && (
                      <div className="agent-overview-card-caps">
                        {cardHarness && (
                          <span className="agent-wb-cap agent-overview-harness">
                            <HarnessTile harness={cardHarness} size={14} />
                            <span>{harnessName(cardHarness)}</span>
                          </span>
                        )}
                        {caps.map(cap => (
                          <span key={cap} className="agent-wb-cap">
                            {cap}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="agent-overview-card-actions">
                      <Button
                        size="xs"
                        variant={needs > 0 ? 'outline' : 'ghost'}
                        icon={OverviewGlyph}
                        onClick={() =>
                          canDirectRemote && workTarget
                            ? shell.navigateComputer(workTarget.hostId, {
                                kind: 'agent',
                                agentId: workTarget.agentId,
                                tab: 'home',
                              })
                            : shell.openMyAgent({ id: row.id, tab: 'home' })
                        }>
                        {HOME_COPY.openHome}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={MessageGlyph}
                        onClick={() => {
                          if (canDirectRemote && workTarget) {
                            shell.navigateComputer(workTarget.hostId, { kind: 'agent', agentId: workTarget.agentId })
                            return
                          }
                          const chat = personalChat(snapshot, row.id)
                          if (chat?.state === 'empty') askDelegateFocus()
                          shell.openMyAgent({ id: row.id, tab: 'delegate' })
                        }}>
                        {HOME_COPY.openChat}
                      </Button>
                    </div>
                  </li>
                )
              })}
              {remoteActivity.agents.map(({ key, hostId, computerName, agent }) => (
                <li key={key} className="agent-overview-card" data-overview-remote-agent={`${hostId}:${agent.id}`}>
                  <div className="agent-overview-card-head">
                    <RemoteAgentAvatar
                      agent={{ name: agent.name, ...(agent.avatar ? { avatar: agent.avatar } : {}) }}
                      size={32}
                      state={agent.status}
                    />
                    <div className="agent-overview-card-info">
                      <strong className="agent-overview-card-name">
                        <VisibleText text={agent.name} />
                      </strong>
                      <span className="agent-overview-card-duty">
                        <span className="agents-home-computer-chip">{computerName}</span>
                      </span>
                    </div>
                    {agent.status === 'waiting' ? (
                      <StatusWord tone="warn">{HOME_COPY.remoteWaiting}</StatusWord>
                    ) : agent.status === 'failed' ? (
                      <StatusWord tone="failed">{HOME_COPY.remoteFailed}</StatusWord>
                    ) : agent.status === 'running' ? (
                      <StatusWord tone="running">{HOME_COPY.runningBadge}</StatusWord>
                    ) : null}
                  </div>
                  <div className="agent-overview-card-actions">
                    <Button
                      size="xs"
                      variant={agent.status === 'waiting' ? 'outline' : 'ghost'}
                      icon={OverviewGlyph}
                      onClick={() => shell.navigateComputer(hostId, { kind: 'agent', agentId: agent.id, tab: 'home' })}>
                      {HOME_COPY.openHome}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={MessageGlyph}
                      onClick={() => shell.navigateComputer(hostId, { kind: 'agent', agentId: agent.id })}>
                      {HOME_COPY.openChat}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!compact && activeRooms.length > 0 && (
          <section className="agents-home-rooms" aria-label={ROOM_COPY.rooms}>
            <header className="work-overview-group-heading">
              <Icon icon={MessageGlyph} size={16} />
              <h3>{ROOM_COPY.rooms}</h3>
              <Count value={activeRooms.length} />
            </header>
            <ul className="work-overview-list agent-inbox-list">
              {activeRooms.slice(0, OVERVIEW_ROWS).map(room => {
                const speakers = activeSpeakersOf(room)
                const knownAgents = snapshot.customAgents !== undefined
                const liveMemberIds = knownAgents ? room.memberIds.filter(id => findAgent(snapshot, id) !== undefined) : room.memberIds
                const memberAvatars = liveMemberIds.slice(0, 3).map(id => findAgent(snapshot, id)?.avatar ?? ('unknown' as const))
                return (
                  <li key={room.id}>
                    <button
                      type="button"
                      className="agent-wb-row agent-wb-row-main agents-home-room-row"
                      onClick={() => shell.openAgentRoom(room.id)}>
                      <span className="agent-room-avatar-overlap" aria-hidden="true">
                        {memberAvatars.map((avatar, index) => (
                          <AgentAvatar key={`${room.id}:${index}`} avatar={avatar} size={22} />
                        ))}
                      </span>
                      <span className="agent-wb-row-text">
                        <span className="agent-wb-row-title">
                          <VisibleText text={room.title} />
                        </span>
                        <span className="agent-wb-row-meta">
                          <span>{ROOM_COPY.memberCount(liveMemberIds.length)}</span>
                          <time dateTime={room.updatedAt}>{whenWords(room.updatedAt, now)}</time>
                        </span>
                      </span>
                      {speakers.length > 0 && <StatusWord tone="running">{HOME_COPY.runningBadge}</StatusWord>}
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </button>
                  </li>
                )
              })}
            </ul>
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
                const target = run.sessionId ? agentIndex(snapshot).tasks.get(run.sessionId) : undefined
                const session = target?.automationId === automation.id ? target : undefined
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
        {attentionTotal === 0
          && runningTotal === 0
          && (recent
            ? !compact && (
                <section aria-label={COPY.recentChat} className="agents-home-resume">
                  <header className="work-overview-group-heading">
                    <Icon icon={MessageGlyph} size={16} />
                    <h3>{COPY.recentChat}</h3>
                  </header>
                  <div className="agent-inbox-list">
                    <WorkRow
                      title={recent.title || COPY.untitled}
                      agent={rowFor(rows, recent)}
                      at={recent.updatedAt}
                      now={now}
                      action={() => {
                        const owner = topicOwner(recent)
                        if (owner && shell.delegation.pendingFor(owner) !== null) shell.openMyAgent({ id: owner })
                        else shell.choose(recent.id)
                      }}
                      link={COPY.continueChat}
                    />
                  </div>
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
              : !incoming.length
                && !activeRooms.length
                && !results.length
                && !upcoming.length && (
                  <>
                    {first ? <FirstTask shell={shell} row={first} /> : <NoAgents shell={shell} />}
                    <BotWords />
                  </>
                ))}
        <ExternalMessages shell={shell} showOwner />
        {(upcoming.length > 0 || remoteActivity.upcoming.length > 0) && (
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
              {remoteActivity.upcoming.slice(0, OVERVIEW_ROWS).map(item => (
                <li key={item.key}>
                  <Button
                    variant="ghost"
                    className="agents-home-schedule-row"
                    onClick={() => {
                      if (item.agentId) shell.navigateComputer(item.hostId, { kind: 'agent', agentId: item.agentId, tab: 'schedules' })
                      else shell.switchToComputer(item.hostId)
                    }}>
                    <Icon icon={ScheduleGlyph} size={16} />
                    <span className="agents-home-schedule-text">
                      <span className="work-overview-row-title">
                        <VisibleText text={item.name} />
                      </span>
                      <span className="work-overview-row-context">
                        <span className="agents-home-computer-chip">
                          {item.computerName}
                          {item.timezone ? ` · ${item.timezone}` : ''}
                        </span>
                        {item.agentName && (
                          <span>
                            <VisibleText text={item.agentName} />
                          </span>
                        )}
                        <time dateTime={item.at}>{whenWords(item.at, now)}</time>
                      </span>
                    </span>
                    <span className="agents-home-link">
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {compact && <AgentsSpaceList shell={shell} page resume={!attention.length && !running.length ? recent : undefined} />}
        {creatingRoom && (
          <AgentRoomCreateDialog
            shell={shell}
            onClose={() => setCreatingRoom(false)}
            onCreated={roomId => {
              setCreatingRoom(false)
              shell.openAgentRoom(roomId)
            }}
          />
        )}
      </div>
    </div>
  )
}
