import { appendCodeQuestion } from '../core/draftHandoff.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'

import { SentCatalogue } from '../components/MentionedText.tsx'
import { promptInputOf } from '../composer/PromptEditor.tsx'
import { SendingMessage } from '../components/SendingMessage.tsx'
import type { SendingMessage as SendingView } from '../core/sendingMessage.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { hasCatalogueTokens, peekHarnessCommands, useHarnessCommands } from '../hooks/useHarnessCommands.ts'
import { ArrowDownLeft, Columns2, Users } from 'lucide-react'
import {
  Button,
  Collapse,
  EmptyState,
  FoldHeader,
  IconButton,
  InlineNotice,
  Loading,
  MessageGlyph,
  Scrim,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  CheckGlyph,
  CodeGlyph,
  FolderGlyph,
  GlobeGlyph,
  Icon,
  OverviewGlyph,
  PageGlyph,
  PinGlyph,
  PullRequestGlyph,
  ScheduleGlyph,
  type IconComponent,
} from '@latch-code/ui'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useReadingPosition } from '../core/useReadingPosition.ts'
import { AgentChatHistory } from './AgentChatHistory.tsx'
import { hostNow } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentWorkDestination } from './AgentWorkComputer.tsx'
import { AgentMentionHistory, EarlierMentions } from './AgentMentions.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { personalChat } from './chat.ts'
import { helperAbilities } from './helpers.ts'
import {
  colleagueGreeting,
  fillDraft,
  firstSteps,
  inOpeningDraft,
  neverSpokenTo,
  openingActions,
  openingChoices,
  reachRows,
  templateWelcome,
  type FirstStep,
  type OpeningAction,
} from './opening.ts'
import { OpeningReach, OpeningSteps } from './OpeningFirstDay.tsx'
import { AgentProfileAside } from './ProfileSlot.tsx'
import { takeDelegateFocus } from './delegateFocus.ts'
import { NewTopic } from './NewTopic.tsx'
import { agentHarnesses, dutyLine, findAgent, readsAgents, scheduleWords } from './model.ts'
import { voiceStyleLabel } from './PersonaStudio.tsx'
import { LockedAgents } from './parts.tsx'
import { EvidenceActions } from './collaboration/EvidenceActions.tsx'
import { ProjectQuestion } from './ProjectWork.tsx'
import { projectQueryAvailable, recentProjectQuestion } from './projectWork.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { suggestedWake } from './wakes.ts'
import { firstSchedule, templateOf } from './templates.ts'
import { TopicFrame } from './TopicFrame.tsx'
import { ResultStack } from './TopicResults.tsx'
import { useAgentDetail, useWaitingResults } from './useAgentData.ts'
import { unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    history: (name: string) => `与${name}的对话记录`,
    opening: (name: string) => `${name}的开场`,
    suggestions: '可以这样开始',
    missing: '找不到这个 Agent',
    maybeDeleted: '它可能已在别处删除。',
    backList: '回到列表',
    presetLabel: (presetName: string) => `请「${presetName}」分工处理`,
    presetDraft: (presetName: string) => `请按团队编制「${presetName}」推进以下任务：`,
    memoryCount: (count: number) => `已保存 ${formatNumber(count)} 条记忆`,
    pinnedCount: (count: number) => `置顶 ${formatNumber(count)} 条`,
    suggestedDrafts: '点击填入草稿',
    inDraft: '已填入草稿',
    recapRoom: (roomTitle: string) => `总结最近在「${roomTitle}」的结论`,
    recapRoomDraft: (roomTitle: string) => `帮我回顾并总结最近在聊天室「${roomTitle}」里的讨论结论与相关待办：`,
    moreFold: '更多建议',
    examples: '消息示例',
    readingResults: '正在读取定时结果…',
    readFailed: '定时结果暂时无法读取',
    retryRead: '重新读取',
    schedule: (when: string) => `设置定时任务 · ${when}`,
    scheduleHint: '先核对时间和任务，确认后才启用',
    wake: { reviewRequested: '设置 PR 邀审跟进', ciFailed: '设置 CI 失败跟进', issueLabel: '设置 Issue 标签跟进' },
    wakeHint: '打开 GitHub 设置。添加仓库并手动开启事件后才会自动查看和汇报。',
  },
  {
    history: (name: string) => `Chat history with ${name}`,
    opening: (name: string) => `Start with ${name}`,
    suggestions: 'Suggestions to get started',
    missing: 'Agent not found',
    maybeDeleted: 'It may have been deleted elsewhere.',
    backList: 'Back to list',
    presetLabel: (presetName: string) => `Work with “${presetName}”`,
    presetDraft: (presetName: string) => `Dispatch team preset “${presetName}” for this goal: `,
    memoryCount: (count: number) => plural(count, { one: '{n} saved memory', other: '{n} saved memories' }),
    pinnedCount: (count: number) => `${formatNumber(count)} pinned`,
    suggestedDrafts: 'Add to draft',
    inDraft: 'In draft',
    recapRoom: (roomTitle: string) => `Recap recent takeaways in “${roomTitle}”`,
    recapRoomDraft: (roomTitle: string) => `Recap the latest takeaways and action items from the “${roomTitle}” room: `,
    moreFold: 'More suggestions',
    examples: 'Message examples',
    readingResults: 'Loading schedule results…',
    readFailed: 'Schedule results unavailable',
    retryRead: 'Retry loading',
    schedule: (when: string) => `Set up schedule · ${when}`,
    scheduleHint: 'Review the time and instructions before enabling',
    wake: { reviewRequested: 'Set up PR review requests', ciFailed: 'Set up CI failure checks', issueLabel: 'Set up issue label checks' },
    wakeHint: 'Opens GitHub settings. Add a repository and enable the event to start automatic reports.',
  },
)

