import { TransferSession } from './ProjectTransfer.tsx'
import { BrowserLinksContext } from '../panel/browser/BrowserLinks.tsx'
import { BrowserMiniPlayer } from '../panel/browser/BrowserMiniPlayer.tsx'
import { EvidenceActions } from '../agents/collaboration/EvidenceActions.tsx'
import { AgentWorkDestination } from '../agents/AgentWorkComputer.tsx'
import { SHELL_COPY } from './copy.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { readAfterCommit } from '../hooks/sharedResize.ts'

import { CONTINUATION_PROMPT, firstUserForked, holdsOlder, isBackingSession, readsProjectFiles } from '@latch-code/protocol'
import { errorMessage } from '../core/api.ts'
import { detailOwnsSummary } from '../core/projection.ts'
import { joinDraft } from '../core/draftHandoff.ts'
import { sessionReadOnly } from '../core/permissions.ts'
import { draftConfig, findHarness, harnessName as harnessLabel, projectFor } from '../composerChoice.ts'
import { ownModelName } from '../composer/modelReasoning.ts'
import { FORK_CONTINUATION_PROMPT, forkSource } from '../forkChoice.ts'
import { APPROVAL_COPY, RECOVERY_COPY } from '../core/securityCopy.ts'
import { FindBar } from '../components/FindBar.tsx'
import { useOpeningReferences } from '../components/FileReferences.tsx'
import { OlderHistoryRow, SkeletonTurns, useFindWholeHistory, useOlderHistory, usePrintWholeHistory } from './OlderHistory.tsx'
import { RebuildLostDialog } from '../history/RebuildLost.tsx'
import { Banner } from '../components/Banner.tsx'
import { JumpLatest } from '../components/JumpLatest.tsx'
import { ConversationRail } from '../components/ConversationRail.tsx'
import { Transcript } from '../components/Transcript.tsx'
import { FilePeek } from '../components/FilePeek.tsx'
import { PlanDraftActions } from '../components/MessageRow.tsx'
import { MoveHistory } from '../conversation/HarnessMove.tsx'
import { FillPlace } from '../panel/terminal/fills.ts'
import { isLive, liveMessageId } from '../conversation.ts'
import { ChangesLinkContext, DeliveryLinkContext, OutputsOpenContext, ToolDiffOpenContext } from '../conversation/changesLink.ts'
import { GitHubLinkScopeContext } from '../core/githubLinkSummaries.ts'
import { useTranscriptProjection } from '../conversation/useTranscriptProjection.ts'
import {
  Backdrop,
  Button,
  FolderGlyph,
  Hint,
  InlineNotice,
  HistoryGlyph,
  ShieldAlertGlyph,
  type BackdropKind,
  type BackdropLevel,
} from '@latch-code/ui'
import { PrFollowNotice, usePrFollowNotice } from '../panel/delivery/PrFollow.tsx'
import { ConnectionBanners } from './ConnectionBanners.tsx'
import {
  DEVICE_FAILURE_STEPS,
  OWNER_FAILURE_STEPS,
  panelAccounts,
  SendingBubble,
  SessionComposer,
  takeFailureStep,
} from './SessionComposers.tsx'
import { FAILURE_ACTION_LABEL, type FailureStep } from '../conversation/failureAction.ts'
import type { ShellState } from './useShellLayout.tsx'
import { SourceHandoffDock, type HandoffRequest } from '../handoffs/SourceHandoff.tsx'
import { TargetHandoffDock } from '../handoffs/TargetHandoff.tsx'
import { BatchCards, BatchProvider, BatchReadError } from '../agents/AgentBatches.tsx'
import { batchPlacement } from '../agents/agentBatches.ts'
import { AgentMentionHistory, EarlierMentions } from '../agents/AgentMentions.tsx'
import { ExternalConversationHeader } from '../agents/ExternalMessages.tsx'
import { AgentChatHistory } from '../agents/AgentChatHistory.tsx'
import { isPersonalChat, personalChat, topicOwner } from '../agents/chat.ts'
import { ProjectQuestion } from '../agents/ProjectWork.tsx'
import { projectQueryAvailable } from '../agents/projectWork.ts'
import type { ProjectSessionContextValue } from '../conversation/ProjectSessionSources.tsx'
import { DirectDispatchLine } from '../handoffs/DirectDispatchLine.tsx'
import { useUnstartedPress } from '../handoffs/unstartedPress.ts'
import { handedOverNow, useHandedOver } from '../handoffs/agentHandoff.ts'
import { forgetSelection, recentSelection, useTranscriptSelection } from '../handoffs/transcriptSelection.ts'
import { ReturnedResult } from '../handoffs/ReturnedResult.tsx'
import { codeReturnRequests, placeByTime, quotedSummary } from '../handoffs/model.ts'
import { useTopicSourceReplies } from '../agents/SourceReplies.tsx'
import { useTopicLearning } from '../agents/TopicLearning.tsx'
import { useTopicProposals } from '../agents/TopicProposals.tsx'
import { useSessionBoardProposals } from '../board/SessionProposals.tsx'
import { MemberLine } from '../teams/MemberLine.tsx'
import { MemberTile, RoundPageContext, TeamPageContext, type RoundPage, type TeamPage } from '../teams/teamPrimitives.tsx'
import { leadTeamOf, memberChoices } from '../teams/rounds.ts'
import { ReplyQuoteControl, ReplyQuoteSource } from '../conversation/ReplyQuoteControl.tsx'
import { clearQuoteHighlight, revealQuote, writeReplyQuote, type ReplyQuote } from '../conversation/replyQuote.ts'
import { SentCatalogue } from '../components/MentionedText.tsx'
import { placeTeams } from '../teams/placeTeams.tsx'
import { teamsOf } from '../teams/model.ts'
import { SideQuestionPanel, useSideQuestion } from '../conversation/SideQuestion.tsx'
import { SessionReviewCard } from '../conversation/SessionReviewCard.tsx'
import {
  TurnReviewContext,
  chooseDefaultReviewer,
  hasActiveSessionReview,
  type TurnReviewActions,
} from '../conversation/sessionReviewModel.ts'
import { useSessionReviews } from '../conversation/useSessionReviews.ts'
import { CodeSideQuestionHistory } from '../conversation/CodeSideQuestions.tsx'
import { useTopicResults } from '../agents/TopicResults.tsx'
import { agentDeliveryWords, findAgent, speakerOf } from '../agents/model.ts'
import { useExecutionWrites } from '../agents/useExecutionWrites.ts'
import { loginSurface } from '../panel/terminal/loginRuns.ts'
import { useOpenedMark } from '../core/attend.ts'
import { hasCatalogueTokens, peekHarnessCommands, useHarnessCommands } from '../hooks/useHarnessCommands.ts'
import { snapshotAuthority, snapshotScope } from '../core/useHarness.ts'
import { useEditFrom } from '../conversation/EditFrom.tsx'
import { sendingMessageFor, type SendingMessage as SendingView } from '../core/sendingMessage.ts'
import { SendingMessage } from '../components/SendingMessage.tsx'
import { defineCopy } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { GenerativeUiActionContext, type GenerativeUiActions } from '../generative-ui/actionContext.tsx'
import { GenerativeUiStage } from '../generative-ui/GenerativeUiStage.tsx'
import { GenerativeUiStageProvider } from '../generative-ui/stageContext.tsx'
import { useHostNow } from '../core/hostClock.ts'
import { workbenchDeliveryScope } from './useWorkbenchEvidence.ts'

const COPY = defineCopy(
  {
    openRebuilt: (title: string) => `打开「${title}」`,
    unfiltered: (count: number) => `${count} 个文件的 filter 没有运行`,
    unfilteredHint:
      '新工作树里这些文件的 filter（例如 Git LFS）没有运行，留成了 Git 里存的样子；要用 Git LFS 文件时，在终端里运行 git lfs pull。',
    homeUnavailable: '工作文件夹不可用',
    retryRead: '重试',
  },
  {
    openRebuilt: (title: string) => `Open “${title}”`,
    unfiltered: (count: number) => `Filters skipped for ${count} files`,
    unfilteredHint:
      'Git filters such as Git LFS were skipped for these files in the new worktree. The files contain the data stored in Git. To get the Git LFS files, run git lfs pull in the terminal.',
    homeUnavailable: 'Work folder unavailable',
    retryRead: 'Retry',
  },
)

/** Enough turns to fill a tall window from its top: the ones that do not fit are cut there. */
const SKELETON_SETS = [0, 1, 2, 3, 4, 5]

/** A newest page not here yet: whole turns down to where the latest reply ends, which is where one just opened lands. */
function TranscriptSkeleton({ loading }: { loading: boolean }) {
  // The detail can arrive before we know whether its rows fill the pane. Retire the skeleton in the same
  // pre-paint pass that measures them, so a short tail keeps the existing announcement and fade.
  const [shown, setShown] = useState(loading)
  if (loading && !shown) setShown(true)
  useLayoutEffect(() => (!loading && shown ? readAfterCommit(() => setShown(false)) : undefined), [loading, shown])
  if (!shown) return null
  return (
    <div className="transcript-loading">
      <div className="transcript-skeleton" role="status" aria-label={SHELL_COPY.loadingTranscript}>
        {SKELETON_SETS.map(set => (
          <SkeletonTurns key={set} />
        ))}
      </div>
    </div>
  )
}

