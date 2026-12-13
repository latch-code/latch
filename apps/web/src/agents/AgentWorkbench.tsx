import { useCallback, useMemo, useState } from 'react'
import {
  BranchGlyph,
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CircleCheckGlyph,
  CodeGlyph,
  CommitGlyph,
  Count,
  EditGlyph,
  EmptyState,
  HistoryGlyph,
  Icon,
  IconButton,
  MessageGlyph,
  PlusGlyph,
  RunningGlyph,
  ScheduleGlyph,
  SettingsGlyph,
  StatusWord,
  Switch,
  WaitingGlyph,
} from '@latch-code/ui'
import type { TaskSummary } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { harnessName } from '../composerChoice.ts'
import { api } from '../core/api.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { ExternalMessages, externalTopics } from './ExternalMessages.tsx'
import { agentOpening } from './AgentChat.tsx'
import { SourceReplyDialog, type SourceReplyTarget } from './SourceReplies.tsx'
import { BatchApprovalAction } from './BatchApprovalAction.tsx'
import { ProfileSlot } from './AgentProfile.tsx'
import { RosterMark } from './AgentsSpaceList.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { ProposalRow } from './ProposalRow.tsx'
import { ScheduleProposalRow } from './ScheduleProposalRow.tsx'
import { TopicFrame } from './TopicFrame.tsx'
import { proposalDraft } from './activity.ts'
import { personalChat, topicWords } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { AGENT_DELIVERY_COPY, agentDeliveryWords, findAgent, readsAgents, RUN_WORDS, scheduleWords, worksIn } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { effectWords } from './proposals.ts'
import { topicState } from './roster.ts'
import { scheduleBlock, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useProposals } from './useAgentData.ts'
import { useAgentWrites, writeFor } from './useAgentWrites.ts'
import { agentWorkbenchData, type DelegatedWorkItem } from './workbench.ts'
import { unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    missing: '找不到这个 Agent',
    maybeDeleted: '它可能已在别处删除。',
    backList: '回到列表',
    openChat: '去对话',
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
    openTopic: '打开话题',
    untitled: '未命名会话',
    startingCode: '正在启动代码会话',
    startFailed: '启动失败',
    startUnknown: '启动结果未知',
    delegatedWaiting: '等你处理',
    delegatedRunning: '运行中',
    delegatedOpen: '待交回',
    delegatedReturned: '已交回',
    schedules: '定时任务',
    noSchedules: '还没有定时任务',
    newSchedule: '新建定时',
    manageSchedules: '管理定时',
    enabled: (name: string) => `${name} 开启`,
    next: (time: string) => `下次 ${time}`,
    externalThreads: '其他话题',
    threadScheduled: '定时会话',
    threadExternal: '话题',
    firstStepTitle: '还没开始工作',
    firstStepHint: '点一个任务直接带入输入框，或打开对话说出你的目标。',
    openResult: '查看结果',
    showMore: (count: number) => `还有 ${formatNumber(count)} 项`,
    collapse: '收起',
    reposCount: (count: number) => `GitHub（${formatNumber(count)} 个仓库）`,
    pluginTrustLink: '插件权限',
    bgReady: '后台可触发',
    bgBuiltinOnly: '后台仅限内置',
    acceptAllMemories: (count: number) => `全部记住（${formatNumber(count)}）`,
    acceptedAllMemories: (count: number) => `已记住 ${formatNumber(count)} 条记忆提议`,
    acceptedPartialMemories: (ok: number, failed: number) => `已记住 ${formatNumber(ok)} 条，另有 ${formatNumber(failed)} 条未能保存`,
    teamPresets: '团队编制',
    managePresets: '管理编制',
    noTeamPresets: '保存常用角色编制后，可一键让这位 Agent 按编制派发独立工作树团队。',
    presetRoles: (count: number) => `${formatNumber(count)} 个角色`,
    presetDispatchDraft: (presetName: string) => `请按团队编制「${presetName}」推进以下任务：`,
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
    openTopic: 'Open thread',
    untitled: 'Untitled session',
    startingCode: 'Starting code session',
    startFailed: 'Start failed',
    startUnknown: 'Start outcome unknown',
    delegatedWaiting: 'Needs you',
    delegatedRunning: 'Running',
    delegatedOpen: 'Open',
    delegatedReturned: 'Returned',
    schedules: 'Schedules',
    noSchedules: 'No schedules yet',
    newSchedule: 'New schedule',
    manageSchedules: 'Manage schedules',
    enabled: (name: string) => `Enable ${name}`,
    next: (time: string) => `Next ${time}`,
    externalThreads: 'Other threads',
    threadScheduled: 'Scheduled',
    threadExternal: 'Thread',
    firstStepTitle: 'Ready for its first task',
    firstStepHint: 'Pick a quick step to prefill the input, or open chat and describe your goal.',
    openResult: 'View result',
    showMore: (count: number) => plural(count, { one: '{n} more', other: '{n} more' }),
    collapse: 'Collapse',
    reposCount: (count: number) => `GitHub (${formatNumber(count)})`,
    pluginTrustLink: 'Plugin tools',
    bgReady: 'Background ready',
    bgBuiltinOnly: 'Built-in only in background',
    acceptAllMemories: (count: number) => `Remember all (${formatNumber(count)})`,
    acceptedAllMemories: (count: number) => plural(count, { one: 'Remembered {n} proposal', other: 'Remembered {n} proposals' }),
    acceptedPartialMemories: (ok: number, failed: number) => `Remembered ${formatNumber(ok)}; ${formatNumber(failed)} couldn’t be saved`,
    teamPresets: 'Team presets',
    managePresets: 'Manage presets',
    noTeamPresets: 'Save reusable role presets to dispatch isolated worktree teams in one click.',
    presetRoles: (count: number) => plural(count, { one: '{n} role', other: '{n} roles' }),
    presetDispatchDraft: (presetName: string) => `Dispatch team preset “${presetName}” for this goal: `,
  },
)

