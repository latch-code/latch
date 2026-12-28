import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useMinuteClock } from '../core/hostClock.ts'
import {
  BranchGlyph,
  Button,
  ChevronDownGlyph,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CircleCheckGlyph,
  CodeGlyph,
  CommitGlyph,
  Count,
  EditGlyph,
  EmptyState,
  FolderGlyph,
  HistoryGlyph,
  Icon,
  IconButton,
  MessageGlyph,
  PlusGlyph,
  RunningGlyph,
  ScheduleGlyph,
  Scrim,
  SegmentedControl,
  SettingsGlyph,
  StatusWord,
  Switch,
  WaitingGlyph,
} from '@latch-code/ui'
import type { TaskSummary, TeamPreset } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { useMounted } from '../hooks/useMounted.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { topicSourceChip } from './TopicSourceChip.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { useHandNow } from './handNow.ts'
import { AgentBatches } from './AgentBatches.tsx'
import { AgentCollaboration } from './AgentCollaboration.tsx'
import { AgentDispatch } from './AgentDispatch.tsx'
import { supportsDelegation } from './helpers.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { AgentProjectName } from './AgentProject.tsx'
import { AgentSessions } from './AgentSessions.tsx'
import { DelegatedAttention, DelegatedPrompt, delegatedPrompt } from './DelegatedAttention.tsx'
import { AgentTeams } from './AgentTeams.tsx'
import { agentIndex } from './agentIndex.ts'
import { ExternalMessages } from './ExternalMessages.tsx'
import { SourceReplyDialog, type SourceReplyTarget } from './SourceReplies.tsx'
import { BatchApprovalAction } from './BatchApprovalAction.tsx'
import { AgentProfileAside } from './ProfileSlot.tsx'
import { RosterMark } from './AgentsSpaceList.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { SkillProposalRow } from './SkillProposalRow.tsx'
import { ProposalRow } from './ProposalRow.tsx'
import { reachDroppedLine } from './reach.ts'
import { ReachRequestRow } from './ReachRequestRow.tsx'
import { ScheduleProposalRow } from './ScheduleProposalRow.tsx'
import { TopicFrame } from './TopicFrame.tsx'
import { UnaskedStop, UnaskedWord } from './UnaskedMark.tsx'
import { firstSchedule, templateForDuty } from './templates.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { proposalDraft } from './activity.ts'
import { personalChat, topicOwner, topicWords } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { AGENT_DELIVERY_COPY, agentDeliveryWords, findAgent, readsAgents, RUN_WORDS, scheduleWords, worksIn } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { effectWords } from './proposals.ts'
import { wakeChip } from './wakes.ts'
import { topicState } from './roster.ts'
import { scheduleBlock, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useProposals, useReachRequests } from './useAgentData.ts'
import { useAgentWrites, writeFor } from './useAgentWrites.ts'
import {
  agentWork,
  agentWorkbenchData,
  trustedWorkbenchMemories,
  workbenchApprovalTasks,
  workbenchDraftState,
  type DelegatedWorkItem,
} from './workbench.ts'
import { unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    missing: '找不到这个 Agent',
    maybeDeleted: '它可能已在别处删除。',
    backList: '回到列表',
    openChat: '去对话',
    workViews: '主页内容',
    settings: '设置',
    needsYou: '需要你',
    running: '进行中',
    waitingReturn: '在等交回',
    schedulesAndThreads: '定时与其他话题',
    completed: '最近完成与交回',
    capabilities: '已开启的能力',
    capCode: '代码派发',
    capGitHub: 'GitHub',
    capWeb: '联网搜索',
    capOff: '未开启能力',
    capConfigure: '调整能力',
    proposalsGroup: '待你确认的提议',
    replyDraft: '审阅外部消息回复',
    deliveryReady: '交付草稿就绪',
    goDeliver: '去对话交付',
    openCode: '打开代码会话',
    sourceChat: '查看原对话',
    openTopic: '打开话题',
    untitled: '未命名会话',
    startingCode: '正在启动代码会话',
    startFailed: '启动失败',
    startUnknown: '启动结果未知',
    delegatedWaiting: '等你处理',
    delegatedRunning: '运行中',
    delegatedOpen: '待交回',
    delegatedReturned: '已交回',
    noReturn: '无需交回',
    schedules: '定时任务',
    noSchedules: '还没有定时任务',
    newSchedule: '新建定时',
    manageSchedules: '管理定时',
    enabled: (name: string) => `${name} 开启`,
    next: (time: string) => `下次 ${time}`,
    externalThreads: '其他话题',
    threadScheduled: '定时会话',
    threadExternal: '话题',
    lastReply: '上次回复',
    firstStepTitle: '暂无待跟进的任务',
    firstTask: '第一件事',
    draftTask: '起草消息',
    inDraft: '有一条消息还没发出',
    place: '工作位置',
    firstStepHint: '从对话发起任务，在这里看进度。',
    openResult: '查看结果',
    showMore: (count: number) => `还有 ${formatNumber(count)} 项`,
    collapse: '收起',
    reposCount: (count: number) => `GitHub（${formatNumber(count)} 个仓库）`,
    pluginTrustLink: '插件权限',
    bgBuiltinOnly: '后台仅限内置',
    acceptAllMemories: (count: number) => `保存可信记忆（${formatNumber(count)}）`,
    acceptedAllMemories: (count: number) => `已记住 ${formatNumber(count)} 条记忆提议`,
    teamPresets: '团队编制',
    managePresets: '管理编制',
    noTeamPresets: '保存常用角色和分工后，可带到对话中派发任务。',
    presetRoles: (count: number) => `${formatNumber(count)} 个角色`,
    prepareTask: '派发任务',
  },
  {
    missing: 'Agent not found',
    maybeDeleted: 'It may have been deleted elsewhere.',
    backList: 'Back to list',
    openChat: 'Open chat',
    settings: 'Settings',
    needsYou: 'Needs you',
    running: 'In progress',
    waitingReturn: 'Waiting for return',
    schedulesAndThreads: 'Schedules & other threads',
    completed: 'Recently completed',
    capabilities: 'Active capabilities',
    capCode: 'Code tasks',
    capGitHub: 'GitHub',
    capWeb: 'Web search',
    capOff: 'No extra capabilities enabled',
    capConfigure: 'Configure',
    proposalsGroup: 'Proposals waiting for you',
    replyDraft: 'Review outgoing reply',
    deliveryReady: 'Delivery draft ready',
    goDeliver: 'Review & deliver',
    openCode: 'Open code session',
    sourceChat: 'View original chat',
    openTopic: 'Open thread',
    untitled: 'Untitled session',
    startingCode: 'Starting code session',
    startFailed: 'Start failed',
    startUnknown: 'Start outcome unknown',
    delegatedWaiting: 'Needs you',
    delegatedRunning: 'Running',
    delegatedOpen: 'Open',
    delegatedReturned: 'Returned',
    noReturn: 'No return requested',
    schedules: 'Schedules',
    noSchedules: 'No schedules yet',
    newSchedule: 'New schedule',
    manageSchedules: 'Manage schedules',
    enabled: (name: string) => `Enable ${name}`,
    next: (time: string) => `Next ${time}`,
    externalThreads: 'Other threads',
    threadScheduled: 'Scheduled',
    threadExternal: 'Thread',
    lastReply: 'Last reply',
    firstStepTitle: 'No tasks to follow up on',
    firstTask: 'First task',
    draftTask: 'Draft message',
    inDraft: 'You have an unsent message',
    place: 'Work location',
    firstStepHint: 'Start a task in chat and track it here.',
    openResult: 'View result',
    showMore: (count: number) => plural(count, { one: '{n} more', other: '{n} more' }),
    collapse: 'Collapse',
    reposCount: (count: number) => `GitHub (${formatNumber(count)})`,
    pluginTrustLink: 'Plugin tools',
    bgBuiltinOnly: 'Built-in only in background',
    acceptAllMemories: (count: number) => `Save trusted memories (${formatNumber(count)})`,
    acceptedAllMemories: (count: number) => plural(count, { one: 'Remembered {n} proposal', other: 'Remembered {n} proposals' }),
    teamPresets: 'Team presets',
    managePresets: 'Manage presets',
    workViews: 'Home sections',
    noTeamPresets: 'Save roles and responsibilities to start a team from chat.',
    presetRoles: (count: number) => plural(count, { one: '{n} role', other: '{n} roles' }),
    prepareTask: 'New task',
  },
)