/** Only an update the listing actually reports warrants waiting longer than the first quick check. */
const CHANGED_SESSION_MS = 400

/**
 * A session held from before that has moved on: drawn as it was, it would jump by what is new a moment later. A running
 * turn can change before even the list hears about it, so a fresh listing confirms that one first, unless it was read as
 * its row was pressed. Only that listing or the session's own read ends the wait, up to `CHANGED_SESSION_MS`: a clock
 * that ran out sooner drew what was held while a slow listing was still on its way, and what was new moved it after.
 * Every other session held is drawn with the click, and stays visible through all later updates.
 */
function useOpeningUpdate({ current, summary, harness, connection, snapshot, sessionError }: ShellState) {
  const held = current?.summary
  const id = held?.id
  const changed =
    held !== undefined
    && summary !== undefined
    && held.id === summary.id
    && (held.status !== summary.status || held.runId !== summary.runId || held.updatedAt < summary.updatedAt)
  const check =
    harness.cachedDetail
    && !harness.openedJustRead
    && connection === 'connected'
    && !sessionError
    && (changed || held?.status === 'running')
  const [opening, setOpening] = useState({ id, before: check ? snapshot : null })
  if (opening.id !== id) setOpening({ id, before: check ? snapshot : null })
  else if (opening.before && (!check || (!changed && opening.before !== snapshot && detailOwnsSummary(snapshot, current))))
    setOpening({ id, before: null })
  useLayoutEffect(() => {
    if (!opening.before) return undefined
    const limit = setTimeout(() => setOpening({ id: opening.id, before: null }), CHANGED_SESSION_MS)
    return () => clearTimeout(limit)
  }, [opening])
  return opening.before !== null
}

/** A cached detail does not need to wait for older history to fill the viewport. */
function useHeldAtOpening(sessionId: string | null, held: boolean): boolean {
  const [opened, setOpened] = useState({ sessionId, held })
  if (opened.sessionId !== sessionId) setOpened({ sessionId, held })
  return opened.sessionId === sessionId ? opened.held : held
}

// These callbacks live for the session. Capturing the view's render environment would keep old transcripts alive.
function planActions(id: string, planId: string, leave: (session: string, plan: string, text: string) => Promise<void>) {
  return { planId, leavePlan: (text: string) => void leave(id, planId, text) }
}

function quoteSource(id: string, find: ShellState['findReveal'], container: ShellState['reading']['containerRef']) {
  return { id, open: (quote: ReplyQuote) => revealQuote(quote, find, container.current) }
}

function reviewStarter(start: ReturnType<typeof useSessionReviews>['startReview']): TurnReviewActions['onStart'] {
  return opts => {
    void start(opts)
  }
}