const RETURNED_LIMIT = 5

function delegatedBadge(item: DelegatedWorkItem): { word: string; tone: 'warn' | 'failed' | 'running' | 'done' | 'neutral' } {
  const { handoff, target } = item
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
  if (item.bucket === 'running' || target?.status === 'running') return { word: COPY.delegatedRunning, tone: 'running' }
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
  const { handoff, target } = item
  const badge = delegatedBadge(item)
  const delivery = agentDeliveryWords(handoff)
  // The safe way to hand it on now is the person's own message in the Agent's chat, which takes held results with it.
  const handNow = delivery?.carry && shell.connection === 'connected' && shell.access.scopes.has('run')
  const title = target?.title || (handoff.status === 'starting' ? COPY.startingCode : COPY.untitled)
  const approval = target ? shell.snapshot.approvals.find(entry => entry.sessionId === target.id) : undefined
  const openPrimary = () => {
    if (deliver) {
      shell.choose(handoff.sourceSessionId)
      return
    }
    if (approval && target) {
      shell.openApproval(target.id, approval.id)
      return
    }
    if (handoff.targetSessionId) {
      shell.choose(handoff.targetSessionId)
      return
    }
    shell.choose(handoff.sourceSessionId)
  }
  return (
    <div className="agent-wb-row" data-delegated-handoff={handoff.id}>
      <button type="button" className="agent-wb-row-main" onClick={openPrimary}>
        <span className="agent-wb-row-icon">
          <Icon icon={deliver ? CommitGlyph : CodeGlyph} size={14} />
        </span>
        <span className="agent-wb-row-text">
          <span className="agent-wb-row-title">
            <VisibleText text={title} />
          </span>
          <span className="agent-wb-row-meta">
            {target?.worktree?.branch && <span className="is-mono">{target.worktree.branch}</span>}
            <time dateTime={handoff.updatedAt}>{whenWords(handoff.updatedAt, shell.now)}</time>
            {delivery?.reason && <span>{delivery.reason}</span>}
          </span>
        </span>
        <StatusWord tone={badge.tone}>{badge.word}</StatusWord>
        <span className="agents-home-link">
          {deliver ? COPY.goDeliver : COPY.openCode}
          <Icon icon={ChevronRightGlyph} size={14} />
        </span>
      </button>
      {deliver && handoff.targetSessionId && (
        <Button size="xs" variant="ghost" onClick={() => shell.choose(handoff.targetSessionId!)}>
          {COPY.openCode}
        </Button>
      )}
      {handNow && (
        <Button size="xs" variant="ghost" onClick={() => shell.fillAgentDraft(owner, AGENT_DELIVERY_COPY.handNowDraft)}>
          {AGENT_DELIVERY_COPY.handNow}
        </Button>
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
  const state = topicState(task, asking)
  const words = topicWords(task, frozen)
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
          <span>{task.automationId ? COPY.threadScheduled : COPY.threadExternal}</span>
          <time dateTime={task.updatedAt}>{relativeTime(task.updatedAt, new Date(shell.now))}</time>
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
  const { snapshot, catalog, phone, connection, access } = shell
  const unreachable = unreachableWords(connection, snapshot.hostName)
  const offline = unreachable !== undefined
  const frozen = useLastConfirmed(connection, snapshot) !== null
  const locked = !readsAgents(snapshot)
  const agent = findAgent(snapshot, owner)
  const confirming = snapshot.customAgents === undefined
  const missing = !confirming && agent === undefined
  const name = agent?.name ?? ''
  const incoming = useMemo(
    () => externalTopics(snapshot.tasks, snapshot.pluginTopics, owner),
    [snapshot.pluginTopics, snapshot.tasks, owner],
  )
  const data = useMemo(() => agentWorkbenchData(snapshot, owner, shell.stopping), [snapshot, owner, shell.stopping])
  const incomingIds = new Set(incoming.map(({ task }) => task.id))
  const otherTopics = data.otherTopics.filter(task => !incomingIds.has(task.id))
  const { read: proposalRead, reload: reloadProposals } = useProposals(snapshot, locked || missing ? null : owner)
  const refreshShell = shell.refresh
  const writes = useAgentWrites(
    useCallback(() => {
      reloadProposals()
      void refreshShell()
    }, [reloadProposals, refreshShell]),
  )
  const [opened, setOpened] = useState<string>()
  const [replyTarget, setReplyTarget] = useState<SourceReplyTarget & { owner: string }>()
  const [showAllReturned, setShowAllReturned] = useState(false)
  const [acceptingMemories, setAcceptingMemories] = useState(false)

  const pendingProposals = useMemo(
    () => ('value' in proposalRead && proposalRead.value ? proposalRead.value.proposals.filter(item => item.state === 'pending') : []),
    [proposalRead],
  )
  const memoryProposals = useMemo(() => pendingProposals.filter(item => item.kind !== 'schedule'), [pendingProposals])
  const batchApprovalTasks = useMemo(
    () => [
      ...data.attentionSessions,
      ...data.attentionDelegated.map(item => item.target).filter((item): item is TaskSummary => Boolean(item)),
    ],
    [data.attentionSessions, data.attentionDelegated],
  )
  const canRun = access.scopes.has('run') && !offline && !locked
  const acceptAllMemories = async () => {
    if (acceptingMemories || !canRun || memoryProposals.length < 2) return
    setAcceptingMemories(true)
    let ok = 0
    let failed = 0
    try {
      for (const proposal of memoryProposals) {
        try {
          await api(`custom-agents/${encodeURIComponent(owner)}/proposals/${encodeURIComponent(proposal.id)}/save`, {
            method: 'POST',
            body: {},
          })
          ok += 1
        } catch {
          failed += 1
        }
      }
      reloadProposals()
      await refreshShell()
      if (ok > 0 && failed === 0) shell.setToast({ text: COPY.acceptedAllMemories(ok), tone: 'ok' })
      else if (ok > 0) shell.setToast({ text: COPY.acceptedPartialMemories(ok, failed), tone: 'error' })
    } finally {
      setAcceptingMemories(false)
    }
  }
  const harness = catalog?.harnesses.find(item => item.id === agent?.harnessId)
  const effect = effectWords(harness)
  const schedulesOn = catalog?.features?.automations === true
  const presetsOn = Boolean(agent?.canDispatchCode && !agent.workComputer && catalog?.features?.teamPresets === true)
  const savedPresets = snapshot.teamPresets ?? []
  const asking = useMemo(() => new Set(snapshot.approvals.map(item => item.sessionId)), [snapshot.approvals])
  const chat = personalChat(snapshot, owner)
  const starters = canRun && !agent?.workComputer && chat?.state !== 'starting' ? agentOpening(shell, owner) : []

  const openChat = () => {
    if (chat?.state === 'empty') askDelegateFocus()
    shell.openMyAgent({ id: owner, tab: 'delegate' })
  }

  const hasAnyWork =
    data.needsYouCount > 0
    || data.runningSessions.length > 0
    || data.runningDelegated.length > 0
    || data.waitingReturn.length > 0
    || data.otherTopics.length > 0
    || data.schedules.length > 0
    || data.returnedDelegated.length > 0
    || data.recentRuns.length > 0

  const capabilityTags = [
    ...(agent?.canDispatchCode ? [COPY.capCode] : []),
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
          <div className="agent-wb-content">
            {!phone && <ConnectionBanners shell={shell} />}
            {locked ? (
              <LockedAgents />
            ) : missing ? (
              <EmptyState title={COPY.missing} description={COPY.maybeDeleted} action={<Button onClick={onBack}>{COPY.backList}</Button>} />
            ) : confirming ? (
              <EmptyState title={AGENT_SPACE_COPY.confirming} />
            ) : (
              <>
                <section className="agent-wb-hero" aria-label={COPY.capabilities}>
                  <div className="agent-wb-hero-meta">
                    <span className="agent-wb-place">{worksIn(catalog ?? undefined, agent?.defaultProjectId)}</span>
                    {harness && (
                      <span
                        className="agent-wb-cap agent-wb-posture"
                        data-warn={agent?.available && !agent.canAutomate ? '' : undefined}
                        data-lock={agent?.available && !agent.canAutomate ? '' : undefined}>
                        {harnessName(harness)}
                        {agent?.available ? ` · ${agent.canAutomate ? COPY.bgReady : COPY.bgBuiltinOnly}` : ''}
                      </span>
                    )}
                    {capabilityTags.length > 0 ? (
                      <ul className="agent-wb-caps" aria-label={COPY.capabilities}>
                        {capabilityTags.map(tag => (
                          <li key={tag} className="agent-wb-cap">
                            {tag}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="agent-wb-cap is-muted">{COPY.capOff}</span>
                    )}
                  </div>
                  <div className="agent-wb-hero-actions">
                    <Button size="sm" variant={data.needsYouCount === 0 ? 'primary' : 'outline'} icon={MessageGlyph} onClick={openChat}>
                      {COPY.openChat}
                    </Button>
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

                <ExternalMessages key={owner} shell={shell} topics={incoming} />

                {(data.attentionSessions.length > 0
                  || data.attentionDelegated.length > 0
                  || data.readyDeliveries.length > 0
                  || data.replyDrafts.length > 0
                  || pendingProposals.length > 0) && (
                  <section
                    className="work-overview work-overview-group agents-home-waiting"
                    data-group="attention"
                    aria-label={COPY.needsYou}>
                    <header className="work-overview-group-heading">
                      <Icon icon={WaitingGlyph} size={16} />
                      <h3>{COPY.needsYou}</h3>
                      <Count
                        value={
                          data.attentionSessions.length
                          + data.attentionDelegated.length
                          + data.readyDeliveries.length
                          + data.replyDrafts.length
                          + pendingProposals.length
                        }
                      />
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
                              emphasis={task.id === activeDecision}
                              expanded={task.id === activeDecision}
                              onExpand={() => setOpened(task.id)}
                            />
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
                                  <VisibleText text={snapshot.tasks.find(task => task.id === item.sessionId)?.title ?? COPY.untitled} />
                                </span>
                              </span>
                              <ChevronRightGlyph size={14} aria-hidden="true" />
                            </button>
                          </li>
                        ))}
                      </ul>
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
                              disabled={!canRun}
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
                          ) : (
                            <ProposalRow
                              key={proposal.id}
                              owner={owner}
                              proposal={proposal}
                              writes={writes}
                              effect={effect}
                              disabled={!canRun}
                            />
                          ),
                        )}
                      </div>
                    )}
                  </section>
                )}

                {(data.runningSessions.length > 0 || data.runningDelegated.length > 0) && (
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

                {data.waitingReturn.length > 0 && (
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

                {!hasAnyWork && (
                  <section className="agent-wb-empty" aria-label={COPY.firstStepTitle}>
                    <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={40} />
                    <h3>{COPY.firstStepTitle}</h3>
                    <p className="agent-profile-quiet">{COPY.firstStepHint}</p>
                    {starters.length > 0 && (
                      <div className="agents-first-starters" role="group" aria-label={AGENT_SPACE_COPY.starters}>
                        {starters.map(action => (
                          <Button
                            key={action.id}
                            size="sm"
                            className="agent-opening-action"
                            onClick={() => {
                              shell.fillAgentDraft(owner, action.text)
                            }}>
                            {action.label}
                          </Button>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {(schedulesOn || presetsOn || otherTopics.length > 0) && (
                  <section className="agent-wb-split" aria-label={COPY.schedulesAndThreads}>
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
                                  disabled={!canRun}
                                  onClick={() => shell.fillAgentDraft(owner, COPY.presetDispatchDraft(preset.name))}>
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
                                    {COPY.openChat}
                                    <Icon icon={ChevronRightGlyph} size={14} />
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                    {schedulesOn && (!agent?.workComputer || data.schedules.length > 0) && (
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
                              onClick={() => shell.openProfile(owner, 'schedules')}>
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
                                          ? ` · ${COPY.next(whenWords(automation.nextRunAt, shell.now))}`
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

                    {otherTopics.length > 0 && (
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

                {(data.returnedDelegated.length > 0 || data.recentRuns.length > 0) && (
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
                                  <time dateTime={run.at}>{whenWords(run.at, shell.now)}</time>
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
      {!phone && shell.profileShown && (
        <aside className="agent-chat-profile">
          <ProfileSlot owner={owner} />
        </aside>
      )}
    </div>
  )
}