const RETURNED_LIMIT = 5

function delegatedBadge(item: DelegatedWorkItem): { word: string; tone: 'warn' | 'failed' | 'running' | 'done' | 'neutral' } {
  const { handoff } = item
  if (handoff.status === 'start-failed') return { word: COPY.startFailed, tone: 'failed' }
  if (handoff.status === 'start-unknown') return { word: COPY.startUnknown, tone: 'warn' }
  if (handoff.status === 'starting') return { word: COPY.startingCode, tone: 'running' }
  if (handoff.status === 'returned') {
    const delivery = agentDeliveryWords(handoff)
    // Whether the Agent has the result yet comes first: 已交回 alone would read as handled.
    if (delivery && delivery.tone !== 'done') return delivery
    return handoff.hasDeliveryDraft
      ? { word: COPY.deliveryReady, tone: 'warn' }
      : (delivery ?? { word: COPY.delegatedReturned, tone: 'done' })
  }
  if (item.bucket === 'attention') return { word: COPY.delegatedWaiting, tone: 'warn' }
  if (item.bucket === 'running') return { word: COPY.delegatedRunning, tone: 'running' }
  if (handoff.returnScope === 'none') return { word: COPY.noReturn, tone: 'neutral' }
  return { word: COPY.delegatedOpen, tone: 'neutral' }
}

