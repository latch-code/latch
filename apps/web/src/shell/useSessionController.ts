import { draftFigures } from '../composer/imageReferences.ts'
import { shortcutMatches } from '../workbenchShortcuts.ts'
import type { PromptInput } from '../composer/PromptEditor.tsx'
import { isPersonalChat, personalChatModel, topicOwner } from '../agents/chat.ts'
import { sessionAgent } from '../agents/model.ts'
import {
  RESEED_CONFIG_ID,
  advanceNotificationFeed,
  isStatefulNotificationKind,
  opensTurn,
  parseModelChoice,
  readsProjectFiles,
  serviceChoice,
  type AppSnapshot,
  type HostNotificationItem,
  type NotificationCategory,
  type NotificationKind,
  type RunEnd,
} from '@latch-code/protocol'
import {
  addLedgerIds,
  buildNotificationCenter,
  isActionRequiredEntry,
  notificationLedgerKey,
  readNotificationLedger,
  readyInProject,
  writeNotificationLedger,
  type NotificationCenterEntry,
  type NotificationLedgerState,
} from '../core/notificationCenter.ts'
import { attend, openedSettle, problemOpenedSettle, settledOpenedSettle } from '../core/attend.ts'
import { snapshotAuthority, type useHarness } from '../core/useHarness.ts'
import { forgetSessionMedia } from '../preview/mediaCache.ts'
import { forgetTurnChanges, prewarmTurnChanges } from '../conversation/useTurnChanges.ts'
import { forgetSessionCache } from '../core/sessionCache.ts'
import { forgetKnownFiles, prewarmFileReferences } from '../components/FileReferences.tsx'
import { forgetPersonEdit } from '../preview/personEdits.ts'
import { prewarmSessionMedia } from '../preview/prewarmMedia.ts'
import { hasFileMention } from '../fileMentions.ts'
import type { AttachmentRef, FileMention } from '@latch-code/protocol'
import {
  clearAllAttachmentTrays,
  clearAttachmentTray,
  markAttachmentTrayReleased,
  pruneSessionAttachmentTrays,
  useAttachments,
} from '../hooks/useAttachments.ts'
import { projectScopeCaption } from '../projects.tsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { writeClipboard } from '@latch-code/ui'
import type { Approval, SessionConfigOption, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { useApi } from '../core/hostScope.tsx'
import {
  ApiError,
  ClientError,
  errorMessage,
  fromInput,
  inlineError,
  isUncertain,
  newRequestId,
  readPendingMap,
  storageScope,
  submissionTargetKey,
  targetKeyFor,
  type HostApi,
  type PendingSubmission,
  type SubmissionTargetKey,
} from '../core/api.ts'
import { withConfirmation } from '../core/confirmations.ts'
import { choiceKind, DecisionRequests, retryApprovalOption, settledOutcome, type UncertainChoice } from '../core/approvalDecision.ts'
import { confirmedCancel, CancelRequests, visibleRun } from '../core/cancelRequest.ts'
import {
  checkReasonText,
  configBody,
  ConfigRequests,
  configUncertain,
  ModelPicks,
  type ConfigOptions,
  type ConfigRequest,
  type ModelPick,
  type ModelPreview,
} from '../core/configRequest.ts'
import {
  browserDraftStorage,
  forgetStoredDrafts,
  forgetRoomCreate,
  holdsExcerpt,
  listedSessions,
  removeAgentAnswers,
  SessionDrafts,
  PLUGIN_CREATION_DRAFT,
} from '../core/sessionDrafts.ts'
import { forgetRoomDrafts, retainRoomAuthority } from '../core/roomDrafts.ts'
import { forgetPrivateAgentCreation } from '../core/agentCreation.ts'
import { joinDraft, takeHandedDraft } from '../core/draftHandoff.ts'
import { feedbackFor, type SessionConfigFeedback } from '../composer/modelReasoning.ts'
import {
  draftConfig,
  findHarness,
  findProvider,
  harnessName as harnessLabel,
  resolveRouteServiceModel,
  runningHarness,
  sessionHarness,
  sessionModel,
  startBlock,
} from '../composerChoice.ts'
import { openSession } from '../core/blocking.ts'
import { provideSessionLinks } from '../core/sessionLinks.ts'
import { exportFileName, saveText, transcriptMarkdown } from '../exportMarkdown.ts'
import { wholeDetail } from '../core/sessionHistory.ts'
import { isActive } from '../format.ts'
import { approvalActions, composerGate, deviceAccess, hostView } from '../core/permissions.ts'
import { detailOwnsSummary } from '../core/projection.ts'
import { setPreference } from '../preferences.ts'
import { requestLeave } from '../preview/editDrafts.ts'
import {
  NOTICE_COPY,
  RECOVERY_COPY,
  describeFailure,
  isSessionStopCode,
  SESSION_STOP_LABEL,
  stopLocksInput,
  type SessionStopCode,
} from '../core/securityCopy.ts'
import { retryOfRefused, type RefusedInput } from '../core/refusedInput.ts'
import { SHELL_COPY } from './copy.ts'
import { mayReadAhead, privateSession } from './frontSession.ts'
import { sessionMenuSections, type BoardMarkActions, type SessionActions, type SessionPatch } from '../sessionMenu.ts'
import { askJoinItem, leaveItem } from '../board/ItemPageJoin.tsx'
import { codeSession, itemOfSession } from '../board/items.ts'
import { isUnread, markSeen, markUnread, projectOf, projectForCoordinator } from '../sessions.ts'
import { useNewContentMark, useReadingPosition } from '../core/useReadingPosition.ts'
import { useWindowedReading } from '../hooks/useWindowedReading.ts'
import { currentShell, shellFolders } from '../core/shell.ts'
import { useEarlierDraft } from '../composer/useEarlierDraft.ts'
import { withoutFileQuotes } from '../composer/referenceExcerpts.ts'
import { useRejectionNote } from '../composer/useRejectionNote.ts'
import { useDraftSelect } from '../hooks/draftStore.ts'
import { firstMessageReferences } from '../conversation/conversationDraft.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useReadMarkers } from '../hooks/useReadMarkers.ts'
import { useRunStart } from '../hooks/useRunStart.ts'
import { useStopWait } from '../hooks/useStopWait.ts'
import { useSubmission, type StartDisplay } from '../hooks/useSubmission.ts'
import { type RunState } from '../composer/Composer.tsx'
import { type MenuSection } from '../components/overlays.tsx'
import { type ApprovalStatus } from '../composer/ApprovalDrawer.tsx'
import { codeRootWorkspace } from '../components/CodeRootNotice.tsx'
import { deliveredSubmission, queuedTwin, readDeliveryEvidence, sendingMessageFor } from '../core/sendingMessage.ts'
import { toolRowId } from '../conversation.ts'
import { rebuiltFrom } from '../history/model.ts'
import { failureAction } from '../conversation/failureAction.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'

/** Refusals of an Agent's home: shown as the chat's own short state, never as a project to pick. */
const AGENT_HOME_CODES = new Set(['workspace-changed', 'helper-home-unavailable', 'helper-home-overlap', 'helper-home-moved'])
const ATTACHMENTS_AFTER_TURN_CODE = 'attachments-after-turn'
const FILE_REFS_AFTER_TURN_CODE = 'file-refs-after-turn'
type InPlaceFeedback = boolean | (() => boolean)

const COPY = defineCopy(
  {
    creatorUnavailable: '请选择支持创造模式的 Agent。',
    creatorSending: '正在发送消息，请稍后再创建插件。',
    creatorPending: '请先回到输入框，处理结果待确认的消息。',
    creatorFork: '请先发送或退出当前的分叉草稿。',
    creatorFiles: '请先发送新会话草稿，或移除其中的附件和文件引用。',
    referenceMode: '请先发送新会话草稿，或移除其中的会话引用。',
    released: '已在 设置 › 设备 里释放，请移除后重新添加',
    attachmentsAfterTurn: '请在本轮结束后发送这些附件。',
    fileRefsAfterTurn: '请在本轮结束后发送项目文件引用。',
    delivered: '已送达',
    duplicate: '队列里同样文字的一条还在，在队列里发送或移除',
    reattach: '附件和文件引用需要重新添加',
    deleted: '会话已被删除',
    hidden: '会话已不可见',
    changed: '输入已更改，请重新选择操作。',
    draftLimit: '草稿超出临时缓存上限，请先复制或缩短内容后再切换。',
    newerTurn: '那一轮已经结束，新的一轮仍在运行',
    alreadyEnded: '这一轮已经结束，无需停止',
    thinking: '思考',
    model: '模型',
    defaultModel: '默认模型',
    configUnknown: '没有收到 Agent 的确认。核对会向它读取当前设置，不会再发送一次。',
    settingUnchanged: '设置未更改，请重新选择。',
    settingNotApplied: (value: string) => `没有切换到「${value}」，可以重新选择。`,
    copied: '已复制 Markdown',
    saveFolderFailed: '没有保存这个会话的文件夹，请在项目设置中重试。',
    savedAsProject: '已存为项目',
    dialogBusy: '另一个系统对话框还没结束。',
    saveFolderSync: '没有保存这个会话的文件夹，请同步后重试。',
    rebuiltReadOnly: '已按文字重建为新会话 · 这个会话只能查看',
    runDenied: '此设备没有「发起和继续会话」权限',
    previousChat: '对话记录 · 请在这个 Agent 的当前对话发送',
    removedWorktree: '工作树已移除 · 只能查看',
    chooseProject: '选择一个项目继续，当前草稿会保留。',
    harnessUnavailable: (name: string) => `${name} 暂不可用`,
    modelUnavailable: '当前模型接口不可用，请检查模型插件状态。',
    sessionChanged: '会话状态已变化，请查看最新状态后重试。',
    ask: '写下问题或想法…',
    prompt: '输入消息…',
    pending: '等待确认上一条提交…',
    noInput: '这个会话不再接收输入',
    answer: '输入你自己的回答',
    dispatchHint: '请在上方卡片确认或取消派活',
    steerOrQueue: '补充或排队一条消息',
    writeNow: '可以先写，本轮结束后发送…',
    messageTopic: (name: string) => `给${name}发消息…`,
    pluginToolTrustAuto: (tool: string) => `已允许，并将「${tool}」设为以后不再询问`,
    pluginToolTrustSession: (tool: string) => `已允许，并开启「${tool}」按会话信任`,
  },
  {
    released: 'Released in Settings › Devices. Remove it and add it again.',
    creatorUnavailable: 'Choose an agent that supports creation mode. Chat-only mode cannot write plugins.',
    creatorSending: 'A message is being sent. Try creating a plugin once it finishes.',
    creatorPending: 'Return to the composer to resolve the pending message.',
    creatorFork: 'Send or exit the current fork draft first.',
    creatorFiles: 'Send your new chat draft or remove its attachments and file references first.',
    referenceMode: 'Send the new draft or remove its conversation references first.',
    attachmentsAfterTurn: 'Send these attachments after the turn ends.',
    fileRefsAfterTurn: 'Send project file references after the turn ends.',
    delivered: 'Delivered',
    duplicate: 'The same message is still queued. Send or remove it there.',
    reattach: 'Add attachments and file references again',
    deleted: 'Session deleted',
    hidden: 'Session no longer visible',
    changed: 'The input changed. Choose the action again.',
    draftLimit: 'The draft is too large to keep temporarily. Copy or shorten it before switching.',
    newerTurn: 'That turn ended. A new turn is running.',
    alreadyEnded: 'This turn has already ended',
    thinking: 'Reasoning',
    model: 'Model',
    defaultModel: 'Default model',
    configUnknown: 'The Agent didn’t confirm the change. Checking reads its current setting without sending the change again.',
    settingUnchanged: 'Setting unchanged. Choose again.',
    settingNotApplied: (value: string) => `Didn’t switch to “${value}”. You can choose again.`,
    copied: 'Markdown copied',
    saveFolderFailed: 'Couldn’t save this session’s folder. Try again in project settings.',
    savedAsProject: 'Saved as a project',
    dialogBusy: 'Another system dialog is still open.',
    saveFolderSync: 'Couldn’t save this session’s folder. Sync and try again.',
    rebuiltReadOnly: 'Reconstructed from text in a new session · Read-only',
    runDenied: 'This device can’t start or continue sessions',
    previousChat: 'Chat history · Send messages in this Agent’s current chat',
    removedWorktree: 'Worktree removed · Read-only',
    chooseProject: 'Choose a project to continue. Your draft will be kept.',
    harnessUnavailable: (name: string) => `${name} is unavailable`,
    modelUnavailable: 'The model interface is unavailable. Check the model plugin’s status.',
    sessionChanged: 'The session changed. Check its latest state and try again.',
    ask: 'Write a question or thought…',
    prompt: 'Write a message…',
    pending: 'Waiting for the previous submission…',
    noInput: 'This session no longer accepts input',
    answer: 'Type your own answer',
    dispatchHint: 'Confirm or cancel dispatch on the card above',
    steerOrQueue: 'Add or queue a message',
    writeNow: 'Draft now and send when this turn ends…',
    messageTopic: (name: string) => `Message ${name}…`,
    pluginToolTrustAuto: (tool: string) => `Allowed, and set “${tool}” to run without asking`,
    pluginToolTrustSession: (tool: string) => `Allowed, and enabled per-session trust for “${tool}”`,
  },
)

/** Asks for what drawing an opened session will need, as soon as its detail is read. */
function prewarmContent(api: HostApi, detail: TaskDetail): void {
  prewarmSessionMedia(api, detail)
  prewarmFileReferences(api, detail)
}

interface QuoteMark {
  etag: string
  marker: string
  transient?: true
}

/** Session IDs are never empty. */
const NEW_SESSION_DRAFT = ''
/** A reference to another conversation travels with a new turn only: such a draft cannot steer a running one. */
const refersToConversation = (draft: string) => draft.includes('[conversation-ref:')
const written = (draft: string) => draft.trim() !== ''
const draftKeyToTarget = (key: string | null): SubmissionTargetKey =>
  key === null || key === NEW_SESSION_DRAFT ? 'new' : key === PLUGIN_CREATION_DRAFT ? 'creator' : `session:${key}`

type Harness = ReturnType<typeof useHarness>
type ToastMessage = { text: string; tone: 'ok' | 'error'; untilAgentsReturn?: true }
/** Results of session actions belong to the session they were made in, not whichever is open when they settle. */
type ActionError = {
  sessionId: string
  text: string
  /** Present when the failure only applies while this run state holds (e.g. stop failure, or `task-running`). */
  runKey?: string
  /** Present when the failure belongs to a specific open approval decision. */
  approvalId?: string
}
type TrackedApprovalStatus = ApprovalStatus & { sessionId: string }

/** An explicit input action consumes only the draft it was offered for, after every leave guard passes. */
export interface SessionSelectionIntent {
  consumeDraft?: { inputId: string | null; text: string }
  draft?: string
  appendDraft?: string | ((previous: string) => string)
  /** A reviewed draft can outlive both its target turn and the authority that selected it. */
  destination?: { matches: (snapshot: AppSnapshot, selected: string | null) => boolean; unavailable: string }
}

export interface AttentionToast {
  sessionId?: string
  roomId?: string
  targetId?: string
  at?: string
  eventId: string
  category: NotificationCategory
  kind: NotificationKind
  approvalId?: string
  questionId?: string
  sessionTitle?: string
  projectName?: string
  agentName?: string
  endReason?: RunEnd['reason']
  unknownCount?: number
  questionCount?: number
  risk?: 'elevated'
  excerpt?: string
}

function toastPriority(item: Pick<AttentionToast, 'category' | 'kind'>): number {
  if (item.category === 'decision') return 4
  if (item.category === 'problem') return 3
  if (item.kind === 'room-mention') return 2
  return 1
}

const MAX_ATTENTION_QUEUE = 6
/** A session's Harness is asked to start early at most once in this long. */
const WARM_EVERY_MS = 60_000

function toAttentionToast(item: HostNotificationItem): AttentionToast | undefined {
  if (!item.sessionId && !item.roomId) return undefined
  return {
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    ...(item.roomId ? { roomId: item.roomId } : {}),
    ...(item.targetId ? { targetId: item.targetId } : {}),
    at: item.at,
    eventId: item.eventId,
    category: item.category,
    kind: item.kind,
    ...((item.kind === 'approval' || item.kind === 'plan-approval') && item.targetId ? { approvalId: item.targetId } : {}),
    ...(item.kind === 'question' && item.targetId ? { questionId: item.targetId } : {}),
    ...(item.sessionTitle ? { sessionTitle: item.sessionTitle } : {}),
    ...(item.projectName ? { projectName: item.projectName } : {}),
    ...(item.agentName ? { agentName: item.agentName } : {}),
    ...(item.endReason ? { endReason: item.endReason } : {}),
    ...(item.unknownCount !== undefined ? { unknownCount: item.unknownCount } : {}),
    ...(item.questionCount !== undefined ? { questionCount: item.questionCount } : {}),
    ...(item.risk ? { risk: item.risk } : {}),
    ...(item.excerpt ? { excerpt: item.excerpt } : {}),
  }
}

function mergeAttentionQueue(
  existing: readonly AttentionToast[],
  fresh: readonly HostNotificationItem[],
  visibleSessionId: string | null,
  visibleRoomId: string | null,
): AttentionToast[] {
  const byId = new Map<string, AttentionToast>()
  for (const item of existing) {
    if (visibleRoomId && item.roomId === visibleRoomId) continue
    if (!item.roomId && visibleSessionId && item.sessionId === visibleSessionId) continue
    byId.set(item.eventId, item)
  }
  for (const item of fresh) {
    if (!item.sessionId && !item.roomId) continue
    if (visibleRoomId && item.roomId === visibleRoomId) continue
    if (!item.roomId && visibleSessionId && item.sessionId === visibleSessionId) continue
    const toast = toAttentionToast(item)
    if (toast) byId.set(toast.eventId, toast)
  }
  return [...byId.values()].toSorted((a, b) => toastPriority(b) - toastPriority(a)).slice(0, MAX_ATTENTION_QUEUE)
}

const without = <T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => {
  const next = new Set(set)
  next.delete(value)
  return next
}

/**
 * The open session and what acts on it: selection, drafts, submission, decisions, cancel and config requests. It knows
 * nothing of the layout; the shell passes what must follow a selection or a foreground send.
 */
export function useSessionController({
  harness,
  snapshot,
  inputTarget = 'session',
  inFront = true,
  appFocused = true,
  visibleRoomId = null,
  projectInFront,
  visibleProjectSession,
  onProjectSelect,
  onStage = true,
  board,
  atStart,
  onBeforeSelect,
  onRoomSelect,
  onMarkUnread,
  onForegroundSent,
}: {
  harness: Harness
  snapshot: AppSnapshot
  /** The home edits a new draft while the selected conversation stays mounted and subscribed. */
  inputTarget?: 'session' | 'new'
  /** Whether `selectedId` is actually shown in front (not covered by 新会话, 应用, 我的 Agent, 看板 or 设置). */
  inFront?: boolean
  /** Whether the Latch window/document currently holds keyboard/application focus. */
  appFocused?: boolean
  /** The Agent Chat Room currently displayed in front, if any. */
  visibleRoomId?: string | null
  /** This project is on screen. Only the matching committed turn below can move its reading position. */
  projectInFront?: string | undefined
  visibleProjectSession?: string | undefined
  onProjectSelect?: (projectId: string) => void
  /** Whether this controller's workbench is the one on the window's stage: only that one names the window and takes its keys. */
  onStage?: boolean
  board: boolean
  atStart: () => boolean
  /** Runs as the selection changes, for what the shell keeps per open session. */
  onBeforeSelect: (id: string | null) => void
  onRoomSelect: (roomId: string, decision?: { sessionId: string; approvalId?: string }, focusMessageId?: string) => void
  onMarkUnread: (sessionId: string) => void
  /** A message went out from this page and its session is now the open one. */
  onForegroundSent: () => void
}) {
  const locale = useLocale()
  // One controller serves one Host for its whole life: its requests and what it stores go by that Host.
  const api = useApi()
  const origin = storageScope(api)
  const { selectedId, detail, cachedDetail, retainedDetail, select, adoptDetail, refresh, waitSync } = harness
  const inputId = inputTarget === 'new' ? null : selectedId
  const catalog = snapshot.catalog
  const shell = currentShell()
  const host = hostView(snapshot)
  const scopesKey = host
    ? `${snapshot.device.listener}:${snapshot.device.scopes.join(',')}:${snapshot.device.dataScope}:${snapshot.device.status}`
    : 'legacy'
  // Ignore last-seen churn, but invalidate every access boundary used by private editors.
  const access = useMemo(() => deviceAccess(snapshot, shell, api), [scopesKey, shell, api])
  const privateVisible = snapshot.device.dataScope === 'all' && snapshot.device.scopes.includes('view')
  const roomAuthority = snapshotAuthority(snapshot)
  useLayoutEffect(() => {
    retainRoomAuthority(origin, snapshot.device.id, roomAuthority)
  }, [origin, snapshot.device.id, roomAuthority])
  /** The same condition the conversation reads its per-turn records under (`ConversationView`). */
  const readsTurnChanges = catalog?.features?.changes === true && readsProjectFiles(snapshot.device.dataScope)
  const readsFiles = catalog?.features?.filePreview === true
  const creatorAllowed = privateVisible && access.local && access.admin && access.scopes.has('run')
  const creatorAvailable = creatorAllowed && catalog?.features?.pluginCreation === true
  const pendingCreator = () => {
    const pending = readPendingMap(`latch.pending.${origin}.${snapshot.device.id}`).get('creator')
    return pending?.pluginCreation ? pending : null
  }
  const [initialDrafts] = useState(() => {
    // Only this device's drafts stay on this origin: another device's could otherwise open here.
    forgetStoredDrafts(origin, snapshot.device.id)
    return new SessionDrafts(browserDraftStorage(origin, snapshot.device.id))
  })
  const sessionDrafts = useRef(initialDrafts)
  const sessionQuotes = useRef(new Map<string, QuoteMark>())
  const newQuotes = useRef(new Map<string, QuoteMark>())
  const quoteSnapshots = inputId === null ? newQuotes : sessionQuotes
  useLayoutEffect(() => {
    sessionQuotes.current.clear()
    newQuotes.current.clear()
  }, [snapshot.device.id, snapshot.device.dataScope])
  const parkDraft = (key: string | null, text: string, hidden: boolean) => {
    if (key === NEW_SESSION_DRAFT && !hidden && snapshot.device.dataScope === 'files' && newQuotes.current.size) {
      const markers = new Set<string>()
      for (const quote of newQuotes.current.values()) if (quote.transient) markers.add(quote.marker)
      return sessionDrafts.current.save(key, withoutFileQuotes(text, markers), hidden, submission.choice.workspaceId)
    }
    return sessionDrafts.current.save(key, text, hidden, submission.choice.workspaceId)
  }
  const [creatorSelected, setCreator] = useState(() => creatorAllowed && pendingCreator() !== null)
  const draftDevice = useRef(snapshot.device.id)
  const creator = creatorAllowed && creatorSelected && draftDevice.current === snapshot.device.id && !board
  const newDraftKey = creator ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT
  const inputKey = inputId ?? newDraftKey
  const draftSessionId = useRef(inputKey)
  const restoringDraft = useRef<string | undefined>(undefined)
  const privateDraftId = useRef<string | null>(null)
  const current = detail?.summary.id === selectedId && (!privateSession(detail.summary) || privateVisible) ? detail : null
  const listed = snapshot.tasks.find(task => task.id === selectedId && (!privateSession(task) || privateVisible))
  const preferDetail =
    current !== null && !cachedDetail && !retainedDetail && (current.sync === undefined || detailOwnsSummary(snapshot, current))
  const summary = preferDetail ? current.summary : (listed ?? current?.summary)
  if (summary && privateSession(summary) && selectedId) privateDraftId.current = selectedId
  else if (privateDraftId.current !== selectedId) privateDraftId.current = null
  const composerRef = useRef<PromptInput>(null)
  const [renaming, setRenaming] = useState<TaskSummary | null>(null)
  const [tagging, setTagging] = useState<TaskSummary | null>(null)
  const [deleting, setDeleting] = useState<TaskSummary | null>(null)
  const [removingWorktree, setRemovingWorktree] = useState<TaskSummary | null>(null)
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const [actionError, setActionError] = useState<ActionError | null>(null)
  const [approvalBusy, setApprovalBusy] = useState<ReadonlyMap<string, string>>(new Map())
  const [approvalStatuses, setApprovalStatuses] = useState<ReadonlyMap<string, TrackedApprovalStatus>>(new Map())
  const approvalFlights = useRef(new Set<string>())
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set())
  const stoppedRuns = useRef(new Map<string, string>())
  const [cancelUncertain, setCancelUncertain] = useState<ReadonlySet<string>>(new Set())
  // A stop whose answer never came is not known to be under way: only the bar above the input speaks of it.
  const stopping = useMemo(() => new Set([...cancelling].filter(id => !cancelUncertain.has(id))), [cancelling, cancelUncertain])
  const [configBusy, setConfigBusy] = useState<ReadonlyMap<string, string>>(new Map())
  const configRequests = useRef(new ConfigRequests())
  /** A setting change still on its way, per session. */
  const configFlights = useRef(new Map<string, Promise<boolean>>())
  const authority = snapshotAuthority(snapshot)
  const modelWrites = useRef<{ authority: string; sessions: Map<string, ModelPicks> } | null>(null)
  const [modelPreviews, setModelPreviews] = useState<ReadonlyMap<string, ModelPreview>>(new Map())
  useLayoutEffect(() => {
    const sessions = new Map<string, ModelPicks>()
    modelWrites.current = { authority, sessions }
    return () => {
      modelWrites.current = null
      setModelPreviews(previous => (previous.size ? new Map() : previous))
    }
  }, [authority])
  const draftsWaitingForFiles = useRef(new Set<{ sessionId: string | null; settingsFailed: boolean }>())
  const [configFeedback, setConfigFeedback] = useState<ReadonlyMap<string, SessionConfigFeedback>>(new Map())
  const [recoveryProjects, setRecoveryProjects] = useState<ReadonlyMap<string, string>>(new Map())
  const [workspaceChanged, setWorkspaceChanged] = useState<ReadonlySet<string>>(new Set())
  /** Sessions that stopped accepting input, learned from the Host's refusal. */
  const [stopped, setStopped] = useState<ReadonlyMap<string, SessionStopCode>>(new Map())
  const [refused, setRefused] = useState<ReadonlyMap<string, RefusedInput>>(new Map())
  /** An Agent's chat whose home the Host refused: the code, until a retry or a message gets through. */
  const [homeRefused, setHomeRefused] = useState<ReadonlyMap<string, string>>(new Map())
  const decisions = useRef(new DecisionRequests())
  const cancels = useRef(new CancelRequests())
  const forcedCancels = useRef(new CancelRequests(newRequestId, true))
  const [forcing, setForcing] = useState<ReadonlySet<string>>(new Set())

  const owner = access.admin
  const canQueue = catalog?.features?.queue === true
  const queueAttachments = canQueue && catalog?.features?.queueAttachments === true
  const gateFor = useCallback((approval: Approval) => approvalActions(approval, access.device), [access])
  const canRetryApproval = useStableCallback(
    (choice: UncertainChoice) =>
      harness.connection === 'connected' && (access.legacy || (access.scopes.has('view') && (!choice.note || access.scopes.has('run')))),
  )
  /** An unknown approval choice is settled only by the Host: reading the session again shows whether it took. */
  const checkApproval = useStableCallback(() => refresh())
  const approvals = useMemo(
    () => (preferDetail ? current.approvals : snapshot.approvals.filter(approval => approval.sessionId === selectedId)),
    [current, preferDetail, snapshot.approvals, selectedId],
  )
  const active = isActive(summary?.status)
  /** The running turn takes what is sent now; read from the open session, since it is agreed per run. */
  const steer = active && current?.steer === true && !cancelling.has(current.summary.id)
  const harnessInfo = sessionHarness(catalog, summary)
  // The account the session runs as names it; capabilities stay the owner's (`harnessInfo`).
  const runningInfo = runningHarness(catalog, summary)
  const harnessName = runningInfo ? harnessLabel(runningInfo) : (summary?.harnessId ?? snapshot.harness?.name ?? 'Latch')

  /**
   * Whether a refused session is an Agent's chat, from what the refusal and this page know of it, not only the session
   * list: a code about an Agent's home says so itself; a chat may be missing from the list just after it was started
   * (a moved chat's new one), yet be the Host's chat for its Agent or the detail open now.
   */
  const agentSession = (sessionId: string, code: string) =>
    code.startsWith('helper-home-')
    || topicOwner(snapshot.tasks.find(task => task.id === sessionId)) !== undefined
    || Object.values(snapshot.agentChats ?? {}).some(chat => chat.state === 'ready' && chat.sessionId === sessionId)
    || (detail?.summary.id === sessionId && topicOwner(detail.summary) !== undefined)
  const stopSession = (sessionId: string, cause: unknown, what: RefusedInput) => {
    // An Agent's chat has no folder for a person to pick: the Host sets its home up. What it refuses is said as such.
    if (cause instanceof ApiError && AGENT_HOME_CODES.has(cause.code) && agentSession(sessionId, cause.code)) {
      const code = cause.code
      setHomeRefused(previous => new Map(previous).set(sessionId, code))
      setRefused(previous => new Map(previous).set(sessionId, what))
      return true
    }
    if (cause instanceof ApiError && cause.code === 'workspace-changed') {
      setWorkspaceChanged(previous => new Set(previous).add(sessionId))
      return true
    }
    if (cause instanceof ApiError && isSessionStopCode(cause.code)) {
      const code = cause.code
      setStopped(previous => new Map(previous).set(sessionId, code))
      setRefused(previous => new Map(previous).set(sessionId, what))
      // Any input-locking stop notice owns the recovery guidance above the composer so a duplicate error banner with a
      // dead Retry button does not appear underneath it.
      if (stopLocksInput(code)) return true
    }
  }
  const clearHomeRefused = (sessionId: string) =>
    setHomeRefused(previous => {
      if (!previous.has(sessionId)) return previous
      const next = new Map(previous)
      next.delete(sessionId)
      return next
    })
  const clearStop = (sessionId: string, reason: SessionStopCode) => {
    if (stopped.get(sessionId) !== reason) return
    setStopped(previous => {
      if (previous.get(sessionId) !== reason) return previous
      const next = new Map(previous)
      next.delete(sessionId)
      return next
    })
    setRefused(previous => {
      if (previous.get(sessionId) !== refused.get(sessionId)) return previous
      const next = new Map(previous)
      next.delete(sessionId)
      return next
    })
  }
  /** A mode that could not be read this once clears when something is tried again; the Host says if it still cannot. */
  const clearUnverified = (sessionId: string) => clearStop(sessionId, 'permission-unverified')
  const creating = inputId === null && creator
  const currentTarget = targetKeyFor(inputId, creating)
  const homeTarget: SubmissionTargetKey = creator ? 'creator' : 'new'
  const sessionTarget: SubmissionTargetKey | null = selectedId !== null ? `session:${selectedId}` : null
  const [preparingTargets, setPreparingTargets] = useState<ReadonlySet<SubmissionTargetKey>>(() => new Set())
  const preparingTargetsRef = useRef(new Set<SubmissionTargetKey>())
  const setPreparingTarget = useCallback((target: SubmissionTargetKey, on: boolean) => {
    if (on) preparingTargetsRef.current.add(target)
    else preparingTargetsRef.current.delete(target)
    setPreparingTargets(previous => {
      if (on ? previous.has(target) : !previous.has(target)) return previous
      const next = new Set(previous)
      if (on) next.add(target)
      else next.delete(target)
      return next
    })
  }, [])
  const [abandoningIds, setAbandoningIds] = useState<ReadonlySet<string>>(() => new Set())
  const abandoningIdsRef = useRef(new Set<string>())
  const setAbandoningId = useCallback((requestId: string, on: boolean) => {
    if (on) abandoningIdsRef.current.add(requestId)
    else abandoningIdsRef.current.delete(requestId)
    setAbandoningIds(previous => {
      if (on ? previous.has(requestId) : !previous.has(requestId)) return previous
      const next = new Set(previous)
      if (on) next.add(requestId)
      else next.delete(requestId)
      return next
    })
  }, [])
  const [acceptedStart, setAcceptedStart] = useState<(StartDisplay & { sessionId: string; requestId: string }) | null>(null)
  const live = summary?.live
  // The receipt can precede the first list or detail. Once those arrive, only show the choices for their original turn.
  const startingChoice =
    acceptedStart?.sessionId === selectedId
    && acceptedStart.owner === authority
    && (!summary || (live?.activity === 'starting' && !summary.permissionDrift))
    && (!current
      || ((current.activity?.phase === 'starting' || current.activity?.phase === 'tracking')
        && current.messages.some(message => message.requestId === acceptedStart.requestId && message.turnId === live?.runId)))
      ? acceptedStart
      : undefined
  useEffect(() => {
    if (acceptedStart && !startingChoice) setAcceptedStart(null)
  }, [acceptedStart, startingChoice])
  const [sessionMentionsById, setSessionMentionsById] = useState<Record<string, FileMention[]>>({})
  const [newMentions, setNewMentions] = useState<FileMention[]>([])
  const clearSessionMentions = (sessionId: string) =>
    setSessionMentionsById(previous => {
      if (!(sessionId in previous)) return previous
      const next = { ...previous }
      delete next[sessionId]
      return next
    })
  // Clear attachments and file mentions on the originating target atomically with draft acceptance, before refresh() waits.
  const clearSubmissionInputs = (sent: Pick<PendingSubmission, 'sessionId' | 'pluginCreation'>) => {
    if (sent.pluginCreation) return
    if (sent.sessionId === undefined) {
      clearAttachmentTray(api, 'new')
      sessionDrafts.current.newConversationRefs.clear()
      setNewMentions([])
      newQuotes.current.clear()
      return
    }
    clearAttachmentTray(api, `session:${sent.sessionId}`)
    clearSessionMentions(sent.sessionId)
  }
  const submission = useSubmission({
    draftWorkspace: initialDrafts.newWorkspace(privateVisible),
    creating,
    creatorAllowed: creatorAvailable,
    snapshot,
    detail: current,
    access,
    selectedId: inputId,
    atStart,
    select,
    adoptDetail,
    refresh,
    waitSync,
    onSent: (sessionId, sent, { foreground, consumedDraft, startDisplay, memoryRefused }) => {
      if (sent.sessionId !== undefined) {
        clearHomeRefused(sent.sessionId)
        clearAction(sent.sessionId)
      }
      if (consumedDraft) {
        sessionDrafts.current.remove(sent.sessionId ?? (sent.pluginCreation ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT))
        clearSubmissionInputs(sent)
      }
      if (sent.pluginCreation) setCreator(false)
      // The message went; only its 「记住…」 was not kept, and the Host says why.
      if (memoryRefused) setToast({ text: memoryRefused, tone: 'error' })
      if (!foreground || sent.queue) return
      if (startDisplay) setAcceptedStart({ ...startDisplay, sessionId, requestId: sent.requestId })
      draftSessionId.current = sessionId
      onForegroundSent()
      reading.show(sessionId)
    },
    onRefused: (sessionId, cause, resent) =>
      // What was to go later is not what 重试 sends at once: its button is still on the row.
      stopSession(sessionId, cause, {
        from: 'send',
        ...(resent && !resent.sendAt ? { prompt: resent.prompt, teamRequest: resent.teamRequest } : {}),
      }),
    // Not delivered, for certain: the text goes back where it was written, and the released rows say so.
    onReleased: (sent, restored) => {
      if (!sent.pluginCreation) markAttachmentTrayReleased(api, sent.sessionId ? `session:${sent.sessionId}` : 'new', COPY.released)
      if (restored || !sent.prompt) return
      const home = sent.sessionId ?? (sent.pluginCreation ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT)
      if (!sessionDrafts.current.read(home, privateVisible))
        sessionDrafts.current.save(
          home,
          sent.prompt,
          sent.sessionId !== undefined && privateSession(snapshot.tasks.find(task => task.id === sent.sessionId)),
          sent.workspaceId,
        )
    },
    onSettledElsewhere: settled => {
      sessionDrafts.current.remove(settled.sessionId ?? (settled.pluginCreation ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT))
      clearSubmissionInputs(settled)
    },
    onRefusedDraft: refused => {
      if (!refused.prompt) return
      const home = refused.sessionId ?? (refused.pluginCreation ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT)
      if (!sessionDrafts.current.read(home, privateVisible))
        sessionDrafts.current.save(
          home,
          refused.prompt,
          refused.pluginCreation === true
            || (refused.sessionId !== undefined && privateSession(snapshot.tasks.find(task => task.id === refused.sessionId))),
          refused.workspaceId,
        )
    },
  })
  const startingFromHome = inputTarget === 'new' && catalog?.features?.messageIdentity && submission.startingMessage !== null
  // A jump to a row of a turn the long transcript has windowed out mounts that turn first.
  const reading = useWindowedReading(
    useReadingPosition({
      sessionId: selectedId,
      // The pending start temporarily owns the transcript space. Reconnect the reading observer when the session returns.
      ready: current !== null && !startingFromHome,
      contentVersion: `${current?.cursor ?? 0}:${current?.history?.start ?? 0}:${current?.liveText.length ?? 0}:${current?.liveReasoning?.length ?? 0}:${approvals.length}:${submission.sendingMessage?.submission.requestId ?? ''}`,
    }),
    current,
  )
  // 新内容: where what came while the reader was away begins, shown only when returning from a real absence with more
  // than one viewport of new output.
  const messageIds = useMemo(() => current?.messages.map(message => message.id) ?? [], [current?.messages])
  const newMark = useNewContentMark(reading, {
    sessionId: selectedId,
    ids: messageIds,
    ready:
      harness.connection !== 'connecting' && !cachedDetail && !retainedDetail && current?.summary.id === selectedId && !startingFromHome,
    surfaceAway: !inFront,
    disconnected: harness.connection === 'reconnecting' || harness.connection === 'offline',
    restarted: retainedDetail,
    sending: submission.sendingMessage?.submission.requestId ?? '',
  })
  /**
   * The open session can start its next prompt on a new context: the harness takes it and this device may send. Not
   * when the Host has cleared it already, since nothing is left to keep, nor in a session that only opens to be read.
   */
  const clearable =
    current?.clearContext === true
    && current.contextCleared !== true
    && !current.summary.personal
    && (access.legacy || access.scopes.has('run'))
    && current.messages.some(message => message.role === 'user')
  const { clearing, setClearing } = submission
  // A turn that starts meanwhile, here or on another device, ends the choice: what is written now waits behind it. While
  // the session's detail is still loading nothing is known, so the choice stays.
  const loaded = current !== null
  useEffect(() => {
    if (selectedId !== null && clearing && (active || (loaded && !clearable))) setClearing(selectedId, false)
  }, [selectedId, clearing, active, loaded, clearable, setClearing])
  const armClear = useStableCallback((on: boolean) => {
    if (selectedId === null) return
    setClearing(selectedId, on)
    if (on) composerRef.current?.focus()
  })
  // Before anything else writes: below the data scope `all`, private text and excerpts never reach storage.
  sessionDrafts.current.allowPrivate(privateVisible)
  const { draftStore } = submission
  const swappingStart = useRef(false)
  const [startRevision, setStartRevision] = useState(0)
  useLayoutEffect(() => {
    const drafts = sessionDrafts.current
    drafts.setMounted(true)
    const leave = () => drafts.flush()
    addEventListener('pagehide', leave)
    return () => {
      removeEventListener('pagehide', leave)
      drafts.setMounted(false)
    }
  }, [])
  // What was being written before the page loaded: the composer's own text (an unconfirmed submission's) comes first.
  useLayoutEffect(() => {
    const text = sessionDrafts.current.read(inputKey, privateVisible)
    if (text) submission.setDraft(previous => (previous.trim() ? previous : text))
  }, [])
  // A submission already held in `latch.pending.*` must never be duplicated into `sessionDrafts` as unsent text.
  const isInFlightDraftForKey = (draftKey: string | null, text: string): boolean => {
    const held = submission.pendingFor(draftKeyToTarget(draftKey))
    if (!held || !fromInput(held) || !text.trim()) return false
    return text.trim() === held.prompt.trim()
  }
  // The open composer's text is kept for the next load, as it changes; a private session's only where it may be seen.
  const keepDraft = () => {
    const draft = draftStore.get()
    // The text belongs to `draftSessionId`; until a render shows that input, nothing here describes it.
    if (swappingStart.current || draftSessionId.current !== inputKey) return
    if (restoringDraft.current !== undefined && draft !== restoringDraft.current) return
    restoringDraft.current = undefined
    if (isInFlightDraftForKey(inputKey, draft)) {
      sessionDrafts.current.remove(inputKey)
      return
    }
    const hidden = inputId !== null && (summary === undefined || privateSession(summary) || privateDraftId.current === inputId)
    if (hidden && !privateVisible) return
    sessionDrafts.current.keep(inputKey, draft, hidden || inputKey === PLUGIN_CREATION_DRAFT, submission.choice.workspaceId)
  }
  // Typing does not render this hook: a write is judged by the newest render's input, privacy and pending submission.
  const keepDraftNow = useRef(keepDraft)
  keepDraftNow.current = keepDraft
  useLayoutEffect(() => draftStore.subscribe(() => keepDraftNow.current()), [draftStore])
  useEffect(() => keepDraftNow.current(), [inputKey, submission.pending, submission.choice.workspaceId])
  // A session a whole listing no longer has was deleted, here or elsewhere: its text goes with it. A partial listing,
  // or one this device sees only part of, drops nothing.
  useEffect(() => {
    const listed = listedSessions(snapshot, privateVisible)
    if (listed) sessionDrafts.current.retain(listed)
  }, [snapshot.tasks, snapshot.tasksComplete, privateVisible])
  // Changing the input target never changes the reading selection. Each target restores only its own draft.
  useLayoutEffect(() => {
    if (draftSessionId.current === inputKey) return
    const previous = draftSessionId.current
    const task = snapshot.tasks.find(item => item.id === previous)
    if (
      previous === NEW_SESSION_DRAFT
      || (previous === PLUGIN_CREATION_DRAFT && creatorAllowed && draftDevice.current === snapshot.device.id)
      || task
    ) {
      const draft = draftStore.get()
      const text = isInFlightDraftForKey(previous, draft) ? '' : draft
      parkDraft(previous, text, previous === PLUGIN_CREATION_DRAFT || privateSession(task))
    } else sessionDrafts.current.remove(previous)
    draftSessionId.current = inputKey
    const restored =
      (inputKey === PLUGIN_CREATION_DRAFT ? pendingCreator()?.prompt : undefined) ?? sessionDrafts.current.read(inputKey, privateVisible)
    restoringDraft.current = restored
    submission.setDraft(restored)
    submission.setError('', draftKeyToTarget(previous))
  }, [inputKey])
  useLayoutEffect(() => {
    if (!privateVisible || !access.scopes.has('view')) {
      forgetRoomCreate(origin, snapshot.device.id)
      // Rooms are private content: a device that may no longer read it keeps no unsent room text in memory either.
      forgetRoomDrafts(origin)
    }
    if (!privateVisible || !access.scopes.has('run')) forgetPrivateAgentCreation(origin, snapshot.device.id)
    if (!creatorAllowed) {
      setCreator(false)
      sessionDrafts.current.remove(PLUGIN_CREATION_DRAFT)
      sessionDrafts.current.flush()
    }
    if (draftDevice.current !== snapshot.device.id) {
      sessionDrafts.current.clear()
      draftDevice.current = snapshot.device.id
      forgetStoredDrafts(origin, snapshot.device.id)
      sessionDrafts.current.bind(browserDraftStorage(origin, snapshot.device.id))
      submission.setDraft('')
    } else if (!access.scopes.has('view')) {
      sessionDrafts.current.clear()
      submission.setDraft('')
    } else if (!privateVisible) {
      sessionDrafts.current.clearPrivate()
      const privateSessionDraft = privateDraftId.current !== null && privateDraftId.current === inputId
      submission.setDraft(previous => {
        if (privateSessionDraft) return ''
        const plain = removeAgentAnswers(previous)
        return holdsExcerpt(plain) ? '' : plain
      })
    }
  }, [snapshot.device.id, privateVisible, creatorAllowed, access.scopes.has('view'), access.scopes.has('run')])
  useLayoutEffect(() => {
    if (creatorAllowed) setCreator(pendingCreator() !== null)
  }, [creatorAllowed, snapshot.device.id])
  const choice = submission.choice
  const sessionMentions = inputId ? (sessionMentionsById[inputId] ?? []) : []
  const setSessionMentions = (next: FileMention[] | ((previous: FileMention[]) => FileMention[])) => {
    if (!inputId) return
    setSessionMentionsById(previous => {
      const current = previous[inputId] ?? []
      const resolved = typeof next === 'function' ? next(current) : next
      if (resolved.length === 0 && current.length === 0) return previous
      if (resolved.length === 0) {
        const copy = { ...previous }
        delete copy[inputId]
        return copy
      }
      return { ...previous, [inputId]: resolved }
    })
  }
  const fileMentions = inputId === null ? newMentions : sessionMentions
  const setFileMentions = inputId === null ? setNewMentions : setSessionMentions
  const attachHarness = selectedId === null ? findHarness(catalog, choice.harnessId ?? catalog?.defaults.harnessId) : harnessInfo
  const effectiveModel = submission.override ?? personalChatModel(snapshot, summary) ?? sessionModel(summary)
  const attachmentModel = selectedId === null ? choice.model : effectiveModel
  const connectionReported = harness.connection === 'offline' || harness.connection === 'reconnecting'
  const toolQuestions = useMemo(() => current?.questions?.filter(question => !question.asyncReply) ?? [], [current?.questions])
  const steerable = (refersToConversation: boolean, hasAttachments: boolean) =>
    steer
    && !toolQuestions.length
    && !submission.override
    && !refersToConversation
    && (!hasAttachments || current?.steerAttachments === true)
  const canSteerDraft = (draft: string, hasAttachments: boolean) => steerable(refersToConversation(draft), hasAttachments)
  const draftRefersToConversation = useDraftSelect(draftStore, refersToConversation)
  const attachmentFollowUp = queueAttachments || steerable(draftRefersToConversation, true)
  // Which of the file references are still in the text, by position: a key that changes only when one comes or goes.
  const heldMentions = useDraftSelect(draftStore, draft =>
    fileMentions.flatMap((ref, index) => (hasFileMention(draft, ref) ? [index] : [])).join(),
  )
  const heldFileRefs = heldMentions !== ''
  const heldRefs = useMemo(
    () => (heldMentions === '' ? [] : heldMentions.split(',').map(index => fileMentions[Number(index)]!)),
    [heldMentions, fileMentions],
  )
  const sessionAttachments = useAttachments({
    connectionReported,
    // A Harness that just started, or was just tested, may take files now: read again without a reload.
    revision: JSON.stringify([attachHarness?.status, attachHarness?.attachmentsReported ?? null]),
    enabled: selectedId !== null && catalog?.features?.attachments === true && access.scopes.has('run'),
    selection: {
      // Attachments are off until the catalog arrives, and then one of these is there.
      harnessId: (selectedId === null ? choice.harnessId : summary?.harnessId) ?? catalog?.defaults.harnessId ?? '',
      ...(selectedId === null ? { workspaceId: choice.workspaceId ?? catalog?.defaults.workspaceId } : {}),
      ...(attachmentModel ? { model: attachmentModel } : {}),
    },
    ...(selectedId ? { sessionId: selectedId, trayKey: `session:${selectedId}` } : { trayKey: 'session:none' }),
    locked: sessionTarget !== null && (submission.isTargetBusy(sessionTarget) || preparingTargets.has(sessionTarget)),
    ...(active && (!attachmentFollowUp || heldFileRefs)
      ? {
          heldBack: heldFileRefs ? COPY.fileRefsAfterTurn : COPY.attachmentsAfterTurn,
          heldRefs: heldFileRefs,
        }
      : {}),
  })
  const draftHarness = findHarness(catalog, choice.harnessId ?? catalog?.defaults.harnessId)
  const newAttachments = useAttachments({
    connectionReported,
    revision: JSON.stringify([draftHarness?.status, draftHarness?.attachmentsReported ?? null]),
    enabled: !creating && catalog?.features?.attachments === true && access.scopes.has('run'),
    trayKey: 'new',
    selection: {
      harnessId: choice.harnessId ?? catalog?.defaults.harnessId ?? '',
      workspaceId: choice.workspaceId ?? catalog?.defaults.workspaceId,
      ...(choice.model ? { model: choice.model } : {}),
    },
    locked: submission.isTargetBusy(homeTarget) || preparingTargets.has(homeTarget),
  })
  const attachmentWorkspace = newAttachments.items.length || newAttachments.preparing ? choice.workspaceId : undefined
  useLayoutEffect(() => initialDrafts.setAttachmentWorkspace(attachmentWorkspace), [initialDrafts, attachmentWorkspace])
  const attachmentDraft = inputId === null ? newAttachments : sessionAttachments
  const homePending = submission.pendingFor(homeTarget)
  const homeSending = submission.sendingFor(homeTarget)
  const homePreparing = preparingTargets.has(homeTarget)
  const newMentionsHeld = useDraftSelect(draftStore, draft => {
    if (!newMentions.length) return false
    // Runs on every keystroke: a look that neither reorders the drafts nor writes storage.
    const newDraftText = inputId === null ? draft : sessionDrafts.current.peek(NEW_SESSION_DRAFT, privateVisible)
    return newMentions.some(ref => hasFileMention(newDraftText, ref))
  })
  const creatorInputsHeld = !creator && (newAttachments.items.length > 0 || newMentionsHeld)
  const referenceModeBlock = inputKey === NEW_SESSION_DRAFT && draftRefersToConversation ? COPY.referenceMode : undefined
  const creatorBlockedReason =
    homeSending || homePreparing
      ? COPY.creatorSending
      : homePending
        ? COPY.creatorPending
        : submission.fork
          ? COPY.creatorFork
          : creatorInputsHeld
            ? COPY.creatorFiles
            : referenceModeBlock
  const creatorBlocked = !creatorAvailable || !draftHarness?.modes.includes('agent') || draftHarness.pluginCreation !== true
  const [teamMode, setTeamMode] = useState(false)
  const draftReferenceHarness =
    inputTarget === 'new'
    && !creator
    && !teamMode
    && !submission.fork
    && access.scopes.has('view')
    && access.scopes.has('run')
    && choice.mode === 'agent'
    && draftHarness?.canReferenceConversation
      ? draftHarness.id
      : undefined
  const selectedReferences = sessionDrafts.current.newConversationRefs
  const draftReferenceTarget = useMemo(
    () =>
      draftReferenceHarness
        ? { id: null, workspaceId: choice.workspaceId, harnessId: draftReferenceHarness, selected: selectedReferences }
        : undefined,
    [draftReferenceHarness, choice.workspaceId, selectedReferences],
  )
  const chooseCreator = (next: boolean, seed?: string): boolean => {
    if (homeSending || homePreparing || homePending || (next && (!creatorAvailable || creatorBlockedReason))) return false
    const draft = draftStore.get()
    if (inputId === null && !parkDraft(inputKey, draft, creator)) {
      setToast({ text: COPY.draftLimit, tone: 'error' })
      return false
    }
    if (next && !sessionDrafts.current.read(PLUGIN_CREATION_DRAFT, true)) {
      const initial = seed ?? (inputId === null ? draft : '')
      sessionDrafts.current.save(PLUGIN_CREATION_DRAFT, initial, true)
      if (creating && !draft) submission.setDraft(initial)
    }
    if (next) setTeamMode(false)
    setCreator(next)
    return true
  }
  const chooseTeamMode = (next: boolean): boolean => {
    if (homeSending || homePreparing || homePending || (next && referenceModeBlock)) return false
    if (next && creator) setCreator(false)
    setTeamMode(next)
    return true
  }
  const mentionScope = `${choice.workspaceId ?? ''}:${choice.harnessId ?? ''}:${choice.mode}:${snapshot.device.dataScope}`
  /**
   * 从这里编辑: the file references and attachments of the message being edited, for the new session's composer. They are
   * set once the draft's choice has moved to the source's project and Harness, which would otherwise clear them.
   */
  const editSeed = useRef<{ refs: FileMention[]; attachments: AttachmentRef[] } | null>(null)
  const [editTurn, setEditTurn] = useState(0)
  useLayoutEffect(() => {
    if (submission.pendingFor('new') === null) setNewMentions(editSeed.current?.refs ?? [])
  }, [mentionScope])
  useEffect(() => {
    const seed = editSeed.current
    editSeed.current = null
    if (seed?.attachments.length) newAttachments.reuse(seed.attachments)
  }, [editTurn])
  const seedEdit = (seed: { refs: FileMention[]; attachments: AttachmentRef[] }) => {
    newAttachments.clear()
    editSeed.current = seed
    setNewMentions(seed.refs)
    setEditTurn(turn => turn + 1)
  }
  // Preserve per-session @ file mentions across session switches; clear only when device identity or dataScope narrows.
  useLayoutEffect(() => {
    if (submission.allPending.every(item => item.sessionId === undefined)) setSessionMentionsById({})
  }, [snapshot.device.id, snapshot.device.dataScope])
  useEffect(() => {
    if (!access.scopes.has('run')) clearAllAttachmentTrays(false)
  }, [access.scopes, snapshot.device.id])
  useEffect(() => {
    // Prune trays and mentions for sessions that were deleted from the snapshot.
    const liveIds = new Set(snapshot.tasks.map(task => task.id))
    pruneSessionAttachmentTrays(api, liveIds)
    setSessionMentionsById(previous => {
      const stale = Object.keys(previous).filter(id => !liveIds.has(id))
      if (!stale.length) return previous
      const next = { ...previous }
      for (const id of stale) delete next[id]
      return next
    })
  }, [snapshot.tasks])
  const setSubmissionDraft = (text: string) => {
    restoringDraft.current = undefined
    if (inputId !== null) clearAction(inputId)
    submission.setError('', currentTarget)
    // A reference whose marker left the text is kept until the draft is sent or let go: undo can bring the marker, and
    // so its chip, back. Only those still in the text count (`mentionChoice.refs`).
    submission.setDraft(text)
  }
  /** Adds words to the new session's draft, whichever input is open; false when they are too long to keep. */
  const receiveStartDraft = useStableCallback((incoming: string): boolean => {
    if (!incoming.trim()) return true
    const targetKey = newDraftKey
    const secret = targetKey === PLUGIN_CREATION_DRAFT
    if (draftSessionId.current === targetKey && inputKey === targetKey) {
      const existing = draftStore.get()
      const merged = existing.trim() && existing.trim() !== incoming.trim() ? `${existing.trimEnd()}\n${incoming}` : incoming
      if (!sessionDrafts.current.save(targetKey, merged, secret, submission.choice.workspaceId)) return false
      setSubmissionDraft(merged)
      return true
    }
    const existing = sessionDrafts.current.peek(targetKey, privateVisible)
    const merged = existing.trim() && existing.trim() !== incoming.trim() ? `${existing.trimEnd()}\n${incoming}` : incoming
    return sessionDrafts.current.save(targetKey, merged, secret, submission.choice.workspaceId)
  })
  const mentionHarness = inputId === null ? findHarness(catalog, choice.harnessId) : harnessInfo
  const mentionable =
    !creating
    && catalog?.features?.fileMentions === true
    && (inputId === null ? choice.mode === 'agent' : summary?.mode !== 'chat')
    && mentionHarness?.capabilities.tools.fileMentions === true
  // A restricted device gets the reason when it asks for files with @.
  const mentionsHidden = mentionable && !readsProjectFiles(snapshot.device.dataScope)
  const mentionChoice = {
    enabled: mentionable && !mentionsHidden,
    ...(mentionsHidden ? { hidden: true as const } : {}),
    ...(inputId ? { sessionId: inputId } : {}),
    ...(!inputId && submission.worktree?.from === 'selected-head' ? { worktree: submission.worktree } : {}),
    ...(choice.workspaceId && choice.workspaceId !== 'default' ? { workspaceId: choice.workspaceId } : {}),
    harnessId: mentionHarness?.id ?? '',
    refs: heldRefs,
    onRefs: setFileMentions,
  }
  /** A folder refused by the Host is explained in the project list. */
  const [projectRequest, setProjectRequest] = useState(0)
  const [projectNotice, setProjectNotice] = useState<string>()
  const askProject = (notice?: string) => {
    setProjectNotice(notice)
    setProjectRequest(request => request + 1)
  }
  const preparingSend = preparingTargets.has(currentTarget)
  const submissionRef = useRef(submission)
  submissionRef.current = submission
  // A setting picked a moment before sending goes first, or the session would refuse it and run the turn on the old one.
  const settingsLanded = async (id: string | null | undefined) => {
    if (!id) return true
    for (let flight = configFlights.current.get(id); flight; flight = configFlights.current.get(id)) {
      if (!(await flight)) return false
    }
    return !configRequests.current.get(id)?.blocksSend
  }
  // A model or permission change can start and fail entirely inside the upload wait.
  const waitForDraft = async (sessionId: string | null, files: typeof attachmentDraft) => {
    const draft = { sessionId, settingsFailed: false }
    draftsWaitingForFiles.current.add(draft)
    try {
      if (!(await settingsLanded(sessionId))) return undefined
      const ids = await files.wait()
      if (!ids || !(await settingsLanded(sessionId)) || draft.settingsFailed) return undefined
      return ids
    } finally {
      draftsWaitingForFiles.current.delete(draft)
    }
  }
  const sendDraft = async (queueForLater = false) => {
    const sendInputId = inputId
    const sendCreating = creating
    const sendTarget = targetKeyFor(sendInputId, sendCreating)
    const sendDraftText = draftStore.get()
    const sendActive = sendInputId !== null && active
    const sendRefs = sendCreating ? [] : mentionChoice.refs
    const sendAttachmentDraft = attachmentDraft
    const sendCanSteer = (hasAttachments: boolean) => canSteerDraft(sendDraftText, hasAttachments)
    if (preparingTargetsRef.current.has(sendTarget) || submission.sendingFor(sendTarget)) return
    if (!sendCreating && catalog?.features?.attachments && draftFigures(sendDraftText, sendAttachmentDraft).issue) return
    if (sendCreating && creatorBlocked) {
      submission.setError(COPY.creatorUnavailable, sendTarget)
      return
    }
    const references =
      sendInputId === null && !sendCreating ? firstMessageReferences(sendDraftText, draftReferenceTarget?.selected) : undefined
    if (references?.blocked) {
      submission.setError(references.blocked, sendTarget)
      return
    }
    if (sendInputId !== null && sendActive && ((!attachmentFollowUp && sendAttachmentDraft.items.length > 0) || heldFileRefs)) {
      submission.setError(
        heldFileRefs ? COPY.fileRefsAfterTurn : COPY.attachmentsAfterTurn,
        sendTarget,
        heldFileRefs ? FILE_REFS_AFTER_TURN_CODE : ATTACHMENTS_AFTER_TURN_CODE,
      )
      return
    }
    if (sendInputId !== null) clearAction(sendInputId)
    const configSettledSync =
      !sendInputId || (!configFlights.current.has(sendInputId) && !configRequests.current.get(sendInputId)?.blocksSend)
    const syncIds = configSettledSync ? sendAttachmentDraft.readyIds() : 'wait'
    let ids: string[] | undefined
    if (syncIds !== 'wait') {
      if (!syncIds) return
      ids = syncIds
    } else {
      setPreparingTarget(sendTarget, true)
      try {
        ids = await waitForDraft(sendInputId, sendAttachmentDraft)
        if (!ids) return
      } finally {
        setPreparingTarget(sendTarget, false)
      }
    }
    if (sendInputId !== null) clearUnverified(sendInputId)
    const followUp =
      sendInputId === null || !sendActive
        ? undefined
        : !queueForLater && sendCanSteer(ids.length > 0)
          ? 'steer'
          : canQueue
            ? 'queue'
            : undefined
    await submission.submit(undefined, undefined, followUp, ids, sendRefs, sendCreating, undefined, {
      selectedId: sendInputId,
      prompt: sendDraftText,
      ...(references?.conversationRefIds ? { conversationRefIds: references.conversationRefIds } : {}),
    })
  }
  const sendSplitDraft = async (
    acceptance?: string,
    autoTeam?: { autoTeam: true; autoTeamAgents?: string[]; autoTeamEdits?: true },
    teamPresetId?: string,
  ): Promise<boolean> => {
    const sendInputId = inputId
    const sendTarget = targetKeyFor(sendInputId, false)
    const sendDraftText = draftStore.get()
    const sendRefs = mentionChoice.refs
    const sendActive = active
    const sendAttachmentDraft = attachmentDraft
    if (sendInputId === null || (autoTeam && (sendActive || sendAttachmentDraft.items.length || sendRefs.length))) return false
    if (preparingTargetsRef.current.has(sendTarget) || submission.sendingFor(sendTarget)) return false
    if (catalog?.features?.attachments && draftFigures(sendDraftText, sendAttachmentDraft).issue) return false
    if (sendActive && ((!attachmentFollowUp && sendAttachmentDraft.items.length > 0) || heldFileRefs)) {
      submission.setError(
        heldFileRefs ? COPY.fileRefsAfterTurn : COPY.attachmentsAfterTurn,
        sendTarget,
        heldFileRefs ? FILE_REFS_AFTER_TURN_CODE : ATTACHMENTS_AFTER_TURN_CODE,
      )
      return false
    }
    clearAction(sendInputId)
    setPreparingTarget(sendTarget, true)
    let ids: string[] | undefined
    try {
      ids = await waitForDraft(sendInputId, sendAttachmentDraft)
      if (!ids) return false
    } finally {
      setPreparingTarget(sendTarget, false)
    }
    clearUnverified(sendInputId)
    const followUp = sendActive ? (canQueue ? 'queue' : undefined) : undefined
    return submission.submit(
      undefined,
      undefined,
      followUp,
      ids,
      sendRefs,
      false,
      {
        ...autoTeam,
        ...(acceptance ? { acceptance } : {}),
        ...(!autoTeam && teamPresetId ? { teamPresetId } : {}),
      },
      { selectedId: sendInputId, prompt: sendDraftText },
    )
  }
  const retryDraft = async (targetPending: PendingSubmission | null = submission.pending) => {
    if (!targetPending || abandoningIdsRef.current.has(targetPending.requestId)) return
    if (!(await settingsLanded(targetPending.sessionId))) return
    // A prompt sent again never took the input's attachments or file references, so its delivery leaves them.
    await submission.submit(targetPending)
  }
  /** Requests with attachments this page has already sent once more because their session listed them. */
  const listedRetries = useRef(new Set<string>())
  /**
   * The Host lists the pending submission in its session, so it was delivered and stops holding the input. With
   * attachments the Host may list it before it has recorded them and ask for the same request again
   * (`attachment-publish-unknown`): that request goes once more, silently, and is settled only by its answer, or by
   * the person giving up (`givingUp`).
   */
  const settleListed = useStableCallback(async (held: NonNullable<typeof submission.pending>, givingUp: boolean) => {
    if (held.attachmentIds?.length) {
      if (!listedRetries.current.has(held.requestId)) {
        listedRetries.current.add(held.requestId)
        // The Host already lists this message. Completing its attachment receipt cannot start another turn.
        if (held.sessionId) await configFlights.current.get(held.sessionId)
        await submission.submit(held)
        return
      }
      if (!givingUp) return
    }
    if (!submission.delivered(held)) return
    // A prompt sent again never was the input: what is being written stays, here and as the session's draft.
    if (fromInput(held)) {
      clearSubmissionInputs(held)
      if (
        held.sessionId !== undefined
        && held.sessionId !== inputId
        && sessionDrafts.current.read(held.sessionId, privateVisible).trim() === held.prompt.trim()
      )
        // The text waiting as that session's draft is what was just delivered, as a sent message takes it away.
        sessionDrafts.current.remove(held.sessionId)
    }
    setToast({
      get text() {
        return COPY.delivered
      },
      tone: 'ok',
    })
  })
  const held = submission.pending
  const abandoning = held !== null && abandoningIds.has(held.requestId)
  const currentPending = current ? submission.pendingFor(`session:${current.summary.id}`) : null
  const currentPendingSending = current ? submission.sendingFor(`session:${current.summary.id}`) : false
  useEffect(() => {
    // The previous Host instance's record is no evidence for the new one.
    if (currentPending && !currentPendingSending && !retainedDetail && deliveredSubmission(currentPending, current))
      void settleListed(currentPending, false)
  }, [currentPending, currentPendingSending, current, retainedDetail, settleListed])
  // Back online after an unconfirmed send: each pending request (with its own requestId) goes once by itself, so the
  // Host's answer settles it, or its own card stays with the reason. Another window already retrying it is left to do so.
  const lastConnection = useRef(harness.connection)
  const readEvidence = (path: string) => api<TaskDetail>(path, { timeoutMs: 5_000 }).catch(() => null)
  const retryHeld = useStableCallback(async () => {
    const items = submission.allPending
    if (!items.length) return
    await Promise.all(
      items.map(async pending => {
        const target = submissionTargetKey(pending)
        if (
          submission.sendingFor(target)
          || submission.isSendingElsewhere(pending.requestId)
          || abandoningIdsRef.current.has(pending.requestId)
        )
          return
        // Evidence first: the session read afresh lists it, so it was delivered. Only otherwise the same request goes again,
        // which the Host answers from its receipt if it took the first.
        if (pending.sessionId !== undefined) {
          const fresh = await readDeliveryEvidence(pending, readEvidence)
          if (submissionRef.current.pendingFor(target)?.requestId !== pending.requestId) return
          if (deliveredSubmission(pending, fresh)) {
            await settleListed(pending, false)
            return
          }
        }
        await retryDraft(pending)
      }),
    )
  })
  useEffect(() => {
    const before = lastConnection.current
    lastConnection.current = harness.connection
    // Only a return from a lost connection: a page's first connection, or a stream opened for another session, is not one.
    if (harness.connection === 'connected' && (before === 'offline' || before === 'reconnecting')) void retryHeld()
  }, [harness.connection, retryHeld])
  /** The open session's queue holds the same text as the pending queued submission, perhaps another device's. */
  const pendingQueued = queuedTwin(held, current)
  /**
   * 放弃这次提交. The session is read afresh first (the copy on screen only when that read fails): a submission it lists
   * was delivered. Otherwise this device lets go of it and keeps its text as a draft of where it was written;
   * attachments and file references are added again. A queue item with the same text stays, and the person is told.
   */
  const abandonPending = async (targetPending: PendingSubmission | null = submission.pending) => {
    if (!targetPending) return
    const target = submissionTargetKey(targetPending)
    if (
      submission.sendingFor(target)
      || submission.isSendingElsewhere(targetPending.requestId)
      || abandoningIdsRef.current.has(targetPending.requestId)
    )
      return
    setAbandoningId(targetPending.requestId, true)
    let twin: ReturnType<typeof queuedTwin> = null
    try {
      if (targetPending.sessionId !== undefined) {
        const id = targetPending.sessionId
        const fresh = await readDeliveryEvidence(targetPending, readEvidence)
        const detail = fresh ?? (current?.summary.id === id ? current : null)
        if (deliveredSubmission(targetPending, detail)) {
          await settleListed(targetPending, true)
          return
        }
        twin = queuedTwin(targetPending, detail)
      }
      const dropped = submission.abandon(targetPending)
      if (!dropped) return
      const attached = (targetPending.attachmentIds?.length ?? 0) > 0
      if (fromInput(targetPending) && (attached || targetPending.fileRefs?.length || targetPending.conversationRefIds?.length)) {
        // They were reserved for the request just given up; the Host refuses them for a new one (`attachment-claimed`).
        clearSubmissionInputs(targetPending)
      }
      if (twin)
        setToast({
          get text() {
            return COPY.duplicate
          },
          tone: 'ok',
        })
      else if (attached || targetPending.fileRefs?.length)
        setToast({
          get text() {
            return COPY.reattach
          },
          tone: 'ok',
        })
      if (dropped.restored || !dropped.text) return
      const home = dropped.sessionId ?? (targetPending.pluginCreation ? PLUGIN_CREATION_DRAFT : NEW_SESSION_DRAFT)
      if (!sessionDrafts.current.read(home, privateVisible))
        sessionDrafts.current.save(
          home,
          dropped.text,
          dropped.sessionId !== null && privateSession(snapshot.tasks.find(task => task.id === dropped.sessionId)),
          targetPending.workspaceId,
        )
    } finally {
      setAbandoningId(targetPending.requestId, false)
    }
  }
  // A Host that records no run times: the time since this page saw the run start, or nothing.
  const fallbackStart = useRunStart(snapshot.tasks, current?.runStartedAt === undefined ? selectedId : null)
  const sendingView = sendingMessageFor(snapshot, submission.sendingMessage, selectedId, current)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => {
      setToast(null)
    }, 1800)
    return () => {
      clearTimeout(timer)
    }
  }, [toast])
  const selfDeletingIdsRef = useRef<Set<string>>(new Set())
  const selfDeletedAtRef = useRef<Map<string, number>>(new Map())
  useEffect(() => {
    selfDeletingIdsRef.current.clear()
    selfDeletedAtRef.current.clear()
  }, [snapshot.host?.hostId, snapshot.device.id])
  const markDeletingSession = useCallback((sessionId: string, active: boolean) => {
    if (active) selfDeletingIdsRef.current.add(sessionId)
    else selfDeletingIdsRef.current.delete(sessionId)
  }, [])
  const markSessionDeleted = useCallback((sessionId: string) => {
    selfDeletingIdsRef.current.delete(sessionId)
    selfDeletedAtRef.current.set(sessionId, Date.now())
  }, [])
  useEffect(() => {
    if (harness.removed) {
      const removedId = harness.removed.sessionId
      forgetSessionMedia(removedId)
      forgetTurnChanges(removedId)
      forgetSessionCache(removedId)
      forgetKnownFiles(removedId)
      forgetPersonEdit(removedId)
      const now = Date.now()
      for (const [id, at] of selfDeletedAtRef.current) {
        if (now - at > 15_000) selfDeletedAtRef.current.delete(id)
      }
      // Suppress the generic SSE toast only when this page itself initiated or just finished deleting the session,
      // regardless of whether HTTP 200 or SSE arrives first. Cross-device deletes still toast and close a stale dialog.
      const deletedBySelf = selfDeletingIdsRef.current.has(removedId) || selfDeletedAtRef.current.delete(removedId)
      if (!deletedBySelf) {
        setDeleting(previous => (previous?.id === removedId ? null : previous))
        setToast({ text: harness.removed.deleted ? COPY.deleted : COPY.hidden, tone: 'ok' })
      }
    }
  }, [harness.removed])

  const [pageVisible, setPageVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  useEffect(() => {
    if (typeof document === 'undefined') return
    const sync = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  // Per-device read markers; the selected session is marked read only while actively focused in a visible tab.
  const { seen, seenKey, setSeen, unread } = useReadMarkers(
    origin,
    snapshot.device.id,
    snapshot.tasks,
    current?.summary,
    inFront && pageVisible && appFocused,
    harness.connection === 'connected' && !cachedDetail && !retainedDetail ? harness.liveDetail : undefined,
  )
  const ledgerKey = notificationLedgerKey(api, snapshot.device.id)
  const [notificationLedger, setNotificationLedger] = useState<NotificationLedgerState>(() => readNotificationLedger(ledgerKey))
  const ledgerLoadedKey = useRef(ledgerKey)
  const ledgerDirty = useRef(false)
  useEffect(() => {
    if (ledgerLoadedKey.current === ledgerKey) return
    ledgerLoadedKey.current = ledgerKey
    ledgerDirty.current = false
    setNotificationLedger(readNotificationLedger(ledgerKey))
  }, [ledgerKey])
  useEffect(() => {
    if (!ledgerDirty.current) return
    ledgerDirty.current = false
    writeNotificationLedger(ledgerKey, notificationLedger)
  }, [ledgerKey, notificationLedger])
  const updateNotificationLedger = useStableCallback((updater: (previous: NotificationLedgerState) => NotificationLedgerState) => {
    setNotificationLedger(previous => {
      const next = updater(previous)
      if (next !== previous) ledgerDirty.current = true
      return next
    })
  })
  const notificationCenter = useMemo(
    () =>
      buildNotificationCenter(
        {
          tasks: snapshot.tasks,
          approvals: snapshot.approvals,
          notifications: snapshot.notifications,
          catalog: snapshot.catalog,
          customAgents: snapshot.customAgents,
          ...(snapshot.generalAgent ? { generalAgent: snapshot.generalAgent } : {}),
          ...(snapshot.automations ? { automations: snapshot.automations } : {}),
          ...(snapshot.teams ? { teams: snapshot.teams } : {}),
          ...(snapshot.agentRooms ? { agentRooms: snapshot.agentRooms } : {}),
        },
        { ledger: notificationLedger, isSessionUnread: unread },
      ),
    [
      snapshot.tasks,
      snapshot.approvals,
      snapshot.notifications,
      snapshot.catalog,
      snapshot.customAgents,
      snapshot.generalAgent,
      snapshot.automations,
      snapshot.teams,
      snapshot.agentRooms,
      notificationLedger,
      unread,
    ],
  )
  const hasUnreadReady = useMemo(
    () =>
      notificationCenter.readyUnreadCount > 0
      || snapshot.tasks.some(
        task =>
          !task.archived
          && !task.reviewOf
          && !task.roomOf
          && !task.projectCoordinatorOf
          && !task.teamOf
          && !task.personal
          && task.status === 'idle'
          && unread(task),
      ),
    [notificationCenter.readyUnreadCount, snapshot.tasks, unread],
  )

  useEffect(() => {
    // The list can pass over a settlement: a newer run is not the one being stopped.
    const running = (id: string) => {
      const target = visibleRun(snapshot, id)
      const cancelledRunId = stoppedRuns.current.get(id)
      return (
        !!target
        && isActive(target.status)
        && (cancelledRunId === undefined || target.runId === undefined || target.runId === cancelledRunId)
      )
    }
    setCancelling(previous => {
      const next = new Set([...previous].filter(running))
      return next.size === previous.size ? previous : next
    })
    setCancelUncertain(previous => {
      const next = new Set([...previous].filter(running))
      return next.size === previous.size ? previous : next
    })
    // Absence only settles what the current projection is allowed to observe.
    setApprovalStatuses(previous => {
      const open = new Set(snapshot.approvals.map(approval => approval.id))
      const visible = new Set(snapshot.tasks.map(task => task.id))
      const canRead = snapshot.device.scopes.includes('view')
      const complete = snapshot.device.dataScope === 'all' && snapshot.tasksComplete === true
      const next = new Map(
        [...previous].filter(
          ([id, status]) => open.has(id) || (status.uncertain && !(canRead && (visible.has(status.sessionId) || complete))),
        ),
      )
      return next.size === previous.size ? previous : next
    })
  }, [snapshot])

  const activeRunKey = (sessionId: string): string | undefined => {
    const task = preferDetail && current.summary.id === sessionId ? current.summary : snapshot.tasks.find(item => item.id === sessionId)
    return task && isActive(task.status) ? (task.runId ?? 'active') : undefined
  }

  // Auto-clear session action errors once their originating run or approval has settled, or the session is gone.
  useEffect(() => {
    if (!actionError) return
    if (
      !snapshot.tasks.some(task => task.id === actionError.sessionId)
      && !(preferDetail && current.summary.id === actionError.sessionId)
    ) {
      setActionError(null)
      return
    }
    if (actionError.approvalId !== undefined && !snapshot.approvals.some(approval => approval.id === actionError.approvalId)) {
      setActionError(null)
      return
    }
    if (actionError.runKey !== undefined && activeRunKey(actionError.sessionId) !== actionError.runKey) {
      setActionError(null)
    }
  }, [actionError, snapshot.tasks, snapshot.approvals, preferDetail, current?.summary])

  // Auto-clear turn-scoped send refusals (`task-running`, held attachments/file refs) once the turn ends or the held item is removed.
  const openSessionError = sessionTarget ? submission.errorFor(sessionTarget) : ''
  const openSessionErrorCode = sessionTarget ? submission.errorCodeFor(sessionTarget) : undefined
  useEffect(() => {
    if (!sessionTarget || (!openSessionError && !openSessionErrorCode)) return
    const staleAttachmentWait =
      openSessionErrorCode === ATTACHMENTS_AFTER_TURN_CODE && (!active || attachmentFollowUp || sessionAttachments.items.length === 0)
    const staleFileRefWait = openSessionErrorCode === FILE_REFS_AFTER_TURN_CODE && (!active || !heldFileRefs)
    const staleTurnWait = openSessionErrorCode === 'task-running' && !active
    if (staleAttachmentWait || staleFileRefWait || staleTurnWait) {
      submission.setError('', sessionTarget)
    }
  }, [
    sessionTarget,
    openSessionError,
    openSessionErrorCode,
    active,
    attachmentFollowUp,
    sessionAttachments.items.length,
    heldFileRefs,
    submission.setError,
  ])

  const [queuedRetry, setQueuedRetry] = useState<{
    id: string
    runId?: string
    updatedAt: string
    prompt: string
    teamRequest?: true
  } | null>(null)
  const consumedRetry = useRef<typeof queuedRetry>(null)
  const roomBySession = useMemo(() => {
    const byId = new Map<string, string>()
    const localRoomIds = new Set((snapshot.agentRooms ?? []).map(room => room.id))
    for (const task of snapshot.tasks) {
      if (task.roomOf && localRoomIds.has(task.roomOf.roomId)) byId.set(task.id, task.roomOf.roomId)
    }
    return byId
  }, [snapshot.tasks, snapshot.agentRooms])
  const hiddenBackingIds = useMemo(() => {
    const ids = new Set<string>()
    for (const task of snapshot.tasks) {
      if (task.projectCoordinatorOf || task.reviewOf !== undefined || (task.roomOf !== undefined && !roomBySession.has(task.id)))
        ids.add(task.id)
    }
    return ids
  }, [snapshot.tasks, roomBySession])
  // A member session identifies the execution, never a second place to type into the room.
  const openMember = (sessionId: string, approvalId?: string) => {
    const projectId = projectForCoordinator(snapshot, sessionId)
    if (projectId && onProjectSelect) {
      onProjectSelect(projectId)
      return true
    }
    const roomId = roomBySession.get(sessionId)
    if (!roomId) return false
    onRoomSelect(roomId, { sessionId, ...(approvalId ? { approvalId } : {}) })
    return true
  }
  const choose = useStableCallback((id: string | null, afterSelect?: () => void, intent?: SessionSelectionIntent): void => {
    const destinationTarget = targetKeyFor(id, false)
    if (
      intent?.destination
      && (!intent.destination.matches(snapshot, id)
        || submission.isTargetBusy(destinationTarget)
        || preparingTargetsRef.current.has(destinationTarget))
    ) {
      setToast({ text: intent.destination.unavailable, tone: 'error' })
      return
    }
    if (id && openMember(id)) return
    if (id && hiddenBackingIds.has(id)) return
    const sourceTarget = intent?.consumeDraft ? targetKeyFor(intent.consumeDraft.inputId, false) : null
    if (
      intent
      && (submission.isTargetBusy(destinationTarget)
        || preparingTargetsRef.current.has(destinationTarget)
        || (sourceTarget !== null && (submission.isTargetBusy(sourceTarget) || preparingTargetsRef.current.has(sourceTarget))))
    )
      return
    const draft = draftStore.get()
    if (intent?.consumeDraft && (intent.consumeDraft.inputId !== inputId || intent.consumeDraft.text !== draft)) {
      setToast({
        get text() {
          return COPY.changed
        },
        tone: 'error',
      })
      return
    }
    // An editor's unsaved text in this session: the guard asks first, and comes back here once it may go.
    if (id !== selectedId && selectedId !== null && requestLeave(selectedId, () => choose(id, afterSelect, intent))) return
    const targetDraftKey = id ?? (intent ? NEW_SESSION_DRAFT : newDraftKey)
    const outgoing = intent?.consumeDraft || isInFlightDraftForKey(inputKey, draft) ? '' : draft
    const addition = intent?.appendDraft
    const append = (previous: string) => (typeof addition === 'function' ? addition(previous) : joinDraft(previous, addition))
    const handed = id === null ? undefined : takeHandedDraft(id)
    if (handed && id === inputId) submission.setDraft(previous => joinDraft(previous, handed))
    if (id !== inputId || id === null) {
      if (inputId !== null) {
        const hidden = summary === undefined || privateSession(summary) || privateDraftId.current === inputId
        if (!privateVisible && hidden) sessionDrafts.current.remove(inputId)
        else if (!sessionDrafts.current.save(inputId, outgoing, hidden)) {
          setToast({
            get text() {
              return COPY.draftLimit
            },
            tone: 'error',
          })
          return
        }
      } else if (id !== null && !parkDraft(newDraftKey, outgoing, creator)) {
        setToast({
          get text() {
            return COPY.draftLimit
          },
          tone: 'error',
        })
        return
      }
      // 新会话 pressed on 新会话 starts over; coming back from a session finds what was being written.
      if (inputId === null && id === null && inputKey === targetDraftKey) sessionDrafts.current.remove(targetDraftKey)
      else if (inputId === null && id === null) parkDraft(inputKey, outgoing, creator)
      const restored =
        intent?.draft
        ?? (targetDraftKey === PLUGIN_CREATION_DRAFT ? pendingCreator()?.prompt : undefined)
        ?? append(joinDraft(sessionDrafts.current.read(targetDraftKey, privateVisible), handed))
      restoringDraft.current = restored
      // The text is the target's from here on, before the write reaches its readers.
      draftSessionId.current = targetDraftKey
      submission.setDraft(restored)
    } else if (intent?.consumeDraft || intent?.draft !== undefined) {
      const restored = intent.draft ?? ''
      restoringDraft.current = restored
      submission.setDraft(restored)
    } else if (intent?.appendDraft) {
      submission.setDraft(append)
    }
    if (intent && id === null) {
      setCreator(false)
      setTeamMode(false)
    }
    if (intent?.consumeDraft) setFileMentions([])
    setQueuedRetry(null)
    onBeforeSelect(id)
    const warm = id !== null && harness.hasWarmDetail(id)
    if (warm && readsTurnChanges) prewarmTurnChanges(api, id)
    select(
      id,
      undefined,
      readsFiles || readsTurnChanges
        ? detail => {
            if (readsFiles) prewarmContent(api, detail)
            if (readsTurnChanges && !warm) prewarmTurnChanges(api, detail.summary.id)
          }
        : undefined,
    )
    afterSelect?.()
    if (id !== inputId) submission.setError('', currentTarget)
    setActionError(previous => (previous?.sessionId === id ? previous : null))
  })
  const failAction = (sessionId: string, text: string, scope?: { runKey?: string | undefined; approvalId?: string | undefined }) => {
    setActionError({
      sessionId,
      text,
      ...(scope?.runKey !== undefined ? { runKey: scope.runKey } : {}),
      ...(scope?.approvalId !== undefined ? { approvalId: scope.approvalId } : {}),
    })
  }
  const clearAction = (sessionId: string) => {
    setActionError(previous => (previous?.sessionId === sessionId ? null : previous))
  }
  // A confirmation refused for a running full-access session names it: 查看会话 opens it, 停止会话 stops it.
  const openBlocking = useStableCallback((id: string) => {
    openSession(id, api.scope)
  })
  const stopBlocking = useStableCallback(async (id: string) => {
    await cancelSession(id)
  })
  useLayoutEffect(() => {
    provideSessionLinks({ open: openBlocking, stop: stopBlocking, snapshot }, api.scope)
    return () => {
      provideSessionLinks(null, api.scope)
    }
  }, [openBlocking, stopBlocking, snapshot, api])
  const { reveal, jumpToLatest } = reading
  const visibleSessionId = inFront ? selectedId : (visibleProjectSession ?? null)
  const focusedSessionId = appFocused ? visibleSessionId : null
  const focusedRoomId = appFocused ? visibleRoomId : null
  const attendedProblemSent = useRef(new Set<string>())
  const attendedRoomSent = useRef(new Set<string>())
  const canAttendOpened = harness.connection === 'connected' && (access.legacy || access.scopes.has('view'))
  /**
   * Syncs `POST /tasks/:id/attend { opened: true }` to the Host when acknowledging or clearing failed/abnormally-interrupted
   * notifications, so Dock, Tray, Window Title and other devices clear in lockstep with the Notification Center.
   * Never marks `unknown-outcome` checked (that requires explicit user confirmation with `run` scope and audit).
   */
  const attendSettledTasks = useStableCallback((tasksToAttend: readonly TaskSummary[], shouldRefresh: boolean, includeReady: boolean) => {
    if (!canAttendOpened || !tasksToAttend.length) return
    const requests: Promise<boolean>[] = []
    for (const task of tasksToAttend) {
      const settle = includeReady ? settledOpenedSettle(task) : problemOpenedSettle(task)
      if (!settle) continue
      const key = `${task.id}\n${settle}`
      if (attendedProblemSent.current.has(key)) continue
      attendedProblemSent.current.add(key)
      requests.push(
        attend(api, task.id, { settle, opened: true })
          .then(() => true)
          .catch((cause: unknown) => {
            if (!(cause instanceof ApiError && cause.code === 'attend-stale')) attendedProblemSent.current.delete(key)
            return false
          }),
      )
    }
    if (!requests.length || !shouldRefresh) return
    void Promise.all(requests).then(results => {
      if (results.some(Boolean)) void refresh()
    })
  })
  const attendProblemTasks = useStableCallback((tasksToAttend: readonly TaskSummary[], shouldRefresh: boolean) => {
    attendSettledTasks(tasksToAttend, shouldRefresh, false)
  })
  const attendRoomNotifications = useStableCallback(
    (
      itemsToAttend: readonly {
        roomId: string
        stamp: string
        opened?: boolean
        messageIds?: readonly string[]
        upToMessageId?: string
      }[],
      shouldRefresh: boolean,
    ) => {
      if (!canAttendOpened || !itemsToAttend.length) return
      const requests: Promise<boolean>[] = []
      const seenKeys = new Set<string>()
      for (const { roomId, stamp, opened, messageIds, upToMessageId } of itemsToAttend) {
        const key = `${roomId}\n${stamp}`
        if (seenKeys.has(key) || attendedRoomSent.current.has(key)) continue
        seenKeys.add(key)
        attendedRoomSent.current.add(key)
        const body: { opened?: boolean; messageIds?: readonly string[]; upToMessageId?: string } = {
          ...(opened !== undefined ? { opened } : {}),
          ...(messageIds?.length ? { messageIds } : {}),
          ...(upToMessageId ? { upToMessageId } : {}),
        }
        requests.push(
          api(`agent-rooms/${encodeURIComponent(roomId)}/attend`, {
            method: 'POST',
            body,
          })
            .then(() => true)
            .catch(() => {
              attendedRoomSent.current.delete(key)
              return false
            }),
        )
      }
      // Host `/attend` broadcasts a coalesced `refresh` SSE frame when state changes; only pull an explicit snapshot if degraded.
      if (!requests.length || !shouldRefresh || harness.connection === 'connected') return
      void Promise.all(requests).then(results => {
        if (results.some(Boolean)) void refresh()
      })
    },
  )
  // Heal any previously-dismissed or locally-read failed session whose Host board/notification state is still open,
  // so upgrading clients immediately drop stale Dock/Tray/Title counts without requiring the user to hunt down the session.
  useEffect(() => {
    if (!canAttendOpened) return
    const clearedIds = new Set([...notificationLedger.readIds, ...notificationLedger.dismissedIds])
    if (!clearedIds.size) return
    const activeFeed = snapshot.notifications ? new Set(snapshot.notifications.activeIds) : undefined
    const stale: TaskSummary[] = []
    for (const task of snapshot.tasks) {
      if (task.archived || task.reviewOf || task.roomOf || task.teamOf || task.personal) continue
      const failedSettle = openedSettle(task)
      if (failedSettle && clearedIds.has(`err:${task.id}:${failedSettle}`)) {
        // When this failed session is actively visible in front, `ConversationView`'s `useOpenedMark` already attends it.
        if (!(task.id === focusedSessionId && pageVisible)) stale.push(task)
        continue
      }
      const interruptSettle = problemOpenedSettle(task)
      if (interruptSettle && activeFeed?.has(`err:${task.id}:${interruptSettle}`) && clearedIds.has(`err:${task.id}:${interruptSettle}`)) {
        stale.push(task)
      }
    }
    if (stale.length) attendProblemTasks(stale, false)
  }, [canAttendOpened, snapshot.tasks, snapshot.notifications, notificationLedger, attendProblemTasks, focusedSessionId, pageVisible])
  // Auto-mark ready/failed notifications read when the user actively views that session in front (never action-required items).
  useEffect(() => {
    if (!focusedSessionId || !pageVisible) return
    const matched = notificationCenter.entries.filter(
      entry => !entry.roomId && entry.sessionId === focusedSessionId && entry.unread && !isActionRequiredEntry(entry),
    )
    if (!matched.length) return
    const toRead = matched.map(entry => entry.eventId)
    updateNotificationLedger(previous => {
      // Appending to a full ledger also evicts its oldest entry.
      if (toRead.every(id => previous.readIds.includes(id))) return previous
      return { ...previous, readIds: addLedgerIds(previous.readIds, toRead) }
    })
    if (matched.some(entry => entry.kind === 'failed')) {
      const task = snapshot.tasks.find(item => item.id === focusedSessionId)
      // Failed runs in 需要你 are already marked opened by `ConversationView`'s `useOpenedMark`;
      // only abnormal interruptions without an `openedSettle` need a fallback `/attend` from here.
      if (task && !openedSettle(task)) attendProblemTasks([task], false)
    }
  }, [focusedSessionId, pageVisible, notificationCenter.entries, snapshot.tasks, updateNotificationLedger, attendProblemTasks])
  // Auto-mark room mention/ready/failed notifications read while the user actively focuses that open chat room.
  useEffect(() => {
    if (!focusedRoomId || !pageVisible) return
    const matched = notificationCenter.entries.filter(
      entry => !entry.hostId && entry.roomId === focusedRoomId && entry.unread && !isActionRequiredEntry(entry),
    )
    if (!matched.length) return
    const toRead = matched.map(entry => entry.eventId)
    updateNotificationLedger(previous => {
      const nextRead = addLedgerIds(previous.readIds, toRead)
      return nextRead.length === previous.readIds.length ? previous : { ...previous, readIds: nextRead }
    })
    const openRoomSummary = snapshot.agentRooms?.find(room => room.id === focusedRoomId)
    const upToMessageId = openRoomSummary?.lastMessage?.id ?? openRoomSummary?.lastMention?.id
    const messageIds = matched.map(entry => entry.targetId).filter((id): id is string => Boolean(id && id.startsWith('rmsg_')))
    attendRoomNotifications(
      [
        {
          roomId: focusedRoomId,
          stamp: toRead.toSorted().join('|'),
          opened: true,
          ...(upToMessageId ? { upToMessageId } : {}),
          ...(messageIds.length ? { messageIds } : {}),
        },
      ],
      matched.some(entry => entry.active),
    )
  }, [focusedRoomId, pageVisible, notificationCenter.entries, snapshot.agentRooms, updateNotificationLedger, attendRoomNotifications])
  const syncAcknowledgedEntry = useStableCallback((entry: NotificationCenterEntry | undefined) => {
    if (!entry) return
    if (entry.roomId && !entry.hostId) {
      const msgId = entry.targetId?.startsWith('rmsg_') ? entry.targetId : undefined
      attendRoomNotifications(
        [
          msgId
            ? { roomId: entry.roomId, stamp: entry.eventId, messageIds: [msgId] }
            : { roomId: entry.roomId, stamp: entry.eventId, opened: true },
        ],
        true,
      )
      return
    }
    if (!entry.sessionId) return
    const task = snapshot.tasks.find(item => item.id === entry.sessionId)
    if (!task) return
    if (entry.kind === 'failed') attendProblemTasks([task], true)
    else if (entry.category === 'ready' && task.status === 'idle') {
      setSeen(previous => markSeen(previous, task.id, task.updatedAt))
      attendSettledTasks([task], true, true)
    }
  })
  const markNotificationRead = useStableCallback((eventId: string) => {
    const entry =
      notificationCenter.entries.find(item => item.eventId === eventId)
      ?? notificationCenter.overflow?.find(item => item.eventId === eventId)
    if (entry && isActionRequiredEntry(entry)) return
    updateNotificationLedger(previous => {
      const nextRead = addLedgerIds(previous.readIds, [eventId])
      return previous.readIds.includes(eventId) ? previous : { ...previous, readIds: nextRead }
    })
    syncAcknowledgedEntry(entry)
  })
  const dismissNotification = useStableCallback((eventId: string) => {
    const entry =
      notificationCenter.entries.find(item => item.eventId === eventId)
      ?? notificationCenter.overflow?.find(item => item.eventId === eventId)
    if (entry && isActionRequiredEntry(entry)) return
    updateNotificationLedger(previous => ({
      readIds: addLedgerIds(previous.readIds, [eventId]),
      dismissedIds: addLedgerIds(previous.dismissedIds, [eventId]),
    }))
    syncAcknowledgedEntry(entry)
  })
  /** The shell's read marks of Agent chats and rooms, bound by `useChatUnread`. */
  const readAllChats = useRef<() => void>(() => {})
  const markAllNotificationsRead = useStableCallback(() => {
    readAllChats.current()
    const clearable = notificationCenter.entries.filter(entry => !isActionRequiredEntry(entry))
    const ids = clearable.map(entry => entry.eventId)
    if (ids.length) {
      updateNotificationLedger(previous => ({
        ...previous,
        readIds: addLedgerIds(previous.readIds, ids),
      }))
    }
    const roomStamps = new Map<string, string[]>()
    for (const entry of clearable) {
      if (!entry.roomId || entry.hostId) continue
      const list = roomStamps.get(entry.roomId)
      if (list) list.push(entry.eventId)
      else roomStamps.set(entry.roomId, [entry.eventId])
    }
    for (const room of snapshot.agentRooms ?? []) {
      if (!room.archived && room.attention?.kind === 'failed' && !roomStamps.has(room.id)) {
        roomStamps.set(room.id, [`fail:${room.attention.messageId ?? room.revision}`])
      }
    }
    if (roomStamps.size > 0) {
      attendRoomNotifications(
        [...roomStamps.entries()].map(([roomId, stamps]) => {
          const roomSummary = snapshot.agentRooms?.find(r => r.id === roomId)
          const upToMessageId = roomSummary?.lastMessage?.id ?? roomSummary?.lastMention?.id
          return {
            roomId,
            stamp: stamps.toSorted().join('|'),
            opened: true,
            ...(upToMessageId ? { upToMessageId } : {}),
          }
        }),
        true,
      )
    }
    const settledIds = new Set(
      clearable
        .filter(entry => !entry.roomId && (entry.kind === 'failed' || entry.category === 'ready') && entry.sessionId)
        .map(entry => entry.sessionId!),
    )
    const settledTasks = snapshot.tasks.filter(
      task =>
        !task.archived
        && !task.reviewOf
        && !task.roomOf
        && !task.teamOf
        && !task.personal
        && (settledIds.has(task.id) || (task.board?.group === 'attention' && task.board.reason === 'failed')),
    )
    if (settledTasks.length) attendSettledTasks(settledTasks, true, true)
    setSeen(previous => {
      let next = previous
      for (const task of snapshot.tasks) {
        if (
          !task.archived
          && !task.reviewOf
          && !task.roomOf
          && !task.teamOf
          && task.status === 'idle'
          && (settledIds.has(task.id) || (!task.personal && isUnread(task, next)))
        ) {
          next = markSeen(next, task.id, task.updatedAt)
        }
      }
      return next
    })
  })
  const clearReadNotifications = useStableCallback(() => {
    const ids = notificationCenter.entries.filter(entry => !isActionRequiredEntry(entry) && !entry.unread).map(entry => entry.eventId)
    if (!ids.length) return
    updateNotificationLedger(previous => ({
      readIds: addLedgerIds(previous.readIds, ids),
      dismissedIds: addLedgerIds(previous.dismissedIds, ids),
    }))
  })
  const previousApprovals = useRef(new Set(snapshot.approvals.map(item => item.id)))
  const feedWatermark = useRef<number | undefined>(snapshot.notifications?.sequence)
  const feedInstanceId = useRef<string | undefined>(snapshot.instanceId)
  const [attentionQueue, setAttentionQueue] = useState<AttentionToast[]>([])
  const approvalToast = attentionQueue[0] ?? null
  const setApprovalToast = useStableCallback((next: AttentionToast | null) => {
    if (next === null) setAttentionQueue([])
    else setAttentionQueue([next])
  })
  const dismissApprovalToast = useStableCallback((eventId?: string) => {
    setAttentionQueue(previous => (eventId ? previous.filter(item => item.eventId !== eventId) : previous.slice(1)))
  })
  const reviewSessionIds = useMemo(
    () => new Set(snapshot.tasks.filter(task => task.reviewOf !== undefined).map(task => task.id)),
    [snapshot.tasks],
  )
  const activeRoomIds = useMemo(
    () => new Set((snapshot.agentRooms ?? []).filter(room => !room.archived).map(room => room.id)),
    [snapshot.agentRooms],
  )
  useEffect(() => {
    const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
    if (snapshot.notifications) {
      if (snapshot.instanceId && feedInstanceId.current && snapshot.instanceId !== feedInstanceId.current) {
        feedWatermark.current = undefined
      }
      if (snapshot.instanceId) feedInstanceId.current = snapshot.instanceId
      const step = advanceNotificationFeed(feedWatermark.current, snapshot.notifications)
      feedWatermark.current = step.watermark
      previousApprovals.current = new Set(snapshot.approvals.map(item => item.id))
      if (!isVisible || !appFocused) return
      const liveIds = new Set(snapshot.tasks.filter(task => isActive(task.status)).map(task => task.id))
      const openLeadIds = new Set(
        (snapshot.teams ?? []).filter(team => team.state === 'running' || team.state === 'returning').map(team => team.leadSessionId),
      )
      const candidates = step.fresh.filter(item => {
        if (item.roomId) {
          if ((visibleRoomId && item.roomId === visibleRoomId) || !activeRoomIds.has(item.roomId)) return false
          return true
        }
        if (!item.sessionId || (visibleSessionId && item.sessionId === visibleSessionId) || reviewSessionIds.has(item.sessionId))
          return false
        if (readyInProject(item, projectInFront, snapshot.handoffs)) return false
        if (roomBySession.has(item.sessionId) && (item.category !== 'decision' || item.kind === 'stuck')) return false
        if (item.category !== 'decision' && (liveIds.has(item.sessionId) || openLeadIds.has(item.sessionId))) return false
        return true
      })
      if (candidates.length > 0) {
        setAttentionQueue(previous => mergeAttentionQueue(previous, candidates, visibleSessionId, visibleRoomId))
      }
      return
    }
    const other = snapshot.approvals.find(
      item => !previousApprovals.current.has(item.id) && item.sessionId !== visibleSessionId && !reviewSessionIds.has(item.sessionId),
    )
    previousApprovals.current = new Set(snapshot.approvals.map(item => item.id))
    if (other && isVisible && appFocused) {
      const task = snapshot.tasks.find(item => item.id === other.sessionId)
      const fallbackToast: AttentionToast = {
        sessionId: other.sessionId,
        ...(task?.roomOf?.roomId ? { roomId: task.roomOf.roomId } : {}),
        eventId: `apr:${other.id}`,
        category: 'decision',
        kind: 'approval',
        approvalId: other.id,
        ...(task?.title ? { sessionTitle: task.title } : {}),
      }
      setAttentionQueue(previous => {
        const filtered = previous.filter(item => item.eventId !== fallbackToast.eventId)
        return [fallbackToast, ...filtered].slice(0, MAX_ATTENTION_QUEUE)
      })
    }
  }, [
    snapshot.instanceId,
    snapshot.notifications,
    snapshot.approvals,
    snapshot.tasks,
    snapshot.teams,
    appFocused,
    snapshot.handoffs,
    projectInFront,
    visibleSessionId,
    visibleRoomId,
    activeRoomIds,
    reviewSessionIds,
    roomBySession,
  ])
  // Opened by any way, or decided anywhere: retract resolved/opened items from the floating queue immediately.
  const activeFeedIds = useMemo(
    () => (snapshot.notifications ? new Set(snapshot.notifications.activeIds) : undefined),
    [snapshot.notifications],
  )
  const openedFeedIds = useMemo(
    () =>
      snapshot.notifications
        ? new Set(snapshot.notifications.items.filter(item => item.opened === true).map(item => item.eventId))
        : undefined,
    [snapshot.notifications],
  )
  useEffect(() => {
    const liveIds = new Set(snapshot.tasks.filter(task => isActive(task.status)).map(task => task.id))
    const openLeadIds = new Set(
      (snapshot.teams ?? []).filter(team => team.state === 'running' || team.state === 'returning').map(team => team.leadSessionId),
    )
    setAttentionQueue(previous => {
      if (!previous.length) return previous
      const next = previous.filter(item => {
        if (openedFeedIds?.has(item.eventId)) return false
        if (
          activeFeedIds !== undefined
          && (isStatefulNotificationKind(item.kind) || /^(?:rdy|prf|rwd):/u.test(item.eventId))
          && !activeFeedIds.has(item.eventId)
        ) {
          return false
        }
        if (item.approvalId !== undefined && !snapshot.approvals.some(approval => approval.id === item.approvalId)) return false
        if (item.roomId) {
          if ((focusedRoomId && item.roomId === focusedRoomId) || !activeRoomIds.has(item.roomId)) return false
          return true
        }
        if (!item.sessionId || (focusedSessionId && item.sessionId === focusedSessionId) || reviewSessionIds.has(item.sessionId))
          return false
        if (readyInProject(item, projectInFront, snapshot.handoffs)) return false
        if (roomBySession.has(item.sessionId) && (item.category !== 'decision' || item.kind === 'stuck')) return false
        if (!snapshot.tasks.some(task => task.id === item.sessionId && !task.archived && !task.reviewOf)) return false
        if (item.category !== 'decision' && (liveIds.has(item.sessionId) || openLeadIds.has(item.sessionId))) return false
        return true
      })
      return next.length === previous.length ? previous : next
    })
  }, [
    focusedSessionId,
    focusedRoomId,
    activeRoomIds,
    projectInFront,
    snapshot.handoffs,
    snapshot.tasks,
    snapshot.teams,
    snapshot.approvals,
    activeFeedIds,
    openedFeedIds,
    reviewSessionIds,
    roomBySession,
  ])
  const approvalCursor = useRef<string | null>(null)
  const [approvalFocus, setApprovalFocus] = useState<string | null>(null)
  const [approvalTarget, setApprovalTarget] = useState<{ sessionId: string; approvalId: string }>()
  const openApproval = useStableCallback((sessionId: string, approvalId: string, afterSelect?: () => void) => {
    const target = snapshot.approvals.find(approval => approval.id === approvalId && approval.sessionId === sessionId)
    if (openMember(sessionId, target?.id)) {
      if (target) approvalCursor.current = target.id
      return
    }
    choose(sessionId, () => {
      afterSelect?.()
      if (!target) return
      approvalCursor.current = target.id
      setApprovalTarget({ sessionId, approvalId })
      setApprovalFocus(target.id)
      reading.show(sessionId, toolRowId(target))
    })
  })
  const nextApproval = useStableCallback(() => {
    const ordered = snapshot.approvals
      .filter(item => !reviewSessionIds.has(item.sessionId))
      .toSorted((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    if (!ordered.length) return
    const currentIndex = ordered.findIndex(item => item.id === approvalCursor.current)
    const target = ordered[(currentIndex + 1) % ordered.length]!
    approvalCursor.current = target.id
    openApproval(target.sessionId, target.id)
  })
  /**
   * A notification names a session: `arriving` goes there at once. Then it reaches the oldest request there, marked as
   * 下一个 marks it, and says true when nothing is left to do: reached, or the person has gone elsewhere since.
   */
  const openNotified = useStableCallback((id: string, arriving: boolean) => {
    if (!arriving && selectedId !== id) return true
    const target = snapshot.approvals
      .filter(item => item.sessionId === id)
      .toSorted((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0]
    if (arriving && openMember(id, target?.id)) return true
    if (arriving) choose(id)
    if (!target) return false
    approvalCursor.current = target.id
    setApprovalFocus(target.id)
    reading.show(id, toolRowId(target))
    return true
  })
  const openNotification = useStableCallback((entry: NotificationCenterEntry) => {
    markNotificationRead(entry.eventId)
    dismissApprovalToast(entry.eventId)
    if (entry.roomId && !entry.hostId) {
      const approvalId = entry.kind === 'approval' || entry.kind === 'plan-approval' ? entry.targetId : undefined
      const focusMessageId = !approvalId && entry.targetId?.startsWith('rmsg_') ? entry.targetId : undefined
      onRoomSelect(
        entry.roomId,
        entry.sessionId && entry.category === 'decision'
          ? { sessionId: entry.sessionId, ...(approvalId ? { approvalId } : {}) }
          : undefined,
        focusMessageId,
      )
      return
    }
    if (!entry.sessionId) return
    if ((entry.kind === 'approval' || entry.kind === 'plan-approval') && entry.targetId) {
      openApproval(entry.sessionId, entry.targetId)
      return
    }
    openNotified(entry.sessionId, true)
  })
  const focusedApproval = snapshot.approvals.find(item => item.id === approvalFocus)
  const approvalFocusRow = focusedApproval && toolRowId(focusedApproval)
  const approvalFocusSession = focusedApproval?.sessionId
  useEffect(() => {
    if (!approvalFocusRow || current?.summary.id !== approvalFocusSession) return
    const frame = requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.transcript [data-message-id="${CSS.escape(approvalFocusRow)}"]`)
      if (row) {
        row.tabIndex = -1
        row.focus({ preventScroll: true })
        row.setAttribute('data-approval-target', '')
      }
    })
    const timer = setTimeout(() => {
      document.querySelectorAll('[data-approval-target]').forEach(row => row.removeAttribute('data-approval-target'))
      setApprovalFocus(null)
    }, 2500)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [approvalFocusRow, approvalFocusSession, current?.summary.id])
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (shortcutMatches(event, 'next-approval', currentShell() !== null) && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        nextApproval()
      }
    }
    if (!onStage) return undefined
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [nextApproval, onStage])
  // `note`: with a rejection, for a harness that hands it on, what to do instead (see `rejectionNoteFor`).
  const decide = useCallback(
    async (
      approval: Approval,
      decision: 'allow' | 'reject',
      optionId: string | undefined,
      note?: string,
      retry = false,
    ): Promise<boolean | 'elsewhere'> => {
      // True once taken or not known; `elsewhere` when another device's decision was recorded first.
      if (approvalFlights.current.has(approval.id) || (!retry && approvalStatuses.get(approval.id)?.uncertain)) return false
      const requestId = retry
        ? decisions.current.retryId(approval.id, decision, optionId, note)
        : decisions.current.idFor(approval.id, decision, optionId, note)
      if (!requestId) return false
      // False once the choice definitely did not take effect; an unknown outcome keeps its note on the card's retry.
      let taken = true
      let elsewhere = false
      approvalFlights.current.add(approval.id)
      setApprovalBusy(previous => new Map(previous).set(approval.id, optionId ?? (decision === 'allow' ? 'allow_once' : 'reject_once')))
      clearAction(approval.sessionId)
      const body = { decision, requestId, ...(optionId ? { optionId } : {}), ...(note && decision === 'reject' ? { note } : {}) }
      const mark = (status: ApprovalStatus) => {
        setApprovalStatuses(previous => {
          if (Object.keys(status).length === 0 && !previous.has(approval.id)) return previous
          const next = new Map(previous)
          if (Object.keys(status).length > 0) next.set(approval.id, { ...status, sessionId: approval.sessionId })
          else next.delete(approval.id)
          return next
        })
      }
      if (!retry) mark({})
      try {
        await api<unknown>(`approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body })
        decisions.current.settle(approval.id)
        mark({})
        await refresh()
      } catch (cause) {
        // Refusing the retry after a scope change does not tell us whether the first attempt took effect.
        const retryDenied = retry && cause instanceof ApiError && (cause.status === 401 || cause.status === 403)
        if (!retryDenied) decisions.current.settle(approval.id, cause)
        const optionKind = choiceKind(approval, decision, optionId)
        const settled = settledOutcome(cause, { decision, ...(optionKind ? { optionKind } : {}) })
        const unknown = settled === undefined && (retryDenied || isUncertain(cause))
        taken = unknown || settled?.applied === true
        if (settled && !settled.applied && settled.elsewhere) elsewhere = true
        // An unknown outcome stays on the card, which offers to send the same choice again with the same requestId; a
        // reason the card already shows (a confirmation that did not pass) stays too; anything else clears it.
        if (unknown) mark({ uncertain: { decision, optionId, ...(note && decision === 'reject' ? { note } : {}) } })
        else mark({})
        const runKey =
          cause instanceof ApiError && cause.code === 'task-running' ? (activeRunKey(approval.sessionId) ?? 'active') : undefined
        if (settled === undefined) {
          const text = unknown ? '' : inlineError(cause)
          if (text) failAction(approval.sessionId, text, { approvalId: approval.id, runKey })
        } else if (!settled.applied && settled.conflict)
          failAction(approval.sessionId, settled.message, { approvalId: approval.id, runKey })
        else if (!settled.applied) setToast({ text: settled.message, tone: 'ok' })
        await refresh()
      } finally {
        approvalFlights.current.delete(approval.id)
        setApprovalBusy(previous => {
          const next = new Map(previous)
          next.delete(approval.id)
          return next
        })
      }
      return elsewhere ? 'elsewhere' : taken
    },
    [refresh, approvalStatuses],
  )

  const cancelTarget = useStableCallback((id: string) => (current?.summary.id === id ? current.summary : visibleRun(snapshot, id)))
  const cancelSession = useStableCallback(async (id: string, displayedRunId?: string) => {
    // Project detail can be ahead of or behind the list. Stop only the run that was on screen.
    const runId = displayedRunId ?? cancelTarget(id)?.runId
    if (stoppedRuns.current.get(id) === runId && cancelling.has(id) && !cancelUncertain.has(id)) return
    const body = cancels.current.begin(id, runId)
    if (!body) return
    if (runId === undefined) stoppedRuns.current.delete(id)
    else stoppedRuns.current.set(id, runId)
    setCancelling(previous => new Set(previous).add(id))
    setCancelUncertain(previous => without(previous, id))
    clearAction(id)
    const matches = (task: { runId?: string } | undefined) => runId === undefined || task?.runId === undefined || task.runId === runId
    let answer: ReturnType<typeof confirmedCancel>
    try {
      answer = confirmedCancel(await api<unknown>(`tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body }), id, body)
    } catch (cause) {
      if (!cancels.current.settle(id, body, cause)) return
      const latest = cancelTarget(id)
      if (!matches(latest) || (latest && !isActive(latest.status))) return
      // An unknown outcome is said once, in the bar above the input with its 重试; it is not a failure.
      if (isUncertain(cause)) setCancelUncertain(previous => new Set(previous).add(id))
      else {
        failAction(id, errorMessage(cause), { runKey: runId ?? activeRunKey(id) ?? 'active' })
        setCancelling(previous => without(previous, id))
      }
      throw cause
    }
    if (!cancels.current.settle(id, body) || !matches(cancelTarget(id))) return
    if (answer === 'ended' || answer === 'newer') {
      setCancelling(previous => without(previous, id))
      setToast({ text: answer === 'newer' ? COPY.newerTurn : COPY.alreadyEnded, tone: 'ok' })
    }
    await refresh().catch(() => {})
  })

  /** 立即结束: the run that already stops is ended at once. The stop before it goes on waiting for its own answer. */
  const forceSession = async (id: string) => {
    const runId = cancelTarget(id)?.runId
    const body = runId === undefined ? undefined : forcedCancels.current.begin(id, runId)
    if (!body) return
    setForcing(previous => new Set(previous).add(id))
    try {
      confirmedCancel(await api<unknown>(`tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body }), id, body)
      forcedCancels.current.settle(id, body)
      await refresh().catch(() => {})
    } catch (cause) {
      if (forcedCancels.current.settle(id, body, cause) && !isUncertain(cause)) failAction(id, errorMessage(cause))
    } finally {
      setForcing(previous => without(previous, id))
    }
  }

  /** The Harness's own name for a value of one of the open session's options. */
  const valueName = ({ configId, value, account, reseed }: ConfigRequest) => {
    if (reseed) return RECOVERY_COPY.recoverText
    const option = current?.config?.find(item => item.id === configId)
    // A move to another account names the model as that account lists it, and the account.
    const target = account === undefined ? undefined : catalog?.harnesses.find(item => item.id === account)
    const listedBy = target ?? harnessInfo
    const word =
      option?.category === 'thought_level' ? COPY.thinking : option?.category === 'model' ? COPY.model : (option?.name ?? configId)
    // A move to another route names the model the way the menu does: a service's ID, else the Harness's own name for it.
    const choice = option?.category === 'model' ? parseModelChoice(value) : undefined
    const name =
      choice?.kind === 'service'
        ? choice.model
        : choice?.kind === 'own'
          ? (listedBy?.catalogue?.options.find(item => item.category === 'model')?.options.find(item => item.value === choice.value)?.name
            ?? (choice.value || COPY.defaultModel))
          : (option?.options.find(item => item.value === value)?.name
            ?? target?.catalogue?.options.find(item => item.category === 'model')?.options.find(item => item.value === value)?.name
            ?? value)
    return target && target.id !== (summary?.account ?? summary?.harnessId)
      ? `${word} ${name} · ${harnessLabel(target)}`
      : `${word} ${name}`
  }
  const unknownFeedback = (request: ConfigRequest): SessionConfigFeedback => ({
    kind: 'unknown',
    message: COPY.configUnknown,
    configId: request.configId,
    valueName: valueName(request),
    at: request.startedAt,
  })
  // An answer to a change that may take a Harness's process start and its own reply; the Host gives up first.
  const CONFIG_WRITE_TIMEOUT_MS = 150_000

  const beginConfig = (id: string, configId: string, value: string, options?: ConfigOptions) => {
    if (configFlights.current.has(id)) return undefined
    const request = configRequests.current.begin(id, configId, value, options)
    if (request && acceptedStart?.sessionId === id) setAcceptedStart(null)
    return request
  }

  /** `options`: an account move, a native session reseed, or `inPlace` popover feedback routing. */
  const setConfig = async (
    configId: string,
    value: string,
    options?: { account?: string; reseed?: true; inPlace?: InPlaceFeedback },
  ): Promise<boolean> => {
    if (selectedId === null) return false
    const { inPlace, ...configMove } = options ?? {}
    const option = current?.config?.find(item => item.id === configId)
    const permission = option?.category === 'mode'
    const route = current?.summary.modelRoute
    const targetError = sessionTarget ? submission.errorCodeFor(sessionTarget) : undefined
    const routeRefreshNeeded = targetError === 'model-route-changed' || current?.messages.at(-1)?.errorCode === 'model-route-changed'
    const effectiveValue =
      !configMove.account
      && !configMove.reseed
      && option?.category === 'model'
      && route
      && Boolean(runningInfo?.capabilities.models.routeSwitch)
      && !parseModelChoice(value)
      && routeRefreshNeeded
        ? serviceChoice({ providerId: route.providerId, model: resolveRouteServiceModel(catalog, route, option, value) })
        : value
    const request = beginConfig(selectedId, configId, effectiveValue, permission ? { ...configMove, blocksSend: 'permission' } : configMove)
    if (!request) return false
    const ok = await sendConfig(selectedId, request, undefined, inPlace ?? false)
    if (ok && option?.category === 'model' && sessionTarget && targetError === 'model-route-changed') {
      submission.setError('', sessionTarget)
    }
    return ok
  }

  /** Coalesce only model-panel choices. Permission changes, route changes and receipt retries never enter this queue. */
  const pickModelSettings = (pick: ModelPick, level?: ModelPick, account?: string, inPlace: InPlaceFeedback = true) => {
    const id = selectedId
    if (id === null || current?.summary.id !== id || !access.scopes.has('run')) return
    const model = current.config?.find(option => option.category === 'model')
    if (!model || current.summary.modelRoute || (pick.configId === model.id && parseModelChoice(pick.value))) return
    if (account && pick.configId !== model.id) return
    if (current.config?.some(option => option.category === 'mode' && (option.id === pick.configId || option.id === level?.configId))) return
    const scope = modelWrites.current
    if (scope?.authority !== authority) return
    let picks = scope.sessions.get(id)
    if (picks) {
      if (account) return
      picks.choose(pick)
    } else {
      const request = beginConfig(id, pick.configId, pick.value, { blocksSend: 'model', ...(account ? { account } : {}) })
      if (!request) return
      const target = account ? findHarness(catalog, account) : runningInfo
      const effort = current.config?.find(option => option.category === 'thought_level')
      picks = new ModelPicks(
        pick,
        model.id,
        account,
        effort && {
          id: effort.id,
          currentValue: effort.currentValue,
          supported: (name, value) => {
            const known = draftConfig(target, { [model.id]: name })
            if (!known || known.thinkingUnknown) return true
            return known.config.some(option => option.id === effort.id && option.options.some(item => item.value === value))
          },
        },
      )
      scope.sessions.set(id, picks)
      void sendConfig(id, request, picks, inPlace)
    }
    if (level) picks.choose(level)
    const preview = picks.preview()
    setModelPreviews(previous => new Map(previous).set(id, preview))
  }

  /**
   * The Harness lost or refused its own record. Start afresh on this account and model, carrying the Host's text
   * record with the next message the person chooses to send.
   */
  const reseedSession = async () => {
    if (current?.summary.id !== selectedId) return
    const summaryNow = current?.summary
    if (!summaryNow) return
    const option = current.config?.find(item => item.category === 'model')
    await setConfig(option?.id ?? RESEED_CONFIG_ID, option?.currentValue ?? 'reseed', {
      account: summaryNow.account ?? summaryNow.harnessId,
      reseed: true,
    })
  }

  const sendConfig = async (id: string, first: ConfigRequest, picks?: ModelPicks, inPlace: InPlaceFeedback = false): Promise<boolean> => {
    let request = first
    setConfigBusy(previous => new Map(previous).set(id, first.configId))
    setConfigFeedback(previous => {
      const next = new Map(previous)
      next.delete(id)
      return next
    })
    if (!inPlace) clearAction(id)
    let settled!: (maySend: boolean) => void
    const flight = new Promise<boolean>(resolve => {
      settled = resolve
    })
    configFlights.current.set(id, flight)
    let applied = false
    try {
      for (;;) {
        await api<unknown>(`tasks/${encodeURIComponent(id)}/config`, {
          method: 'POST',
          body: {
            ...configBody(request),
            ...(catalog?.features?.configReceipts === true ? { requestId: request.requestId } : {}),
          },
          timeoutMs: CONFIG_WRITE_TIMEOUT_MS,
        })
        configRequests.current.settle(id, request)
        if (request.reseed) clearStop(id, 'harness-session-lost')
        if (!picks) {
          applied = true
          await refresh()
          break
        }
        // Keep one send barrier across all picks. A choice can arrive during the final refresh too.
        let next = picks.next()
        if (!next) {
          await refresh()
          next = picks.next()
        }
        if (modelWrites.current?.sessions.get(id) !== picks) break
        if (!next) {
          applied = true
          break
        }
        const following = configRequests.current.begin(id, next.configId, next.value, { blocksSend: 'model' })
        if (!following) break
        request = following
        setConfigBusy(previous => new Map(previous).set(id, following.configId))
      }
    } catch (cause) {
      configRequests.current.settle(id, request, cause)
      stopSession(id, cause, { from: 'config' })
      // Unknown is not an error: it is said once, in place, with 核对 and 重试同一请求.
      if (configUncertain(cause)) setConfigFeedback(previous => new Map(previous).set(id, unknownFeedback(request)))
      else {
        const text = cause instanceof ApiError && cause.code === 'permission-unverified' ? NOTICE_COPY.configUnverified : inlineError(cause)
        const popoverOpen = typeof inPlace === 'function' ? inPlace() : inPlace
        if (typeof inPlace === 'function' && !popoverOpen) {
          setToast({ text: text || COPY.settingUnchanged, tone: 'error' })
        } else {
          setConfigFeedback(previous =>
            new Map(previous).set(id, { kind: 'failed', message: text || COPY.settingUnchanged, configId: request.configId }),
          )
        }
        if (!inPlace && text && !(cause instanceof ApiError && isSessionStopCode(cause.code))) {
          const runKey = cause instanceof ApiError && cause.code === 'task-running' ? (activeRunKey(id) ?? 'active') : undefined
          failAction(id, text, { runKey })
        }
      }
    } finally {
      if (applied) {
        clearAction(id)
        submission.setError('', `session:${id}`)
      }
      setConfigBusy(previous => {
        const next = new Map(previous)
        next.delete(id)
        return next
      })
      if (configFlights.current.get(id) === flight) configFlights.current.delete(id)
      if (picks && modelWrites.current?.sessions.get(id) === picks) {
        modelWrites.current.sessions.delete(id)
        const cleared = (previous: ReadonlyMap<string, ModelPreview>) => new Map([...previous].filter(([key]) => key !== id))
        // The session on this page still has the values from before these writes. What the Host confirmed stays shown until it is read again.
        const settled = applied ? undefined : picks.settled()
        setModelPreviews(previous => (settled ? new Map(previous).set(id, settled) : cleared(previous)))
        if (!applied) {
          const read = refresh()
          if (settled) void read.then(() => setModelPreviews(previous => (previous.get(id) === settled ? cleared(previous) : previous)))
        }
      }
      const maySend = applied || !request.blocksSend
      if (!maySend) {
        for (const draft of draftsWaitingForFiles.current) {
          if (draft.sessionId === id) draft.settingsFailed = true
        }
      }
      settled(maySend)
    }
    return applied
  }

  /** Clears a settled failure inside a closed popover while leaving unknown outcomes intact for 核对. */
  const clearConfigFeedback = (id: string, configIds?: readonly (string | undefined)[], excludeConfigId?: string) => {
    setConfigFeedback(previous => {
      const row = previous.get(id)
      if (row?.kind !== 'failed') return previous
      if (excludeConfigId !== undefined && row.configId === excludeConfigId) return previous
      if (configIds && !feedbackFor(row, configIds)) return previous
      const next = new Map(previous)
      next.delete(id)
      return next
    })
  }

  /** 重试同一请求: the same identity and content; the Host answers from its receipt and never sends an unknown change again. */
  const retryConfig = async () => {
    if (selectedId === null) return
    const id = selectedId,
      request = configRequests.current.get(id)
    if (!request?.unknown || configFlights.current.has(id)) return
    await sendConfig(id, request)
  }

  const settleShown = (id: string, request: ConfigRequest, state: string | undefined, config: readonly SessionConfigOption[]) => {
    if (!configRequests.current.reconcile(id, request, config, state)) return false
    if (request.reseed && state === 'applied') clearStop(id, 'harness-session-lost')
    setConfigFeedback(previous => {
      const updated = new Map(previous)
      if (state === 'failed')
        updated.set(id, {
          kind: 'failed',
          message: COPY.settingNotApplied(valueName(request)),
          configId: request.configId,
        })
      else updated.delete(id)
      return updated
    })
    return true
  }

  /**
   * 核对: the Host settles the change from the Agent's own reading (`…/check`); an older Host only answers its receipt,
   * and without receipts only a read-back of the asked value settles it.
   */
  const refreshConfig = async () => {
    if (selectedId === null) return
    const id = selectedId,
      request = configRequests.current.get(id)
    const mark = (checking: boolean, abandonable?: boolean) =>
      setConfigFeedback(previous => {
        const row = previous.get(id)
        return row?.kind === 'unknown'
          ? new Map(previous).set(id, { ...row, checking, ...(abandonable ? { abandonable: true } : {}) })
          : previous
      })
    let stuck = false
    mark(true)
    try {
      const path = request ? `tasks/${encodeURIComponent(id)}/config-requests/${request.requestId}` : undefined
      const receipt =
        request && path && catalog?.features?.configCheck === true
          ? await api<{ state: string; reason?: string }>(`${path}/check`, {
              method: 'POST',
              body: configBody(request),
              timeoutMs: CONFIG_WRITE_TIMEOUT_MS,
            })
          : request && path && catalog?.features?.configReceipts === true
            ? await api<{ state: string; reason?: string }>(path)
            : undefined
      // Only its options are read, and every page of a session carries them.
      const next = await api<TaskDetail>(`tasks/${encodeURIComponent(id)}?history=tail`)
      if (!request) setConfigFeedback(previous => (previous.has(id) ? new Map([...previous].filter(([key]) => key !== id)) : previous))
      else if (!settleShown(id, request, receipt?.state, next.config ?? [])) {
        // A turn that is running ends on its own; anything else may never settle, so the person may set it down.
        stuck = receipt?.reason !== 'running'
        // Still unknown is not a failure: no red.
        setToast({ text: checkReasonText(receipt?.reason, harnessInfo?.capabilities.display.label ?? 'Harness'), tone: 'ok' })
      }
      await refresh()
    } catch (cause) {
      stuck = true
      setToast({ text: errorMessage(cause), tone: 'error' })
    } finally {
      mark(false, stuck)
    }
  }

  /**
   * 放弃这次结果: only on this page. The Host keeps its receipt unknown and never sends it again; the page lets the person
   * choose anew from what the Agent reports now, with a new requestId.
   */
  const abandonConfig = () => {
    if (selectedId === null) return
    const id = selectedId,
      request = configRequests.current.get(id)
    if (!request || configFlights.current.has(id)) return
    configRequests.current.abandon(id, request)
    setConfigFeedback(previous => {
      const next = new Map(previous)
      next.delete(id)
      return next
    })
    void refresh()
  }

  // A local action says nothing when it works: the row moving or folding away is the feedback. Failures are toasts.
  const patchTask = useStableCallback(async (task: TaskSummary, patch: SessionPatch) => {
    try {
      await api<unknown>(`tasks/${encodeURIComponent(task.id)}`, { method: 'PATCH', body: patch })
      await refresh()
      return true
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
      return false
    }
  })
  /**
   * 重命名 in the sidebar's row: a plain request, no requestId and nothing kept pending. A refusal or no answer is said
   * once and the list is read again, so the row shows the title the Host has.
   */
  const renameTask = useStableCallback(async (task: TaskSummary, title: string) => {
    const done = await patchTask(task, { title })
    if (!done) void refresh()
    return done
  })
  const [archivedLast, setArchivedLast] = useState<TaskSummary | null>(null)
  const undoArchive = useStableCallback(() => {
    if (archivedLast) void patchTask(archivedLast, { archived: false })
    setArchivedLast(null)
  })
  const forgetArchive = useStableCallback(() => {
    setArchivedLast(null)
  })
  const exportTask = useStableCallback(async (task: TaskSummary) => {
    try {
      // The open session's newest pages, or the whole of it from the Host when older turns were not read.
      const data =
        task.id === current?.summary.id
          ? await wholeDetail(api, harness.liveDetail.freshest(current))
          : await api<TaskDetail>(`tasks/${encodeURIComponent(task.id)}`)
      await saveText(
        exportFileName(data.summary.title),
        transcriptMarkdown(data, { harness: runningHarness(catalog, data.summary)?.capabilities.display.label }),
      )
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })
  const manageable = catalog !== undefined
  /** 标签… and 优先级, where the Host groups sessions and this device may change them: the session menu and the board's cards. */
  const boardMarks = useCallback(
    (task: TaskSummary): BoardMarkActions | undefined =>
      task.board && manageable && access.scopes.has('run')
        ? {
            setPriority: priority => {
              void patchTask(task, { priority: priority ?? 'mid' })
            },
            editTags: () => {
              setTagging(task)
            },
          }
        : undefined,
    [manageable, access, patchTask],
  )
  const copyTask = useStableCallback(async (task: TaskSummary) => {
    try {
      // The open session's newest pages, or the whole of it from the Host when older turns were not read.
      const data =
        task.id === current?.summary.id
          ? await wholeDetail(api, harness.liveDetail.freshest(current))
          : await api<TaskDetail>(`tasks/${encodeURIComponent(task.id)}`)
      await writeClipboard(transcriptMarkdown(data))
      setToast({
        get text() {
          return COPY.copied
        },
        tone: 'ok',
      })
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })
  const saveSessionProject = useStableCallback(async (task: TaskSummary) => {
    try {
      const result = await shellFolders(api)!.saveSessionFolder!(task.id)
      if (result.status === 'added') {
        await refresh()
        setToast(result.refused.length ? { text: COPY.saveFolderFailed, tone: 'error' } : { text: COPY.savedAsProject, tone: 'ok' })
      } else if (result.status === 'busy')
        setToast({
          get text() {
            return COPY.dialogBusy
          },
          tone: 'error',
        })
      else if (result.status === 'failed')
        setToast({
          get text() {
            return COPY.saveFolderSync
          },
          tone: 'error',
        })
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })
  /** 加入待办… or 移出待办, for a Code session where the Host keeps 待办 and this device may change them. */
  const itemActions = useStableCallback((task: TaskSummary) => {
    if (!catalog?.features?.workItems || !access.scopes.has('run') || !codeSession(task)) return undefined
    const item = itemOfSession(snapshot, task.id)
    return item
      ? {
          leave: () => {
            void leaveItem(api, { refresh, setToast }, item.id, task.id)
          },
        }
      : {
          join: () => {
            askJoinItem(api, task.id)
          },
        }
  })
  const pinTask = useStableCallback((task: TaskSummary) => {
    void patchTask(task, { pinned: !task.pinned })
  })
  const archiveTask = useStableCallback((task: TaskSummary) => {
    void patchTask(task, { archived: !task.archived }).then(done => {
      if (done) setArchivedLast(task.archived ? null : task)
    })
  })
  const rowActions = useStableCallback((task: TaskSummary, isClearing?: boolean): SessionActions => ({
    unread: () => {
      setSeen(previous => markUnread(previous, task.id))
      onMarkUnread(task.id)
    },
    copy: () => {
      void copyTask(task)
    },
    rename: () => {
      setRenaming(task)
    },
    marks: boardMarks(task),
    item: itemActions(task),
    pin: () => pinTask(task),
    export: () => {
      void exportTask(task)
    },
    ...(!isPersonalChat(snapshot, task) ? { archive: () => archiveTask(task), remove: () => setDeleting(task) } : {}),
    ...(task.worktree
    && !task.worktree.removed
    && catalog?.features?.worktreeLifecycle
    && access.scopes.has('run')
    && access.device?.dataScope !== 'work'
      ? {
          removeWorktree: () => {
            setRemovingWorktree(task)
          },
        }
      : {}),
    ...(isClearing !== undefined
      ? {
          clear: () => {
            armClear(!isClearing)
          },
          clearing: isClearing,
        }
      : {}),
    ...(access.local
    && access.admin
    && shellFolders(api)?.saveSessionFolder
    && task.sessionFolder
    && catalog
    && !projectOf(task, catalog.workspaces)
      ? {
          saveProject: () => {
            void saveSessionProject(task)
          },
        }
      : {}),
  }))
  // Hover shortcuts render with the new snapshot, before stable action callbacks commit.
  // A read-only device still has a catalog and can copy or export its visible sessions.
  const menuAccess = !manageable ? 'legacy' : access.scopes.has('run') ? 'run' : 'view'
  const rowMenu = useCallback(
    (task: TaskSummary, isClearing?: boolean): MenuSection[] => sessionMenuSections(task, rowActions(task, isClearing), menuAccess),
    [rowActions, menuAccess],
  )

  const selectedClearing = clearable ? clearing : undefined
  const sessionMenu = useCallback(
    (task: TaskSummary) => rowMenu(task, task.id === selectedId ? selectedClearing : undefined),
    [rowMenu, selectedId, selectedClearing],
  )

  // Creator sessions use a dedicated Host folder and do not depend on the ordinary default folder.
  const launchChoice = creating ? { ...choice, workspaceId: undefined } : choice
  const selectedRepositories = submission.worktree?.from === 'selected-head' ? submission.worktree.folderIds : undefined
  const block = selectedId === null ? startBlock(snapshot, launchChoice, selectedRepositories) : null
  const chosenHarness = selectedId === null ? catalog?.harnesses.find(item => item.id === choice.harnessId) : undefined
  const chosenScopeCaption =
    creating || choice.mode === 'chat'
      ? undefined
      : projectScopeCaption(
          catalog?.workspaces.find(project => project.id === choice.workspaceId),
          chosenHarness,
          selectedRepositories,
        )
  const startsL3 = !access.legacy && chosenHarness !== undefined && chosenHarness.level === 'L3'
  const stopCode: SessionStopCode | undefined =
    selectedId === null ? undefined : summary?.permissionDrift || current?.permission?.drift ? 'permission-drift' : stopped.get(selectedId)
  const refusedInput = selectedId === null ? undefined : refused.get(selectedId)
  const stopText =
    stopCode === 'permission-unverified' && refusedInput?.from === 'config'
      ? NOTICE_COPY.configUnverified
      : stopCode && SESSION_STOP_LABEL[stopCode]
  // A plain Code draft belongs to the editor. When a decision arrives, read the current text in
  // that same render so Enter cannot consume text typed before the question or approval appeared.
  const personalOwner = topicOwner(summary)
  const watchingText = stopCode !== undefined || approvals.length > 0 || !!toolQuestions.length || personalOwner !== undefined
  const draftWritten = useDraftSelect(draftStore, text => watchingText && written(text))
  const stopRetry =
    stopCode === undefined || stopLocksInput(stopCode)
      ? undefined
      : retryOfRefused(refusedInput, { draft: draftWritten ? draftStore.get() : '', attachments: attachmentDraft.items.length })
  const resend = async (prompt: string, teamRequest?: true, sendAt?: string) => {
    if (selectedId === null || !(await settingsLanded(selectedId))) return
    clearAction(selectedId)
    clearUnverified(selectedId)
    await submission.send({ prompt, ...(teamRequest ? { teamRequest } : {}), ...(sendAt ? { sendAt } : {}) }, sendAt ? 'queue' : undefined)
  }
  /** One of the Harness's own commands a button stands for, as the person's message; what is being written stays. */
  const sendCommand = async (command: string) => {
    if (selectedId === null || !(await settingsLanded(selectedId))) return
    clearUnverified(selectedId)
    await submission.send({ prompt: command }, active ? (canSteerDraft(command, false) ? 'steer' : 'queue') : undefined)
  }
  /**
   * Asks to stop one piece of background work. Its ID names the request: pressed again after no answer, the same one is
   * asked again. Settles with whether the Host took it.
   */
  const stopBackground = async (workId: string): Promise<boolean> => {
    if (selectedId === null) return false
    try {
      await api(`tasks/${encodeURIComponent(selectedId)}/stop-background`, { method: 'POST', body: { workId } })
      return true
    } catch (cause) {
      setToast({ text: errorMessage(cause), tone: 'error' })
      return false
    }
  }
  const warmed = useRef(new Map<string, number>())
  /** Lets the Harness of a session at rest start while the person writes. Nobody waits for it, and nothing says how it went. */
  const warmSession = () => {
    if (!summary || active || gate.kind !== 'open' || sessionBlock !== undefined || harnessInfo?.level !== 'L3') return
    if (!catalog?.features?.sessionWarm || summary.archived) return
    if (Date.now() - (warmed.current.get(summary.id) ?? 0) < WARM_EVERY_MS) return
    warmed.current.set(summary.id, Date.now())
    void api(`tasks/${encodeURIComponent(summary.id)}/warm`, { method: 'POST', body: {} }).catch(() => undefined)
  }
  const retryStopped = () => {
    if (stopRetry?.kind === 'draft') void sendDraft()
    else if (stopRetry?.kind === 'prompt') void resend(stopRetry.prompt, stopRetry.teamRequest)
  }
  const homeCode = selectedId === null ? undefined : homeRefused.get(selectedId)
  /** A short state above an Agent chat's input: the reason behind its hover, and 重试 for what was refused. */
  const homeStop = homeCode ? { reason: describeFailure(409, homeCode) } : undefined
  const retryHome = () => {
    if (selectedId === null) return
    const again = retryOfRefused(refusedInput, { draft: draftStore.get(), attachments: attachmentDraft.items.length })
    clearHomeRefused(selectedId)
    if (again?.kind === 'draft') void sendDraft()
    else if (again?.kind === 'prompt') void resend(again.prompt, again.teamRequest)
  }
  // Rebuilt as text into another session: this one stays to read, and links there.
  const rebuiltInto = summary ? rebuiltFrom(snapshot.tasks, summary.id) : undefined
  const gate =
    rebuiltInto !== undefined
      ? { kind: 'read-only' as const, text: COPY.rebuiltReadOnly }
      : selectedId === null
        ? access.legacy || access.scopes.has('run')
          ? { kind: 'open' as const }
          : { kind: 'read-only' as const, text: COPY.runDenied }
        : personalOwner && summary && !isPersonalChat(snapshot, summary)
          ? { kind: 'read-only' as const, text: COPY.previousChat }
          : composerGate({
              summary,
              permission: current?.permission,
              access,
              stopped: stopCode !== undefined && stopLocksInput(stopCode),
            })
  const sessionBlock =
    selectedId === null
      ? undefined
      : summary?.worktree?.removed
        ? COPY.removedWorktree
        : workspaceChanged.has(selectedId)
          ? COPY.chooseProject
          : harnessInfo?.status === 'unavailable'
            ? harnessInfo.statusMessage || COPY.harnessUnavailable(harnessLabel(harnessInfo))
            : !catalog && snapshot.execution?.ready === false
              ? COPY.modelUnavailable
              : undefined
  useEffect(() => {
    setApprovalTarget(target => (target?.sessionId === selectedId ? target : undefined))
  }, [selectedId])
  const approvalIndex =
    approvalTarget?.sessionId === selectedId
      ? Math.max(
          0,
          approvals.findIndex(item => item.id === approvalTarget?.approvalId),
        )
      : 0
  const selectApproval = (approvalId: string) => {
    if (selectedId && approvals.some(approval => approval.id === approvalId)) setApprovalTarget({ sessionId: selectedId, approvalId })
  }
  const setApprovalIndex = (index: number) => {
    const approval = approvals[index]
    if (approval) selectApproval(approval.id)
  }
  const shownApproval = approvals[approvalIndex]
  const earlierDraft = useEarlierDraft(
    useMemo(
      () => (inputTarget === 'new' ? [] : [...approvals.map(item => item.id), ...toolQuestions.map(item => item.id)]),
      [approvals, toolQuestions, inputTarget],
    ),
    draftWritten,
  )
  // A rejection carries a note only from the mode the person opens on the approval; the input's draft is never one.
  const mayType =
    inputId !== null
    && gate.kind === 'open'
    && sessionBlock === undefined
    && submission.pending === null
    && !(shownApproval && approvalStatuses.get(shownApproval.id)?.uncertain)
  const rejection = useRejectionNote({
    selectedId,
    approval: shownApproval,
    waiting: approvals.map(item => item.id),
    mayType,
    harnessTakesNote: harnessInfo?.capabilities.permission.rejectionNote === true,
    decide: (approval, optionId, note) => decide(approval, 'reject', optionId, note),
    rejectOption: approval => {
      const gated = gateFor(approval)
      const reject =
        gated.options.find(option => option.kind === 'reject_once') ?? gated.options.find(option => !option.kind.startsWith('allow'))
      return gated.explicit ? reject?.id : undefined
    },
  })
  const onDecide = useStableCallback(
    (approval: Approval, decision: 'allow' | 'reject', optionId: string | undefined, again?: { note?: string }) => {
      const uncertain = approvalStatuses.get(approval.id)?.uncertain
      if (again !== undefined) {
        if (
          !uncertain
          || uncertain.decision !== decision
          || uncertain.optionId !== optionId
          || uncertain.note !== again.note
          || !canRetryApproval(uncertain)
          || !retryApprovalOption(gateFor(approval), uncertain)
        )
          return
      } else if (uncertain) return
      if (decision === 'reject' && again === undefined) rejection.reject(approval, optionId)
      else {
        rejection.decidedHere(approval.id)
        void decide(approval, decision, optionId, again?.note, again !== undefined)
      }
    },
  )
  const canTrustPluginTool = access.local && access.admin && catalog?.features?.pluginToolTrust === true
  const trustPluginTool = useStableCallback(async (approval: Approval, trust: 'session' | 'auto'): Promise<boolean> => {
    if (!canTrustPluginTool || !approval.plugin || approvalFlights.current.has(approval.id)) return false
    const gated = gateFor(approval)
    const allowOnce =
      gated.options.find(option => option.kind === 'allow_once') ?? gated.options.find(option => option.kind.startsWith('allow'))
    if (!allowOnce) return false
    approvalFlights.current.add(approval.id)
    setApprovalBusy(previous => new Map(previous).set(approval.id, `trust:${trust}`))
    clearAction(approval.sessionId)
    let saved = false
    try {
      await withConfirmation(confirmation =>
        api(`plugins/${encodeURIComponent(approval.plugin!.id)}/tool-trust`, {
          method: 'PUT',
          body: { toolName: approval.toolName, trust },
          ...(confirmation ? { confirmation } : {}),
        }),
      )
      saved = true
    } catch (cause) {
      if (!(cause instanceof ClientError && cause.handled)) {
        const text = inlineError(cause)
        if (text) failAction(approval.sessionId, text, { approvalId: approval.id })
      }
      return false
    } finally {
      approvalFlights.current.delete(approval.id)
      setApprovalBusy(previous => {
        const next = new Map(previous)
        next.delete(approval.id)
        return next
      })
    }
    if (!saved) return false
    const decided = await decide(approval, 'allow', gated.explicit ? allowOnce.id : undefined)
    if (decided === true) {
      const label = approval.tool?.toolTitle ?? approval.toolName
      setToast({
        text: trust === 'auto' ? COPY.pluginToolTrustAuto(label) : COPY.pluginToolTrustSession(label),
        tone: 'ok',
      })
    }
    return decided === true
  })
  const statuses = approvalStatuses
  const rejectionNote = rejection.note
  // Developing the running copy affects the current workspace, regardless of the selected Harness.
  const codeRootChoice =
    selectedId === null && choice.mode !== 'chat'
      ? codeRootWorkspace(catalog?.workspaces, { id: choice.workspaceId ?? 'default' })
      : undefined
  const currentModel = sessionModel(summary)
  const mode = selectedId === null ? choice.mode : (summary?.mode ?? 'agent')
  const phase = current?.activity?.phase
  const cancelState =
    selectedId !== null && cancelUncertain.has(selectedId)
      ? 'uncertain'
      : selectedId !== null && (cancelling.has(selectedId) || phase === 'cancelling')
        ? 'cancelling'
        : 'idle'
  const runName = selectedId + ':' + (summary?.runId ?? '')
  const mayForce = catalog?.features?.forceStop === true && active && cancelState !== 'idle' && summary?.runId !== undefined
  const stopWaited = useStopWait(mayForce ? runName : undefined)
  const run: RunState | undefined =
    selectedId !== null && active
      ? {
          id: runName,
          cancel: cancelState,
          ...(stopWaited ? { force: { busy: forcing.has(selectedId), onForce: () => void forceSession(selectedId) } } : {}),
          onCancel: () => {
            if (selectedId !== null) void cancelSession(selectedId).catch(() => {})
          },
        }
      : undefined
  const providerName = useCallback((id: string) => findProvider(catalog, id)?.name, [catalog])
  // Resending the latest turn is the same as typing its prompt again: only where this device may send now.
  // The session whose message for a later time is on its way: the row it was pressed on keeps its buttons until the
  // queue shows it.
  const [laterFor, setLaterFor] = useState<string | null>(null)
  const askingLater = laterFor !== null && laterFor === selectedId
  const mayResend =
    selectedId !== null
    && !active
    && gate.kind === 'open'
    && sessionBlock === undefined
    && (askingLater || (submission.pending === null && !submission.sending))
  const resendLatest = useStableCallback((prompt: string, teamRequest?: true) => {
    void resend(prompt, teamRequest)
  })
  const resendLater = useStableCallback((prompt: string, sendAt: string) => {
    const id = selectedId
    setLaterFor(id)
    void resend(prompt, undefined, sendAt).finally(() => setLaterFor(current => (current === id ? null : current)))
  })
  const takesLater = catalog?.features?.sendLater === true && !current?.queue?.some(item => item.sendAt !== undefined)
  // The same object while nothing changes, so the transcript is not drawn again for another render of the shell.
  const retry = useMemo(
    () =>
      mayResend ? { onResend: resendLatest, ...(takesLater ? { later: { busy: askingLater, onSend: resendLater } } : {}) } : undefined,
    [mayResend, resendLatest, takesLater, askingLater, resendLater],
  )
  const retryFromWorkbench = (detail: TaskDetail) => {
    const user = detail.messages.findLast(opensTurn)
    const failure = detail.messages.findLast(message => message.role === 'system' && message.state === 'failed')
    if (!user?.text || user.ownTurn || failureAction(failure?.errorCode) !== 'retry') return
    if ((detail.summary.runEnd?.unknownResultCount ?? 0) > 0) return
    const { id, runId, updatedAt } = detail.summary
    // Selecting still passes the unsaved-editor and draft guards; the one sender acts only after its target arrives.
    choose(id, () =>
      setQueuedRetry({ id, ...(runId ? { runId } : {}), updatedAt, prompt: user.text, ...(user.teamRequest ? { teamRequest: true } : {}) }),
    )
  }
  useEffect(() => {
    if (!queuedRetry || consumedRetry.current === queuedRetry || inputId !== queuedRetry.id || current?.summary.id !== queuedRetry.id)
      return
    consumedRetry.current = queuedRetry
    setQueuedRetry(null)
    const task = current.summary
    if (
      !retry
      || harness.connection !== 'connected'
      || task.runId !== queuedRetry.runId
      || task.updatedAt !== queuedRetry.updatedAt
      || (task.status !== 'failed' && task.runOutcome !== 'failed')
      || (task.runEnd?.unknownResultCount ?? 0) > 0
    ) {
      setToast({
        get text() {
          return COPY.sessionChanged
        },
        tone: 'error',
      })
      return
    }
    void resend(queuedRetry.prompt, queuedRetry.teamRequest)
  }, [queuedRetry, inputId, current, retry, harness.connection])
  const askedQuestion = toolQuestions[0]?.state === 'answering' ? undefined : toolQuestions[0]
  const startWords = mode === 'chat' ? COPY.ask : COPY.prompt
  // A topic of a conversation in 我的 Agent says whom the message goes to.
  const topicName = selectedId !== null && summary ? sessionAgent(snapshot, summary)?.name : undefined
  const startingTurnSend = submission.sending && submission.pending !== null && !submission.pending.steer && !submission.pending.queue
  const placeholder =
    submission.pending !== null && !submission.sending
      ? COPY.pending
      : gate.kind === 'stopped'
        ? COPY.noInput
        : askedQuestion && !askedQuestion.canDecline && gate.kind === 'open'
          ? askedQuestion.dispatch
            ? COPY.dispatchHint
            : COPY.answer
          : selectedId === null
            ? startWords
            : active && !startingTurnSend
              ? catalog?.features?.queue
                ? COPY.steerOrQueue
                : COPY.writeNow
              : topicName
                ? COPY.messageTopic(topicName)
                : startWords

  /**
   * Reads a session ahead of its opening, as a pointer rests on its row: only one this device may read here (a private
   * session only with the full data scope), while connected, and never the open one. `null` stops the read. Which of its
   * paths are files is asked only once the row is pressed: the Host records each file it tells a device about, and a
   * pointer passing down the list opens nothing.
   */
  const prefetchSession = useStableCallback((id: string | null, pressed = false) => {
    const task = id === null ? undefined : snapshot.tasks.find(item => item.id === id)
    const reader = {
      privateVisible,
      view: access.legacy || access.scopes.has('view'),
      connected: harness.connection === 'connected',
      selectedId,
    }
    const ahead = mayReadAhead(task, reader) ? task.id : null
    // Let the session's transcript finish before firing speculative git/diff reads so sweeping across rows never
    // starves the critical-path detail fetch.
    if (ahead !== null && pressed && readsTurnChanges && harness.hasWarmDetail(ahead)) prewarmTurnChanges(api, ahead, false)
    harness.prefetch(
      ahead,
      readsFiles || readsTurnChanges
        ? detail => {
            if (readsFiles) prewarmSessionMedia(api, detail)
            if (readsTurnChanges) prewarmTurnChanges(api, detail.summary.id, !pressed)
          }
        : undefined,
    )
    if (pressed && ahead !== null && readsFiles)
      void harness.aheadDetail(ahead).then(detail => detail && prewarmFileReferences(api, detail))
  })

  const startText = () => (inputId === null ? draftStore.get() : sessionDrafts.current.peek(NEW_SESSION_DRAFT, privateVisible))
  const canSwitchDraft = () => {
    const text = startText()
    return (
      !board
      && (access.legacy || (access.scopes.has('view') && access.scopes.has('run')))
      && draftDevice.current === snapshot.device.id
      && !creator
      && !teamMode
      && submission.canSwitchStart()
      && !preparingTargetsRef.current.has('new')
      && !newAttachments.preparing
      && !newAttachments.items.length
      && !newMentions.some(ref => hasFileMention(text, ref))
      && !holdsExcerpt(text)
      && !refersToConversation(text)
      && (!text || (choice.workspaceId !== 'default' && !!catalog?.workspaces.some(item => item.id === choice.workspaceId)))
    )
  }
  const switchProjectDraft = (workspaceId: string) => {
    if (
      !canSwitchDraft()
      || !catalog?.workspaces.some(item => item.id === workspaceId && !item.unavailable)
      || readPendingMap(`latch.pending.${origin}.${snapshot.device.id}`).has('new')
    )
      return false
    const current = choice.workspaceId ?? 'default'
    const restored = sessionDrafts.current.switchProject(current, workspaceId, startText())
    if (restored === false) return false
    newQuotes.current.clear()
    submission.switchStart(current, workspaceId, sessionDrafts.current.parkedProjects())
    // The active composer still reports the previous choice until React commits. The swap already stored the new one.
    if (inputId === null) {
      swappingStart.current = true
      try {
        restoringDraft.current = undefined
        submission.setDraft(restored)
      } finally {
        swappingStart.current = false
      }
    }
    // A fresh editor also clears Undo when the two projects happen to have identical text.
    setStartRevision(previous => previous + 1)
    return true
  }
  const localizeTurnWaitError = (text: string, code: string | undefined): string =>
    code === FILE_REFS_AFTER_TURN_CODE ? COPY.fileRefsAfterTurn : code === ATTACHMENTS_AFTER_TURN_CODE ? COPY.attachmentsAfterTurn : text
  const rawSessionError = sessionTarget ? submission.errorFor(sessionTarget) : ''
  const rawSessionErrorCode = sessionTarget ? submission.errorCodeFor(sessionTarget) : undefined
  const localizedSubmission = useMemo(() => {
    void locale
    const currentCode = submission.errorCode
    const currentText = localizeTurnWaitError(submission.error, currentCode)
    return currentText === submission.error ? submission : { ...submission, error: currentText }
  }, [submission, locale])
  const sessionPending = sessionTarget ? submission.pendingFor(sessionTarget) : null
  const sessionSending = sessionTarget ? submission.sendingFor(sessionTarget) : false
  const sessionPreparing = sessionTarget ? preparingTargets.has(sessionTarget) : false
  const sessionOutgoing = sessionTarget ? submission.sendingMessageForTarget(sessionTarget, selectedId) : null

  return {
    parkInputDraft: () => {
      const hidden = inputId !== null && (summary === undefined || privateSession(summary) || privateDraftId.current === inputId)
      if (hidden && !privateVisible) {
        sessionDrafts.current.remove(inputId!)
        return true
      }
      const draft = draftStore.get()
      const text = isInFlightDraftForKey(inputKey, draft) ? '' : draft
      if (parkDraft(inputKey, text, hidden || inputKey === PLUGIN_CREATION_DRAFT)) return true
      setToast({
        get text() {
          return COPY.draftLimit
        },
        tone: 'error',
      })
      return false
    },
    inputId,
    inputTarget,
    creator,
    creatorAvailable,
    creatorBlocked,
    creatorBlockedReason,
    referenceModeBlock,
    draftReferenceTarget,
    chooseCreator,
    teamMode,
    chooseTeamMode,
    sessionInput: {
      /** While the new-session input has the text, what waits as the open session's own draft. */
      storedDraft: inputTarget === 'new' ? sessionDrafts.current.peek(selectedId ?? NEW_SESSION_DRAFT, privateVisible) : '',
      attachments: sessionAttachments,
      pending: sessionPending,
      sending: sessionSending,
      preparingSend: sessionPreparing,
      abandoning: sessionPending !== null && abandoningIds.has(sessionPending.requestId),
      pendingReason: submission.reasonFor(sessionPending?.requestId),
      sendingElsewhere: submission.isSendingElsewhere(sessionPending?.requestId),
      error: localizeTurnWaitError(rawSessionError, rawSessionErrorCode),
      errorCode: rawSessionErrorCode,
      sendingMessage: sessionOutgoing,
      sendingView: sendingMessageFor(snapshot, sessionOutgoing, selectedId, current),
    },
    startingChoice,
    startRevision,
    canSwitchDraft,
    switchProjectDraft,
    hasStartDraft: () =>
      Boolean(
        (inputId === null ? draftStore.get() : sessionDrafts.current.peek(newDraftKey, privateVisible))
        || newAttachments.items.length
        || newAttachments.preparing
        || submission.fork
        || creator
        || homePending
        || homeSending
        || homePreparing,
      ),
    homeComposerState: {
      startingChoice: undefined,
      selectedId: null,
      sendingView: sendingMessageFor(snapshot, submission.sendingMessageForTarget(homeTarget, null), null, null),
      current: null,
      summary: undefined,
      active: false,
      steer: false,
      clearable: false,
      run: undefined,
      rejectionNote: undefined,
      harnessInfo: undefined,
      runningInfo: undefined,
      currentModel: undefined,
      effectiveModel: undefined,
      approvals: [],
      block: startBlock(snapshot, launchChoice, selectedRepositories),
      chosenHarness: draftHarness,
      chosenScopeCaption:
        creating || choice.mode === 'chat'
          ? undefined
          : projectScopeCaption(
              catalog?.workspaces.find(item => item.id === choice.workspaceId),
              draftHarness,
              selectedRepositories,
            ),
      codeRootChoice:
        creating || choice.mode === 'chat' ? undefined : codeRootWorkspace(catalog?.workspaces, { id: choice.workspaceId ?? 'default' }),
      gate:
        access.legacy || access.scopes.has('run')
          ? { kind: 'open' as const }
          : { kind: 'read-only' as const, text: COPY.runDenied, reason: undefined },
      sessionBlock: undefined,
      pendingQueued: null,
      placeholder:
        homePending !== null && !homeSending ? COPY.pending : creating ? COPY.prompt : choice.mode === 'chat' ? COPY.ask : COPY.prompt,
      newChoicesLocked:
        homePending !== null || homeSending || homePreparing || newAttachments.preparing || !(access.legacy || access.scopes.has('run')),
    },
    privateVisible,
    // The roster needs one bit, never a private excerpt or a second subscription to the editor.
    hasSessionDraft: (id: string) =>
      privateVisible
      && access.scopes.has('run')
      && draftDevice.current === snapshot.device.id
      && !preparingTargets.has(`session:${id}`)
      && !submission.isTargetBusy(`session:${id}`)
      && (id === inputId ? written(draftStore.get()) : written(initialDrafts.peek(id, true))),
    sessionDrafts,
    draftSessionId,
    draftDevice,
    privateDraftId,
    current,
    summary,
    composerRef,
    renaming,
    setRenaming,
    tagging,
    setTagging,
    boardMarks,
    deleting,
    setDeleting,
    markDeletingSession,
    markSessionDeleted,
    removingWorktree,
    setRemovingWorktree,
    toast,
    setToast,
    actionError,
    setActionError,
    approvalBusy,
    setApprovalBusy,
    approvalStatuses,
    setApprovalStatuses,
    approvalIndex,
    setApprovalIndex,
    selectApproval,
    approvalFlights,
    cancelling,
    setCancelling,
    cancelUncertain,
    setCancelUncertain,
    stopping,
    configBusy,
    modelPreviews,
    pickModelSettings,
    setConfigBusy,
    configRequests,
    configFeedback,
    setConfigFeedback,
    clearConfigFeedback,
    recoveryProjects,
    setRecoveryProjects,
    workspaceChanged,
    setWorkspaceChanged,
    stopped,
    setStopped,
    decisions,
    cancels,
    catalog,
    shell,
    host,
    scopesKey,
    access,
    owner,
    canQueue,
    steer,
    canSteerDraft,
    gateFor,
    canRetryApproval,
    checkApproval,
    approvals,
    active,
    harnessInfo,
    runningInfo,
    harnessName,
    reading,
    prefetchSession,
    stopSession,
    submission: localizedSubmission,
    choice,
    attachmentDraft,
    fileMentions,
    setFileMentions,
    seedEdit,
    quoteSnapshots,
    mentionScope,
    setSubmissionDraft,
    receiveStartDraft,
    mentionChoice,
    sendDraft,
    sendCommand,
    stopBackground,
    warmSession,
    preparingSend,
    sendSplitDraft,
    retryDraft,
    abandonPending,
    abandoning,
    pendingQueued,
    askProject,
    projectAsk: {
      request: projectRequest,
      notice: projectNotice,
      clearNotice: () => {
        setProjectNotice(undefined)
      },
    },
    sendingView,
    seenKey,
    seen,
    setSeen,
    unread,
    choose,
    failAction,
    clearAction,
    openBlocking,
    stopBlocking,
    reveal,
    jumpToLatest,
    newMark,
    openApproval,
    previousApprovals,
    approvalToast,
    attentionQueueCount: attentionQueue.length,
    setApprovalToast,
    dismissApprovalToast,
    notificationCenter,
    /** What the window's title names, and whether it marks finished work. */
    windowFront: inFront ? summary : undefined,
    hasUnreadReady,
    notificationLedger,
    updateNotificationLedger,
    markNotificationRead,
    dismissNotification,
    markAllNotificationsRead,
    readAllChats,
    clearReadNotifications,
    openNotification,
    approvalCursor,
    approvalFocus,
    setApprovalFocus,
    nextApproval,
    openNotified,
    archivedLast,
    undoArchive,
    forgetArchive,
    focusedApproval,
    approvalFocusRow,
    approvalFocusSession,
    decide,
    cancelSession,
    setConfig,
    reseedSession,
    refreshConfig,
    retryConfig,
    abandonConfig,
    patchTask,
    exportTask,
    manageable,
    copyTask,
    rowMenu,
    selectedClearing,
    pinTask,
    archiveTask,
    renameTask,
    sessionMenu,
    clearable,
    armClear,
    block,
    chosenHarness,
    chosenScopeCaption,
    startsL3,
    stopCode,
    stopText,
    stopRetry,
    rebuiltInto,
    retryStopped,
    homeStop,
    retryHome,
    refusedInput,
    gate,
    sessionBlock,
    earlierDraft,
    rejection,
    decideApproval: decide,
    onDecide,
    canTrustPluginTool,
    trustPluginTool,
    statuses,
    rejectionNote,
    codeRootChoice,
    currentModel,
    effectiveModel,
    mode,
    phase,
    cancelState,
    run,
    fallbackStart,
    providerName,
    retry,
    retryFromWorkbench,
    placeholder,
  }
}
