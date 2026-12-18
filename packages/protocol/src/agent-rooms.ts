import type { ModelRef } from './settings.ts'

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
  relayLimitDefault: 6,
  relayLimitMin: 1,
  relayLimitMax: 12,
} as const

export const AGENT_ROOM_LETTER_KINDS = ['chat', 'handoff', 'review', 'question', 'status'] as const
export type AgentRoomLetterKind = (typeof AGENT_ROOM_LETTER_KINDS)[number]

export type AgentRoomMessageStatus = 'sending' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'unknown'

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

export interface AgentRoomMessage {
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
}

export interface AgentRoomAttention {
  kind: 'approval' | 'question' | 'limit' | 'failed'
  count: number
  sessionId?: string
}

export interface AgentRoomActiveSpeaker {
  agentId: string
  sessionId: string
  messageId?: string
  startedAt: string
  /** Short safe live status (e.g. current tool name) projected in memory while running. */
  activity?: string
  toolCount?: number
}

/** Lightweight room summary pushed in `AppSnapshot.agentRooms` (only for `dataScope: 'all'`). No message text. */
export interface AgentRoomSummary {
  id: string
  title: string
  workspaceId?: string
  worktree?: boolean
  memberIds: string[]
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

export interface AgentRoomCreate {
  requestId: string
  title: string
  workspaceId?: string
  worktree?: boolean
  memberIds: string[]
  relayLimit?: number
  autoRelay?: boolean
}

export interface AgentRoomPatch {
  requestId: string
  baseRevision: number
  title?: string
  workspaceId?: string | null
  worktree?: boolean
  autoRelay?: boolean
  relayLimit?: number
  addMemberId?: string
  removeMemberId?: string
  archived?: boolean
}

export interface AgentRoomPost {
  requestId: string
  text: string
  targetAgentId?: string
  sessionRefs?: string[]
  fileRefs?: AgentRoomFileRef[]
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