function DelegatedRow({
  shell,
  owner,
  item,
  deliver = false,
}: {
  shell: ShellState
  owner: string
  item: DelegatedWorkItem
  deliver?: boolean
}) {
  const now = useMinuteClock()
  const { handoff, target } = item
  const badge = delegatedBadge(item)
  const delivery = agentDeliveryWords(handoff)
  // The safe way to hand it on now is the person's own message in the Agent's chat, which takes held results with it.
  const draftState = workbenchDraftState(shell, owner)
  // Only the source chat can carry the result. Its replacement must never get a misleading follow-up.
  const chat = personalChat(shell.snapshot, owner)
  const mayHand =
    delivery?.carry
    && shell.connection === 'connected'
    && shell.access.scopes.has('run')
    && draftState.available
    && chat?.state === 'ready'
    && chat.sessionId === handoff.sourceSessionId
  const handSession = mayHand && !draftState.busy ? handoff.sourceSessionId : undefined
  const handing = useHandNow(shell, handSession)
  const prompt = target && handoff.status === 'started' && item.bucket === 'attention' ? delegatedPrompt(shell, target) : undefined
  const source = !target && agentIndex(shell.snapshot).tasks.get(handoff.sourceSessionId)
  const title = target?.title || (source && source.title) || (handoff.status === 'starting' ? COPY.startingCode : COPY.untitled)
  const action = deliver ? COPY.goDeliver : !target ? COPY.sourceChat : (prompt?.action ?? COPY.openCode)
  const openPrimary = (control: HTMLButtonElement) => {
    if (deliver) {
      shell.choose(handoff.sourceSessionId)
      return
    }
    if (target) {
      shell.openAgentSession(target.id, control, handoff.status === 'started' && item.bucket === 'attention' ? 'request' : 'session')
      return
    }
    shell.choose(handoff.sourceSessionId)
  }
  return (
    <div className="agent-wb-row" data-delegated-handoff={handoff.id}>
      <button
        type="button"
        className="agent-wb-row-main"
        data-agent-session={deliver ? undefined : target?.id}
        data-request={prompt ? '' : undefined}
        onClick={event => openPrimary(event.currentTarget)}>
        <span className="agent-wb-row-icon">
          <Icon icon={deliver ? CommitGlyph : CodeGlyph} size={14} />
        </span>
        <span className="agent-wb-row-text">
          <span className="agent-wb-row-title">
            {prompt && target ? <DelegatedPrompt shell={shell} target={target} prompt={prompt} /> : <VisibleText text={title} />}
          </span>
          <span className="agent-wb-row-meta">
            {(prompt?.text || prompt?.question) && title !== prompt.text && (
              <span>
                <VisibleText text={title} />
              </span>
            )}
            <UnaskedWord handoff={handoff} target={target} />
            {target && <AgentProjectName workspaces={shell.catalog?.workspaces} id={target.workspaceId} />}
            {target?.worktree?.branch && <span className="is-mono">{target.worktree.branch}</span>}
            <time dateTime={handoff.updatedAt}>{whenWords(handoff.updatedAt, now)}</time>
            {delivery?.reason && <span>{delivery.reason}</span>}
          </span>
        </span>
        {!prompt?.label && <StatusWord tone={badge.tone}>{badge.word}</StatusWord>}
        <span className="agents-home-link">
          {action}
          <Icon icon={ChevronRightGlyph} size={14} />
        </span>
      </button>
      {deliver && handoff.targetSessionId && (
        <Button size="xs" variant="ghost" onClick={() => shell.choose(handoff.targetSessionId!)}>
          {COPY.openCode}
        </Button>
      )}
      {!deliver && <UnaskedStop shell={shell} handoff={handoff} target={target} />}
      {handSession !== undefined ? (
        <Button
          size="xs"
          variant="ghost"
          loading={handing.sending}
          tooltip={AGENT_DELIVERY_COPY.handNowHint}
          onClick={() => void handing.hand()}>
          {AGENT_DELIVERY_COPY.handNow}
        </Button>
      ) : (
        mayHand && (
          <Button size="xs" variant="ghost" onClick={() => shell.fillAgentDraft(owner, AGENT_DELIVERY_COPY.handNowDraft)}>
            {AGENT_DELIVERY_COPY.handInChat}
          </Button>
        )
      )}
    </div>
  )
}

function TopicItemRow({
  shell,
  task,
  frozen,
  asking,
}: {
  shell: ShellState
  task: TaskSummary
  frozen: boolean
  asking: ReadonlySet<string>
}) {
  const now = useMinuteClock()
  const state = topicState(task, asking)
  const words = topicWords(task, frozen)
  // What woke it, in words only: the row is one button, so the link out is on the topic's own header.
  const woken = wakeChip(task.wake)
  return (
    <button type="button" className="agent-wb-row agent-wb-row-main" data-workbench-topic={task.id} onClick={() => shell.choose(task.id)}>
      <span className="agent-wb-row-icon">
        <RosterMark state={state} frozen={frozen} />
      </span>
      <span className="agent-wb-row-text">
        <span className="agent-wb-row-title">
          <VisibleText text={task.title || COPY.untitled} />
        </span>
        <span className="agent-wb-row-meta">
          <span>{woken ? woken.line : task.automationId ? COPY.threadScheduled : COPY.threadExternal}</span>
          <time dateTime={task.updatedAt}>{relativeTime(task.updatedAt, new Date(now))}</time>
        </span>
      </span>
      {words && (
        <StatusWord
          tone={
            frozen
              ? 'neutral'
              : state === 'waiting'
                ? 'waiting'
                : state === 'running'
                  ? 'running'
                  : state === 'failed'
                    ? 'failed'
                    : 'neutral'
          }>
          {words}
        </StatusWord>
      )}
      <span className="agents-home-link">
        {COPY.openTopic}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </button>
  )
}

/**
 * Per-Agent Home workbench: gathers everything for one Agent in clear action lanes
 * (Needs you, In progress, Waiting for return, Schedules & external threads, Recently completed)
 * with inline decision cards, 1-click proposal confirmation, and schedule switches.
 */
