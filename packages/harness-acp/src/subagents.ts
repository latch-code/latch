import { randomUUID } from 'node:crypto'
import { sha256Hex } from '@latch-code/core/node-kit'
import { z } from 'zod'
import type { Message, Subagent } from '@latch-code/protocol'
import { append, appendOutput, blockText, clip, mergeTool, settleToolMessage, TOOL_TEXT_LIMIT, type ToolState } from './mapping.ts'
import { contentBlock, sessionReference, type SessionMessage, type ToolFields } from './protocol.ts'
import { editableRow, editableSubagent, type RowDraft, type StoredRow, type SubagentDraft } from './rows.ts'

/** How deeply to nest rows in the transcript. */
export const MAX_DEPTH = 4
/** Calls with no step one subagent keeps; past this the oldest that settled is forgotten, else the oldest not asked about. */
const MAX_LOOSE = 200
/** Messages between sessions one subagent's process keeps to patch; past this the oldest is forgotten, its step kept. */
const MAX_MESSAGES = 200

const longText = z.string().transform(text => text.slice(0, 64 * 1024))
/**
 * `subagent_update` on the session that owns the child (ACP subagents RFD). Each field is a patch: absent leaves it,
 * `null` clears it. Only `sessionId` is required.
 */
export const subagentUpdate = z.object({
  sessionId: z.string().min(1).max(512),
  /** The parent's call that started it, where a dialect knows it. */
  toolCallId: z.string().min(1).max(512).optional().catch(undefined),
  title: z.string().nullish(),
  description: z.string().nullish(),
  role: z.string().nullish(),
  model: z.string().nullish(),
  workspaceMode: z.enum(['inherit', 'branch', 'share', 'worktree']).nullish().catch(undefined),
  observability: z.enum(['streamed', 'envelope']).optional().catch(undefined),
  async: z.boolean().optional().catch(undefined),
  prompt: longText.nullish().catch(undefined),
  result: longText.nullish().catch(undefined),
  error: longText.nullish().catch(undefined),
  continuationOf: z.string().max(512).nullish().catch(undefined),
  /** Sent by the Codex wire only; never copied as a public parent or member ID. */
  team: z
    .object({
      rootThreadId: z.string().min(1).max(512),
      parentTurnId: z.string().min(1).max(512).optional(),
      childTurnId: z.string().min(1).max(512).optional(),
      result: z
        .string()
        .max(64 * 1024)
        .optional(),
      failure: z
        .string()
        .max(64 * 1024)
        .optional(),
      recovered: z.literal(true).optional(),
    })
    .optional(),
  state: z
    .object({ state: z.string().max(64), stopReason: z.string().max(64).nullish(), error: z.unknown().optional() })
    .nullish()
    .catch(undefined),
  /** Replaced as a whole: absent leaves it, `null` or an object without `cancel` takes back what it allowed. */
  capabilities: z
    .object({ cancel: z.object({}).passthrough().nullish().catch(null) })
    .nullish()
    .catch(null),
})
export type SubagentUpdate = z.infer<typeof subagentUpdate>