/** Under the top bar: the notices and the conversation (or the new session). Phones draw it as paper. */
export function ConversationView({
  shell,
  visible,
  backdrop,
  backdropKind,
  starting,
}: {
  shell: ShellState
  visible: boolean
  backdrop: BackdropLevel
  /** 粒子 or 01, as this device chose. */
  backdropKind: BackdropKind
  starting: SendingView | null
}) {
  const {
    current,
    summary,
    startingChoice,
    composerRef,
    setToast,
    workspaceChanged,
    catalog,
    access,
    gate,
    approvals,
    active,
    harnessInfo,
    runningInfo,
    harnessName,
    reading,
    frozenAt,
    changesLink,
    openToolDiff,
    submission,
    choose,
    jumpToLatest,
    stopCode,
    stopText,
    stopRetry,
    retryStopped,
    homeStop,
    retryHome,
    refusedInput,
    sessionBlock,
    sessionError,
    connectionProblem,
    cancelState,
    fallbackStart,
    providerName,
    retry,
    coarse,
    phone,
    findOpen,
    setFindOpen,
    findFocus,
    startNew,
    findReveal,
    snapshot,
    topHarness,
    demo,
    selectedId,
    refresh,
    connection,
    handoffs,
    rebuiltInto,
    owner,
    openSettings,
  } = shell
  const routedModel = current?.summary.modelRoute?.model
  const startingModel = useMemo(() => {
    if (!startingChoice) return undefined
    const { catalog, choice } = startingChoice
    return routedModel ?? choice.model?.model ?? ownModelName(draftConfig(findHarness(catalog, choice.harnessId), choice.config)?.config)
  }, [startingChoice, routedModel])
  const authority = snapshotAuthority(snapshot)
  const delegationAccepted = selectedId !== null ? shell.delegation.acceptedForSession(selectedId) : undefined
  const delegationSendingView = delegationAccepted
    ? sendingMessageFor(
        snapshot,
        {
          sessionId: selectedId,
          submission: delegationAccepted.submission,
          state: 'accepted',
          startedAt: delegationAccepted.startedAt,
        },
        selectedId,
        current,
      )
    : null
  const activeSendingView = shell.sendingView ?? delegationSendingView
  const pendingSubmission = starting?.submission ?? activeSendingView?.submission
  const fallbackHarnessId = current?.summary.harnessId ?? summary?.harnessId ?? pendingSubmission?.harnessId
  const fallbackWorkspaceId = current?.summary.workspaceId ?? summary?.workspaceId ?? pendingSubmission?.workspaceId
  const fallbackMode = current?.summary.mode ?? summary?.mode ?? pendingSubmission?.mode ?? 'agent'
  const fallbackHarness = fallbackHarnessId ? catalog?.harnesses.find(item => item.id === fallbackHarnessId) : undefined
  const peekedCatalogue =
    current?.commands === undefined && current?.skills === undefined
      ? peekHarnessCommands(shell.api.scope, authority, fallbackHarnessId, fallbackWorkspaceId)
      : undefined
  const sessionOpening =
    Boolean(starting) || Boolean(activeSendingView) || current?.activity?.phase === 'starting' || current?.activity?.phase === 'tracking'
  const hasCandidateTokens =
    hasCatalogueTokens(pendingSubmission?.prompt)
    || Boolean(sessionOpening && current?.messages.some(message => message.role === 'user' && hasCatalogueTokens(message.text)))
  const needsFallbackCatalogue =
    current?.commands === undefined
    && current?.skills === undefined
    && peekedCatalogue === undefined
    && sessionOpening
    && hasCandidateTokens
    && Boolean(fallbackHarness?.commandCatalogue)
    && fallbackHarness?.status === 'ready'
    && access.scopes.has('view')
    && connection === 'connected'
  const fetchedFallbackCatalogue = useHarnessCommands(
    needsFallbackCatalogue && fallbackHarness
      ? {
          harnessId: fallbackHarness.id,
          workspaceId: fallbackWorkspaceId,
          mode: fallbackMode,
          ...(pendingSubmission?.model ? { model: pendingSubmission.model } : {}),
        }
      : undefined,
    needsFallbackCatalogue
      ? JSON.stringify([authority, fallbackHarness?.id, fallbackHarness?.commandCatalogue?.generation, fallbackWorkspaceId])
      : '',
    { authority, poll: false },
  )
  const fallbackCatalogue = fetchedFallbackCatalogue ?? peekedCatalogue
  // A sent message draws its skills, commands and members as the input does; members only while this session leads a team.
  const leadTeam = current && catalog?.features?.teams ? leadTeamOf(shell.snapshot.teams, current.summary.id) : undefined
  const sentCatalogue = useMemo(
    () => ({
      commands: current?.commands ?? fallbackCatalogue?.commands,
      skills: current?.skills ?? fallbackCatalogue?.skills,
      members: leadTeam
        ? memberChoices(leadTeam, shell.snapshot.tasks).map(choice => ({
            ...choice,
            media: <MemberTile harnessId={choice.harnessId} harnesses={catalog?.harnesses ?? []} size={14} />,
          }))
        : undefined,
    }),
    [
      current?.commands,
      current?.skills,
      fallbackCatalogue?.commands,
      fallbackCatalogue?.skills,
      leadTeam,
      shell.snapshot.tasks,
      catalog?.harnesses,
    ],
  )
  const personalAgent = findAgent(snapshot, topicOwner(shell.summary) ?? '')
  const sideQuestion = useSideQuestion(selectedId)
  const sideQuestionPage = visible && phone && sideQuestion !== undefined && !sideQuestion.minimized
  const showTranscript = (visible || (Boolean(starting) && !shell.settings)) && !sideQuestionPage
  const showBackdrop = showTranscript && backdrop !== 'off'
  const { notice: prNotice, dismiss: dismissPrNotice } = usePrFollowNotice(
    selectedId,
    !starting && visible && !frozenAt && shell.canDeliver && readsProjectFiles(snapshot.device.dataScope),
  )
  // Only a conversation in view marks a failed run opened: not under the start page, settings, a page or the board.
  const source = shell.itemReturn?.target
  const canMarkOpened = !source || (!source.messageId && !source.userMessageId) || (source.runId && current?.summary.runId === source.runId)
  useOpenedMark(
    current?.summary,
    !!canMarkOpened && visible && shell.appFocused && (access.legacy || access.scopes.has('view')),
    connection === 'connected',
  )
  // Only the newest whole turns are read on opening; older ones as the reader nears the top, and all of them to find or print.
  // Rows read earlier stay while they are read again across a Host restart: the scope, not the instance, bounds them.
  // Resolve file chips and measure the tail in parallel. Neither should delay the other or blank the composer.
  const heldAtOpening = useHeldAtOpening(selectedId, current !== null && current.summary.id === selectedId)
  // A press can finish the detail read while its file references are still in flight. The hook
  // releases answered paths immediately and bounds the first paint of unresolved ones.
  const preparingPaths = useOpeningReferences(selectedId, current, catalog?.features?.filePreview === true)
  const updating = useOpeningUpdate(shell)
  const {
    preparing: preparingHistory,
    refresh: historyRefresh,
    alignLatest,
  } = useOlderHistory(current, reading, showTranscript && !starting, snapshotScope(snapshot), heldAtOpening)
  const projection = useTranscriptProjection(current, historyRefresh?.messages)
  const liveId = current && isLive(current) ? liveMessageId(current) : undefined
  const displayedHistory = historyRefresh ? historyRefresh.history : current?.history
  const preparing = !starting && (preparingHistory || preparingPaths || updating)
  const loadingTranscript = preparing || (!starting && current === null && !activeSendingView && !sessionError)
  const printFailed = (text: string) => shell.setToast({ text, tone: 'error' })
  usePrintWholeHistory(current, printFailed)
  // Opening the empty field must not fetch older pages or replace hundreds of offscreen slots.
  const [hasFindQuery, setHasFindQuery] = useState(false)
  if (!findOpen && hasFindQuery) setHasFindQuery(false)
  const searching = findOpen && hasFindQuery
  const findComplete = useFindWholeHistory(current, searching)
  const olderHeld = holdsOlder({ history: displayedHistory })
  const handing = catalog?.features?.handoffs === true && current !== null && !current.summary.personal
  // A topic of 我的 Agent is a conversation with the helper: it answers, under its own face and name.
  const { customAgents, generalAgent } = snapshot
  const speakerSummary = current?.summary ?? summary
  const agent = speakerSummary?.agent ?? (delegationAccepted ? { customAgentId: delegationAccepted.owner } : undefined)
  const generalChat = speakerSummary?.generalChat
  const speaker = useMemo(
    () =>
      agent === undefined && generalChat === undefined ? undefined : speakerOf({ customAgents, generalAgent }, { agent, generalChat }),
    [customAgents, generalAgent, agent, generalChat],
  )
  const projectOwner = current && isPersonalChat(snapshot, current.summary) ? topicOwner(current.summary) : undefined
  const executionWrites = useExecutionWrites(shell, projectOwner ?? '')
  const [retiringPersonalChat, setRetiringPersonalChat] = useState(false)
  // Follow a switch made on another device only from the primary chat the person was already viewing.
  // A deliberately opened historical record, a pending write or an unsent draft stays where it is.
  const lastPrimary = useRef<{ owner: string; sessionId: string; authority: string } | null>(null)
  useEffect(() => {
    const prior = lastPrimary.current
    if (!showTranscript || !current || current.summary.id !== selectedId || shell.retainedDetail) {
      lastPrimary.current = null
      return
    }
    const authority = snapshotAuthority(snapshot)
    if (projectOwner) {
      lastPrimary.current = { owner: projectOwner, sessionId: selectedId, authority }
      return
    }
    if (!prior || prior.sessionId !== selectedId || prior.authority !== authority || shell.profileShown) return
    lastPrimary.current = null
    const slot = personalChat(snapshot, prior.owner)
    if (!slot?.history?.some(item => item.sessionId === selectedId && item.reason === 'harness-changed')) return
    if (shell.submission.isTargetBusy(`session:${selectedId}`) || shell.hasSessionDraft(selectedId) || shell.attachmentDraft.items.length)
      return
    shell.openMyAgent({ id: prior.owner })
  }, [showTranscript, current, selectedId, snapshot, shell, projectOwner])
  const projectIndex = projectOwner ? shell.projectWorkIndex : undefined
  const queryAvailable = !!projectOwner && projectQueryAvailable(snapshot, projectOwner, current?.summary, personalAgent)
  const projectTime = Math.floor(useHostNow() / 60_000) * 60_000
  const projectContext = useMemo<ProjectSessionContextValue | undefined>(
    () =>
      projectIndex
        ? {
            index: projectIndex,
            approvals: shell.projectWorkDecisions,
            stopping: shell.stopping,
            now: projectTime,
            connected: connection === 'connected',
            onOpen: shell.openProjectSession,
          }
        : undefined,
    [projectIndex, shell.projectWorkDecisions, shell.stopping, projectTime, connection, shell.openProjectSession],
  )
  const sourceReplies = useTopicSourceReplies(shell, current, projection.turns, showTranscript)
  // A retry on the Agent home may have replaced a failed, cached read while the chat was hidden.
  const placeProposals = useTopicProposals(shell, showTranscript ? current : null)
  const placeLearning = useTopicLearning(shell, current)
  const placeResults = useTopicResults(shell, current)
  const placeBoard = useSessionBoardProposals(shell, current)
  const ownTeams = useMemo(() => (current ? teamsOf(snapshot.teams, current.summary.id) : []), [snapshot.teams, current?.summary.id])
  const revealMessage = reading.reveal
  const canStopTeam = access.scopes.has('run')
  const computer = access.local ? undefined : shell.computer
  const showTeamError = useStableCallback((text: string) => setToast({ text, tone: 'error' }))
  const teamPage = useMemo<TeamPage>(
    () => ({
      harnesses: catalog?.harnesses ?? [],
      openSession: choose,
      reveal: revealMessage,
      refresh,
      canStop: canStopTeam,
      onError: showTeamError,
      catalog,
      deviceId: snapshot.device.id,
      access,
      dataScope: snapshot.device.dataScope,
      manageProviders: shell.manageProviders,
      computer,
      leadWorkspaceId: current?.summary.workspaceId,
      leadHarnessId: current?.summary.harnessId,
      approvals: snapshot.approvals,
      gateFor: shell.gateFor,
      approvalBusy: shell.approvalBusy,
      statuses: shell.statuses,
      onDecide: shell.onDecide,
      canRetryApproval: shell.canRetryApproval,
      checkApproval: shell.checkApproval,
    }),
    [
      catalog,
      choose,
      revealMessage,
      refresh,
      canStopTeam,
      showTeamError,
      snapshot.device.id,
      snapshot.device.dataScope,
      snapshot.approvals,
      access,
      shell.manageProviders,
      computer,
      current?.summary.workspaceId,
      current?.summary.harnessId,
      shell.gateFor,
      shell.approvalBusy,
      shell.statuses,
      shell.onDecide,
      shell.canRetryApproval,
      shell.checkApproval,
    ],
  )
  const roundPage = useMemo<RoundPage>(() => ({ tasks: snapshot.tasks, teams: snapshot.teams }), [snapshot.tasks, snapshot.teams])
  // 带文字记录重新开始 where the session supports in-place text recovery (or account moves), is idle, and is not on a route.
  const canReseed =
    access.scopes.has('run')
    && (harnessInfo?.capabilities.models.textRecovery === true || harnessInfo?.capabilities.models.accountSwitch === true)
    && current !== null
    && !active
    && current.summary.modelRoute === undefined
    && current.messages.length > 0
  const canContinueTurn = Boolean(retry) && !active && current !== null
  const baseSteps = owner ? OWNER_FAILURE_STEPS : access.scopes.has('run') ? DEVICE_FAILURE_STEPS : undefined
  const failureSteps = useMemo((): readonly FailureStep[] | undefined => {
    const extra: FailureStep[] = [...(canReseed ? (['reseed'] as const) : []), ...(canContinueTurn ? (['continue-turn'] as const) : [])]
    return extra.length ? [...(baseSteps ?? []), ...extra] : baseSteps
  }, [canReseed, canContinueTurn, baseSteps])
  const otherAccount =
    current !== null && panelAccounts(catalog, harnessInfo, runningInfo ?? harnessInfo, current.summary.personal !== undefined).length > 0
  const placeOwnTeams = useMemo(
    () => (current && ownTeams.length ? placeTeams(ownTeams, current, { name: harnessName, harness: harnessInfo }) : undefined),
    [current, ownTeams, harnessName, harnessInfo],
  )
  const sessionReviewsEnabled =
    catalog?.features?.sessionReviews === true
    && current !== null
    && !current.summary.personal
    && !isBackingSession(current.summary)
    && access.scopes.has('view')
  // This callback also backs every settled turn's review menu.
  const notify = useCallback((text: string, tone: 'ok' | 'error' = 'ok') => setToast({ text, tone }), [setToast])
  const sessionReviews = useSessionReviews({
    sessionId: current?.summary.id,
    detail: current,
    snapshot,
    catalog,
    enabled: sessionReviewsEnabled,
    onToast: notify,
  })
  const activeReviewPresent =
    hasActiveSessionReview(snapshot.sessionReviews, current?.summary.id)
    || sessionReviews.starting
    || sessionReviews.reviews.some(item => item.status === 'starting' || item.status === 'running')
  const canReview = access.scopes.has('run')
  const defaultReviewer = useMemo(
    () => chooseDefaultReviewer(sessionReviews.reviewerOptions, current?.summary.harnessId, catalog?.defaults?.harnessId),
    [sessionReviews.reviewerOptions, current?.summary.harnessId, catalog?.defaults?.harnessId],
  )
  const fillGenerativeUiPrompt = useStableCallback((prompt: string) => {
    submission.setDraft(previous => joinDraft(previous, prompt))
    requestAnimationFrame(() => composerRef.current?.focus())
  })
  const sendGenerativeUiPrompt = useStableCallback((prompt: string) => submission.send({ prompt }))
  const canFillGenUi =
    visible
    && !starting
    && current !== null
    && shell.inputId === current.summary.id
    && access.scopes.has('run')
    && !sessionReadOnly(current.summary)
    && gate.kind === 'open'
    && !current.summary.archived
    && connection === 'connected'
    && !submission.pending
    && !submission.sending
  const canSendGenUi = canFillGenUi && !active
  const planning = current?.config?.find(option => option.category === 'collaboration' && option.currentValue === 'plan')
  const lastMessage = current?.messages.at(-1)
  const planId = canSendGenUi && planning && current?.summary.status === 'idle' && lastMessage?.proposedPlan ? lastMessage.id : undefined
  const fillReply = useStableCallback((id: string, text: string) => {
    if (canFillGenUi && selectedId === id && shell.inputId === id && !frozenAt) fillGenerativeUiPrompt(text)
  })
  const leavePlan = useStableCallback(async (id: string, messageId: string, text: string) => {
    if (selectedId !== id || !planning || planId !== messageId || shell.configBusy.has(id)) return
    if (await shell.setConfig(planning.id, 'default')) fillReply(id, text)
  })
  const planDraftActions = useMemo(
    () => (selectedId && planId && frozenAt === undefined ? planActions(selectedId, planId, leavePlan) : undefined),
    [selectedId, frozenAt, planId, leavePlan],
  )
  const shellPreviews = currentShell()?.previews
  const canRunWidgetScripts = access.local && shellPreviews?.protocolVersion === 1 && shellPreviews?.widgets === true
  const widgetShellNeedsRestart =
    access.local && shellPreviews?.protocolVersion === 1 && shellPreviews?.htmlScripts === true && !shellPreviews?.widgets
  const generativeUiActions = useMemo<GenerativeUiActions>(
    () => ({
      ...(current?.summary.id ? { sessionId: current.summary.id } : {}),
      canWrite: canFillGenUi,
      canRunWidgetScripts,
      ...(widgetShellNeedsRestart ? { widgetShellNeedsRestart: true } : {}),
      ...(canFillGenUi ? { fillPrompt: fillGenerativeUiPrompt } : {}),
      ...(canSendGenUi ? { sendPrompt: sendGenerativeUiPrompt } : {}),
    }),
    [
      current?.summary.id,
      canFillGenUi,
      canSendGenUi,
      canRunWidgetScripts,
      widgetShellNeedsRestart,
      fillGenerativeUiPrompt,
      sendGenerativeUiPrompt,
    ],
  )
  const latestTurnKey = projection.turns.at(-1)?.key
  const turnReviewControl = useMemo<TurnReviewActions | null>(() => {
    if (!sessionReviewsEnabled || !canReview || current?.summary.archived || active || activeReviewPresent || !defaultReviewer) return null
    return {
      defaultReviewer,
      otherReviewers: sessionReviews.reviewerOptions.filter(opt => opt.key !== defaultReviewer.key),
      latestTurnKey,
      onStart: reviewStarter(sessionReviews.startReview),
    }
  }, [
    sessionReviewsEnabled,
    canReview,
    current?.summary.archived,
    active,
    activeReviewPresent,
    defaultReviewer,
    sessionReviews.reviewerOptions,
    latestTurnKey,
    sessionReviews.startReview,
  ])
  const insertReviewDraft = useStableCallback((text: string) => {
    const append = (previous: string) => {
      const gap = !previous || previous.endsWith('\n\n') ? '' : previous.endsWith('\n') ? '\n' : '\n\n'
      return `${previous}${gap}${text}`
    }
    const input = composerRef.current
    if (input && !input.disabled) {
      const value = append(input.value)
      input.edit(value, { start: value.length, end: value.length })
    } else {
      submission.setDraft(append)
    }
    requestAnimationFrame(() => composerRef.current?.focus())
  })
  const placeSessionReviews = useMemo(() => {
    if (!sessionReviews.reviews.length) return undefined
    const sourceAgentName = speaker?.name ?? harnessName
    const canRunReview = access.scopes.has('run') && !current?.summary.archived && !sessionReadOnly(current?.summary)
    return (turns: ReadonlyArray<{ key: string; at: number | undefined }>) => {
      const turnKeys = new Set(turns.map(t => t.key))
      const fallbackKey = turns.at(-1)?.key ?? ''
      const byTurn = new Map<string, ReactNode[]>()
      for (const review of sessionReviews.reviews) {
        const key = turnKeys.has(review.turnMessageId) ? review.turnMessageId : fallbackKey
        const list = byTurn.get(key) ?? []
        const childTask = review.reviewSessionId ? snapshot.tasks.find(t => t.id === review.reviewSessionId) : undefined
        list.push(
          <SessionReviewCard
            key={review.id}
            review={review}
            harnesses={catalog?.harnesses ?? []}
            childTask={childTask}
            approvals={snapshot.approvals}
            approvalBusy={shell.approvalBusy}
            onDecide={(approval, decision, optionId) => {
              shell.onDecide(approval, decision, optionId)
            }}
            sourceAgentName={sourceAgentName}
            sourceActive={active}
            canRun={canRunReview}
            hasActiveReview={activeReviewPresent}
            busy={sessionReviews.busyIds.has(review.id) || sessionReviews.starting}
            phone={phone}
            reviewerOptions={sessionReviews.reviewerOptions}
            onStop={() => {
              void sessionReviews.stopReview(review.id)
            }}
            onApply={opts => {
              void sessionReviews.applyReview(review.id, opts)
            }}
            onReReview={reviewer => {
              void sessionReviews.startReview({
                scope: review.scope,
                ...(review.scope === 'turn' ? { turnMessageId: review.turnMessageId } : {}),
                reviewer:
                  reviewer
                  ?? (review.reviewer.kind === 'agent'
                    ? { kind: 'agent', agentId: review.reviewer.id }
                    : { kind: 'harness', harnessId: review.reviewer.harnessId }),
              })
            }}
            onInsertDraft={canRunReview ? insertReviewDraft : undefined}
            onRevealMessage={revealMessage}
            onToast={text => setToast({ text, tone: 'ok' })}
          />,
        )
        byTurn.set(key, list)
      }
      return new Map([...byTurn].map(([k, nodes]) => [k, <div className="session-review-stack">{nodes}</div>]))
    }
  }, [
    sessionReviews.reviews,
    sessionReviews.busyIds,
    sessionReviews.starting,
    sessionReviews.reviewerOptions,
    sessionReviews.stopReview,
    sessionReviews.applyReview,
    sessionReviews.startReview,
    speaker?.name,
    harnessName,
    access.scopes,
    current?.summary,
    snapshot.tasks,
    snapshot.approvals,
    catalog?.harnesses,
    shell.approvalBusy,
    shell.onDecide,
    active,
    activeReviewPresent,
    phone,
    insertReviewDraft,
    revealMessage,
    setToast,
  ])
  const [handoffRequest, setHandoffRequest] = useState<HandoffRequest | null>(null)
  const [rebuilding, setRebuilding] = useState<string>()
  useLasting(() => setRebuilding(undefined), [selectedId])
  // A session brought in as it was whose Harness lost it: rebuilt as text, through the same choice as an import.
  const lostImport =
    stopCode === 'harness-session-lost'
    && current?.summary.imported?.mode === 'native'
    && catalog?.features?.historyImport === 1
    && access.scopes.has('run')
  const recoverText =
    stopCode === 'harness-session-lost'
    && harnessInfo?.capabilities.models.textRecovery === true
    && access.scopes.has('run')
    && current
    && !active
    && !current.summary.modelRoute
    && !!current.messages.length
  const importedFrom = current?.summary.imported && catalog?.harnesses.find(item => item.id === current.summary.imported!.from)
  const handoffNonce = useRef(0)
  // The text last selected in the conversation: a message action, or 交给 Agent, takes it along.
  useTranscriptSelection(handing)
  const takeHandoff = (messageIds: string[]) => {
    const text = recentSelection(id => messageIds.includes(id))
    forgetSelection()
    handoffNonce.current += 1
    setHandoffRequest({ nonce: handoffNonce.current, sessionId: current!.summary.id, messageIds, ...(text ? { text } : {}) })
  }
  const handOff = useStableCallback(takeHandoff)
  const chatOwner = topicOwner(current?.summary)
  const returnChat = chatOwner ? personalChat(snapshot, chatOwner) : undefined
  const returnRequests = useMemo(
    () => codeReturnRequests(snapshot.handoffs, current?.summary.id, returnChat),
    [snapshot.handoffs, current?.summary.id, returnChat],
  )
  const returned = useMemo(
    () =>
      handing
        ? handoffs.handoffs.filter(
            item =>
              item.sourceSessionId === current.summary.id
              && (item.result || (item.contentRemoved && item.status === 'returned') || (item.deliveryDraft && !item.contentRemoved)),
          )
        : [],
    [handing, handoffs.handoffs, current?.summary.id],
  )
  const mentions =
    shell.agentMentions.source && shell.agentMentions.source === topicOwner(current?.summary) ? shell.agentMentions : undefined
  const batches = shell.agentBatches.source === projectOwner ? shell.agentBatches.rows : undefined
  const placeMentions = (turns: ReadonlyArray<{ key: string; at: number | undefined }>, groupedIds?: ReadonlySet<string>) => {
    if (!mentions?.rows.length) return undefined
    const grouped = placeByTime(
      turns,
      mentions.rows
        .filter(
          item =>
            !groupedIds?.has(item.id)
            || item.sourceSessionId !== current?.summary.id
            || item.sourceAgentId !== projectOwner
            || item.initiator !== 'agent',
        )
        .map(item => ({ at: item.createdAt, item })),
    )
    return new Map(
      [...grouped].map(([key, rows]) => [
        key,
        <AgentMentionHistory
          mentions={mentions}
          items={rows.map(row => row.item)}
          snapshot={snapshot}
          open={shell.openMentionTarget}
          reportError={false}
        />,
      ]),
    )
  }
  const renderResult = (item: (typeof returned)[number]) => {
    const target = snapshot.tasks.find(task => task.id === item.targetSessionId)
    const targetId = item.targetSessionId
    const summaryRow = snapshot.handoffs?.find(row => row.id === item.id)
    const agentDelivery = summaryRow ? agentDeliveryWords(summaryRow) : undefined
    return (
      <ReturnedResult
        key={item.id}
        handoff={item}
        agentDelivery={agentDelivery}
        targetTitle={target ? target.title || SHELL_COPY.untitled : undefined}
        {...(target ? { onOpenTarget: () => choose(target.id) } : {})}
        {...(targetId && catalog?.features?.filePreview
          ? {
              onOpenFile: (file: { root: string; path: string }) =>
                shell.openFile({ sessionId: targetId, reference: file.path, rootId: file.root }),
            }
          : {})}
        {...(target
          ? {
              onOpenMessage: (messageId: string) => {
                shell.selectSearchHit({
                  sessionId: target.id,
                  messageId,
                  title: target.title,
                  snippet: '',
                  match: { start: 0, end: 0 },
                  updatedAt: target.updatedAt,
                  archived: target.archived === true,
                })
              },
            }
          : {})}
        {...(target
        && catalog?.features?.gitDelivery === true
        && access.scopes.has('run')
        && !sessionReadOnly(target)
        && target.mode !== 'chat'
          ? {
              delivery: {
                canReadFiles: readsProjectFiles(snapshot.device.dataScope),
                offline: connection === 'reconnecting' || connection === 'offline',
                status: target.status,
              },
            }
          : {})}
        {...(access.scopes.has('run')
          ? {
              onQuote: (text: string) => {
                submission.setDraft(previous => quotedSummary(previous, text))
                requestAnimationFrame(() => composerRef.current?.focus())
              },
            }
          : {})}
      />
    )
  }
  // What the person started for this Agent themselves, at the moment they pressed.
  const pressed = useMemo(
    () => (handing ? handoffs.handoffs.filter(item => item.direct && item.sourceSessionId === current.summary.id) : []),
    [handing, handoffs.handoffs, current?.summary.id],
  )
  const placePressed = (turns: ReadonlyArray<{ key: string; at: number | undefined }>) => {
    const placed = placeByTime(
      turns,
      pressed.map(item => ({ at: item.createdAt, item })),
    )
    return new Map(
      [...placed].map(([key, items]) => [
        key,
        items.map(({ item }) => (
          <DirectDispatchLine
            key={item.id}
            handoff={item}
            onOpen={item.targetSessionId ? () => choose(item.targetSessionId!) : undefined}
          />
        )),
      ]),
    )
  }
  // A first press opened this chat and was then refused: its words stand here with no task and no turn.
  const unstarted = useUnstartedPress(shell, current)
  const placeUnstarted = (turns: ReadonlyArray<{ key: string; at: number | undefined }>) =>
    new Map(
      turns.slice(-1).map(({ key }) => [
        key,
        <p key="unstarted-press" className="code-return-line" role="note">
          {unstarted}
        </p>,
      ]),
    )
  // What the person handed to an Agent from this session, at the moment the task started.
  const handedOver = useHandedOver(shell.api.scope, current?.summary.id)
  const handed = useMemo(() => handedOverNow(handedOver, snapshot), [handedOver, snapshot.handoffs])
  const placeHanded = (turns: ReadonlyArray<{ key: string; at: number | undefined }>) => {
    const placed = placeByTime(
      turns,
      handed.map(item => ({ at: item.handoff.createdAt, item })),
    )
    return new Map(
      [...placed].map(([key, items]) => [
        key,
        items.map(({ item: { handoff, agentId, name } }) => (
          <DirectDispatchLine
            key={handoff.id}
            handoff={handoff}
            to={findAgent(snapshot, agentId)?.name ?? name}
            onOpen={handoff.targetSessionId ? () => choose(handoff.targetSessionId!) : undefined}
          />
        )),
      ]),
    )
  }
  const placeReturned = (turns: ReadonlyArray<{ key: string; at: number | undefined }>, groupedIds?: ReadonlySet<string>) => {
    const placed = placeByTime(
      turns,
      returned
        .filter(item => !groupedIds?.has(item.id) || item.contentRemoved || item.deliveryDraft)
        .map(item => ({ at: item.result?.at ?? item.updatedAt, item })),
    )
    return new Map([...placed].map(([key, items]) => [key, items.map(({ item }) => renderResult(item))]))
  }
  const transcriptPlaced = useMemo(() => {
    if (
      !returned.length
      && !pressed.length
      && !handed.length
      && !unstarted
      && !placeLearning
      && !placeProposals
      && !placeResults
      && !placeBoard
      && !sourceReplies.cards
      && !placeOwnTeams
      && !placeSessionReviews
      && !mentions?.rows.length
      && !batches?.length
    )
      return undefined
    return (turns: ReadonlyArray<{ key: string; at: number | undefined }>) => {
      const grouped = batches?.length ? batchPlacement(batches, current?.summary.id, turns) : undefined
      const cards = grouped && new Map([...grouped.byTurn].map(([key, rows]) => [key, <BatchCards batches={rows} />]))
      // After a turn, what it proposed comes first (想定时), then the results of what was
      // set up since, which can only come later.
      return joinPlaced(
        joinPlaced(
          joinPlaced(
            joinPlaced(
              joinPlaced(
                joinPlaced(
                  pressed.length ? placePressed(turns) : handed.length ? placeHanded(turns) : unstarted ? placeUnstarted(turns) : undefined,
                  returned.length ? placeReturned(turns, grouped?.handoffs) : undefined,
                ),
                joinPlaced(placeLearning?.(turns), placeProposals?.(turns)),
              ),
              placeBoard?.(turns),
            ),
            // A team started from a turn's proposal stands where that proposal stood.
            placeOwnTeams?.(turns),
          ),
          placeSessionReviews?.(turns),
        ),
        joinPlaced(cards, joinPlaced(joinPlaced(placeResults?.(turns), placeMentions(turns, grouped?.mentions)), sourceReplies.cards)),
      )
    }
  }, [
    batches,
    current?.summary.id,
    projectOwner,
    pressed,
    handed,
    unstarted,
    returned,
    placeLearning,
    placeProposals,
    placeBoard,
    placeOwnTeams,
    placeSessionReviews,
    placeResults,
    mentions,
    sourceReplies.cards,
  ])
  const forkChoice = () => ({
    harnessId: current?.summary.harnessId,
    workspaceId: projectFor(catalog, current?.summary),
    mode: current?.summary.mode ?? ('agent' as const),
  })
  const mayEdit = !!current && access.scopes.has('run')
  const editFrom = useEditFrom({
    sessionId: current?.summary.id,
    agentMode: current?.summary.mode !== 'chat',
    changes: catalog?.features?.changes === true,
    dataScope: snapshot.device.dataScope,
    phone,
    // This device's unconfirmed new-session message holds the new composer until it settles; an edit would take its place.
    held: () => (submission.pendingFor('new') ? SHELL_COPY.pendingEdit : undefined),
    onToast: notify,
    onEdit: (_message, before, draft) => {
      if (!current) return
      choose(null)
      // The first message has nothing before it: in a fork, it goes on from where the fork began; otherwise the Host
      // starts a new session from this one (`editOf`), as private as it and marked where it began from outside content.
      const from = before
        ? { taskId: current.summary.id, upToMessageId: before, title: current.summary.title }
        : current.summary.forkOf
          ? {
              taskId: current.summary.forkOf.taskId,
              upToMessageId: current.summary.forkOf.upToMessageId,
              title: current.summary.forkOf.title,
            }
          : { taskId: current.summary.id, title: current.summary.title }
      submission.setFork({ ...from, choice: forkChoice(), source: forkSource(current, harnessInfo) })
      submission.setDraft(draft.text)
      shell.seedEdit({ refs: draft.refs, attachments: draft.attachments })
      shell.showHome()
    },
  })
  const quoteSession = current?.summary.id
  useEffect(() => clearQuoteHighlight, [quoteSession])
  const replyQuoteSource = useMemo(
    () => (quoteSession === undefined ? undefined : quoteSource(quoteSession, findReveal, reading.containerRef)),
    [quoteSession, findReveal, reading.containerRef],
  )
  const handleInsertReplyQuote = useStableCallback((quote: ReplyQuote) => {
    if (
      !current
      || quote.sessionId !== current.summary.id
      || !current.messages.some(row => row.id === quote.messageId && row.role === 'assistant')
    )
      return
    const append = (previous: string) => {
      const gap = !previous || previous.endsWith('\n\n') ? '' : previous.endsWith('\n') ? '\n' : '\n\n'
      return previous + gap + writeReplyQuote(quote) + '\n\n'
    }
    const input = composerRef.current
    if (input && !input.disabled) {
      const value = append(input.value)
      input.edit(value, { start: value.length, end: value.length })
    } else submission.setDraft(append)
    document.getSelection()?.removeAllRanges()
    input?.focus()
  })
  const changesEnabled = catalog?.features?.changes === true && readsProjectFiles(snapshot.device.dataScope)
  const changesUndo: 'read-only' | 'open' = current && !sessionReadOnly(current.summary) && access.scopes.has('run') ? 'open' : 'read-only'
  const changesOffline = connection === 'reconnecting' || connection === 'offline'
  const transcriptChanges = useMemo(
    () => ({ enabled: changesEnabled, undo: changesUndo, offline: changesOffline }),
    [changesEnabled, changesUndo, changesOffline],
  )
  const handleFailureStep = useStableCallback((step: FailureStep) => {
    if (step === 'reseed') void shell.reseedSession()
    else if (step === 'continue-turn') retry?.onResend(CONTINUATION_PROMPT)
    else takeFailureStep(step, openSettings)
  })
  const handleCopyError = useStableCallback((cause: unknown) => {
    setToast({ text: errorMessage(cause), tone: 'error' })
  })
  const handleEditFrom = useStableCallback(
    (message: Parameters<typeof editFrom.start>[0], before: Parameters<typeof editFrom.start>[1]) => {
      void editFrom.start(message, before)
    },
  )
  const canEditFrom = mayEdit && catalog?.features?.fork === true
  const handleFork = useStableCallback((upToMessageId: string, draft: string = FORK_CONTINUATION_PROMPT) => {
    if (!current) return
    submission.setFork({
      taskId: current.summary.id,
      upToMessageId,
      title: current.summary.title,
      choice: forkChoice(),
      source: forkSource(current, harnessInfo),
    })
    choose(null)
    submission.setDraft(draft)
    shell.showHome()
  })
  const canFork = catalog?.features?.fork === true && access.scopes.has('run')
  const transcriptLogin = useMemo(
    () =>
      runningInfo?.login && current
        ? {
            harnessId: runningInfo.id,
            account: runningInfo.account,
            login: runningInfo.login,
            // In this session's 终端 tab, where it can have one.
            surface: loginSurface(catalog?.features, current.summary.archived || current.summary.personal ? undefined : current.summary.id),
          }
        : undefined,
    [
      runningInfo?.id,
      runningInfo?.account,
      runningInfo?.login,
      catalog?.features,
      current?.summary.archived,
      current?.summary.personal,
      current?.summary.id,
    ],
  )
  const stableOwnTeams = useMemo(() => (ownTeams.length ? ownTeams : undefined), [ownTeams])
  const githubLinkSummariesEnabled = catalog?.features?.githubLinkSummaries === true && snapshot.device.dataScope === 'all'
  const githubAvatarsEnabled = catalog?.features?.githubAvatars === true && readsProjectFiles(snapshot.device.dataScope)
  const githubLinkScope = useMemo(
    () => (current ? { sessionId: current.summary.id, enabled: githubLinkSummariesEnabled, avatars: githubAvatarsEnabled } : undefined),
    [current?.summary.id, githubLinkSummariesEnabled, githubAvatarsEnabled],
  )
  // Same engine, same project, in a fork when the Host can make one; what was being written goes along.
  const continueInNew = () => {
    if (!current || !access.scopes.has('run')) {
      startNew()
      return
    }
    // A prompt refused on its way back or stranded in the stopped session's queue goes along into the new session's draft.
    const ownDraft = submission.readDraft() || (refusedInput?.from === 'send' ? (refusedInput.prompt ?? '') : '')
    const queuedItems = (current.queue ?? []).filter(item => item.delivery === undefined)
    // One that only waits for its time to say 「继续」 here has nothing to say there.
    const queuedTexts = queuedItems
      .filter(item => item.sendAt === undefined || item.contentRevision)
      .map(item => item.text.trim())
      .filter(Boolean)
    const draft = [...queuedTexts, ownDraft].filter(Boolean).join('\n\n')
    // A Personal Agent's primary 1:1 chat stays in 我的 Agent: retire the stopped segment into inline history and carry its draft.
    if (
      projectOwner
      && personalAgent
      && !personalAgent.workComputer
      && catalog?.features?.agentHarnessSwitch
      && snapshot.device.dataScope === 'all'
    ) {
      if (retiringPersonalChat || executionWrites.saving) return
      setRetiringPersonalChat(true)
      const stoppedId = current.summary.id
      const preserveDrainedDraft = () => {
        if (!draft) return
        submission.setDraft(draft)
        shell.firstChatDrafts.save(projectOwner, draft, true)
      }
      void (async () => {
        let drainedAny = false
        try {
          for (const item of queuedItems) {
            await shell.api(`tasks/${encodeURIComponent(stoppedId)}/queue/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
            drainedAny = true
          }
          const updated = await executionWrites.submit({
            baseRevision: personalAgent.revision,
            harnessId: personalAgent.harnessId,
            switchHarness: true,
          })
          if (!updated) {
            if (drainedAny) preserveDrainedDraft()
            return
          }
          if (draft) shell.firstChatDrafts.save(projectOwner, draft, true)
          submission.setDraft('')
          shell.openMyAgent({ id: projectOwner })
        } catch (error) {
          if (drainedAny) preserveDrainedDraft()
          shell.setToast({ text: errorMessage(error), tone: 'error' })
        } finally {
          setRetiringPersonalChat(false)
        }
      })()
      return
    }
    if (!catalog?.features?.fork) {
      startNew()
      return
    }
    const last = current.messages.at(-1)
    if (!last) {
      startNew()
      return
    }
    choose(null)
    submission.setFork({
      taskId: current.summary.id,
      upToMessageId: last.id,
      title: current.summary.title,
      choice: forkChoice(),
      source: forkSource(current, harnessInfo),
    })
    submission.setDraft(draft)
    shell.showHome()
  }
  return (
    <div className={showBackdrop ? 'workspace-body ui-backdrop-host' : 'workspace-body'}>
      {showBackdrop && (
        <Backdrop
          className="workbench-backdrop"
          kind={backdropKind}
          level={backdrop}
          paused={!visible || shell.route.entry !== 'sessions' || shell.route.start === true}
          running={(active || starting?.state === 'sending') && frozenAt === undefined ? 1 : 0}
        />
      )}
      <ConnectionBanners shell={shell} />
      {/* The Host answers but refused this session's read: said here, the connection's banner stays for the connection. */}
      {!starting && (
        <Banner show={Boolean(sessionError) && !connectionProblem} scope={selectedId ?? ''}>
          {sessionError && (
            <InlineNotice
              tone="error"
              title={sessionError}
              action={
                <Button
                  size="xs"
                  onClick={() => {
                    void refresh()
                  }}>
                  {COPY.retryRead}
                </Button>
              }
            />
          )}
        </Banner>
      )}
      {!starting && (
        <Banner show={Boolean(sessionBlock) && !workspaceChanged.has(selectedId ?? '')} scope={selectedId ?? ''}>
          {sessionBlock && <InlineNotice tone="neutral">{sessionBlock}</InlineNotice>}
        </Banner>
      )}
      {starting || selectedId !== null ? (
        <GenerativeUiActionContext.Provider value={generativeUiActions}>
          <GenerativeUiStageProvider scope={selectedId ?? 'starting'}>
            <div className="genui-stage-layout">
              <div className="conversation">
                {!starting && selectedId && !sideQuestionPage && <ExternalConversationHeader shell={shell} sessionId={selectedId} />}
                <div
                  className="transcript-shell"
                  data-preparing={preparing || undefined}
                  data-pr-notice={prNotice ? '' : undefined}
                  inert={sideQuestionPage || undefined}>
                  {!starting && visible && current && access.scopes.has('run') && !current.summary.archived && !submission.pending && (
                    <ReplyQuoteControl key={current.summary.id} sessionId={current.summary.id} insert={handleInsertReplyQuote} />
                  )}
                  {showBackdrop && <span className="transcript-backdrop-clear" data-backdrop-clear="" aria-hidden="true" />}
                  {!starting && findOpen && current && (
                    <FindBar
                      sessionId={current.summary.id}
                      revision={current.sync?.revision ?? current.cursor}
                      liveId={liveId}
                      messages={current.messages}
                      complete={findComplete}
                      onQueryActive={setHasFindQuery}
                      focusRequest={findFocus}
                      fallbackFocus={composerRef}
                      onReveal={findReveal}
                      onClose={() => setFindOpen(false)}
                    />
                  )}
                  {!starting && current && (
                    <ConversationRail
                      key={`rail:${current.summary.id}`}
                      turns={projection.turns}
                      sessionId={current.summary.id}
                      earlierTurns={displayedHistory?.earlier.turns ?? 0}
                      older={olderHeld}
                      liveId={liveId}
                      getReadingMessageId={reading.getReadingMessageId}
                      subscribeToReadingAnchor={reading.subscribeToReadingAnchor}
                      onReveal={reading.reveal}
                    />
                  )}
                  <div
                    className="transcript"
                    ref={reading.containerRef}
                    {...reading.handlers}
                    data-backdrop-scroll={showBackdrop ? '' : undefined}
                    aria-label={SHELL_COPY.transcript}>
                    <div
                      className="transcript-content"
                      ref={reading.contentRef}
                      inert={preparing || undefined}
                      data-align-latest={alignLatest && !starting ? '' : undefined}
                      data-retained={shell.retainedDetail ? '' : undefined}>
                      {/* Keep history outside the active session’s terminal, diffs, links and review controls. */}
                      {!starting && current && !olderHeld && projectOwner && showTranscript && !shell.retainedDetail && (
                        <AgentChatHistory shell={shell} owner={projectOwner} reading={reading} />
                      )}
                      <SentCatalogue.Provider value={sentCatalogue}>
                        {starting ? (
                          <SendingMessage view={starting} showUnknown={false} />
                        ) : current === null ? (
                          activeSendingView ? (
                            <SendingMessage
                              key={activeSendingView.submission.requestId}
                              view={activeSendingView}
                              {...(speaker ? { speaker } : {})}
                            />
                          ) : (
                            <SendingBubble shell={shell} />
                          )
                        ) : (
                          <FillPlace.Provider
                            value={
                              shell.canTerminal && shell.terminalTarget?.sessionId === current.summary.id ? current.summary.id : undefined
                            }>
                            <ChangesLinkContext.Provider value={changesLink}>
                              <BrowserLinksContext.Provider
                                value={shell.browserLinks?.sessionId === selectedId ? shell.browserLinks : null}>
                                <DeliveryLinkContext.Provider value={shell.deliveryLink}>
                                  <GitHubLinkScopeContext.Provider value={githubLinkScope}>
                                    <ToolDiffOpenContext.Provider value={openToolDiff}>
                                      <OutputsOpenContext.Provider value={shell.openOutputs}>
                                        <TeamPageContext.Provider value={teamPage}>
                                          <RoundPageContext.Provider value={roundPage}>
                                            <TurnReviewContext.Provider value={turnReviewControl}>
                                              {olderHeld && (
                                                <OlderHistoryRow
                                                  detail={{
                                                    summary: current.summary,
                                                    ...(displayedHistory ? { history: displayedHistory } : {}),
                                                  }}
                                                />
                                              )}
                                              {mentions && <EarlierMentions mentions={mentions} />}
                                              {!olderHeld && current.summary.worktree?.unfiltered !== undefined && (
                                                <div className="session-start-note" role="note">
                                                  <Hint label={COPY.unfiltered(current.summary.worktree.unfiltered)}>
                                                    {COPY.unfilteredHint}
                                                  </Hint>
                                                </div>
                                              )}
                                              {!olderHeld && current.summary.teamOf && (
                                                <MemberLine
                                                  summary={current.summary}
                                                  teams={snapshot.teams}
                                                  tasks={snapshot.tasks}
                                                  harnesses={catalog?.harnesses}
                                                  untitled={SHELL_COPY.untitled}
                                                  onOpen={choose}
                                                />
                                              )}
                                              {!olderHeld && current.summary.forkOf?.moved && (
                                                <MoveHistory
                                                  snapshot={snapshot}
                                                  currentId={current.summary.id}
                                                  fork={current.summary.forkOf}
                                                  harnesses={catalog?.harnesses}
                                                  to={{ name: harnessName, harness: harnessInfo }}
                                                  resumed={firstUserForked(current)}
                                                />
                                              )}
                                              <ReplyQuoteSource.Provider value={replyQuoteSource!}>
                                                <PlanDraftActions.Provider value={planDraftActions}>
                                                  <BatchProvider shell={shell} returned={returned} renderResult={renderResult}>
                                                    <TransferSession.Provider
                                                      value={
                                                        showTranscript
                                                        && !shell.retainedDetail
                                                        && !current.summary.archived
                                                        && !current.summary.reviewOf
                                                        && !current.summary.roomOf
                                                        && !current.summary.projectCoordinatorOf
                                                          ? current.summary.id
                                                          : undefined
                                                      }>
                                                      <FilePeek
                                                        sessionId={current.summary.id}
                                                        scope={
                                                          showTranscript
                                                          && !shell.retainedDetail
                                                          && access.scopes.has('view')
                                                          && readsProjectFiles(snapshot.device.dataScope)
                                                          && catalog?.features?.filePreview
                                                            ? snapshotAuthority(snapshot)
                                                            : undefined
                                                        }>
                                                        <Transcript
                                                          detail={current}
                                                          codeReturns={returnRequests}
                                                          deliveryScope={
                                                            showTranscript
                                                            && !shell.retainedDetail
                                                            && shell.canDeliver
                                                            && !current.summary.archived
                                                              ? workbenchDeliveryScope(snapshot)
                                                              : undefined
                                                          }
                                                          refreshingHistory={historyRefresh !== undefined}
                                                          retained={shell.retainedDetail}
                                                          projectSessionContext={projectContext}
                                                          live={shell.liveDetail}
                                                          observeStream={showTranscript && frozenAt === undefined}
                                                          projection={projection}
                                                          wrapSourceTurn={sourceReplies.wrapTurn}
                                                          replyViewport={reading.containerRef}
                                                          getReadingMessageId={reading.getReadingMessageId}
                                                          onSource={choose}
                                                          failureSteps={failureSteps}
                                                          otherAccount={otherAccount}
                                                          checkUnknown={access.scopes.has('run')}
                                                          onFailureStep={handleFailureStep}
                                                          onCopyError={handleCopyError}
                                                          {...(canEditFrom ? { onEditFrom: handleEditFrom } : {})}
                                                          onFork={canFork ? handleFork : undefined}
                                                          approvals={approvals}
                                                          harnessName={harnessName}
                                                          startingModel={startingModel}
                                                          {...(speaker ? { speaker } : {})}
                                                          login={transcriptLogin}
                                                          harness={topHarness}
                                                          demo={demo}
                                                          active={active}
                                                          changes={transcriptChanges}
                                                          {...(current.summary.personal ? {} : { onStopSubagent: shell.stopSubagent })}
                                                          {...(catalog?.features?.moveToBackground && access.scopes.has('run')
                                                            ? { onMoveToBackground: shell.moveToBackground }
                                                            : {})}
                                                          onReveal={reading.reveal}
                                                          onInspectSubagent={shell.inspectSubagent}
                                                          inspectedSubagentId={shell.inspectedSubagentId}
                                                          contextToolMessageId={shell.contextToolMessageId}
                                                          findOpen={searching}
                                                          revealMessageId={shell.revealMessageId}
                                                          newMarkMessageId={current.summary.id === selectedId ? shell.newMark : null}
                                                          {...(handing ? { onHandoff: handOff } : {})}
                                                          {...(stableOwnTeams ? { teams: stableOwnTeams } : {})}
                                                          {...(transcriptPlaced ? { placed: transcriptPlaced } : {})}
                                                          {...(frozenAt !== undefined ? { frozenAt } : {})}
                                                          cancelling={cancelState === 'cancelling'}
                                                          coarse={coarse}
                                                          providerName={providerName}
                                                          {...(fallbackStart !== undefined ? { fallbackStart } : {})}
                                                          {...(retry ? { retry } : {})}
                                                        />
                                                      </FilePeek>
                                                    </TransferSession.Provider>
                                                  </BatchProvider>
                                                </PlanDraftActions.Provider>
                                              </ReplyQuoteSource.Provider>
                                              {projectOwner && shell.agentBatches.source === projectOwner && (
                                                <BatchReadError shell={shell} />
                                              )}
                                              {mentions?.readError && (
                                                <AgentMentionHistory
                                                  mentions={mentions}
                                                  items={[]}
                                                  snapshot={snapshot}
                                                  open={shell.openMentionTarget}
                                                />
                                              )}
                                              <SendingBubble shell={shell} />
                                            </TurnReviewContext.Provider>
                                          </RoundPageContext.Provider>
                                        </TeamPageContext.Provider>
                                      </OutputsOpenContext.Provider>
                                    </ToolDiffOpenContext.Provider>
                                  </GitHubLinkScopeContext.Provider>
                                </DeliveryLinkContext.Provider>
                              </BrowserLinksContext.Provider>
                            </ChangesLinkContext.Provider>
                          </FillPlace.Provider>
                        )}
                      </SentCatalogue.Provider>
                    </div>
                    <TranscriptSkeleton loading={loadingTranscript} />
                  </div>
                  {!starting
                    && visible
                    && !sideQuestionPage
                    && !findOpen
                    && shell.browserShell
                    && shell.floatingPage
                    && shell.floatingPage.sessionId === selectedId && (
                      <BrowserMiniPlayer
                        key={shell.floatingPage.tabId}
                        shell={shell.browserShell}
                        tabId={shell.floatingPage.tabId}
                        onExpand={shell.expandBrowserPage}
                        onDismiss={shell.dismissBrowserPage}
                      />
                    )}
                  {/* A restored reader can be away from the bottom before the first detail arrives. Count from that
                      first visible detail, never from the empty skeleton. */}
                  {!starting && current && !preparing && (
                    <JumpLatest
                      key={`latest:${selectedId}`}
                      show={!reading.isFollowing}
                      onJump={jumpToLatest}
                      blocks={(current.history?.total ?? current.messages.length) + (liveId && !projection.byId.has(liveId) ? 1 : 0)}
                    />
                  )}
                </div>
                <div className="composer-dock" data-backdrop-clear={showBackdrop ? '' : undefined}>
                  {!starting && sourceReplies.statusNotice}
                  {!starting && rebuiltInto && (
                    <p className="composer-stop history-rebuilt" role="status">
                      <HistoryGlyph size={14} aria-hidden="true" />
                      <span>{SHELL_COPY.rebuiltNewSession}</span>
                      <Button size="xs" onClick={() => choose(rebuiltInto.id)}>
                        {COPY.openRebuilt(rebuiltInto.title || SHELL_COPY.untitled)}
                      </Button>
                    </p>
                  )}
                  {!starting && stopCode && !rebuiltInto && (
                    <p
                      className="composer-stop"
                      data-secure=""
                      data-recover-text={recoverText ? '' : undefined}
                      data-tone={stopCode === 'permission-drift' ? 'err' : stopCode === 'permission-unverified' ? 'warn' : undefined}
                      role="status">
                      <ShieldAlertGlyph size={14} aria-hidden="true" />
                      <span>
                        {stopText}
                        {recoverText && (
                          <>
                            <br />
                            {RECOVERY_COPY.recoverHint}
                          </>
                        )}
                      </span>
                      {recoverText && current && (
                        <Button
                          size="xs"
                          icon={HistoryGlyph}
                          disabled={
                            shell.configBusy.has(current.summary.id) || shell.configFeedback.get(current.summary.id)?.kind === 'unknown'
                          }
                          onClick={() => void shell.reseedSession()}>
                          {RECOVERY_COPY.recoverText}
                        </Button>
                      )}
                      {stopRetry && (
                        <Button size="xs" onClick={retryStopped}>
                          {APPROVAL_COPY.retry}
                        </Button>
                      )}
                      {lostImport && current && (
                        <Button size="xs" icon={HistoryGlyph} onClick={() => setRebuilding(current.summary.id)}>
                          {SHELL_COPY.rebuild}
                        </Button>
                      )}
                      {stopCode === 'agent-definition-changed' && access.admin && (
                        <Button size="xs" onClick={() => takeFailureStep('harness', openSettings)}>
                          {FAILURE_ACTION_LABEL.harness}
                        </Button>
                      )}
                      <Button size="xs" loading={retiringPersonalChat || executionWrites.saving} onClick={continueInNew}>
                        {RECOVERY_COPY.continueInNew}
                      </Button>
                    </p>
                  )}
                  {!starting && homeStop && !rebuiltInto && !stopCode && (
                    <div className="composer-stop" role="status">
                      <Hint label={COPY.homeUnavailable} lead={<FolderGlyph size={14} aria-hidden="true" />}>
                        {homeStop.reason}
                      </Hint>
                      <Button size="xs" onClick={retryHome}>
                        {APPROVAL_COPY.retry}
                      </Button>
                    </div>
                  )}
                  {!starting && lostImport && current && rebuilding === current.summary.id && catalog && (
                    <RebuildLostDialog
                      key={JSON.stringify([snapshot.instanceId, current.summary.id])}
                      phone={phone}
                      catalog={catalog}
                      summary={current.summary}
                      sourceLabel={importedFrom ? harnessLabel(importedFrom) : current.summary.imported!.from}
                      onClose={() => setRebuilding(undefined)}
                      onOpen={taskId => {
                        setRebuilding(undefined)
                        choose(taskId)
                        void refresh()
                      }}
                    />
                  )}
                  {!starting && handing && (
                    <>
                      <SourceHandoffDock
                        key={current.summary.id}
                        shell={shell}
                        request={handoffRequest}
                        onTaken={() => setHandoffRequest(null)}
                        handoffs={handoffs}
                      />
                      <TargetHandoffDock key={`target:${current.summary.id}`} shell={shell} handoffs={handoffs} />
                    </>
                  )}
                  {!starting && selectedId && (
                    <SideQuestionPanel
                      key={sideQuestion?.body.requestId ?? selectedId}
                      sourceId={selectedId}
                      question={sideQuestion}
                      visible={visible}
                      observeStream={visible && frozenAt === undefined}
                      tasks={shell.snapshot.tasks ?? []}
                      phone={phone}
                      onInsert={text => {
                        submission.setDraft(previous => (previous.trim() ? `${previous}\n\n${text}` : text))
                        composerRef.current?.focus()
                      }}
                      onOpen={id => choose(id)}
                    />
                  )}
                  {prNotice && (
                    <PrFollowNotice
                      notice={prNotice}
                      onOpen={() => {
                        dismissPrNotice()
                        shell.showSurface({ kind: 'delivery' })
                      }}
                    />
                  )}
                  <div inert={sideQuestionPage || undefined}>
                    <div className="collab-tools">
                      {!starting && projectOwner && visible && gate.kind === 'open' && (
                        <EvidenceActions shell={shell} owner={projectOwner} />
                      )}
                      {!starting
                        && projectOwner
                        && queryAvailable
                        && projectIndex
                        && visible
                        && access.scopes.has('run')
                        && gate.kind === 'open' && (
                          <ProjectQuestion
                            key={current?.summary.id}
                            projects={projectIndex.projects}
                            picked={shell.projectWorkSelection.projectId}
                            recipientName={speaker?.name}
                            disabled={connection !== 'connected' || !!submission.pending || submission.sending}
                            onAsk={projectId => shell.askAgentAboutProject(projectOwner, projectId)}
                          />
                        )}
                    </div>
                    {!starting
                    && personalAgent?.workComputer
                    && !shell.submission.pending
                    && !shell.stopping.has(selectedId ?? '')
                    && current?.summary.status !== 'running'
                    && current?.summary.status !== 'waiting-approval' ? (
                      <AgentWorkDestination
                        owner={personalAgent.id}
                        target={personalAgent.workComputer}
                        onNavigateInline={(hostId, agentId) => shell.navigateComputer(hostId, { kind: 'agent', agentId })}
                      />
                    ) : (
                      <>
                        {!starting && (
                          <CodeSideQuestionHistory
                            hasTurn={messageId => projection.turns.some(turn => turn.user?.id === messageId)}
                            revealTurn={reading.reveal}
                          />
                        )}
                        <SessionComposer
                          shell={shell}
                          home={Boolean(starting)}
                          pendingInTranscript={Boolean(starting)}
                          visible={visible || Boolean(starting)}
                          historyHint={!starting && !rebuiltInto ? sourceReplies.historyHint : undefined}
                          sidePanel={starting ? undefined : sideQuestion}
                        />
                      </>
                    )}
                  </div>
                </div>
              </div>
              <GenerativeUiStage />
            </div>
          </GenerativeUiStageProvider>
        </GenerativeUiActionContext.Provider>
      ) : null}
      {sourceReplies.dialog}
      {editFrom.dialog}
    </div>
  )
}

/** Two sets of rows placed in the timeline, each slot's rows in order. */
function joinPlaced(
  first: ReadonlyMap<string, ReactNode> | undefined,
  second: ReadonlyMap<string, ReactNode> | undefined,
): ReadonlyMap<string, ReactNode> {
  const joined = new Map<string, ReactNode>(first)
  for (const [key, node] of second ?? [])
    joined.set(
      key,
      joined.has(key) ? (
        <>
          {joined.get(key)}
          {node}
        </>
      ) : (
        node
      ),
    )
  return joined
}
