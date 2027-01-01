import type { LatchUiDocument } from './generative-ui-types.ts'
import type { AttachmentRef } from './attachments.ts'
import type { ModelRef, WorktreeCleanupTier, WorktreeInventory } from './settings.ts'

/** Bounds enforced by Host schemas and displayed/guarded by clients for Agent Chat Rooms. */
export const AGENT_ROOM_LIMITS = {
  rooms: 64,
  titleChars: 80,
  members: 8,
  messages: 400,
  initialMessages: 40,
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

export const AGENT_ROOM_NOTIFICATION_MODES = ['all', 'mentions', 'mute'] as const
export type AgentRoomNotificationMode = (typeof AGENT_ROOM_NOTIFICATION_MODES)[number]

export const AGENT_ROOM_REPLY_MODES = ['one', 'all', 'mentions'] as const
export type AgentRoomReplyMode = (typeof AGENT_ROOM_REPLY_MODES)[number]

/** Who answers a message that `@`s nobody: one chosen member, every member on this computer, or no one. */
export interface AgentRoomReplies {
  mode: AgentRoomReplyMode
  /** Only with `one`. */
  agentId?: string
}

/** The rule in force. A room stored before this setting, or whose chosen member left, answers with its first member. */
export function roomRepliesOf(replies: AgentRoomReplies | undefined, memberIds: readonly string[]): AgentRoomReplies {
  const mode = replies?.mode ?? 'one'
  if (mode !== 'one') return { mode }
  const agentId = replies?.agentId !== undefined && memberIds.includes(replies.agentId) ? replies.agentId : memberIds[0]
  return { mode, ...(agentId ? { agentId } : {}) }
}

/** The Host routes by this and the composer shows it, so what a person reads before sending is what happens. */
export function roomDefaultResponders(
  replies: AgentRoomReplies | undefined,
  memberIds: readonly string[],
  isLocal: (agentId: string) => boolean,
): string[] {
  const { mode, agentId } = roomRepliesOf(replies, memberIds)
  if (mode === 'all') return memberIds.filter(isLocal)
  return agentId ? [agentId] : []
}

/** Special directive marker emitted by an Agent when transitioning from lightweight chat/read-only into isolated worktree coding. */
export const ROOM_ENTER_WORKTREE_MARKER = '[[LATCH_ENTER_WORKTREE]]'

/** Host-provided R0/MCP tool allowing a room member to trigger on-demand Git worktree creation when entering coding. */
export const ROOM_ENTER_WORKTREE_TOOL_NAME = 'enter_worktree'

/**
 * Marker a room member writes as its whole reply when it has nothing to add. The Host stores a short neutral line in
 * place of the marker, starts no relay from it and gives the relay slot back.
 */
export const ROOM_NO_REPLY_MARKER = '[[LATCH_NO_REPLY]]'

/** Neutral stored reply line substituted by the Host when a room member answers with only `[[LATCH_NO_REPLY]]`. */
export const ROOM_NO_REPLY_TEXT = '（没有要补充的）'

/** Neutral stored reply line of a turn that ended without any words. It says as little as `ROOM_NO_REPLY_TEXT` does. */
export const ROOM_EMPTY_REPLY_TEXT = '（本轮已完成，无文字输出）'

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

export const AGENT_ROOM_ID_RE = /^rm_[A-Za-z0-9_-]{22}$/u
export const AGENT_ROOM_MESSAGE_ID_RE = /^rmsg_[A-Za-z0-9_-]{16,32}$/u

export function isAgentRoomId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ROOM_ID_RE.test(value)
}

export function isAgentRoomMessageId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ROOM_MESSAGE_ID_RE.test(value)
}

export interface AgentRoomAttendInput {
  opened?: boolean
  messageIds?: string[]
  upToMessageId?: string
}

/** A deliberate, local-only room action. Quoting @names in shared text must never change the recipients. */
export interface AgentRoomPlan {
  /** An answer resolves one question and starts the responding members. A decision only records it. */
  mode: 'single' | 'parallel' | 'relay' | 'clarify' | 'decision' | 'answer'
  /** Frozen at preview time. The Host rechecks the entire audience, not just the selected speakers. */
  audience: string[]
  workspaceId: string | null
  responders: string[]
  /** Review only the shared text. Host Code lookup is disabled for these turns. */
  decisionFor?: { milestone: number; workItemId?: string }
  excerptOnly?: true
}