/** A subagent announced on a live process: where its row is, and its tool calls while that process runs. */
export interface Child {
  acpSessionId: string
  taskId: string
  /** The child that started this one; absent when the session's own agent did. */
  parent?: Child
  /** Its row in the transcript, once placed. */
  messageId?: string
  /** Cached position among siblings, checked against messageId before use. */
  rowIndex?: number
  /** Parent `toolCallId` when a delegation tool on the parent session created or matched this child. */
  parentCallId?: string
  /** Suffix expected on the child's session ID (`${acpSessionId}${expectedChildSuffix}`), e.g. `/subagent/${toolCallId}`. */
  expectedChildSuffix?: string
  /** Native child conversation/session ID (e.g. Antigravity UUID), when learned from tool output or local store. */
  nativeSessionId?: string
  /** Spawned to keep working in the background after the parent's `session/prompt` returns `end_turn`. */
  async?: boolean
  /** Reactive wakeup wave in which this child was spawned or resumed (`0` for the initial prompt). */
  spawnWave?: number
  /** Its name, for its requests when it has no row. */
  title: string
  /** What it last reported when it has no row; a row keeps its own. */
  status?: Subagent['status']
  /** It said it stopped by the end of a turn, and has reported nothing since. */
  ended?: boolean
  /** When it was last heard of, on the Host's clock. */
  heardAt?: number
  depth: number
  tools: Map<string, ToolState>
  /** Its calls with no row, kept for their requests and what was decided. */
  loose: Map<string, ToolState>
  /** Its steps are read from the harness's own record of it, so what it sends adds none. */
  recorded?: true
  /** What it said of each call that started, messaged or stopped a subagent of its own: an update names only what changed. */
  delegations?: Map<string, ToolFields>
  /** The step its text is being appended to, until a tool call comes between. */
  textStep?: string
  /** What was left out of that step's middle (`KeptOutput`). */
  textOmitted?: number
  /** It said it can be stopped alone (`capabilities.cancel`). */
  cancellable?: boolean
  /** Latch sent it a stop, and it has not yet said it stopped. */
  stopping?: boolean
  /** The views of messages between sessions in its transcript (`session_message`), by their ID there. */
  messages?: Map<string, DirectedMessage>
  /** The message from its parent that is its row's brief (`Subagent.prompt`); `owned` when the brief was written from it. */
  brief?: { messageId: string; owned: boolean }
  /** In-flight parent `send_message` follow-ups awaiting flush into this child's (or a nested descendant's) transcript. */
  pendingFollowUps?: Map<string, { text: string; knownIds: ReadonlySet<string>; sentAtMs: number; nested?: true }>
}

/** Collects all transcript-recorded (`!followup:`) user follow-up steps across a subagent's steps and nested subagents. */
export function collectRecordedSubagentUserSteps(steps: readonly StoredRow[], out: StoredRow[] = []): StoredRow[] {
  for (const step of steps) {
    if (step.role === 'user' && !step.id.startsWith('followup:')) out.push(step)
    if (step.subagent?.steps.length) collectRecordedSubagentUserSteps(step.subagent.steps, out)
  }
  return out
}

/** One view of a message between sessions, as its updates left it. */
interface DirectedMessage {
  sender?: string
  recipient?: string
  /** The other session's view of it exists, by the agent's own word (`senderMessageId` or `recipientMessageId`). */
  linked?: boolean
  text: string
  at: string
  /** Its step in the row, once it had one. */
  step?: string
}

/** Who the sessions a message names are to the subagent whose transcript it is in. */
export interface MessageParties {
  /** The session that started the subagent. */
  parent(sessionId: string): boolean
  /** A subagent it started itself. */
  own(sessionId: string): boolean
  /** The name of another subagent of the same Latch session. */
  title(sessionId: string): string | undefined
}

/** What a reported work state means to the row. Unknown states and stop reasons say nothing settled. */
export function reportedStatus(state: NonNullable<SubagentUpdate['state']>): Subagent['status'] {
  switch (state.state) {
    case 'running':
      return 'running'
    case 'requires_action':
      return 'waiting'
    case 'unknown':
      return 'unknown'
    case 'idle':
      // Some agents end failed work with `end_turn` and the error beside it.
      if (state.error != null) return 'failed'
      if (state.stopReason === 'cancelled') return 'cancelled'
      if (
        state.stopReason === 'end_turn'
        || state.stopReason === 'max_tokens'
        || state.stopReason === 'max_turn_requests'
        || !state.stopReason
      )
        return 'done'
      return 'failed'
    default:
      return undefined
  }
}

/** The row's own state, read as a tool row's: a subagent that says nothing settled has no state. */
function rowState(status: Subagent['status']): Message['state'] {
  switch (status) {
    case 'running':
      return 'running'
    case 'waiting':
      return 'awaiting-approval'
    case 'done':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    default:
      return undefined
  }
}

/** A subagent's name as shown. */
export function subagentTitle(title: string | null | undefined, redact: (text: string) => string): string {
  return label(title, redact) ?? '子 Agent'
}