/** The relevant examples `owner` offers before its first message, from what it can really do here. */
export function agentOpening(shell: Pick<ShellState, 'api' | 'snapshot' | 'catalog'>, owner: string): OpeningAction[] {
  const { api, snapshot, catalog } = shell
  const agent = findAgent(snapshot, owner)
  const harness = agentHarnesses(catalog ?? undefined).find(item => item.id === (agent?.harnessId ?? 'standard'))
  const schedules = snapshot.automations?.filter(item => item.customAgentId === owner) ?? []
  const project = agent?.defaultProjectId ? catalog?.workspaces.find(item => item.id === agent.defaultProjectId)?.name : undefined
  const template = templateOf(agent)
  return openingActions({
    description: agent?.description,
    autoMemory: catalog?.features?.agentAutoMemory === true,
    abilities: harness ? helperAbilities(catalog ?? undefined, harness) : [],
    mode: agent?.mode ?? 'agent',
    schedules,
    canAutomate: catalog?.features?.automations === true && agent?.canAutomate === true,
    project,
    projectProgress: recentProjectQuestion(snapshot, owner, agent, hostNow(api)),
    canDispatchCode: Boolean(agent?.canDispatchCode),
    canUseGitHub: Boolean(agent?.canUseGitHub),
    canSearchWeb: Boolean(agent?.canSearchWeb),
    firstStep: template && { label: template.firstStepLabel, text: template.firstStepPrompt },
  })
}

function suggestionIcon(id: string): IconComponent {
  if (id.startsWith('room:')) return MessageGlyph
  if (id.startsWith('preset:')) return Users
  if (id.startsWith('schedule-')) return ScheduleGlyph
  switch (id) {
    case 'compare':
      return Columns2
    case 'dispatch-code':
      return CodeGlyph
    case 'github-read':
      return PullRequestGlyph
    case 'web-research':
      return GlobeGlyph
    case 'folder':
    case 'progress':
      return FolderGlyph
    case 'remember':
      return PinGlyph
    case 'duty':
    case 'summarize':
      return PageGlyph
    default:
      return OverviewGlyph
  }
}

/** The Agents whose 上手 list was put away. Kept for this page load only: no preference is saved per Agent. */
const stepsHidden = new Set<string>()

/**
 * The Agent speaks first: its face, turned to the person, and three things to ask that it can really do here (its name
 * and line are in the header above). Fixed, no model call; a click fills the input and sends nothing. Under them, for
 * this first day only: where its news will land, and the few steps that get it going. The steps stand in the open while
 * nobody has talked with it; for anyone coming back they are in the disclosure.
 */