export function AgentWorkbench({ shell, owner, onBack }: { shell: ShellState; owner: string; onBack: () => void }) {
  const mounted = useMounted()
  const now = useMinuteClock()
  const { snapshot, catalog, phone, connection, access } = shell
  const unreachable = unreachableWords(connection, snapshot.hostName)
  const offline = unreachable !== undefined
  const frozen = useLastConfirmed(connection, snapshot) !== null
  const locked = !readsAgents(snapshot)
  const agent = findAgent(snapshot, owner)
  const confirming = snapshot.customAgents === undefined
  const missing = !confirming && agent === undefined
  const name = agent?.name ?? ''
  const data = useMemo(() => agentWorkbenchData(snapshot, owner, shell.stopping), [snapshot, owner, shell.stopping])
  const work = useMemo(() => agentWork(snapshot, owner), [snapshot, owner])
  const view = shell.route.myAgent?.work ?? 'overview'
  const overview = view === 'overview'
  const external = shell.external?.bySession
  const otherTopics = useMemo(() => {
    const shown = new Set([...data.attentionSessions, ...data.runningSessions].map(task => task.id))
    for (const { run } of data.recentRuns.slice(0, RETURNED_LIMIT)) if (run.sessionId) shown.add(run.sessionId)
    return data.otherTopics.filter(task => !external?.has(task.id) && !shown.has(task.id))
  }, [data, external])
  const { read: proposalRead, reload: reloadProposals } = useProposals(snapshot, !overview || locked || missing ? null : owner)
  // 「谁能找它」: asked for only while the snapshot says this Agent holds an outside request for its owner.
  const reach = useReachRequests(snapshot, !overview || locked || missing ? null : owner)
  const reloadReach = reach.reload
  const refreshShell = shell.refresh
  const canRun = access.scopes.has('run') && access.scopes.has('view') && !offline && !locked && !missing
  const scope = JSON.stringify([snapshotAuthority(snapshot), owner])
  const batchScope = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    batchScope.current = canRun && overview ? scope : undefined
    return () => {
      batchScope.current = undefined
    }
  }, [canRun, overview, scope])
  const writes = useAgentWrites(
    useCallback(() => {
      reloadProposals()
      reloadReach()
      void refreshShell()
    }, [reloadProposals, reloadReach, refreshShell]),
    undefined,
    { deviceId: snapshot.device.id, allowed: !locked && !missing && access.scopes.has('view') },
  )
  const [opened, setOpened] = useState<string>()
  const [replyTarget, setReplyTarget] = useState<SourceReplyTarget & { owner: string }>()
  const [showAllReturned, setShowAllReturned] = useState(false)
  const [acceptingMemories, setAcceptingMemories] = useState(false)

  const pendingProposals = useMemo(
    () => ('value' in proposalRead && proposalRead.value ? proposalRead.value.proposals.filter(item => item.state === 'pending') : []),
    [proposalRead],
  )
  const memoryProposals = useMemo(() => trustedWorkbenchMemories(pendingProposals), [pendingProposals])
  const batchApprovalTasks = useMemo(() => workbenchApprovalTasks(data), [data])
  const acceptAllMemories = async () => {
    if (acceptingMemories || writes.saving || writes.held || !canRun || memoryProposals.length < 2) return
    setAcceptingMemories(true)
    try {
      for (const item of memoryProposals) {
        if (!mounted.current || batchScope.current !== scope) return
        const result = await writes.run(
          `proposal:${item.id}:save`,
          `custom-agents/${encodeURIComponent(owner)}/proposals/${encodeURIComponent(item.id)}/save`,
          'POST',
          {},
        )
        if (result === undefined) return
      }
      if (mounted.current && batchScope.current === scope)
        shell.setToast({ text: COPY.acceptedAllMemories(memoryProposals.length), tone: 'ok' })
    } finally {
      if (mounted.current) setAcceptingMemories(false)
    }
  }
  const harness = catalog?.harnesses.find(item => item.id === agent?.harnessId)
  const effect = effectWords(harness)
  const schedulesOn = catalog?.features?.automations === true
  const presetsOn = Boolean(agent?.canDispatchCode && !agent.workComputer && catalog?.features?.teamPresets === true)
  const savedPresets = snapshot.teamPresets ?? []
  const asking = agentIndex(snapshot).asking
  const chat = personalChat(snapshot, owner)
  const draftState = workbenchDraftState(shell, owner)
  const canDraft = canRun && !agent?.workComputer && draftState.available && !draftState.busy
  const dispatchScope = JSON.stringify([scope, chat?.state === 'ready' ? chat.sessionId : chat?.state])
  const [dispatch, setDispatch] = useState<{ scope: string; preset?: TeamPreset }>()
  if (dispatch && dispatch.scope !== dispatchScope) setDispatch(undefined)
  const canDispatch = !!(
    agent?.canDispatchCode
    && agent.available
    && supportsDelegation(agent.mode, agent.harnessId, harness?.skills)
    && canDraft
    && shell.connection === 'connected'
  )

  const openChat = () => {
    if (chat?.state === 'empty') askDelegateFocus()
    shell.openMyAgent({ id: owner, tab: 'delegate' })
  }

  const needsYouCount =
    data.attentionSessions.length
    + data.attentionMembers.length
    + data.attentionDelegated.length
    + data.readyDeliveries.length
    + data.replyDrafts.length
    + reach.requests.length
    + pendingProposals.length

  const lastChat = chat?.state === 'ready' ? agentIndex(snapshot).tasks.get(chat.sessionId) : undefined
  const lastReply =
    connection === 'connected'
    && readsAgents(snapshot)
    && access.scopes.has('view')
    && agent
    && !agent.workComputer
    && lastChat
    && !lastChat.archived
    && topicOwner(lastChat) === owner
    && chat?.state === 'ready'
    && chat.lastMessage?.role === 'assistant'
      ? chat.lastMessage.preview
      : undefined
  const hasAnyWork =
    needsYouCount > 0
    || data.needsYouCount > 0
    || data.runningSessions.length > 0
    || data.runningDelegated.length > 0
    || data.waitingReturn.length > 0
    || data.otherTopics.length > 0
    || data.schedules.length > 0
    || data.returnedDelegated.length > 0
    || data.recentRuns.length > 0

  const quietHome = overview && !hasAnyWork
  const hasDraft =
    quietHome
    && canDraft
    && (chat?.state === 'empty'
      ? !!shell.firstChatDrafts.peek(owner, true).trim()
      : chat?.state === 'ready' && shell.hasSessionDraft(chat.sessionId))
  const starter = quietHome && canDraft && !hasDraft && chat?.state === 'empty' ? templateForDuty(agent?.description) : undefined
  const capabilityTags = [
    ...(agent?.canDispatchCode ? [COPY.capCode] : []),
    ...(agent?.canConsultAgents ? [AGENT_SPACE_COPY.consult] : []),
    ...(agent?.canUseGitHub ? [agent.githubRepos?.length ? COPY.reposCount(agent.githubRepos.length) : COPY.capGitHub] : []),
    ...(agent?.canSearchWeb ? [COPY.capWeb] : []),
  ]
  const activeDecision = data.attentionSessions.some(task => task.id === opened) ? opened : data.attentionSessions[0]?.id

  return (
    <div className="agent-chat" data-profile={shell.profileShown && !phone ? '' : undefined} data-agent-workbench="">
      <div className="agent-chat-main">
        <header className="topbar topbar-frame" data-phone={phone ? '' : undefined}>
          {phone && <IconButton size="lg" className="topbar-back" label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
          {!locked && !missing && <TopicFrame shell={shell} owner={owner} current={null} viewMode="home" />}
        </header>
        <div className="agent-wb-scroll">
          {!phone && shell.route.entry === 'agents' && <ConnectionBanners shell={shell} />}
          <div className="agent-wb-content">
            {locked ? (
              <LockedAgents />
            ) : missing ? (
              <EmptyState title={COPY.missing} description={COPY.maybeDeleted} action={<Button onClick={onBack}>{COPY.backList}</Button>} />
            ) : confirming ? (
              <EmptyState title={AGENT_SPACE_COPY.confirming} />
            ) : (
              <>
                {dispatch?.scope === dispatchScope && (
                  <AgentDispatch
                    shell={shell}
                    owner={owner}
                    initial={dispatch.preset}
                    blocked={!canDispatch}
                    onClose={() => setDispatch(undefined)}
                  />
                )}
                <section className="agent-wb-hero" aria-label={COPY.capabilities}>
                  <div className="agent-wb-hero-meta">
                    <span className="agent-wb-place">
                      <Icon icon={FolderGlyph} size={14} />
                      <span>{COPY.place}</span>
                      <VisibleText text={worksIn(catalog ?? undefined, agent?.defaultProjectId)} />
                    </span>
                    {harness && agent?.available && !agent.canAutomate && (
                      <span
                        className="agent-wb-cap agent-wb-posture"
                        data-warn=""
                        data-lock={agent?.available && !agent.canAutomate ? '' : undefined}>
                        {COPY.bgBuiltinOnly}
                      </span>
                    )}
                    {capabilityTags.length > 0 ? (
                      <details className="agent-wb-tools">
                        <summary>
                          {COPY.capabilities} <Count value={capabilityTags.length} />
                          <Icon icon={ChevronDownGlyph} size={14} />
                        </summary>
                        <ul className="agent-wb-caps" aria-label={COPY.capabilities}>
                          {capabilityTags.map(tag => (
                            <li key={tag} className="agent-wb-cap">
                              {tag}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : (
                      <span className="agent-wb-cap is-muted">{COPY.capOff}</span>
                    )}
                  </div>
                  <div className="agent-wb-hero-actions">
                    {access.admin && catalog?.features?.pluginToolTrust && (
                      <Button size="sm" variant="ghost" onClick={() => shell.openSettings('plugins')}>
                        {COPY.pluginTrustLink}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" icon={SettingsGlyph} onClick={() => shell.openProfile(owner, 'settings')}>
                      {capabilityTags.length === 0 ? COPY.capConfigure : COPY.settings}
                    </Button>
                  </div>
                </section>

                {phone && (
                  <SegmentedControl<'overview' | 'code' | 'collaboration'>
                    className="agent-wb-views"
                    label={COPY.workViews}
                    size="md"
                    value={view}
                    options={[
                      {
                        value: 'overview',
                        label: AGENT_SPACE_COPY.overview,
                        badge: data.needsYouCount > 0 ? <Count value={data.needsYouCount} tone="warn" /> : undefined,
                      },
                      {
                        value: 'code',
                        label: AGENT_SPACE_COPY.codeSessions,
                        badge: work.code.length ? <Count value={work.code.length} /> : undefined,
                      },
                      { value: 'collaboration', label: AGENT_SPACE_COPY.collaboration },
                    ]}
                    onValueChange={next => shell.openMyAgent({ id: owner, tab: 'home', ...(next === 'overview' ? {} : { work: next }) })}
                  />
                )}
                {view === 'code' && (
                  <AgentSessions
                    shell={shell}
                    owner={owner}
                    work={work}
                    frozen={frozen}
                    onDispatch={() => setDispatch({ scope: dispatchScope })}
                  />
                )}
                {view === 'collaboration' && (
                  <>
                    <AgentBatches shell={shell} />
                    <AgentTeams shell={shell} work={work} frozen={frozen} />
                    <AgentCollaboration shell={shell} owner={owner} restoreId={shell.restoringExchange} />
                    {shell.agentMentions.source !== owner && !work.teams.length && !presetsOn && (
                      <p className="agent-profile-quiet">
                        {agent?.workComputer ? AGENT_SPACE_COPY.workComputer : AGENT_SPACE_COPY.cannotStart}
                      </p>
                    )}
                  </>
                )}
                {writes.held
                  && writes.state?.write.key.startsWith('proposal:')
                  && (!overview || !pendingProposals.some(item => writes.state?.write.key.startsWith(`proposal:${item.id}:`))) && (
                    <WriteNotice state={writes.state} onRetry={() => void writes.retry()} />
                  )}

                {overview && needsYouCount > 0 && (
                  <section
                    className="work-overview work-overview-group agents-home-waiting"
                    data-group="attention"
                    aria-label={COPY.needsYou}>
                    <header className="work-overview-group-heading">
                      <Icon icon={WaitingGlyph} size={16} />
                      <h3>{COPY.needsYou}</h3>
                      <Count value={needsYouCount} />
                      <BatchApprovalAction shell={shell} tasks={batchApprovalTasks} agentNameFor={() => name} />
                    </header>
                    {data.attentionSessions.length > 0 && (
                      <ul className="work-overview-list">
                        {data.attentionSessions.map(task => (
                          <li key={task.id}>
                            <WorkbenchDecision
                              task={task}
                              shell={shell}
                              person={{ name, avatar: agent?.avatar ?? 'unknown' }}
                              origin={topicSourceChip(shell, task.id)}
                              emphasis={task.id === activeDecision}
                              expanded={task.id === activeDecision}
                              onExpand={() => setOpened(task.id)}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                    {data.attentionMembers.length > 0 && (
                      <ul className="work-overview-list">
                        {data.attentionMembers.map(item => (
                          <li key={item.target.id}>
                            <DelegatedAttention shell={shell} task={item} />
                          </li>
                        ))}
                      </ul>
                    )}
                    {data.replyDrafts.length > 0 && (
                      <ul className="work-overview-list">
                        {data.replyDrafts.map(item => (
                          <li key={item.id}>
                            <button
                              type="button"
                              className="agent-wb-row agent-wb-row-main"
                              onClick={() => setReplyTarget({ ...item, owner })}>
                              <span className="agent-wb-row-icon">
                                <Icon icon={MessageGlyph} size={16} />
                              </span>
                              <span className="agent-wb-row-text">
                                <span className="agent-wb-row-title">{COPY.replyDraft}</span>
                                <span className="agent-wb-row-meta">
                                  {topicSourceChip(shell, item.sessionId)}
                                  <VisibleText text={agentIndex(snapshot).tasks.get(item.sessionId)?.title ?? COPY.untitled} />
                                </span>
                              </span>
                              <ChevronRightGlyph size={14} aria-hidden="true" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {reach.requests.length > 0 && agent && (
                      <div className="agent-wb-reach">
                        {reach.requests.map(request => (
                          <ReachRequestRow
                            key={request.id}
                            owner={owner}
                            request={request}
                            revision={agent.revision}
                            listed={agent.reach !== undefined}
                            writes={writes}
                            disabled={!canRun}
                          />
                        ))}
                        {reach.dropped > 0 && <p className="agent-wb-reach-dropped">{reachDroppedLine(reach.dropped)}</p>}
                      </div>
                    )}
                    {data.attentionDelegated.length > 0 && (
                      <ul className="work-overview-list">
                        {data.attentionDelegated.map(item => (
                          <li key={item.handoff.id}>
                            <DelegatedRow shell={shell} owner={owner} item={item} />
                          </li>
                        ))}
                      </ul>
                    )}
                    {data.readyDeliveries.length > 0 && (
                      <ul className="work-overview-list">
                        {data.readyDeliveries.map(item => (
                          <li key={item.handoff.id}>
                            <DelegatedRow shell={shell} owner={owner} item={item} deliver />
                          </li>
                        ))}
                      </ul>
                    )}
                    {pendingProposals.length > 0 && (
                      <div className="agent-wb-proposals" role="group" aria-label={COPY.proposalsGroup}>
                        {memoryProposals.length >= 2 && canRun && (
                          <div className="agent-wb-proposals-head">
                            <span>{COPY.proposalsGroup}</span>
                            <Button
                              size="xs"
                              variant="outline"
                              icon={CircleCheckGlyph}
                              loading={acceptingMemories}
                              disabled={acceptingMemories || writes.saving || writes.held}
                              onClick={() => {
                                void acceptAllMemories()
                              }}>
                              {COPY.acceptAllMemories(memoryProposals.length)}
                            </Button>
                          </div>
                        )}
                        {pendingProposals.map(proposal =>
                          proposal.kind === 'schedule' ? (
                            <ScheduleProposalRow
                              key={proposal.id}
                              owner={owner}
                              proposal={proposal}
                              writes={writes}
                              disabled={!canRun || acceptingMemories}
                              {...(schedulesOn
                                ? {
                                    onOpen: () => {
                                      shell.openProfile(owner, 'schedules', {
                                        proposalId: proposal.id,
                                        draft: proposalDraft(proposal),
                                        external: proposal.external,
                                      })
                                    },
                                  }
                                : {})}
                            />
                          ) : proposal.kind === 'skill' ? (
                            <SkillProposalRow
                              key={proposal.id}
                              owner={owner}
                              proposal={proposal}
                              writes={writes}
                              effect={effect}
                              disabled={!canRun || acceptingMemories}
                              compact
                            />
                          ) : (
                            <ProposalRow
                              key={proposal.id}
                              owner={owner}
                              proposal={proposal}
                              writes={writes}
                              effect={effect}
                              disabled={!canRun || acceptingMemories}
                            />
                          ),
                        )}
                      </div>
                    )}
                  </section>
                )}

                {overview && (data.runningSessions.length > 0 || data.runningDelegated.length > 0) && (
                  <section className="agents-home-working" data-group="running" aria-label={COPY.running}>
                    <header className="work-overview-group-heading">
                      <Icon icon={RunningGlyph} size={16} />
                      <h3>{COPY.running}</h3>
                      <Count value={data.runningSessions.length + data.runningDelegated.length} />
                    </header>
                    <ul className="work-overview-list">
                      {data.runningSessions.map(task => (
                        <li key={task.id}>
                          <TopicItemRow shell={shell} task={task} frozen={frozen} asking={asking} />
                        </li>
                      ))}
                      {data.runningDelegated.map(item => (
                        <li key={item.handoff.id}>
                          <DelegatedRow shell={shell} owner={owner} item={item} />
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {overview && data.waitingReturn.length > 0 && (
                  <section data-group="waiting-return" aria-label={COPY.waitingReturn}>
                    <header className="work-overview-group-heading">
                      <Icon icon={CodeGlyph} size={16} />
                      <h3>{COPY.waitingReturn}</h3>
                      <Count value={data.waitingReturn.length} />
                    </header>
                    <ul className="work-overview-list">
                      {data.waitingReturn.map(item => (
                        <li key={item.handoff.id}>
                          <DelegatedRow shell={shell} owner={owner} item={item} />
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {overview && (data.returnedDelegated.length > 0 || data.recentRuns.length > 0) && (
                  <section data-group="completed" aria-label={COPY.completed}>
                    <header className="work-overview-group-heading">
                      <Icon icon={CircleCheckGlyph} size={16} />
                      <h3>{COPY.completed}</h3>
                    </header>
                    <ul className="work-overview-list">
                      {(showAllReturned ? data.returnedDelegated : data.returnedDelegated.slice(0, RETURNED_LIMIT)).map(item => (
                        <li key={item.handoff.id}>
                          <DelegatedRow shell={shell} owner={owner} item={item} />
                        </li>
                      ))}
                      {data.recentRuns.slice(0, RETURNED_LIMIT).map(({ automation, run }) => {
                        const session = snapshot.tasks.find(task => task.id === run.sessionId && task.automationId === automation.id)
                        const tone =
                          run.state === 'failed'
                            ? 'failed'
                            : run.state === 'unknown'
                              ? 'warn'
                              : run.state === 'completed'
                                ? 'done'
                                : 'neutral'
                        return (
                          <li key={`run:${automation.id}`}>
                            <button
                              type="button"
                              className="agent-wb-row agent-wb-row-main"
                              disabled={!session}
                              onClick={() => session && shell.choose(session.id)}>
                              <span className="agent-wb-row-icon">
                                <Icon icon={ScheduleGlyph} size={14} />
                              </span>
                              <span className="agent-wb-row-text">
                                <span className="agent-wb-row-title">
                                  <VisibleText text={automation.name} />
                                </span>
                                <span className="agent-wb-row-meta">
                                  <time dateTime={run.at}>{whenWords(run.at, now)}</time>
                                </span>
                              </span>
                              <StatusWord tone={tone}>{RUN_WORDS[run.state]}</StatusWord>
                              {session && (
                                <span className="agents-home-link">
                                  {COPY.openResult}
                                  <Icon icon={ChevronRightGlyph} size={14} />
                                </span>
                              )}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                    {data.returnedDelegated.length > RETURNED_LIMIT && (
                      <Button
                        variant="ghost"
                        className="work-overview-more"
                        aria-expanded={showAllReturned}
                        onClick={() => setShowAllReturned(value => !value)}>
                        {showAllReturned ? COPY.collapse : COPY.showMore(data.returnedDelegated.length - RETURNED_LIMIT)}
                      </Button>
                    )}
                  </section>
                )}
                {overview && <ExternalMessages key={owner} shell={shell} owner={owner} />}

                {quietHome && (
                  <section
                    className="agent-wb-empty"
                    aria-label={lastReply ? COPY.lastReply : starter ? COPY.firstTask : COPY.firstStepTitle}>
                    <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={48} still />
                    <div className="agent-wb-resume">
                      {lastReply && chat?.state === 'ready' && chat.lastMessage && (
                        <span className="agent-profile-quiet">
                          {COPY.lastReply} · <time dateTime={chat.lastMessage.at}>{whenWords(chat.lastMessage.at, now)}</time>
                        </span>
                      )}
                      <h3>
                        {lastReply && lastChat?.title && lastChat.title !== lastReply ? (
                          <VisibleText text={lastChat.title} />
                        ) : hasDraft ? (
                          COPY.inDraft
                        ) : (
                          (starter?.firstStepLabel ?? (lastReply ? AGENT_SPACE_COPY.recentChat : COPY.firstStepTitle))
                        )}
                      </h3>
                      {lastReply ? (
                        <p>
                          <VisibleText text={lastReply} />
                        </p>
                      ) : (
                        !hasDraft && <p>{COPY.firstStepHint}</p>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={starter || hasDraft ? EditGlyph : MessageGlyph}
                      onClick={() => {
                        if (starter) shell.fillAgentDraft(owner, starter.firstStepPrompt)
                        else {
                          openChat()
                          if (hasDraft && chat?.state === 'ready') shell.focusChatDraft?.()
                        }
                      }}>
                      {starter
                        ? COPY.draftTask
                        : hasDraft
                          ? AGENT_SPACE_COPY.continueDraft
                          : lastReply
                            ? AGENT_SPACE_COPY.continueChat
                            : COPY.openChat}
                    </Button>
                  </section>
                )}

                {((overview && (schedulesOn || otherTopics.length > 0)) || (view !== 'code' && presetsOn)) && (
                  <section className="agent-wb-split" aria-label={overview ? COPY.schedulesAndThreads : COPY.teamPresets}>
                    {presetsOn && (
                      <div className="agent-wb-card" aria-label={COPY.teamPresets}>
                        <header className="agent-wb-card-head">
                          <span className="agent-wb-card-title">
                            <Icon icon={BranchGlyph} size={14} />
                            <h3>{COPY.teamPresets}</h3>
                            {savedPresets.length > 0 && <Count value={savedPresets.length} />}
                          </span>
                          <Button size="xs" variant="ghost" onClick={() => shell.openSettings('teams')}>
                            {COPY.managePresets}
                          </Button>
                        </header>
                        {savedPresets.length === 0 ? (
                          <p className="agent-profile-quiet">{COPY.noTeamPresets}</p>
                        ) : (
                          <ul className="agent-upcoming" aria-label={COPY.teamPresets}>
                            {savedPresets.slice(0, 5).map(preset => (
                              <li key={preset.id}>
                                <button
                                  type="button"
                                  className="agent-wb-row agent-wb-row-main agent-wb-preset-row"
                                  data-wb-preset={preset.id}
                                  disabled={!canDispatch}
                                  onClick={() => setDispatch({ scope: dispatchScope, preset })}>
                                  <span className="agent-wb-row-text">
                                    <span className="agent-wb-row-title">
                                      <VisibleText text={preset.name} />
                                    </span>
                                    <span className="agent-wb-row-meta">
                                      <span>{COPY.presetRoles(preset.roles.length)}</span>
                                      {preset.description && <VisibleText text={preset.description} />}
                                    </span>
                                  </span>
                                  <span className="agents-home-link">
                                    {COPY.prepareTask}
                                    <Icon icon={ChevronRightGlyph} size={14} />
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                    {overview && schedulesOn && (!agent?.workComputer || data.schedules.length > 0) && (
                      <div className="agent-wb-card" aria-label={COPY.schedules}>
                        <header className="agent-wb-card-head">
                          <span className="agent-wb-card-title">
                            <Icon icon={ScheduleGlyph} size={14} />
                            <h3>{COPY.schedules}</h3>
                            {data.schedules.length > 0 && <Count value={data.schedules.length} />}
                          </span>
                          {canRun && !agent?.workComputer && (
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={data.schedules.length ? EditGlyph : PlusGlyph}
                              onClick={() =>
                                shell.openProfile(
                                  owner,
                                  'schedules',
                                  snapshot.automations && !data.schedules.length && !offline && agent?.available
                                    ? firstSchedule(agent)
                                    : undefined,
                                )
                              }>
                              {data.schedules.length ? COPY.manageSchedules : COPY.newSchedule}
                            </Button>
                          )}
                        </header>
                        {data.schedules.length === 0 ? (
                          <p className="agent-profile-quiet">{COPY.noSchedules}</p>
                        ) : (
                          <ul className="agent-upcoming" aria-label={COPY.schedules}>
                            {data.schedules.map(automation => {
                              const writeState = writeFor(writes.state, `automation:${automation.id}`)
                              const block = scheduleBlock({ offline, unreachable, canRun: access.scopes.has('run'), agent })
                              return (
                                <li key={automation.id}>
                                  <div className="agent-upcoming-row">
                                    <span className="agent-recent-text">
                                      <span className="agent-recent-title">
                                        <VisibleText text={automation.name} />
                                      </span>
                                      <span className="agent-schedule-meta">
                                        {scheduleWords(automation.schedule)}
                                        {automation.nextRunAt && automation.enabled
                                          ? ` · ${COPY.next(whenWords(automation.nextRunAt, now))}`
                                          : ''}
                                      </span>
                                    </span>
                                    <Switch
                                      label={COPY.enabled(automation.name)}
                                      checked={automation.enabled}
                                      disabled={
                                        !canRun
                                        || Boolean(agent?.workComputer)
                                        || writes.saving
                                        || writes.held
                                        || (!automation.enabled && block !== undefined)
                                      }
                                      {...(!automation.enabled && block ? { title: block } : {})}
                                      onCheckedChange={enabled => {
                                        void writes.run(
                                          `automation:${automation.id}`,
                                          `automations/${encodeURIComponent(automation.id)}/enabled`,
                                          'POST',
                                          { enabled, baseRevision: automation.revision },
                                        )
                                      }}
                                    />
                                  </div>
                                  <WriteNotice state={writeState} onRetry={() => void writes.retry()} />
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </div>
                    )}

                    {overview && otherTopics.length > 0 && (
                      <div className="agent-wb-card" aria-label={COPY.externalThreads}>
                        <header className="agent-wb-card-head">
                          <span className="agent-wb-card-title">
                            <Icon icon={HistoryGlyph} size={14} />
                            <h3>{COPY.externalThreads}</h3>
                            <Count value={otherTopics.length} />
                          </span>
                        </header>
                        <ul className="work-overview-list">
                          {otherTopics.slice(0, 6).map(task => (
                            <li key={task.id}>
                              <TopicItemRow shell={shell} task={task} frozen={frozen} asking={asking} />
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </section>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      {!locked && !missing && replyTarget?.owner === owner && (
        <SourceReplyDialog
          key={`${snapshot.device.id}:${replyTarget.id}`}
          shell={shell}
          target={replyTarget}
          onClose={() => setReplyTarget(undefined)}
        />
      )}
      {!phone && (
        <Scrim
          open={shell.profileShown?.owner === owner}
          label={AGENT_SPACE_COPY.closeProfile}
          className="agent-chat-profile-scrim"
          onDismiss={shell.closeProfile}
        />
      )}
      {!phone && shell.profileRetained?.owner === owner && (
        <AgentProfileAside shell={shell} owner={owner} leaving={shell.profileShown?.owner !== owner} />
      )}
    </div>
  )
}
