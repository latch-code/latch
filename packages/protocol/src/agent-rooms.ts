import type { LatchUiDocument } from './generative-ui-types.ts'
import type { AttachmentRef } from './attachments.ts'
import type { ModelRef, WorktreeCleanupTier, WorktreeInventory } from './settings.ts'

/** Bounds enforced by Host schemas and displayed/guarded by clients for Agent Chat Rooms. */
export const AGENT_ROOM_LIMITS = {
  rooms: 64,
  titleChars: 80,
  members: 8,
  messages: 400,
  messageChars: 8_000,
  replyChars: 12_000,
  sessionRefs: 8,
  fileRefs: 8,
  attachments: 8,
  relayLimitDefault: 6,
  relayLimitMin: 1,
  relayLimitMax: 12,
} as const

export const AGENT_ROOM_LETTER_KINDS = ['chat', 'handoff', 'review', 'question', 'status'] as const
export type AgentRoomLetterKind = (typeof AGENT_ROOM_LETTER_KINDS)[number]

/** Special directive marker emitted by an Agent when transitioning from lightweight chat/read-only into isolated worktree coding. */
export const ROOM_ENTER_WORKTREE_MARKER = '[[LATCH_ENTER_WORKTREE]]'

/** Host-provided R0/MCP tool allowing a room member to trigger on-demand Git worktree creation when entering coding. */
export const ROOM_ENTER_WORKTREE_TOOL_NAME = 'enter_worktree'

export type AgentRoomMessageStatus = 'sending' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'unknown'

export type AgentRoomRemoteStatus =
  | 'prepared'
  | 'offline'
  | 'unknown'
  | 'running'
  | 'waiting-approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

/** Bounded delivery & execution receipt for a room member hosted on another paired (HTTPS or SSH) computer. */
export interface AgentRoomRemoteTurn {
  customAgentId: string
  hostId: string
  agentId: string
  status: AgentRoomRemoteStatus
  revision: number
  /** The paired device enrollment on the destination Host that delivered this turn. */
  deviceId?: string
  mentionId?: string
  sessionId?: string
  messageId?: string
}

/** Host-computed code delivery evidence attached to a settled local room turn (never model-claimed). */
export interface AgentRoomDeliverySummary {
  branch?: string
  files: number
  add: number
  del: number
  /** Bounded sample of relative changed file paths (at most 8). */
  paths?: string[]
}

export interface AgentRoomRemoteDispatchRef {
  messageId: string
  customAgentId: string
  hostId: string
  agentId: string
}

export interface AgentRoomFileRef {
  root: string
  path: string
}

/** Room ownership attached by Host to a room member's backing session; never claimed by a driver. */
export interface AgentRoomMembership {
  roomId: string
  agentId: string
}

export interface AgentRoomMember {
  agentId: string
  addedAt: string
  /** Detached room session bound to this member, never sharing the Agent's main single-chat slot. */
  sessionId?: string
  /** Latest room message ID already delivered into `sessionId`, enabling incremental delta prompts. */
  lastSeenMessageId?: string
  /** Optional per-room Harness override (mid-task Harness handoff) without modifying the Agent globally. */
  harnessOverride?: string
  modelOverride?: ModelRef
  /** Optional per-room permission mode override (checked against the Harness's mode ladder and device scopes). */
  modeOverride?: string
}

export type AgentRoomMessageAuthor =
  | { kind: 'person'; deviceId: string }
  | { kind: 'agent'; agentId: string; agentName?: string; harnessId: string; sessionId: string; runId?: string }
  | { kind: 'system' }

/** Loaded only while a settled message is visible. The room retains these separately from its message list. */
export interface AgentRoomUi {
  cards: Array<{ messageId: string; document: LatchUiDocument }>
}

