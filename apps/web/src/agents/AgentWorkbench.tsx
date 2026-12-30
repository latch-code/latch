import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useMinuteClock } from '../core/hostClock.ts'
import {
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CircleCheckGlyph,
  CodeGlyph,
  CommitGlyph,
  Count,
  EditGlyph,
  EmptyState,
  FilterPills,
  Icon,
  IconButton,
  InlineNotice,
  Loading,
  MessageGlyph,
  RunningGlyph,
  ScheduleGlyph,
  Scrim,
  SegmentedControl,
  StatusWord,
  WaitingGlyph,
} from '@latch-code/ui'
import type { TeamPreset } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { useMounted } from '../hooks/useMounted.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { needsYouBeside, needsYouCount, needsYouIn } from '../core/needsYou.ts'
import { ConnectionBanners } from '../shell/ConnectionBanners.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { topicSourceChip } from './TopicSourceChip.tsx'
import { agentPageTarget, type AgentPageTab } from '../shell/routes.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { useHandNow } from './handNow.ts'
import { AgentBatches } from './AgentBatches.tsx'
import { AgentCollaboration } from './AgentCollaboration.tsx'
import { AgentDispatch } from './AgentDispatch.tsx'
import { supportsDelegation } from './helpers.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { AgentProjectName } from './AgentProject.tsx'
import { AgentSessions, DispatchEntry } from './AgentSessions.tsx'
import { DelegatedAttention, DelegatedPrompt, delegatedPrompt } from './DelegatedAttention.tsx'
import { AgentTeams } from './AgentTeams.tsx'
import { agentIndex } from './agentIndex.ts'
import { HomeMore, PresetsCard, TopicItemRow } from './HomeMore.tsx'
import { NeedsYouRow } from './NeedsYouRow.tsx'
import { SourceReplyDialog, type SourceReplyTarget } from './SourceReplies.tsx'
import { BatchApprovalAction } from './BatchApprovalAction.tsx'
import { AgentProfileAside } from './ProfileSlot.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { SkillProposalRow } from './SkillProposalRow.tsx'
import { ProposalRow } from './ProposalRow.tsx'
import { reachDroppedLine } from './reach.ts'
import { ReachRequestRow } from './ReachRequestRow.tsx'
import { ScheduleProposalRow } from './ScheduleProposalRow.tsx'
import { TopicFrame } from './TopicFrame.tsx'
import { UnaskedStop, UnaskedWord } from './UnaskedMark.tsx'
import { templateOf } from './templates.ts'
import { proposalDraft } from './activity.ts'
import { personalChat, topicOwner } from './chat.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { AGENT_DELIVERY_COPY, agentDeliveryWords, findAgent, readsAgents, RUN_WORDS } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { effectWords } from './proposals.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useProposals, useReachRequests } from './useAgentData.ts'
import { useAgentWrites } from './useAgentWrites.ts'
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
    views: '主页与任务',
    overview: '主页',
    needsYou: '需要你',
    running: '进行中',
    completed: '最近完成',
    calm: '现在没有需要你的事。',
    calmBefore: '断开前没有需要你的事。',
    calmDraft: '你有一条消息还没发出。',
    checking: '正在读取需要你的事',
    readFailed: '有需要你的事，但没能读取',
    retry: '重试',
    firstTask: '起草第一件事',
    taskViews: '任务页内容',
    tasks: '派出的任务',
    together: '分工与咨询',
    proposalsGroup: '需要你确认的提议',
    reachGroup: '外面来的消息',
    replyDraft: '审阅外部消息回复',
    deliveryReady: '交付草稿就绪',
    goDeliver: '去对话交付',
    openCode: '打开任务',
    sourceChat: '查看原对话',
    untitled: '未命名对话',
    startingCode: '正在启动任务',
    startFailed: '启动失败',
    startUnknown: '启动结果未知',
    delegatedWaiting: '需要你',
    delegatedRunning: '运行中',
    delegatedOpen: '待交回',
    delegatedReturned: '已交回',
    noReturn: '无需交回',
    openResult: '查看结果',
    showMore: (count: number) => `还有 ${formatNumber(count)} 项`,
    collapse: '收起',
    acceptAllMemories: (count: number) => `保存可信记忆（${formatNumber(count)}）`,
    acceptedAllMemories: (count: number) => `已记住 ${formatNumber(count)} 条记忆提议`,
  },
  {
    missing: 'Agent not found',
    maybeDeleted: 'It may have been deleted elsewhere.',
    backList: 'Back to list',
    views: 'Home and tasks',
    overview: 'Home',
    needsYou: 'Needs you',
    running: 'In progress',
    completed: 'Recently completed',
    calm: 'Nothing needs you right now.',
    calmBefore: 'Nothing needed you before the connection was lost.',
    calmDraft: 'You have an unsent message.',
    checking: 'Reading what needs you',
    readFailed: 'Something needs you, but it could not be read',
    retry: 'Retry',
    firstTask: 'Draft a first task',
    taskViews: 'Task page sections',
    tasks: 'Dispatched tasks',
    together: 'Teams & consultations',
    proposalsGroup: 'Proposals that need you',
    reachGroup: 'Outside messages',
    replyDraft: 'Review outgoing reply',
    deliveryReady: 'Delivery draft ready',
    goDeliver: 'Review & deliver',
    openCode: 'Open task',
    sourceChat: 'View original chat',
    untitled: 'Untitled chat',
    startingCode: 'Starting task',
    startFailed: 'Start failed',
    startUnknown: 'Start outcome unknown',
    delegatedWaiting: 'Needs you',
    delegatedRunning: 'Running',
    delegatedOpen: 'Open',
    delegatedReturned: 'Returned',
    noReturn: 'No return requested',
    openResult: 'View result',
    showMore: (count: number) => plural(count, { one: '{n} more', other: '{n} more' }),
    collapse: 'Collapse',
    acceptAllMemories: (count: number) => `Save trusted memories (${formatNumber(count)})`,
    acceptedAllMemories: (count: number) => plural(count, { one: 'Remembered {n} proposal', other: 'Remembered {n} proposals' }),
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

/**
 * One Agent's 主页 and 「任务」. 主页 is an inbox: 需要你, 进行中 and 最近完成, each only while it holds something, then
 * everything that waits for nobody in one fold (`HomeMore`). 「任务」 holds the tasks it dispatched, and its teams and
 * consultations beside them.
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
  // An Agent bound to another computer has its tasks there, so an old link to them lands on its 主页.
  const view = (!agent?.workComputer && shell.route.myAgent?.work) || 'overview'
  const overview = view === 'overview'
  const external = shell.external?.bySession
  const otherTopics = useMemo(() => {
    const shown = new Set([...data.attentionSessions, ...data.runningSessions].map(task => task.id))
    for (const { run } of data.recentRuns.slice(0, RETURNED_LIMIT)) if (run.sessionId) shown.add(run.sessionId)
    return data.otherTopics.filter(task => !external?.has(task.id) && !shown.has(task.id))
  }, [data, external])
  const autoMemory = catalog?.features?.agentAutoMemory === true
  const {
    read: proposalRead,
    reload: reloadProposals,
    fresh: proposalsFresh,
  } = useProposals(snapshot, !overview || locked || missing || (autoMemory && !data.pendingProposals) ? null : owner)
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
    () =>
      'value' in proposalRead && proposalRead.value
        ? proposalRead.value.proposals.filter(item => item.state === 'pending' && (!autoMemory || item.kind !== undefined))
        : [],
    [proposalRead, autoMemory],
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
  const chat = personalChat(snapshot, owner)
  const draftState = workbenchDraftState(shell, owner)
  const canDraft = canRun && !agent?.workComputer && draftState.available && !draftState.busy
  const chatId = chat?.state === 'ready' ? chat.sessionId : undefined
  const [dispatch, setDispatch] = useState<{ scope: string; chat: string | undefined; preset?: TeamPreset }>()
  // A first task makes the chat while its form is still up: only another chat in that place closes it.
  if (dispatch && (dispatch.scope !== scope || (dispatch.chat !== undefined && dispatch.chat !== chatId))) setDispatch(undefined)
  else if (dispatch && dispatch.chat !== chatId) setDispatch({ ...dispatch, chat: chatId })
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

  // The number is the one every other surface shows for this Agent. The rows have what is loaded here, and let a session
  // go the moment this page asks it to stop.
  const needs = needsYouIn(shell.needsYouHere, { agent: owner })
  const needsYou = needsYouCount(needs)
  const beside = needsYouBeside(
    needs,
    new Set([
      ...shell.stopping,
      ...data.attentionSessions.map(task => task.id),
      ...data.attentionMembers.map(item => item.target.id),
      ...[...data.attentionDelegated, ...data.readyDeliveries].flatMap(item => item.target?.id ?? []),
    ]),
  )
  const hasNeeds =
    data.attentionSessions.length > 0
    || data.attentionMembers.length > 0
    || data.attentionDelegated.length > 0
    || data.readyDeliveries.length > 0
    || data.replyDrafts.length > 0
    || reach.requests.length > 0
    || pendingProposals.length > 0
    || beside.length > 0
  // Two dispatched sessions of one 待办 are one thing to go through, so they share its row.
  const delegatedThings = new Map<string, DelegatedWorkItem[]>()
  for (const item of data.attentionDelegated) {
    const id = item.target?.id
    const key = (id && needsYouIn(shell.needsYouHere, { sessions: new Set([id]) })[0]?.key) || item.handoff.id
    const rows = delegatedThings.get(key)
    if (rows) rows.push(item)
    else delegatedThings.set(key, [item])
  }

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
    && chat.lastMessage.preview
      ? { title: lastChat.title, text: chat.lastMessage.preview, at: chat.lastMessage.at }
      : undefined
  const inProgress = data.runningSessions.length + data.runningDelegated.length + data.waitingReturn.length
  const completed = data.returnedDelegated.length + data.recentRuns.length
  // The snapshot counts what two reads have yet to bring: nothing may be called quiet until they have.
  const proposalsOut = data.pendingProposals > 0 && !proposalsFresh
  const readFailed = (proposalsOut && proposalRead.state === 'failed') || (data.heldRequests > 0 && reach.failed)
  const reading = !readFailed && !hasNeeds && (proposalsOut || (data.heldRequests > 0 && reach.requests.length === 0))
  const calm = !readFailed && !reading && !hasNeeds && inProgress === 0 && completed === 0
  const hasDraft =
    calm
    && canDraft
    && (chat?.state === 'empty'
      ? !!shell.firstChatDrafts.peek(owner, true).trim()
      : chat?.state === 'ready' && shell.hasSessionDraft(chat.sessionId))
  const starter = calm && canDraft && !hasDraft && chat?.state === 'empty' ? templateOf(agent) : undefined
  const activeDecision = data.attentionSessions.some(task => task.id === opened) ? opened : data.attentionSessions[0]?.id

  const presets = presetsOn ? (
    <PresetsCard shell={shell} canDispatch={canDispatch} onDispatch={preset => setDispatch({ scope, chat: chatId, preset })} />
  ) : undefined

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
                {dispatch?.scope === scope && (
                  <AgentDispatch
                    shell={shell}
                    owner={owner}
                    initial={dispatch.preset}
                    blocked={!canDispatch}
                    onClose={() => setDispatch(undefined)}
                  />
                )}
                {phone && !agent?.workComputer && (
                  <SegmentedControl<Exclude<AgentPageTab, 'chat'>>
                    className="agent-wb-views"
                    label={COPY.views}
                    size="md"
                    value={overview ? 'home' : 'tasks'}
                    options={[
                      {
                        value: 'home',
                        label: COPY.overview,
                        ...(needsYou > 0 ? { badge: <Count value={needsYou} tone="warn" /> } : {}),
                      },
                      { value: 'tasks', label: AGENT_SPACE_COPY.codeSessions },
                    ]}
                    onValueChange={next => {
                      if (next !== (overview ? 'home' : 'tasks')) shell.openMyAgent(agentPageTarget(owner, next))
                    }}
                  />
                )}
                {!overview && (
                  <header className="agent-wb-task-head">
                    <FilterPills<'code' | 'collaboration'>
                      label={COPY.taskViews}
                      value={view}
                      options={[
                        { value: 'code', label: COPY.tasks },
                        { value: 'collaboration', label: COPY.together },
                      ]}
                      onValueChange={next => shell.openMyAgent({ id: owner, tab: 'home', work: next })}
                    />
                    {view === 'code' && (
                      <DispatchEntry shell={shell} owner={owner} onDispatch={() => setDispatch({ scope, chat: chatId })} />
                    )}
                  </header>
                )}
                {view === 'code' && <AgentSessions shell={shell} owner={owner} work={work} frozen={frozen} />}
                {view === 'collaboration' && (
                  <>
                    <AgentBatches shell={shell} />
                    <AgentTeams shell={shell} work={work} frozen={frozen} />
                    <AgentCollaboration shell={shell} owner={owner} restoreId={shell.restoringExchange} />
                    {presets && <div className="agent-wb-split">{presets}</div>}
                    {shell.agentMentions.source !== owner && !work.teams.length && !presetsOn && (
                      <p className="agent-profile-quiet">{AGENT_SPACE_COPY.cannotStart}</p>
                    )}
                  </>
                )}
                {writes.held
                  && writes.state?.write.key.startsWith('proposal:')
                  && (!overview || !pendingProposals.some(item => writes.state?.write.key.startsWith(`proposal:${item.id}:`))) && (
                    <WriteNotice state={writes.state} onRetry={() => void writes.retry()} />
                  )}

                {overview && readFailed && (
                  <InlineNotice
                    tone="warn"
                    title={COPY.readFailed}
                    action={
                      <Button
                        onClick={() => {
                          reloadProposals()
                          reloadReach()
                        }}>
                        {COPY.retry}
                      </Button>
                    }
                  />
                )}
                {overview && reading && <Loading label={COPY.checking} />}

                {overview && hasNeeds && (
                  <section
                    className="work-overview work-overview-group agents-home-waiting"
                    data-group="attention"
                    aria-label={COPY.needsYou}>
                    <header className="work-overview-group-heading">
                      <Icon icon={WaitingGlyph} size={16} />
                      <h3>{COPY.needsYou}</h3>
                      {needsYou > 0 && <Count value={needsYou} />}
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
                      <div className="agent-wb-reach" role="group" aria-label={COPY.reachGroup}>
                        {reach.requests.length > 1 && (
                          <div className="agent-wb-proposals-head">
                            <span>
                              {COPY.reachGroup} · {formatNumber(reach.requests.length)}
                            </span>
                          </div>
                        )}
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
                        {[...delegatedThings].map(([key, rows]) => (
                          <li key={key}>
                            {rows.map(item => (
                              <DelegatedRow key={item.handoff.id} shell={shell} owner={owner} item={item} />
                            ))}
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
                    {beside.length > 0 && (
                      <ul className="work-overview-list">
                        {beside.map(item => (
                          <li key={item.key}>
                            <NeedsYouRow shell={shell} item={item} now={now} />
                          </li>
                        ))}
                      </ul>
                    )}
                    {pendingProposals.length > 0 && (
                      <div className="agent-wb-proposals" role="group" aria-label={COPY.proposalsGroup}>
                        {pendingProposals.length > 1 && (
                          <div className="agent-wb-proposals-head">
                            <span>
                              {COPY.proposalsGroup} · {formatNumber(pendingProposals.length)}
                            </span>
                            {memoryProposals.length >= 2 && canRun && (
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
                            )}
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

                {overview && inProgress > 0 && (
                  <section className="work-overview-group agents-home-working" data-group="running" aria-label={COPY.running}>
                    <header className="work-overview-group-heading">
                      <Icon icon={RunningGlyph} size={16} />
                      <h3>{COPY.running}</h3>
                      <Count value={inProgress} />
                    </header>
                    <ul className="work-overview-list">
                      {data.runningSessions.map(task => (
                        <li key={task.id}>
                          <TopicItemRow shell={shell} task={task} frozen={frozen} live />
                        </li>
                      ))}
                      {[...data.runningDelegated, ...data.waitingReturn].map(item => (
                        <li key={item.handoff.id}>
                          <DelegatedRow shell={shell} owner={owner} item={item} />
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {overview && completed > 0 && (
                  <section className="work-overview-group" data-group="completed" aria-label={COPY.completed}>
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
                {calm && overview && (
                  <div className="agent-wb-calm" data-group="calm">
                    <p>
                      <Icon icon={CircleCheckGlyph} size={16} />
                      {hasDraft ? COPY.calmDraft : frozen ? COPY.calmBefore : COPY.calm}
                    </p>
                    {(starter || hasDraft) && (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={EditGlyph}
                        tooltip={starter?.firstStepLabel}
                        onClick={() => {
                          if (starter) {
                            shell.fillAgentDraft(owner, starter.firstStepPrompt)
                            return
                          }
                          openChat()
                          if (chat?.state === 'ready') shell.focusChatDraft?.()
                        }}>
                        {starter ? COPY.firstTask : AGENT_SPACE_COPY.continueDraft}
                      </Button>
                    )}
                  </div>
                )}

                {overview && (
                  <HomeMore
                    shell={shell}
                    owner={owner}
                    agent={agent}
                    harness={harness}
                    data={data}
                    otherTopics={otherTopics}
                    writes={writes}
                    canRun={canRun}
                    frozen={frozen}
                    unreachable={unreachable}
                    lastReply={lastReply}
                    onContinue={openChat}
                    presets={presets}
                  />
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