export interface AgentRoomMessage {
  /** Only set on human posts with a reviewed audience. Clarifications, decisions and answers also have a replyToId. */
  plan?: AgentRoomPlan
  /** A completed, addressed question. Reading the message does not answer it. */
  asksPerson?: true
  hasUi?: true
  id: string
  at: string
  author: AgentRoomMessageAuthor
  letter?: AgentRoomLetterKind
  text: string
  /** Agent IDs explicitly `@` mentioned in this message. */
  mentions?: string[]
  /** Whether an Agent explicitly `@` addressed the human user (`@用户` / `@User` / `@你` / `@所有人`). */
  mentionsUser?: boolean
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
  /** Local replies being saved after execution stopped. These members cannot be interrupted. */
  savingAgentIds?: string[]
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
  /** Ephemeral stuck hint projected when a turn repeats the same failing tool call or goes quiet past threshold. */
  stuck?: 'quiet' | 'failing'
}

/** A member that is still answering and takes this up next. The Host keeps it in memory until then. */
export interface AgentRoomWaiting {
  agentId: string
  messageId: string
  /** The member whose `@` it takes over. Absent when it owes a person's message an answer. */
  fromAgentId?: string
}

/** Bounded single-line preview of a room's latest message, populated only inside an open body window. */
export interface AgentRoomLastMessage {
  id: string
  at: string
  authorKind: 'person' | 'agent' | 'system'
  authorAgentId?: string
  authorName?: string
  preview: string
  /** True when this latest message explicitly `@` addressed the human user. */
  mentionsUser?: true
  /** True once this message's notification has been acknowledged (`POST /agent-rooms/:id/attend`). */
  opened?: true
}

/** Latest completed Agent `@用户` mention in the room's current round, used for O(1) `[有人@你]` sidebar badges. */
export interface AgentRoomLastMention {
  id: string
  at: string
  authorAgentId?: string
  authorName?: string
  /** True once this `@用户` mention has been acknowledged (`POST /agent-rooms/:id/attend`). */
  opened?: true
}

/** Lightweight room summary pushed in `AppSnapshot.agentRooms` (only for `dataScope: 'all'` with an open body window). */
export interface AgentRoomSummary {
  id: string
  title: string
  workspaceId?: string
  worktree?: boolean
  /** Per-room notification filter (`all` by default: `@用户` mentions + round completions; `mentions`: `@用户` & issues only; `mute`: silent). */
  notifications?: AgentRoomNotificationMode
  /** The rule in force, already resolved to a current member. Absent only from a Host without this setting. */
  replies?: AgentRoomReplies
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
  /** Live only. Absent when no local member is still saving a reply, or on an older Host. */
  savingAgentIds?: string[]
  waiting?: AgentRoomWaiting[]
  /**
   * The room's own messages, oldest first, that say a next step has not begun and is the person's to continue:
   * `control` `resume` with that `messageId` begins it. One that began, or was given up by a later message, is not here.
   * Worked out at every reading, never stored. Absent when there is none, and from a Host that does not list them.
   */
  held?: string[]
  attention?: AgentRoomAttention
  messageCount: number
  /** Latest non-empty room message preview for real IM-style recent-reply ordering and display. */
  lastMessage?: AgentRoomLastMessage
  /** Latest completed Agent `@用户` mention in the active round (after the newest person message). */
  lastMention?: AgentRoomLastMention
  /** New and restored questions take precedence over previously compacted ones. */
  decision?: AgentRoomLastMention & {
    count: number
    /** Only questions already pending when the person dismissed another one remain. */
    compact?: true
    preview?: string
    /** A bounded choice of other open questions in the same priority order. */
    earlier?: Array<AgentRoomLastMention & { preview: string }>
  }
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
  /** Complete list in newest-message order, also on delta responses. Absence clears prior IDs. */
  ignoredQuestionIds?: string[]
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
  notifications?: AgentRoomNotificationMode
  /** Defaults to `one` with the first of `memberIds`. */
  replies?: AgentRoomReplies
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
  notifications?: AgentRoomNotificationMode
  replies?: AgentRoomReplies
  addMemberId?: string
  removeMemberId?: string
  pinned?: boolean
  archived?: boolean
}

/** Omit ignored IDs to include all unanswered questions. A recorded decision or answer resolves its exact question. */
export function roomQuestions<T extends AgentRoomMessage>(messages: readonly T[], ignoredQuestionIds?: readonly string[]) {
  let excluded = ignoredQuestionIds?.length ? new Set(ignoredQuestionIds) : undefined
  const pending: T[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.author.kind === 'person' && (msg.plan?.mode === 'decision' || msg.plan?.mode === 'answer') && msg.replyToId) {
      excluded ??= new Set<string>()
      excluded.add(msg.replyToId)
    } else if (msg.asksPerson && msg.author.kind === 'agent' && msg.status === 'completed' && !excluded?.has(msg.id)) pending.push(msg)
  }
  return pending
}