export function Opening({
  shell,
  owner,
  name,
  draft,
  afterResult,
  disabled,
  onFill,
  onWrite,
}: {
  shell: ShellState
  owner: string
  name: string
  draft: string
  afterResult: boolean
  disabled: boolean
  onFill: (text: string) => void
  onWrite: () => void
}) {
  const { snapshot, catalog } = shell
  const agent = findAgent(snapshot, owner)
  const actions = agentOpening(shell, owner)
  const [hidden, setHidden] = useState(() => stepsHidden.has(owner))
  const canRun = shell.access.scopes.has('run')
  const canAutomate = catalog?.features?.automations === true && agent?.canAutomate === true
  const template = templateOf(agent)
  const initial =
    !afterResult
    && canRun
    && !disabled
    && canAutomate
    && !agent?.workComputer
    && snapshot.automations
    && !snapshot.automations.some(item => item.customAgentId === owner)
      ? firstSchedule(agent)
      : undefined
  const schedule = initial?.source === 'template' ? template?.suggestedSchedule : undefined
  const reach = reachRows({ canAutomate, canDispatchCode: Boolean(agent?.canDispatchCode) })
  const steps = hidden
    ? []
    : firstSteps({
        canConnect: shell.canBrowseMarketplace || shell.access.admin,
        canSchedule: canAutomate && canRun,
        scheduled: snapshot.automations?.some(item => item.customAgentId === owner && item.enabled && !item.pause) === true,
      })
  const step = (id: FirstStep['id']) => {
    if (id === 'connect') {
      if (shell.canBrowseMarketplace) shell.openMarketplace()
      else shell.openSettings('plugins')
    } else if (id === 'schedule') shell.openProfile(owner, 'schedules', initial)
    else onWrite()
  }
  const stepList = steps.length > 0 && (
    <OpeningSteps
      steps={steps}
      disabled={disabled}
      onStep={step}
      onHide={() => {
        stepsHidden.add(owner)
        setHidden(true)
      }}
    />
  )
  const firstDay = !afterResult && neverSpokenTo(agent, personalChat(snapshot, owner))
  const presetActions =
    agent?.canDispatchCode && snapshot.teamPresets?.length
      ? snapshot.teamPresets.slice(0, 2).map(preset => ({
          id: `preset:${preset.id}`,
          label: COPY.presetLabel(preset.name),
          text: COPY.presetDraft(preset.name),
        }))
      : []
  const canConfigure = Boolean(agent && !agent.workComputer && canRun && !disabled)
  const wake =
    !afterResult && canConfigure && catalog?.features?.agentWakes && shell.access.scopes.has('view')
      ? suggestedWake(template, agent)
      : undefined
  const [moreOpen, setMoreOpen] = useState(false)
  const detail = useAgentDetail(snapshot, owner)
  const savedPersona = detail.value?.detail.agent.persona
  const pinnedCount = moreOpen ? (detail.value?.detail.memories.filter(item => item.pinned).length ?? 0) : 0
  const duty = dutyLine(agent ?? {}).replace(/[。.！!？?]+$/u, '')
  const styleWord = voiceStyleLabel(savedPersona?.style ?? agent?.voiceStyle ?? template?.persona?.style ?? 'colleague')
  const welcome = template && templateWelcome(template.id)
  const hint = welcome?.hint ?? savedPersona?.voice?.trim()
  const memberRooms = (snapshot.agentRooms ?? []).filter(room => !room.archived && room.memberIds.includes(owner))
  const memoryCount = detail.value?.detail.memories.length ?? agent?.memoryCount ?? 0
  const roomAction: OpeningAction | undefined = memberRooms[0]
    ? {
        id: `room:${memberRooms[0].id}`,
        label: COPY.recapRoom(memberRooms[0].title),
        text: COPY.recapRoomDraft(memberRooms[0].title),
      }
    : undefined
  // Leave the primary example visible even with a team or room. Setup never adds a fourth action.
  const showWake = wake && (!schedule || (!roomAction && !presetActions.length))
  const wakeAction = wake && (
    <Button variant="ghost" className="agent-opening-action" title={COPY.wakeHint} onClick={() => shell.openProfile(owner, `wake-${wake}`)}>
      <Icon icon={PullRequestGlyph} size={16} />
      <span>{COPY.wake[wake]}</span>
      <Icon icon={ChevronRightGlyph} size={16} />
    </Button>
  )
  const { first, rest } = openingChoices(
    schedule ? actions.filter(item => item.id !== 'schedule-new') : actions,
    roomAction,
    presetActions,
    3 - Number(!!schedule) - Number(!!showWake),
  )
  const more = afterResult ? [...first, ...rest] : rest
  const included = draft ? [...first, ...rest].filter(action => inOpeningDraft(draft, action.text)) : []
  const offer = (action: OpeningAction) => {
    const added = included.includes(action)
    return (
      <Button
        key={action.id}
        size="md"
        variant="ghost"
        className="agent-opening-action"
        data-opening={action.id}
        disabled={disabled}
        title={added ? COPY.inDraft : COPY.suggestedDrafts}
        onClick={() => onFill(action.text)}>
        <Icon icon={suggestionIcon(action.id)} size={16} />
        <span>{action.label}</span>
        <Icon icon={added ? CheckGlyph : ArrowDownLeft} size={16} />
      </Button>
    )
  }

  return (
    <section className="agent-opening" aria-label={COPY.opening(name)}>
      <div className="agent-opening-turn">
        {!afterResult && (
          <>
            <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={64} bare />
            <div className="agent-opening-greeting">
              <p className="agent-opening-greeting-lead">{welcome?.question ?? colleagueGreeting(name, duty, first)}</p>
              {hint && <p className="agent-opening-greeting-sub">{hint}</p>}
            </div>
            <div className="agent-opening-actions" role="group" aria-label={COPY.suggestions}>
              {first.map(offer)}
              {showWake && wakeAction}
              {schedule && (
                <Button
                  variant="ghost"
                  className="agent-opening-action"
                  data-opening-schedule=""
                  title={COPY.scheduleHint}
                  onClick={() => shell.openProfile(owner, 'schedules', initial)}>
                  <Icon icon={ScheduleGlyph} size={16} />
                  <span>{COPY.schedule(scheduleWords(schedule.plan))}</span>
                  <Icon icon={ChevronRightGlyph} size={16} />
                </Button>
              )}
            </div>
            {firstDay && stepList}
          </>
        )}
        <div className="agent-opening-more">
          <FoldHeader open={moreOpen} onOpenChange={setMoreOpen}>
            {afterResult ? COPY.examples : COPY.moreFold}
          </FoldHeader>
          {!disabled && (!afterResult || moreOpen) && ((!schedule && !wake) || included.length > 0) && (
            <span className="agent-opening-caption" role="status">
              {included.length > 0 ? COPY.inDraft : COPY.suggestedDrafts}
            </span>
          )}
        </div>
      </div>
      <Collapse open={moreOpen} lazy>
        <div className="agent-opening-more-body">
          {(more.length > 0 || (wake && !showWake)) && (
            <div className="agent-opening-actions">
              {more.map(offer)}
              {!showWake && wakeAction}
            </div>
          )}
          {(styleWord || memoryCount > 0) && (
            <div className="agent-opening-eyebrow">
              {styleWord && <span className="agent-persona-badge">{styleWord}</span>}
              {memoryCount > 0 && (
                <Button variant="ghost" size="xs" onClick={() => shell.openProfile(owner, 'memory')}>
                  {COPY.memoryCount(memoryCount)}
                  {pinnedCount > 0 && <span>{COPY.pinnedCount(pinnedCount)}</span>}
                </Button>
              )}
            </div>
          )}
          <OpeningReach rows={reach} folded={shell.phone} />
          {!firstDay && stepList}
        </div>
      </Collapse>
    </section>
  )
}