export interface AgentRoomMessage {
  hasUi?: true
  id: string
  at: string
  author: AgentRoomMessageAuthor
  letter?: AgentRoomLetterKind
  text: string
  /** Agent IDs explicitly `@` mentioned in this message. */
  mentions?: string[]
  /** Session IDs explicitly referenced via `@#` in this message. */
  sessionRefs?: string[]
  /** Workspace file paths referenced via `@root:path` in this message. */
  fileRefs?: AgentRoomFileRef[]
  /** Immutable private attachments bound to this room message (same ref contract as Code sessions). */
  attachments?: AttachmentRef[]
  /** Optional message ID this message replies to directly. */
  replyToId?: string
  /** Backing Latch session ID for live side-thread inspection, diff & direct steering. */
  sideSessionId?: string
  status?: AgentRoomMessageStatus
  /** Number of tool/command steps executed while producing this reply. */
  toolCount?: number
  /** Ephemeral in-memory activity hint while `status === 'running'` (never contains secrets). */
  liveActivity?: string
  error?: string
  /** Set on person messages so clients can reconcile optimistic sends by request identity. */
  requestId?: string
  /** Relay hop number when triggered automatically by an Agent's `@mention`. */
  relayDepth?: number
  /** Shared opaque ID grouping parallel turns triggered by the same message (local + remote fan-out). */
  dispatchGroupId?: string
  /** Originating person message ID that triggered this turn. */
  triggerMessageId?: string
  /** Bounded receipt for a member executing on another paired computer (HTTPS or managed SSH tunnel). */
  remote?: AgentRoomRemoteTurn
  /** Host-computed code change summary when a local turn modified project files. */
  delivery?: AgentRoomDeliverySummary
  /** Elapsed local execution duration in milliseconds once settled. */
  durationMs?: number
}

/** In-memory live progress overlay for one active message in an Agent Room (`agent-room.live` SSE). */
export interface AgentRoomLiveMessageOverlay {
  id: string
  status?: AgentRoomMessageStatus
  text?: string
  liveActivity?: string
  toolCount?: number
  sideSessionId?: string
}

/**
 * Ephemeral SSE `agent-room.live`: pushed ONLY to authenticated `dataScope: 'all'` web/desktop streams while local
 * room member(s) start up, stream tokens, or execute tools — avoiding global `refresh` and `/snapshot` storms.
 */
export interface AgentRoomLiveEvent {
  type: 'agent-room.live'
  instanceId: string
  roomId: string
  revision: number
  liveRevision: number
  activeSpeakers: AgentRoomActiveSpeaker[]
  messages: AgentRoomLiveMessageOverlay[]
}

export interface AgentRoomAttention {
  kind: 'approval' | 'question' | 'limit' | 'failed'
  count: number
  sessionId?: string
  remoteHostId?: string
  messageId?: string
}

export interface AgentRoomActiveSpeaker {
  agentId: string
  sessionId: string
  messageId?: string
  startedAt: string
  /** Short safe live status (e.g. current tool name) projected in memory while running. */
  activity?: string
  toolCount?: number
  /** Set when this turn runs on a remote/SSH work computer rather than this Host. */
  remoteHostId?: string
  /** True while awaiting human approval (local or remote). */
  waitingApproval?: true
}

/** Bounded single-line preview of a room's latest message, populated only inside an open body window. */
export interface AgentRoomLastMessage {
  id: string
  at: string
  authorKind: 'person' | 'agent' | 'system'
  authorAgentId?: string
  authorName?: string
  preview: string
}