function applySubagentFields(subagent: SubagentDraft, update: SubagentUpdate, redact: (text: string) => string): void {
  if (update.role !== undefined) {
    const role = label(update.role, redact, 80)
    if (role) subagent.role = role
    else delete subagent.role
  }
  if (update.model !== undefined) {
    const model = label(update.model, redact, 120)
    if (model) subagent.model = model
    else delete subagent.model
  }
  if (update.workspaceMode !== undefined) {
    if (update.workspaceMode) subagent.workspaceMode = update.workspaceMode
    else delete subagent.workspaceMode
  }
  if (update.observability !== undefined) {
    // Once real child steps have streamed, an envelope patch never downgrades observability back to `envelope`.
    if (update.observability === 'streamed' || subagent.observability !== 'streamed') subagent.observability = update.observability
  }
  if (update.async !== undefined) {
    if (update.async) subagent.async = true
    else delete subagent.async
  }
  if (update.prompt !== undefined) {
    const prompt = block(update.prompt, redact, 16_000)
    if (prompt) subagent.prompt = prompt
    else delete subagent.prompt
  }
  if (update.result !== undefined) {
    const result = block(update.result, redact, 16_000)
    if (result) subagent.result = result
    else delete subagent.result
  }
  if (update.error !== undefined) {
    const error = block(update.error, redact, 2_000)
    if (error) subagent.error = error
    else delete subagent.error
  } else if (subagent.status === 'failed' && !subagent.error && update.state?.error != null) {
    const rawError =
      typeof update.state.error === 'string'
        ? update.state.error
        : typeof update.state.error === 'object' && typeof (update.state.error as { message?: unknown }).message === 'string'
          ? (update.state.error as { message: string }).message
          : undefined
    const error = rawError && rawError !== 'failed' ? block(rawError, redact, 2_000) : undefined
    if (error) subagent.error = error
  }
  if (update.continuationOf !== undefined) {
    const continuation = label(update.continuationOf, redact, 200)
    if (continuation) subagent.continuationOf = continuation
    else delete subagent.continuationOf
  }
}

function syncSubagentStats(subagent: SubagentDraft, at?: string, toolCount?: number): void {
  if (!at && toolCount === undefined && !subagent.stats) return
  const current = subagent.stats ?? { toolCount: 0 }
  const prevCount = current.toolCount ?? 0
  const nextCount = toolCount !== undefined ? Math.max(prevCount, toolCount) : prevCount
  const startedAt = current.startedAt ?? at
  const terminal = subagent.status === 'done' || subagent.status === 'failed' || subagent.status === 'cancelled'
  subagent.stats = {
    toolCount: nextCount,
    ...(startedAt ? { startedAt } : {}),
    ...(terminal
      ? { completedAt: current.completedAt ?? at }
      : current.completedAt && subagent.status !== 'running'
        ? { completedAt: current.completedAt }
        : {}),
    ...(current.usage ? { usage: current.usage } : {}),
  }
}

/** The row for a subagent, newly announced or (`known`) followed so far without one. */
export function subagentRow(
  id: string,
  update: SubagentUpdate,
  redact: (text: string) => string,
  at: string,
  known?: Pick<Child, 'title' | 'status'>,
): Message {
  const status = update.state ? (reportedStatus(update.state) ?? known?.status) : update.state === null ? undefined : known?.status
  const subagent: Subagent = {
    title: update.title === undefined && known ? known.title : subagentTitle(update.title, redact),
    observability: update.observability ?? 'streamed',
    steps: [],
  }
  const description = label(update.description, redact, 500)
  if (description) subagent.description = description
  if (status) subagent.status = status
  applySubagentFields(subagent, update, redact)
  syncSubagentStats(subagent, at)
  const state = rowState(status)
  return { id, role: 'tool', text: '', toolName: 'subagent', createdAt: at, ...(state ? { state } : {}), subagent }
}