/**
 * An Agent before its first message. The header holds its identity and opens its profile.
 */
export function AgentChat({ shell, owner, onBack }: { shell: ShellState; owner: string; onBack: () => void }) {
  const { snapshot, phone, connection } = shell
  // Reconnecting is no better than offline for a write: say which it is.
  const unreachable = unreachableWords(connection, snapshot.hostName)
  const offline = unreachable !== undefined
  const agent = findAgent(snapshot, owner)
  const confirming = snapshot.customAgents === undefined
  const missing = !confirming && agent === undefined
  const name = agent?.name ?? ''
  const locked = !readsAgents(snapshot)
  // Results of its schedules while it has no topic: they stay here, and the next topic keeps them.
  // Absence inside an authoritative map means zero. Older Hosts can omit the map entirely.
  const unbound = snapshot.agentResults && (snapshot.agentResults[owner]?.unbound ?? 0)
  const readResults = !locked && !missing && !confirming && shell.access.scopes.has('view') && unbound !== 0
  const { read: waitingRead, reload: reloadResults } = useWaitingResults(snapshot, readResults ? owner : null)
  const waiting = waitingRead.state === 'ready' ? waitingRead.value.results : []
  // The overview shortcut asked for the input: it takes the keys once this Agent's view mounts.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      takeDelegateFocus()
    })
    return () => cancelAnimationFrame(id)
  }, [owner])
  const frame = !locked && !missing && <TopicFrame shell={shell} owner={owner} current={null} />
  const draftState = useState(() => shell.firstChatDrafts.read(owner, !locked))
  const [draft] = draftState
  useLayoutEffect(() => {
    if (!locked && shell.access.scopes.has('run')) shell.firstChatDrafts.save(owner, draft, true)
  }, [shell.firstChatDrafts, shell.access.scopes, owner, draft, locked])
  const [, setDraft] = draftState
  const chat = personalChat(snapshot, owner)
  const pendingSubmission = shell.delegation.pendingFor(owner)
  const outgoingSubmission = shell.delegation.outgoingFor(owner)
  const pendingHere = pendingSubmission !== null
  const sendingHere = shell.delegation.sendingFor(owner)
  const sendingView: SendingView | null = outgoingSubmission
    ? { sessionId: null, submission: outgoingSubmission.submission, state: 'sending', startedAt: outgoingSubmission.startedAt }
    : pendingSubmission
      ? { sessionId: null, submission: pendingSubmission, state: 'unknown', startedAt: 0 }
      : null
  // Only while nothing has been said: a first message on its way, or another device's chat, has no opening.
  const mentions = shell.agentMentions.source === owner ? shell.agentMentions : undefined
  const hasMentions = !!(mentions?.rows.length || mentions?.readError || mentions?.before)
  const continuing = !locked && !missing && !confirming && !!chat?.history?.length && shell.access.scopes.has('view')
  const reading = useReadingPosition({
    sessionId: continuing ? owner : null,
    ready: continuing,
    contentVersion: sendingView?.submission.requestId ?? '',
  })
  const opening =
    !continuing
    && !hasMentions
    && !locked
    && !missing
    && !confirming
    && !agent?.workComputer
    && chat?.state === 'empty'
    && !pendingHere
    && !sendingHere
  // An actual result belongs above onboarding. Keep quiet-only summaries and the first send in their usual places.
  const pendingResult =
    opening
    && readResults
    && !!unbound
    && (waitingRead.state === 'loading' || waitingRead.state === 'confirming' || waitingRead.state === 'failed')
  const resultFirst = pendingResult || (opening && waiting.some(result => !result.quiet))
  const results = pendingResult ? (
    waitingRead.state === 'failed' ? (
      <InlineNotice
        className="agent-chat-results"
        tone="warn"
        title={COPY.readFailed}
        action={
          <Button size="xs" onClick={reloadResults} disabled={offline}>
            {COPY.retryRead}
          </Button>
        }
      />
    ) : (
      <Loading className="agent-chat-results" label={COPY.readingResults} />
    )
  ) : (
    waiting.length > 0 && <ResultStack shell={shell} owner={owner} results={waiting} className="agent-chat-results" />
  )
  // The editor applies the draft in its layout effect. Focus in the same commit, before the user can select text.
  const [focusRequest, requestFocus] = useState(0)
  const write = useCallback(() => requestFocus(n => n + 1), [])
  useLayoutEffect(() => {
    if (!focusRequest) return
    const input = promptInputOf(document.querySelector('.agent-chat-composer .composer-input'))
    if (!input || input.disabled || input.composing) return
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }, [focusRequest])
  const fill = useCallback(
    (text: string, fromCode?: boolean) => {
      setDraft(previous => (fromCode ? appendCodeQuestion(previous, text) : fillDraft(previous, text)))
      write()
    },
    [setDraft, write],
  )
  const seed = shell.agentDraftSeed?.owner === owner ? shell.agentDraftSeed : undefined
  useEffect(() => {
    if (!seed || locked || missing || confirming) return
    fill(seed.text, seed.fromCode)
    shell.consumeAgentDraftSeed(owner)
  }, [seed, locked, missing, confirming, fill, owner, shell.consumeAgentDraftSeed])
  const queryProjects = projectQueryAvailable(snapshot, owner, undefined, agent) ? shell.projectWorkIndex?.projects : undefined
  const earlier = mentions && (
    <>
      <EarlierMentions mentions={mentions} />
      <AgentMentionHistory mentions={mentions} snapshot={snapshot} open={shell.openMentionTarget} />
    </>
  )
  const authority = snapshotAuthority(snapshot)
  const sendingHarnessId = sendingView?.submission.harnessId ?? agent?.harnessId
  const sendingWorkspaceId = sendingView?.submission.workspaceId ?? agent?.defaultProjectId
  const sendingHarness = sendingHarnessId ? shell.catalog?.harnesses.find(item => item.id === sendingHarnessId) : undefined
  const peekedSendingCatalogue = sendingView
    ? peekHarnessCommands(shell.api.scope, authority, sendingHarnessId, sendingWorkspaceId)
    : undefined
  const needsSendingCatalogue =
    Boolean(sendingView)
    && peekedSendingCatalogue === undefined
    && hasCatalogueTokens(sendingView?.submission.prompt)
    && Boolean(sendingHarness?.commandCatalogue)
    && sendingHarness?.status === 'ready'
    && shell.access.scopes.has('view')
    && shell.connection === 'connected'
  const fetchedSendingCatalogue = useHarnessCommands(
    needsSendingCatalogue && sendingHarness && sendingView
      ? {
          harnessId: sendingHarness.id,
          workspaceId: sendingWorkspaceId,
          mode: sendingView.submission.mode ?? 'agent',
        }
      : undefined,
    needsSendingCatalogue
      ? JSON.stringify([authority, sendingHarness?.id, sendingHarness?.commandCatalogue?.generation, sendingWorkspaceId])
      : '',
    { authority, poll: false },
  )
  const sendingCatalogue = useMemo(() => {
    const fallback = fetchedSendingCatalogue ?? peekedSendingCatalogue
    return { commands: fallback?.commands, skills: fallback?.skills }
  }, [fetchedSendingCatalogue, peekedSendingCatalogue])
  const sending = !locked && !missing && !confirming && sendingView && (
    <div className="agent-chat-sending">
      <SentCatalogue.Provider value={sendingCatalogue}>
        <SendingMessage
          key={sendingView.submission.requestId}
          view={sendingView}
          showUnknown={false}
          speaker={agent ? { name: agent.name, avatar: agent.avatar ?? 'unknown' } : undefined}
        />
      </SentCatalogue.Provider>
    </div>
  )
  return (
    <div className="agent-chat" data-profile={shell.profileShown && !phone ? '' : undefined}>
      <div className="agent-chat-main">
        <header className="topbar topbar-frame" data-phone={phone ? '' : undefined}>
          {phone && <IconButton size="lg" className="topbar-back" label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
          {frame}
        </header>
        {continuing ? (
          <div
            className="agent-chat-body has-past"
            ref={reading.containerRef}
            {...reading.handlers}
            tabIndex={0}
            aria-label={COPY.history(name)}>
            <div className="transcript-content" ref={reading.contentRef}>
              <AgentChatHistory shell={shell} owner={owner} reading={reading} />
              {earlier}
              {results}
              {sending}
            </div>
          </div>
        ) : (
          (locked || missing || confirming || waiting.length > 0 || opening || hasMentions || sendingView !== null) && (
            <div className="agent-chat-body">
              {earlier}
              {resultFirst && results}
              {opening && (
                <Opening
                  key={owner}
                  shell={shell}
                  owner={owner}
                  name={name}
                  draft={draft}
                  afterResult={resultFirst}
                  disabled={!shell.access.scopes.has('run') || sendingHere}
                  onFill={fill}
                  onWrite={write}
                />
              )}
              {sending}
              {locked ? (
                <LockedAgents />
              ) : missing ? (
                <EmptyState
                  title={COPY.missing}
                  description={COPY.maybeDeleted}
                  action={<Button onClick={onBack}>{COPY.backList}</Button>}
                />
              ) : confirming ? (
                <EmptyState title={AGENT_SPACE_COPY.confirming} />
              ) : (
                !resultFirst && results
              )}
            </div>
          )
        )}
        {!locked && !missing && !confirming && (
          <div className="agent-chat-composer">
            <div className="collab-tools">
              {chat?.state === 'empty' && <EvidenceActions shell={shell} owner={owner} />}
              {queryProjects && chat?.state === 'empty' && shell.access.scopes.has('run') && (
                <ProjectQuestion
                  projects={queryProjects}
                  picked={shell.projectWorkSelection.projectId}
                  recipientName={name}
                  disabled={connection !== 'connected' || sendingHere || pendingHere}
                  onAsk={projectId => shell.askAgentAboutProject(owner, projectId)}
                />
              )}
            </div>
            {agent?.workComputer && !pendingHere ? (
              <AgentWorkDestination
                owner={owner}
                target={agent.workComputer}
                onNavigateInline={(hostId, agentId) => shell.navigateComputer(hostId, { kind: 'agent', agentId })}
              />
            ) : (
              <NewTopic
                key={owner}
                shell={shell}
                owner={owner}
                agent={agent}
                name={name}
                offline={offline}
                unreachable={unreachable}
                draftState={draftState}
                pendingInTranscript={sendingView !== null}
              />
            )}
          </div>
        )}
      </div>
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