export interface AgentRoomPost {
  /** Share text with the current room only, whatever its `replies` rule says. Sent by older web clients. */
  postOnly?: Pick<AgentRoomPlan, 'audience' | 'workspaceId'>
  /**
   * Who the sender was shown would answer a message that `@`s nobody (empty: no one). The room's rule decides; the
   * Host refuses the post when it would now pick others. Clients that show nothing leave it out.
   */
  expectedResponders?: string[]
  /** Validate a direct @ post at send time. Only an explicit plan constrains later replies. */
  expectedMentions?: Pick<AgentRoomPlan, 'audience' | 'workspaceId' | 'responders'>
  /** Only the currently visible replies the person explicitly agreed to interrupt. Empty means none. */
  interruptMessageIds?: string[]
  plan?: AgentRoomPlan
  requestId: string
  /** A post from a project's discussion panel stays with that project and its current room members. */
  expectedWorkspaceId?: string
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

/** POST /agent-rooms/:id/control. Changes only the question's reminder. */
export interface AgentRoomQuestionControl {
  requestId: string
  action: 'ignore-question' | 'restore-question'
  messageId: string
  /** The room revision the person saw. Only a change to this question invalidates the action. */
  baseRevision: number
  /** Last settled message, only used to trim the response. */
  after?: string
}

export interface AgentRoomQuestionResult extends AgentRoomDetail {
  requestId: string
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

/** A member or Agent that `@name` in room text can address. */
export interface RoomMentionCandidate {
  id: string
  name: string
}

const ROOM_MENTION_CODE_RE = /```[\s\S]*?```|```[\s\S]*$|`[^`\n]*`/gu

/** Examples and package/file references never invite a member. An ambiguous name is not a default recipient. */
function scanRoomMentions(text: string, candidates: readonly RoomMentionCandidate[]) {
  const found: Array<{ index: number; end: number; id: string }> = []
  let ambiguous: string | undefined
  const prose = text.includes('`') ? text.replace(ROOM_MENTION_CODE_RE, ' ') : text
  if (!prose.includes('@') || !candidates.length) return { found, ambiguous }
  const names = new Map<string, string | null>()
  for (const { name, id } of candidates) {
    const word = name.trim().toLowerCase()
    if (!word) continue
    names.set(word, names.has(word) && names.get(word) !== id ? null : id)
  }
  const sorted = [...names.keys()].toSorted((a, b) => b.length - a.length)
  const seen = new Set<string>()
  const lower = prose.toLowerCase()
  for (let i = 0; i < prose.length; i++) {
    if (prose[i] !== '@' || (i > 0 && /[A-Za-z0-9._+-]/u.test(prose[i - 1]!))) continue
    for (const name of sorted) {
      if (!lower.startsWith(name, i + 1)) continue
      const end = i + 1 + name.length
      const after = prose[end]
      if (after && /[\w-]$/u.test(name) && /[\w-]/u.test(after)) continue
      if (
        after === '/'
        || (after === ':' && /[A-Za-z0-9._/-]/u.test(prose[end + 1] ?? ''))
        || (after === '.' && /\w/u.test(prose[end + 1] ?? ''))
      )
        break
      const id = names.get(name)
      if (!id) ambiguous ??= prose.slice(i + 1, end)
      else if (!seen.has(id)) {
        seen.add(id)
        found.push({ index: i, end, id })
      }
      i = end - 1
      break
    }
  }
  return { found, ambiguous }
}

/** Never wake an arbitrary namesake on an Agent's handoff. Explicit plans carry the exact member ids. */
export function parseRoomMentions(text: string, candidates: readonly RoomMentionCandidate[]): string[] {
  const { found, ambiguous } = scanRoomMentions(text, candidates)
  return ambiguous ? [] : found.map(match => match.id)
}

/** A standalone address with no match must not route the message to the previous speaker.
 * Explicit recipient plans can still quote names. Ignore code, email addresses, package and file markers. */
export function unknownRoomAddress(text: string, candidates: readonly RoomMentionCandidate[]): string | undefined {
  if (!text.includes('@')) return undefined
  const prose = text.includes('`') ? text.replace(ROOM_MENTION_CODE_RE, ' ') : text
  const lower = prose.toLowerCase()
  const names = candidates.map(c => c.name.trim().toLowerCase()).filter(Boolean)
  for (const match of prose.matchAll(/(?:^|[\s（(，,。！？!?、])@([\p{L}\p{N}_-]+)/gu)) {
    const value = match[1]
    const end = match.index + match[0].length
    const start = end - value.length
    if (prose[end] === '/' || prose[end] === ':' || (prose[end] === '.' && /\w/u.test(prose[end + 1] ?? ''))) continue
    if (names.some(name => lower.startsWith(name, start) && (!/[\w-]$/u.test(name) || !/[\w-]/u.test(lower[start + name.length] ?? ''))))
      continue
    if (roomMessageMentionsUser('@' + value)) continue
    return value
  }
  return undefined
}

/** Compound technical nouns immediately following `@用户` (e.g. `@用户名`, `@用户ID`, `@用户组`) are not user mentions. */
const USER_COMPOUND_SUFFIX_RE = /^[名组表库侧端态池号群]|[A-Za-z0-9_-]/u

export function isValidUserTokenBoundary(text: string, afterIndex: number, kind: '用户' | '所有人' | '你'): boolean {
  const next = text[afterIndex]
  if (next === undefined) return true
  if (kind === '用户') {
    return !USER_COMPOUND_SUFFIX_RE.test(text.slice(afterIndex, afterIndex + 2))
  }
  if (kind === '所有人') {
    return !/[A-Za-z0-9_-]/u.test(next)
  }
  // `@你`: allow natural Chinese prose (`@你看看`, `@你确认一下`, `@你，`) while excluding `@你们`, `@你的`, `@你好` and ASCII identifiers.
  return next !== '们' && next !== '的' && next !== '好' && !/[A-Za-z0-9_-]/u.test(next)
}

/**
 * Detects whether a room message explicitly `@` addresses the human user (`@用户`, `@User`, `@所有人`, `@all`, or
 * `@你` excluding `@你们`/`@你的`/`@你好` and compound nouns like `@用户名`), ignoring code fences/spans, email
 * addresses, and longer `@AgentName` matches.
 */
export function roomMessageMentionsUser(text: string, candidates: readonly RoomMentionCandidate[] = []): boolean {
  if (!text || !text.includes('@')) return false
  const stripped = text.includes('`') ? text.replace(ROOM_MENTION_CODE_RE, ' ') : text
  if (!stripped.includes('@')) return false
  const sorted = candidates.length
    ? candidates
        .filter(item => item.name.trim().length > 0)
        .map(item => ({
          name: item.name,
          lower: item.name.toLowerCase(),
          asciiTail: /[A-Za-z0-9_-]/u.test(item.name[item.name.length - 1]!),
        }))
        .toSorted((a, b) => b.name.length - a.name.length)
    : []
  const lower = stripped.toLowerCase()

  for (let i = 0; i < stripped.length; i += 1) {
    if (stripped[i] !== '@') continue
    if (i > 0 && /[A-Za-z0-9._+-]/u.test(stripped[i - 1]!)) continue

    let matchedLen = 0
    for (const candidate of sorted) {
      if (!lower.startsWith(candidate.lower, i + 1)) continue
      const after = stripped[i + 1 + candidate.name.length]
      if (after && candidate.asciiTail && /[A-Za-z0-9_-]/u.test(after)) {
        continue
      }
      matchedLen = candidate.name.length
      break
    }
    if (matchedLen > 0) {
      i += matchedLen
      continue
    }

    if (stripped.startsWith('用户', i + 1)) {
      if (isValidUserTokenBoundary(stripped, i + 3, '用户')) return true
      continue
    }
    if (stripped.startsWith('所有人', i + 1)) {
      if (isValidUserTokenBoundary(stripped, i + 4, '所有人')) return true
      continue
    }
    if (stripped[i + 1] === '你') {
      if (isValidUserTokenBoundary(stripped, i + 2, '你')) return true
    }
    if (lower.startsWith('user', i + 1)) {
      const end = i + 5
      const after = stripped[end]
      const continues =
        after !== undefined && (/[A-Za-z0-9_-]/u.test(after) || (after === '.' && /[A-Za-z0-9]/u.test(stripped[end + 1] ?? '')))
      if (!continues) return true
    }
    if (lower.startsWith('all', i + 1)) {
      const end = i + 4
      const after = stripped[end]
      const continues =
        after !== undefined && (/[A-Za-z0-9_-]/u.test(after) || (after === '.' && /[A-Za-z0-9]/u.test(stripped[end + 1] ?? '')))
      if (!continues) return true
    }
  }
  return false
}

/** Each distinct addressee gets the person's post. Only a chosen plan can prescribe an order. */
export function resolveMentionDispatchTargets(
  text: string,
  candidates: readonly RoomMentionCandidate[],
): { mentions: string[]; targets: string[]; parallel: boolean; ambiguous?: string } {
  const { found, ambiguous } = scanRoomMentions(text, candidates)
  const mentions = found.map(m => m.id)
  if (ambiguous) return { mentions, targets: [], parallel: false, ambiguous }
  return { mentions, targets: mentions, parallel: mentions.length > 1 }
}