/** Applies a later `subagent_update` to its row. */
export function patchSubagent(row: RowDraft, update: SubagentUpdate, redact: (text: string) => string, at?: string): void {
  const subagent = editableSubagent(row)
  if (update.title !== undefined) subagent.title = subagentTitle(update.title, redact)
  if (update.description !== undefined) {
    const description = label(update.description, redact, 500)
    if (description) subagent.description = description
    else delete subagent.description
  }
  if (update.state === null) delete subagent.status
  else if (update.state) {
    const status = reportedStatus(update.state)
    if (status) subagent.status = status
  }
  applySubagentFields(subagent, update, redact)
  syncSubagentStats(subagent, at)
  const state = rowState(subagent.status)
  if (state) row.state = state
  else delete row.state
}

/** Whether `settleSubagent` or, for a restart, `settleToolMessage` has anything to change in this row. */
export function unsettled(row: StoredRow, restart = false): boolean {
  const { subagent, state } = row
  if (!subagent) return restart && row.role === 'tool' && (state === 'running' || state === 'queued' || state === 'awaiting-approval')
  return subagent.status === 'running' || subagent.status === 'waiting' || (restart && subagent.steps.some(step => unsettled(step, true)))
}

/**
 * A row whose turn ended, or whose process is gone, while it still said it was working: nobody can say it is, so it says
 * so. `restart`: its process is gone too, so its unfinished calls are settled as any tool row of a stopped turn is.
 */
export function settleSubagent(row: RowDraft, at: string, restart = false): boolean {
  if (!row.subagent || !unsettled(row, restart)) return false
  let changed = false
  if (restart)
    for (const [index, step] of row.subagent.steps.entries()) {
      if (!unsettled(step, true)) continue
      const draft = editableRow(editableSteps(row), index)
      if (draft.subagent) changed = settleSubagent(draft, at, true) || changed
      else changed = settleToolMessage(draft, at) || changed
    }
  if (row.subagent.status !== 'running' && row.subagent.status !== 'waiting') return changed
  editableSubagent(row).status = 'unknown'
  delete row.state
  return true
}

/** Appends the subagent's reply text, continuing its last text step while nothing came between. */
export function childText(child: Child, row: RowDraft, piece: string, at: string): void {
  const steps = editableSteps(row)
  if (child.textStep && steps.at(-1)?.id === child.textStep) {
    const last = editableRow(steps, steps.length - 1)
    const { text, omitted } = appendOutput({ text: last.text, omitted: child.textOmitted ?? 0 }, piece)
    last.text = text
    child.textOmitted = omitted
    return
  }
  const id = randomUUID()
  const { text, omitted } = appendOutput({ text: '', omitted: 0 }, piece)
  upsertStep(row, { id, role: 'assistant', text, state: 'completed', createdAt: at })
  child.textStep = id
  child.textOmitted = omitted
}

/** The step of a message between sessions on a subagent's row: the same for a message ID whenever it is seen. */
const messageStepId = (child: Child, messageId: string) =>
  `message:${sha256Hex(JSON.stringify([child.taskId, child.acpSessionId, messageId]))}`

/**
 * A `session_message` or one chunk of it (`piece`) in a subagent's own transcript, shown on its row once. What its
 * parent sent it is the row's brief when the row has none, and a follow-up after that, as a parent's delegation calls
 * are shown; what it sent is its own words; what came from any other session, or from nobody the agent named, is a note
 * and never the parent's words. A view the agent linked to the transcript of one of the subagent's own subagents is left
 * to that one's row. Whether the row changed.
 */
