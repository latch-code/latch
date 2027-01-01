import type { ProjectProofConfirmation } from './project-proofs.ts'
import type { TaskDetail } from './sessions.ts'
import type { ReviewNoteCounts } from './review-notes.ts'
import type { BoardGroup, BoardPriority, BoardReason } from './board.ts'
import type { FileMention } from './file-refs.ts'
import type { ModelRef } from './settings.ts'
import type { WorkItemOrigin } from './work-proposals.ts'

/**
 * Where the Host puts a 待办 on the board, from its sessions and addressed posts (docs/ARCHITECTURE.md#待办).
 * `settled`: every session ended and the person has not marked it done.
 */
export interface WorkItemPlace {
  group: 'todo' | BoardGroup
  reason?: BoardReason | 'settled'
  /** When an addressed post is the reason for attention, open that post in the discussion. */
  postId?: string
}

/** A reviewed excerpt from a discussion. The link itself is private, even if the room is later removed. */
export interface WorkItemRoomSource {
  roomId: string
  messageId: string
}

/** A 待办 as the snapshot lists it: everything but its prompt, which `GET /work/items/:id` and every write answer carry. */
export interface WorkItemSummary {
  roomSource?: WorkItemRoomSource
  /** `itm_` and 22 base64url characters. */
  id: string
  /** 1–120 code points, one line. */
  title: string
  /** The prompt is not empty: its first message when it starts. */
  hasPrompt?: true
  /** Suggestions for 开始; the start dialog shows them and the person may change them. A saved project, or `default`. */
  projectId?: string
  harnessId?: string
  model?: ModelRef
  /** `new`: start in a new worktree of the project; `project`: in the project's folder. */
  worktree?: 'new' | 'project'
  /** As for sessions: `normalizeBoardTags`, filters only. */
  tags?: string[]
  /** Set by a person only; absent is 中. */
  priority?: BoardPriority
  /** One line on the card (`CARD_NOTE_CHARS`): display only, never sent to a session or an agent. */
  note?: string
  /** An agent proposed it and a person accepted it: the proposing session, and whether its turn read outside content. */
  from?: WorkItemOrigin
  /** An authorized dispatch, distinct from a proposed task. Only present to readers of the source. */
  dispatchedFrom?: { sessionId: string; handoffId: string }
  /** Only the members started by the project's coordinator. Contains no source or personal identity. */
  dispatchedSessionIds?: string[]
  /** At most 16, in the order they joined. Code sessions only. */
  sessionIds: string[]
  /** Readable with the full data scope only: a session of it is or was private. Never cleared. */
  private?: true
  /** The person marked it done. */
  closedAt?: string
  /** Explicit human acceptance of a checked set of session runs. */
  reviewed?: { at: string; count: number }
  createdAt: string
  updatedAt: string
  /** Grows with every change, membership included; `PATCH` and `DELETE` name the one they were made on. */
  revision: number
  /** Derived by the Host each time it is read, never stored. */
  board: WorkItemPlace
  /** Grows with every change of its thread (a post, a delivery settled); absent while it has none. Clients read it again. */
  threadRevision?: number
}

export interface WorkItem extends WorkItemSummary {
  /** 0–16,000 characters, as a session's first message. Read-only once it has a session. */
  prompt: string
}

export const WORK_ITEM_LIMITS = {
  items: 2000,
  sessions: 16,
  titleChars: 120,
  promptChars: 16_000,
} as const

/** `POST /link/api/work/items`: a 待办 that has not started. */
export interface WorkItemCreateInput {
  /** Full data only. Makes the new task permanently private. Does not start a session. */
  roomSource?: WorkItemRoomSource
  /** 8–128 of `A–Z a–z 0–9 _ -`; a retry with the same body gets the same 待办. */
  requestId: string
  title: string
  prompt?: string
  projectId?: string
  harnessId?: string
  model?: ModelRef
  worktree?: 'new' | 'project'
  tags?: string[]
  priority?: BoardPriority
}

/** Creation and receipt-only lookup acknowledge this device's request and return the current item. */
export interface WorkItemCreateAnswer extends WorkItemAnswer {
  requestId: string
}

