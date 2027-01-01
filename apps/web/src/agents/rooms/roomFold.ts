import { ROOM_EMPTY_REPLY_TEXT, ROOM_NO_REPLY_TEXT, type AgentRoomMessage } from '@latch-code/protocol'
import {
  formatRoomTimeDivider,
  isGroupedRoomContinuation,
  isRoomMessageSettled,
  roomMessageKey,
  shouldShowRoomTimeDivider,
  type RoomTimelineBlock,
} from './roomsModel.ts'

/** The messages of one round that a later one took over. They share one row, which stands where the first of them was. */
export interface RoomFold {
  /** The person message the round began with, or `head` on a page that starts inside one. */
  round: string
  messages: string[]
  /** The folded messages that were not stopped; `agents` and `files` are about these too. */
  steps: number
  agents: string[]
  files: number
}

export interface RoomFoldPlan {
  folds: RoomFold[]
  /** Stop lines whose next step has begun since. */
  hidden: string[]
}

const statusOf = (message: AgentRoomMessage) => message.remote?.status ?? message.status ?? 'completed'

function answers(message: AgentRoomMessage): boolean {
  if (statusOf(message) !== 'completed') return false
  const text = message.text.trim()
  return (
    (text !== '' && text !== ROOM_NO_REPLY_TEXT && text !== ROOM_EMPTY_REPLY_TEXT)
    || message.hasUi === true
    || (message.delivery?.files ?? 0) > 0
  )
}

/** What each round folds and which stop lines are over. `packages/testkit/vectors/room-fold-v1.json` holds the rule. */
export function planRoomFolds(messages: readonly AgentRoomMessage[]): RoomFoldPlan {
  // Members started by the same message, at the same distance, answer together. A turn without a trigger stands alone.
  const batchOf = new Map<string, string>()
  for (const { id, author, triggerMessageId, relayDepth } of messages) {
    if (author.kind === 'agent') batchOf.set(id, triggerMessageId ? `${triggerMessageId}:${relayDepth ?? 0}` : id)
  }

  const folds: RoomFold[] = []
  const hidden: string[] = []
  // About everything later on the page, for the stop lines.
  const begunBy = new Set<string>()
  const begunBatches = new Set<string>()
  // About the rest of this round only.
  let triedAgain = new Set<string>()
  let takenOver = new Set<string>()
  let taken: number[] = []
  let silent: number[] = []

  const closeRound = (round: string) => {
    if (taken.length > 0) {
      const fold: RoomFold = { round, messages: [], steps: 0, agents: [], files: 0 }
      for (const index of [...taken, ...silent].sort((a, b) => a - b)) {
        const message = messages[index]!
        if (message.author.kind !== 'agent') continue
        fold.messages.push(message.id)
        if (statusOf(message) === 'cancelled') continue
        fold.steps += 1
        fold.files += message.delivery?.files ?? 0
        if (!fold.agents.includes(message.author.agentId)) fold.agents.push(message.author.agentId)
      }
      folds.push(fold)
    }
    triedAgain = new Set()
    takenOver = new Set()
    taken = []
    silent = []
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    const { id, author, triggerMessageId } = message
    if (author.kind === 'person') {
      if (message.plan?.mode !== 'decision') closeRound(id)
      continue
    }
    const triggerBatch = triggerMessageId ? batchOf.get(triggerMessageId) : undefined
    if (author.kind === 'system') {
      const begun = triggerMessageId && (begunBy.has(triggerMessageId) || (triggerBatch && begunBatches.has(triggerBatch)))
      if (message.letter === 'handoff' && begun) hidden.push(id)
      continue
    }
    const cancelled = statusOf(message) === 'cancelled'
    if (triggerMessageId && !cancelled) {
      begunBy.add(triggerMessageId)
      if (triggerBatch) begunBatches.add(triggerBatch)
    }
    if (!isRoomMessageSettled(message)) continue
    const batch = batchOf.get(id)!
    const attempt = `${author.agentId}:${batch}`
    const step = triedAgain.has(attempt) || takenOver.has(batch)
    const answered = answers(message)
    if (step) taken.push(i)
    else if (!answered && statusOf(message) === 'completed') silent.push(i)
    if (!cancelled) triedAgain.add(attempt)
    if (triggerBatch && (step || answered)) takenOver.add(triggerBatch)
  }
  closeRound('head')
  return { folds: folds.reverse(), hidden: hidden.reverse() }
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, i) => value === b[i])

