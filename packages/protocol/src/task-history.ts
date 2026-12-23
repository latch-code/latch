import type { Message, TaskDetail, TokenUsage } from './sessions.ts'

/**
 * Paged history of one session (docs/STREAMING.md#分段读取历史). A reader opts in with `?history=tail` on `GET
 * /tasks/:id` and on its selected-session event stream, and `x-latch-include: detail-tail` on a write that returns the
 * detail; without it every answer stays the complete detail.
 */
export const TASK_HISTORY_QUERY = 'history'
export const TASK_HISTORY_TAIL = 'tail'
export const TASK_INCLUDE_DETAIL_TAIL = 'detail-tail'
/** Whole turns the newest page holds at most, and the size its messages stay under unless one turn alone is larger. */
export const HISTORY_TAIL_TURNS = 10
export const HISTORY_TAIL_BYTES = 1_048_576
/** The same for each earlier page read by cursor. */
export const HISTORY_PAGE_TURNS = 40
export const HISTORY_PAGE_BYTES = 2_097_152

/** What the messages before a page add to the session's own counts, computed by the Host over exactly those messages. */
export interface TaskHistoryFacts {
  /** Turns the person opened: user messages that are not steered into a running turn. */
  turns: number
  /** Tool rows of the agent itself (not subagents). */
  steps: number
  /** Subagents the agent itself started. */
  subagents: number
  /** Settled turns with a recorded working time, and that time summed. */
  timedTurns: number
  activeMs: number
  /** What the gateway counted on routed turns, summed as `addHistoryUsage` sums. */
  routed?: TokenUsage
  /** The session's first user message is among them and began a native fork. */
  nativeFork?: true
  /** A file change was recorded on one of them (`Message.outputs` with a file Git does not ignore). */
  outputs?: true
}

/**
 * Where a detail's `messages` sit in the session's whole history: `messages[0]` is message `start` of `total`. Present
 * only on paged answers; a detail without it is complete.
 */
export interface TaskHistory {
  total: number
  start: number
  /** `start > 0`: older whole turns can be read with `cursor`. */
  hasOlder: boolean
  /** Opaque, bound to the message at `start`; present while `hasOlder`. */
  cursor?: string
  /** The message at `start - 1`, so a reader can tell whether what it holds before `start` still joins on. */
  previousId?: string
  /** Counts over messages `[0, start)`. */
  earlier: TaskHistoryFacts
  /**
   * The newest Host revision at which a message before `start` may have changed in place or gone. A reader that holds
   * those rows as they were at this revision or a later one holds them as they are now; any other reader must read them
   * again. Absent from a Host that does not tell, whose earlier rows a reader can never prove current.
   */
  earlierSince?: number
}

/** `GET /tasks/:id/history?before=<cursor>`: whole turns ending right before the cursor's message. */
export interface TaskHistoryPage {
  sessionId: string
  messages: Message[]
  history: TaskHistory
  sync: { instanceId: string; revision: number }
}

/** The one rule both ends use: a message that opens a turn. */
export const opensTurn = (message: Pick<Message, 'role' | 'steered'>): boolean => message.role === 'user' && !message.steered

/** A part of a sum stays only when every summand has it, as the composer's vitals add. */
export function addHistoryUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!b) return a
  if (!a) return { ...b }
  const sum: TokenUsage = { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens }
  for (const part of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const)
    if (a[part] !== undefined && b[part] !== undefined) sum[part] = a[part] + b[part]
  return sum
}

const NO_FACTS: TaskHistoryFacts = { turns: 0, steps: 0, subagents: 0, timedTurns: 0, activeMs: 0 }
export const emptyHistoryFacts = (): TaskHistoryFacts => ({ ...NO_FACTS })

/** One message's part of the facts, with `first` telling whether it is the session's first user message. */
export function messageFacts(message: Message, first: boolean): TaskHistoryFacts {
  const facts = emptyHistoryFacts()
  if (opensTurn(message)) {
    facts.turns = 1
    const active = message.turn?.activeMs
    if (message.turn?.endedAt !== undefined && typeof active === 'number' && Number.isFinite(active) && active >= 0) {
      facts.timedTurns = 1
      facts.activeMs = active
    }
  } else if (message.subagent) facts.subagents = 1
  else if (message.role === 'tool') facts.steps = 1
  if (message.role === 'user')
    for (const model of message.turn?.routed?.models ?? []) facts.routed = addHistoryUsage(facts.routed, model.usage)
  if (first && message.role === 'user' && message.nativeFork) facts.nativeFork = true
  if (message.outputs?.some(file => !file.gitIgnored)) facts.outputs = true
  return facts
}

export function addHistoryFacts(a: TaskHistoryFacts, b: TaskHistoryFacts): TaskHistoryFacts {
  const sum: TaskHistoryFacts = {
    turns: a.turns + b.turns,
    steps: a.steps + b.steps,
    subagents: a.subagents + b.subagents,
    timedTurns: a.timedTurns + b.timedTurns,
    activeMs: a.activeMs + b.activeMs,
  }
  const routed = addHistoryUsage(a.routed, b.routed)
  if (routed) sum.routed = routed
  if (a.nativeFork || b.nativeFork) sum.nativeFork = true
  if (a.outputs || b.outputs) sum.outputs = true
  return sum
}

/** A detail that holds only part of its history: older whole turns are still to be read. */
export const holdsOlder = (detail: Pick<TaskDetail, 'history'> | null | undefined): boolean => detail?.history?.hasOlder === true

/** The facts of the messages a detail does not hold, or none for a complete detail. */
export const earlierFacts = (detail: Pick<TaskDetail, 'history'> | null | undefined): TaskHistoryFacts =>
  detail?.history?.earlier ?? NO_FACTS

/** Whether the session's first user message began a native fork, read from the messages held or the Host's facts. */
export function firstUserForked(detail: Pick<TaskDetail, 'messages' | 'history'>): boolean {
  if (detail.history?.earlier.turns || detail.history?.earlier.nativeFork) return detail.history.earlier.nativeFork === true
  return detail.messages.find(message => message.role === 'user')?.nativeFork === true
}
