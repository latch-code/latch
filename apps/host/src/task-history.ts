import { createHash } from 'node:crypto'
import {
  HISTORY_PAGE_BYTES,
  HISTORY_PAGE_TURNS,
  HISTORY_TAIL_BYTES,
  HISTORY_TAIL_TURNS,
  addHistoryFacts,
  emptyHistoryFacts,
  messageFacts,
  opensTurn,
} from '@latch-code/protocol'
import type { Message, TaskDetail, TaskHistory, TaskHistoryFacts, TaskHistoryPage } from '@latch-code/protocol'
import { timedSync } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import { frozenJson, isDeepFrozen } from './task-content.ts'

/**
 * Paged reading of a session's history (docs/STREAMING.md#分段读取历史). Pages are whole turns: a page never starts
 * inside a turn, so the newest turn is kept whole even when it alone is larger than the page's size.
 */

const CURSOR = /^(0|[1-9]\d{0,9})\.([A-Za-z0-9_-]{16})$/
const SIZES = new WeakMap<Message, number>()

function messageBytes(message: Message): number {
  const known = SIZES.get(message)
  if (known !== undefined) return known
  const frozen = frozenJson(message)
  const size = Buffer.byteLength(frozen ?? JSON.stringify(message) ?? 'null') + 1
  if (frozen !== undefined) SIZES.set(message, size)
  return size
}

const idHash = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 16)

/** The cursor of the page that starts at `index`: bound to that message, so a changed history is noticed. */
export function historyCursor(messages: readonly Message[], index: number): string {
  return `${index}.${idHash(messages[index].id)}`
}

/** The index a cursor names, checked against the history as it is now. */
export function historyCursorIndex(messages: readonly Message[], cursor: string | null): number {
  const parsed = cursor === null ? null : CURSOR.exec(cursor)
  if (!parsed) throw new AppError(400, 'history-cursor-invalid', '历史位置无效。')
  const index = Number(parsed[1])
  const message = messages[index]
  if (index <= 0 || !message || idHash(message.id) !== parsed[2])
    throw new AppError(409, 'history-cursor-stale', '会话的历史已经变化，请重新读取。')
  return index
}

/** The starts of up to `turns` whole turns ending right before `end`, newest first; 0 closes the list when reached. */
function turnStarts(messages: readonly Message[], end: number, turns: number): number[] {
  const starts: number[] = []
  for (let index = end - 1; index >= 0 && starts.length < turns; index--) if (opensTurn(messages[index])) starts.push(index)
  // Rows before the first turn belong to the oldest page, never to a page of their own unless nothing else is left.
  if (starts.length < turns && starts.at(-1) !== 0 && end > 0) starts.push(0)
  else if (starts.length === turns && starts.at(-1) !== 0) {
    let opener = false
    for (let index = starts.at(-1)! - 1; index >= 0 && !opener; index--) opener = opensTurn(messages[index]!)
    // Only rows that lead the first turn are left: they come with this page rather than as a page alone.
    if (!opener) starts[starts.length - 1] = 0
  }
  return starts
}

/** Facts over `messages[0, end)`, carried on from `from` (the facts before `index`, and whether a user message was). */
function factsFrom(
  messages: readonly Message[],
  end: number,
  from: { index: number; facts: TaskHistoryFacts; user: boolean },
  checkpoints?: Checkpoint[],
): TaskHistoryFacts {
  let { facts, user } = from
  for (let index = from.index; index < end; index++) {
    const message = messages[index]!
    facts = addHistoryFacts(facts, messageFacts(message, !user && message.role === 'user'))
    if (message.role === 'user') user = true
    if (checkpoints && (index + 1) % CHECKPOINT_EVERY === 0 && checkpoints.length === (index + 1) / CHECKPOINT_EVERY - 1)
      checkpoints.push({ facts, user })
  }
  return facts
}

/** Facts over `messages[0, end)`. */
export function historyFacts(messages: readonly Message[], end: number): TaskHistoryFacts {
  return factsFrom(messages, end, { index: 0, facts: emptyHistoryFacts(), user: false })
}

/** The facts over the first `k * CHECKPOINT_EVERY` rows of a session, kept while those rows stay as they were. */
interface Checkpoint {
  facts: TaskHistoryFacts
  user: boolean
}
const CHECKPOINT_EVERY = 64

/**
 * What the Host last saw of a session's rows, and where they changed since: each entry is a revision and the lowest
 * index that changed or went at it. An entry dominated by a later one (no newer, at no lower index) is dropped, so the
 * list grows in revision and index alike. `floor` stands for every revision before the session was first seen here.
 */