/** `next`, with the parts that did not change as they were, so streamed text neither rebuilds the list nor redraws a row. */
export function reuseRoomFolds(previous: RoomFoldPlan | undefined, next: RoomFoldPlan): RoomFoldPlan {
  if (!previous) return next
  const folds = next.folds.map(fold => {
    const old = previous.folds.find(({ round }) => round === fold.round)
    const same = old && old.steps === fold.steps && old.files === fold.files && sameList(old.messages, fold.messages)
    return same ? old : fold
  })
  const unchanged =
    folds.length === previous.folds.length && folds.every((fold, i) => fold === previous.folds[i]) && sameList(previous.hidden, next.hidden)
  return unchanged ? previous : { folds, hidden: next.hidden }
}

export const roomFoldKey = (fold: RoomFold) => `fold:${fold.round}`

/**
 * One thing on screen. `key` is its identity: a message keeps it whether its round is folded, open or not folded yet.
 * `step` marks a folded message shown at its own place because the reader opened its round.
 */
export type RoomRow =
  | { kind: 'message'; key: string; message: AgentRoomMessage; index: number; grouped: boolean; divider: string | undefined; step: boolean }
  | { kind: 'dispatch'; key: string; messages: ReadonlyArray<{ message: AgentRoomMessage; index: number }>; step: boolean }
  | { kind: 'fold'; key: string; fold: RoomFold; open: boolean }

export interface RoomRows {
  rows: RoomRow[]
  /** Which fold a row left out is in, by its key. For a message that is its ID. */
  leftOut: ReadonlyMap<string, RoomFold>
}

/**
 * The flat list on screen. Speaker groups and time dividers follow what is in it, and a fold row ends a group.
 *
 * `opened` holds message IDs, not round IDs: a round's own ID changes when an older page brings the message it began
 * with, or when that message leaves the page.
 */
export function roomRows(blocks: readonly RoomTimelineBlock[], plan: RoomFoldPlan, opened: ReadonlySet<string>): RoomRows {
  const foldOf = new Map<string, RoomFold>()
  for (const fold of plan.folds) for (const id of fold.messages) foldOf.set(id, fold)
  const openFolds = new Set(opened.size > 0 ? plan.folds.filter(fold => fold.messages.some(id => opened.has(id))) : [])
  const hidden = new Set(plan.hidden)
  const placed = new Set<RoomFold>()
  const leftOut = new Map<string, RoomFold>()
  const rows: RoomRow[] = []
  let previous: AgentRoomMessage | undefined
  for (const block of blocks) {
    if (block.kind === 'message' && hidden.has(block.message.id)) continue
    const key = block.kind === 'dispatch' ? `dispatch:${block.groupId}` : roomMessageKey(block.message)
    const fold =
      block.kind === 'message'
        ? foldOf.get(block.message.id)
        : block.messages.every(({ message }) => foldOf.has(message.id))
          ? foldOf.get(block.messages[0]!.message.id)
          : undefined
    if (fold) {
      const open = openFolds.has(fold)
      if (!placed.has(fold)) {
        placed.add(fold)
        rows.push({ kind: 'fold', key: roomFoldKey(fold), fold, open })
        previous = undefined
      }
      if (!open) {
        leftOut.set(key, fold)
        if (block.kind === 'dispatch') for (const { message } of block.messages) leftOut.set(message.id, fold)
        continue
      }
    }
    if (block.kind === 'dispatch') {
      rows.push({ kind: 'dispatch', key, messages: block.messages, step: fold !== undefined })
      previous = undefined
      continue
    }
    const { message, index } = block
    const divider =
      message.author.kind !== 'system' && shouldShowRoomTimeDivider(previous?.at, message.at)
        ? formatRoomTimeDivider(message.at) || undefined
        : undefined
    rows.push({
      kind: 'message',
      key,
      message,
      index,
      grouped: !divider && isGroupedRoomContinuation(previous, message),
      divider,
      step: fold !== undefined,
    })
    previous = message.author.kind === 'system' ? undefined : message
  }
  return { rows, leftOut }
}