/** `PATCH /link/api/work/items/:id`; null clears a suggestion. `prompt` only while it has no session. */
export interface WorkItemPatchInput {
  baseRevision: number
  title?: string
  prompt?: string
  projectId?: string | null
  harnessId?: string | null
  model?: ModelRef | null
  worktree?: 'new' | 'project' | null
  tags?: string[] | null
  /** `mid` is the default: the field goes. */
  priority?: BoardPriority | 'mid'
  /** null or empty removes it. */
  note?: string | null
  /** 完成 (true) or 重新打开 (false). */
  closed?: boolean
}

/** `POST /link/api/work/items/:id/review` binds the human decision to the results visible in the preview. */
export interface WorkItemReviewInput {
  proof?: ProjectProofConfirmation
  requestId: string
  baseRevision: number
  threadRevision: number
  projectId: string
  /** Only a session that still has line feedback carries the revision visible to the person. */
  sources: Array<{ sessionId: string; runId: string; updatedAt: string; notesRevision?: number }>
}
export interface WorkItemReviewReceipt {
  requestId: string
  itemId: string
  at: string
}

/** `DELETE /link/api/work/items/:id`: the record only; its sessions stay. */
export interface WorkItemDeleteInput {
  baseRevision: number
}

/**
 * `POST /link/api/work/items/:id/start`: the choices of `POST /tasks`, without `customAgentId`, `forkOf`, `appDraft` or
 * `via`. Absent `prompt`, `workspaceId`, `harnessId`, `model` and `worktree` are taken from the 待办.
 */
export interface WorkItemStartInput {
  /** A UUID, as for `POST /tasks`; a retry with the same body gets the same session. */
  requestId: string
  /** The revision the person saw when pressing 开始; another is 409 `item-changed`, and nothing starts. */
  baseRevision: number
  prompt?: string
  harnessId?: string
  workspaceId?: string
  mode?: 'chat' | 'agent'
  model?: ModelRef
  ownModel?: true
  /** False explicitly chooses the project folder even when the item suggests a new worktree. */
  worktree?:
    | boolean
    | { from: 'head' }
    | { from: 'commit'; ref: string }
    | { from: 'branch'; branch: string }
    | { from: 'reuse'; name: string }
  config?: Array<{ configId: string; value: string }>
  fileRefs?: FileMention[]
  attachmentIds?: string[]
}

/** `POST /link/api/work/items/:id/sessions`: an existing session joins. */
export interface WorkItemSessionInput {
  sessionId: string
}

/** Every write but delete answers with the 待办 as it now stands. */
export interface WorkItemAnswer {
  item: WorkItem
}

export const WORK_THREAD_LIMITS = {
  posts: 500,
  postChars: 4000,
  /** What a delivered post's answer shows of the reply, and what an increment quotes of each part. */
  replyChars: 2000,
  /** All the quoted parts of one delivery together. */
  quotedChars: 8000,
} as const

/** Who a post is for: one session of the 待办, or one of 我的 Agent (`general` for a kept 通用) in its one chat. */
export type WorkPostTarget = { sessionId: string } | { customAgentId: string }

/**
 * A delivered post: `sending` while the Host has not heard back; `sent` once the session holds it; `unknown` when that
 * could not be told (重试 sends the same request, and is never delivered twice); `failed` when it certainly was not.
 */
export interface WorkPostDelivery {
  /** The session it went to, while available to this device. For an Agent, its chat at the time. */
  sessionId?: string
  state: 'sending' | 'sent' | 'unknown' | 'failed'
  /** Why it failed or is unknown, in the Host's words; never the text. */
  reason?: string
  code?: string
}

/** The session's answer to a delivered post: that turn's reply, cut to `replyChars`. Read from the session, never stored. */
export interface WorkPostReply {
  messageId: string
  text: string
  /** The reply goes on beyond `text`. */
  more?: true
  /** The turn is still running: `text` may grow. */
  live?: true
}