export function childMessage(
  child: Child,
  row: RowDraft,
  update: SessionMessage | { messageId: string; piece: string },
  parties: MessageParties,
  redact: (text: string) => string,
  at: string,
): boolean {
  const messages = (child.messages ??= new Map())
  let message = messages.get(update.messageId)
  if (!message && 'piece' in update) {
    // More of a message that is no longer kept (`MAX_MESSAGES`): who sent it went with it, so the piece is not read as a
    // new message, which would put it alone in the message's step as a note from nobody. The step still says whose
    // words they are and goes on from what it shows (a follow-up's step was trimmed, so space at the seam is not kept);
    // one emptied because the message is shown elsewhere stays empty.
    const kept = findStep(row, messageStepId(child, update.messageId))
    if (kept) {
      if (!kept.text) return false
      const text = redact(append(kept.text, update.piece, TOOL_TEXT_LIMIT))
      const shown = kept.role === 'user' ? clip(text.trim(), 8_000) : text
      if (shown === kept.text) return false
      child.textStep = undefined
      upsertStep(row, { ...kept, text: shown })
      return true
    }
    // The forgotten message was the row's brief, which has no step: the brief stays as it is.
    if (child.brief?.messageId === update.messageId) return false
    // Otherwise a message nobody has named yet: its participants may come later.
  }
  if (!message) {
    if (messages.size >= MAX_MESSAGES) messages.delete(messages.keys().next().value!)
    message = { text: '', at }
    messages.set(update.messageId, message)
  }
  if ('piece' in update) message.text = append(message.text, update.piece, TOOL_TEXT_LIMIT)
  else {
    if (update.senderSessionId !== undefined) message.sender = update.senderSessionId ?? undefined
    if (update.recipientSessionId !== undefined) message.recipient = update.recipientSessionId ?? undefined
    const outgoing = message.sender === child.acpSessionId
    const link = outgoing ? update.recipientMessageId : update.senderMessageId
    if (link !== undefined) message.linked = link !== null
    if (update.content !== undefined)
      message.text = (update.content ?? []).reduce<string>((text, item) => {
        const block = contentBlock.safeParse(item)
        return block.success ? append(text, blockText(block.data), TOOL_TEXT_LIMIT) : text
      }, '')
  }
  const { sender, recipient } = message
  const outgoing = sender === child.acpSessionId
  const other = outgoing ? recipient : sender
  const text = message.text.trim() ? redact(message.text) : ''
  const asBrief = clip(text.trim(), 16_000)
  const place = ((): 'brief' | 'user' | 'assistant' | 'system' | 'elsewhere' => {
    if (other !== undefined && message.linked && parties.own(other)) return 'elsewhere'
    if (outgoing) return 'assistant'
    if (sender === undefined || !parties.parent(sender)) return 'system'
    // The first message from its parent is the brief; a row that has one already (from the parent's own call) keeps it.
    const slot = (child.brief ??= { messageId: update.messageId, owned: row.subagent!.prompt === undefined })
    if (slot.messageId !== update.messageId) return 'user'
    if (slot.owned) return 'brief'
    return asBrief && row.subagent!.prompt?.startsWith(asBrief) ? 'elsewhere' : 'user'
  })()
  let changed = false
  if (child.brief?.messageId === update.messageId) {
    if (child.brief.owned) {
      const subagent = editableSubagent(row)
      const prompt = place === 'brief' ? asBrief : ''
      changed = (subagent.prompt ?? '') !== prompt
      if (prompt) subagent.prompt = prompt
      else delete subagent.prompt
    }
    // Not from its parent after all, by a later word of the agent's: the brief is free for a message that is.
    if (place === 'assistant' || place === 'system' || (place === 'elsewhere' && message.linked)) delete child.brief
  }
  const role = place === 'brief' || place === 'elsewhere' ? undefined : place
  const body = !role || !text ? '' : role === 'user' ? clip(text.trim(), 8_000) : text
  if (!body && !message.step) return changed
  const from = role === 'system' && sender !== undefined ? parties.title(sender) : undefined
  const step: StoredRow = {
    id: (message.step ??= messageStepId(child, update.messageId)),
    // A view that turned out to be shown elsewhere keeps its place with nothing in it, which no client draws.
    role: role ?? 'system',
    text: role === 'system' && body ? `${from ? `来自「${from}」的消息` : '来自其他会话的消息'}：\n${body}` : body,
    ...(role === 'assistant' ? { state: 'completed' as const } : {}),
    createdAt: message.at,
  }
  const before = findStep(row, step.id)
  if (before?.role === step.role && before.text === step.text) return changed
  child.textStep = undefined
  upsertStep(row, step)
  return true
}