interface Rewrites {
  /** The previous order, independent of mutable arrays returned by drivers. */
  rows: readonly Message[]
  floor: number
  entries: Array<{ revision: number; index: number }>
  /** `checkpoints[k]` covers rows `[0, (k + 1) * CHECKPOINT_EVERY)` of `messages`, so a page's facts never recount from row 0. */
  checkpoints: Checkpoint[]
}
const REWRITES = new Map<string, Rewrites>()
const REWRITE_SESSIONS = 256
const REWRITE_ENTRIES = 64

/** Revisions restart with the Host: what an earlier one in this process saw would call every row of this one's changed. */
export function forgetObservedHistory(): void {
  REWRITES.clear()
}

function snapshotRows(messages: readonly Message[]): readonly Message[] {
  return isDeepFrozen(messages) ? messages : messages.slice()
}

/**
 * Records `messages`, the session's rows as the Host holds them at `revision` (the current one, never older than the
 * content), against what it last saw. Rows are frozen and shared while unchanged, so a row that is not the same frozen
 * object is a changed one. Changes the Host did not see are stamped when next seen: later than they were, never earlier.
 */
export function observeHistory(sessionId: string, messages: readonly Message[], revision: number): Rewrites {
  let seen = REWRITES.get(sessionId)
  if (seen) REWRITES.delete(sessionId)
  if (!seen) seen = { rows: snapshotRows(messages), floor: revision, entries: [], checkpoints: [] }
  else {
    // Compared row by row even for the same array, unless it and every row in it are frozen: a row that is not may have
    // changed inside it.
    const before = seen.rows
    const shared = Math.min(before.length, messages.length)
    let index = before === messages ? shared : 0
    while (index < shared && before[index] === messages[index] && isDeepFrozen(messages[index])) index++
    // Only appended rows (or none changed) leave every earlier row as it was.
    // Facts carried over rows that changed are counted again; those over rows still the same are kept.
    seen.checkpoints.length = Math.min(seen.checkpoints.length, Math.floor(index / CHECKPOINT_EVERY))
    if (index < before.length) {
      const entries = seen.entries
      const at = Math.max(revision, entries.at(-1)?.revision ?? revision)
      while (entries.length && entries.at(-1)!.index >= index) entries.pop()
      entries.push({ revision: at, index })
      if (entries.length > REWRITE_ENTRIES) {
        // The two oldest become one that covers both: as new as the newer, from the lower index.
        const [first, second] = entries.splice(0, 2) as [{ revision: number; index: number }, { revision: number; index: number }]
        entries.unshift({ revision: second.revision, index: first.index })
      }
    }
    if (index < before.length || index < messages.length) seen.rows = snapshotRows(messages)
  }
  REWRITES.set(sessionId, seen)
  while (REWRITES.size > REWRITE_SESSIONS) REWRITES.delete(REWRITES.keys().next().value!)
  return seen
}

/** The newest revision at which a row before `start` may have changed, as `TaskHistory.earlierSince` tells it. */
function earlierSince(seen: Rewrites, start: number): number {
  let since = seen.floor
  for (const entry of seen.entries) if (entry.index < start) since = Math.max(since, entry.revision)
  return since
}

/**
 * Facts over `messages[0, end)`: from the session's kept checkpoints when `messages` are the rows the Host last saw of it
 * (`observeHistory`), so reading every page of a long session counts each row once, not once per page.
 */
function earlierFacts(messages: readonly Message[], end: number, seen: Rewrites | undefined): TaskHistoryFacts {
  if (!seen) return historyFacts(messages, end)
  const { checkpoints } = seen
  const k = Math.min(checkpoints.length, Math.floor(end / CHECKPOINT_EVERY))
  const kept = k > 0 ? checkpoints[k - 1]! : undefined
  return factsFrom(
    messages,
    end,
    kept ? { index: k * CHECKPOINT_EVERY, ...kept } : { index: 0, facts: emptyHistoryFacts(), user: false },
    k === checkpoints.length ? checkpoints : undefined,
  )
}

function describe(messages: readonly Message[], start: number, seen?: Rewrites): TaskHistory {
  return {
    total: messages.length,
    start,
    hasOlder: start > 0,
    ...(start > 0 ? { cursor: historyCursor(messages, start), previousId: messages[start - 1].id } : {}),
    // As on HTTP, the counts come from source rows. A different projection can change the page boundary but
    // leaves these facts intact, so it can reuse the same checkpoints.
    earlier: earlierFacts(seen?.rows ?? messages, start, seen),
    ...(seen ? { earlierSince: earlierSince(seen, start) } : {}),
  }
}

/** How a read tells the Host's current revision, so it can stamp changes to the rows it reads (`observeHistory`). */
export interface HistoryWatch {
  revision: number
  /** The session's rows as the Host holds them, when `detail` is already a reader's projection of them. */
  messages?: readonly Message[]
}

