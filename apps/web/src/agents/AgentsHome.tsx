import { useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'

import { needsOwnWindow, waitKindOf, type TaskSummary } from '@latch-code/protocol'
import {
  Button,
  CodeGlyph,
  CommitGlyph,
  Count,
  ChevronDownGlyph,
  ChevronRightGlyph,
  Hint,
  Icon,
  IconButton,
  MoreGlyph,
  MessageGlyph,
  OverviewGlyph,
  PinGlyph,
  PlusGlyph,
  RunningGlyph,
  ScheduleGlyph,
  Skeleton,
  StatusWord,
  WaitingGlyph,
} from '@latch-code/ui'
import { Menu } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { OnStage } from '../shell/OnStage.tsx'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { SHELL_COPY } from '../shell/copy.ts'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { topicSourceChip } from './TopicSourceChip.tsx'
import { needsYouBeside, needsYouCount, needsYouIn } from '../core/needsYou.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { DelegatedAttention, delegatedAttention } from './DelegatedAttention.tsx'
import { UnaskedWord } from './UnaskedMark.tsx'
import { BatchApprovalAction } from './BatchApprovalAction.tsx'
import { AgentAvatar, AgentsGlyph } from './AgentAvatar.tsx'
import { RemoteAgentAvatar } from './ComputerAgents.tsx'
import { currentShell } from '../core/shell.ts'
import { readPreferences } from '../preferences.ts'
import { BotWords } from './BotWords.tsx'
import { MoreFold } from './MoreFold.tsx'
import { NeedsYouRow } from './NeedsYouRow.tsx'
import { SourceReplyDialog, type SourceReplyTarget } from './SourceReplies.tsx'
import { ExternalMessages, visibleInboxRuns } from './ExternalMessages.tsx'
import { agentOpening } from './AgentChat.tsx'
import { ChatReturn } from './AgentSessionResult.tsx'
import { FollowUp, followUpDraft, nextWorkItem } from './FollowUp.tsx'
import { LearningOverview } from './LearningOverview.tsx'
import { OverviewRoster, type OverviewEntry } from './OverviewRoster.tsx'
import { AgentsSpaceList, hasChatDraft, shellRoster } from './AgentsSpaceList.tsx'
import { agentIndex } from './agentIndex.ts'
import { AGENT_DELIVERY_COPY, agentCalendar, findAgent, listedAgentMap, readsAgents, RUN_WORDS } from './model.ts'
import { personalChat, topicOwner } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { LockedAgents } from './parts.tsx'
import { addressable, agentsOverview, defaultAddressee, latestPersonalChat, OVERVIEW_ROWS, rowFor, type RosterRow } from './roster.ts'
import { needsReview, scheduleOverview, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY as COPY } from './spaceCopy.ts'
import { STARTER_TEMPLATES, TemplatePill } from './TemplatePill.tsx'
import { agentTemplates } from './templates.ts'
import { hasOverviewDraft, OverviewDraft } from './OverviewDraft.tsx'
import { useAutoFold } from './useAutoFold.ts'
import { agentWorkbenchData, canSuggestDraft, latestChatReturn } from './workbench.ts'
import { unreachableWords } from './connection.ts'
import { AgentRoomCreateDialog } from './rooms/AgentRoomCreateDialog.tsx'
import { activeSpeakersOf, localAgentsOf, ROOM_COPY, roomInboxItems, roomsEnabled } from './rooms/roomsModel.ts'

const HOME_COPY = defineCopy(
  {
    onboardTitle: '想先交给 Agent 什么事？',
    onboardLead: '选模板或从空白开始',
    onboardTemplates: '选择模板',
    moreTemplates: (n: number) => `再看 ${formatNumber(n)} 个模板`,
    fewerTemplates: '收起更多模板',
    yourAgents: '你的 Agent',
    keepChatting: '接着聊',
    today: '今天',
    actions: '总览操作',
    approvals: (n: number) => `${formatNumber(n)} 个对话需要你审批`,
    questions: (n: number) => `${formatNumber(n)} 个对话需要你回答`,
    other: (n: number) => `${formatNumber(n)} 项待查看`,
    working: (n: number) => `${formatNumber(n)} 项进行中`,
    partial: '只显示已同步的任务',
    pendingProposals: (count: number) => `${formatNumber(count)} 条待确认提议`,
    pendingReplies: (count: number) => `${formatNumber(count)} 条待审回复`,
    reviewReply: '审阅草稿',
    pendingReach: (count: number) => `${formatNumber(count)} 条外面来的消息，需要你确认接不接`,
    reviewInHome: '去主页处理',
    deliveryReady: '交付草稿就绪',
    goDeliver: '去交付',
    startFailed: '任务启动失败',
    startUnknown: '任务启动结果未知',
    runningCode: '任务运行中',
    codeTask: '任务',
    goChat: '去对话',
    checkSchedule: '查看定时记录',
    needsBadge: (count: number) => `${formatNumber(count)} 项需要你`,
    runningBadge: '运行中',
    remoteWaiting: '需要你',
    remoteFailed: '运行失败',
    remoteRunning: '运行中',
    resultsToCheck: (n: number) => `${formatNumber(n)} 个定时结果要核对`,
    inFold: {
      draft: '任务草稿',
      returned: '最近交回',
      follow: '建议跟进',
      results: (n: number) => `${formatNumber(n)} 个定时结果`,
      external: (n: number) => `${formatNumber(n)} 个外部对话`,
      rooms: (n: number) => `${formatNumber(n)} 个聊天室`,
      next: (n: number) => `${formatNumber(n)} 个下次运行`,
      skills: '最近的技能',
      words: '词语对照',
    },
  },
  {
    onboardTitle: 'What would you like to get done?',
    onboardLead: 'Pick a regular task or start from scratch.',
    onboardTemplates: 'Choose a template',
    moreTemplates: (n: number) => plural(n, { one: 'Show {n} more template', other: 'Show {n} more templates' }),
    fewerTemplates: 'Show fewer templates',
    yourAgents: 'Your Agents',
    keepChatting: 'Continue chatting',
    today: 'Today',
    actions: 'Overview actions',
    approvals: (n: number) => plural(n, { one: '{n} chat awaiting approval', other: '{n} chats awaiting approval' }),
    questions: (n: number) => plural(n, { one: '{n} chat awaiting a reply', other: '{n} chats awaiting a reply' }),
    other: (n: number) => plural(n, { one: '{n} item to check', other: '{n} items to check' }),
    working: (n: number) => plural(n, { one: '{n} in progress', other: '{n} in progress' }),
    partial: 'Only synced tasks are shown',
    pendingProposals: (count: number) => plural(count, { one: '{n} pending proposal', other: '{n} pending proposals' }),
    pendingReplies: (count: number) => plural(count, { one: '{n} reply to review', other: '{n} replies to review' }),
    reviewReply: 'Review draft',
    pendingReach: (count: number) => plural(count, { one: '{n} outside request to decide', other: '{n} outside requests to decide' }),
    reviewInHome: 'Review in Home',
    deliveryReady: 'Delivery draft ready',
    goDeliver: 'Deliver',
    startFailed: 'Task failed to start',
    startUnknown: 'Task start unknown',
    runningCode: 'Task running',
    codeTask: 'Task',
    goChat: 'Open chat',
    checkSchedule: 'View run history',
    needsBadge: (count: number) => plural(count, { one: '{n} needs you', other: '{n} need you' }),
    runningBadge: 'Running',
    remoteWaiting: 'Needs you',
    remoteFailed: 'Run failed',
    remoteRunning: 'Running',
    resultsToCheck: (n: number) => plural(n, { one: '{n} scheduled result to check', other: '{n} scheduled results to check' }),
    inFold: {
      draft: 'Task draft',
      returned: 'Last return',
      follow: 'Suggested follow-up',
      results: (n: number) => plural(n, { one: '{n} scheduled result', other: '{n} scheduled results' }),
      external: (n: number) => plural(n, { one: '{n} external chat', other: '{n} external chats' }),
      rooms: (n: number) => plural(n, { one: '{n} chat room', other: '{n} chat rooms' }),
      next: (n: number) => plural(n, { one: '{n} upcoming run', other: '{n} upcoming runs' }),
      skills: 'Recent skills',
      words: 'Word list',
    },
  },
)

const overviewActions: ComponentProps<typeof Menu>['trigger'] = props => (
  <IconButton {...props} size="sm" icon={MoreGlyph} label={HOME_COPY.actions} />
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
  session,
}: {
  title: string
  agent: RosterRow | undefined
  at: string
  now: number
  action?: (control: HTMLElement) => void
  status?: ReactNode
  link?: string
  /** The session this row opens with a way back to it. */
  session?: string | undefined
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
    <Button
      variant="ghost"
      className="agents-home-schedule-row"
      data-delegated-session={session}
      onClick={event => action(event.currentTarget)}>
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
  const { recent, recentAt } = latestPersonalChat(snapshot, agents)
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
  return { attention, delegated, running, results, upcoming, recent, recentAt, orphanReplies }
}

/** A Host with no Agents: clear onboarding with quick-start role templates and explicit creation. */
export function NoAgents({ shell }: { shell: Pick<ShellState, 'access' | 'connection' | 'openMyAgent' | 'snapshot'> }) {
  const canCreate = shell.access.scopes.has('run')
  const unreachable = unreachableWords(shell.connection, shell.snapshot.hostName)
  const offline = unreachable !== undefined
  const title = useId()
  const templates = agentTemplates()
  const [more, setMore] = useState(false)
  const extraId = useId()
  const firstExtra = useRef<HTMLButtonElement>(null)
  const visible = more ? templates : templates.slice(0, STARTER_TEMPLATES)
  return (
    <section className="agents-first-task agents-no-agents" aria-labelledby={title} data-empty="agents">
      <div className="agents-onboard-heading">
        <AgentAvatar avatar="unknown" size={48} />
        <h2 id={title}>{canCreate ? HOME_COPY.onboardTitle : COPY.noAgents}</h2>
      </div>
      {canCreate ? (
        <>
          <div className="agents-onboard-actions">
            <p className="agents-onboard-lead">{HOME_COPY.onboardLead}</p>
            <Button
              variant="outline"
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
            <ul className="agents-onboard-pills" id={extraId}>
              {visible.map((template, index) => (
                <TemplatePill
                  key={template.id}
                  template={template}
                  disabled={offline}
                  buttonRef={index === STARTER_TEMPLATES ? firstExtra : undefined}
                  onPick={id => shell.openMyAgent({ id: 'new', template: id })}
                />
              ))}
            </ul>
            {templates.length > STARTER_TEMPLATES && (
              <Button
                variant="ghost"
                className="agents-more-templates"
                icon={ChevronDownGlyph}
                aria-expanded={more}
                aria-controls={extraId}
                onClick={event => {
                  if (!more && event.detail === 0 && !offline) {
                    requestAnimationFrame(() => firstExtra.current?.focus())
                  }
                  setMore(!more)
                }}>
                {more ? HOME_COPY.fewerTemplates : HOME_COPY.moreTemplates(templates.length - STARTER_TEMPLATES)}
              </Button>
            )}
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
  const resume = canAddress && hasChatDraft(shell, row)
  const starters =
    canAddress && !resume && canRun && online && chat?.state !== 'starting' && !pending ? agentOpening(shell, owner).slice(0, 3) : []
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
      {canAddress && (
        <Button
          variant={starters.length ? 'ghost' : 'primary'}
          icon={MessageGlyph}
          onClick={() => {
            if (chat?.state === 'empty' && !pending) askDelegateFocus()
            shell.openMyAgent({ id: owner })
          }}>
          {resume ? COPY.continueDraft : COPY.startChat}
        </Button>
      )}
      {blocked && canRun && repair && <Button onClick={repair}>{COPY.configureHarness}</Button>}
    </section>
  )
}

// Each visible session is one decision destination even if several tools are waiting there.
export function todayBrief(attention: readonly TaskSummary[], asking: ReadonlySet<string>, total: number, running: number) {
  let approvals = 0
  let questions = 0
  for (const task of attention) {
    const kind = waitKindOf(task, { approval: asking.has(task.id) }) ?? task.board?.reason
    if (kind === 'approval') approvals++
    if (kind === 'question') questions++
  }
  const other = total - approvals - questions
  return [
    approvals && HOME_COPY.approvals(approvals),
    questions && HOME_COPY.questions(questions),
    other > 0 && HOME_COPY.other(other),
    running && HOME_COPY.working(running),
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Three things in every layout: what needs the person, what runs, and the chats to go on with. The rest is in 「更多」. */
export function AgentsHome({
  shell,
  compact = false,
  active = true,
  footer,
}: {
  shell: ShellState
  compact?: boolean
  active?: boolean
  footer?: ReactNode
}) {
  const { snapshot } = shell
  const now = useMinuteClock()
  const online = shell.connection === 'connected' && shell.access.scopes.has('run')
  const { attention, delegated, running, results, upcoming, recent, recentAt, orphanReplies } = useMemo(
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
  const [allResults, setAllResults] = useState(false)
  const [creatingRoom, setCreatingRoom] = useState(false)
  const [wordsOpen, setWordsOpen] = useState(() => readPreferences().botWordsDismissed !== true)
  const [reply, setReply] = useState<SourceReplyTarget & { owner: string; authority: string }>()
  const mayReview =
    !locked && snapshot.device.status === 'active' && shell.access.scopes.has('view') && shell.catalog?.features?.sourceReplies === true
  // Keep the same receipt after a decision removes it from the queue. A different device, owner or topic cannot inherit it.
  const reviewing =
    reply
    && mayReview
    && active
    && !shell.board
    && shell.route.entry === 'agents'
    && reply.authority === snapshotAuthority(snapshot)
    && topicOwner(agentIndex(snapshot).tasks.get(reply.sessionId)) === reply.owner
    && !!findAgent(snapshot, reply.owner)
  if (reply && !reviewing) setReply(undefined)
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
  const firstId = defaultAddressee(rows)
  const first = rows.find(row => row.id === firstId)
  const last = recent && liveAgents.find(row => row.id === topicOwner(recent))
  const activeDecision = attention.some(task => task.id === opened) ? opened : attention.find(task => !delegated.has(task.id))?.id
  const agentOf = (automation: { customAgentId?: string }) => rows.find(row => row.id === automation.customAgentId)
  // What has no row above but is counted here: a followed conversation's reminder, a paused schedule and the like.
  const beside = useMemo(() => {
    if (locked) return []
    const { deliveries, failedStarts, held } = extraAttention
    const drawn = new Set([
      ...shell.stopping,
      ...attention.map(task => task.id),
      ...roomInbox.map(item => item.roomId),
      ...[deliveries, failedStarts, held].flatMap(rows => rows.flatMap(({ item }) => item.target?.id ?? [])),
    ])
    return needsYouBeside(needsYouIn(shell.needsYouHere, { overview: true }), drawn)
  }, [locked, shell.needsYouHere, shell.stopping, attention, roomInbox, extraAttention])
  const attentionRows =
    attention.length
    + roomInbox.length
    + beside.length
    + orphanReplies.length
    + extraAttention.proposals.length
    + extraAttention.deliveries.length
    + extraAttention.failedStarts.length
    + extraAttention.held.length
    + remoteActivity.attention.length
  // The rows are laid out here; how many things they are is the window's one number. Another computer's directory says
  // only which of its Agents and rooms wait, so each of those is one.
  const attentionTotal = attentionRows && needsYouCount(shell.needsYouHere, { overview: true }) + remoteActivity.attention.length
  const runningTotal = running.length + runningRooms.length + extraAttention.runningDelegated.length + remoteActivity.running.length
  const inboxRuns = frozen ? undefined : visibleInboxRuns(incoming, running, shell.stopping)
  const quiet = attentionRows === 0 && runningTotal === 0
  const showAttentionHeading = attentionTotal > 1 || runningTotal > 0
  const interrupted = recent?.status === 'interrupted' || recent?.runOutcome === 'interrupted'
  const canSuggest =
    !locked
    && quiet
    && online
    && !incoming.length
    && !results.some(({ run }) => needsReview(run))
    && !!last
    && !last.workComputer
    && !last.unavailable
    && !!recent
    && (recent.status === 'idle' || recent.status === 'interrupted')
    && !!snapshot.tasksComplete
    && shell.access.scopes.has('view')
    && !hasChatDraft(shell, last)
  // The editor owns its text. Re-reading it on a background snapshot would move the focused field and reset Undo.
  const source = canSuggest && !interrupted ? recent.id : undefined
  const follow = useMemo(() => (source ? nextWorkItem(snapshot, source) : undefined), [source, snapshot])
  const followText = useMemo(() => follow && followUpDraft(follow.item, follow.owner), [follow])
  const returned =
    active && shell.route.entry === 'agents' && !shell.board && source && last && !follow ? latestChatReturn(snapshot, last.id) : undefined
  const toCheck = results.filter(({ run }) => needsReview(run)).length
  const unverified = incoming.reduce((sum, group) => sum + group.unknownCount, 0)
  const unsent = shell.access.scopes.has('run') && rawLiveAgents.some(row => hasOverviewDraft(shell, row))
  // Typing does not render this page, so an unsent draft opens the fold on arrival and not again when it is shut.
  const [unsentOnArrival] = useState(unsent)
  const [more, setMore] = useAutoFold(toCheck > 0 || unverified > 0, shell.restoringHomeMore ?? (unsentOnArrival ? 'draft' : undefined))
  if (locked)
    return (
      <div className="workbench-home agents-home">
        <LockedAgents />
      </div>
    )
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
  const idle = quiet && !recent && !results.length && !upcoming.length
  const nothingYet = idle && !incoming.length && !activeRooms.length
  // After another Agent is removed or a request settles, keep an unfinished task reachable.
  const draftShown =
    shell.access.scopes.has('run')
    && (!!recent || attentionTotal > 0 || runningTotal > 0 || results.length > 0 || liveAgents.length > 1 || unsent)
  const roomsShown = !compact && activeRooms.length > 0
  const nextRuns = upcoming.length + remoteActivity.upcoming.length
  const learning =
    !shell.board
    && shell.connection === 'connected'
    && !!shell.catalog?.features?.agentLearningOverview
    && shell.access.scopes.has('view')
    && !!snapshot.customAgents?.some(agent => agent.learningRevision !== undefined && !agent.workComputer)
  const skillsUsed = learning && !!snapshot.customAgents?.some(agent => agent.hasSkillUses && !agent.workComputer)
  // On a phone the idle rest of a long list folds, so a real suggestion in 「更多」 stays in reach.
  const focusChats = !!recent && quiet && shell.connection === 'connected' && !incoming.length && (!!follow || !!returned || skillsUsed)
  const words = wordsOpen && nothingYet && snapshot.customAgents !== undefined && totalAgentsCount <= 1
  // The page's header offers it wherever the header shows its actions.
  const teamsInFold = online && !!first && !showAgentCards && shell.catalog?.features?.teamPresets === true
  const moreWarning = toCheck > 0 ? HOME_COPY.resultsToCheck(toCheck) : unverified > 0 ? COPY.unverified(unverified) : undefined
  // A few words are a hint; the whole list is one press away.
  const { inFold } = HOME_COPY
  const inside = [
    unsent && inFold.draft,
    returned && inFold.returned,
    follow && inFold.follow,
    results.length > 0 && inFold.results(results.length),
    incoming.length > 0 && inFold.external(incoming.length),
    roomsShown && inFold.rooms(activeRooms.length),
    nextRuns > 0 && inFold.next(nextRuns),
    skillsUsed && inFold.skills,
    draftShown && !unsent && inFold.draft,
    teamsInFold && SHELL_COPY.teamPresets,
    words && inFold.words,
    footer && COPY.allTopics,
  ].filter(Boolean)
  function overviewEntries(): OverviewEntry[] {
    const entries: OverviewEntry[] = []
    for (const row of liveAgents) {
      const target = findAgent(snapshot, row.id)?.workComputer
      const computer = target && shell.desktopComputers?.computers.find(item => !item.local && item.hostId === target.hostId)
      const chat = personalChat(snapshot, row.id)
      const direct =
        target && computer?.state === 'online' && !needsOwnWindow(computer) && chat?.state !== 'ready' && !row.topics.length
          ? target
          : undefined
      const wb = workbenches.get(row.id)
      const needs = needsYouCount(shell.needsYouHere, { agent: row.id })
      const current = chat?.state === 'ready' ? agentIndex(snapshot).tasks.get(chat.sessionId) : undefined
      const continued = recent && current === recent ? recent : undefined
      const topic = continued
        ? continued.title || COPY.untitled
        : wb?.attentionSessions[0]?.title
          || wb?.runningSessions[0]?.title
          || (current && !current.archived && topicOwner(current) === row.id && !target ? current.title : undefined)
      const draft = hasChatDraft(shell, row)
      const entry: OverviewEntry = {
        id: row.id,
        name: row.name,
        avatar: <AgentAvatar avatar={row.avatar} size={24} state={row.state} />,
        computer: target ? (computer?.name ?? COPY.workComputer) : undefined,
        topic,
        duty: target ? undefined : row.duty,
        draft,
        firstDraft: chat?.state === 'empty' && draft,
        recentTime: continued ? whenWords(recentAt, now) : undefined,
        reply:
          continued
          && !target
          && shell.connection === 'connected'
          && shell.access.scopes.has('view')
          && chat?.state === 'ready'
          && chat.lastMessage?.role === 'assistant'
            ? chat.lastMessage.preview
            : undefined,
        status:
          needs > 0 ? (
            <StatusWord tone="warn">{HOME_COPY.needsBadge(needs)}</StatusWord>
          ) : row.state === 'running' ? (
            <StatusWord tone="running">{HOME_COPY.runningBadge}</StatusWord>
          ) : undefined,
        chat: () => {
          if (direct) return shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId })
          if (continued && shell.delegation.pendingFor(row.id) === null)
            return shell.choose(continued.id, draft ? shell.focusChatDraft : undefined)
          if (chat?.state === 'empty') askDelegateFocus()
          shell.openMyAgent({ id: row.id, tab: 'delegate' })
          if (draft && chat?.state === 'ready') shell.focusChatDraft?.()
        },
        home: () =>
          direct
            ? shell.navigateComputer(direct.hostId, { kind: 'agent', agentId: direct.agentId, tab: 'home' })
            : shell.openMyAgent({ id: row.id, tab: 'home' }),
      }
      entries.push(entry)
    }
    for (const { hostId, computerName, agent } of remoteActivity.agents) {
      entries.push({
        id: hostId + ':' + agent.id,
        remote: true,
        name: agent.name,
        computer: computerName,
        avatar: (
          <RemoteAgentAvatar
            agent={{ name: agent.name, ...(agent.avatar ? { avatar: agent.avatar } : {}) }}
            size={24}
            state={agent.status}
          />
        ),
        status:
          agent.status === 'waiting' ? (
            <StatusWord tone="warn">{HOME_COPY.remoteWaiting}</StatusWord>
          ) : agent.status === 'failed' ? (
            <StatusWord tone="failed">{HOME_COPY.remoteFailed}</StatusWord>
          ) : agent.status === 'running' ? (
            <StatusWord tone="running">{HOME_COPY.remoteRunning}</StatusWord>
          ) : undefined,
        chat: () => shell.navigateComputer(hostId, { kind: 'agent', agentId: agent.id }),
        home: () => shell.navigateComputer(hostId, { kind: 'agent', agentId: agent.id, tab: 'home' }),
      })
    }
    return entries
  }
  return (
    <div className={compact ? 'settings-scroll agents-home agents-home-compact' : 'workbench-home agents-home'}>
      <div className={compact ? 'settings-content agents-root agents-home-content' : 'agents-home-content'}>
        {!compact && shell.route.entry === 'agents' && <ConnectionBanners shell={shell} />}
        {(showAgentCards || attentionTotal > 0 || runningTotal > 0) && (
          <header className="agent-today">
            <div className="agent-today-title">
              <h2>{frozen ?? HOME_COPY.today}</h2>
              {!compact && !frozen && <time>{agentCalendar(now)}</time>}
            </div>
            {/* 新建 Agent is not here: the sidebar, the title row or the rail shows it wherever this header does. */}
            {showAgentCards && online && (canCreateRoom || shell.catalog?.features?.teamPresets) && (
              <Menu
                label={HOME_COPY.actions}
                placement="bottom-end"
                sections={() => [
                  {
                    id: 'overview',
                    items: [
                      ...(canCreateRoom ? [{ id: 'room', label: ROOM_COPY.newRoom, onSelect: () => setCreatingRoom(true) }] : []),
                      ...(shell.catalog?.features?.teamPresets
                        ? [{ id: 'teams', label: SHELL_COPY.teamPresets, onSelect: () => shell.openSettings('teams') }]
                        : []),
                    ],
                  },
                ]}
                trigger={overviewActions}
              />
            )}
            {(attentionTotal > 0 || runningTotal > 0 || !snapshot.tasksComplete) && (
              <div className="agent-today-counts">
                {attentionTotal + runningTotal > 0 && (
                  <span>{todayBrief(attention, agentIndex(snapshot).asking, attentionTotal, runningTotal)}</span>
                )}
                {!snapshot.tasksComplete && <small>{HOME_COPY.partial}</small>}
              </div>
            )}
          </header>
        )}
        {attentionRows > 0 && (
          <section className="work-overview work-overview-group agents-home-waiting" data-group="attention" aria-label={COPY.needsYou}>
            <div className={showAttentionHeading ? 'work-overview-group-heading' : undefined}>
              {showAttentionHeading && (
                <>
                  <Icon icon={WaitingGlyph} size={16} />
                  <h3>{COPY.needsYou}</h3>
                  {attentionTotal > 0 && <Count value={attentionTotal} />}
                </>
              )}
              <BatchApprovalAction shell={shell} tasks={batchApprovalTasks} agentNameFor={task => rowFor(rows, task)?.name} />
            </div>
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
                    link={HOME_COPY.goChat}
                  />
                </li>
              ))}
              {extraAttention.held.map(({ row, item }) => {
                const { sourceSessionId } = item.handoff
                const draft = canSuggestDraft(shell, row.id, sourceSessionId)
                return (
                  <li key={`held:${item.handoff.id}`}>
                    <WorkRow
                      title={item.target?.title || HOME_COPY.codeTask}
                      agent={row}
                      at={item.handoff.agentDelivery?.since ?? item.handoff.updatedAt}
                      now={now}
                      action={() =>
                        draft ? shell.fillAgentDraft(row.id, AGENT_DELIVERY_COPY.handNowDraft) : shell.choose(sourceSessionId)
                      }
                      status={<StatusWord tone="warn">{AGENT_DELIVERY_COPY.carry}</StatusWord>}
                      link={draft ? AGENT_DELIVERY_COPY.handInChat : HOME_COPY.goChat}
                    />
                  </li>
                )
              })}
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
              {beside.map(item => (
                <li key={item.key}>
                  <NeedsYouRow shell={shell} item={item} now={now} agent={rows.find(row => item.agents.includes(row.id))} />
                </li>
              ))}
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
              {extraAttention.proposals.map(({ row, kind, title }) => {
                const drafts =
                  kind === 'reply' && mayReview && snapshot.tasksComplete && !row.workComputer && shell.connection === 'connected'
                    ? workbenches.get(row.id)?.replyDrafts
                    : undefined
                const only = drafts?.length === 1 ? drafts[0] : undefined
                return (
                  <li key={`${kind}:${row.id}`}>
                    <Button
                      variant="ghost"
                      className="agents-home-schedule-row"
                      aria-haspopup={only ? 'dialog' : undefined}
                      onClick={() => {
                        if (only)
                          setReply({ id: only.id, sessionId: only.sessionId, owner: row.id, authority: snapshotAuthority(snapshot) })
                        else shell.openMyAgent({ id: row.id, tab: 'home' })
                      }}>
                      <AgentAvatar avatar={row.avatar} size={22} />
                      <span className="agents-home-schedule-text">
                        <span className="work-overview-row-title">{title}</span>
                        <span className="work-overview-row-context">
                          <VisibleText text={row.name} />
                        </span>
                      </span>
                      <Icon icon={only ? MessageGlyph : PinGlyph} size={14} />
                      <span className="agents-home-link">
                        {only ? HOME_COPY.reviewReply : HOME_COPY.reviewInHome}
                        <Icon icon={ChevronRightGlyph} size={14} />
                      </span>
                    </Button>
                  </li>
                )
              })}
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
                    session={item.target?.id}
                    action={control =>
                      item.target
                        ? shell.openAgentSession(item.target.id, control, 'session')
                        : shell.choose(item.handoff.targetSessionId ?? item.handoff.sourceSessionId)
                    }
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
          <OverviewRoster
            key={`roster:${shell.firstChatDraftScope}`}
            entries={overviewEntries()}
            label={recent ? HOME_COPY.keepChatting : HOME_COPY.yourAgents}
          />
        )}
        {idle && snapshot.customAgents === undefined && (
          <ul className="work-overview-list agents-home-loading" aria-busy="true" aria-label={COPY.reading}>
            {[0, 1, 2].map(row => (
              <li key={row}>
                <Skeleton width={36} height={36} />
                <Skeleton width="40%" height={16} />
              </li>
            ))}
          </ul>
        )}
        {nothingYet
          && snapshot.customAgents !== undefined
          && (first ? liveAgents.length <= 1 && <FirstTask shell={shell} row={first} /> : <NoAgents shell={shell} />)}
        {compact && <AgentsSpaceList shell={shell} page resume={quiet ? recent : undefined} focusChats={focusChats} />}
        {inside.length > 0 && (
          <MoreFold open={more} onOpenChange={setMore} warning={moreWarning} summary={inside.slice(0, 3).join(' · ')}>
            {results.length > 0 && (
              <section aria-label={COPY.scheduledResults}>
                <header className="work-overview-group-heading">
                  <Icon icon={OverviewGlyph} size={16} />
                  <h3>{COPY.scheduledResults}</h3>
                </header>
                <ul className="work-overview-list">
                  {(allResults ? results : results.slice(0, OVERVIEW_ROWS)).map(({ automation, run }) => {
                    const target = run.sessionId ? agentIndex(snapshot).tasks.get(run.sessionId) : undefined
                    const session = target?.automationId === automation.id ? target : undefined
                    const agent = agentOf(automation)
                    const history =
                      agent && addressable(agent) ? () => shell.openMyAgent({ id: agent.id, tab: 'schedules' }) : shell.openAgentSchedules
                    const tone =
                      run.state === 'failed' ? 'failed' : run.state === 'unknown' ? 'warn' : run.state === 'completed' ? 'done' : 'neutral'
                    return (
                      <li key={automation.id}>
                        <WorkRow
                          title={automation.name}
                          agent={session ? (rowFor(rows, session) ?? agent) : agent}
                          at={run.at}
                          now={now}
                          action={session ? () => shell.choose(session.id) : history}
                          link={session ? COPY.openResult : HOME_COPY.checkSchedule}
                          status={<StatusWord tone={tone}>{RUN_WORDS[run.state]}</StatusWord>}
                        />
                      </li>
                    )
                  })}
                </ul>
                <More total={results.length} open={allResults} onToggle={() => setAllResults(value => !value)} />
              </section>
            )}
            <ExternalMessages shell={shell} showOwner running={inboxRuns} />
            {returned && last && (
              <ChatReturn
                key={JSON.stringify([shell.firstChatDraftScope, returned.handoff.id, returned.handoff.updatedAt, returned.task.id])}
                shell={shell}
                result={returned}
                name={last.name}
                now={now}
              />
            )}
            {follow && (
              <FollowUp
                key={`${shell.firstChatDraftScope}:${follow.item.id}:${follow.item.revision}`}
                item={follow.item}
                name={follow.name}
                now={now}
                open={shell.openItem}
                draft={
                  followText && follow.item.from?.sessionId && canSuggestDraft(shell, follow.owner, follow.item.from.sessionId)
                    ? () => shell.fillAgentDraft(follow.owner, followText)
                    : undefined
                }
              />
            )}
            {draftShown && (
              <OverviewDraft
                key={shell.firstChatDraftScope}
                shell={shell}
                rows={rawLiveAgents}
                preferred={last?.id}
                followUp={canSuggest && !follow && !returned ? last.id : undefined}
                interrupted={interrupted}
              />
            )}
            {roomsShown && (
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
            {nextRuns > 0 && (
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
            {learning && (
              <OnStage away={!active || !more || shell.route.entry !== 'agents'} key={`learning:${shell.firstChatDraftScope}`}>
                <LearningOverview shell={shell} now={now} />
              </OnStage>
            )}
            {words && <BotWords fold={false} onDismissed={() => setWordsOpen(false)} />}
            {teamsInFold && (
              <Button variant="ghost" icon={AgentsGlyph} onClick={() => shell.openSettings('teams')}>
                {SHELL_COPY.teamPresets}
              </Button>
            )}
            {footer}
          </MoreFold>
        )}
        {reviewing && reply && <SourceReplyDialog key={reply.id} shell={shell} target={reply} onClose={() => setReply(undefined)} />}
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