/**
 * A tool call's `session` content items (ACP: a display-only reference to a session the call operates on) as a line
 * naming each subagent `known` finds, in the call's output where the reference was; one that names no subagent Latch was
 * told of is left out. The fields themselves when there is none.
 */
export function namedSessionReferences(fields: ToolFields, known: (sessionId: string) => Child | undefined): ToolFields {
  // Asked of every tool update, so the common case reads one property of each item and parses nothing.
  const refers = (item: unknown) => typeof item === 'object' && item !== null && Reflect.get(item, 'type') === 'session'
  if (!fields.content?.some(refers)) return fields
  return {
    ...fields,
    content: fields.content.flatMap(item => {
      if (!refers(item)) return [item]
      const reference = sessionReference.safeParse(item)
      if (!reference.success) return []
      const child = known(reference.data.sessionId)
      return child ? [{ type: 'content', content: { type: 'text', text: `子 Agent：${child.title}` } }] : []
    }),
  }
}

/** The caller writes the step once, after applying the verdict or approval. */
export function childCall(child: Child, row: RowDraft | undefined, fields: ToolFields, at: string): ToolState {
  child.textStep = undefined
  const calls = row && !child.loose.has(fields.toolCallId) ? child.tools : child.loose
  let state = calls.get(fields.toolCallId)
  if (!state) {
    state = {
      id: `tool:${sha256Hex(JSON.stringify([child.taskId, child.acpSessionId, fields.toolCallId]))}`,
      content: [],
      locations: [],
      awaiting: 0,
    }
    if (calls === child.loose && child.loose.size >= MAX_LOOSE) {
      const kept = [...child.loose]
      const settled = kept.find(([, item]) => !item.awaiting && (item.status === 'completed' || item.status === 'failed'))
      child.loose.delete((settled ?? kept.find(([, item]) => !item.awaiting) ?? kept[0]!)[0])
    }
    calls.set(fields.toolCallId, state)
  }
  mergeTool(state, fields, at)
  if (row?.subagent && calls === child.tools) {
    const subagent = editableSubagent(row)
    subagent.observability = 'streamed'
    syncSubagentStats(subagent, at, child.tools.size)
  }
  return state
}

// Steps are appended or replaced in place by ID. Replaying a transcript replaces the array, and with it the index.
const stepIndexes = new WeakMap<readonly StoredRow[], Map<string, number>>()

function stepIndex(steps: readonly StoredRow[]): Map<string, number> {
  let index = stepIndexes.get(steps)
  if (!index) {
    index = new Map()
    for (const [position, step] of steps.entries()) index.set(step.id, position)
    stepIndexes.set(steps, index)
  }
  return index
}

export function editableSteps(row: RowDraft): StoredRow[] {
  const subagent = editableSubagent(row)
  const { steps } = subagent
  if (!Object.isFrozen(steps)) return steps as StoredRow[]
  const copy = steps.slice()
  // The index goes with the array that is edited from here on, or a long subagent's would be built again for every edit.
  const index = stepIndexes.get(steps)
  if (index) {
    stepIndexes.delete(steps)
    stepIndexes.set(copy, index)
  }
  subagent.steps = copy
  return copy
}

export function findStep(row: StoredRow, id: string): StoredRow | undefined {
  const steps = row.subagent!.steps
  const position = stepIndex(steps).get(id)
  return position === undefined ? undefined : steps[position]
}

export function upsertSubagentStep(steps: StoredRow[], step: StoredRow): void {
  const index = stepIndex(steps)
  const position = index.get(step.id)
  if (position === undefined) {
    index.set(step.id, steps.length)
    steps.push(step)
  } else steps[position] = step
}

export function upsertStep(row: RowDraft, step: StoredRow): void {
  upsertSubagentStep(editableSteps(row), step)
}

function label(value: string | null | undefined, redact: (text: string) => string, limit = 120): string | undefined {
  const text = value?.replace(/\s+/gu, ' ').trim()
  return text ? clip(redact(text), limit) : undefined
}

function block(value: string | null | undefined, redact: (text: string) => string, limit: number): string | undefined {
  const text = value?.trim()
  return text ? clip(redact(text), limit) : undefined
}