/**
 * The shown messages `[from, end)` of whole turns, walking backwards from the newest turn and stopping as soon as
 * adding an older turn would exceed `limit`. The newest turn is always kept whole.
 */
function fitted(
  shown: readonly Message[],
  from: number,
  starts: readonly number[],
  limit: number,
): { start: number; messages: readonly Message[] } {
  if (starts.length === 0) return { start: from, messages: shown }
  const end = from + shown.length
  let size = 0
  let start = starts[0]!
  for (let turn = 0; turn < starts.length; turn++) {
    const turnStart = starts[turn]!
    const turnEnd = turn === 0 ? end : starts[turn - 1]!
    let turnSize = 0
    for (let index = turnStart; index < turnEnd; index++) turnSize += messageBytes(shown[index - from]!)
    if (turn > 0 && size + turnSize > limit) break
    size += turnSize
    start = turnStart
  }
  return { start, messages: start === from ? shown : shown.slice(start - from) }
}

/**
 * Projects and sizes whole turns backwards from `end` (`starts` newest first), stopping as soon as the next older turn
 * would push the page over `limit` so heavy turns outside `limit` are neither projected nor serialized.
 */
function fittedTurns(
  all: readonly Message[],
  end: number,
  starts: readonly number[],
  limit: number,
  projectMessages: (slice: Message[]) => readonly Message[],
): { start: number; messages: Message[] } {
  if (starts.length === 0) return { start: end, messages: [] }
  const segments: Array<readonly Message[]> = []
  let size = 0
  let start = starts[0]!
  for (let turn = 0; turn < starts.length; turn++) {
    const turnStart = starts[turn]!
    const turnEnd = turn === 0 ? end : starts[turn - 1]!
    const projected = projectMessages(all.slice(turnStart, turnEnd))
    let turnSize = 0
    for (const message of projected) turnSize += messageBytes(message)
    if (turn > 0 && size + turnSize > limit) break
    size += turnSize
    start = turnStart
    segments.push(projected)
  }
  if (segments.length === 1) return { start, messages: segments[0]! as Message[] }
  const messages: Message[] = []
  for (let index = segments.length - 1; index >= 0; index--) {
    for (const message of segments[index]!) messages.push(message)
  }
  return { start, messages }
}

/**
 * The newest whole turns of an already-authorized detail, projected by `project` (the caller's data scope), with the
 * history descriptor. Everything but `messages` is the full detail's.
 */
export function historyTail(detail: TaskDetail, project: (detail: TaskDetail) => TaskDetail, watch?: HistoryWatch): TaskDetail {
  const all = detail.messages
  const seen =
    watch && timedSync('history.rewrites', () => observeHistory(detail.summary.id, watch.messages ?? all, watch.revision), all.length)
  const starts = turnStarts(all, all.length, HISTORY_TAIL_TURNS)
  const from = starts.at(-1) ?? 0
  if (from === 0 && isDeepFrozen(all)) {
    const shown = project(detail)
    const { start, messages } = fitted(shown.messages, 0, starts, HISTORY_TAIL_BYTES)
    const { sync: _sync, ...rest } = shown
    return { ...rest, messages: messages as Message[], history: describe(all, start, seen) }
  }
  const base = project(all.length === 0 ? detail : { ...detail, messages: [] })
  const { start, messages } = fittedTurns(
    all,
    all.length,
    starts,
    HISTORY_TAIL_BYTES,
    slice => project({ ...detail, messages: slice, approvals: [] }).messages,
  )
  const { sync: _sync, ...rest } = base
  return { ...rest, messages, history: describe(all, start, seen) }
}

/** The whole turns ending right before `cursor`'s message, as `project` shows them. */
export function historyPage(
  detail: TaskDetail,
  project: (detail: TaskDetail) => TaskDetail,
  cursor: string | null,
  sync: { instanceId: string; revision: number },
  watch?: HistoryWatch,
): TaskHistoryPage {
  const all = detail.messages
  const seen =
    watch && timedSync('history.rewrites', () => observeHistory(detail.summary.id, watch.messages ?? all, watch.revision), all.length)
  const end = historyCursorIndex(all, cursor)
  const starts = turnStarts(all, end, HISTORY_PAGE_TURNS)
  // Only the rows that fit this page are projected; the rest of the detail is the newest page's concern.
  const { start, messages } = fittedTurns(
    all,
    end,
    starts,
    HISTORY_PAGE_BYTES,
    slice => project({ summary: detail.summary, messages: slice, approvals: [], liveText: '', cursor: detail.cursor }).messages,
  )
  return { sessionId: detail.summary.id, messages, history: describe(all, start, seen), sync }
}