/** Lightweight room summary pushed in `AppSnapshot.agentRooms` (only for `dataScope: 'all'` with an open body window). */
export interface AgentRoomSummary {
  id: string
  title: string
  workspaceId?: string
  worktree?: boolean
  memberIds: string[]
  /** Distinct paired work-computer hostIds among this room's members (no secrets or names). */
  remoteHosts?: string[]
  /** When enabled, the desktop app syncs redacted bounded reply text from paired remote/SSH members back into this room. */
  syncRemoteReplies?: boolean
  autoRelay: boolean
  relayLimit: number
  consecutiveBotTurns: number
  pausedReason?: 'manual' | 'relay-limit' | 'error'
  /** First active speaker (kept for backwards compatibility); see `activeSpeakers` for concurrent runs. */
  activeSpeaker?: AgentRoomActiveSpeaker
  /** All members currently executing in parallel in this room. */
  activeSpeakers?: AgentRoomActiveSpeaker[]
  attention?: AgentRoomAttention
  messageCount: number
  /** Latest non-empty room message preview for real IM-style recent-reply ordering and display. */
  lastMessage?: AgentRoomLastMessage
  /** ISO timestamp when the user pinned this room into the unified top grid; absent when unpinned. */
  pinnedAt?: string
  revision: number
  /** Monotonic in-memory stream tick bumped on live streaming / tool updates without touching disk. */
  liveRevision?: number
  createdAt: string
  updatedAt: string
  archived?: true
}

export interface AgentRoomDetail {
  room: AgentRoomSummary
  members: AgentRoomMember[]
  messages: AgentRoomMessage[]
  hasOlder?: true
  /** True when the server returned only messages changed/added after `?after=<id>` for incremental sync. */
  delta?: true
}

/** Private file index. Attachment handles are resolved against the room, outputs against their originating member. */
export interface AgentRoomFiles {
  attachments: { messageId: string; at: string; attachment: AttachmentRef }[]
  /** On paged results only, all retained attachment-bearing messages, newest first. */
  attachmentMessageIds?: string[]
  /** Last included room message, for the next page of older attachments. */
  nextBefore?: string
  sources: {
    sessionId: string
    agentId: string
    agentName: string
    turns: { turnId: string; messageId: string; at: string }[]
  }[]
}

export interface AgentRoomCreate {
  requestId: string
  title: string
  workspaceId?: string
  worktree?: boolean
  memberIds: string[]
  relayLimit?: number
  autoRelay?: boolean
  syncRemoteReplies?: boolean
}

export interface AgentRoomPatch {
  requestId: string
  baseRevision: number
  title?: string
  workspaceId?: string | null
  worktree?: boolean
  autoRelay?: boolean
  syncRemoteReplies?: boolean
  relayLimit?: number
  addMemberId?: string
  removeMemberId?: string
  pinned?: boolean
  archived?: boolean
}

export interface AgentRoomPost {
  requestId: string
  text: string
  targetAgentId?: string
  /** Optional explicit Agent IDs chosen via `@` autocomplete to disambiguate duplicate local/remote Agent names. */
  targetAgentIds?: string[]
  sessionRefs?: string[]
  fileRefs?: AgentRoomFileRef[]
  attachmentIds?: string[]
  replyToId?: string
}

export interface AgentRoomHandoff {
  requestId: string
  harnessId: string
  model?: ModelRef
  mode?: string
}

export interface AgentRoomSteer {
  requestId: string
  sessionId: string
  text: string
}

export interface AgentRoomControl {
  requestId: string
  action: 'pause' | 'resume' | 'stop' | 'continue-limit' | 'retry'
  agentId?: string
  messageId?: string
}

/** One member repository worktree inside an Agent Room (`GET /agent-rooms/:id/worktrees`). */
export interface AgentRoomWorktreeSlot {
  sessionId: string
  agentId: string
  agentName: string
  folderId: string
  folderName: string
  name: string
  branch?: string
  tier: WorktreeCleanupTier
  files: number
  ignored: number
  unpushed?: number
  ahead?: number
  ownBranch: boolean
  merged?: { into: 'default'; ref: string } | { into: 'start' }
  digest: string
  busy?: WorktreeInventory['busy']
}

/** Summary of all active worktrees held by members of an Agent Room, for room deletion and cleanup UI. */
export interface AgentRoomWorktreesSummary {
  roomId: string
  slots: AgentRoomWorktreeSlot[]
  summary: {
    total: number
    pristine: number
    mergedClean: number
    committedUnmerged: number
    dirty: number
    blocked: number
    busy: number
  }
}
