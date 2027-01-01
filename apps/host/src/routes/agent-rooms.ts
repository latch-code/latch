import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import {
  roomDefaultResponders,
  roomRepliesOf,
  unknownRoomAddress,
  AGENT_ROOM_LIMITS,
  AGENT_ROOM_NOTIFICATION_MODES,
  ROOM_NO_REPLY_MARKER,
  GENERAL_AGENT_ID,
  containsSecret,
  type AgentRoomActiveSpeaker,
  type AgentRoomAttention,
  type AgentRoomDeliverySummary,
  type AgentRoomDetail,
  type AgentRoomFileRef,
  type AgentRoomFiles,
  type AgentRoomLiveEvent,
  type AgentRoomLiveMessageOverlay,
  type AgentRoomMessage,
  type AgentRoomNotificationMode,
  type AgentRoomPost,
  type AgentRoomQuestionResult,
  type AgentRoomRemoteDispatchRef,
  type AgentRoomRemoteStatus,
  type AgentRoomReplies,
  type AgentRoomSummary,
  type AgentRoomUi,
  type AgentRoomWaiting,
  validateLatchUiDocument,
  type AgentRoomWorktreesSummary,
  type Approval,
  type AttachmentRef,
  type ChangeList,
  type ChangePatch,
  type HostFeatures,
  type ModelRef,
  type TaskDetail,
  type TaskSummary,
  type WorktreeBatchRemovalResult,
} from '@latch-code/protocol'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { mentionsConversationReference } from '../conversation-references.ts'
import { errorText, json, jsonBody, KIB, optionalJsonBody } from '../http-util.ts'
import {
  buildRoomTurnPrompt,
  classifyRoomLetter,
  cleanRoomReply,
  formatRemoteHandoffPrompt,
  formatRemoteRoomPrompt,
  getRoomStaticProjection,
  hasRoomEnterWorktreeMarker,
  holdsPendingRoomMarkerPrefix,
  holdsPendingWorktreeMarkerPrefix,
  isRoomNoReply,
  isUnsettledLocalRoomStatus,
  MSG_ID_RE,
  newDispatchGroupId,
  newRoomId,
  newRoomMessageId,
  parseRoomMentions,
  prepareQuestionReminder,
  projectRoomDetail,
  projectRoomMessage,
  projectRoomSummary,
  isUnfinishedRoomText,
  roomReplyText,
  unfinishedRoomText,
  resolveMentionDispatchTargets,
  roomMessageMentionsUser,
  roomRepliesSchema,
  ROOM_ID_RE,
  ROOM_EMPTY_REPLY_TEXT,
  ROOM_NO_REPLY_TEXT,
  sanitizeRoomFileRefs,
  sanitizeRoomText,
  sanitizeRoomTitle,
  unseenRoomFailures,
  type AgentRoomRecord,
  type AgentRoomStore,
  type RoomLiveMessageOverlay,
  type RoomLiveProjection,
  type RoomPromptRosterItem,
  type RoomSessionRefBrief,
  type RoomUpstreamDiffBrief,
} from '../agent-rooms.ts'
import {
  type HeldRoomStep,
  type HeldRoomStepOptions,
  type NextRoomStep,
  REMOTE_WAIT_MS,
  type RoomQueuedTurn,
  type RoomStepTarget,
  type RoomTurnKind,
  type RoomWakeReason,
  agentIdOf,
  checkReviewedDelivery,
  checkReviewedRetry,
  heldRoomSteps,
  inSameRoomBatch,
  indexRoomMessages,
  isCancelledReply,
  isLatestRoomTask,
  isRoomRequest,
  relaysMayRun,
  relaysOffByPerson,
  remoteWaitEnd,
  roomAddressedByPerson,
  roomAskedBy,
  roomAudienceSchema,
  roomBatchReplies,
  roomBatchWentOn,
  roomCallsOf,
  roomCallsUsed,
  roomGathererOf,
  roomPlanSchema,
  roomReplyState,
  roomRootOf,
  roomStepAfter,
  roomTakenOver,
  roomTurnBegan,
  roomTurnKind,
  roomTurnScope,
  validateRoomAudience,
  validateRoomPlan,
  validateRoomReaders,
} from '../room-collaboration.ts'
import { remoteWorkReport, updateRemoteWorkPost } from '../remote-work-posts.ts'
import type { HostRoomNotificationInput } from '../notifications.ts'
import { failureReasonOf, runFailureReason } from '../run-failure.ts'
import { derivedUuid, stuckOf } from '../teams.ts'
import type { Caller, DeviceCaller, RouteContext, RouteModule } from './registry.ts'

export interface RoomAgentInfo {
  id: string
  name: string
  description: string
  harnessId: string
  model?: ModelRef
  available: boolean
  unavailableReason?: string
  workComputer?: { hostId: string; agentId: string }
}

export interface AgentRoomRouteDeps {
  projectDecisions?: {
    checkDecision: (
      caller: DeviceCaller,
      projectId: string,
      choice: string,
      target: { milestone: number; workItemId?: string | undefined },
    ) => void
    decision: (caller: DeviceCaller, roomId: string, messageId: string) => Promise<void>
  }
  store: () => AgentRoomStore
  agentAccess: (caller: DeviceCaller, write?: boolean) => void
  requireDesktop?: (caller: DeviceCaller) => void
  listAgents: () => RoomAgentInfo[]
  findAgent: (id: string) => RoomAgentInfo | undefined
  projectName: (workspaceId: string) => string | undefined
  assertWorkspace: (workspaceId: string) => void
  resolveMemberHarness: (
    caller: DeviceCaller,
    agentId: string,
    override?: { harnessId?: string; model?: ModelRef; mode?: string },
  ) => {
    harnessId: string
    harnessLabel: string
    model?: ModelRef
    mode?: string
    modeLabel?: string
    config?: Array<{ configId: string; value: string }>
  }
  startMemberSession: (
    req: IncomingMessage | undefined,
    res: ServerResponse | undefined,
    caller: DeviceCaller,
    input: {
      roomId: string
      roomTitle: string
      agentId: string
      agentName: string
      harnessId: string
      model?: ModelRef
      config?: Array<{ configId: string; value: string }>
      workspaceId: string
      worktree: boolean
      /** True while deferring worktree creation until the Agent enters a coding scenario. */
      worktreeDeferred?: boolean
      authorizeMention: () => void
      excerptOnly?: boolean
      prompt: string
      attachmentIds?: string[]
      requestId: string
    },
  ) => Promise<{ sessionId: string }>
  canCreateWorktree?: (workspaceId: string) => Promise<boolean>
  sessionHasWorktree?: (sessionId: string) => boolean
  sendMemberPrompt: (
    caller: DeviceCaller,
    sessionId: string,
    input: {
      requestId: string
      prompt: string
      model?: ModelRef
      attachmentIds?: string[]
      outsideContent?: boolean
      authorizeMention?: () => void
      excerptOnly?: boolean
      steer?: boolean
      queue?: boolean
    },
  ) => Promise<{ queueId?: string }>
  prepareRoomAttachments?: (
    caller: DeviceCaller,
    roomId: string,
    attachmentIds: readonly string[],
    targets: readonly { harnessId: string; model?: ModelRef; sessionId?: string }[],
    requestId: string,
  ) => Promise<AttachmentRef[]>
  bindRoomAttachments?: (caller: DeviceCaller, roomId: string, attachmentIds: readonly string[], requestId: string) => Promise<void>
  cloneRoomAttachmentsForTurn?: (
    caller: DeviceCaller,
    roomId: string,
    messageId: string,
    targetAgentId: string,
    refs: readonly AttachmentRef[],
    selection: { harnessId: string; model?: ModelRef },
    sessionId?: string,
  ) => Promise<string[]>
  releaseTurnAttachments?: (caller: DeviceCaller, ids: readonly string[]) => Promise<void>
  removeRoomAttachments?: (roomId: string) => Promise<void>
  setMemberSessionMode: (caller: DeviceCaller, sessionId: string, harnessId: string, mode: string) => Promise<boolean>
  syncMemberSession: (
    caller: DeviceCaller,
    sessionId: string,
    resolved: {
      harnessId: string
      model?: ModelRef
      mode?: string
      config?: Array<{ configId: string; value: string }>
    },
    options?: { keepClampedPlan?: boolean; current?: Omit<TaskDetail, 'messages'> },
  ) => Promise<boolean>
  retireSession: (sessionId: string, options?: { reason?: 'room-delete' | 'room-retire'; releasePristine?: boolean }) => Promise<void>
  roomWorktreesSummary?: (
    caller: DeviceCaller,
    roomId: string,
    members: ReadonlyArray<{ agentId: string; sessionId?: string }>,
    ownedSessionIds: readonly string[],
  ) => Promise<AgentRoomWorktreesSummary>
  releaseRoomWorktrees?: (
    caller: DeviceCaller,
    res: ServerResponse,
    roomId: string,
    sessionIds: readonly string[],
    choice: {
      mode: 'keep' | 'clean' | 'selected'
      requestId?: string
      slots?: Array<{ sessionId: string; folderId: string; discard?: number; digest?: string; deleteBranch?: boolean }>
    },
  ) => Promise<WorktreeBatchRemovalResult | undefined>
  cancelSession: (caller: DeviceCaller, sessionId: string, res: ServerResponse, runId?: string) => Promise<void>
  sessionBrief: (caller: DeviceCaller, sessionId: string) => Promise<RoomSessionRefBrief | undefined>
  sessionDeliverySummary?: (sessionId: string) => Promise<AgentRoomDeliverySummary | undefined>
  reviewDiff?: (
    sessionId: string,
    scope: 'session' | 'turn',
    turnId?: string,
  ) => Promise<{ list: ChangeList; patch: ChangePatch } | undefined>
  questionCount: (sessionId: string) => number
  notifyChanged: () => void
  onRoomStarted?: (roomId: string) => void
  onRoomDeleted?: (roomId: string) => void
  /** Lightweight streaming-only signal (`tasks-invalidated` with `roomLive`) for native streams without busting snapshots. */
  notifyRoomLive?: (roomId: string, liveRevision: number) => void
  /** Pushes an ephemeral in-memory streaming/progress frame to `dataScope: 'all'` web/desktop streams without triggering `/snapshot`. */
  emitRoomLive?: (event: Omit<AgentRoomLiveEvent, 'type' | 'instanceId'>) => void
  auditFailed: (seq: number | undefined, caller: Caller) => void
}

export interface AgentRoomRoutes extends RouteModule {
  summaries(tasks: readonly TaskSummary[], approvals: readonly Approval[]): AgentRoomSummary[]
  /** In-memory O(R) room notification projection for `HostNotificationHub.reconcile`. */
  notificationSnapshots(tasks: readonly TaskSummary[]): HostRoomNotificationInput[]
  /** Whether an active room turn is in pre-worktree lightweight mode and eligible to upgrade into an isolated worktree. */
  canRequestWorktreeUpgrade(sessionId: string, fallback?: { roomId: string; agentId: string }): boolean
  /** Requests an immediate on-demand upgrade from the lightweight session into an isolated Git worktree for coding. */
  requestWorktreeUpgrade(sessionId: string, fallback?: { roomId: string; agentId: string }): boolean
  /** Prunes a deleted Agent from all rooms, cancelling active runs, settling open turns, and retiring backing sessions. */
  forgetAgent(agentId: string, options?: { notify?: boolean }): Promise<boolean>
  /** Startup reconciliation: prunes members/open turns belonging to Agents no longer present on this Host. */
  reconcileAgents(liveAgentIds: ReadonlySet<string>): Promise<boolean>
  /** Once at startup: says in each room what did not go on because Latch closed, and waits again for other computers. */
  recoverRooms(): Promise<void>
  /** Stops following runs, then waits for the starts, replies and hand-offs under way, so none writes afterwards. */
  close(): Promise<void>
}

const ROOMS_ROOT = '/link/api/agent-rooms'
const ROOMS_REMOTE_TURNS = '/link/api/agent-rooms/remote-turns'
const ROOM_PATH = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})$/u
const ROOM_FILES = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/files$/u
const ROOM_MESSAGES = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/messages$/u
const ROOM_MESSAGE_UI = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/messages\/(rmsg_[A-Za-z0-9_-]{16,32})\/ui$/u
const ROOM_MESSAGE_REMOTE = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/messages\/(rmsg_[A-Za-z0-9_-]{16,32})\/remote$/u
const ROOM_MESSAGE_REMOTE_LIVE = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/messages\/(rmsg_[A-Za-z0-9_-]{16,32})\/remote\/live$/u
const ROOM_CONTROL = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/control$/u
const ROOM_ATTEND = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/attend$/u
const ROOM_STEER = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/steer$/u
const ROOM_WORKTREES = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/worktrees$/u
const ROOM_HANDOFF = /^\/link\/api\/agent-rooms\/(rm_[A-Za-z0-9_-]{22})\/members\/(general|agt_[a-f0-9-]{36})\/handoff$/u

// V1 dispatches have a strict schema. A scope outside the project ID alphabet revokes execution even in older readers.
const REVOKED_RELAY_SCOPE = '!revoked'
const ROOM_ATTACHMENTS_PAGE = 64
const BODY_LIMIT = 64 * KIB
const REMOTE_REPORT_LIMIT = 48 * KIB
const REMOTE_TEXT_MAX = 4_000
const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting-approval'])
const UNSETTLED_REMOTE_STATUSES = new Set<AgentRoomRemoteStatus>(['prepared', 'offline', 'unknown', 'running', 'waiting-approval'])
const REMOTE_FOLLOWED_STATUSES = new Set<AgentRoomRemoteStatus>(['unknown', 'running', 'waiting-approval'])
const REMOTE_TERMINAL_STATUSES = new Set<AgentRoomRemoteStatus>(['completed', 'failed', 'cancelled', 'interrupted'])
const CTRL_ACTIVITY = /[\u0000-\u001f\u007f]/gu
const remoteLiveSchema = z.strictObject({
  text: z.string().max(8_192).optional(),
  liveActivity: z.string().max(120).optional(),
  toolCount: z.number().int().min(0).max(10_000).optional(),
})
const STREAM_THROTTLE_MS = 120
const ROOM_LIVE_COALESCE_MS = 75
const NATIVE_ROOM_LIVE_COALESCE_MS = 260
const WATCHDOG_MS = 15_000
/** Native iOS/Android payload cap for room detail responses (safely below the 1 MiB HTTP/2 & JSON decoder hard ceiling). */
const NATIVE_ROOM_MAX_BYTES = 380 * KIB

function trimTextToUtf8(text: string, maxBytes: number): string {
  const suffix = '\n…（内容过长已截断）'
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix))
  if (Buffer.byteLength(text) <= maxBytes) return text
  let end = Math.min(text.length, budget)
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > budget) {
    end = Math.floor(end * 0.82)
  }
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return text.slice(0, end) + suffix
}

function shapeNativeRoomDetail(detail: AgentRoomDetail, maxBytes = NATIVE_ROOM_MAX_BYTES): AgentRoomDetail {
  if (Buffer.byteLength(JSON.stringify(detail)) <= maxBytes) return detail
  let messages = detail.messages
  let hasOlder = detail.hasOlder
  // Shrink oldest messages first on non-delta windows so recent turns stay crisp and intact.
  if (!detail.delta && messages.length > 4) {
    let keep = messages.length
    while (keep > 4) {
      keep = Math.max(4, Math.floor(keep * 0.65))
      const candidate: AgentRoomDetail = { ...detail, messages: messages.slice(messages.length - keep), hasOlder: true }
      if (Buffer.byteLength(JSON.stringify(candidate)) <= maxBytes) return candidate
    }
    messages = messages.slice(messages.length - 4)
    hasOlder = true
  }
  // Still over budget (e.g., gigantic single-turn reviews): clip text proportionally to fit cleanly under cap.
  const perMessageBudget = Math.max(2048, Math.floor((maxBytes - 16 * KIB) / Math.max(1, messages.length)))
  let clipped = messages.map(msg =>
    Buffer.byteLength(msg.text) > perMessageBudget ? { ...msg, text: trimTextToUtf8(msg.text, perMessageBudget) } : msg,
  )
  let shaped: AgentRoomDetail = { ...detail, messages: clipped, ...(hasOlder ? { hasOlder: true as const } : {}) }
  if (Buffer.byteLength(JSON.stringify(shaped)) <= maxBytes) return shaped
  // Extreme fallback: drop oldest until it fits strictly under maxBytes.
  while (clipped.length > 1 && Buffer.byteLength(JSON.stringify(shaped)) > maxBytes) {
    clipped = clipped.slice(1)
    hasOlder = true
    shaped = { ...detail, messages: clipped, hasOlder: true }
  }
  if (Buffer.byteLength(JSON.stringify(shaped)) > maxBytes && clipped.length === 1) {
    clipped = [{ ...clipped[0]!, text: trimTextToUtf8(clipped[0]!.text, Math.floor(maxBytes / 2)) }]
    shaped = { ...detail, messages: clipped, ...(hasOlder ? { hasOlder: true as const } : {}) }
  }
  return shaped
}

function roomStatusOfRemote(status: AgentRoomRemoteStatus): NonNullable<AgentRoomMessage['status']> {
  if (status === 'prepared' || status === 'offline') return 'sending'
  if (status === 'interrupted') return 'failed'
  return status
}

function remoteTurnDispatchId(deviceId: string, roomId: string, messageId: string): string {
  return derivedUuid(['agent-room-remote', deviceId, roomId, messageId])
}

function checkRemoteRoomText(text: string): void {
  if (text.length > REMOTE_TEXT_MAX) {
    throw new AppError(400, 'room-message-invalid', `发给其他电脑的消息最多 ${REMOTE_TEXT_MAX} 字。`)
  }
  if (mentionsConversationReference(text)) {
    throw new AppError(400, 'agent-mention-reference', '跨电脑只发送文字，请先移除会话引用。')
  }
  if (redactKnownSecrets(text) !== text) {
    throw new AppError(422, 'agent-mention-secret', '这条消息含有凭据，请移除后再发送。')
  }
}

const roomReplyTextSchema = z.string().max(AGENT_ROOM_LIMITS.replyChars + 512)

function parseRoomRemoteReport(raw: unknown): {
  report: z.infer<typeof remoteWorkReport>
  replyText?: string
  replySyncPending?: boolean
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { report: remoteWorkReport.parse(raw) }
  }
  const { replyText, replySyncPending, ...rest } = raw as Record<string, unknown>
  const parsedText = replyText === undefined ? undefined : roomReplyTextSchema.parse(replyText)
  const parsedPending = replySyncPending === undefined ? undefined : z.boolean().parse(replySyncPending)
  return {
    report: remoteWorkReport.parse(rest),
    ...(parsedText !== undefined ? { replyText: parsedText } : {}),
    ...(parsedPending !== undefined ? { replySyncPending: parsedPending } : {}),
  }
}
const reqIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
const agentIdSchema = z.string().regex(/^(general|agt_[a-f0-9-]{36})$/u)
const msgIdSchema = z.string().regex(MSG_ID_RE)
const modelRefSchema = z.strictObject({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
})
const fileRefSchema = z.strictObject({
  root: z.string().min(1).max(64),
  path: z.string().min(1).max(512),
})
const attachmentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/u)

const createRoomSchema = z.strictObject({
  requestId: reqIdSchema,
  title: z
    .string()
    .min(1)
    .max(AGENT_ROOM_LIMITS.titleChars * 2),
  workspaceId: z.string().min(1).max(128).optional(),
  worktree: z.boolean().optional(),
  memberIds: z.array(agentIdSchema).min(1).max(AGENT_ROOM_LIMITS.members),
  autoRelay: z.boolean().optional(),
  syncRemoteReplies: z.boolean().optional(),
  notifications: z.enum(AGENT_ROOM_NOTIFICATION_MODES).optional(),
  replies: roomRepliesSchema.optional(),
  relayLimit: z.number().int().min(AGENT_ROOM_LIMITS.relayLimitMin).max(AGENT_ROOM_LIMITS.relayLimitMax).optional(),
})

const patchRoomSchema = z.strictObject({
  requestId: reqIdSchema,
  baseRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  title: z
    .string()
    .min(1)
    .max(AGENT_ROOM_LIMITS.titleChars * 2)
    .optional(),
  workspaceId: z.string().min(1).max(128).nullable().optional(),
  worktree: z.boolean().optional(),
  autoRelay: z.boolean().optional(),
  syncRemoteReplies: z.boolean().optional(),
  notifications: z.enum(AGENT_ROOM_NOTIFICATION_MODES).optional(),
  replies: roomRepliesSchema.optional(),
  relayLimit: z.number().int().min(AGENT_ROOM_LIMITS.relayLimitMin).max(AGENT_ROOM_LIMITS.relayLimitMax).optional(),
  addMemberId: agentIdSchema.optional(),
  removeMemberId: agentIdSchema.optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
})

/**
 * Whether an edit only takes something away: a member out, the room archived, replies no longer passed on by themselves
 * or synced from other computers. Each holds whatever the room is by the time it is written, so its audit may fail
 * without stopping it. Any other field needs its audit.
 */
function reducesRoomOnly({ requestId: _request, baseRevision: _revision, ...change }: z.infer<typeof patchRoomSchema>): boolean {
  const { removeMemberId, archived, syncRemoteReplies, autoRelay, ...other } = change
  return (
    Object.values(other).every(value => value === undefined)
    && archived !== false
    && syncRemoteReplies !== true
    && autoRelay !== true
    && (removeMemberId !== undefined || archived === true || syncRemoteReplies === false || autoRelay === false)
  )
}

const attendRoomSchema = z.strictObject({
  opened: z.boolean().optional(),
  messageIds: z.array(msgIdSchema).max(32).optional(),
  upToMessageId: msgIdSchema.optional(),
})

const postMessageSchema = z.strictObject({
  postOnly: roomAudienceSchema.optional(),
  expectedResponders: z.array(agentIdSchema).max(AGENT_ROOM_LIMITS.members).optional(),
  expectedMentions: roomAudienceSchema.extend({ responders: z.array(agentIdSchema).min(1).max(AGENT_ROOM_LIMITS.members) }).optional(),
  interruptMessageIds: z.array(msgIdSchema).max(AGENT_ROOM_LIMITS.members).optional(),
  plan: roomPlanSchema.optional(),
  requestId: reqIdSchema,
  expectedWorkspaceId: z.string().min(1).max(128).optional(),
  text: z.string().max(AGENT_ROOM_LIMITS.messageChars * 2),
  targetAgentId: agentIdSchema.optional(),
  targetAgentIds: z.array(agentIdSchema).min(1).max(AGENT_ROOM_LIMITS.members).optional(),
  sessionRefs: z.array(z.string().min(1).max(256)).max(AGENT_ROOM_LIMITS.sessionRefs).optional(),
  fileRefs: z.array(fileRefSchema).max(AGENT_ROOM_LIMITS.fileRefs).optional(),
  attachmentIds: z.array(attachmentIdSchema).max(AGENT_ROOM_LIMITS.attachments).optional(),
  replyToId: msgIdSchema.optional(),
})

const handoffSchema = z.strictObject({
  requestId: reqIdSchema,
  harnessId: z.string().min(1).max(128),
  model: modelRefSchema.optional(),
  mode: z.string().min(1).max(128).optional(),
})

const steerSchema = z.strictObject({
  requestId: reqIdSchema,
  sessionId: z.string().min(1).max(256),
  text: z.string().min(1).max(AGENT_ROOM_LIMITS.messageChars),
})

const controlSchema = z.discriminatedUnion('action', [
  z.strictObject({
    requestId: reqIdSchema,
    action: z.enum(['pause', 'resume', 'stop', 'continue-limit', 'retry']),
    agentId: agentIdSchema.optional(),
    messageId: msgIdSchema.optional(),
  }),
  z.strictObject({
    requestId: z.string().uuid(),
    action: z.enum(['ignore-question', 'restore-question']),
    messageId: msgIdSchema,
    baseRevision: patchRoomSchema.shape.baseRevision,
    after: msgIdSchema.optional(),
  }),
])

const deleteRoomSchema = z.strictObject({
  requestId: reqIdSchema.optional(),
  worktreeRelease: z.enum(['keep', 'clean', 'selected']).optional(),
  slots: z
    .array(
      z.strictObject({
        sessionId: z.string().min(1).max(256),
        folderId: z.string().min(1).max(64),
        discard: z.number().int().min(1).max(10_000_000).optional(),
        digest: z
          .string()
          .regex(/^[0-9a-f]{64}$/u)
          .optional(),
        deleteBranch: z.boolean().optional(),
      }),
    )
    .max(64)
    .optional(),
})

type DirectMentions = NonNullable<AgentRoomPost['expectedMentions']>

interface ActiveRun {
  /** Only the person's initial delivery is pinned. Subsequent handoffs follow ordinary room rules. */
  directMentions?: DirectMentions
  roomId: string
  agentId: string
  sessionId: string
  messageId: string
  startedAt: string
  caller: DeviceCaller
  relayDepth: number
  priorMessageIds: Set<string>
  phase: 'starting' | 'running'
  startup?: Promise<void>
  waitingApproval: boolean
  stuck?: 'quiet' | 'failing'
  cancelled: boolean
  liveText?: string
  liveActivity?: string
  toolCount: number
  inFlight: boolean
  dirty: boolean
  lastSyncedAt: number
  throttleTimer?: ReturnType<typeof setTimeout>
  watchdog?: ReturnType<typeof setTimeout>
  turnRequestId?: string
  canUpgradeWorktree?: boolean
  worktreeRequested?: boolean
  upgradingWorktree?: boolean
  upgradedWorktree?: boolean
  launchContext?: {
    agentName: string
    isRelay: boolean
    placeholderIds: ReadonlySet<string>
    sessionBriefs?: readonly RoomSessionRefBrief[]
    fileRefs?: readonly AgentRoomFileRef[]
    attachments?: readonly AttachmentRef[]
    replyTo?: { speaker: string; text: string }
    forceFullPrompt?: boolean
  }
}

/** A shared backing session can contain other room submissions and private follow-ups. */
function roomCards(detail: TaskDetail, requestId: string): AgentRoomUi['cards'] {
  const start = detail.messages.findLastIndex(m => m.role === 'user' && m.requestId === requestId)
  const cards: AgentRoomUi['cards'] = []
  if (start < 0) return cards
  for (let i = start + 1; i < detail.messages.length; i++) {
    const row = detail.messages[i]!
    if (row.role === 'user' && !row.steered) break
    if (row.role !== 'tool' || row.state !== 'completed' || !row.tool?.ui) continue
    const checked = validateLatchUiDocument(row.tool.ui)
    if (!checked.ok) continue
    const encoded = JSON.stringify(checked.document)
    if (redactKnownSecrets(encoded) === encoded) cards.push({ messageId: row.id, document: checked.document })
  }
  return cards
}

interface TurnTelemetry {
  assistantText?: string
  toolCount: number
  activeTool?: string
  turnTools: TaskDetail['messages']
}

/** Extracts safe live progress & final output from the turn's messages without leaking raw tool arguments. */
function inspectTurn(detail: TaskDetail, priorIds: ReadonlySet<string>): TurnTelemetry {
  let assistantText: string | undefined
  let toolCount = 0
  let activeTool: string | undefined
  const turnTools: TaskDetail['messages'] = []
  let startIdx = 0
  for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
    if (priorIds.has(detail.messages[i]!.id)) {
      startIdx = i + 1
      break
    }
  }
  for (let i = startIdx; i < detail.messages.length; i += 1) {
    const msg = detail.messages[i]!
    if (msg.role === 'tool') {
      toolCount += 1
      turnTools.push(msg)
      const rawName = (msg.toolName ?? msg.tool?.kind ?? '').trim()
      const safeName = rawName.replace(/[^\p{L}\p{N}_.:/-]/gu, '').slice(0, 36)
      if (safeName) activeTool = safeName
    } else if (msg.role === 'assistant' && msg.text.trim()) {
      assistantText = msg.text
    }
  }
  return {
    ...(assistantText !== undefined ? { assistantText } : {}),
    toolCount,
    ...(activeTool ? { activeTool } : {}),
    turnTools,
  }
}

/** Standard keeps the current message outside history until it settles. This preview never drives room actions. */
function standardRoomPreview(detail: TaskDetail, run: ActiveRun): string | undefined {
  if (detail.summary.harnessId !== 'standard' || !detail.liveMessageId || run.priorMessageIds.has(detail.liveMessageId)) return undefined
  const text = detail.liveText
  if (!text || holdsPendingWorktreeMarkerPrefix(text) || holdsPendingRoomMarkerPrefix(text, [ROOM_NO_REPLY_MARKER]) || isRoomNoReply(text))
    return undefined
  // The backing session may also receive private follow-ups. Match the same turn the room can cancel.
  const { runId } = detail.summary
  if (
    !runId
    || !run.turnRequestId
    || !detail.messages.findLast(m => m.role === 'user' && m.requestId === run.turnRequestId && m.turnId === runId)
  )
    return undefined
  return cleanRoomReply(text.replace(/\p{Surrogate}/gu, '�')) || undefined
}

/** A step kept for a member that was still answering when its turn came. */
interface DeferredRelay extends RoomQueuedTurn {
  caller: DeviceCaller
}

/** A turn that is no longer in the queue, and the device it was to run for where that is known. */
type TakenTurn = RoomQueuedTurn & { caller?: DeviceCaller }

/** Only consecutive default posts can share a turn. Addressed messages keep their trigger and sender. */
interface DeferredPosts {
  agentId: string
  messageIds: readonly string[]
  caller: DeviceCaller
  separate?: 'answer' | DirectMentions
}

/**
 * What waits for the busy members of each room, oldest first. Memory only. A write changes it while it holds the room, so
 * whoever writes next already sees it, and takes the change back when it fails.
 */
class RoomQueue<T extends { agentId: string }> {
  private readonly rooms = new Map<string, readonly T[]>()

  constructor(private readonly changed: (roomId: string) => void) {}

  of(roomId: string): readonly T[] {
    return this.rooms.get(roomId) ?? []
  }

  /** The oldest entry of one member. */
  first(roomId: string, agentId: string): T | undefined {
    return this.of(roomId).find(entry => entry.agentId === agentId)
  }

  get size(): number {
    return this.rooms.size
  }

  /** Adds an entry, or puts it where `before` stood. The function returned takes exactly that back. */
  put(roomId: string, entry: T, before?: T): () => void {
    const entries = this.of(roomId)
    this.set(roomId, before ? entries.map(e => (e === before ? entry : e)) : [...entries, entry])
    return () =>
      this.set(
        roomId,
        this.of(roomId).flatMap(e => (e !== entry ? [e] : before ? [before] : [])),
      )
  }

  take(roomId: string, which: (entry: T) => boolean = () => true): { taken: readonly T[]; putBack: () => void } {
    const entries = this.of(roomId)
    const taken = entries.filter(which)
    if (!taken.length) return { taken, putBack: () => {} }
    this.set(
      roomId,
      entries.filter(e => !taken.includes(e)),
    )
    return { taken, putBack: () => this.set(roomId, [...taken, ...this.of(roomId)]) }
  }

  clear(): void {
    this.rooms.clear()
  }

  private set(roomId: string, entries: readonly T[]): void {
    if (entries.length) this.rooms.set(roomId, entries)
    else this.rooms.delete(roomId)
    this.changed(roomId)
  }
}

/**
 * The message that started a turn, which the prompt sends whole: a hand-off, a retried message, or the person's newest
 * message. One rule for a first start and for the restart in a worktree, so neither clips what the other sent whole.
 */
function turnTrigger(
  room: AgentRoomRecord,
  messageId: string,
  history: readonly AgentRoomMessage[],
  turn: { isRelay: boolean; forceFullPrompt?: boolean | undefined },
):
  | { trigger: AgentRoomMessage; reviewed: boolean; excerptOnly: boolean; answer?: true; triggerKind: 'relay' | 'retry' | 'latest' }
  | undefined {
  const triggerKind = turn.isRelay ? 'relay' : turn.forceFullPrompt ? 'retry' : 'latest'
  const triggerId = room.messages.find(m => m.id === messageId)?.triggerMessageId
  const trigger = triggerId ? history.find(m => m.id === triggerId) : undefined
  if (!trigger || (triggerKind === 'latest' && trigger.author.kind !== 'person')) return undefined
  return { trigger, triggerKind, ...roomTurnScope(room.messages, trigger.id) }
}

/** The replies a write cancels, in room order. */
const newlyCancelled = (before: readonly AgentRoomMessage[], after: readonly AgentRoomMessage[]): string[] =>
  after.flatMap((m, i) => (m.status === 'cancelled' && before[i]?.id === m.id && before[i].status !== 'cancelled' ? [m.id] : []))

/** Why a reply wakes the member it is about to. */
const wakeReasonOf = (room: AgentRoomRecord, turn: Pick<RoomQueuedTurn, 'triggerMessageId' | 'relayDepth'>): RoomWakeReason => {
  const kind = roomTurnKind(room.messages, turn)
  return kind === 'direct' ? 'call' : kind
}

/** Why a relay could not go on once the device that started the round may no longer run Agents. */
const RELAY_NO_ACCESS = '发起这一轮的设备已不能运行 Agent'
const RELAY_FAILED_LEAD = '自动接力没有成功，下一位成员没有回应：'

const RESTARTED = '刚才重启了'
const NO_ANSWER = '没有回应你刚才的消息'