/** The input held by the delivery's original session, identified by the Host from the recorded request. */
export interface WorkPostTurn {
  sessionId: string
  userMessageId: string
  runId?: string
}

export interface WorkPostAttention {
  reason: BoardReason
  /** Pending question or approval ID, when the Host can link a decision to this run. */
  decisionId?: string
}

/** GET /work/items/:id/posts/:postId/reply returns a bounded portion of one assistant message in this turn. */
export interface WorkPostReplyAnswer {
  turn: WorkPostTurn
  messageId: string
  text: string
  /** Pass this with the same messageId to continue reading this reply. Offsets count Unicode code points. */
  nextOffset?: number
}

/** The source Host's receipt of an explicit delivery to a paired work computer. Results stay on that computer. */
export interface WorkPostRemote {
  /** The source shortcut and the exact destination the person chose. */
  customAgentId: string
  hostId: string
  agentId: string
  /** The destination enrollment that can look up or retry this request. */
  deviceId?: string
  revision: number
  status: 'prepared' | 'offline' | 'unknown' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  mentionId?: string
  sessionId?: string
  messageId?: string
}

/** One post of a 待办's thread: only a person writes one. A reply is shown under it, never copied into the thread. */
export interface WorkPost {
  /** `pst_` and 22 base64url characters. */
  id: string
  at: string
  /** 1–4,000 characters, as the person wrote them. */
  text: string
  target?: WorkPostTarget
  remote?: WorkPostRemote
  delivery?: WorkPostDelivery
  turn?: WorkPostTurn
  reply?: WorkPostReply
  attention?: WorkPostAttention
  /** Only on the reading device's own posts: the request that made it, so 重试 can send it again. */
  requestId?: string
}

/** `GET /link/api/work/items/:id/posts`: oldest first. */
export interface WorkThreadAnswer {
  posts: WorkPost[]
  revision: number
  /** The next page of older posts, exclusive. Omitted when there is no older page. */
  before?: string
}

/**
 * `POST /link/api/work/items/:id/posts`: one post, delivered to `target` when it names one. A retry with the same
 * `requestId` and body answers the same post and delivers it at most once.
 */
export interface WorkPostInput {
  /** 8–128 of `A–Z a–z 0–9 _ -`. */
  requestId: string
  text: string
  target?: WorkPostTarget
}

export interface WorkPostAnswer {
  post: WorkPost
}

/**
 * `POST /work/items/:id/start` answers 201 once the session exists. `outside`: it started but could not join (the 待办
 * filled up or was deleted meanwhile); it stands on its own, and `item` is absent when the 待办 is gone.
 */
export interface WorkItemStartAnswer {
  sessionId: string
  item?: WorkItem
  outside?: 'item-full' | 'item-gone'
}

/** Pending drafts, sent feedback, and an Agent's own claim all still require the person's attention. */
export function outstandingReviewNotes(notes?: ReviewNoteCounts) {
  return notes ? notes.pending + notes.sent + notes.claimed : 0
}

/** The row that opened the turn owns its ID. Never reuse an older reply when the latest run produced no final answer. */
export function reviewedReply(detail: Pick<TaskDetail, 'summary' | 'messages'>) {
  const { summary, messages } = detail
  if (summary.status !== 'idle' || summary.runOutcome !== 'completed' || !summary.runId) return undefined
  // `opensTurn` written out: this file may only import types (types.ts).
  const start = messages.findLastIndex(m => m.ownTurn !== undefined || (m.role === 'user' && !m.steered))
  const request = messages[start]
  if (!request || (request.turnId !== summary.runId && !(summary.mode === 'chat' && !request.turnId))) return undefined
  const latest = messages.slice(start + 1)
  if (request.outputsPending || latest.some(m => m.outputsPending || m.state === 'running')) return undefined
  return latest.findLast(
    m =>
      m.role === 'assistant'
      && !!m.text.trim()
      && (!m.state || m.state === 'completed')
      && m.codexPhase !== 'commentary'
      && m.codexPhase !== 'partial_answer'
      && m.codexPhase !== 'unconfirmed'
      && m.codexPhase !== 'unknown',
  )
}