export function createAgentRoomRoutes(context: RouteContext, deps: AgentRoomRouteDeps): AgentRoomRoutes {
  const { recheck, limits, audited, actorOf, hub, now } = context
  /** Concurrent active runs per room (`roomId -> agentId -> ActiveRun`) for true parallel execution. */
  const activeRuns = new Map<string, Map<string, ActiveRun>>()
  /** O(1) lookup from backing session ID to active room run for event-driven `hub.subscribe`. */
  const sessionRuns = new Map<string, ActiveRun>()
  /**
   * Steps for a local member that was still answering when their turn came. Each begins once that member's own turn settles.
   * One that the person's next message or a stop keeps from beginning is written into the room as a line to continue from.
   */
  const deferredRelays = new RoomQueue<DeferredRelay>(roomId => bumpLiveRevision(roomId))
  /**
   * Default posts, answers and reviewed multi-recipient mentions wait for busy responders. They take priority over
   * hand-offs, start while relays are held and survive later messages. Kept until a stop, member removal or project switch.
   */
  const deferredPosts = new RoomQueue<DeferredPosts>(roomId => bumpLiveRevision(roomId))
  /** Members on other computers whose place in the room is still being written. Their batch already waits for them. */
  const remotePlaces = new Map<string, RoomQueuedTurn[]>()
  /** Sessions at work outside the room that a waiting message is watching, and whether each changed since its last look. */
  const waitingLooks = new Map<string, { changed: boolean }>()
  /** Puts a step behind what its member is doing. The function returned takes exactly that back. */
  const enqueueDeferredRelay = (roomId: string, relay: DeferredRelay): (() => void) =>
    deferredRelays
      .of(roomId)
      .some(r => r.agentId === relay.agentId && r.triggerMessageId === relay.triggerMessageId && r.relayDepth === relay.relayDepth)
      ? () => {}
      : deferredRelays.put(roomId, relay)
  /** Lets a message wait for its busy member, together with the default messages already waiting for it. */
  const enqueueDeferredPost = (
    roomId: string,
    { messageId, ...post }: Omit<DeferredPosts, 'messageIds'> & { messageId: string },
  ): (() => void) => {
    const last = deferredPosts.of(roomId).findLast(p => p.agentId === post.agentId)
    if (post.separate || !last || last.separate) return deferredPosts.put(roomId, { ...post, messageIds: [messageId] })
    return deferredPosts.put(roomId, { ...post, messageIds: [...last.messageIds, messageId].slice(-AGENT_ROOM_LIMITS.messages) }, last)
  }
  const holdRemotePlaces = (roomId: string, turns: readonly RoomQueuedTurn[]): (() => void) => {
    remotePlaces.set(roomId, [...(remotePlaces.get(roomId) ?? []), ...turns])
    return () => {
      const left = remotePlaces.get(roomId)?.filter(turn => !turns.includes(turn)) ?? []
      if (left.length) remotePlaces.set(roomId, left)
      else remotePlaces.delete(roomId)
    }
  }
  const postTurn = ({ agentId, messageIds }: DeferredPosts): RoomQueuedTurn => ({
    agentId,
    triggerMessageId: messageIds.at(-1)!,
    relayDepth: 0,
  })
  const takenPost = (post: DeferredPosts): TakenTurn => ({ ...postTurn(post), caller: post.caller })
  /** Every turn that has been decided but has no place in the room yet. */
  const queueOf = (roomId: string): RoomQueuedTurn[] => [
    ...(remotePlaces.get(roomId) ?? []),
    ...deferredPosts.of(roomId).map(postTurn),
    ...deferredRelays.of(roomId),
  ]
  /** A turn that starts for the person's newest message covers earlier default messages, never a separately addressed one. */
  const takeCoveredPosts = (roomId: string, agentId: string) => deferredPosts.take(roomId, p => p.agentId === agentId && !p.separate)
  const owedPostIds = (roomId: string, agentId: string): string[] =>
    deferredPosts.of(roomId).flatMap(p => (p.agentId === agentId && !p.separate ? p.messageIds : []))
  const roomLiveRevisions = new Map<string, number>()
  /** Ephemeral in-memory live progress for active remote/SSH turns (`roomId -> messageId -> overlay`). Never written to disk. */
  const remoteLiveOverlays = new Map<string, Map<string, RoomLiveMessageOverlay>>()
  const roomLiveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const roomLiveLastSentAt = new Map<string, number>()
  const roomNativeLiveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const roomNativeLiveLastSentAt = new Map<string, number>()
  /** Member starts, replies being recorded and hand-offs that no request waits on. `close` does. */
  const background = new Set<Promise<void>>()
  const settling = new Set<string>()
  /** Messages of the person on their way into a room, by room, device and request. */
  const posting = new Map<string, Promise<void>>()
  /** The interval between stopping a run and recording its reply, excluding any subsequent handoff. */
  const savingReplies = new Set<ActiveRun>()
  let closed = false
  /** Rooms on their way out: their members are being stopped and their sessions retired. */
  const deleting = new Set<string>()
  /** Why nothing begins by itself here now, or undefined while it may. A step that is due then leaves its line. */
  const restingWhy = (room: AgentRoomRecord): string | undefined =>
    closed ? RESTARTED : room.archived ? '聊天室已归档' : deleting.has(room.id) ? '' : undefined

  const bumpLiveRevision = (roomId: string): number => {
    const next = (roomLiveRevisions.get(roomId) ?? 0) + 1
    roomLiveRevisions.set(roomId, next)
    return next
  }

  /**
   * O(k) targeted lookup for post-restart stale `running` backing sessions (`unseenRoomFailures`).
   * Avoids scanning every Harness driver via `hub.listTasks()` on room reads (99% of calls resolve 0 sessions in <0.1ms).
   */
  const resolveRoomFailureTasks = async (rooms: readonly AgentRoomRecord[]): Promise<TaskSummary[]> => {
    const staleIds = new Set<string>()
    for (const room of rooms) {
      const activeByAgent = activeRuns.get(room.id)
      const { lastAskedIdx } = getRoomStaticProjection(room)
      const seenAgents = new Set<string>()
      for (let i = room.messages.length - 1; i > lastAskedIdx; i -= 1) {
        const msg = room.messages[i]!
        if (msg.author.kind !== 'agent') continue
        if (seenAgents.has(msg.author.agentId)) continue
        seenAgents.add(msg.author.agentId)
        if (msg.status === 'running' && msg.sideSessionId && !activeByAgent?.has(msg.author.agentId)) {
          staleIds.add(msg.sideSessionId)
        }
      }
    }
    if (staleIds.size === 0) return []
    const fetched = await Promise.all(
      [...staleIds].map(async sid => (await hub.fastListedTask(sid)) ?? (await hub.summary(sid).catch(() => undefined))),
    )
    return fetched.filter((task): task is TaskSummary => task !== undefined)
  }

  const roomRunsOf = (roomId: string): Map<string, ActiveRun> | undefined => activeRuns.get(roomId)

  const registerRun = (run: ActiveRun): void => {
    let byAgent = activeRuns.get(run.roomId)
    if (!byAgent) {
      byAgent = new Map()
      activeRuns.set(run.roomId, byAgent)
    }
    const prev = byAgent.get(run.agentId)
    if (prev && prev !== run) {
      prev.cancelled = true
      unregisterRun(prev)
    }
    byAgent.set(run.agentId, run)
    if (run.phase === 'running' && run.sessionId) {
      sessionRuns.set(run.sessionId, run)
      armWatchdog(run)
    }
  }

  const activateRun = (run: ActiveRun, sessionId: string, priorMessageIds: Set<string>): void => {
    run.phase = 'running'
    delete run.startup
    run.sessionId = sessionId
    run.priorMessageIds = priorMessageIds
    run.liveActivity = undefined
    if (isRunCurrent(run)) {
      sessionRuns.set(sessionId, run)
      armWatchdog(run)
    }
  }

  interface DetachedLocalRuns {
    stoppedMsgIds: Set<string>
    /** The device whose round each of them answered. What goes on without them goes on for that device. */
    startedBy: Map<string, DeviceCaller>
    trackedCancelIds: Set<string>
    liveTextByMsgId: Map<string, string>
    sessionIds: Set<string>
    startups: Set<ActiveRun>
  }

  /** Reference-counted message IDs currently between `detachLocalRuns` and their serialized `store.update` completion. */
  const cancellingMsgIds = new Map<string, number>()
  // A repeated stop can arrive while the first is waiting, after the speaker left activeRuns.
  const cancellingStarts = new Set<ActiveRun>()

  const makeDetachedRuns = (): DetachedLocalRuns => ({
    stoppedMsgIds: new Set<string>(),
    startedBy: new Map<string, DeviceCaller>(),
    trackedCancelIds: new Set<string>(),
    liveTextByMsgId: new Map<string, string>(),
    sessionIds: new Set<string>(),
    startups: new Set(),
  })

  const releaseDetachedRuns = (detached: DetachedLocalRuns): void => {
    for (const msgId of detached.trackedCancelIds) {
      const next = (cancellingMsgIds.get(msgId) ?? 0) - 1
      if (next <= 0) cancellingMsgIds.delete(msgId)
      else cancellingMsgIds.set(msgId, next)
    }
    detached.trackedCancelIds.clear()
  }

  /**
   * Detaches active in-memory local runs for `targets` (`'all'` or a set of local `agentId`s), preserving any
   * already-streamed `liveText` and backing `sessionId`s. Safe to call both before `store.update` (to cancel
   * sessions early) and inside `store.update` (to catch runs registered during intermediate `await`s).
   */
  const detachLocalRuns = (roomId: string, targets: 'all' | ReadonlySet<string>, into?: DetachedLocalRuns): DetachedLocalRuns => {
    const state: DetachedLocalRuns = into ?? makeDetachedRuns()
    if (targets !== 'all' && targets.size === 0) return state
    if (!into) {
      for (const pending of cancellingStarts) {
        if (pending.roomId === roomId && (targets === 'all' || targets.has(pending.agentId))) state.startups.add(pending)
      }
    }
    const byAgent = roomRunsOf(roomId)
    if (!byAgent?.size) return state
    const matched: ActiveRun[] = []
    if (targets === 'all') {
      matched.push(...byAgent.values())
    } else {
      for (const agentId of targets) {
        const active = byAgent.get(agentId)
        if (active) matched.push(active)
      }
    }
    for (const run of matched) {
      state.stoppedMsgIds.add(run.messageId)
      state.startedBy.set(run.messageId, run.caller)
      if (!state.trackedCancelIds.has(run.messageId)) {
        state.trackedCancelIds.add(run.messageId)
        cancellingMsgIds.set(run.messageId, (cancellingMsgIds.get(run.messageId) ?? 0) + 1)
      }
      const text = run.liveText?.trim() ?? ''
      if (text) state.liveTextByMsgId.set(run.messageId, text)
      if (run.sessionId) state.sessionIds.add(run.sessionId)
      if (run.phase === 'starting' && run.startup) {
        state.startups.add(run)
        cancellingStarts.add(run)
      }
      run.cancelled = true
      unregisterRun(run)
    }
    return state
  }

  /**
   * Transitions every detached or orphaned unsettled local message (`sending` | `running` | `waiting-approval`)
   * belonging to `targets` into `'cancelled'` using copy-on-write so steady-state non-interrupting posts allocate nothing.
   */
  const settleLocalMessagesForTargets = (
    messages: readonly AgentRoomRecord['messages'][number][],
    targets: 'all' | ReadonlySet<string>,
    detached: DetachedLocalRuns,
    note: string,
  ): AgentRoomRecord['messages'] => {
    if (targets !== 'all' && targets.size === 0) return messages as AgentRoomRecord['messages']
    let copy: AgentRoomRecord['messages'] | undefined
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!
      if (m.remote || m.author.kind !== 'agent') continue
      if (targets !== 'all' && !targets.has(m.author.agentId)) continue
      if (!detached.stoppedMsgIds.has(m.id) && !isUnsettledLocalRoomStatus(m.status)) continue
      copy ??= messages.slice()
      const written = detached.liveTextByMsgId.get(m.id)
      copy[i] = {
        ...m,
        status: 'cancelled',
        text: m.text || (written ? `${written}\n\n${note}` : note),
      }
    }
    return copy ?? (messages as AgentRoomRecord['messages'])
  }

  interface CancelledLocalTargetScope {
    readonly detached: DetachedLocalRuns
    readonly hadRunning: boolean
    readonly hadActiveBackingSession: boolean
    readonly preCancelledIds: ReadonlySet<string>
    settleInStore(messages: readonly AgentRoomRecord['messages'][number][], note: string): AgentRoomRecord['messages']
    cancelLateSessions(): Promise<void>
  }

  /**
   * Unified two-phase cancellation for local room targets (`stop`, `retry`, `POST /messages`, `handoff`, `PATCH`):
   * detaches active runs, cancels active backing sessions up front, keeps `cancellingMsgIds` tracked across `store.update`,
   * catches any late runs inside `store.update`, cancels late sessions afterwards, and guarantees cleanup in `finally`.
   */
  async function withCancelledLocalTargets<T>(
    options: {
      roomId: string
      targets: 'all' | ReadonlySet<string>
      members?: readonly AgentRoomRecord['members'][number][]
      caller: DeviceCaller
      res?: ServerResponse
      checkBackingOnlyWhenIdle?: boolean
    },
    fn: (scope: CancelledLocalTargetScope) => Promise<T>,
  ): Promise<T> {
    const detached = detachLocalRuns(options.roomId, options.targets)
    const hadRunning = detached.stoppedMsgIds.size > 0
    const preCancelledIds = new Set(detached.sessionIds)

    // Wait outside the store queue. A new session accepted before its ID was known is retired
    // by the starter. A reused one might have accepted this prompt just after the first stop.
    const settleStartups = async () => {
      const pending = [...detached.startups]
      detached.startups.clear()
      const results = await Promise.allSettled(
        pending.map(async run => {
          try {
            await run.startup
            const { sessionId, turnRequestId } = run
            if (!sessionId || !turnRequestId || !options.res) return
            const { summary, messages } = await hub.detailRows(sessionId, { requestId: turnRequestId })
            const { runId, status } = summary
            if (
              runId
              && ACTIVE_TASK_STATUSES.has(status)
              && messages.some(m => m.role === 'user' && m.requestId === turnRequestId && m.turnId === runId)
            ) {
              await deps.cancelSession(options.caller, sessionId, options.res, runId)
            }
          } finally {
            cancellingStarts.delete(run)
          }
        }),
      )
      for (const result of results) {
        // A starter may already have removed the session. Any other failed recheck cannot confirm a stop.
        if (result.status === 'rejected' && !(result.reason instanceof AppError && result.reason.code === 'task-not-found')) {
          throw new AppError(409, 'task-running', '尚未确认该成员已停止，请再试一次。')
        }
      }
    }
    let hadActiveBackingSession = false
    try {
      if (options.members?.length && (!options.checkBackingOnlyWhenIdle || !preCancelledIds.size)) {
        for (const member of options.members) {
          if (options.targets !== 'all' && !options.targets.has(member.agentId)) continue
          if (!member.sessionId || preCancelledIds.has(member.sessionId)) continue
          const summary = await hub.detailSummary(member.sessionId).catch(() => undefined)
          if (summary && ACTIVE_TASK_STATUSES.has(summary.status)) {
            hadActiveBackingSession = true
            preCancelledIds.add(member.sessionId)
          }
        }
      }
      if (preCancelledIds.size && options.res) {
        await Promise.allSettled([...preCancelledIds].map(sid => deps.cancelSession(options.caller, sid, options.res!).catch(() => {})))
      }
      if (detached.startups.size) await settleStartups()
      await repliesRecorded(options.roomId)
      const scope: CancelledLocalTargetScope = {
        detached,
        hadRunning,
        hadActiveBackingSession,
        preCancelledIds,
        settleInStore(messages, note) {
          detachLocalRuns(options.roomId, options.targets, detached)
          return settleLocalMessagesForTargets(messages, options.targets, detached, note)
        },
        async cancelLateSessions() {
          if (!options.res) return
          const lateIds = [...detached.sessionIds].filter(sid => !preCancelledIds.has(sid))
          if (lateIds.length) {
            await Promise.allSettled(lateIds.map(sid => deps.cancelSession(options.caller, sid, options.res!).catch(() => {})))
          }
        },
      }
      return await fn(scope)
    } finally {
      releaseDetachedRuns(detached)
      // A turn cancelled here settles without `settleRun`, so what waited for its member is looked at now.
      const { roomId } = options
      const waited = new Set([...deferredPosts.of(roomId), ...deferredRelays.of(roomId)].map(entry => entry.agentId))
      for (const agentId of waited) takeUpWaiting({ roomId, agentId })
      // Include any additional starters detached by the serialized update.
      if (detached.startups.size) await settleStartups()
    }
  }

  const isLocalMessageTracked = (roomId: string, messageId: string, agentId: string): boolean =>
    activeRuns.get(roomId)?.get(agentId)?.messageId === messageId || settling.has(messageId) || cancellingMsgIds.has(messageId)

  /** From its placeholder on. A dead row the Host no longer tracks does not count, or a message could wait for ever. */
  const isAnswering = (room: AgentRoomRecord, agentId: string): boolean =>
    activeRuns.get(room.id)?.has(agentId) === true
    || room.messages.some(
      m =>
        !m.remote
        && m.author.kind === 'agent'
        && m.author.agentId === agentId
        && isUnsettledLocalRoomStatus(m.status)
        && isLocalMessageTracked(room.id, m.id, agentId),
    )

  /**
   * A reply that has ended is no longer shown at work while what it changed is counted, which takes a moment. A message
   * or a stop that comes in that moment waits for it: neither may be refused over that reply or write over it.
   */
  async function repliesRecorded(roomId: string): Promise<void> {
    const until = Date.now() + 3_000
    const recording = () =>
      settling.size > 0
      && deps
        .store()
        .get(roomId)
        ?.messages.some(m => settling.has(m.id))
    while (recording() && Date.now() < until) await delay(15)
  }

  /** The member's session can also be at work on a note sent straight to it, which is no turn of the room. */
  const isSessionBusy = async (sessionId: string): Promise<boolean> => {
    const summary = hub.hasFastSummary(sessionId)
      ? await hub.fastListedTask(sessionId)
      : await hub.detailSummary(sessionId).catch(() => undefined)
    return summary !== undefined && ACTIVE_TASK_STATUSES.has(summary.status)
  }

  const hasOrphanedLocalTurn = (room: AgentRoomRecord): boolean =>
    room.messages.some(
      m =>
        !m.remote
        && m.author.kind === 'agent'
        && isUnsettledLocalRoomStatus(m.status)
        && !isLocalMessageTracked(room.id, m.id, m.author.agentId),
    )

  /** Authoritatively heals any dead orphaned local unsettled message in `AgentRoomStore` once so store, ETag, and `?after=` stay consistent. */
  const healOrphanedLocalTurns = async (roomId: string): Promise<AgentRoomRecord> => {
    const store = deps.store()
    const orphans = new Set<string>()
    const updated = await store.update(
      roomId,
      (current, at) => {
        const messages = current.messages.map(m => {
          if (m.remote || m.author.kind !== 'agent' || !isUnsettledLocalRoomStatus(m.status)) return m
          if (isLocalMessageTracked(current.id, m.id, m.author.agentId)) return m
          orphans.add(m.id)
          return { ...m, status: 'unknown' as const }
        })
        return orphans.size ? holdInterrupted({ ...current, messages }, orphans, at) : undefined
      },
      { touchUpdatedAt: false },
    )
    if (orphans.size) {
      bumpLiveRevision(roomId)
      deps.notifyChanged()
    }
    return updated
  }

  const rollbackStartingRuns = (runs: ReadonlyMap<string, ActiveRun> | undefined): void => {
    if (!runs) return
    for (const run of runs.values()) {
      run.cancelled = true
      unregisterRun(run)
    }
  }

  const unregisterRun = (run: ActiveRun): void => {
    if (run.throttleTimer) {
      clearTimeout(run.throttleTimer)
      delete run.throttleTimer
    }
    if (run.watchdog) {
      clearTimeout(run.watchdog)
      delete run.watchdog
    }
    if (run.sessionId && sessionRuns.get(run.sessionId) === run) sessionRuns.delete(run.sessionId)
    const byAgent = activeRuns.get(run.roomId)
    if (byAgent?.get(run.agentId) === run) {
      byAgent.delete(run.agentId)
      if (byAgent.size === 0) activeRuns.delete(run.roomId)
    }
  }

  const emitRoomLiveNow = (roomId: string): void => {
    const existingTimer = roomLiveTimers.get(roomId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      roomLiveTimers.delete(roomId)
    }
    if (closed || !deps.emitRoomLive) return
    const room = deps.store().get(roomId)
    if (!room) return
    const live = liveOf(room, undefined, hub.approvals())
    const messages: AgentRoomLiveMessageOverlay[] = []
    const byAgent = activeRuns.get(roomId)
    if (byAgent?.size) {
      for (const run of byAgent.values()) {
        if (run.cancelled) continue
        const stored = room.messages.find(m => m.id === run.messageId)
        messages.push({
          id: run.messageId,
          status: run.phase === 'starting' ? 'sending' : run.waitingApproval ? 'waiting-approval' : 'running',
          ...(run.liveText !== undefined ? { text: run.liveText } : {}),
          ...(run.liveActivity !== undefined ? { liveActivity: run.liveActivity } : {}),
          ...(run.toolCount > 0 || run.upgradedWorktree ? { toolCount: run.toolCount } : {}),
          ...(run.sessionId ? { sideSessionId: run.sessionId } : stored?.sideSessionId ? { sideSessionId: stored.sideSessionId } : {}),
        })
      }
    }
    const remoteOverlays = remoteLiveOverlays.get(roomId)
    if (remoteOverlays?.size) {
      for (const [msgId, overlay] of remoteOverlays) {
        const stored = room.messages.find(m => m.id === msgId)
        if (!stored?.remote || (stored.remote.status !== 'running' && stored.remote.status !== 'waiting-approval')) continue
        messages.push({
          id: msgId,
          status: stored.remote.status === 'waiting-approval' ? 'waiting-approval' : 'running',
          ...(overlay.text !== undefined ? { text: overlay.text } : {}),
          ...(overlay.liveActivity !== undefined ? { liveActivity: overlay.liveActivity } : {}),
          ...(overlay.toolCount !== undefined && overlay.toolCount > 0 ? { toolCount: overlay.toolCount } : {}),
        })
      }
    }
    roomLiveLastSentAt.set(roomId, Date.now())
    deps.emitRoomLive({
      roomId,
      revision: room.revision,
      liveRevision: live.liveRevision ?? 0,
      activeSpeakers: live.activeSpeakers ?? [],
      ...(live.savingAgentIds ? { savingAgentIds: live.savingAgentIds } : {}),
      messages,
    })
  }

  const scheduleRoomLive = (roomId: string, immediate = false): void => {
    if (closed || !deps.emitRoomLive) return
    const last = roomLiveLastSentAt.get(roomId) ?? 0
    const elapsed = Date.now() - last
    if (immediate || elapsed >= ROOM_LIVE_COALESCE_MS) {
      emitRoomLiveNow(roomId)
      return
    }
    if (!roomLiveTimers.has(roomId)) {
      const timer = setTimeout(() => {
        roomLiveTimers.delete(roomId)
        emitRoomLiveNow(roomId)
      }, ROOM_LIVE_COALESCE_MS - elapsed)
      timer.unref?.()
      roomLiveTimers.set(roomId, timer)
    }
  }

  const scheduleNativeRoomLive = (roomId: string): void => {
    if (closed || !deps.notifyRoomLive) return
    const last = roomNativeLiveLastSentAt.get(roomId) ?? 0
    const elapsed = Date.now() - last
    if (elapsed >= NATIVE_ROOM_LIVE_COALESCE_MS) {
      const existing = roomNativeLiveTimers.get(roomId)
      if (existing) {
        clearTimeout(existing)
        roomNativeLiveTimers.delete(roomId)
      }
      roomNativeLiveLastSentAt.set(roomId, Date.now())
      deps.notifyRoomLive(roomId, roomLiveRevisions.get(roomId) ?? 0)
      return
    }
    if (!roomNativeLiveTimers.has(roomId)) {
      const timer = setTimeout(() => {
        roomNativeLiveTimers.delete(roomId)
        if (closed || !deps.notifyRoomLive) return
        roomNativeLiveLastSentAt.set(roomId, Date.now())
        deps.notifyRoomLive(roomId, roomLiveRevisions.get(roomId) ?? 0)
      }, NATIVE_ROOM_LIVE_COALESCE_MS - elapsed)
      timer.unref?.()
      roomNativeLiveTimers.set(roomId, timer)
    }
  }

  /** Follows room work nobody awaits: a failure is logged here, except for a room deleted in the meantime. */
  const runInBackground = (task: Promise<void>): void => {
    const settled = task
      .catch(error => {
        if (error instanceof AppError && error.code === 'room-not-found') return
        context.log(`聊天室的回应没有记录：${errorText(error)}`)
      })
      .finally(() => background.delete(settled))
    background.add(settled)
  }

  /** What waits begins in a write nobody else repeats. One that fails takes everything back, so it is tried again. */
  const beginWhatWaits = (roomId: string, task: () => Promise<void>, againMs = 1_000): void =>
    runInBackground(
      task().catch((error: unknown) => {
        const again = setTimeout(() => {
          if (!closed && deps.store().get(roomId)) beginWhatWaits(roomId, task, Math.min(againMs * 2, 60_000))
        }, againMs)
        again.unref?.()
        throw error
      }),
    )

  const isRunCurrent = (run: ActiveRun): boolean => !closed && !run.cancelled && activeRuns.get(run.roomId)?.get(run.agentId) === run

  function checkDirectMention(
    room: AgentRoomRecord,
    triggerId: string | undefined,
    expected: DirectMentions,
    caller: DeviceCaller,
    target: string,
  ) {
    recheck(caller, 'view')
    recheck(caller, 'run')
    deps.agentAccess(caller, true)
    validateRoomReaders(expected, room)
    const source = room.messages.find(m => m.id === triggerId)
    const recipients = source?.mentions
    if (
      source?.author.kind !== 'person'
      || source.author.deviceId !== caller.device.id
      || source.plan
      || !recipients
      || recipients.length !== expected.responders.length
      || recipients.some((id, i) => id !== expected.responders[i])
      || !recipients.includes(target)
      || !localResponder(target)
    )
      throw new AppError(409, 'room-responder-changed', '回应人已不可用，请重新核对。')
  }

  // Checked again at the driver boundary, after asynchronous launch and permission checks.
  const authorizeRun = (run: ActiveRun, harnessId: string) => () => {
    if (!isRunCurrent(run)) throw new AppError(409, 'cancelled-before-send', '该回应已停止。')
    const room = deps.store().get(run.roomId)
    const member = room?.members.find(item => item.agentId === run.agentId)
    if (!room || !member || (member.harnessOverride ?? deps.findAgent(run.agentId)?.harnessId) !== harnessId)
      throw new AppError(409, 'agent-chat-changed', '该成员的运行方式已改变，请重试。')
    if (run.directMentions) {
      const trigger = room.messages.find(m => m.id === run.messageId)?.triggerMessageId
      checkDirectMention(room, trigger, run.directMentions, run.caller, run.agentId)
    } else checkReviewedDelivery(room, run.messageId, run.agentId, localResponder)
  }

  const armWatchdog = (run: ActiveRun): void => {
    if (run.watchdog) clearTimeout(run.watchdog)
    if (!isRunCurrent(run)) return
    run.watchdog = setTimeout(() => {
      delete run.watchdog
      if (isRunCurrent(run)) scheduleSync(run, true)
    }, WATCHDOG_MS)
    run.watchdog.unref?.()
  }

  const scheduleSync = (run: ActiveRun, immediate = false): void => {
    if (!isRunCurrent(run)) return
    if (run.inFlight) {
      run.dirty = true
      return
    }
    const elapsed = Date.now() - run.lastSyncedAt
    if (immediate || elapsed >= STREAM_THROTTLE_MS) {
      if (run.throttleTimer) {
        clearTimeout(run.throttleTimer)
        delete run.throttleTimer
      }
      runInBackground(syncRun(run))
      return
    }
    if (!run.throttleTimer) {
      run.throttleTimer = setTimeout(() => {
        delete run.throttleTimer
        if (isRunCurrent(run)) runInBackground(syncRun(run))
      }, STREAM_THROTTLE_MS - elapsed)
    }
  }

  /**
   * Has the messages waiting for a member answered once its session is done with work from outside the room. Each look
   * reads the session's summary, and a streaming turn reports every chunk, so events that come close together share one
   * look; whatever came after a look started gets another.
   */
  const lookForWaiting = (sessionId: string): void => {
    const owner = deferredPosts.size ? deps.store().membershipOf(sessionId) : undefined
    if (!owner || !deferredPosts.first(owner.roomId, owner.agentId)) return
    const running = waitingLooks.get(sessionId)
    if (running) {
      running.changed = true
      return
    }
    const look = { changed: true }
    waitingLooks.set(sessionId, look)
    const run = async (): Promise<void> => {
      try {
        while (look.changed && !closed && deferredPosts.first(owner.roomId, owner.agentId)) {
          look.changed = false
          const answering = answerDeferredPosts(owner.roomId, owner.agentId)
          runInBackground(answering)
          await answering
          await new Promise<void>(resolve => {
            setTimeout(resolve, STREAM_THROTTLE_MS).unref()
          })
        }
      } finally {
        waitingLooks.delete(sessionId)
      }
    }
    void run()
  }

  // Event-driven subscription directly onto SessionHub: zero 450ms polling!
  const unsubscribeHub = hub.subscribe(sessionId => {
    if (closed) return
    if (sessionId) {
      const run = sessionRuns.get(sessionId)
      if (!run) {
        lookForWaiting(sessionId)
        return
      }
      // Keep streaming chunks throttled, but settle terminal / approval transitions immediately without waiting out STREAM_THROTTLE_MS.
      if (hub.hasFastSummary(sessionId)) {
        void hub
          .fastListedTask(sessionId)
          .then(summary => {
            if (!isRunCurrent(run)) return
            scheduleSync(run, summary !== undefined && summary.status !== 'running')
          })
          .catch(() => {
            if (isRunCurrent(run)) scheduleSync(run)
          })
      } else {
        scheduleSync(run)
      }
      return
    }
    for (const run of sessionRuns.values()) scheduleSync(run)
  })

  /** A turn is queued before the write it belongs to is saved, and shown once the room holds the message it answers. */
  const waitingOf = (room: AgentRoomRecord): AgentRoomWaiting[] => [
    ...deferredPosts.of(room.id).flatMap(({ agentId, messageIds }) => {
      const messageId = messageIds.findLast(id => room.messages.some(m => m.id === id))
      return messageId ? [{ agentId, messageId }] : []
    }),
    ...deferredRelays.of(room.id).flatMap(({ agentId, triggerMessageId }) => {
      const from = room.messages.find(m => m.id === triggerMessageId)
      const settled = from && !(from.remote ? UNSETTLED_REMOTE_STATUSES.has(from.remote.status) : isUnsettledLocalRoomStatus(from.status))
      return settled && from.author.kind === 'agent' ? [{ agentId, messageId: triggerMessageId, fromAgentId: from.author.agentId }] : []
    }),
  ]

  const liveOf = (
    room: AgentRoomRecord,
    tasks?: readonly TaskSummary[] | ReadonlyMap<string, TaskSummary>,
    approvals?: readonly Approval[],
  ): RoomLiveProjection => {
    const byAgent = activeRuns.get(room.id)
    const activeSpeakers: AgentRoomActiveSpeaker[] = []
    const liveMessages = new Map<string, RoomLiveMessageOverlay>()
    const remoteHostSet = new Set<string>()
    for (const member of room.members) {
      const hostId = deps.findAgent(member.agentId)?.workComputer?.hostId
      if (hostId) remoteHostSet.add(hostId)
    }
    if (byAgent?.size) {
      for (const run of byAgent.values()) {
        if (run.cancelled) continue
        activeSpeakers.push({
          agentId: run.agentId,
          sessionId: run.sessionId,
          messageId: run.messageId,
          startedAt: run.startedAt,
          ...(run.liveActivity ? { activity: run.liveActivity } : {}),
          ...(run.toolCount > 0 ? { toolCount: run.toolCount } : {}),
          ...(run.waitingApproval ? { waitingApproval: true as const } : {}),
          ...(run.stuck ? { stuck: run.stuck } : {}),
        })
        if (run.liveText !== undefined || run.liveActivity !== undefined || run.toolCount > 0) {
          liveMessages.set(run.messageId, {
            ...(run.liveText !== undefined ? { text: run.liveText } : {}),
            ...(run.liveActivity !== undefined ? { liveActivity: run.liveActivity } : {}),
            ...(run.toolCount > 0 ? { toolCount: run.toolCount } : {}),
          })
        }
      }
    }
    // Project active/waiting remote-computer turns into activeSpeakers, ephemeral live overlays, & approval attention too.
    const cachedStatic = getRoomStaticProjection(room)
    const remoteOverlays = remoteLiveOverlays.get(room.id)
    const remoteApprovals: Array<{ hostId: string; messageId: string }> = []
    for (const msg of cachedStatic.activeRemoteMessages) {
      if (!msg.remote || msg.author.kind !== 'agent') continue
      if (!deps.findAgent(msg.author.agentId)) continue
      const overlay = remoteOverlays?.get(msg.id)
      if (overlay) liveMessages.set(msg.id, overlay)
      activeSpeakers.push({
        agentId: msg.author.agentId,
        sessionId: msg.remote.sessionId ?? '',
        messageId: msg.id,
        startedAt: msg.at,
        remoteHostId: msg.remote.hostId,
        ...(overlay?.liveActivity ? { activity: overlay.liveActivity } : {}),
        ...(overlay?.toolCount && overlay.toolCount > 0 ? { toolCount: overlay.toolCount } : {}),
        ...(msg.remote.status === 'waiting-approval' ? { waitingApproval: true as const } : {}),
      })
      if (msg.remote.status === 'waiting-approval') {
        remoteApprovals.push({ hostId: msg.remote.hostId, messageId: msg.id })
      }
    }
    const memberSessions = new Set(room.members.map(m => m.sessionId).filter((id): id is string => Boolean(id)))
    let attention: AgentRoomAttention | undefined
    const localApprovals = approvals && memberSessions.size ? approvals.filter(a => memberSessions.has(a.sessionId)) : []
    if (localApprovals.length || remoteApprovals.length) {
      if (localApprovals.length) {
        attention = {
          kind: 'approval',
          count: localApprovals.length + remoteApprovals.length,
          sessionId: localApprovals[0]!.sessionId,
        }
      } else {
        attention = {
          kind: 'approval',
          count: remoteApprovals.length,
          remoteHostId: remoteApprovals[0]!.hostId,
          messageId: remoteApprovals[0]!.messageId,
        }
      }
    }
    if (!attention && memberSessions.size) {
      for (const sid of memberSessions) {
        const count = deps.questionCount(sid)
        if (count) {
          attention = { kind: 'question', count, sessionId: sid }
          break
        }
      }
    }
    const held = heldStepsOf(room)
    if (!attention) {
      const toContinue = waitsForPerson(room, held)
      if (toContinue.length) attention = { kind: 'limit', count: toContinue.length, messageId: toContinue.at(-1)!.lineId }
    }
    if (!attention) {
      const failures = unseenRoomFailures(room, tasks, turnsStillDue(room, held))
      if (failures.length > 0) {
        attention = {
          kind: 'failed',
          count: failures.length,
          ...(failures[0]!.sessionId ? { sessionId: failures[0]!.sessionId } : {}),
          messageId: failures[0]!.messageId,
        }
      }
    }
    const liveRevision = roomLiveRevisions.get(room.id)
    const savingAgentIds: string[] = []
    for (const run of savingReplies) {
      if (run.roomId === room.id && !run.cancelled && room.members.some(member => member.agentId === run.agentId))
        savingAgentIds.push(run.agentId)
    }
    const remoteHosts = [...remoteHostSet]
    const waiting = waitingOf(room)
    return {
      attentionResolved: true,
      ...(held.length ? { held: held.map(step => step.lineId) } : {}),
      ...(atRelayLimit(room, held) ? { atRelayLimit: true } : {}),
      ...(activeSpeakers.length ? { activeSpeakers } : {}),
      ...(savingAgentIds.length ? { savingAgentIds } : {}),
      ...(waiting.length ? { waiting } : {}),
      ...(attention ? { attention } : {}),
      ...(liveRevision ? { liveRevision } : {}),
      ...(liveMessages.size ? { liveMessages } : {}),
      ...(remoteHosts.length ? { remoteHosts } : {}),
    }
  }

  const validateRoomAgent = (agentId: string): RoomAgentInfo => {
    const info = deps.findAgent(agentId)
    if (!info) throw new AppError(404, 'agent-not-found', '找不到所选 Agent。')
    return info
  }

  /** Who answers a message that `@`s nobody. */
  const ruleTargets = (room: AgentRoomRecord): string[] =>
    roomDefaultResponders(
      room.replies,
      room.members.map(m => m.agentId),
      id => {
        const info = deps.findAgent(id)
        return info !== undefined && !info.workComputer
      },
    )

  const quotedLocalResponder = (room: AgentRoomRecord, replyToId: string | undefined): string | undefined => {
    if (!replyToId) return undefined
    const quoted = room.messages.find(m => m.id === replyToId)
    if (!quoted || quoted.author.kind !== 'agent') return undefined
    const agentId = quoted.author.agentId
    return room.members.some(m => m.agentId === agentId) && localResponder(agentId) ? agentId : undefined
  }

  /** Quoting a local room member's reply without `@` addresses that member; other quotes keep the room's default rule. */
  const unaddressedTargets = (room: AgentRoomRecord, replyToId: string | undefined): string[] => {
    const quoted = quotedLocalResponder(room, replyToId)
    return quoted ? [quoted] : ruleTargets(room)
  }

  const checkDefaultResponder = (replies: AgentRoomReplies | undefined, memberIds: readonly string[]): void => {
    if (replies?.agentId && !memberIds.includes(replies.agentId))
      throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')
  }

  const validateLocalAgent = (agentId: string): RoomAgentInfo => {
    const info = validateRoomAgent(agentId)
    if (info.workComputer) throw new AppError(409, 'room-agent-remote', '其他电脑上的 Agent 需在那台电脑上更换运行方式或权限。')
    return info
  }

  const requireRemoteCaller = (caller: DeviceCaller, target?: { customAgentId: string; hostId: string; agentId: string }): void => {
    if (!deps.requireDesktop) {
      throw new AppError(403, 'local-only', '跨电脑委托仅在本机桌面端可用。')
    }
    deps.requireDesktop(caller)
    recheck(caller, 'view')
    deps.agentAccess(caller, true)
    if (target) {
      const info = deps.findAgent(target.customAgentId)
      if (info?.workComputer?.hostId !== target.hostId || info?.workComputer?.agentId !== target.agentId) {
        throw new AppError(409, 'post-target-gone', '这个 Agent 绑定的其他电脑已变化，请重新选择。')
      }
    }
  }

  /** Only the desktop app on this computer reaches other computers. */
  const sendsElsewhere = (caller: DeviceCaller): boolean => {
    try {
      deps.requireDesktop?.(caller)
      return deps.requireDesktop !== undefined
    } catch {
      return false
    }
  }

  const resolveRosterForPrompt = (
    caller: DeviceCaller,
    room: AgentRoomRecord,
    recipientId: string,
  ): { recipient: RoomPromptRosterItem; roster: RoomPromptRosterItem[]; names: Map<string, string> } => {
    const names = new Map<string, string>()
    const roster: RoomPromptRosterItem[] = []
    for (const member of room.members) {
      const info = deps.findAgent(member.agentId)
      const name = info?.name ?? (member.agentId === GENERAL_AGENT_ID ? '通用' : 'Agent')
      names.set(member.agentId, name)
      const resolved = info?.workComputer
        ? { harnessLabel: '其他电脑' }
        : info
          ? (() => {
              try {
                return deps.resolveMemberHarness(caller, member.agentId, {
                  ...(member.harnessOverride ? { harnessId: member.harnessOverride } : {}),
                  ...(member.modelOverride ? { model: member.modelOverride } : {}),
                  ...(member.modeOverride ? { mode: member.modeOverride } : {}),
                })
              } catch {
                return { harnessLabel: member.harnessOverride ?? info.harnessId }
              }
            })()
          : { harnessLabel: member.harnessOverride ?? 'unknown' }
      roster.push({
        agentId: member.agentId,
        name,
        ...(info?.description ? { duty: info.description } : {}),
        harnessLabel: resolved.harnessLabel,
        isSelf: member.agentId === recipientId,
      })
    }
    const recipient = roster.find(item => item.isSelf) ?? roster[0]!
    return { recipient, roster, names }
  }

  async function upgradeRunToWorktree(run: ActiveRun): Promise<void> {
    if (!isRunCurrent(run) || !run.canUpgradeWorktree || run.upgradingWorktree || !run.launchContext) return
    const ctx = run.launchContext
    const oldSessionId = run.sessionId
    run.upgradingWorktree = true
    run.canUpgradeWorktree = false
    run.worktreeRequested = false
    run.upgradedWorktree = true
    if (run.throttleTimer) {
      clearTimeout(run.throttleTimer)
      delete run.throttleTimer
    }
    if (run.watchdog) {
      clearTimeout(run.watchdog)
      delete run.watchdog
    }
    if (oldSessionId && sessionRuns.get(oldSessionId) === run) {
      sessionRuns.delete(oldSessionId)
    }

    run.phase = 'starting'
    run.sessionId = ''
    run.priorMessageIds = new Set()
    run.waitingApproval = false
    run.liveText = ''
    run.liveActivity = '正在准备工作树…'
    run.toolCount = 0
    bumpLiveRevision(run.roomId)
    scheduleRoomLive(run.roomId, true)
    scheduleNativeRoomLive(run.roomId)

    let turnAttachmentIds: string[] = []
    let newlyCreatedSessionId: string | undefined
    const store = deps.store()
    try {
      if (oldSessionId) {
        if (store.get(run.roomId)) {
          await store
            .update(
              run.roomId,
              current => ({
                ...current,
                members: current.members.map(m => {
                  if (m.agentId !== run.agentId || m.sessionId !== oldSessionId) return m
                  const { sessionId: _oldSid, lastSeenMessageId: _oldCursor, ...rest } = m
                  return rest
                }),
              }),
              { touchUpdatedAt: false },
            )
            .catch(() => {})
        }
        await deps.retireSession(oldSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
      }
      if (run.cancelled || closed || !isRunCurrent(run)) return

      recheck(run.caller, 'run')
      deps.agentAccess(run.caller, true)
      const room = store.get(run.roomId)
      if (!room || run.cancelled || closed || !isRunCurrent(run)) return
      if (!room.workspaceId || room.workspaceId === 'default') {
        throw new AppError(409, 'workspace-unavailable', '当前聊天室未关联项目，无法创建独立工作树。')
      }
      const member = room.members.find(m => m.agentId === run.agentId)
      if (!member) throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')
      const projectName = deps.projectName(room.workspaceId)
      const resolved = deps.resolveMemberHarness(run.caller, run.agentId, {
        ...(member.harnessOverride ? { harnessId: member.harnessOverride } : {}),
        ...(member.modelOverride ? { model: member.modelOverride } : {}),
        ...(member.modeOverride ? { mode: member.modeOverride } : {}),
      })
      const { recipient, roster, names } = resolveRosterForPrompt(run.caller, room, run.agentId)
      const historyWithoutPlaceholders = room.messages.filter(m => !ctx.placeholderIds.has(m.id))
      const wtTrigger = turnTrigger(room, run.messageId, historyWithoutPlaceholders, ctx)
      const wtTurnCtx = promptContextForTurn(room, run.messageId, run.agentId, names, 'full', ctx.isRelay)
      const wtDiffs = await collectUpstreamDiffs(room, run.messageId, wtTurnCtx.turnKind, names, wtTrigger?.excerptOnly)
      const prompt = buildRoomTurnPrompt({
        ...wtTrigger,
        ...wtTurnCtx,
        ...(wtDiffs?.length ? { upstreamDiffs: wtDiffs } : {}),
        room,
        ...(projectName ? { projectName } : {}),
        worktreeState: 'active',
        recipient,
        roster,
        recentMessages: historyWithoutPlaceholders,
        agentNames: names,
        ...(ctx.sessionBriefs?.length ? { sessionBriefs: ctx.sessionBriefs } : {}),
        ...(ctx.fileRefs?.length ? { fileRefs: ctx.fileRefs } : {}),
        ...(ctx.replyTo ? { replyTo: ctx.replyTo } : {}),
        isRelay: ctx.isRelay,
        mode: 'full',
      })

      const wtTurnReqId = derivedUuid(['agent-room-wt-turn', room.id, run.messageId])
      run.turnRequestId = wtTurnReqId
      await audited({
        action: 'agent.room.posted',
        actor: actorOf(run.caller),
        detail: {
          roomId: room.id,
          messageId: run.messageId,
          authorKind: 'agent',
          targetAgentId: run.agentId,
          relayDepth: run.relayDepth,
          textHash: sha256Hex(prompt),
        },
      })
      if (run.cancelled || closed || !isRunCurrent(run)) return

      if (ctx.attachments?.length && deps.cloneRoomAttachmentsForTurn) {
        turnAttachmentIds = await deps.cloneRoomAttachmentsForTurn(
          run.caller,
          room.id,
          `${run.messageId}:wt`,
          run.agentId,
          ctx.attachments,
          { harnessId: resolved.harnessId, ...(resolved.model ? { model: resolved.model } : {}) },
          undefined,
        )
      }
      if (run.cancelled || closed || !isRunCurrent(run)) {
        if (turnAttachmentIds.length) await deps.releaseTurnAttachments?.(run.caller, turnAttachmentIds).catch(() => {})
        return
      }

      const started = await deps.startMemberSession(undefined, undefined, run.caller, {
        authorizeMention: authorizeRun(run, resolved.harnessId),
        roomId: room.id,
        roomTitle: room.title,
        agentId: run.agentId,
        agentName: ctx.agentName,
        harnessId: resolved.harnessId,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.config?.length ? { config: resolved.config } : {}),
        workspaceId: room.workspaceId,
        worktree: true,
        prompt,
        ...(turnAttachmentIds.length ? { attachmentIds: turnAttachmentIds } : {}),
        requestId: wtTurnReqId,
      })
      newlyCreatedSessionId = started.sessionId
      if (isRunCurrent(run)) run.sessionId = newlyCreatedSessionId

      if (run.cancelled || closed || !isRunCurrent(run) || !store.get(run.roomId)) {
        await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
        if (turnAttachmentIds.length) {
          await deps.releaseTurnAttachments?.(run.caller, turnAttachmentIds).catch(() => {})
        }
        return
      }

      const activeSessionId = newlyCreatedSessionId
      const seenMessageId = historyWithoutPlaceholders.at(-1)?.id
      let wtActivated = false
      await store.update(run.roomId, current => {
        if (run.cancelled || closed || !isRunCurrent(run)) return undefined
        const targetMsg = current.messages.find(m => m.id === run.messageId)
        if (!targetMsg || !isUnsettledLocalRoomStatus(targetMsg.status)) return undefined
        wtActivated = true
        return {
          ...current,
          members: current.members.map(m =>
            m.agentId === run.agentId
              ? {
                  ...m,
                  sessionId: activeSessionId,
                  ...(seenMessageId ? { lastSeenMessageId: seenMessageId } : {}),
                }
              : m,
          ),
          messages: current.messages.map(msg =>
            msg.id === run.messageId && msg.author.kind === 'agent'
              ? {
                  ...msg,
                  author: { ...msg.author, harnessId: resolved.harnessId, sessionId: activeSessionId },
                  sideSessionId: activeSessionId,
                  status: 'running',
                }
              : msg,
          ),
        }
      })
      if (!wtActivated || run.cancelled || closed || !isRunCurrent(run)) {
        await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
        if (turnAttachmentIds.length) {
          await deps.releaseTurnAttachments?.(run.caller, turnAttachmentIds).catch(() => {})
        }
        return
      }

      run.upgradingWorktree = false
      run.liveText = undefined
      activateRun(run, activeSessionId, new Set())
      bumpLiveRevision(run.roomId)
      scheduleRoomLive(run.roomId, true)
      deps.notifyChanged()
      run.dirty = true
    } catch (cause) {
      run.upgradingWorktree = false
      if (turnAttachmentIds.length) {
        await deps.releaseTurnAttachments?.(run.caller, turnAttachmentIds).catch(() => {})
      }
      if (newlyCreatedSessionId) {
        await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
      }
      if (run.cancelled || closed || !isRunCurrent(run)) return
      settling.add(run.messageId)
      try {
        unregisterRun(run)
        await failTurn(run, '未能准备工作树', cause)
      } finally {
        settling.delete(run.messageId)
        takeUpWaiting(run)
      }
    }
  }

  async function syncRun(run: ActiveRun): Promise<void> {
    if (!isRunCurrent(run) || run.phase !== 'running' || !run.sessionId || run.inFlight) return
    run.inFlight = true
    run.dirty = false
    run.lastSyncedAt = Date.now()
    try {
      const detail = await hub.detail(run.sessionId).catch(() => undefined)
      if (!detail || !isRunCurrent(run)) return
      const status = detail.summary.status
      const telemetry = inspectTurn(detail, run.priorMessageIds)
      const shouldUpgradeWorktree =
        run.canUpgradeWorktree === true
        && !run.upgradingWorktree
        && (run.worktreeRequested === true
          || (telemetry.assistantText !== undefined && hasRoomEnterWorktreeMarker(telemetry.assistantText)))
      if (shouldUpgradeWorktree) {
        const upgradePromise = upgradeRunToWorktree(run)
        run.startup = upgradePromise
        await upgradePromise
        return
      }
      if (ACTIVE_TASK_STATUSES.has(status)) {
        const holdMarkerPrefix =
          telemetry.assistantText !== undefined
          && ((run.canUpgradeWorktree === true && holdsPendingWorktreeMarkerPrefix(telemetry.assistantText))
            || holdsPendingRoomMarkerPrefix(telemetry.assistantText, [ROOM_NO_REPLY_MARKER]))
        const cleanedText = !holdMarkerPrefix && telemetry.assistantText ? cleanRoomReply(telemetry.assistantText) : ''
        const nextText = standardRoomPreview(detail, run) || cleanedText || (run.liveText !== undefined ? '' : undefined)
        const nextWaitingApproval = status === 'waiting-approval'
        const hasQuestions = deps.questionCount(run.sessionId) > 0
        const nextStuck = !nextWaitingApproval && !hasQuestions ? stuckOf(detail.summary, telemetry.turnTools, now()) : undefined
        // Waiting without a card to approve is a question; the session lists it a moment later.
        const nextActivity =
          nextWaitingApproval && detail.approvals.length > 0
            ? '需要你审批'
            : nextWaitingApproval || hasQuestions
              ? '需要你回答'
              : nextStuck === 'failing'
                ? '可能卡住 · 同一调用连续失败'
                : nextStuck === 'quiet'
                  ? '可能卡住 · 长时间无新进展'
                  : telemetry.activeTool
                    ? `正在执行 ${telemetry.activeTool}`
                    : undefined
        const attentionChanged = nextWaitingApproval !== run.waitingApproval || nextStuck !== run.stuck
        const changed =
          attentionChanged || nextText !== run.liveText || nextActivity !== run.liveActivity || telemetry.toolCount !== run.toolCount
        run.liveText = nextText
        run.liveActivity = nextActivity
        run.toolCount = telemetry.toolCount
        run.waitingApproval = nextWaitingApproval
        run.stuck = nextStuck
        armWatchdog(run)
        if (changed) {
          bumpLiveRevision(run.roomId)
          scheduleRoomLive(run.roomId, attentionChanged)
          if (!attentionChanged) scheduleNativeRoomLive(run.roomId)
          // Only structural attention transitions (entering/leaving waiting-approval or stuck) need a global snapshot refresh;
          // ordinary token/tool streaming stays on `agent-room.live` (web) and `tasks-invalidated.roomLive` (native).
          if (attentionChanged || (!deps.emitRoomLive && !deps.notifyRoomLive)) {
            deps.notifyChanged()
          }
        }
        return
      }
      await settleRun(run, detail, telemetry)
    } finally {
      run.inFlight = false
      if (run.dirty && isRunCurrent(run)) {
        run.dirty = false
        scheduleSync(run)
      }
    }
  }

  function localResponder(id: string) {
    const agent = deps.findAgent(id)
    return !!agent?.available && !agent.workComputer
  }

  const nameOf = (agentId: string): string | undefined => deps.findAgent(agentId)?.name
  const speakerOf = (message: AgentRoomMessage): string =>
    message.author.kind === 'agent' ? (nameOf(message.author.agentId) ?? message.author.agentName ?? 'Agent') : '用户'
  const namesOf = (agentIds: readonly string[]): string => agentIds.flatMap(id => nameOf(id) ?? []).join('、')

  /** A member that did not finish, or one on another computer that has been out of reach for ten minutes. */
  const isFailedReply = (message: AgentRoomRecord['messages'][number]): boolean => roomReplyState(message, { nowMs: now() }) === 'bad'

  /** Why a reply may not hand work to a member on another computer, or nothing when it may. */
  const keptHere = (room: AgentRoomRecord, reply: AgentRoomMessage): string | undefined => {
    if (reply.remote) return '其他电脑上的成员不会自动转交跨电脑成员'
    const { excerptOnly, reviewed } = roomTurnScope(room.messages, reply.id)
    // Nothing on another computer would keep a turn to the excerpt that was shared.
    return excerptOnly ? '摘录评审不转交其他电脑' : reviewed ? '这一轮只由这台电脑上的成员回应' : undefined
  }

  function ruleOptions(room: AgentRoomRecord) {
    return {
      isLocalMember: localResponder,
      mayCall: (reply: AgentRoomMessage, id: string) => !deps.findAgent(id)?.workComputer || keptHere(room, reply) === undefined,
      nowMs: now(),
      queue: queueOf(room.id),
    }
  }

  /** A reply from another computer wakes somebody only in the project it was asked for. */
  const isInScope = (room: AgentRoomRecord, reply: Parameters<NonNullable<HeldRoomStepOptions['mayGoOnFrom']>>[0]): boolean =>
    !reply.remote
    || (room.syncRemoteReplies !== false
      && reply.remoteDispatch?.syncReply === true
      && reply.remoteDispatch.workspaceId === room.workspaceId)

  /** The stopped steps this room can still go on with. Worked out on each read and never stored. */
  function heldStepsOf(room: AgentRoomRecord): HeldRoomStep[] {
    return heldRoomSteps(room, {
      ...ruleOptions(room),
      agentExists: id => deps.findAgent(id) !== undefined,
      mayGoOnFrom: reply => isInScope(room, reply),
    })
  }

  /** The same without a pause: what the person will find once they switch automatic replies on again. */
  const heldBehindPause = ({ pausedReason: _pause, ...room }: AgentRoomRecord): HeldRoomStep[] => heldStepsOf({ ...room, autoRelay: true })

  /** Whether the room shows as having reached its limit: a step waits only for that, and no other pause comes first. */
  const atRelayLimit = (room: AgentRoomRecord, held = heldStepsOf(room)): boolean => relaysMayRun(room) && held.some(step => step.limited)

  /** Whether somebody is answering what the person asked last, or will as soon as they are free. */
  const isRoomBusy = (room: AgentRoomRecord): boolean => {
    if (roomRunsOf(room.id)?.size || deferredPosts.of(room.id).length || deferredRelays.of(room.id).length) return true
    // A reply that is being recorded has left the runs, and what follows it is not decided yet.
    if (settling.size && room.messages.some(m => settling.has(m.id))) return true
    const { unsettled, waitsUntil } = getRoomStaticProjection(room)
    return unsettled || remotePlaces.has(room.id) || (waitsUntil !== undefined && now() < waitsUntil)
  }

  /** The steps nothing but the person can move on. What stopped before they spoke last is theirs to leave. */
  function waitsForPerson(room: AgentRoomRecord, held: readonly HeldRoomStep[]): readonly HeldRoomStep[] {
    if (!held.length || isRoomBusy(room)) return []
    const { lastAskedIdx } = getRoomStaticProjection(room)
    const sinceThen = new Set(room.messages.slice(lastAskedIdx + 1).map(m => m.id))
    return held.filter(step => sinceThen.has(step.lineId))
  }

  /** Decided turns that have not begun, whatever they wait for. */
  const turnsStillDue = (room: AgentRoomRecord, held: readonly HeldRoomStep[]): RoomQueuedTurn[] => [
    ...queueOf(room.id),
    ...held.flatMap(step => step.targets),
  ]

  /** What was still to begin with members that leave, or because one of them asked for it: queued, or waiting for the person. */
  function takeTurnsOf(room: AgentRoomRecord, isTheirs: (agentId: string) => boolean, follow: Follow): TakenTurn[] {
    const concerns = (turn: RoomQueuedTurn): boolean => {
      const author = room.messages.find(m => m.id === turn.triggerMessageId)?.author
      return isTheirs(turn.agentId) || (author?.kind === 'agent' && isTheirs(author.agentId))
    }
    const held = heldBehindPause(room).flatMap(step => step.targets)
    const posts = deferredPosts.take(room.id, p => isTheirs(p.agentId))
    const relays = deferredRelays.take(room.id, concerns)
    follow.undo.push(posts.putBack, relays.putBack)
    return [...posts.taken.map(takenPost), ...relays.taken, ...held.filter(concerns)]
  }

  /**
   * The replies of members that leave whose batch goes on without them: what is still under way elsewhere, and a failure
   * in what the person asked last, which nobody can try again now.
   */
  const repliesLeftBehind = (room: AgentRoomRecord, isTheirs: (agentId: string) => boolean): string[] =>
    room.messages.flatMap(m => {
      if (m.author.kind !== 'agent' || !isTheirs(m.author.agentId)) return []
      const state = roomReplyState(m, { nowMs: now() })
      return (m.remote && state === 'unsettled') || (state === 'bad' && isLatestRoomTask(room.messages, m)) ? [m.id] : []
    })

  /** A failure holds the room only while the member that failed is there to be asked again. */
  function withoutFailurePause(room: AgentRoomRecord): AgentRoomRecord {
    if (room.pausedReason !== 'error') return room
    const latest = room.messages.filter(m => isLatestRoomTask(room.messages, m))
    const failed = room.members.some(({ agentId }) => {
      const last = latest.findLast(m => m.author.kind === 'agent' && m.author.agentId === agentId)
      return last !== undefined && isFailedReply(last)
    })
    if (failed) return room
    const { pausedReason: _lifted, ...rest } = room
    return rest
  }

  /** The replies that waited for these steps together with whoever the steps were for. */
  const siblingsOf = (room: AgentRoomRecord, steps: readonly HeldRoomStep[]): string[] =>
    steps.flatMap(({ targets }) =>
      targets.flatMap(turn => room.messages.findLast(m => m.author.kind === 'agent' && inSameRoomBatch(m, { ...m, ...turn }))?.id ?? []),
    )

  /** Stopping everything also ends the steps that had stopped before. What the room said about them stays. */
  function withoutHeldSteps(room: AgentRoomRecord, steps: readonly HeldRoomStep[]): AgentRoomRecord {
    const lines = new Set(steps.map(step => step.lineId))
    if (!lines.size) return room
    const messages = room.messages.map(m => {
      if (!lines.has(m.id)) return m
      const { letter: _letter, triggerMessageId: _trigger, ...line } = m
      return line
    })
    return { ...room, messages }
  }

  /** Which step has not begun, and why when the person could not tell from the room. */
  function stopText(
    room: AgentRoomRecord,
    from: AgentRoomMessage,
    reason: RoomWakeReason,
    targets: readonly string[],
    why?: string,
  ): string {
    const to = namesOf(targets) || '下一位成员'
    const because = why ? `，${why}` : ''
    if (reason === 'call') return `${speakerOf(from)} 想交给 ${to}${because}，还没有开始。`
    return reason === 'gather'
      ? `同批成员已答完${because}，还没有由 ${to} 收拢结论。`
      : `${settledText(room, from)}${because}，还没有交回 ${to}。`
  }

  /** How the batch of a reply that goes back to whoever asked has ended. */
  function settledText(room: AgentRoomRecord, from: AgentRoomMessage): string {
    const batch = room.messages.filter(m => inSameRoomBatch(m, from))
    const ids = [...new Set(batch.map(m => (m.author.kind === 'agent' ? m.author.agentId : '')))]
    if (!roomBatchReplies(room.messages, from).length) return `${namesOf(ids) || speakerOf(from)} 没有完成`
    return ids.length > 1 ? '同批成员已答完' : `${speakerOf(from)} ${isFailedReply(from) ? '没有完成' : '已完成'}`
  }

  /** The line the person can continue from. Its trigger is the reply the step answers to. */
  function stopLine(from: AgentRoomMessage, text: string, at: string): AgentRoomMessage {
    return { id: newRoomMessageId(), at, author: { kind: 'system' }, letter: 'handoff', triggerMessageId: from.id, text }
  }

  /** A reply's `@` that woke nobody, so no hand-off disappears silently. Without a reason the member is out of reach. */
  function notAnsweredText(from: AgentRoomMessage, targets: readonly string[], why?: string): string | undefined {
    const to = namesOf(targets)
    const because = why ? `${why}，对方` : '对方当前不在本机聊天室或暂不可用，'
    return to ? `${speakerOf(from)} @ 了 ${to}，但${because}没有回应。需要的话直接 @ ${to}。` : undefined
  }

  /** An order arranged by hand is not taken up again once it has ended. */
  function orderEndedText(from: AgentRoomMessage, next: readonly string[], why: string): string | undefined {
    const to = namesOf(next)
    return to ? `你安排的接力停在 ${speakerOf(from)} 这里：${why}，${to} 没有接着回应。需要的话直接 @ ${to}。` : undefined
  }

  /** What the person's own pause kept from happening. They chose it, so there is nothing to continue. */
  function withPausedStep(
    room: AgentRoomRecord,
    from: AgentRoomMessage,
    reason: RoomWakeReason,
    targets: readonly string[],
    why = room.pausedReason === 'manual' ? '你停止了全部回应' : '自动回应已暂停',
  ): AgentRoomRecord {
    const to = namesOf(targets)
    if (!to) return room
    if (reason === 'call') {
      const ordered = roomRootOf(room.messages, from)?.plan?.mode === 'relay'
      return withNote(room, ordered ? orderEndedText(from, targets, why) : notAnsweredText(from, targets, why))
    }
    const asked = reason === 'gather' ? withUnansweredCalls(room, from, why) : room
    if (asked !== room) return asked
    return withNote(
      room,
      reason === 'gather'
        ? `同批成员已答完，但${why}，没有由 ${to} 收拢结论。需要的话直接 @ ${to}。`
        : `${settledText(room, from)}，但${why}，没有交回 ${to}。需要的话直接 @ ${to}。`,
    )
  }

  function withLine(room: AgentRoomRecord, line: AgentRoomMessage): AgentRoomRecord {
    const last = room.messages.at(-1)
    if (last?.author.kind === 'system' && last.text === line.text && last.triggerMessageId === line.triggerMessageId) return room
    return { ...room, messages: [...room.messages, line] }
  }

  /** Something the room says and offers nothing for. Once is enough until the person asks for something again. */
  function withNote(room: AgentRoomRecord, text: string | undefined): AgentRoomRecord {
    if (!text) return room
    const lastAsked = room.messages.findLastIndex(isRoomRequest)
    const said = room.messages.some((m, i) => i > lastAsked && m.author.kind === 'system' && m.text === text)
    return said ? room : { ...room, messages: [...room.messages, systemLine(text)] }
  }

  /** The `@`s of a batch's replies that wake nobody, so no hand-off disappears silently. Whoever began is not among them. */
  function withUnansweredCalls(room: AgentRoomRecord, settled: AgentRoomMessage, why: string): AgentRoomRecord {
    let record = room
    for (const reply of room.messages) {
      if (reply.status !== 'completed' || !inSameRoomBatch(reply, settled)) continue
      const turn = { triggerMessageId: reply.id, relayDepth: (reply.relayDepth ?? 0) + 1 }
      const ids = roomCallsOf(room.messages, reply).filter(agentId => !roomTurnBegan(room.messages, { ...turn, agentId }, []))
      record = withNote(record, notAnsweredText(reply, ids, why))
    }
    return record
  }

  /** The members a reply hands work to that it cannot reach from here. It goes on as if it had not named them. */
  function withOutOfReachNoted(room: AgentRoomRecord, settled: AgentRoomMessage): AgentRoomRecord {
    const [reply, other] = roomBatchReplies(room.messages, settled)
    if (!reply || other || isFailedReply(reply)) return room
    const ids = roomCallsOf(room.messages, reply).filter(id => deps.findAgent(id)?.workComputer)
    const why = ids.length ? keptHere(room, reply) : undefined
    if (!why) return room
    const names = namesOf(ids)
    const text = reply.remote ? `${speakerOf(reply)} @ 了 ${names}，${why}。需要的话直接 @ ${names}。` : notAnsweredText(reply, ids, why)
    return withNote(room, text)
  }

  interface RemoteRelay {
    info: RoomAgentInfo & { workComputer: { hostId: string; agentId: string } }
    relayDepth: number
  }

  /** A step that waited for busy members, and everybody it was for. */
  interface QueuedStep {
    from: AgentRoomMessage
    reason: RoomWakeReason
    to: string[]
  }

  /** The turns of one step that a saved record has given a place, or will once their hand-over is on record. */
  interface RoomStepStart {
    from: AgentRoomMessage
    reason: RoomWakeReason
    caller: DeviceCaller
    localPlans: LocalPlaceholderPlan[]
    localRuns?: Map<string, ActiveRun>
    localRelayDepth: number
    remoteRelays: RemoteRelay[]
    /** What the members on other computers are sent. */
    remoteText: string
    /** Their place in the room is written, or never will be. */
    releaseRemote: () => void
  }

  /** What one write sets going. It begins once the write is saved, and all of it is taken back when that fails. */
  interface Follow {
    steps: RoomStepStart[]
    undo: Array<() => void>
    /** Nothing begins with this write: what is due waits for the person, and the line says this. */
    rests?: string
  }

  /** Writes the room, then starts what that write decided. Returns the room as it is by then. */
  async function writeRoom(
    roomId: string,
    change: (current: AgentRoomRecord, at: string, follow: Follow) => AgentRoomRecord | undefined,
    options: Parameters<AgentRoomStore['update']>[2] & { saved?: () => void | Promise<void> } = {},
  ): Promise<AgentRoomRecord> {
    const follow: Follow = { steps: [], undo: [] }
    const { saved: whenSaved, ...storeOptions } = options
    let record: AgentRoomRecord
    try {
      record = await deps.store().update(roomId, (current, at) => change(current, at, follow), storeOptions)
    } catch (error) {
      for (const back of follow.undo.toReversed()) back()
      throw error
    }
    await whenSaved?.()
    for (const step of follow.steps) await startStep(roomId, step)
    return deps.store().get(roomId) ?? record
  }

  /**
   * Decides what follows once a reply has settled, in the same write that settles it, and returns the room with it. Turns
   * that begin are given their place here and start once the write is saved. A step that may not begin leaves a line.
   */
  function advanceRoom(input: {
    /** The room as this write leaves it, with the reply already settled. */
    record: AgentRoomRecord
    settledMessageId: string
    /** Whose permission the next turns run with. Without one the step waits for the person. */
    caller: DeviceCaller | undefined
    at: string
    follow: Follow
    /** This turn waited for a busy member. Its step is looked at again, and only what has not begun without them begins. */
    queued?: RoomQueuedTurn
    /** The stopped step the person lets go on. What keeps it from beginning is thrown, for them to read. */
    resumed?: HeldRoomStep
    /** The person stopped whoever was asked: that ends it, and nothing is offered. */
    stopped?: boolean
  }): AgentRoomRecord {
    const { at, caller, follow, queued, resumed } = input
    let { record } = input
    const settled = record.messages.find(m => m.id === input.settledMessageId)
    if (settled?.author.kind !== 'agent') return record
    const options = ruleOptions(record)
    // A step that waits for the person is waited for like one that waits for a busy member. One they let go on, taken from
    // the queue just now, no longer waits for them: its line counts as open again only because it has not begun yet.
    if (!resumed) {
      const waiting = heldStepsOf(record).flatMap(held => held.targets)
      options.queue.push(...(queued ? waiting.filter(turn => turn.triggerMessageId !== settled.id) : waiting))
    }
    if (!resumed && !queued) {
      if (roomBatchWentOn(record.messages, settled, new Set(options.queue.map(q => q.triggerMessageId)), record.members)) return record
      record = withCallCount(withFailurePause(record, settled), settled)
    }
    const said = (text: string | undefined): AgentRoomRecord => withNote(record, text)
    const step: NextRoomStep = resumed
      ? { kind: 'wake', reason: resumed.reason, targets: resumed.targets, triggerMessageId: resumed.targets[0]!.triggerMessageId }
      : roomStepAfter(record, settled.id, {
          ...options,
          resumed: queued !== undefined,
          callDecided: queued !== undefined && queued.relayDepth > (settled.relayDepth ?? 0),
        })

    if (step.kind === 'wait') return record
    if (step.kind === 'plan') {
      // In an order arranged by hand, whoever comes last ends it.
      if (roomRootOf(record.messages, settled)?.plan?.mode === 'relay') return record
      return said(notAnsweredText(settled, roomCallsOf(record.messages, settled), '本轮已按选定的回应人执行'))
    }
    if (step.kind === 'done') {
      record = withOutOfReachNoted(record, settled)
      const members = new Set(record.members.map(m => m.agentId))
      const missing = step.responderIds.length === 1 ? roomCallsOf(record.messages, settled).filter(id => !members.has(id)) : []
      return said(notAnsweredText(settled, missing))
    }
    if (step.kind === 'stop') {
      const next = step.nextAgentIds ?? []
      if (step.reason === 'failed') return withUnansweredCalls(record, settled, '本轮有成员没有完成')
      if (step.reason === 'caller-left') {
        const left = record.messages.findLast(m => m.author.kind === 'agent' && m.author.agentId === step.callerAgentId)
        return said(`${left ? speakerOf(left) : '派活成员'} 已不在聊天室，结果停在这里。`)
      }
      if (step.reason === 'no-local-gatherer') return said('同批成员都已回复，但没有这台电脑上的成员可以收拢结论。')
      if (step.reason === 'audience-changed') return said('聊天室的项目或成员已变化，后续自动接力没有执行。')
      if (step.reason === 'superseded') return said(orderEndedText(settled, next, '你发了新消息'))
      if (step.reason === 'next-unavailable') return said(orderEndedText(settled, next, '对方暂不可用'))
      if (step.reason === 'origin-gone') return said('这一轮最早的消息已不在聊天室里，后续没有自动接力。')
      return record
    }

    const { triggerMessageId } = step
    if (queued) {
      const waitedFor = step.targets.some(t => t.agentId === queued.agentId && t.relayDepth === queued.relayDepth)
      // The room changed while it waited and calls for something else now, which is decided like any other step.
      if (triggerMessageId !== queued.triggerMessageId || !waitedFor)
        return advanceRoom({ record, settledMessageId: settled.id, caller, at, follow })
    }
    if (step.kind === 'hold' && step.reason === 'unanswered' && input.stopped) return record
    const targets = queued
      ? step.targets.filter(t => !roomTurnBegan(record.messages, { ...t, triggerMessageId }, options.queue))
      : step.targets
    if (!targets.length) return record
    if (!resumed) record = withOutOfReachNoted(record, settled)
    const reason = step.kind === 'hold' ? step.wakeReason : step.reason
    const from = record.messages.find(m => m.id === triggerMessageId)!
    /** Everybody it was still to begin with. Those kept for busy members rest with the others, or each would leave a line. */
    const everybody = (): string[] => {
      const { relayDepth } = targets[0]!
      const kept = deferredRelays.take(record.id, r => r.triggerMessageId === triggerMessageId && r.relayDepth === relayDepth)
      follow.undo.push(kept.putBack)
      const ids = new Set([...targets, ...kept.taken].map(t => t.agentId))
      return step.targets.flatMap(t => (ids.has(t.agentId) ? [t.agentId] : []))
    }
    const waits = (why?: string): AgentRoomRecord => withLine(record, stopLine(from, stopText(record, from, reason, everybody(), why), at))
    const refused = (error: unknown, lead = RELAY_FAILED_LEAD): AgentRoomRecord => {
      if (resumed) throw error
      everybody()
      return withLine(record, stopLine(from, `${lead}${errorText(error)}`, at))
    }
    if (relaysOffByPerson(record)) return withPausedStep(record, from, reason, everybody())
    if (!isInScope(record, from)) return withPausedStep(record, from, reason, everybody(), '聊天室已更换项目')
    if (step.kind === 'hold') {
      const why = step.reason === 'relay-limit' ? `已连续回应 ${record.relayLimit} 轮` : '你刚发了新消息'
      return waits(step.reason === 'unanswered' ? undefined : why)
    }
    if (!relaysMayRun(record)) return waits('有成员没有完成')
    const rests = follow.rests ?? restingWhy(record)
    if (rests !== undefined) return waits(rests)
    if (!caller) return waits()
    try {
      recheck(caller, 'run')
      deps.agentAccess(caller, true)
    } catch (error) {
      return refused(resumed ? error : new Error(RELAY_NO_ACCESS))
    }

    const local: RoomStepTarget[] = []
    const unavailable: RoomStepTarget[] = []
    let remoteRelays: RemoteRelay[] = []
    for (const target of targets) {
      const info = deps.findAgent(target.agentId)
      if (info?.workComputer) remoteRelays.push({ info: { ...info, workComputer: info.workComputer }, relayDepth: target.relayDepth })
      else (info?.available ? local : unavailable).push(target)
    }
    const elsewhere = remoteRelays.map(r => r.info.id)
    if (elsewhere.length && !sendsElsewhere(caller)) {
      if (resumed && !local.length) requireRemoteCaller(caller)
      remoteRelays = []
    } else elsewhere.length = 0
    if (unavailable.length) {
      const ids = unavailable.map(t => t.agentId)
      if (unavailable.length < step.targets.length) record = said(notAnsweredText(from, ids))
      // Its start says what is wrong with it: to the person who lets it go on, and after a reply that is already saved.
      else if ((resumed || from.remote) && ids.some(id => deps.findAgent(id))) local.push(...unavailable)
      else return waits(`${namesOf(ids)} 暂不可用`)
    }
    const free = local.filter(t => !isAnswering(record, t.agentId))
    // Said once everybody else of this step has begun: a line is over as soon as a first turn follows it.
    const leaveElsewhere = (room: AgentRoomRecord): AgentRoomRecord =>
      elsewhere.length && free.length === local.length
        ? withLine(room, stopLine(from, stopText(room, from, reason, elsewhere, '需要在桌面端继续'), at))
        : room
    if (!local.length && !remoteRelays.length) return leaveElsewhere(record)

    let localPlans: LocalPlaceholderPlan[] = []
    try {
      if (free.length) {
        localPlans = prepareLocalPlaceholders(
          record,
          caller,
          free.map(t => t.agentId),
          at,
        )
      }
    } catch (error) {
      return refused(error, from.remote ? '其他电脑上的回复已保存，但未能自动接力本机成员：' : undefined)
    }

    // Kept in memory before the write ends: whoever writes next must already count these as waited for.
    for (const target of local) {
      if (free.includes(target)) continue
      follow.undo.push(enqueueDeferredRelay(record.id, { ...target, triggerMessageId, caller }))
    }
    const releaseRemote = remoteRelays.length
      ? holdRemotePlaces(
          record.id,
          remoteRelays.map(r => ({ agentId: r.info.id, triggerMessageId, relayDepth: r.relayDepth })),
        )
      : () => {}
    follow.undo.push(releaseRemote)
    const localRelayDepth = free[0]?.relayDepth ?? targets[0]!.relayDepth
    let localRuns: Map<string, ActiveRun> | undefined
    if (localPlans.length) {
      const depthOf = new Map(free.map(t => [t.agentId, t.relayDepth]))
      const groupId = localPlans.length > 1 || remoteRelays.length ? newDispatchGroupId() : undefined
      localRuns = buildStartingRuns({ roomId: record.id, plans: localPlans, caller, isRelay: true, relayDepth: localRelayDepth })
      for (const run of localRuns.values()) {
        run.relayDepth = depthOf.get(run.agentId) ?? localRelayDepth
        registerRun(run)
      }
      const runs = localRuns
      follow.undo.push(() => rollbackStartingRuns(runs))
      record = {
        ...record,
        messages: [
          ...record.messages,
          ...localPlans.map((plan): AgentRoomMessage => {
            const relayDepth = depthOf.get(plan.agentId) ?? localRelayDepth
            return {
              id: plan.msgId,
              at: plan.startedAt,
              author: {
                kind: 'agent',
                agentId: plan.agentId,
                agentName: plan.agentName,
                harnessId: plan.harnessId,
                sessionId: plan.existingSessionId ?? '',
              },
              ...(plan.existingSessionId ? { sideSessionId: plan.existingSessionId } : {}),
              text: '',
              status: 'sending',
              ...(relayDepth > 0 ? { relayDepth } : {}),
              triggerMessageId,
              ...(groupId ? { dispatchGroupId: groupId } : {}),
            }
          }),
        ],
      }
    }
    follow.steps.push({
      from,
      reason,
      caller,
      localPlans,
      ...(localRuns ? { localRuns } : {}),
      localRelayDepth,
      remoteRelays,
      remoteText: remoteRelays.length ? handBackText(record, from, reason) : '',
      releaseRemote,
    })
    return leaveElsewhere(withCallCount(record, from))
  }

  /**
   * The room once some of its members no longer answer what they were asked: stopped, spoken to about something else, or
   * gone. Whoever waited for them goes on without them.
   */
  function advanceWithout(input: {
    /** The room as this write leaves it. */
    record: AgentRoomRecord
    /** Their replies that ended without an answer. */
    replies?: readonly string[]
    /** What they had still to begin. It is no longer in the queue. */
    turns?: readonly TakenTurn[]
    /** Whose permission what follows runs with, for each reply and turn that does not know its own. */
    caller: DeviceCaller | undefined
    startedBy?: ReadonlyMap<string, DeviceCaller>
    at: string
    follow: Follow
    /** The person stopped them. */
    stopped?: boolean
  }): AgentRoomRecord {
    const { at, follow, stopped = false } = input
    let { record } = input
    const looked = new Set<string>()
    const goOn = (settled: AgentRoomMessage, caller = input.caller): void => {
      const batch = `${settled.triggerMessageId}:${settled.relayDepth ?? 0}`
      if (looked.has(batch)) return
      looked.add(batch)
      record = advanceRoom({ record, settledMessageId: settled.id, caller, at, follow, stopped })
    }
    for (const id of input.replies ?? []) {
      const reply = record.messages.find(m => m.id === id)
      if (reply) goOn(reply, input.startedBy?.get(id))
    }
    for (const { agentId, triggerMessageId, relayDepth, caller } of input.turns ?? []) {
      const peer = record.messages.findLast(
        m => m.author.kind === 'agent' && m.triggerMessageId === triggerMessageId && (m.relayDepth ?? 0) === relayDepth,
      )
      if (peer) {
        goOn(peer, caller)
        continue
      }
      const from = record.messages.find(m => m.id === triggerMessageId)
      // Others who have not begun either are waited for. A message from the person that nobody answers leads nowhere.
      if (
        from?.author.kind !== 'agent'
        || queueOf(record.id).some(q => q.triggerMessageId === triggerMessageId && q.relayDepth === relayDepth)
      )
        continue
      const authorId = from.author.agentId
      if ([agentId, authorId].every(id => record.members.some(m => m.agentId === id))) {
        record = withLine(
          record,
          stopLine(from, stopText(record, from, wakeReasonOf(record, { triggerMessageId, relayDepth }), [agentId]), at),
        )
      } else goOn(from, caller)
    }
    return record
  }

  /**
   * The steps that waited for a busy member wait for the person instead, each with its own line. `spoke` is why an order
   * arranged by hand ends there: they asked for something new.
   */
  function holdDeferredRelays(
    input: AgentRoomRecord,
    at: string,
    follow: Follow,
    { why, spoke }: { why?: string | undefined; spoke?: string } = { why: '你刚发了新消息', spoke: '你发了新消息' },
  ): AgentRoomRecord {
    let record = input
    for (const { from, reason, to } of takeQueuedSteps(input, follow)) {
      const plan = roomRootOf(record.messages, from)?.plan
      const text = spoke && plan && plan.mode !== 'answer' ? orderEndedText(from, to, spoke) : undefined
      record = text ? withNote(record, text) : withLine(record, stopLine(from, stopText(record, from, reason, to, why), at))
    }
    return record
  }

  /** The steps that waited for busy members, each with everybody it was for. They are no longer in the queue. */
  function takeQueuedSteps(room: AgentRoomRecord, follow: Follow): QueuedStep[] {
    const { taken, putBack } = deferredRelays.take(room.id)
    follow.undo.push(putBack)
    const steps = new Map<string, QueuedStep>()
    for (const relay of taken) {
      const key = `${relay.triggerMessageId}:${relay.relayDepth}`
      const from = room.messages.find(m => m.id === relay.triggerMessageId)
      if (from?.author.kind !== 'agent') continue
      const step: QueuedStep = steps.get(key) ?? { from, reason: wakeReasonOf(room, relay), to: [] }
      step.to.push(relay.agentId)
      steps.set(key, step)
    }
    return [...steps.values()]
  }

  /** Messages of the person that these members were to answer next, and now do not. */
  const unansweredText = (agentIds: readonly string[], why?: string): string | undefined => {
    const names = namesOf([...new Set(agentIds)])
    return names && `${why ? `${why}，` : ''}${names} ${NO_ANSWER}。需要的话直接 @ ${names}。`
  }

  /**
   * Everything that waits only in memory is left to the person: the room says it before it is forgotten, and nothing else
   * begins with this write either.
   */
  function leaveWaiting(input: AgentRoomRecord, at: string, follow: Follow, why = ''): AgentRoomRecord {
    follow.rests = why
    const { taken, putBack } = deferredPosts.take(input.id)
    follow.undo.push(putBack)
    const asked = taken.map(p => p.agentId)
    const record = withNote(holdDeferredRelays(input, at, follow, { why }), unansweredText(asked, why))
    return advanceWithout({ record, turns: taken.map(postTurn), caller: undefined, at, follow })
  }

  /** The next steps that nothing will begin by itself wait for the person instead, each with its own line. */
  function holdSteps(
    input: AgentRoomRecord,
    at: string,
    why: string | undefined,
    which: (reply: AgentRoomMessage, reason: RoomWakeReason, targets: readonly RoomStepTarget[]) => boolean,
  ): AgentRoomRecord {
    let record = input
    const looked = new Set<string>()
    for (const reply of input.messages) {
      const batch = `${reply.triggerMessageId}:${reply.relayDepth ?? 0}`
      if (reply.author.kind !== 'agent' || looked.has(batch)) continue
      looked.add(batch)
      const options = ruleOptions(record)
      options.queue.push(...heldStepsOf(record).flatMap(held => held.targets))
      const step = roomStepAfter(record, reply.id, { ...options, resumed: true })
      if (step.kind !== 'wake') continue
      const { triggerMessageId, reason } = step
      // Some of them may have begun while others still waited for a busy member.
      const targets = step.targets.filter(t => !roomTurnBegan(record.messages, { ...t, triggerMessageId }, options.queue))
      const partly = targets.length < step.targets.length
      if (
        !targets.length
        || (!partly && roomBatchWentOn(record.messages, reply, new Set(options.queue.map(q => q.triggerMessageId)), record.members))
      )
        continue
      if (!which(reply, reason, targets)) continue
      const from = record.messages.find(m => m.id === triggerMessageId)!
      const ids = targets.map(t => t.agentId)
      record = withLine(record, stopLine(from, stopText(record, from, reason, ids, why), at))
    }
    return record
  }

  /**
   * After replies were cut short, the steps they would have led to and the ones that waited for those members are left to
   * the person: nothing begins again by itself.
   */
  function holdInterrupted(input: AgentRoomRecord, ids: ReadonlySet<string>, at: string, why?: string): AgentRoomRecord {
    if (!input.messages.some(m => ids.has(m.id))) return input
    const by = (m: AgentRoomMessage) => (m.author.kind === 'agent' ? m.author.agentId : undefined)
    const endOf = (m: AgentRoomMessage) => (ids.has(m.id) ? Infinity : Date.parse(m.at) + (m.durationMs ?? 0))
    const askedBy = (post: AgentRoomMessage | undefined): readonly string[] => {
      if (!post || !isRoomRequest(post)) return []
      const addressed = roomAddressedByPerson(input.messages, post, localResponder)
      return addressed.length ? addressed : ruleTargets(input)
    }
    /** What waited for this member had only been noted in memory. */
    const wasCut = (agentId: string): boolean => {
      const last = input.messages.findLast(m => by(m) === agentId)
      return last !== undefined && !last.remote && ids.has(last.id)
    }
    const wasBusy = (agentId: string, when: number): boolean =>
      input.messages.some(m => by(m) === agentId && !m.remote && Date.parse(m.at) <= when && when <= endOf(m))
    const record = relaysOffByPerson(input)
      ? input
      : holdSteps(input, at, why, (reply, _reason, targets) => {
          const batch = input.messages.filter(m => inSameRoomBatch(m, reply))
          if (batch.some(m => ids.has(m.id))) return true
          // The person had stopped them all, which ended it.
          if (batch.every(isCancelledReply)) return false
          const settledAt = Math.max(...batch.map(endOf))
          if (targets.some(t => wasCut(t.agentId) && wasBusy(t.agentId, settledAt))) return true
          const trigger = input.messages.find(m => m.id === reply.triggerMessageId)
          return askedBy(trigger).some(id => wasCut(id) && !batch.some(m => by(m) === id))
        })
    const unanswered = input.members.flatMap(({ agentId }) => {
      if (!wasCut(agentId)) return []
      const since = input.messages.slice(input.messages.findLastIndex(m => by(m) === agentId) + 1)
      // An orderly stop has said so already.
      const told = since.some(m => m.author.kind === 'system' && m.text.includes(NO_ANSWER) && m.text.includes(namesOf([agentId])))
      return !told && since.some(m => askedBy(m).includes(agentId)) ? [agentId] : []
    })
    return withNote(record, unansweredText(unanswered, why))
  }

  /** Rooms saved before each stopped step had its own line were paused as a whole at the limit. */
  function withoutLimitPause(room: AgentRoomRecord, at: string): AgentRoomRecord {
    if (room.pausedReason !== 'relay-limit') return room
    const { pausedReason: _limit, ...rest } = room
    const lastAsked = room.messages.findLastIndex(isRoomRequest)
    return holdSteps(
      { ...rest, autoRelay: true },
      at,
      `已连续回应 ${room.relayLimit} 轮`,
      (reply, reason) => reason === 'call' && room.messages.indexOf(reply) > lastAsked,
    )
  }

  /** A member did not finish what the person asked last, so later steps wait until they have looked. A pause they chose stays theirs. */
  function withFailurePause(record: AgentRoomRecord, reply: AgentRoomMessage): AgentRoomRecord {
    if (relaysOffByPerson(record) || record.pausedReason === 'error' || !isFailedReply(reply)) return record
    // Nobody can ask one that left again, so what it did not finish holds up nothing.
    if (!record.members.some(m => reply.author.kind === 'agent' && m.agentId === reply.author.agentId)) return record
    if (roomAskedBy(record.messages, reply)?.author.kind === 'agent' || !isLatestRoomTask(record.messages, reply)) return record
    return { ...record, pausedReason: 'error' }
  }

  /** `consecutiveBotTurns` as clients and earlier versions read it. No rule is decided by it. */
  function withCallCount(record: AgentRoomRecord, reply: Pick<AgentRoomMessage, 'id' | 'triggerMessageId'>): AgentRoomRecord {
    const root = roomRootOf(record.messages, reply)
    const used = root ? roomCallsUsed(record.messages, root.id) : record.consecutiveBotTurns
    return used === record.consecutiveBotTurns ? record : { ...record, consecutiveBotTurns: used }
  }

  /** What a member on another computer is sent: the reply that hands work over, or everything its batch brought back. */
  function handBackText(record: AgentRoomRecord, from: AgentRoomMessage, reason: RoomWakeReason): string {
    if (reason === 'call') return from.text
    const batch = roomBatchReplies(record.messages, from)
    if (batch.length < 2) return roomReplyText(from)
    const share = Math.floor((REMOTE_TEXT_MAX * 0.9) / batch.length)
    return batch.map(m => clipSurrogateSafe(`${speakerOf(m)}：${roomReplyText(m)}`, share).text).join('\n\n')
  }

  const remoteWaits = new Map<string, { from: number; timer: ReturnType<typeof setTimeout> }>()

  /** Waiting for a computer that is out of reach ends by itself, and what follows is decided at that moment. */
  function watchRemoteWaits(roomId: string, caller?: DeviceCaller): void {
    const watched = remoteWaits.get(roomId)
    clearTimeout(watched?.timer)
    remoteWaits.delete(roomId)
    const room = deps.store().get(roomId)
    if (!room || closed) return
    // This computer may have slept through the end of a wait. Nothing followed from it yet, so it still counts.
    const open = (end: number) => end > now() || (watched !== undefined && end >= watched.from)
    const ends = room.messages.flatMap(m => remoteWaitEnd(m) ?? []).filter(open)
    if (!ends.length) return
    const from = Math.min(...ends)
    const timer = setTimeout(
      () => {
        remoteWaits.delete(roomId)
        beginWhatWaits(roomId, () => endRemoteWaits(roomId, from, caller))
      },
      Math.max(0, from - now()),
    )
    timer.unref?.()
    remoteWaits.set(roomId, { from, timer })
  }

  /** `from` leaves out the waits that ended before: the room already went on without them. */
  async function endRemoteWaits(roomId: string, from: number, caller: DeviceCaller | undefined): Promise<void> {
    await writeRoom(roomId, (current, at, follow) => {
      const ended = current.messages.filter(m => {
        const end = remoteWaitEnd(m)
        return end !== undefined && end >= from && end <= now()
      })
      const record = advanceWithout({ record: current, replies: ended.map(m => m.id), caller, at, follow })
      return record === current ? undefined : record
    })
    watchRemoteWaits(roomId, caller)
    deps.notifyChanged()
  }

  async function startStep(roomId: string, step: RoomStepStart): Promise<void> {
    const { caller, from, localPlans, localRuns, remoteRelays } = step
    if (remoteRelays.length) {
      await writeRemoteRelays(roomId, step).catch(async (error: unknown) => {
        const at = new Date(now()).toISOString()
        await deps
          .store()
          .update(roomId, current => withLine(current, stopLine(from, `${RELAY_FAILED_LEAD}${errorText(error)}`, at)))
          .catch(() => {})
      })
      bumpLiveRevision(roomId)
      deps.notifyChanged()
    }
    if (!localPlans.length || closed) return
    await launchPreparedLocalTurns({
      roomId,
      plans: localPlans,
      ...(localRuns ? { runsByAgent: localRuns } : {}),
      caller,
      isRelay: true,
      relayDepth: step.localRelayDepth,
    })
    deps.notifyChanged()
  }

  /** Records each hand-over in the audit log, then gives those members their place in the room. */
  async function writeRemoteRelays(roomId: string, step: RoomStepStart): Promise<void> {
    const { from, reason, caller, remoteRelays, remoteText } = step
    let arrived = (): void => {}
    try {
      const room = deps.store().get(roomId)
      if (!room || !remoteText.trim()) return
      const groupId = newDispatchGroupId()
      const promptText = formatRemoteHandoffPrompt({
        roomTitle: room.title,
        speakerName: speakerOf(from),
        text: remoteText,
        excerptOnly: roomTurnScope(room.messages, from.id).excerptOnly,
        maxChars: REMOTE_TEXT_MAX,
      })
      const promptHash = sha256Hex(promptText)
      const prepared: Array<RemoteRelay & { id: string }> = []
      // Asked once: whoever has no line in the audit log gets no place below either.
      const rests = restingWhy(room)
      for (const relay of remoteRelays) {
        const id = newRoomMessageId()
        prepared.push({ ...relay, id })
        if (rests !== undefined) continue
        await audited({
          action: 'agent.room.posted',
          actor: actorOf(caller),
          detail: {
            roomId,
            messageId: id,
            authorKind: 'agent',
            targetAgentId: relay.info.id,
            hostId: relay.info.workComputer.hostId,
            remoteAgentId: relay.info.workComputer.agentId,
            relayDepth: relay.relayDepth,
            textHash: promptHash,
          },
        })
      }
      const place = (before: AgentRoomRecord, at: string, follow: Follow): AgentRoomRecord | undefined => {
        step.releaseRemote()
        if (!before.messages.some(m => m.id === from.id)) return undefined
        // The room may have changed while the audit log was written: a member left, or no step may begin by itself now.
        const left = prepared.filter(({ info }) => !before.members.some(m => m.agentId === info.id))
        const turns = left.map(({ info, relayDepth }) => ({ agentId: info.id, triggerMessageId: from.id, relayDepth }))
        const current = turns.length ? advanceWithout({ record: before, turns, caller, at, follow }) : before
        const placed = prepared.filter(
          p =>
            !left.includes(p)
            && !roomTurnBegan(current.messages, { agentId: p.info.id, triggerMessageId: from.id, relayDepth: p.relayDepth }, []),
        )
        if (!placed.length) return current === before ? undefined : current
        const why = relaysMayRun(current) ? (rests ?? restingWhy(current)) : '有成员没有完成'
        if (why !== undefined) {
          const ids = placed.map(p => p.info.id)
          if (relaysOffByPerson(current)) return withPausedStep(current, from, reason, ids)
          return withLine(current, stopLine(from, stopText(current, from, reason, ids, why), at))
        }
        // Whoever reads the room before this write is saved still finds them on their way.
        arrived = holdRemotePlaces(
          roomId,
          placed.map(p => ({ agentId: p.info.id, triggerMessageId: from.id, relayDepth: p.relayDepth })),
        )
        return withCallCount(
          {
            ...current,
            messages: [
              ...current.messages,
              ...placed.map(({ id, info, relayDepth }) => ({
                id,
                at,
                author: { kind: 'agent' as const, agentId: info.id, agentName: info.name, harnessId: 'remote', sessionId: '' },
                text: '',
                status: 'sending' as const,
                dispatchGroupId: groupId,
                triggerMessageId: from.id,
                triggerDeviceId: caller.device.id,
                ...(relayDepth > 0 ? { relayDepth } : {}),
                remoteDispatch: {
                  promptText,
                  promptHash,
                  syncReply: current.syncRemoteReplies !== false,
                  ...(current.workspaceId ? { workspaceId: current.workspaceId } : {}),
                },
                remote: {
                  customAgentId: info.id,
                  hostId: info.workComputer.hostId,
                  agentId: info.workComputer.agentId,
                  status: 'prepared' as const,
                  revision: 1,
                },
              })),
            ],
          },
          from,
        )
      }
      await writeRoom(roomId, place, { saved: () => arrived() })
      watchRemoteWaits(roomId, caller)
    } finally {
      step.releaseRemote()
      arrived()
    }
  }

  /** What a turn is told about those who answer beside it, or about the work it takes over. */
  function promptContextForTurn(
    room: AgentRoomRecord,
    messageId: string,
    agentId: string,
    names: ReadonlyMap<string, string>,
    promptMode: 'full' | 'delta',
    fallbackIsRelay: boolean,
  ): {
    turnKind: RoomTurnKind
    concurrentPeers?: string[]
    gathererName?: string
    batchMessages?: AgentRoomMessage[]
    callsUsed?: number
  } {
    const { messages } = room
    const byId = indexRoomMessages(messages)
    const self = byId.get(messageId)
    if (!self?.triggerMessageId) return { turnKind: fallbackIsRelay ? 'call' : 'direct' }
    const turnKind = roomTurnKind(messages, self, byId)
    if (turnKind === 'gather' || turnKind === 'return') {
      // A session that goes on already holds what this member answered itself.
      const ownIsKnown = turnKind === 'gather' && promptMode === 'delta'
      const batchMessages = roomTakenOver(messages, self, byId).filter(m => !(ownIsKnown && agentIdOf(m) === agentId))
      return { turnKind, ...(batchMessages.length ? { batchMessages } : {}) }
    }

    const waiting = queueOf(room.id).filter(q => q.triggerMessageId === self.triggerMessageId && q.relayDepth === (self.relayDepth ?? 0))
    const batch = new Set([...roomBatchReplies(messages, self).map(m => agentIdOf(m)!), ...waiting.map(q => q.agentId)])
    const named = (id: string) => names.get(id) ?? nameOf(id) ?? 'Agent'
    const concurrentPeers = [...batch].filter(id => id !== agentId).map(named)
    const root = roomRootOf(messages, self, byId)
    if (turnKind === 'call') {
      return {
        turnKind,
        ...(concurrentPeers.length ? { concurrentPeers } : {}),
        ...(root ? { callsUsed: roomCallsUsed(messages, root.id, byId) } : {}),
      }
    }
    // Only a batch the person named draws one conclusion, and only while the Host may take that step by itself.
    const addressed = root ? roomAddressedByPerson(messages, root, localResponder, byId) : []
    const gathers = concurrentPeers.length > 0 && addressed.length > 1 && relaysMayRun(room) && (!root?.plan || root.plan.mode === 'answer')
    const gatherer = gathers
      ? roomGathererOf(
          [...batch],
          addressed,
          room.members.map(m => m.agentId),
          localResponder,
        )
      : undefined
    return {
      turnKind,
      ...(concurrentPeers.length ? { concurrentPeers } : {}),
      ...(gatherer ? { gathererName: named(gatherer) } : {}),
    }
  }

  const ROOM_UPSTREAM_PATCH_BUDGET = 48_000

  function clipSurrogateSafe(raw: string, maxChars: number): { text: string; truncated: boolean } {
    if (raw.length <= maxChars) return { text: raw, truncated: false }
    const end = /[\uD800-\uDBFF]/u.test(raw[maxChars - 1] ?? '') ? maxChars - 1 : maxChars
    return { text: `${raw.slice(0, Math.max(0, end))}\n…（内容较长，已截断）`, truncated: true }
  }

  async function collectUpstreamDiffs(
    room: AgentRoomRecord,
    messageId: string,
    turnKind: RoomTurnKind,
    names: ReadonlyMap<string, string>,
    excerptOnly?: boolean,
  ): Promise<RoomUpstreamDiffBrief[] | undefined> {
    if (excerptOnly || !deps.reviewDiff || (turnKind !== 'call' && turnKind !== 'return')) return undefined
    const byId = indexRoomMessages(room.messages)
    const selfMsg = byId.get(messageId)
    if (!selfMsg?.triggerMessageId) return undefined
    const triggerMsg = byId.get(selfMsg.triggerMessageId)
    if (!triggerMsg || triggerMsg.author.kind !== 'agent') return undefined

    const sources = turnKind === 'call' ? [triggerMsg] : roomTakenOver(room.messages, selfMsg, byId)
    // Only in a worktree of its own are the changes this member's: the project folder also holds what the person and others
    // changed there, and whoever takes over works in that same folder.
    const candidates = sources.filter(
      (m, idx, arr) =>
        m.sideSessionId !== undefined
        && !m.remote
        && deps.sessionHasWorktree?.(m.sideSessionId) === true
        && arr.findIndex(other => other.sideSessionId === m.sideSessionId) === idx,
    )
    if (!candidates.length) return undefined

    const perCandidateBudget = Math.max(8_000, Math.floor(ROOM_UPSTREAM_PATCH_BUDGET / candidates.length))
    let remainingTotal = ROOM_UPSTREAM_PATCH_BUDGET
    const briefs: RoomUpstreamDiffBrief[] = []

    for (const up of candidates) {
      if (remainingTotal < 256 || !up.sideSessionId || up.author.kind !== 'agent') break
      const turnId = up.author.runId
      let diff = turnId ? await deps.reviewDiff(up.sideSessionId, 'turn', turnId).catch(() => undefined) : undefined
      if (!diff?.list.files.length) diff = await deps.reviewDiff(up.sideSessionId, 'session').catch(() => undefined)
      if (!diff || diff.list.files.length === 0) continue

      const rawSections = diff.patch.text ? diff.patch.text.split(/(?=^diff --git )/mu).filter(s => s.trim().length > 0) : []
      const safeSections: string[] = []
      let secretSkipped = 0
      for (const section of rawSections) {
        if (containsSecret(section) || redactKnownSecrets(section) !== section) {
          secretSkipped += 1
          continue
        }
        safeSections.push(section)
      }
      const joinedPatch = safeSections.join('').trim()
      const skippedTotal = (diff.patch.omitted ?? 0) + secretSkipped
      if (!joinedPatch && skippedTotal === 0) continue

      const cap = Math.min(perCandidateBudget, remainingTotal)
      const clipped = clipSurrogateSafe(joinedPatch || '（无可展示的文本补丁，修改涉及二进制或受保护文件）', cap)
      remainingTotal -= clipped.text.length

      const taskSummary = !up.delivery?.branch ? await hub.detailSummary(up.sideSessionId).catch(() => undefined) : undefined
      const rawBranch = up.delivery?.branch ?? taskSummary?.worktree?.branch ?? taskSummary?.branch
      const branch = rawBranch && !containsSecret(rawBranch) && redactKnownSecrets(rawBranch) === rawBranch ? rawBranch : undefined
      const speaker = names.get(up.author.agentId) ?? up.author.agentName ?? 'Agent'
      const truncated = Boolean(diff.patch.truncated) || clipped.truncated
      const notes = [
        `共 ${diff.list.totals.files} 个文件，+${diff.list.totals.add} -${diff.list.totals.del}`,
        ...(skippedTotal > 0 ? [`已跳过 ${skippedTotal} 个二进制或疑似含密钥文件`] : []),
        ...(truncated ? ['补丁较长已截断'] : []),
      ]
      briefs.push({
        speaker,
        ...(branch ? { branch } : {}),
        summary: notes.join(' · '),
        patch: clipped.text,
      })
    }

    return briefs.length ? briefs : undefined
  }

  /** Settles a local turn and decides what follows, in one write that is taken back as a whole when it fails. */
  async function settleInRoom(
    run: ActiveRun,
    change: {
      settle: (message: AgentRoomMessage) => Partial<AgentRoomMessage>
      members?: (members: AgentRoomRecord['members']) => AgentRoomRecord['members']
      ui?: { messageId: string; cards: ReturnType<typeof roomCards> }
    },
  ): Promise<void> {
    await writeRoom(
      run.roomId,
      (current, at, follow) => {
        const before = current.messages.find(m => m.id === run.messageId)
        if (run.cancelled || !before || !isUnsettledLocalRoomStatus(before.status)) return undefined
        const elapsedMs = now() - Date.parse(run.startedAt)
        const durationMs = elapsedMs >= 0 ? Math.min(86_400_000, Math.round(elapsedMs)) : undefined
        return advanceRoom({
          record: {
            ...current,
            // The member's cursor stays where its launch put it: the last message it was sent.
            ...(change.members ? { members: change.members(current.members) } : {}),
            messages: current.messages.map(m =>
              m.id === run.messageId ? { ...m, ...change.settle(m), ...(durationMs !== undefined ? { durationMs } : {}) } : m,
            ),
          },
          settledMessageId: run.messageId,
          caller: run.caller,
          at,
          follow,
        })
      },
      {
        ...(change.ui ? { ui: change.ui } : {}),
        saved: () => {
          // What follows has its place by now, so the room is as busy as it looks.
          settling.delete(run.messageId)
          savingReplies.delete(run)
          const liveTimer = roomLiveTimers.get(run.roomId)
          if (liveTimer) {
            clearTimeout(liveTimer)
            roomLiveTimers.delete(run.roomId)
          }
          bumpLiveRevision(run.roomId)
          deps.notifyChanged()
        },
      },
    )
  }

  /** A turn that ended before its member could answer. */
  async function failTurn(
    run: ActiveRun,
    what: string,
    cause: unknown,
    members?: (members: AgentRoomRecord['members']) => AgentRoomRecord['members'],
  ): Promise<void> {
    if (!deps.store().get(run.roomId)) return
    const error = failureReasonOf(errorText(cause))
    await settleInRoom(run, {
      settle: () => ({ text: `（${what}${error ? `：${error}` : ''}）`, status: 'failed', ...(error ? { error } : {}) }),
      ...(members ? { members } : {}),
    }).catch((failed: unknown) => context.log(`聊天室的回应没有记录：${errorText(failed)}`))
  }

  /** A turn that has its place in the room but could not start says why, and whoever waited for it goes on. */
  async function failStart(
    run: ActiveRun,
    cause: unknown,
    members?: (members: AgentRoomRecord['members']) => AgentRoomRecord['members'],
  ): Promise<void> {
    if (!isRunCurrent(run)) return
    settling.add(run.messageId)
    try {
      unregisterRun(run)
      await failTurn(run, '未能启动回应', cause, members)
    } finally {
      settling.delete(run.messageId)
      takeUpWaiting(run)
    }
  }

  async function settleRun(run: ActiveRun, detail: TaskDetail, telemetry: TurnTelemetry): Promise<void> {
    if (closed || settling.has(run.messageId) || !isRunCurrent(run)) return
    settling.add(run.messageId)
    try {
      unregisterRun(run)
      const status = detail.summary.status
      const outcome = detail.summary.runOutcome ?? (status === 'idle' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed')
      // A member that answers with only the no-reply marker has nothing to add: no hand-off is read from it.
      const silent = outcome === 'completed' && telemetry.assistantText !== undefined && isRoomNoReply(telemetry.assistantText)
      const cleaned = !silent && telemetry.assistantText ? cleanRoomReply(telemetry.assistantText) : ''
      const store = deps.store()
      const currentRoom = store.get(run.roomId)
      if (!currentRoom) return
      // A new direct send is still refused until the message leaves its running state on disk. No stop is possible now.
      savingReplies.add(run)
      bumpLiveRevision(run.roomId)
      scheduleRoomLive(run.roomId)

      const allMemberCandidates = currentRoom.members
        .map(m => ({ id: m.agentId, name: deps.findAgent(m.agentId)?.name ?? '' }))
        .filter(c => c.name.length > 0)
      // Match the full roster first so a self-mention cannot resolve to a namesake or a shorter name.
      const named = cleaned ? parseRoomMentions(cleaned, allMemberCandidates).filter(id => id !== run.agentId) : []
      const mentionsUser = Boolean(cleaned && outcome === 'completed' && roomMessageMentionsUser(cleaned, allMemberCandidates))
      const letter = cleaned ? classifyRoomLetter(cleaned, named) : 'status'
      const silentText = silent ? ROOM_NO_REPLY_TEXT : ''
      const msgStatus = outcome === 'completed' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed'
      // Steering and queued turns can share this session. Only the exact room submission anchors generated files.
      const requestId = run.turnRequestId ?? derivedUuid(['agent-room-turn', run.roomId, run.messageId])
      const turnStart = detail.messages.findLastIndex(m => m.role === 'user' && m.requestId === requestId)
      const turnId = detail.messages[turnStart]?.turnId
      const cards = msgStatus === 'completed' ? roomCards(detail, requestId) : []
      const fallback = cards.length
        ? cleanRoomReply(cards.map(({ document }) => document.summary?.trim() || document.title || '交互视图').join('\n'))
        : ''
      const said = turnStart < 0 ? [] : detail.messages.slice(turnStart + 1)
      const failure = msgStatus === 'failed' ? runFailureReason(said, detail.summary.runEnd) : undefined
      const delivery =
        msgStatus === 'completed' && deps.sessionDeliverySummary
          ? await deps.sessionDeliverySummary(run.sessionId).catch(() => undefined)
          : undefined

      await settleInRoom(run, {
        settle: msg => ({
          ...(turnId && msg.author.kind === 'agent' ? { author: { ...msg.author, runId: turnId } } : {}),
          status: msgStatus,
          letter,
          ...(cards.length ? { hasUi: true as const } : {}),
          text: cleaned || silentText || fallback || (msgStatus === 'completed' ? ROOM_EMPTY_REPLY_TEXT : unfinishedRoomText(msgStatus)),
          ...(failure ? { error: failure } : {}),
          ...(telemetry.toolCount > 0 ? { toolCount: telemetry.toolCount } : {}),
          ...(named.length ? { mentions: named } : {}),
          ...(msgStatus === 'completed' ? { mentionsUser } : {}),
          ...(delivery && delivery.files > 0 ? { delivery } : {}),
        }),
        ...(cards.length ? { ui: { messageId: run.messageId, cards } } : {}),
      })
    } finally {
      settling.delete(run.messageId)
      if (savingReplies.delete(run) && !closed) {
        // A failed save must not keep the client disabled.
        bumpLiveRevision(run.roomId)
        scheduleRoomLive(run.roomId, true)
      }
      takeUpWaiting(run)
    }
  }

  /** What a member turns to once its own turn is over: the messages it owes an answer, then a peer's hand-off. */
  function takeUpWaiting({ roomId, agentId }: Pick<ActiveRun, 'roomId' | 'agentId'>): void {
    if (deferredPosts.first(roomId, agentId)) runInBackground(answerDeferredPosts(roomId, agentId))
    else if (deferredRelays.first(roomId, agentId)) beginWhatWaits(roomId, () => startDeferredRelays(roomId, agentId))
  }

  /** The files and sessions a turn started for several of a person's messages at once is given, newest kept. */
  async function gatherPosts(caller: DeviceCaller, posts: readonly AgentRoomMessage[]) {
    return {
      attachments: posts.flatMap(m => m.attachments ?? []).slice(-AGENT_ROOM_LIMITS.attachments),
      fileRefs: posts.flatMap(m => m.fileRefs ?? []).slice(-AGENT_ROOM_LIMITS.fileRefs),
      sessionBriefs: await briefsOf(
        caller,
        posts.flatMap(m => m.sessionRefs ?? []),
      ),
    }
  }

  async function briefsOf(caller: DeviceCaller, sessionIds: readonly string[]): Promise<RoomSessionRefBrief[]> {
    const briefs: RoomSessionRefBrief[] = []
    for (const sid of [...new Set(sessionIds)].slice(-AGENT_ROOM_LIMITS.sessionRefs)) {
      const brief = await deps.sessionBrief(caller, sid).catch(() => undefined)
      if (brief) briefs.push(brief)
    }
    return briefs
  }

  function quoteOf(room: AgentRoomRecord, replyToId: string | undefined): { speaker: string; text: string } | undefined {
    const quoted = replyToId ? room.messages.find(m => m.id === replyToId) : undefined
    if (!quoted) return undefined
    const speaker =
      quoted.author.kind === 'person'
        ? '用户'
        : quoted.author.kind === 'system'
          ? '系统'
          : (deps.findAgent(quoted.author.agentId)?.name ?? quoted.author.agentName ?? 'Agent')
    return { speaker, text: quoted.text }
  }

  /** Start only the first pending batch when the member is free. */
  async function answerDeferredPosts(roomId: string, agentId: string): Promise<void> {
    const store = deps.store()
    const waiting = deferredPosts.first(roomId, agentId)
    const room = store.get(roomId)
    if (closed || !waiting || !room || isAnswering(room, agentId)) return
    const sessionId = room.members.find(m => m.agentId === agentId)?.sessionId
    if (sessionId && (await isSessionBusy(sessionId))) return
    const posts = room.messages.filter(m => waiting.messageIds.includes(m.id))
    const latest = posts.at(-1)
    try {
      if (!latest || room.archived) {
        deferredPosts.take(roomId, p => p === waiting)
        return
      }
      const replyTo = quoteOf(room, latest.replyToId)
      const given = await gatherPosts(waiting.caller, posts)
      recheck(waiting.caller, 'run')
      deps.agentAccess(waiting.caller, true)
      await startMemberTurn({
        roomId,
        agentId,
        caller: waiting.caller,
        relayDepth: 0,
        triggerMessageId: latest.id,
        ...given,
        ...(replyTo ? { replyTo } : {}),
        deferred: waiting,
      })
    } catch (error) {
      // Said in the room: the person was told this member would answer. Whoever waits for its answer goes on.
      if (!deferredPosts.take(roomId, p => p === waiting).taken.length) return
      const name = deps.findAgent(agentId)?.name ?? 'Agent'
      // A phone's message is no exception to its reading window: once that ended, the phone may start nothing.
      const line =
        error instanceof AppError && error.code === 'native-verification-required'
          ? `手机上的验证已结束，${name} 没有回应你刚才的消息。需要的话再发一次。`
          : `${name} 没能回应你的消息：${errorText(error)}`
      await writeRoom(roomId, (current, at, follow) =>
        advanceWithout({ record: withNote(current, line), turns: [postTurn(waiting)], caller: waiting.caller, at, follow }),
      ).catch(() => {})
    } finally {
      deps.notifyChanged()
      const latest = store.get(roomId)
      if (latest && !isAnswering(latest, agentId)) {
        const next = deferredPosts.first(roomId, agentId)
        if (!next) beginWhatWaits(roomId, () => startDeferredRelays(roomId, agentId))
        else if (next !== waiting) runInBackground(answerDeferredPosts(roomId, agentId))
      }
    }
  }

  /** Begins the steps that waited for this member. One that may not begin is said in the room, and the next is tried. */
  async function startDeferredRelays(roomId: string, agentId: string): Promise<void> {
    for (;;) {
      let took = false
      await writeRoom(roomId, (current, at, follow) => {
        const relay = deferredRelays.first(roomId, agentId)
        if (closed || !relay || isAnswering(current, agentId)) return undefined
        took = true
        follow.undo.push(deferredRelays.take(roomId, r => r === relay).putBack)
        const { caller } = relay
        const record = advanceRoom({ record: current, settledMessageId: relay.triggerMessageId, caller, at, follow, queued: relay })
        const waiting = [...queueOf(roomId), ...heldStepsOf(record).flatMap(held => held.targets)]
        if (roomTurnBegan(record.messages, relay, waiting)) return record
        // It came to nothing. Those asked together with this member have answered all the same.
        const peer = record.messages.findLast(m => inSameRoomBatch(m, { ...m, ...relay }))
        return peer ? advanceRoom({ record, settledMessageId: peer.id, caller, at, follow }) : record
      })
      if (!took) return
      deps.notifyChanged()
    }
  }

  function systemLine(text: string): AgentRoomMessage {
    return { id: newRoomMessageId(), at: new Date(now()).toISOString(), author: { kind: 'system' }, text }
  }

  interface LocalPlaceholderPlan {
    agentId: string
    agentName: string
    harnessId: string
    model?: ModelRef
    mode?: string
    config?: Array<{ configId: string; value: string }>
    existingSessionId?: string
    msgId: string
    startedAt: string
    liveActivity: string
  }

  /**
   * Builds pre-validated local turn placeholder descriptors so callers (`POST /messages`, `retry`, `continue-limit`,
   * auto-relay) can commit `'sending'` placeholders atomically and return HTTP 201/200 in <30ms while worktree
   * creation and ACP/session startup run concurrently in the background.
   */
  function prepareLocalPlaceholders(
    room: AgentRoomRecord,
    caller: DeviceCaller,
    targetAgentIds: readonly string[],
    at: string,
  ): LocalPlaceholderPlan[] {
    if (deleting.has(room.id)) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
    const uniqueTargets = [...new Set(targetAgentIds)]
    const plans: LocalPlaceholderPlan[] = []
    for (const targetAgentId of uniqueTargets) {
      const agentInfo = validateLocalAgent(targetAgentId)
      const member = room.members.find(m => m.agentId === targetAgentId)
      const resolved = deps.resolveMemberHarness(caller, targetAgentId, {
        ...(member?.harnessOverride ? { harnessId: member.harnessOverride } : {}),
        ...(member?.modelOverride ? { model: member.modelOverride } : {}),
        ...(member?.modeOverride ? { mode: member.modeOverride } : {}),
      })
      const existingSessionId = member?.sessionId
      plans.push({
        agentId: targetAgentId,
        agentName: agentInfo.name,
        harnessId: resolved.harnessId,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(resolved.mode ? { mode: resolved.mode } : {}),
        ...(resolved.config?.length ? { config: resolved.config } : {}),
        ...(existingSessionId ? { existingSessionId } : {}),
        msgId: newRoomMessageId(),
        startedAt: at,
        liveActivity: '正在启动…',
      })
    }
    return plans
  }

  function buildStartingRuns(input: {
    directMentions?: DirectMentions
    roomId: string
    plans: readonly LocalPlaceholderPlan[]
    caller: DeviceCaller
    isRelay: boolean
    relayDepth: number
    sessionBriefs?: readonly RoomSessionRefBrief[]
    fileRefs?: readonly AgentRoomFileRef[]
    attachments?: readonly AttachmentRef[]
    replyTo?: { speaker: string; text: string }
    forceFullPrompt?: boolean
  }): Map<string, ActiveRun> {
    const placeholderIds = new Set(input.plans.map(p => p.msgId))
    const runsByAgent = new Map<string, ActiveRun>()
    for (const plan of input.plans) {
      runsByAgent.set(plan.agentId, {
        ...(input.directMentions ? { directMentions: input.directMentions } : {}),
        roomId: input.roomId,
        agentId: plan.agentId,
        sessionId: plan.existingSessionId ?? '',
        messageId: plan.msgId,
        startedAt: plan.startedAt,
        caller: input.caller,
        relayDepth: input.relayDepth,
        priorMessageIds: new Set(),
        phase: 'starting',
        waitingApproval: false,
        cancelled: false,
        liveActivity: plan.liveActivity,
        toolCount: 0,
        inFlight: false,
        dirty: false,
        lastSyncedAt: 0,
        launchContext: {
          agentName: plan.agentName,
          isRelay: input.isRelay,
          placeholderIds,
          ...(input.sessionBriefs?.length ? { sessionBriefs: input.sessionBriefs } : {}),
          ...(input.fileRefs?.length ? { fileRefs: input.fileRefs } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          ...(input.forceFullPrompt ? { forceFullPrompt: true } : {}),
        },
      })
    }
    return runsByAgent
  }

  /**
   * Launches one or more pre-committed local agent placeholders asynchronously in the background.
   * Each agent transitions independently from `'sending'` -> `'running'` as soon as its own worktree/session is ready,
   * and any mid-startup cancellation cleanly retires newly created orphan sessions.
   */
  async function launchPreparedLocalTurns(input: {
    roomId: string
    plans: readonly LocalPlaceholderPlan[]
    runsByAgent?: Map<string, ActiveRun>
    caller: DeviceCaller
    isRelay: boolean
    relayDepth: number
    sessionBriefs?: readonly RoomSessionRefBrief[]
    fileRefs?: readonly AgentRoomFileRef[]
    attachments?: readonly AttachmentRef[]
    replyTo?: { speaker: string; text: string }
    forceFullPrompt?: boolean
  }): Promise<void> {
    const store = deps.store()
    const placeholderIds = new Set(input.plans.map(p => p.msgId))
    const runsByAgent = input.runsByAgent ?? buildStartingRuns(input)
    if (!input.runsByAgent) {
      for (const run of runsByAgent.values()) registerRun(run)
    }
    bumpLiveRevision(input.roomId)
    scheduleRoomLive(input.roomId, true)

    const launchTarget = async (plan: LocalPlaceholderPlan, run: ActiveRun): Promise<void> => {
      if (run.cancelled || closed || !isRunCurrent(run)) return
      let turnAttachmentIds: string[] = []
      let newlyCreatedSessionId: string | undefined
      try {
        recheck(input.caller, 'run')
        deps.agentAccess(input.caller, true)
        const room = store.get(input.roomId)
        if (!room || run.cancelled || closed || !isRunCurrent(run)) return
        const member = room.members.find(m => m.agentId === plan.agentId)
        if (!member) throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')
        const projectName = room.workspaceId ? deps.projectName(room.workspaceId) : undefined
        const resolved = deps.resolveMemberHarness(input.caller, plan.agentId, {
          ...(member.harnessOverride ? { harnessId: member.harnessOverride } : {}),
          ...(member.modelOverride ? { model: member.modelOverride } : {}),
          ...(member.modeOverride ? { mode: member.modeOverride } : {}),
        })
        const { recipient, roster, names } = resolveRosterForPrompt(input.caller, room, plan.agentId)

        const hasProject = Boolean(room.workspaceId && room.workspaceId !== 'default')
        let sessionId = member.sessionId
        let staleSessionId: string | undefined
        const priorMessageIds = new Set<string>()
        const existing = sessionId ? await hub.detail(sessionId).catch(() => undefined) : undefined
        const switched = !member.harnessOverride && !!existing && existing.summary.harnessId !== resolved.harnessId
        let sessionInWorktree = Boolean(sessionId && !switched && deps.sessionHasWorktree?.(sessionId))
        const worktreeCapable =
          room.worktree === true && hasProject && !sessionInWorktree
            ? deps.canCreateWorktree
              ? await deps.canCreateWorktree(room.workspaceId!)
              : true
            : false
        let hasPriorAssistantTurn = false
        if (sessionId) {
          const legacyOwnFolder = !room.workspaceId && existing?.summary.sessionFolder === true
          const worktreeRemoved = existing?.summary.worktrees?.length
            ? existing.summary.worktrees.every(slot => slot.removed)
            : existing?.summary.worktree?.removed === true
          const existingMode =
            existing?.permission?.expectedMode ?? existing?.config?.find(opt => opt.category === 'mode' || opt.id === 'mode')?.currentValue
          const clampedPreWorktreePlan = !sessionInWorktree && worktreeCapable && existingMode === 'plan'
          // An ACP start refusal (`这条消息没有发出。再发送会用…`) already dropped the unoffered start choice on this clean
          // session so the next send can run on the fallback; retiring it would spawn a new session that fails identically.
          const lastFailedCode =
            existing?.summary.status === 'failed'
              ? existing.messages.findLast(m => m.role === 'system' && m.state === 'failed')?.errorCode
              : undefined
          const reusableStartRefusal =
            lastFailedCode !== undefined
            && (lastFailedCode === 'model-unavailable'
              || lastFailedCode === 'mode-unavailable'
              || lastFailedCode === 'config-option-unavailable'
              || lastFailedCode === 'model-unverified'
              || lastFailedCode === 'config-option-unverified')
          const invalid =
            !existing
            || existing.summary.archived
            || (existing.summary.status === 'failed' && !reusableStartRefusal)
            || existing.summary.harnessId !== resolved.harnessId
            || Boolean(existing.permission?.drift)
            || legacyOwnFolder
            || worktreeRemoved
          if (invalid) {
            if (existing && !existing.summary.archived) staleSessionId = sessionId
            sessionId = undefined
            sessionInWorktree = false
          } else {
            const synced = await deps.syncMemberSession(input.caller, sessionId, resolved, {
              keepClampedPlan: clampedPreWorktreePlan,
              current: existing,
            })
            if (synced) {
              hasPriorAssistantTurn = existing.messages.some(m => m.role === 'assistant')
              for (const m of existing.messages) priorMessageIds.add(m.id)
            } else {
              staleSessionId = sessionId
              sessionId = undefined
              sessionInWorktree = false
            }
          }
        }
        if (run.cancelled || closed || !isRunCurrent(run)) return

        const historyWithoutPlaceholders = room.messages.filter(m => !placeholderIds.has(m.id))
        let promptMode: 'full' | 'delta' = 'full'
        let promptMessages: readonly AgentRoomMessage[] = historyWithoutPlaceholders
        if (((sessionId && hasPriorAssistantTurn) || switched) && member.lastSeenMessageId && !input.forceFullPrompt) {
          const seenIdx = historyWithoutPlaceholders.findIndex(m => m.id === member.lastSeenMessageId)
          if (seenIdx >= 0) {
            // Everything after what this member was last sent, without its own replies, which its session wrote.
            const delta = historyWithoutPlaceholders
              .slice(seenIdx + 1)
              .filter(m => !(m.author.kind === 'agent' && m.author.agentId === plan.agentId))
              .filter(m => m.text.trim().length > 0 || (m.attachments?.length ?? 0) > 0)
            // A replacement session still needs the roster and worktree rules, but not the transcript already sent.
            if (switched || delta.length > 0) {
              if (!switched) promptMode = 'delta'
              promptMessages = delta
            }
          }
        }

        const worktreeState: 'none' | 'deferred' | 'active' = sessionInWorktree ? 'active' : worktreeCapable ? 'deferred' : 'none'
        const trigger = turnTrigger(room, plan.msgId, historyWithoutPlaceholders, input)
        run.canUpgradeWorktree = worktreeState === 'deferred' && !trigger?.excerptOnly

        // The message that started this turn is always sent whole. Earlier history stays clipped per message.
        const turnCtx = promptContextForTurn(room, plan.msgId, plan.agentId, names, promptMode, input.isRelay)
        const upstreamDiffs = await collectUpstreamDiffs(room, plan.msgId, turnCtx.turnKind, names, trigger?.excerptOnly)
        const prompt = buildRoomTurnPrompt({
          ...trigger,
          ...turnCtx,
          ...(upstreamDiffs?.length ? { upstreamDiffs } : {}),
          room,
          ...(projectName ? { projectName } : {}),
          worktreeState,
          recipient,
          roster,
          recentMessages: promptMessages,
          agentNames: names,
          ...(input.sessionBriefs?.length ? { sessionBriefs: input.sessionBriefs } : {}),
          ...(input.fileRefs?.length ? { fileRefs: input.fileRefs } : {}),
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          isRelay: input.isRelay,
          mode: promptMode,
        })

        const turnReqId = derivedUuid(['agent-room-turn', room.id, plan.msgId])
        run.turnRequestId = turnReqId
        await audited({
          action: 'agent.room.posted',
          actor: actorOf(input.caller),
          detail: {
            roomId: room.id,
            messageId: plan.msgId,
            authorKind: 'agent',
            targetAgentId: plan.agentId,
            relayDepth: run.relayDepth,
            textHash: sha256Hex(prompt),
          },
        })
        if (run.cancelled || closed || !isRunCurrent(run)) return

        if (input.attachments?.length && deps.cloneRoomAttachmentsForTurn) {
          turnAttachmentIds = await deps.cloneRoomAttachmentsForTurn(
            input.caller,
            room.id,
            plan.msgId,
            plan.agentId,
            input.attachments,
            { harnessId: resolved.harnessId, ...(resolved.model ? { model: resolved.model } : {}) },
            sessionId,
          )
        }
        if (run.cancelled || closed || !isRunCurrent(run)) {
          if (turnAttachmentIds.length) await deps.releaseTurnAttachments?.(input.caller, turnAttachmentIds).catch(() => {})
          return
        }

        if (!sessionId) {
          // Normal chat and read-only turns start immediately without creating a Git worktree; isolated worktrees are
          // provisioned on demand only when the Agent emits `[[LATCH_ENTER_WORKTREE]]` or calls `enter_worktree`.
          const started = await deps.startMemberSession(undefined, undefined, input.caller, {
            authorizeMention: authorizeRun(run, resolved.harnessId),
            roomId: room.id,
            roomTitle: room.title,
            agentId: plan.agentId,
            agentName: plan.agentName,
            harnessId: resolved.harnessId,
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(resolved.config?.length ? { config: resolved.config } : {}),
            workspaceId: room.workspaceId ?? 'default',
            worktree: false,
            ...(worktreeState === 'deferred' ? { worktreeDeferred: true } : {}),
            ...(trigger?.excerptOnly ? { excerptOnly: true } : {}),
            prompt,
            ...(turnAttachmentIds.length ? { attachmentIds: turnAttachmentIds } : {}),
            requestId: turnReqId,
          })
          sessionId = started.sessionId
          newlyCreatedSessionId = sessionId
          if (isRunCurrent(run)) run.sessionId = newlyCreatedSessionId
        } else {
          await deps.sendMemberPrompt(input.caller, sessionId, {
            authorizeMention: authorizeRun(run, resolved.harnessId),
            requestId: turnReqId,
            prompt,
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(turnAttachmentIds.length ? { attachmentIds: turnAttachmentIds } : {}),
            ...(trigger?.excerptOnly ? { excerptOnly: true } : {}),
            outsideContent: !!trigger?.reviewed || input.isRelay || historyWithoutPlaceholders.some(m => m.author.kind === 'agent'),
          })
        }

        // If the user stopped, switched rooms, or deleted the room/agent while startup was in flight, retire the
        // newly spawned session cleanly without overwriting the cancelled placeholder.
        if (run.cancelled || closed || !isRunCurrent(run) || !store.get(input.roomId)) {
          if (newlyCreatedSessionId) {
            await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
          }
          if (turnAttachmentIds.length) {
            await deps.releaseTurnAttachments?.(input.caller, turnAttachmentIds).catch(() => {})
          }
          return
        }

        const activeSessionId = sessionId
        const seenMessageId = historyWithoutPlaceholders.at(-1)?.id
        let turnActivated = false
        await store.update(input.roomId, current => {
          if (run.cancelled || closed || !isRunCurrent(run)) return undefined
          const targetMsg = current.messages.find(m => m.id === plan.msgId)
          if (!targetMsg || !isUnsettledLocalRoomStatus(targetMsg.status)) return undefined
          turnActivated = true
          return {
            ...current,
            members: current.members.map(m =>
              m.agentId === plan.agentId
                ? {
                    ...m,
                    sessionId: activeSessionId,
                    ...(seenMessageId ? { lastSeenMessageId: seenMessageId } : {}),
                  }
                : m,
            ),
            messages: current.messages.map(msg =>
              msg.id === plan.msgId && msg.author.kind === 'agent'
                ? {
                    ...msg,
                    author: { ...msg.author, harnessId: resolved.harnessId, sessionId: activeSessionId },
                    sideSessionId: activeSessionId,
                    status: 'running',
                  }
                : msg,
            ),
          }
        })
        if (!turnActivated || run.cancelled || closed || !isRunCurrent(run)) {
          if (newlyCreatedSessionId) {
            await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
          }
          if (turnAttachmentIds.length) {
            await deps.releaseTurnAttachments?.(input.caller, turnAttachmentIds).catch(() => {})
          }
          return
        }

        if (staleSessionId) {
          await deps.retireSession(staleSessionId).catch(() => {})
        }

        activateRun(run, activeSessionId, priorMessageIds)
        bumpLiveRevision(input.roomId)
        scheduleRoomLive(input.roomId, true)
        scheduleSync(run, true)
      } catch (cause) {
        if (turnAttachmentIds.length) {
          await deps.releaseTurnAttachments?.(input.caller, turnAttachmentIds).catch(() => {})
        }
        if (newlyCreatedSessionId) {
          await deps.retireSession(newlyCreatedSessionId, { reason: 'room-retire', releasePristine: true }).catch(() => {})
        }
        // The driver explicitly rejected resume before accepting the new turn. Keep the old transcript and require a manual retry.
        const lost = cause instanceof AppError && cause.code === 'harness-session-lost' && plan.existingSessionId && !newlyCreatedSessionId
        await failStart(run, lost ? new Error('原会话无法恢复，历史记录已保留。点重试可用新会话继续。') : cause, members =>
          lost
            ? members.map(member => {
                if (member.agentId !== plan.agentId || member.sessionId !== plan.existingSessionId) return member
                const { sessionId: _oldSession, lastSeenMessageId: _oldCursor, ...rest } = member
                return rest
              })
            : members,
        )
      }
    }

    const start = (plan: LocalPlaceholderPlan): Promise<void> => {
      const run = runsByAgent.get(plan.agentId)!
      run.startup = launchTarget(plan, run)
      return run.startup
    }
    const executeAll = async (): Promise<void> => {
      if (input.attachments?.length && input.plans.length > 1) {
        for (const plan of input.plans) {
          await start(plan)
        }
      } else {
        await Promise.allSettled(input.plans.map(start))
      }
    }
    runInBackground(executeAll())
  }

  /**
   * Starts one member of this computer on what the person asked of it: the messages that waited for it, or an earlier turn
   * once more. Its place is saved in one write and its start goes on in the background, so nobody waits for a worktree or
   * an ACP start.
   */
  async function startMemberTurn(input: {
    roomId: string
    agentId: string
    caller: DeviceCaller
    relayDepth: number
    triggerMessageId?: string
    sessionBriefs?: readonly RoomSessionRefBrief[]
    fileRefs?: readonly AgentRoomFileRef[]
    attachments?: readonly AttachmentRef[]
    replyTo?: { speaker: string; text: string }
    /** The waiting messages this turn answers. It starts only while they still wait and the member is free. */
    deferred?: DeferredPosts
    /** An earlier turn once more, sent whole. What the member is doing is stopped for it. */
    retry?: { messageId?: string; cancelScope: CancelledLocalTargetScope; coversWaiting: boolean }
  }): Promise<void> {
    const { roomId, agentId, caller, relayDepth, triggerMessageId, deferred, retry } = input
    const room = deps.store().get(roomId)
    if (!room) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
    if (!room.members.some(m => m.agentId === agentId)) throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')

    const turn = {
      roomId,
      caller,
      relayDepth,
      ...(input.sessionBriefs?.length ? { sessionBriefs: input.sessionBriefs } : {}),
      ...(input.fileRefs?.length ? { fileRefs: input.fileRefs } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(retry ? { forceFullPrompt: true } : {}),
    }
    const directMentions = deferred?.separate === 'answer' ? undefined : deferred?.separate
    let plans: LocalPlaceholderPlan[] = []
    let runsByAgent: Map<string, ActiveRun> | undefined
    await writeRoom(
      roomId,
      (current, at, follow) => {
        if (!current.members.some(m => m.agentId === agentId)) return undefined
        if (retry) checkReviewedRetry(current, retry.messageId, agentId, localResponder)
        if (deferred) {
          if (deferredPosts.first(roomId, agentId) !== deferred || isAnswering(current, agentId)) return undefined
          if (directMentions) checkDirectMention(current, triggerMessageId, directMentions, caller, agentId)
          else {
            recheck(caller, 'run')
            deps.agentAccess(caller, true)
          }
          if (deferred.separate === 'answer') {
            const plan = current.messages.find(m => m.id === triggerMessageId)?.plan
            if (plan?.mode !== 'answer' || !plan.responders.includes(agentId) || !localResponder(agentId))
              throw new AppError(409, 'room-responder-changed', '回应人已不可用，请重新核对。')
            validateRoomAudience(plan, current)
          }
        }
        const before = retry ? retry.cancelScope.settleInStore(current.messages, '（已停止）') : current.messages
        plans = prepareLocalPlaceholders(current, caller, [agentId], at)
        const runs = buildStartingRuns({
          ...turn,
          ...(directMentions ? { directMentions } : {}),
          plans,
          isRelay: retry !== undefined && relayDepth > 0,
        })
        runsByAgent = runs
        follow.undo.push(() => rollbackStartingRuns(runs))
        for (const run of runs.values()) registerRun(run)
        const { pausedReason, ...base } = current
        const record: AgentRoomRecord = {
          ...base,
          // Asking again lifts the hold a failure left. Any other pause stays.
          ...(pausedReason && !(retry && pausedReason === 'error') ? { pausedReason } : {}),
          messages: [
            ...before,
            ...plans.map((p): AgentRoomMessage => ({
              id: p.msgId,
              at: p.startedAt,
              author: {
                kind: 'agent',
                agentId: p.agentId,
                agentName: p.agentName,
                harnessId: p.harnessId,
                sessionId: p.existingSessionId ?? '',
              },
              ...(p.existingSessionId ? { sideSessionId: p.existingSessionId } : {}),
              text: '',
              status: 'sending',
              ...(relayDepth > 0 ? { relayDepth } : {}),
              ...(triggerMessageId ? { triggerMessageId } : {}),
            })),
          ],
        }
        if (deferred) follow.undo.push(deferredPosts.take(roomId, p => p === deferred).putBack)
        else if (retry?.coversWaiting) follow.undo.push(takeCoveredPosts(roomId, agentId).putBack)
        return advanceWithout({
          record,
          replies: newlyCancelled(current.messages, before),
          startedBy: retry?.cancelScope.detached.startedBy ?? new Map(),
          caller,
          at,
          follow,
        })
      },
      retry ? { saved: () => retry.cancelScope.cancelLateSessions() } : {},
    )
    if (!plans.length) return
    await launchPreparedLocalTurns({ ...turn, plans, ...(runsByAgent ? { runsByAgent } : {}), isRelay: false })
    deps.notifyChanged()
  }

  const pruneRemovedAgents = async (isRemoved: (agentId: string) => boolean, notify: boolean): Promise<boolean> => {
    const store = deps.store()
    const sessionsToRetire = new Set<string>()
    let anyChanged = false

    for (const room of store.list()) {
      // Whose permission the others go on with. Without it, what waited for a deleted Agent waits for the person.
      const startedBy = new Map<string, DeviceCaller>()
      for (const [agentId, run] of [...(roomRunsOf(room.id)?.entries() ?? [])]) {
        if (!isRemoved(agentId)) continue
        run.cancelled = true
        unregisterRun(run)
        if (run.sessionId) sessionsToRetire.add(run.sessionId)
        startedBy.set(run.messageId, run.caller)
      }

      const hasRemovedMember = room.members.some(m => isRemoved(m.agentId))
      const hasUnsettledRemovedTurn = room.messages.some(msg => {
        if (msg.author.kind !== 'agent' || !isRemoved(msg.author.agentId)) return false
        if (msg.remote) return UNSETTLED_REMOTE_STATUSES.has(msg.remote.status)
        return isUnsettledLocalRoomStatus(msg.status)
      })
      if (hasRemovedMember || hasUnsettledRemovedTurn) {
        const overlays = remoteLiveOverlays.get(room.id)
        if (overlays) {
          for (const msg of room.messages) {
            if (msg.author.kind === 'agent' && isRemoved(msg.author.agentId)) overlays.delete(msg.id)
          }
          if (overlays.size === 0) remoteLiveOverlays.delete(room.id)
        }
      }
      if (!hasRemovedMember && !hasUnsettledRemovedTurn) continue

      for (const m of room.members) {
        if (isRemoved(m.agentId) && m.sessionId) sessionsToRetire.add(m.sessionId)
      }

      await writeRoom(
        room.id,
        (current, at, follow) => {
          const nextMembers = current.members.filter(m => !isRemoved(m.agentId))
          let msgChanged = false
          const nextMessages = current.messages.map(msg => {
            if (msg.author.kind !== 'agent' || !isRemoved(msg.author.agentId)) return msg
            if (msg.remote) {
              if (!UNSETTLED_REMOTE_STATUSES.has(msg.remote.status)) return msg
              msgChanged = true
              return {
                ...msg,
                status: 'cancelled' as const,
                remote: { ...msg.remote, status: 'cancelled' as const, revision: msg.remote.revision + 1 },
              }
            }
            if (!isUnsettledLocalRoomStatus(msg.status)) return msg
            msgChanged = true
            return { ...msg, status: 'cancelled' as const, text: msg.text || '（该 Agent 已删除）' }
          })
          if (nextMembers.length === current.members.length && !msgChanged) return undefined
          return advanceWithout({
            record: withoutFailurePause({ ...current, members: nextMembers, messages: nextMessages }),
            replies: [...newlyCancelled(current.messages, nextMessages), ...repliesLeftBehind(current, isRemoved)],
            turns: takeTurnsOf(current, isRemoved, follow),
            startedBy,
            caller: undefined,
            at,
            follow,
          })
        },
        { touchUpdatedAt: false },
      )
      bumpLiveRevision(room.id)
      anyChanged = true
    }

    if (sessionsToRetire.size) {
      await Promise.allSettled([...sessionsToRetire].map(sid => deps.retireSession(sid)))
    }
    if (notify && anyChanged) deps.notifyChanged()
    return anyChanged
  }

  interface CachedRoomNotificationRound {
    namesSig: string
    latestSubstantive: HostRoomNotificationInput['settledReply'] | undefined
  }
  const roomNotifCache = new WeakMap<AgentRoomRecord, CachedRoomNotificationRound>()

  return {
    features(caller): Partial<HostFeatures> {
      return caller.device?.dataScope === 'all'
        ? {
            agentRooms: true,
            agentRoomsRemote: true,
            roomCollaboration: true,
            roomTextRouting: true,
            roomDirectMentions: true,
            roomQuestionReplies: true,
          }
        : {}
    },

    summaries(tasks, approvals) {
      const store = deps.store()
      const rooms = store.list()
      if (!rooms.length) return []
      let taskMap: Map<string, TaskSummary> | undefined
      const getTaskMap = (): ReadonlyMap<string, TaskSummary> => {
        if (!taskMap) taskMap = new Map(tasks.map(t => [t.id, t]))
        return taskMap
      }
      return rooms.map(room => {
        const staticProj = getRoomStaticProjection(room)
        const roomTasks = staticProj.runningSideChecks.length > 0 ? getTaskMap() : undefined
        return projectRoomSummary(room, liveOf(room, roomTasks, approvals))
      })
    },

    notificationSnapshots(tasks) {
      const store = deps.store()
      const rooms = store.list()
      if (!rooms.length) return []
      let taskMap: Map<string, TaskSummary> | undefined
      const getTaskMap = (): ReadonlyMap<string, TaskSummary> => {
        if (!taskMap) taskMap = new Map(tasks.map(t => [t.id, t]))
        return taskMap
      }
      const out: HostRoomNotificationInput[] = []
      for (const room of rooms) {
        if (room.archived) continue
        const candidates = room.members
          .map(m => ({ id: m.agentId, name: deps.findAgent(m.agentId)?.name ?? '' }))
          .filter(c => c.name.length > 0)
        const namesSig = candidates.map(c => `${c.id}:${c.name}`).join('\u0000')

        let cached = roomNotifCache.get(room)
        if (!cached || cached.namesSig !== namesSig) {
          const { lastAskedIdx } = getRoomStaticProjection(room)
          const seenNotifs = new Set(room.seenNotificationIds ?? [])
          let latestSubstantive: HostRoomNotificationInput['settledReply'] | undefined
          for (let i = lastAskedIdx + 1; i < room.messages.length; i += 1) {
            const msg = room.messages[i]!
            if (msg.author.kind !== 'agent' || msg.status !== 'completed') continue
            if (msg.text === ROOM_NO_REPLY_TEXT || isRoomNoReply(msg.text)) continue
            const agentName = deps.findAgent(msg.author.agentId)?.name ?? msg.author.agentName
            const mentionsUser = msg.mentionsUser === true || (msg.mentionsUser !== false && roomMessageMentionsUser(msg.text, candidates))
            const opened = seenNotifs.has(msg.id)
            latestSubstantive = {
              messageId: msg.id,
              at: msg.at,
              agentId: msg.author.agentId,
              ...(agentName ? { agentName } : {}),
              excerpt: msg.text,
              ...(mentionsUser ? { mentionsUser: true } : {}),
              ...(opened ? { opened: true } : {}),
            }
          }
          cached = { namesSig, latestSubstantive }
          roomNotifCache.set(room, cached)
        }

        const busy = isRoomBusy(room)
        const heldSteps = heldStepsOf(room)
        const held = waitsForPerson(room, heldSteps).at(-1)?.lineId
        const tasksToInspect = getRoomStaticProjection(room).runningSideChecks.length > 0 ? getTaskMap() : undefined
        const rawFailures = unseenRoomFailures(room, tasksToInspect, turnsStillDue(room, heldSteps))
        const failures: HostRoomNotificationInput['failures'][number][] = rawFailures.map(f => {
          const msg = room.messages.find(m => m.id === f.messageId)
          const agentId = msg?.author.kind === 'agent' ? msg.author.agentId : undefined
          const agentName =
            (agentId ? deps.findAgent(agentId)?.name : undefined) ?? (msg?.author.kind === 'agent' ? msg.author.agentName : undefined)
          const excerpt = msg?.error || (msg?.text && !isUnfinishedRoomText(msg.text) ? msg.text : undefined)
          return {
            messageId: f.messageId,
            at: msg?.at ?? room.updatedAt,
            ...(agentId ? { agentId } : {}),
            ...(agentName ? { agentName } : {}),
            ...(f.sessionId ? { sessionId: f.sessionId } : {}),
            ...(excerpt ? { excerpt } : {}),
          }
        })

        out.push({
          id: room.id,
          title: room.title,
          ...(room.workspaceId ? { workspaceId: room.workspaceId } : {}),
          notifications: (room.notifications ?? 'all') as AgentRoomNotificationMode,
          busy,
          ...(held ? { held } : {}),
          ...(room.pausedReason ? { pausedReason: room.pausedReason } : {}),
          ...(!busy && !held && !room.pausedReason && !rawFailures.some(f => !f.earlier) && cached.latestSubstantive
            ? { settledReply: cached.latestSubstantive }
            : {}),
          failures,
        })
      }
      return out
    },

    canRequestWorktreeUpgrade(sessionId, fallback) {
      const run = sessionRuns.get(sessionId) ?? (fallback ? activeRuns.get(fallback.roomId)?.get(fallback.agentId) : undefined)
      return Boolean(run && isRunCurrent(run) && run.canUpgradeWorktree && !run.upgradingWorktree)
    },

    requestWorktreeUpgrade(sessionId, fallback) {
      const run = sessionRuns.get(sessionId) ?? (fallback ? activeRuns.get(fallback.roomId)?.get(fallback.agentId) : undefined)
      if (!run || !isRunCurrent(run) || !run.canUpgradeWorktree || run.upgradingWorktree) return false
      run.worktreeRequested = true
      queueMicrotask(() => {
        if (isRunCurrent(run)) scheduleSync(run, true)
      })
      return true
    },

    forgetAgent(agentId, options) {
      return pruneRemovedAgents(id => id === agentId, options?.notify ?? true)
    },

    reconcileAgents(liveAgentIds) {
      return pruneRemovedAgents(id => !liveAgentIds.has(id), false)
    },

    async recoverRooms() {
      const store = deps.store()
      for (const room of store.list()) {
        const interrupted = store.interrupted.get(room.id) ?? new Set<string>()
        const closedAfter = Date.parse(room.updatedAt)
        const waitEnded = room.messages.filter(m => (remoteWaitEnd(m) ?? 0) > closedAfter && remoteWaitEnd(m)! <= now())
        if (interrupted.size || waitEnded.length || room.pausedReason === 'relay-limit') {
          const cut = new Set([...interrupted, ...waitEnded.map(m => m.id)])
          await store.update(
            room.id,
            (current, at) => {
              const record = holdInterrupted(withoutLimitPause(current, at), cut, at, RESTARTED)
              return record === current ? undefined : record
            },
            { touchUpdatedAt: false },
          )
        }
        watchRemoteWaits(room.id)
      }
    },

    async close() {
      closed = true
      unsubscribeHub()
      // What waits only in memory is said in its room before it is forgotten.
      const waiting = deps
        .store()
        .list()
        .filter(({ id }) => deferredPosts.of(id).length || deferredRelays.of(id).length)
      await Promise.allSettled(
        waiting.map(({ id }) =>
          writeRoom(id, (current, at, follow) => leaveWaiting(current, at, follow, RESTARTED), { touchUpdatedAt: false }),
        ),
      )
      for (const byAgent of activeRuns.values()) {
        for (const run of byAgent.values()) {
          run.cancelled = true
          if (run.throttleTimer) clearTimeout(run.throttleTimer)
          if (run.watchdog) clearTimeout(run.watchdog)
        }
      }
      for (const timer of roomLiveTimers.values()) clearTimeout(timer)
      roomLiveTimers.clear()
      roomLiveLastSentAt.clear()
      for (const timer of roomNativeLiveTimers.values()) clearTimeout(timer)
      roomNativeLiveTimers.clear()
      roomNativeLiveLastSentAt.clear()
      activeRuns.clear()
      sessionRuns.clear()
      deferredRelays.clear()
      deferredPosts.clear()
      remotePlaces.clear()
      for (const { timer } of remoteWaits.values()) clearTimeout(timer)
      remoteWaits.clear()
      roomLiveRevisions.clear()
      remoteLiveOverlays.clear()
      // A reply being recorded left `activeRuns` already and may not be in the store's queue yet; a start still saves its session.
      while (background.size) await Promise.all(background)
    },

    async route({ req, res, path: pathname, method, caller }): Promise<boolean> {
      if (!pathname.startsWith(ROOMS_ROOT)) return false
      const store = deps.store()

      // GET /link/api/agent-rooms/remote-turns (desktop background follower for active and auto-dispatchable cross-computer turns)
      if (pathname === ROOMS_REMOTE_TURNS) {
        if (method !== 'GET') throw new AppError(405, 'method-not-allowed', '不支持此操作')
        context.requireScope(caller, 'view')
        requireRemoteCaller(caller)
        const wantsMeta = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('meta') === '1'
        const turns: Array<{
          roomId: string
          messageId: string
          autoDispatch?: true
          hostId?: string
          status?: AgentRoomRemoteStatus
          retryOffline?: true
        }> = []
        const nowMs = now()
        for (const room of store.list()) {
          if (room.archived) continue
          for (const msg of room.messages) {
            const agent = msg.remote ? deps.findAgent(msg.remote.customAgentId) : undefined
            if (!msg.remote || msg.triggerDeviceId !== caller.device.id || !agent) continue
            const needsReplySync =
              msg.replySyncPending === true
              && msg.remote.status === 'completed'
              && msg.remoteDispatch?.syncReply === true
              && room.syncRemoteReplies !== false
              && !msg.text.trim()
            if (msg.remote.deviceId && (REMOTE_FOLLOWED_STATUSES.has(msg.remote.status) || needsReplySync)) {
              turns.push({
                roomId: room.id,
                messageId: msg.id,
                ...(wantsMeta ? { hostId: msg.remote.hostId, status: msg.remote.status } : {}),
              })
              continue
            }
            const bindingMatches = agent.workComputer?.hostId === msg.remote.hostId && agent.workComputer?.agentId === msg.remote.agentId
            const isRelay = roomTurnKind(room.messages, msg) !== 'direct'
            const relayAllowed =
              !isRelay
              || (relaysMayRun(room)
                && msg.remoteDispatch !== undefined
                && msg.remoteDispatch.workspaceId !== REVOKED_RELAY_SCOPE
                && msg.remoteDispatch.workspaceId === room.workspaceId)
            const isRecent = Number.isFinite(Date.parse(msg.at)) && nowMs - Date.parse(msg.at) < REMOTE_WAIT_MS
            const recentOffline = wantsMeta && msg.remote.status === 'offline' && isRecent
            if (
              !msg.remote.deviceId
              // Whoever handed the work over went on without it once the wait was over.
              && ((msg.remote.status === 'prepared' && (!isRelay || isRecent)) || recentOffline)
              && bindingMatches
              && relayAllowed
              && room.members.some(m => m.agentId === msg.remote!.customAgentId)
            ) {
              turns.push({
                roomId: room.id,
                messageId: msg.id,
                autoDispatch: true,
                ...(wantsMeta
                  ? {
                      hostId: msg.remote.hostId,
                      status: msg.remote.status,
                      ...(recentOffline ? { retryOffline: true as const } : {}),
                    }
                  : {}),
              })
            }
          }
        }
        json(res, { turns })
        return true
      }

      // POST /link/api/agent-rooms/:id/messages/:msgId/remote/live (ephemeral in-memory live progress for active remote turns)
      const remoteLiveMatch = ROOM_MESSAGE_REMOTE_LIVE.exec(pathname)
      if (remoteLiveMatch) {
        if (method !== 'POST') throw new AppError(405, 'method-not-allowed', '不支持此操作')
        const roomId = remoteLiveMatch[1]!
        const messageId = remoteLiveMatch[2]!
        context.requireScope(caller, 'view')
        requireRemoteCaller(caller)
        const record = store.get(roomId)
        if (!record) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        const msg = record.messages.find(m => m.id === messageId)
        if (!msg?.remote || msg.triggerDeviceId !== caller.device.id) {
          throw new AppError(404, 'room-message-not-found', '找不到这条发往其他电脑的消息。')
        }
        const body = remoteLiveSchema.parse(await jsonBody(req, REMOTE_REPORT_LIMIT))
        if (msg.remote.status !== 'running' && msg.remote.status !== 'waiting-approval') {
          json(res, { ok: true, changed: false })
          return true
        }
        const syncAllowed = msg.remoteDispatch?.syncReply === true && record.syncRemoteReplies !== false
        const safeText = syncAllowed && body.text !== undefined ? cleanRoomReply(body.text) : undefined
        const safeActivity =
          body.liveActivity !== undefined
            ? redactKnownSecrets(body.liveActivity).replace(CTRL_ACTIVITY, '').trim().slice(0, 80) || undefined
            : undefined
        const nextOverlay: RoomLiveMessageOverlay = {
          ...(safeText !== undefined ? { text: safeText } : {}),
          ...(safeActivity !== undefined ? { liveActivity: safeActivity } : {}),
          ...(body.toolCount !== undefined && body.toolCount > 0 ? { toolCount: body.toolCount } : {}),
        }
        let roomMap = remoteLiveOverlays.get(roomId)
        const prev = roomMap?.get(messageId)
        const changed =
          prev?.text !== nextOverlay.text || prev?.liveActivity !== nextOverlay.liveActivity || prev?.toolCount !== nextOverlay.toolCount
        if (changed) {
          if (!roomMap) {
            roomMap = new Map()
            remoteLiveOverlays.set(roomId, roomMap)
          }
          roomMap.set(messageId, nextOverlay)
          bumpLiveRevision(roomId)
          scheduleRoomLive(roomId)
          scheduleNativeRoomLive(roomId)
        }
        json(res, { ok: true, changed })
        return true
      }

      // GET/PATCH /link/api/agent-rooms/:id/messages/:msgId/remote (desktop-only cross-computer receipt lifecycle)
      const remoteMatch = ROOM_MESSAGE_REMOTE.exec(pathname)
      if (remoteMatch) {
        const roomId = remoteMatch[1]!
        const messageId = remoteMatch[2]!
        context.requireScope(caller, 'view')
        requireRemoteCaller(caller)
        const authored = (record: AgentRoomRecord | undefined, allowClaimPrepared = false) => {
          if (!record) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
          const msg = record.messages.find(m => m.id === messageId)
          if (!msg?.remote) {
            throw new AppError(404, 'room-message-not-found', '找不到这条发往其他电脑的消息。')
          }
          const unclaimedPrepared = allowClaimPrepared && !msg.remote.deviceId && msg.remote.status === 'prepared'
          if (msg.triggerDeviceId !== caller.device.id && !unclaimedPrepared) {
            throw new AppError(404, 'room-message-not-found', '找不到这条发往其他电脑的消息。')
          }
          // Prefer immutable dispatch payload & sync scope frozen at prepare time so renaming the room or changing
          // members/toggles later never mutates confirmed prompt text or retroactively widens older dispatches.
          let promptText: string
          let promptHash: string
          let syncAllowed: boolean
          if (msg.remoteDispatch) {
            promptText = msg.remoteDispatch.promptText
            promptHash = msg.remoteDispatch.promptHash
            // Turning room sync OFF immediately narrows even in-flight dispatches; turning ON only covers new dispatches.
            syncAllowed = msg.remoteDispatch.syncReply === true && record.syncRemoteReplies !== false
          } else {
            const trigger = msg.triggerMessageId ? record.messages.find(m => m.id === msg.triggerMessageId) : undefined
            promptText = trigger?.text ?? ''
            if (trigger?.author.kind === 'agent') {
              const speakerName = deps.findAgent(trigger.author.agentId)?.name ?? trigger.author.agentName ?? 'Agent'
              promptText = formatRemoteHandoffPrompt({
                roomTitle: record.title,
                speakerName,
                text: trigger.text,
                maxChars: REMOTE_TEXT_MAX,
              })
            } else if (trigger?.author.kind === 'person' && trigger.replyToId) {
              const quoted = record.messages.find(m => m.id === trigger.replyToId)
              if (quoted?.text.trim()) {
                const quotedSpeaker =
                  quoted.author.kind === 'person'
                    ? '用户'
                    : quoted.author.kind === 'system'
                      ? '系统'
                      : (deps.findAgent(quoted.author.agentId)?.name ?? quoted.author.agentName ?? 'Agent')
                const safeQuote = redactKnownSecrets(quoted.text)
                  .replace(/\[conversation-ref:[\da-f-]{36}\]/gu, '[已省略会话引用]')
                  .trim()
                const prefix = `[引用 ${quotedSpeaker}]: ${safeQuote.length > 600 ? `${safeQuote.slice(0, 599)}…` : safeQuote}\n\n`
                if (prefix.length + trigger.text.length <= REMOTE_TEXT_MAX) {
                  promptText = `${prefix}${trigger.text}`
                }
              }
            }
            promptHash = sha256Hex(promptText)
            // Legacy dispatches without a frozen `remoteDispatch` consent record never retroactively sync reply bodies.
            syncAllowed = false
          }
          return { record, msg, remote: msg.remote, promptText, promptHash, syncAllowed }
        }
        if (method === 'GET') {
          const dispatch = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('dispatch') === '1'
          const { record, msg, remote, promptText, promptHash, syncAllowed } = authored(store.get(roomId), dispatch)
          if (dispatch) {
            context.requireScope(caller, 'run')
            requireRemoteCaller(caller, remote)
            checkRemoteRoomText(promptText)
          }
          json(res, {
            roomId,
            roomTitle: record.title,
            message: projectRoomMessage(msg),
            promptText,
            promptHash,
            dispatchId: remoteTurnDispatchId(caller.device.id, roomId, msg.id),
            syncRemoteReplies: syncAllowed,
            ...(msg.replySyncPending ? { replySyncPending: true } : {}),
          })
          return true
        }
        if (method === 'PATCH') {
          const { report, replyText, replySyncPending } = parseRoomRemoteReport(await jsonBody(req, REMOTE_REPORT_LIMIT))
          const updated = await writeRoom(
            roomId,
            (record, at, follow) => {
              const claiming = Boolean(report.deviceId) || report.status === 'offline'
              const { msg, remote, syncAllowed } = authored(record, claiming)
              if (!remote.deviceId && report.deviceId) {
                context.requireScope(caller, 'run')
                requireRemoteCaller(caller, remote)
              }
              const nextRemote = updateRemoteWorkPost(remote, report)
              // Only accept reply body when the turn has definitively COMPLETED with verified remote sessionId + messageId
              // AND sync is allowed for this dispatch (enforcing the completeness boundary on the Host itself).
              const acceptingFinalReply =
                syncAllowed
                && nextRemote.status === 'completed'
                && Boolean(nextRemote.sessionId)
                && Boolean(nextRemote.messageId)
                && replyText !== undefined
              const cleanedReply = acceptingFinalReply ? cleanRoomReply(replyText) : undefined
              const replyChanged = acceptingFinalReply && cleanedReply !== msg.text
              const nextReplySyncPending = acceptingFinalReply
                ? false
                : syncAllowed && nextRemote.status === 'completed' && !msg.text.trim()
                  ? replySyncPending === true
                    ? true
                    : replySyncPending === false
                      ? false
                      : msg.replySyncPending === true
                  : false
              const replySyncChanged = Boolean(msg.replySyncPending) !== nextReplySyncPending
              if ((replyChanged || replySyncChanged) && nextRemote === remote && remote.revision !== report.baseRevision) {
                throw new AppError(409, 'remote-post-changed', '投递回执已变化，请重新读取。')
              }
              if (nextRemote === remote && msg.triggerDeviceId === caller.device.id && !replyChanged && !replySyncChanged) return undefined
              const selfAgentId = msg.author.kind === 'agent' ? msg.author.agentId : undefined
              const senderStillMember = Boolean(selfAgentId && record.members.some(m => m.agentId === selfAgentId))
              const sameProjectScope = Boolean(
                msg.remoteDispatch
                && msg.remoteDispatch.workspaceId !== REVOKED_RELAY_SCOPE
                && msg.remoteDispatch.workspaceId === record.workspaceId,
              )
              const allMemberCandidates = record.members
                .map(m => ({ id: m.agentId, name: deps.findAgent(m.agentId)?.name ?? '' }))
                .filter(c => c.name.length > 0)
              const nextText = acceptingFinalReply ? cleanedReply! : msg.text
              const rawMentions = acceptingFinalReply
                ? nextText
                  ? parseRoomMentions(nextText, allMemberCandidates).filter(id => id !== selfAgentId)
                  : []
                : (msg.mentions ?? [])
              const allowRemoteMentions = senderStillMember && sameProjectScope && syncAllowed
              const nextMentions = allowRemoteMentions ? rawMentions : []
              const nextMentionsUser = acceptingFinalReply
                ? Boolean(
                    nextText
                    && nextRemote.status === 'completed'
                    && !isRoomNoReply(nextText)
                    && roomMessageMentionsUser(nextText, allMemberCandidates),
                  )
                : Boolean(msg.mentionsUser)
              const nextLetter = acceptingFinalReply ? (nextText ? classifyRoomLetter(nextText, rawMentions) : undefined) : msg.letter
              const wasTerminalReady = REMOTE_TERMINAL_STATUSES.has(remote.status) && !msg.replySyncPending
              const nowTerminalReady = REMOTE_TERMINAL_STATUSES.has(nextRemote.status) && !nextReplySyncPending
              const wasCompletedWithText = remote.status === 'completed' && msg.text.trim().length > 0
              const nowCompletedWithText = nextRemote.status === 'completed' && nextText.trim().length > 0

              let nextMessages: AgentRoomRecord['messages'] = record.messages.map(entry => {
                if (entry.id !== messageId) return entry
                const { replySyncPending: _oldPending, ...withoutPending } = entry
                const settlingTerminal = REMOTE_TERMINAL_STATUSES.has(nextRemote.status)
                const liveToolCount = settlingTerminal ? remoteLiveOverlays.get(roomId)?.get(messageId)?.toolCount : undefined
                const elapsedMs = settlingTerminal && entry.durationMs === undefined ? now() - Date.parse(entry.at) : undefined
                const nextDurationMs =
                  elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0
                    ? Math.min(86_400_000, Math.round(elapsedMs))
                    : entry.durationMs
                const nextToolCount =
                  liveToolCount !== undefined && liveToolCount > (entry.toolCount ?? 0) ? liveToolCount : entry.toolCount
                if (!acceptingFinalReply) {
                  return {
                    ...withoutPending,
                    triggerDeviceId: caller.device.id,
                    remote: nextRemote,
                    status: roomStatusOfRemote(nextRemote.status),
                    ...(nextToolCount !== undefined && nextToolCount > 0 ? { toolCount: nextToolCount } : {}),
                    ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
                    ...(nextReplySyncPending ? { replySyncPending: true as const } : {}),
                  }
                }
                // Replace final text, mentions, and letter wholesale so stale intermediate mentions NEVER linger.
                const {
                  mentions: _oldMentions,
                  mentionsUser: _oldMentionsUser,
                  asksPerson: _oldQuestion,
                  questionState: _oldState,
                  letter: _oldLetter,
                  ...entryBase
                } = withoutPending
                return {
                  ...entryBase,
                  triggerDeviceId: caller.device.id,
                  remote: nextRemote,
                  status: roomStatusOfRemote(nextRemote.status),
                  text: nextText,
                  ...(nextToolCount !== undefined && nextToolCount > 0 ? { toolCount: nextToolCount } : {}),
                  ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
                  ...(nextLetter ? { letter: nextLetter } : {}),
                  ...(nextMentions.length ? { mentions: nextMentions } : {}),
                  ...(nextRemote.status === 'completed' ? { mentionsUser: nextMentionsUser } : {}),
                }
              })

              if (
                !wasCompletedWithText
                && nowCompletedWithText
                && syncAllowed
                && (!senderStillMember || !sameProjectScope)
                && !record.archived
                && !closed
                && rawMentions.length > 0
              ) {
                const author = msg.author.kind === 'agent' ? (deps.findAgent(msg.author.agentId)?.name ?? 'Agent') : 'Agent'
                const names = rawMentions.map(id => deps.findAgent(id)?.name).filter((name): name is string => Boolean(name))
                if (names.length) {
                  nextMessages = [
                    ...nextMessages,
                    {
                      id: newRoomMessageId(),
                      at,
                      author: { kind: 'system' },
                      text: `${author} @ 了 ${names.join('、')}，但聊天室成员或关联项目已变化，对方没有回应。需要的话直接 @ ${names.join('、')}。`,
                    },
                  ]
                }
              }

              const next: AgentRoomRecord = { ...record, messages: nextMessages }
              const settles = (!wasTerminalReady && nowTerminalReady) || (!wasCompletedWithText && nowCompletedWithText)
              return settles ? advanceRoom({ record: next, settledMessageId: messageId, caller, at, follow }) : next
            },
            {
              saved: () => {
                const latestStatus = store.get(roomId)?.messages.find(m => m.id === messageId)?.remote?.status
                if (latestStatus && REMOTE_TERMINAL_STATUSES.has(latestStatus)) {
                  const overlays = remoteLiveOverlays.get(roomId)
                  if (overlays) {
                    overlays.delete(messageId)
                    if (overlays.size === 0) remoteLiveOverlays.delete(roomId)
                  }
                }
                watchRemoteWaits(roomId, caller)
                bumpLiveRevision(roomId)
                deps.notifyChanged()
              },
            },
          )
          const latestMsg = updated.messages.find(m => m.id === messageId)
          if (!latestMsg) throw new AppError(404, 'room-message-not-found', '找不到这条发往其他电脑的消息。')
          json(res, { message: projectRoomMessage(latestMsg) })
          return true
        }
        throw new AppError(405, 'method-not-allowed', '不支持此操作')
      }

      // GET /link/api/agent-rooms
      if (pathname === ROOMS_ROOT && method === 'GET') {
        context.requireScope(caller, 'view')
        deps.agentAccess(caller, false)
        const rooms = store.list()
        const tasks = await resolveRoomFailureTasks(rooms)
        const approvals = hub.approvals()
        json(res, { rooms: rooms.map(room => projectRoomSummary(room, liveOf(room, tasks, approvals))) })
        return true
      }

      // POST /link/api/agent-rooms
      if (pathname === ROOMS_ROOT && method === 'POST') {
        context.requireScope(caller, 'run')
        deps.agentAccess(caller, true)
        limits.classC.take(caller.device.id)
        const body = createRoomSchema.parse(await jsonBody(req, BODY_LIMIT))
        const title = sanitizeRoomTitle(body.title)
        const uniqueIds = [...new Set(body.memberIds)]

        const payloadHash = sha256Hex(
          canonicalJson({
            title,
            workspaceId: body.workspaceId ?? null,
            worktree: body.worktree ?? false,
            memberIds: uniqueIds,
            autoRelay: body.autoRelay ?? true,
            ...(body.syncRemoteReplies !== undefined ? { syncRemoteReplies: body.syncRemoteReplies } : {}),
            ...(body.notifications !== undefined ? { notifications: body.notifications } : {}),
            ...(body.replies ? { replies: body.replies } : {}),
            relayLimit: body.relayLimit ?? AGENT_ROOM_LIMITS.relayLimitDefault,
          }),
        )
        const existing = store.findByCreateReceipt(caller.device.id, body.requestId)
        if (existing) {
          if (existing.payloadHash !== payloadHash) {
            throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的聊天室配置。')
          }
          json(res, { room: projectRoomDetail(existing.room, liveOf(existing.room)) })
          return true
        }

        if (body.workspaceId && body.workspaceId !== 'default') deps.assertWorkspace(body.workspaceId)
        for (const agentId of uniqueIds) validateRoomAgent(agentId)
        checkDefaultResponder(body.replies, uniqueIds)
        const roomId = newRoomId()
        await audited({
          action: 'agent.room.changed',
          actor: actorOf(caller),
          detail: { roomId, operation: 'create', memberCount: uniqueIds.length },
        })
        const created = await store.create({
          id: roomId,
          title,
          ...(body.workspaceId ? { workspaceId: body.workspaceId } : {}),
          ...(body.worktree !== undefined ? { worktree: body.worktree } : {}),
          memberIds: uniqueIds,
          ...(body.autoRelay !== undefined ? { autoRelay: body.autoRelay } : {}),
          ...(body.syncRemoteReplies !== undefined ? { syncRemoteReplies: body.syncRemoteReplies } : {}),
          ...(body.notifications !== undefined ? { notifications: body.notifications } : {}),
          ...(body.replies ? { replies: body.replies } : {}),
          ...(body.relayLimit !== undefined ? { relayLimit: body.relayLimit } : {}),
          receipt: { deviceId: caller.device.id, requestId: body.requestId, payloadHash },
        })
        deps.notifyChanged()
        json(res, { room: projectRoomDetail(created, liveOf(created)) }, 201)
        return true
      }

      const uiMatch = ROOM_MESSAGE_UI.exec(pathname)
      if (uiMatch && method === 'GET') {
        context.requireScope(caller, 'view')
        deps.agentAccess(caller, false)
        const roomId = uiMatch[1]!
        const messageId = uiMatch[2]!
        const current = () => store.get(roomId)?.messages.find(m => m.id === messageId)
        const msg = current()
        const missing = () => new AppError(404, 'room-ui-missing', '找不到这条消息的交互视图，请查看原会话。')
        if (!msg?.hasUi || msg.remote || msg.author.kind !== 'agent' || msg.status !== 'completed') throw missing()
        const ui = await store.readUi(roomId, messageId).catch(() => undefined)
        recheck(caller, 'view')
        deps.agentAccess(caller, false)
        const latest = current()
        if (
          !latest?.hasUi
          || latest.author.kind !== 'agent'
          || latest.author.sessionId !== msg.author.sessionId
          || latest.author.agentId !== msg.author.agentId
          || !ui
        )
          throw missing()
        json(res, ui)
        return true
      }

      const filesMatch = ROOM_FILES.exec(pathname)
      if (filesMatch && method === 'GET') {
        context.requireScope(caller, 'view')
        deps.agentAccess(caller, false)
        const room = store.get(filesMatch[1]!)
        if (!room || room.archived) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        const before = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('before')
        const end = before === null ? room.messages.length : room.messages.findIndex(m => m.id === before)
        if (end < 0) throw new AppError(409, 'room-conflict', '聊天室文件列表已更新，请重新读取。')
        // No Harness reads or filesystem work here. Never project the copies delivered to individual members.
        const result: AgentRoomFiles = { attachments: [], sources: [] }
        for (let i = end - 1; i >= 0; i--) {
          const msg = room.messages[i]!
          if (msg.author.kind !== 'person' || !msg.attachments?.length) continue
          if (result.attachments.length + msg.attachments.length > ROOM_ATTACHMENTS_PAGE) {
            result.nextBefore = result.attachments.at(-1)!.messageId
            break
          }
          for (const attachment of msg.attachments) result.attachments.push({ messageId: msg.id, at: msg.at, attachment })
        }

        // Clients can retain older pages without reading every attachment again or keeping rows the Host trimmed.
        if (before !== null || result.nextBefore) {
          result.attachmentMessageIds = room.messages
            .filter(m => m.author.kind === 'person' && m.attachments?.length)
            .map(m => m.id)
            .reverse()
        }

        const bySession = new Map<string, AgentRoomFiles['sources'][number]>()
        const addSource = (sessionId: string, agentId: string, name?: string) => {
          const existing = bySession.get(sessionId)
          if (existing) return existing
          if (store.membershipOf(sessionId)?.roomId !== room.id || hub.sessionRecord(sessionId)?.archived !== false) return undefined
          const source: AgentRoomFiles['sources'][number] = {
            sessionId,
            agentId,
            agentName: name ?? deps.findAgent(agentId)?.name ?? 'Agent',
            turns: [],
          }
          bySession.set(sessionId, source)
          return source
        }
        for (let i = room.messages.length - 1; i >= 0; i--) {
          const { author, sideSessionId, remote, id, at } = room.messages[i]!
          if (remote || author.kind !== 'agent' || !sideSessionId || author.sessionId !== sideSessionId) continue
          const source = addSource(sideSessionId, author.agentId, author.agentName)
          if (source && author.runId) source.turns.push({ turnId: author.runId, messageId: id, at })
        }
        // A quiet member's last message may already have fallen out of the room's bounded history.
        for (const member of room.members) if (member.sessionId) addSource(member.sessionId, member.agentId)
        result.sources = [...bySession.values()]
        json(res, result)
        return true
      }

      // Single room GET / PATCH / DELETE
      const roomMatch = ROOM_PATH.exec(pathname)
      if (roomMatch) {
        const roomId = roomMatch[1]!
        if (!ROOM_ID_RE.test(roomId)) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')

        if (method === 'GET') {
          context.requireScope(caller, 'view')
          deps.agentAccess(caller, false)
          let room = store.get(roomId)
          if (!room) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
          if (hasOrphanedLocalTurn(room)) {
            room = await healOrphanedLocalTurns(roomId)
          }
          const tasks = await resolveRoomFailureTasks([room])
          const approvals = hub.approvals()
          const params = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
          const rawLimit = params.get('limit')
          const limit = rawLimit && /^\d{1,3}$/u.test(rawLimit) ? Math.max(10, Math.min(400, Number(rawLimit))) : 120
          const rawBefore = params.get('before')
          const rawAfter = params.get('after')
          const before = rawBefore && MSG_ID_RE.test(rawBefore) ? rawBefore : undefined
          const after = rawAfter && MSG_ID_RE.test(rawAfter) ? rawAfter : undefined
          const live = liveOf(room, tasks, approvals)
          const isNative = caller.nativeOpening !== undefined
          const etag = `"rm-${sha256Hex(canonicalJson({ r: room.revision, l: live.liveRevision, h: live.held, p: live.atRelayLimit, n: isNative ? 1 : 0, limit, before: before ?? '', after: after ?? '', sp: live.activeSpeakers, w: live.waiting, at: live.attention })).slice(0, 24)}"`
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { etag, 'cache-control': 'private, no-store' })
            res.end()
            return true
          }
          const rawPayload = projectRoomDetail(room, live, {
            limit,
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
          })
          const payload = isNative ? shapeNativeRoomDetail(rawPayload) : rawPayload
          res.setHeader('etag', etag)
          json(res, payload)
          return true
        }

        if (method === 'PATCH') {
          context.requireScope(caller, 'run')
          deps.agentAccess(caller, true)
          limits.classC.take(caller.device.id)
          const body = patchRoomSchema.parse(await jsonBody(req, BODY_LIMIT))
          const current = store.get(roomId)
          if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
          const payloadHash = sha256Hex(canonicalJson(body))
          const prior = current.receipts.find(r => r.deviceId === caller.device.id && r.requestId === body.requestId)
          if (prior) {
            if (prior.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同修改。')
            json(res, projectRoomDetail(current, liveOf(current)))
            return true
          }
          if (current.revision !== body.baseRevision) {
            throw new AppError(409, 'room-conflict', '聊天室已在别处更新，请刷新后再修改。')
          }
          const nextTitle = body.title !== undefined ? sanitizeRoomTitle(body.title) : current.title
          if (body.workspaceId && body.workspaceId !== 'default') deps.assertWorkspace(body.workspaceId)
          if (body.addMemberId) validateRoomAgent(body.addMemberId)
          checkDefaultResponder(
            body.replies,
            [...current.members.map(m => m.agentId), ...(body.addMemberId ? [body.addMemberId] : [])].filter(
              id => id !== body.removeMemberId,
            ),
          )

          const op = body.addMemberId
            ? 'member-add'
            : body.removeMemberId
              ? 'member-remove'
              : body.archived !== undefined
                ? 'archive'
                : 'update'
          const removingMember = Boolean(body.removeMemberId && current.members.some(m => m.agentId === body.removeMemberId))
          const nextCount =
            current.members.length
            + (body.addMemberId && !current.members.some(m => m.agentId === body.addMemberId) ? 1 : 0)
            - (removingMember ? 1 : 0)
          if ((removingMember && nextCount < 1) || nextCount > AGENT_ROOM_LIMITS.members) {
            throw new AppError(400, 'room-members-invalid', `聊天室需要保留 1–${AGENT_ROOM_LIMITS.members} 位 Agent 成员。`)
          }

          await audited(
            {
              action: 'agent.room.changed',
              actor: actorOf(caller),
              detail: { roomId, operation: op, memberCount: nextCount },
            },
            reducesRoomOnly(body) ? res : undefined,
          )

          // Cancel active runs and collect detached backing sessions that will be retired after the room update commits.
          const nextWorkspaceCheck =
            body.workspaceId === undefined
              ? current.workspaceId
              : body.workspaceId === null || body.workspaceId === 'default'
                ? undefined
                : body.workspaceId
          const workspaceWillChange = nextWorkspaceCheck !== current.workspaceId
          const worktreeWillChange = body.worktree !== undefined && body.worktree !== current.worktree
          const resetMembers = workspaceWillChange || worktreeWillChange
          const stopTargets: 'all' | ReadonlySet<string> = resetMembers
            ? 'all'
            : body.removeMemberId
              ? new Set([body.removeMemberId])
              : new Set()
          const toRetire = new Set<string>()
          for (const m of current.members) {
            if (m.sessionId && (resetMembers || m.agentId === body.removeMemberId)) toRetire.add(m.sessionId)
          }
          const updated = await withCancelledLocalTargets({ roomId, targets: stopTargets, caller, res }, cancelScope => {
            for (const sid of cancelScope.detached.sessionIds) toRetire.add(sid)
            return writeRoom(
              roomId,
              (record, at, follow) => {
                const settledMsgs = cancelScope.settleInStore(record.messages, '（已停止）')
                for (const sid of cancelScope.detached.sessionIds) toRetire.add(sid)
                let members = [...record.members]
                const sysMsgs: AgentRoomMessage[] = []
                if (body.addMemberId && !members.some(m => m.agentId === body.addMemberId)) {
                  const info = deps.findAgent(body.addMemberId)
                  members.push({ agentId: body.addMemberId, addedAt: at })
                  sysMsgs.push({
                    id: newRoomMessageId(),
                    at,
                    author: { kind: 'system' },
                    text: `已将 @${info?.name ?? 'Agent'} 拉进聊天室`,
                  })
                }
                if (body.removeMemberId && members.some(m => m.agentId === body.removeMemberId)) {
                  const info = deps.findAgent(body.removeMemberId)
                  members = members.filter(m => m.agentId !== body.removeMemberId)
                  sysMsgs.push({
                    id: newRoomMessageId(),
                    at,
                    author: { kind: 'system' },
                    text: `已将 @${info?.name ?? 'Agent'} 移出聊天室`,
                  })
                }
                const nextWorkspace =
                  body.workspaceId === undefined
                    ? record.workspaceId
                    : body.workspaceId === null || body.workspaceId === 'default'
                      ? undefined
                      : body.workspaceId
                const workspaceChanged = nextWorkspace !== record.workspaceId
                const worktreeChanged = body.worktree !== undefined && body.worktree !== current.worktree
                if (workspaceChanged || worktreeChanged) {
                  // Switching room project or worktree mode detaches old member sessions and resets delta cursors.
                  members = members.map(({ sessionId: _old, lastSeenMessageId: _oldSeen, ...rest }) => rest)
                }
                const nextMessages: AgentRoomRecord['messages'] = [
                  ...(body.syncRemoteReplies === false || body.removeMemberId || workspaceChanged || worktreeChanged
                    ? settledMsgs.map(m => {
                        let next = m
                        if (
                          next.remoteDispatch
                          && (workspaceChanged
                            || worktreeChanged
                            || (body.removeMemberId && next.remote?.customAgentId === body.removeMemberId))
                        ) {
                          next = { ...next, remoteDispatch: { ...next.remoteDispatch, workspaceId: REVOKED_RELAY_SCOPE } }
                        }
                        // Turning `syncRemoteReplies` OFF permanently revokes sync on all existing dispatches so later
                        // toggling ON again never retroactively re-enables reply sync for older messages.
                        if (
                          body.syncRemoteReplies === false
                          && next.remote
                          && ((next.remoteDispatch && next.remoteDispatch.syncReply !== false) || next.replySyncPending)
                        ) {
                          const { replySyncPending: _dropPending, ...restMsg } = next
                          next = {
                            ...restMsg,
                            ...(next.remoteDispatch ? { remoteDispatch: { ...next.remoteDispatch, syncReply: false } } : {}),
                          }
                        }
                        return next
                      })
                    : settledMsgs),
                  ...sysMsgs,
                ]
                // Switching automatic replies off is the person's own pause, whatever held them before.
                const nextPausedReason =
                  body.autoRelay === true || (body.autoRelay === false && record.autoRelay) ? undefined : record.pausedReason

                const {
                  pausedReason: _oldPause,
                  archived: _oldArch,
                  workspaceId: _oldWs,
                  pinnedAt: _oldPin,
                  notifications: _oldNotifs,
                  ...base
                } = record
                const nextPinnedAt = body.pinned === true ? (record.pinnedAt ?? at) : body.pinned === false ? undefined : record.pinnedAt
                const nextNotifications = body.notifications !== undefined ? body.notifications : record.notifications
                const next: AgentRoomRecord = {
                  ...base,
                  title: nextTitle,
                  ...(nextWorkspace ? { workspaceId: nextWorkspace } : {}),
                  ...(body.worktree !== undefined ? { worktree: body.worktree } : {}),
                  ...(nextNotifications && nextNotifications !== 'all' ? { notifications: nextNotifications } : {}),
                  ...(body.replies
                    ? {
                        replies: roomRepliesOf(
                          body.replies,
                          members.map(m => m.agentId),
                        ),
                      }
                    : {}),
                  autoRelay: body.autoRelay ?? record.autoRelay,
                  ...(body.syncRemoteReplies !== undefined
                    ? { syncRemoteReplies: body.syncRemoteReplies }
                    : record.syncRemoteReplies !== undefined
                      ? { syncRemoteReplies: record.syncRemoteReplies }
                      : {}),
                  relayLimit: body.relayLimit ?? record.relayLimit,
                  ...(nextPausedReason ? { pausedReason: nextPausedReason } : {}),
                  ...(nextPinnedAt ? { pinnedAt: nextPinnedAt } : {}),
                  ...(body.archived === true
                    ? { archived: true as const }
                    : body.archived === false
                      ? {}
                      : record.archived
                        ? { archived: true as const }
                        : {}),
                  members,
                  messages: nextMessages,
                  receipts: [...record.receipts, { deviceId: caller.device.id, requestId: body.requestId, payloadHash, at }],
                }
                const cancelled = newlyCancelled(record.messages, nextMessages)
                const { startedBy } = cancelScope.detached
                const moved = workspaceChanged ? '聊天室更换了项目' : worktreeChanged ? '聊天室更换了工作树设置' : undefined
                if (moved !== undefined || (next.archived && !record.archived)) {
                  const left = leaveWaiting(next, at, follow, moved ?? restingWhy(next))
                  return advanceWithout({ record: left, replies: cancelled, startedBy, caller, at, follow })
                }
                // Others may have waited only for the member that left, or for replies that no longer come back.
                const isLeaving = (id: string): boolean => id === body.removeMemberId
                const noLongerAwaited =
                  body.syncRemoteReplies === false
                    ? record.messages.filter(m => m.remote && roomReplyState(m, { nowMs: now() }) === 'unsettled').map(m => m.id)
                    : []
                return advanceWithout({
                  record: body.removeMemberId ? withoutFailurePause(next) : next,
                  replies: [...cancelled, ...noLongerAwaited, ...(body.removeMemberId ? repliesLeftBehind(record, isLeaving) : [])],
                  turns: body.removeMemberId ? takeTurnsOf(record, isLeaving, follow) : [],
                  startedBy,
                  caller,
                  at,
                  follow,
                })
              },
              { saved: () => cancelScope.cancelLateSessions() },
            )
          })
          if (toRetire.size) {
            await Promise.allSettled([...toRetire].map(sid => deps.retireSession(sid, { reason: 'room-retire', releasePristine: true })))
          }
          if (updated.archived) deps.onRoomDeleted?.(roomId)
          deps.notifyChanged()
          json(res, projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())))
          return true
        }

        if (method === 'DELETE') {
          context.requireScope(caller, 'run')
          deps.agentAccess(caller, true)
          const empty =
            req.headers['content-length'] === '0'
            || (req.httpVersionMajor === 1 && !req.headers['content-length'] && !req.headers['transfer-encoding'])
          const deleteInput = deleteRoomSchema.parse(empty ? {} : await optionalJsonBody(req, BODY_LIMIT))
          const current = store.get(roomId)
          if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
          const ownedIds = new Set(store.ownedSessionIds(roomId))
          // From here on no member starts, also not in a reply's write that is already under way.
          deleting.add(roomId)
          try {
            deferredRelays.take(roomId)
            deferredPosts.take(roomId)
            const byAgent = roomRunsOf(roomId)
            if (byAgent?.size) {
              const runs = [...byAgent.values()]
              for (const r of runs) {
                r.cancelled = true
                unregisterRun(r)
                if (r.sessionId) ownedIds.add(r.sessionId)
              }
              const cancelIds = runs.map(r => r.sessionId).filter(Boolean)
              if (cancelIds.length) await Promise.allSettled(cancelIds.map(sid => deps.cancelSession(caller, sid, res)))
            }
            const liveTimer = roomLiveTimers.get(roomId)
            if (liveTimer) {
              clearTimeout(liveTimer)
              roomLiveTimers.delete(roomId)
            }
            roomLiveLastSentAt.delete(roomId)
            roomLiveRevisions.delete(roomId)
            remoteLiveOverlays.delete(roomId)
            const seq = await audited(
              {
                action: 'agent.room.changed',
                actor: actorOf(caller),
                detail: { roomId, operation: 'delete', memberCount: current.members.length },
              },
              res,
            )
            if (seq === undefined) {
              res.setHeader('x-latch-audit', 'failed')
              deps.auditFailed(seq, caller)
            }
            for (const sid of store.ownedSessionIds(roomId)) ownedIds.add(sid)
            await store.delete(roomId)
          } finally {
            deleting.delete(roomId)
          }
          deps.onRoomDeleted?.(roomId)
          await deps.removeRoomAttachments?.(roomId).catch(() => {})
          const releaseMode = deleteInput.worktreeRelease ?? 'clean'
          let worktreeResult: WorktreeBatchRemovalResult | undefined
          if (ownedIds.size) {
            if (deps.releaseRoomWorktrees && releaseMode !== 'keep') {
              // Retire sessions first (preserving privacy markers on all worktrees), then release chosen worktrees.
              await Promise.allSettled([...ownedIds].map(sid => deps.retireSession(sid, { reason: 'room-delete', releasePristine: false })))
              worktreeResult = await deps
                .releaseRoomWorktrees(caller, res, roomId, [...ownedIds], {
                  mode: releaseMode,
                  ...(deleteInput.requestId ? { requestId: deleteInput.requestId } : {}),
                  ...(deleteInput.slots ? { slots: deleteInput.slots } : {}),
                })
                .catch(() => undefined)
            } else {
              await Promise.allSettled(
                [...ownedIds].map(sid => deps.retireSession(sid, { reason: 'room-delete', releasePristine: releaseMode !== 'keep' })),
              )
            }
          }
          deps.notifyChanged()
          json(res, { deleted: true, ...(worktreeResult ? { worktrees: worktreeResult } : {}) })
          return true
        }
      }

      // GET /link/api/agent-rooms/:id/worktrees
      const roomWorktreesMatch = ROOM_WORKTREES.exec(pathname)
      if (roomWorktreesMatch && method === 'GET') {
        const roomId = roomWorktreesMatch[1]!
        context.requireScope(caller, 'view')
        deps.agentAccess(caller, true)
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        if (!deps.roomWorktreesSummary) {
          json(res, {
            roomId,
            slots: [],
            summary: { total: 0, pristine: 0, mergedClean: 0, committedUnmerged: 0, dirty: 0, blocked: 0, busy: 0 },
          } satisfies AgentRoomWorktreesSummary)
          return true
        }
        const summary = await deps.roomWorktreesSummary(caller, roomId, current.members, store.ownedSessionIds(roomId))
        json(res, summary)
        return true
      }

      // POST /link/api/agent-rooms/:id/messages
      const msgMatch = ROOM_MESSAGES.exec(pathname)
      if (msgMatch && method === 'POST') {
        const roomId = msgMatch[1]!
        context.requireScope(caller, 'run')
        deps.agentAccess(caller, true)
        limits.classC.take(caller.device.id)
        const body = postMessageSchema.parse(await jsonBody(req, BODY_LIMIT))
        const attachmentIds = body.attachmentIds ?? []
        const text = sanitizeRoomText(body.text, attachmentIds.length > 0)
        const fileRefs = sanitizeRoomFileRefs(body.fileRefs)
        await repliesRecorded(roomId)
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        const preview = body.plan ?? body.expectedMentions
        if (
          (body.postOnly && preview)
          || (body.plan && body.expectedMentions)
          || (body.expectedResponders && (preview || body.postOnly || body.targetAgentId || body.targetAgentIds))
          || ((preview || body.postOnly)
            && (body.interruptMessageIds
              || body.targetAgentId
              || body.targetAgentIds
              || body.sessionRefs?.length
              || body.fileRefs?.length
              || attachmentIds.length))
        )
          throw new AppError(400, 'room-plan-conflict', '请单独确认回应人和文字，不要同时附带其他引用。')
        const checkProject = (room: AgentRoomRecord | undefined, addressed?: string[]) => {
          if (body.expectedWorkspaceId === undefined) return
          if (
            !room
            || room.workspaceId !== body.expectedWorkspaceId
            || room.archived
            || addressed?.some(id => !room.members.some(member => member.agentId === id))
          ) {
            throw new AppError(409, 'project-room-changed', '聊天室的项目或成员已变化，请重新打开后核对。')
          }
        }
        checkProject(current)
        const payloadHash = sha256Hex(
          canonicalJson({
            text,
            ...(body.expectedWorkspaceId ? { expectedWorkspaceId: body.expectedWorkspaceId } : {}),
            ...(body.plan ? { plan: body.plan } : {}),
            ...(body.postOnly ? { postOnly: body.postOnly } : {}),
            ...(body.expectedResponders ? { expectedResponders: body.expectedResponders } : {}),
            ...(body.expectedMentions ? { expectedMentions: body.expectedMentions } : {}),
            ...(body.interruptMessageIds ? { interruptMessageIds: body.interruptMessageIds } : {}),
            targetAgentId: body.targetAgentId ?? null,
            ...(body.targetAgentIds?.length ? { targetAgentIds: [...new Set(body.targetAgentIds)] } : {}),
            sessionRefs: body.sessionRefs ?? [],
            fileRefs,
            ...(attachmentIds.length ? { attachmentIds } : {}),
            replyToId: body.replyToId ?? null,
          }),
        )
        /** A request the room already took is answered with what it left there. */
        const answeredBefore = async (room: AgentRoomRecord | undefined): Promise<boolean> => {
          const prior = room?.receipts.find(r => r.deviceId === caller.device.id && r.requestId === body.requestId)
          if (!room || !prior) return false
          if (prior.payloadHash !== payloadHash) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的消息内容。')
          const original = room.messages.find(m => m.id === prior.resultId)
          if (!original && (preview || body.postOnly)) throw new AppError(409, 'room-question-changed', '原发言已不可用，请查看最新讨论。')
          const existingMsg = original ?? room.messages[room.messages.length - 1]!
          // Sent again because its files were not on record yet.
          if (original?.attachments?.length) {
            const ids = original.attachments.map(ref => ref.id)
            await deps.bindRoomAttachments?.(caller, roomId, ids, body.requestId)
            recheck(caller, 'view')
            deps.agentAccess(caller)
          }
          if (prior.resultId && body.plan?.decisionFor) {
            if (!deps.projectDecisions) throw new AppError(409, 'room-question-changed', '请核对原问题和目标项目。')
            await deps.projectDecisions.decision(caller, roomId, prior.resultId)
            recheck(caller, 'view')
            deps.agentAccess(caller)
          }
          const existingRemotes: AgentRoomRemoteDispatchRef[] = room.messages
            .filter(
              m => m.triggerMessageId === existingMsg.id && m.remote && (m.remote.status === 'prepared' || m.remote.status === 'offline'),
            )
            .map(m => ({
              messageId: m.id,
              customAgentId: m.remote!.customAgentId,
              hostId: m.remote!.hostId,
              agentId: m.remote!.agentId,
            }))
          json(res, {
            room: projectRoomDetail(room, liveOf(room, undefined, hub.approvals())),
            message: projectRoomMessage(existingMsg),
            ...(existingRemotes.length ? { remoteDispatches: existingRemotes } : {}),
          })
          return true
        }
        if (await answeredBefore(current)) return true

        const chosen = Boolean(body.postOnly || body.plan || body.targetAgentId || body.targetAgentIds?.length)
        const answering = body.plan?.mode === 'answer'
        const directMentions = body.expectedMentions && body.expectedMentions.responders.length > 1 ? body.expectedMentions : undefined
        const separate = answering ? 'answer' : directMentions
        const allAgents = deps.listAgents()
        const resolveAddresses = (agents: RoomAgentInfo[]) => {
          // Match every name, including nonmembers and longer matches. Only an exact namesake can be
          // disambiguated by a reviewed choice. Two selected namesakes are still ambiguous.
          let candidates = agents
          if (answering && body.plan) {
            const picked = new Set(body.plan.responders)
            const names = new Set(candidates.filter(a => picked.has(a.id)).map(a => a.name.trim().toLowerCase()))
            candidates = candidates.filter(a => picked.has(a.id) || !names.has(a.name.trim().toLowerCase()))
          }
          const result = resolveMentionDispatchTargets(text, candidates)
          if ((!chosen || answering) && result.ambiguous)
            throw new AppError(409, 'room-address-ambiguous', '有多位同名 Agent。请选择具体的回应人，或移除点名。')
          if ((!chosen || answering) && unknownRoomAddress(text, candidates))
            throw new AppError(409, 'room-address-unknown', '没有找到被点名的成员，请重新选择或移除点名。')
          return result
        }
        const { mentions: parsedMentions, targets: mentionTargets } = resolveAddresses(allAgents)
        const checkPlan = (
          room: AgentRoomRecord | undefined,
          targets = answering || body.expectedMentions ? resolveAddresses(deps.listAgents()).targets : mentionTargets,
        ) => {
          if (!preview && !body.postOnly) return
          recheck(caller, 'view')
          recheck(caller, 'run')
          deps.agentAccess(caller, true)
          if (body.postOnly) validateRoomAudience(body.postOnly, room)
          if (!preview) return
          validateRoomPlan(preview, room, body.replyToId, localResponder, targets)
          // This preview guards the first delivery only. Leave the message unplanned so members can initiate a handoff.
          const expected = body.expectedMentions?.responders
          if (expected && (expected.length !== targets.length || expected.some((id, i) => id !== targets[i])))
            throw new AppError(409, 'room-address-unknown', '被点名的成员已变化，请核对后再发。')
          // Do not consume a pending question when its intended project, milestone or task has changed.
          if (body.plan?.decisionFor) {
            if (!room?.workspaceId || !deps.projectDecisions) throw new AppError(409, 'room-question-changed', '请核对原问题和目标项目。')
            deps.projectDecisions.checkDecision(caller, room.workspaceId, text, body.plan.decisionFor)
          }
          // A reviewed post cannot silently interrupt a turn that began after the preview opened.
          if (
            !separate
            && room?.messages.some(
              m => m.author.kind === 'agent' && preview.responders.includes(m.author.agentId) && isUnsettledLocalRoomStatus(m.status),
            )
          ) {
            throw new AppError(409, 'room-responder-busy', '有人正在回应。请稍后再发，或在原输入框选择补充。')
          }
        }
        checkPlan(current, mentionTargets)
        // Nobody was addressed: quoting a local room member routes to that member; otherwise the room's own rule decides.
        const byRule = !chosen && !mentionTargets.length
        const checkRule = (room: AgentRoomRecord | undefined, expected: readonly string[]) => {
          const actual = room ? unaddressedTargets(room, body.replyToId) : []
          if (actual.length !== expected.length || actual.some(id => !expected.includes(id)))
            throw new AppError(409, 'room-default-changed', '不 @ 时由谁回应已变化，请核对后再发。')
        }
        let targetAgentIds: string[]
        let mentions = parsedMentions
        if (body.postOnly) {
          mentions = []
          targetAgentIds = []
        } else if (body.plan) {
          // A direct answer can have a recipient even when nobody was mentioned.
          const responders = body.plan.responders
          if (!answering) mentions = responders
          targetAgentIds = body.plan.mode === 'relay' ? responders.slice(0, 1) : responders
        } else if (body.targetAgentIds?.length) {
          targetAgentIds = [...new Set(body.targetAgentIds)]
          mentions = [...new Set([...parsedMentions, ...targetAgentIds])]
        } else if (body.targetAgentId) {
          targetAgentIds = [body.targetAgentId]
        } else if (mentionTargets.length > 0) {
          targetAgentIds = mentionTargets
        } else {
          if (!current.members.length) {
            throw new AppError(409, 'room-no-members', '当前聊天室还没有成员，请先添加成员或 @ 提及一位 Agent。')
          }
          targetAgentIds = unaddressedTargets(current, body.replyToId)
        }
        // The sender was shown who would answer. A rule or a member changed meanwhile is theirs to look at first.
        if (body.expectedResponders) {
          // The message does `@` someone, whom the sender's page did not know, so its line about the room's rule was wrong.
          if (!byRule) throw new AppError(409, 'room-address-unknown', '你的页面没有认出消息里点名的成员，请重新选择或移除点名。')
          checkRule(current, body.expectedResponders)
        }
        // A full room cannot take the Agent this message is addressed to. Refused before anything is stopped or
        // stored, with the reason; otherwise its turn would fail later as "not in this room".
        const newcomers = targetAgentIds.filter(id => !current.members.some(m => m.agentId === id) && deps.findAgent(id))
        if (newcomers.length && current.members.length + newcomers.length > AGENT_ROOM_LIMITS.members) {
          const names = newcomers.map(id => `@${deps.findAgent(id)!.name}`).join('、')
          const over = current.members.length + newcomers.length - AGENT_ROOM_LIMITS.members
          throw new AppError(
            409,
            'room-members-full',
            `聊天室最多 ${AGENT_ROOM_LIMITS.members} 位成员，${names} 进不来。先移出 ${over} 位成员，再 @ ${newcomers.length > 1 ? '它们' : '它'}。`,
          )
        }

        // A plain quote goes on under the limits of what it quotes, wherever the member is.
        const excerptOnly = !body.plan && !!body.replyToId && roomTurnScope(current.messages, body.replyToId).excerptOnly
        const localTargets: string[] = []
        const localTargetSelections: Array<{ harnessId: string; model?: ModelRef; sessionId?: string }> = []
        const remoteTargets: Array<{ info: RoomAgentInfo; workComputer: { hostId: string; agentId: string } }> = []
        for (const agentId of targetAgentIds) {
          const info = validateRoomAgent(agentId)
          if (info.workComputer) {
            remoteTargets.push({ info, workComputer: info.workComputer })
          } else {
            localTargets.push(agentId)
            const targetMember = current.members.find(m => m.agentId === agentId)
            let resolvedTarget: ReturnType<AgentRoomRouteDeps['resolveMemberHarness']>
            try {
              resolvedTarget = deps.resolveMemberHarness(caller, agentId, {
                ...(targetMember?.harnessOverride ? { harnessId: targetMember.harnessOverride } : {}),
                ...(targetMember?.modelOverride ? { model: targetMember.modelOverride } : {}),
                ...(targetMember?.modeOverride ? { mode: targetMember.modeOverride } : {}),
              })
            } catch (cause) {
              // Nothing is posted when one addressed member cannot start. Name that member and say so, since the
              // Harness's own message names neither and the person may have addressed several.
              if (cause instanceof AppError && cause.code === 'harness-unavailable') {
                throw new AppError(
                  409,
                  'harness-unavailable',
                  `${info.name} 现在不能回应：${cause.message.replace(/[。.]\s*$/u, '')}。这条消息没有发出，可以${byRule ? ' @ 其他成员' : '去掉对它的 @ 再发'}，或在成员菜单里给它更换运行方式。`,
                  { agentId },
                )
              }
              throw cause
            }
            localTargetSelections.push({
              harnessId: resolvedTarget.harnessId,
              ...(resolvedTarget.model ? { model: resolvedTarget.model } : {}),
              ...(targetMember?.sessionId && hub.ownerOf(targetMember.sessionId) === resolvedTarget.harnessId
                ? { sessionId: targetMember.sessionId }
                : {}),
            })
          }
        }
        if (remoteTargets.length) {
          if (attachmentIds.length) {
            throw new AppError(
              400,
              'room-remote-attachments-unsupported',
              '其他电脑上的成员暂不支持直接接收附件，请只发给这台电脑上的成员，或移除附件后重试。',
            )
          }
          checkRemoteRoomText(text)
          // The limit of a shared excerpt goes along with the message, and must not cost it its last words.
          if (excerptOnly && text.length > REMOTE_TEXT_MAX - 100)
            throw new AppError(400, 'room-message-invalid', `引用摘录评审时，发给其他电脑的消息最多 ${REMOTE_TEXT_MAX - 100} 字。`)
        }
        let attachmentRefs: AttachmentRef[] = []
        if (attachmentIds.length) {
          if (!deps.prepareRoomAttachments) {
            throw new AppError(415, 'attachments-unsupported', '当前 Host 暂不支持聊天室附件。')
          }
          attachmentRefs = await deps.prepareRoomAttachments(caller, roomId, attachmentIds, localTargetSelections, body.requestId)
        }

        const replyTo = quoteOf(current, body.replyToId)

        // Resolve optional `@#session` references (read-only briefs, used only for local turns — never sent to remote Hosts).
        const sessionBriefs = localTargets.length || !targetAgentIds.length ? await briefsOf(caller, body.sessionRefs ?? []) : []
        // Known before the message is stored: a member at work outside a room turn is not interrupted either.
        const busyElsewhere = new Set<string>()
        const waitForBusy = byRule || !!separate
        if (waitForBusy) {
          for (const { agentId, sessionId } of current.members) {
            if (sessionId && localTargets.includes(agentId) && !isAnswering(current, agentId) && (await isSessionBusy(sessionId)))
              busyElsewhere.add(agentId)
          }
        }

        // Audit person message & remote dispatches BEFORE cancelling any running local turn so an audit failure never kills live turns.
        const msgId = newRoomMessageId()
        const dispatchGroupId = targetAgentIds.length >= 2 || remoteTargets.length > 0 ? newDispatchGroupId() : undefined

        await audited({
          action: 'agent.room.posted',
          actor: actorOf(caller),
          detail: {
            roomId,
            messageId: msgId,
            authorKind: 'person',
            targetAgentId: targetAgentIds[0],
            relayDepth: 0,
            textHash: sha256Hex(text),
          },
        })

        if (body.plan?.mode === 'decision' || body.postOnly || !targetAgentIds.length) {
          const plan = body.plan
          // Publishing text or a decision never cancels active runs, starts a speaker, or grants a new relay.
          let savedId = msgId
          const updated = await writeRoom(roomId, (record, at, follow) => {
            const accepted = record.receipts.find(r => r.deviceId === caller.device.id && r.requestId === body.requestId)
            if (accepted?.resultId && accepted.payloadHash === payloadHash) {
              savedId = accepted.resultId
              return undefined
            }
            if (accepted) throw new AppError(409, 'request-conflict', '请核对原来的请求。')
            checkPlan(record)
            if (byRule) checkRule(record, targetAgentIds)
            const posted: AgentRoomRecord = {
              ...record,
              messages: [
                ...record.messages,
                {
                  id: msgId,
                  at,
                  author: { kind: 'person' as const, deviceId: caller.device.id },
                  text,
                  ...(plan ? { letter: 'status' as const, plan } : { letter: 'chat' as const }),
                  ...(sessionBriefs.length ? { sessionRefs: sessionBriefs.map(b => b.sessionId) } : {}),
                  ...(fileRefs.length ? { fileRefs } : {}),
                  ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
                  requestId: body.requestId,
                  ...(body.replyToId ? { replyToId: body.replyToId } : {}),
                },
              ],
              receipts: [...record.receipts, { deviceId: caller.device.id, requestId: body.requestId, payloadHash, at, resultId: msgId }],
            }
            // A recorded decision asks nobody anything. Anything else said to the room holds what has not begun.
            return plan?.mode === 'decision' ? posted : holdDeferredRelays(posted, at, follow)
          })
          if (attachmentIds.length) await deps.bindRoomAttachments?.(caller, roomId, attachmentIds, body.requestId)
          deps.notifyChanged()
          recheck(caller, 'view')
          deps.agentAccess(caller)
          if (plan?.decisionFor) {
            if (!deps.projectDecisions) throw new AppError(409, 'room-question-changed', '请核对原问题和目标项目。')
            await deps.projectDecisions.decision(caller, roomId, savedId)
            recheck(caller, 'view')
            deps.agentAccess(caller)
          }
          const result = updated.messages.find(m => m.id === savedId)
          if (!result) throw new AppError(409, 'room-question-changed', '原问题已处理或不可用，请查看最新讨论。')
          json(
            res,
            { room: projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())), message: projectRoomMessage(result) },
            savedId === msgId ? 201 : 200,
          )
          return true
        }

        // Freeze exact sanitized outbound room prompt & sync scope per remote target at prepare time so subsequent
        // room/member renames or sync toggle changes never alter what is sent or retroactively widen older dispatches.
        const agentNamesForRemote = new Map<string, string>()
        // Who will be in the room once this message is stored: its members, the targets (checked above to fit), then
        // the Agents only mentioned, for as long as there is room. One that stays out is not named as a member.
        const roomMemberIdsForRemote = new Set([...current.members.map(m => m.agentId), ...targetAgentIds])
        for (const id of mentions) {
          if (roomMemberIdsForRemote.size >= AGENT_ROOM_LIMITS.members) break
          if (deps.findAgent(id)) roomMemberIdsForRemote.add(id)
        }
        const memberNamesForRemote: string[] = []
        for (const id of roomMemberIdsForRemote) {
          const info = deps.findAgent(id)
          if (info?.name) {
            agentNamesForRemote.set(id, info.name)
            memberNamesForRemote.push(info.name)
          }
        }
        for (const a of allAgents) {
          if (!agentNamesForRemote.has(a.id)) agentNamesForRemote.set(a.id, a.name)
        }

        // Audit each prepared remote work-computer dispatch up front before persisting its receipt.
        const preparedRemotes: Array<{
          msgId: string
          info: RoomAgentInfo
          workComputer: { hostId: string; agentId: string }
          promptText: string
          promptHash: string
        }> = []
        for (const target of remoteTargets) {
          let lastSeenIdx = -1
          for (let i = current.messages.length - 1; i >= 0; i -= 1) {
            const entry = current.messages[i]!
            if (
              entry.author.kind === 'agent'
              && entry.author.agentId === target.info.id
              && entry.remote
              && (entry.remote.status === 'completed' || entry.remote.status === 'running')
            ) {
              lastSeenIdx = i
              break
            }
          }
          const unseenRecent = lastSeenIdx >= 0 ? current.messages.slice(lastSeenIdx + 1) : current.messages
          const targetPrompt = formatRemoteRoomPrompt({
            roomTitle: current.title,
            recipientName: target.info.name,
            memberNames: memberNamesForRemote,
            recentMessages: unseenRecent,
            agentNames: agentNamesForRemote,
            ...(replyTo ? { replyTo } : {}),
            excerptOnly,
            latestText: text,
            maxChars: REMOTE_TEXT_MAX,
          })
          const targetHash = sha256Hex(targetPrompt)
          const remoteMsgId = newRoomMessageId()
          await audited({
            action: 'agent.room.posted',
            actor: actorOf(caller),
            detail: {
              roomId,
              messageId: remoteMsgId,
              authorKind: 'agent',
              targetAgentId: target.info.id,
              hostId: target.workComputer.hostId,
              remoteAgentId: target.workComputer.agentId,
              relayDepth: 0,
              textHash: targetHash,
            },
          })
          preparedRemotes.push({ msgId: remoteMsgId, ...target, promptText: targetPrompt, promptHash: targetHash })
        }

        // Sent again while its first copy is still being written, it must neither stop what that one starts nor be stored twice.
        const requestKey = canonicalJson([roomId, caller.device.id, body.requestId])
        for (;;) {
          if (await answeredBefore(store.get(roomId))) return true
          const firstCopy = posting.get(requestKey)
          if (!firstCopy) break
          await firstCopy
        }

        const addressed = [...targetAgentIds, ...mentions]
        if (body.expectedWorkspaceId) checkProject(store.get(roomId), addressed)
        // A preview never cancels an active turn. Rechecked while the write holds the room.
        // Targeted interruption: cancel active local runs (and any untracked running backing session, e.g. from `/steer`)
        // for the local member(s) being re-addressed, while other members running in parallel continue uninterrupted.
        const approvedInterruptions = body.interruptMessageIds
        const checkInterruptions = (room: AgentRoomRecord | undefined) => {
          if (!approvedInterruptions || byRule) return
          recheck(caller, 'run')
          deps.agentAccess(caller, true)
          const changing = room?.messages.filter(
            m => !m.remote && m.author.kind === 'agent' && localTargets.includes(m.author.agentId) && isUnsettledLocalRoomStatus(m.status),
          )
          if (!changing || changing.some(m => !approvedInterruptions.includes(m.id)))
            throw new AppError(409, 'room-responder-busy', '有人正在回应。请核对当前回应后再试。')
        }
        const latestRoom = store.get(roomId)
        checkInterruptions(latestRoom)
        // Avoid cancelling an unrelated member that started while the person was reading a warning.
        const localTargetSet = new Set(
          preview || byRule
            ? []
            : approvedInterruptions
              ? (latestRoom?.messages.flatMap(m =>
                  m.author.kind === 'agent'
                  && localTargets.includes(m.author.agentId)
                  && approvedInterruptions.includes(m.id)
                  && isUnsettledLocalRoomStatus(m.status)
                    ? [m.author.agentId]
                    : [],
                ) ?? [])
              : localTargets,
        )
        let localPlans: ReturnType<typeof prepareLocalPlaceholders> = []
        let localRuns: Map<string, ActiveRun> | undefined
        let turnAttachments = attachmentRefs
        let personMsg!: AgentRoomMessage
        const written = withCancelledLocalTargets({ roomId, targets: localTargetSet, members: current.members, caller, res }, cancelScope =>
          writeRoom(
            roomId,
            (record, at, follow) => {
              checkProject(record, addressed)
              checkPlan(record)
              checkInterruptions(record)
              if (byRule) checkRule(record, targetAgentIds)
              const waitingIds = waitForBusy
                ? localTargets.filter(id => busyElsewhere.has(id) || isAnswering(record, id) || deferredPosts.first(roomId, id))
                : []
              const starting = localTargets.filter(id => !waitingIds.includes(id))
              // The one member this starts may still owe earlier messages an answer: it gets their files along.
              const owed = starting.length === 1 ? owedPostIds(roomId, starting[0]!) : []
              if (owed.length) {
                const earlier = record.messages.flatMap(m => (owed.includes(m.id) ? (m.attachments ?? []) : []))
                turnAttachments = [...earlier, ...attachmentRefs].slice(-AGENT_ROOM_LIMITS.attachments)
              }
              const groupId = preparedRemotes.length || starting.length >= 2 ? dispatchGroupId : undefined
              const members = [...record.members]
              const autoInviteMsgs: AgentRoomMessage[] = []
              const toJoin = [...new Set([...targetAgentIds, ...mentions])]
              for (const id of toJoin) {
                if (members.some(m => m.agentId === id)) continue
                const info = deps.findAgent(id)
                if (!info) continue
                if (members.length < AGENT_ROOM_LIMITS.members) {
                  members.push({ agentId: id, addedAt: at })
                  autoInviteMsgs.push({
                    id: newRoomMessageId(),
                    at,
                    author: { kind: 'system' },
                    text: `因 @提及，已自动拉 @${info.name} 进入聊天室`,
                  })
                } else {
                  // Mentioned without being asked to answer: the message still goes, and the room says who stayed out.
                  autoInviteMsgs.push({
                    id: newRoomMessageId(),
                    at,
                    author: { kind: 'system' },
                    text: `聊天室已满 ${AGENT_ROOM_LIMITS.members} 位成员，@${info.name} 没有加入`,
                  })
                }
              }
              const priorMsgs = cancelScope.settleInStore(record.messages, '（已被新消息打断）')

              personMsg = {
                id: msgId,
                at,
                author: { kind: 'person', deviceId: caller.device.id },
                letter: 'chat',
                text,
                ...(body.plan ? { plan: body.plan } : {}),
                ...(mentions.length ? { mentions } : {}),
                ...(sessionBriefs.length ? { sessionRefs: sessionBriefs.map(b => b.sessionId) } : {}),
                ...(fileRefs.length ? { fileRefs } : {}),
                ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
                ...(replyTo && body.replyToId ? { replyToId: body.replyToId } : {}),
                requestId: body.requestId,
              }
              const frozenSyncReply = record.syncRemoteReplies !== false
              const remotePlaceholders = preparedRemotes.map(item => ({
                id: item.msgId,
                at,
                author: {
                  kind: 'agent' as const,
                  agentId: item.info.id,
                  agentName: item.info.name,
                  harnessId: 'remote',
                  sessionId: '',
                },
                text: '',
                status: 'sending' as const,
                ...(groupId ? { dispatchGroupId: groupId } : {}),
                triggerMessageId: msgId,
                triggerDeviceId: caller.device.id,
                remoteDispatch: {
                  promptText: item.promptText,
                  promptHash: item.promptHash,
                  syncReply: frozenSyncReply,
                  ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
                },
                remote: {
                  customAgentId: item.info.id,
                  hostId: item.workComputer.hostId,
                  agentId: item.workComputer.agentId,
                  status: 'prepared' as const,
                  revision: 1,
                },
              }))
              localPlans = starting.length ? prepareLocalPlaceholders({ ...record, members }, caller, starting, at) : []
              if (localPlans.length) {
                localRuns = buildStartingRuns({
                  ...(directMentions ? { directMentions } : {}),
                  roomId,
                  plans: localPlans,
                  caller,
                  isRelay: false,
                  relayDepth: 0,
                  sessionBriefs,
                  fileRefs,
                  ...(turnAttachments.length ? { attachments: turnAttachments } : {}),
                  ...(replyTo ? { replyTo } : {}),
                })
                const runs = localRuns
                follow.undo.push(() => rollbackStartingRuns(runs))
                for (const run of runs.values()) registerRun(run)
              }
              const localPlaceholders: AgentRoomMessage[] = localPlans.map(plan => ({
                id: plan.msgId,
                at: plan.startedAt,
                author: {
                  kind: 'agent' as const,
                  agentId: plan.agentId,
                  agentName: plan.agentName,
                  harnessId: plan.harnessId,
                  sessionId: plan.existingSessionId ?? '',
                },
                ...(plan.existingSessionId ? { sideSessionId: plan.existingSessionId } : {}),
                text: '',
                status: 'sending' as const,
                ...(groupId ? { dispatchGroupId: groupId } : {}),
                triggerMessageId: msgId,
              }))
              const { pausedReason: _clearPause, seenFailureIds: _clearSeen, seenNotificationIds: _clearNotifs, ...base } = record
              // A pause the person chose (auto-relay off with no pause reason) holds until they resume it. Pauses with a
              // reason (a failed turn, stop all) end when the person speaks again.
              const chosenPause = record.autoRelay === false && !record.pausedReason
              const posted: AgentRoomRecord = {
                ...base,
                autoRelay: !chosenPause,
                consecutiveBotTurns: 0,
                members,
                messages: [...priorMsgs, ...autoInviteMsgs, personMsg, ...remotePlaceholders, ...localPlaceholders],
                receipts: [...record.receipts, { deviceId: caller.device.id, requestId: body.requestId, payloadHash, at, resultId: msgId }],
              }
              // A member started now reads its earlier messages in the transcript, and one still busy answers them together
              // with this one. Whoever was asked beside it then is not kept waiting.
              const covered: TakenTurn[] = []
              for (const { agentId } of localPlans) {
                const { taken, putBack } = takeCoveredPosts(roomId, agentId)
                follow.undo.push(putBack)
                covered.push(...taken.map(takenPost))
              }
              for (const agentId of waitingIds) {
                if (!separate)
                  covered.push(...deferredPosts.of(roomId).flatMap(p => (p.agentId === agentId && !p.separate ? [takenPost(p)] : [])))
                follow.undo.push(enqueueDeferredPost(roomId, { agentId, messageId: msgId, caller, ...(separate ? { separate } : {}) }))
              }
              const addressedMember = roomAddressedByPerson(posted.messages, personMsg, localResponder).length > 0
              return advanceWithout({
                record: addressedMember ? posted : holdDeferredRelays(posted, at, follow),
                replies: newlyCancelled(record.messages, priorMsgs),
                turns: covered,
                startedBy: cancelScope.detached.startedBy,
                caller,
                at,
                follow,
              })
            },
            { saved: () => cancelScope.cancelLateSessions() },
          ),
        )
        posting.set(
          requestKey,
          written.then(
            () => {},
            () => {},
          ),
        )
        await written.finally(() => posting.delete(requestKey))

        if (attachmentIds.length) {
          try {
            await deps.bindRoomAttachments?.(caller, roomId, attachmentIds, body.requestId)
          } catch (error) {
            // The message is saved and its members have their place in the room. They say why they do not begin.
            const why = error instanceof AppError && error.code === 'attachment-publish-unknown' ? new Error('附件没有保存成功') : error
            await Promise.all([...(localRuns?.values() ?? [])].map(run => failStart(run, why)))
            throw error
          }
        }
        if (preparedRemotes.length) watchRemoteWaits(roomId, caller)
        deps.onRoomStarted?.(roomId)

        // Launch local Agent(s) asynchronously right after atomic persistence so POST /messages returns HTTP 201 in <30ms
        // even when creating multiple git worktrees or cold-starting multiple ACP harnesses.
        if (localPlans.length) {
          await launchPreparedLocalTurns({
            roomId,
            plans: localPlans,
            ...(localRuns ? { runsByAgent: localRuns } : {}),
            caller,
            isRelay: false,
            relayDepth: 0,
            sessionBriefs,
            fileRefs,
            ...(turnAttachments.length ? { attachments: turnAttachments } : {}),
            ...(replyTo ? { replyTo } : {}),
          })
          deps.notifyChanged()
        } else {
          bumpLiveRevision(roomId)
          deps.notifyChanged()
        }

        const remoteDispatches: AgentRoomRemoteDispatchRef[] = preparedRemotes.map(item => ({
          messageId: item.msgId,
          customAgentId: item.info.id,
          hostId: item.workComputer.hostId,
          agentId: item.workComputer.agentId,
        }))
        recheck(caller, 'view')
        deps.agentAccess(caller)
        const fresh = store.get(roomId)!
        json(
          res,
          {
            room: projectRoomDetail(fresh, liveOf(fresh, undefined, hub.approvals())),
            message: personMsg,
            ...(remoteDispatches.length ? { remoteDispatches } : {}),
          },
          201,
        )
        return true
      }

      // POST /link/api/agent-rooms/:id/members/:agentId/handoff (Mid-task Harness Handoff)
      const handoffMatch = ROOM_HANDOFF.exec(pathname)
      if (handoffMatch && method === 'POST') {
        const roomId = handoffMatch[1]!
        const agentId = handoffMatch[2]!
        context.requireScope(caller, 'run')
        deps.agentAccess(caller, true)
        limits.classC.take(caller.device.id)
        const body = handoffSchema.parse(await jsonBody(req, BODY_LIMIT))
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        const member = current.members.find(m => m.agentId === agentId)
        if (!member) throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')

        const info = validateLocalAgent(agentId)
        const fromHarnessId = member.harnessOverride ?? info.harnessId
        const harnessChanged = body.harnessId !== fromHarnessId
        const resolved = deps.resolveMemberHarness(caller, agentId, {
          harnessId: body.harnessId,
          ...(body.model ? { model: body.model } : !harnessChanged && member.modelOverride ? { model: member.modelOverride } : {}),
          ...(body.mode !== undefined ? { mode: body.mode } : !harnessChanged && member.modeOverride ? { mode: member.modeOverride } : {}),
        })

        await audited({
          action: 'agent.room.handoff',
          actor: actorOf(caller),
          detail: {
            roomId,
            agentId,
            fromHarnessId,
            toHarnessId: resolved.harnessId,
            ...(member.sessionId ? { sessionId: member.sessionId } : {}),
          },
        })

        const handoffTargetSet = new Set([agentId])
        let retireOldSessionId: string | undefined
        const updated = await withCancelledLocalTargets(
          { roomId, targets: handoffTargetSet, members: [member], caller, res, checkBackingOnlyWhenIdle: true },
          async cancelScope => {
            // If only permission mode changed on the same Harness and a healthy idle session exists (not a legacy throwaway folder),
            // update it in place without spawning a new session; otherwise detach & retire the old session so the next turn starts clean.
            const modelChanged =
              body.model !== undefined
              && (body.model.providerId !== member.modelOverride?.providerId || body.model.model !== member.modelOverride?.model)
            let keptSessionId: string | undefined
            if (
              !harnessChanged
              && !modelChanged
              && body.mode !== undefined
              && member.sessionId
              && !cancelScope.hadRunning
              && !cancelScope.hadActiveBackingSession
            ) {
              const existing = await hub.detailSummary(member.sessionId).catch(() => undefined)
              const legacyOwnFolder = !current.workspaceId && existing?.sessionFolder === true
              if (existing && !legacyOwnFolder) {
                const appliedLive = await deps
                  .setMemberSessionMode(caller, member.sessionId, resolved.harnessId, body.mode)
                  .catch(() => false)
                if (appliedLive) keptSessionId = member.sessionId
              }
            }
            retireOldSessionId = !keptSessionId && member.sessionId ? member.sessionId : undefined

            const nextMode = body.mode !== undefined ? body.mode : harnessChanged ? undefined : member.modeOverride
            const nextModel = body.model ?? (harnessChanged ? undefined : member.modelOverride)
            const sysText = harnessChanged
              ? `已将 @${info.name} 的运行方式更换为 ${resolved.harnessLabel}`
              : body.mode !== undefined
                ? `已将 @${info.name} 的权限调整为 ${resolved.modeLabel ?? body.mode}`
                : `已更新 @${info.name} 的运行方式`
            const cancelledNote = harnessChanged ? '（已更换运行方式，请重试）' : '（已调整权限，请重试）'

            return writeRoom(
              roomId,
              (record, at, follow) => {
                const prevDetachedCount = cancelScope.detached.stoppedMsgIds.size
                // What the member had written before the switch stopped it stays readable, as on a stop or an interruption.
                const priorMsgs = cancelScope.settleInStore(record.messages, cancelledNote)
                if (cancelScope.detached.stoppedMsgIds.size > prevDetachedCount && keptSessionId) {
                  retireOldSessionId = keptSessionId
                  keptSessionId = undefined
                }
                const next: AgentRoomRecord = {
                  ...record,
                  members: record.members.map(m =>
                    m.agentId === agentId
                      ? {
                          agentId: m.agentId,
                          addedAt: m.addedAt,
                          ...(keptSessionId ? { sessionId: keptSessionId } : {}),
                          ...(keptSessionId && m.lastSeenMessageId ? { lastSeenMessageId: m.lastSeenMessageId } : {}),
                          harnessOverride: resolved.harnessId,
                          ...(nextModel ? { modelOverride: nextModel } : {}),
                          ...(nextMode ? { modeOverride: nextMode } : {}),
                        }
                      : m,
                  ),
                  messages: [
                    ...priorMsgs,
                    {
                      id: newRoomMessageId(),
                      at,
                      author: { kind: 'system' },
                      letter: 'handoff',
                      text: sysText,
                    },
                  ],
                }
                return advanceWithout({
                  record: next,
                  replies: newlyCancelled(record.messages, priorMsgs),
                  startedBy: cancelScope.detached.startedBy,
                  caller,
                  at,
                  follow,
                })
              },
              { saved: () => cancelScope.cancelLateSessions() },
            )
          },
        )
        if (retireOldSessionId) {
          await deps.retireSession(retireOldSessionId)
        }
        deps.notifyChanged()
        json(res, projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())))
        return true
      }

      // POST /link/api/agent-rooms/:id/steer (Direct live side-thread steering without cluttering main room)
      const steerMatch = ROOM_STEER.exec(pathname)
      if (steerMatch && method === 'POST') {
        const roomId = steerMatch[1]!
        context.requireScope(caller, 'run')
        deps.agentAccess(caller, true)
        limits.classC.take(caller.device.id)
        const body = steerSchema.parse(await jsonBody(req, BODY_LIMIT))
        const text = sanitizeRoomText(body.text)
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
        const ownsSession =
          current.members.some(m => m.sessionId === body.sessionId) || current.messages.some(m => m.sideSessionId === body.sessionId)
        if (!ownsSession) throw new AppError(404, 'session-not-found', '该会话不属于当前聊天室。')

        await audited({
          action: 'agent.room.control',
          actor: actorOf(caller),
          detail: { roomId, operation: 'steer', sessionId: body.sessionId },
        })
        const out = await deps.sendMemberPrompt(caller, body.sessionId, {
          requestId: body.requestId,
          prompt: text,
          steer: true,
        })
        deps.notifyChanged()
        json(res, { ok: true, sessionId: body.sessionId, ...(out.queueId ? { queueId: out.queueId } : {}) })
        return true
      }

      // POST /link/api/agent-rooms/:id/attend (Mark viewed failed turn(s) and round notifications opened across devices, matching /tasks/:id/attend)
      const attendMatch = ROOM_ATTEND.exec(pathname)
      if (attendMatch && method === 'POST') {
        const roomId = attendMatch[1]!
        context.requireScope(caller, 'view')
        deps.agentAccess(caller, false)
        limits.classC.take(caller.device.id)
        const emptyBody =
          req.headers['content-length'] === '0'
          || (req.httpVersionMajor === 1 && !req.headers['content-length'] && !req.headers['transfer-encoding'])
        const attendInput = attendRoomSchema.parse(emptyBody ? {} : await optionalJsonBody(req, BODY_LIMIT))
        if (!emptyBody) {
          recheck(caller, 'view')
          deps.agentAccess(caller, false)
        }
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')

        const memberSessionIds = [...new Set(current.members.map(m => m.sessionId).filter((id): id is string => Boolean(id)))]
        const memberSummaries = (await Promise.all(memberSessionIds.map(sid => hub.summary(sid).catch(() => undefined)))).filter(
          (summary): summary is TaskSummary => summary !== undefined,
        )
        recheck(caller, 'view')
        deps.agentAccess(caller, false)
        const allUnseenFailures = unseenRoomFailures(current, memberSummaries)
        const targetedOnly = attendInput.opened !== true && Array.isArray(attendInput.messageIds) && attendInput.messageIds.length > 0
        const requestedSet = new Set(attendInput.messageIds ?? [])
        const unseenToClear = targetedOnly ? allUnseenFailures.filter(f => requestedSet.has(f.messageId)) : allUnseenFailures

        // Also mark failed backing sessions opened on the hub when clearing failures so nothing stale lingers in board metadata.
        const attendPromises: Promise<unknown>[] = []
        if (!targetedOnly || unseenToClear.length > 0) {
          const targetSessionIds = targetedOnly ? new Set(unseenToClear.map(f => f.sessionId).filter(Boolean)) : undefined
          for (const summary of memberSummaries) {
            if (targetSessionIds && !targetSessionIds.has(summary.id)) continue
            const isFailed = summary.status === 'failed' || (summary.status === 'idle' && summary.runOutcome === 'failed')
            if (isFailed && summary.board?.group === 'attention' && summary.board.settle) {
              attendPromises.push(hub.attend(summary.id, { settle: summary.board.settle, opened: true }).catch(() => {}))
            }
          }
        }
        if (attendPromises.length) {
          await Promise.all(attendPromises)
          recheck(caller, 'view')
          deps.agentAccess(caller, false)
        }

        const { lastAskedIdx } = getRoomStaticProjection(current)
        let sweepEnd = current.messages.length - 1
        if (attendInput.upToMessageId) {
          const upToIdx = current.messages.findLastIndex(m => m.id === attendInput.upToMessageId)
          if (upToIdx >= 0) sweepEnd = upToIdx
        }
        const currentRoundCompletedIds: string[] = []
        if (attendInput.opened === true) {
          for (let i = lastAskedIdx + 1; i <= sweepEnd; i += 1) {
            const m = current.messages[i]!
            if (m.author.kind === 'agent' && m.status === 'completed') currentRoundCompletedIds.push(m.id)
          }
        }
        const liveIds = new Set(current.messages.map(m => m.id))
        const requestedIds = (attendInput.messageIds ?? []).filter(id => liveIds.has(id))
        const existingNotifSet = new Set(current.seenNotificationIds ?? [])
        const newNotifIds = [...new Set([...currentRoundCompletedIds, ...requestedIds])].filter(id => !existingNotifSet.has(id))

        let latest = current
        if (unseenToClear.length > 0 || newNotifIds.length > 0) {
          // Opening the room marks its failures and settled round notifications seen across devices without lifting a relay pause.
          latest = await store.update(
            roomId,
            ({ seenFailureIds, seenNotificationIds, ...record }) => {
              const live = new Set(record.messages.map(m => m.id))
              const mergedFailures = [
                ...new Set([...(seenFailureIds ?? []).filter(id => live.has(id)), ...unseenToClear.map(f => f.messageId)]),
              ].slice(-(AGENT_ROOM_LIMITS.members + 1))
              const mergedNotifs = [...new Set([...(seenNotificationIds ?? []).filter(id => live.has(id)), ...newNotifIds])].slice(-32)
              return {
                ...record,
                ...(mergedFailures.length ? { seenFailureIds: mergedFailures } : {}),
                ...(mergedNotifs.length ? { seenNotificationIds: mergedNotifs } : {}),
              }
            },
            { touchUpdatedAt: false },
          )
          deps.notifyChanged()
        } else if (attendPromises.length) {
          deps.notifyChanged()
        }

        const refreshed = attendPromises.length
          ? (await Promise.all(memberSessionIds.map(sid => hub.summary(sid).catch(() => undefined)))).filter(
              (summary): summary is TaskSummary => summary !== undefined,
            )
          : memberSummaries
        recheck(caller, 'view')
        deps.agentAccess(caller, false)
        json(res, { room: projectRoomSummary(latest, liveOf(latest, refreshed, hub.approvals())) })
        return true
      }

      // POST /link/api/agent-rooms/:id/control
      const ctrlMatch = ROOM_CONTROL.exec(pathname)
      if (ctrlMatch && method === 'POST') {
        const roomId = ctrlMatch[1]!
        context.requireScope(caller, 'run')
        deps.agentAccess(caller, true)
        const body = controlSchema.parse(await jsonBody(req, BODY_LIMIT))
        deps.agentAccess(caller, true)
        const current = store.get(roomId)
        if (!current) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')

        if (body.action === 'ignore-question' || body.action === 'restore-question') {
          const { action, messageId, requestId } = body
          const deviceId = caller.device.id
          limits.classC.take(deviceId)
          const checkAccess = () => {
            deps.agentAccess(caller)
            deps.agentAccess(caller, true)
          }
          checkAccess()
          const prepared = prepareQuestionReminder(current, deviceId, body)
          let latest = current
          if (prepared) {
            await audited({ action: 'agent.room.control', actor: actorOf(caller), detail: { roomId, operation: action, messageId } })
            // Recheck against concurrent decisions and duplicate writes while holding the room's write queue.
            latest = await store.update(
              roomId,
              (room, at) => {
                checkAccess()
                return room === current ? prepared(at) : prepareQuestionReminder(room, deviceId, body)?.(at)
              },
              { touchUpdatedAt: false },
            )
            deps.notifyChanged()
          }
          checkAccess()
          const detail = projectRoomDetail(latest, liveOf(latest, undefined, hub.approvals()), {
            limit: AGENT_ROOM_LIMITS.initialMessages,
            ...(body.after ? { after: body.after } : {}),
          })
          json(res, { ...(caller.nativeOpening ? shapeNativeRoomDetail(detail) : detail), requestId } satisfies AgentRoomQuestionResult)
          return true
        }

        const tightening = body.action === 'pause' || body.action === 'stop'
        const seq = await audited(
          {
            action: 'agent.room.control',
            actor: actorOf(caller),
            detail: { roomId, operation: body.action },
          },
          tightening ? res : undefined,
        )
        if (tightening && seq === undefined) {
          res.setHeader('x-latch-audit', 'failed')
          deps.auditFailed(seq, caller)
        }

        if (body.action === 'pause') {
          // Stored without a pause reason: that is the pause the person chose, and it holds across their next messages.
          const updated = await store.update(roomId, record => {
            const { pausedReason: _reason, ...rest } = record
            return { ...rest, autoRelay: false }
          })
          deps.notifyChanged()
          json(res, projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())))
          return true
        }

        if (body.action === 'stop') {
          const stopTargets: 'all' | ReadonlySet<string> = body.agentId ? new Set([body.agentId]) : 'all'
          const { agentId } = body
          const updated = await withCancelledLocalTargets(
            { roomId, targets: stopTargets, members: current.members, caller, res },
            cancelScope =>
              writeRoom(
                roomId,
                (room, at, follow) => {
                  const posts = deferredPosts.take(roomId, p => !agentId || p.agentId === agentId)
                  follow.undo.push(posts.putBack)
                  const messages = cancelScope.settleInStore(room.messages, '（已手动停止）').map(m => {
                    // Unclaimed prepared/offline remote turns can be safely cancelled locally (no bytes sent yet).
                    if (
                      !m.remote
                      || m.remote.deviceId
                      || (m.remote.status !== 'prepared' && m.remote.status !== 'offline')
                      || (agentId && m.remote.customAgentId !== agentId)
                    )
                      return m
                    const remote = { ...m.remote, status: 'cancelled' as const, revision: m.remote.revision + 1 }
                    return { ...m, status: 'cancelled' as const, remote }
                  })
                  // The person was told these members would answer their message next.
                  const unanswered = namesOf([...new Set(posts.taken.map(p => p.agentId))])
                  let record = withNote(
                    { ...room, messages },
                    unanswered && `${unanswered} 已停止，${NO_ANSWER}。需要的话直接 @ ${unanswered}。`,
                  )
                  const turns: TakenTurn[] = posts.taken.map(takenPost)
                  const replies = newlyCancelled(room.messages, messages)
                  if (agentId) {
                    const relays = deferredRelays.take(roomId, r => r.agentId === agentId)
                    follow.undo.push(relays.putBack)
                    turns.push(...relays.taken)
                  } else {
                    if (room.autoRelay) record = { ...record, autoRelay: false, pausedReason: 'manual' }
                    for (const { from, reason, to } of takeQueuedSteps(record, follow)) {
                      record = withPausedStep(record, from, reason, to, '你停止了全部回应')
                    }
                    const held = heldBehindPause(record)
                    replies.push(...siblingsOf(record, held))
                    record = withoutHeldSteps(record, held)
                  }
                  // Whoever waited for one member goes on without it. After a stop of everybody the room says what does not follow.
                  return advanceWithout({
                    record,
                    replies,
                    turns,
                    startedBy: cancelScope.detached.startedBy,
                    caller,
                    at,
                    follow,
                    stopped: true,
                  })
                },
                { saved: () => cancelScope.cancelLateSessions() },
              ),
          )
          bumpLiveRevision(roomId)
          deps.notifyChanged()
          json(res, projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())))
          return true
        }

        if (body.action === 'retry') {
          deps.onRoomStarted?.(roomId)
          const named = body.messageId ? current.messages.find(m => m.id === body.messageId) : undefined
          const targetAgentId =
            body.agentId ?? (named?.author.kind === 'agent' ? named.author.agentId : ruleTargets(current)[0]) ?? current.members[0]?.agentId
          if (!targetAgentId) {
            throw new AppError(409, 'room-no-members', '当前聊天室还没有成员，请先添加成员后再试。')
          }
          // Without a message it is this member's last turn once more, with everything that turn was limited to, unless
          // newer messages wait for it.
          const failedMsg =
            named
            ?? (body.messageId || owedPostIds(roomId, targetAgentId).length
              ? undefined
              : current.messages.findLast(m => m.author.kind === 'agent' && m.author.agentId === targetAgentId))
          const retryDepth = failedMsg?.relayDepth ?? 0
          const targetInfo = validateRoomAgent(targetAgentId)
          if (!current.members.some(m => m.agentId === targetAgentId)) {
            throw new AppError(404, 'room-member-not-found', '该 Agent 不在当前聊天室里。')
          }
          checkReviewedRetry(current, body.messageId, targetAgentId, localResponder)
          const triggerMsg = failedMsg?.triggerMessageId ? current.messages.find(m => m.id === failedMsg.triggerMessageId) : undefined
          if (targetInfo.workComputer) {
            requireRemoteCaller(caller, {
              customAgentId: targetInfo.id,
              hostId: targetInfo.workComputer.hostId,
              agentId: targetInfo.workComputer.agentId,
            })
            const fallbackTrigger = triggerMsg ?? current.messages.findLast(m => isRoomRequest(m) && m.text.trim().length > 0)
            let promptText = failedMsg?.remoteDispatch?.promptText ?? ''
            const excerptOnly = !!fallbackTrigger && roomTurnScope(current.messages, fallbackTrigger.id).excerptOnly
            if (!promptText) {
              if (fallbackTrigger?.author.kind === 'agent') {
                const speakerName = deps.findAgent(fallbackTrigger.author.agentId)?.name ?? fallbackTrigger.author.agentName ?? 'Agent'
                promptText = formatRemoteHandoffPrompt({
                  roomTitle: current.title,
                  speakerName,
                  text: fallbackTrigger.text,
                  excerptOnly,
                  maxChars: REMOTE_TEXT_MAX,
                })
              } else if (fallbackTrigger?.text.trim()) {
                const agentNamesForRemote = new Map<string, string>()
                for (const m of current.members) {
                  const info = deps.findAgent(m.agentId)
                  if (info) agentNamesForRemote.set(m.agentId, info.name)
                }
                const memberNamesForRemote = current.members
                  .map(m => deps.findAgent(m.agentId)?.name)
                  .filter((n): n is string => Boolean(n))
                promptText = formatRemoteRoomPrompt({
                  roomTitle: current.title,
                  recipientName: targetInfo.name,
                  memberNames: memberNamesForRemote,
                  recentMessages: current.messages.filter(m => m.id !== fallbackTrigger.id),
                  agentNames: agentNamesForRemote,
                  excerptOnly,
                  latestText: fallbackTrigger.text,
                  maxChars: REMOTE_TEXT_MAX,
                })
              }
            }
            if (!promptText.trim()) {
              throw new AppError(400, 'room-message-invalid', '找不到可重试的原消息内容。')
            }
            checkRemoteRoomText(promptText)
            const promptHash = sha256Hex(promptText)
            const remoteMsgId = newRoomMessageId()
            await audited({
              action: 'agent.room.posted',
              actor: actorOf(caller),
              detail: {
                roomId,
                messageId: remoteMsgId,
                authorKind: 'agent',
                targetAgentId: targetInfo.id,
                hostId: targetInfo.workComputer.hostId,
                remoteAgentId: targetInfo.workComputer.agentId,
                relayDepth: retryDepth,
                textHash: promptHash,
              },
            })
            if (deleting.has(roomId)) throw new AppError(404, 'room-not-found', '找不到这个聊天室。')
            const updated = await store.update(roomId, ({ pausedReason, ...record }, at) => ({
              ...record,
              ...(pausedReason && pausedReason !== 'error' ? { pausedReason } : {}),
              messages: [
                ...record.messages,
                {
                  id: remoteMsgId,
                  at,
                  author: {
                    kind: 'agent' as const,
                    agentId: targetInfo.id,
                    agentName: targetInfo.name,
                    harnessId: 'remote',
                    sessionId: '',
                  },
                  text: '',
                  status: 'sending' as const,
                  ...(retryDepth > 0 ? { relayDepth: retryDepth } : {}),
                  ...(fallbackTrigger ? { triggerMessageId: fallbackTrigger.id } : {}),
                  triggerDeviceId: caller.device.id,
                  remoteDispatch: {
                    promptText,
                    promptHash,
                    syncReply: record.syncRemoteReplies !== false,
                    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
                  },
                  remote: {
                    customAgentId: targetInfo.id,
                    hostId: targetInfo.workComputer!.hostId,
                    agentId: targetInfo.workComputer!.agentId,
                    status: 'prepared' as const,
                    revision: 1,
                  },
                },
              ],
            }))
            watchRemoteWaits(roomId, caller)
            bumpLiveRevision(roomId)
            deps.notifyChanged()
            json(res, projectRoomDetail(updated, liveOf(updated, undefined, hub.approvals())))
            return true
          }
          validateLocalAgent(targetAgentId)
          const targetMember = current.members.find(m => m.agentId === targetAgentId)
          // Validate Harness availability BEFORE cancelling any running turn so a 409 never kills an active response.
          deps.resolveMemberHarness(caller, targetAgentId, {
            ...(targetMember?.harnessOverride ? { harnessId: targetMember.harnessOverride } : {}),
            ...(targetMember?.modelOverride ? { model: targetMember.modelOverride } : {}),
            ...(targetMember?.modeOverride ? { mode: targetMember.modeOverride } : {}),
          })
          await withCancelledLocalTargets(
            {
              roomId,
              targets: new Set([targetAgentId]),
              ...(targetMember ? { members: [targetMember] } : {}),
              caller,
              res,
              checkBackingOnlyWhenIdle: true,
            },
            async cancelScope => {
              // A retry that names no earlier message asks for the newest one, which is what waits for this member: one
              // turn answers it. A retried earlier message leaves the waiting ones their own turn, or they would get none.
              const owed = triggerMsg ? [] : owedPostIds(roomId, targetAgentId)
              const posts = owed.length ? (store.get(roomId)?.messages.filter(m => owed.includes(m.id)) ?? []) : []
              const trigger = triggerMsg ?? posts.at(-1)
              const replyTo = triggerMsg?.plan?.mode === 'answer' ? quoteOf(current, triggerMsg.replyToId) : undefined
              await startMemberTurn({
                roomId,
                agentId: targetAgentId,
                caller,
                relayDepth: retryDepth,
                ...(trigger ? { triggerMessageId: trigger.id } : {}),
                ...(replyTo ? { replyTo } : {}),
                ...(triggerMsg?.attachments?.length ? { attachments: triggerMsg.attachments } : {}),
                ...(posts.length ? await gatherPosts(caller, posts) : {}),
                retry: { ...(body.messageId ? { messageId: body.messageId } : {}), cancelScope, coversWaiting: posts.length > 0 },
              })
            },
          )
          const latest = store.get(roomId)!
          json(res, projectRoomDetail(latest, liveOf(latest, undefined, hub.approvals())))
          return true
        }

        if (body.action === 'resume' || body.action === 'continue-limit') {
          deps.onRoomStarted?.(roomId)
          const updated = await writeRoom(roomId, (room, at, follow) => {
            const held = heldStepsOf(room)
            const { pausedReason, ...rest } = room
            const on: AgentRoomRecord = { ...rest, autoRelay: true }
            // A line lets its own step go on. Clients that know no such lines let every stopped step go on.
            const wanted = body.messageId ? held.filter(step => step.lineId === body.messageId) : held
            if (!wanted.length) {
              const lifts = !body.messageId && body.action === 'resume' && (!room.autoRelay || pausedReason !== undefined)
              return lifts ? on : undefined
            }
            let record = on
            const refusals: unknown[] = []
            for (const resumed of wanted) {
              try {
                record = advanceRoom({ record, settledMessageId: resumed.settledMessageId, caller, at, follow, resumed })
              } catch (error) {
                refusals.push(error)
              }
            }
            if (refusals.length === wanted.length) throw refusals[0]
            return record
          })
          deps.notifyChanged()
          const latest = store.get(roomId) ?? updated
          json(res, projectRoomDetail(latest, liveOf(latest, undefined, hub.approvals())))
          return true
        }
      }

      return false
    },
  }
}
