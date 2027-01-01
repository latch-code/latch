import { createHash } from 'node:crypto'
import type { Message, MessageClip, Subagent, TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { NATIVE_JSON, nativeJsonFits, nativeJsonGrowth } from './native-json.ts'
import { deepFreezePlain, frozenJson, isDeepFrozen, messageTextUnits, rowsFrom, taskTextExceeds } from './task-content.ts'
import type { RowView } from './task-delta.ts'

const PAGE_UNITS = 12_000
const MAX_PAGE_UNITS = 96_000
/** A long session opens on its newest messages. Well below the native cap, because every live update reads it again. */
const WINDOW_BYTES = 393_216
/** The rest of the detail; display-only fields give way beyond it. */
const STATE_BYTES = 131_072
/** One message; a larger one goes as a clipped stand-in. Beside the rest of the detail it always fits the window. */
const MESSAGE_BYTES = 131_072
/** Earlier messages per read: the phone lays out a read at once. */
const RANGE_MESSAGES = 256
/** Room for `messageWindow` and the counts in it, which are only known once the window is chosen. */
const MARKER_BYTES = 512
/** Swift measures its own re-encoding of the detail against the same cap. */
const SLACK_BYTES = 16_384
const FIELDS = ['text', 'details', 'reasoning', 'input', 'output'] as const

/**
 * Display-only fields in the order they give way. Approvals and questions are never changed: a person approves what
 * they see, and preview hashes bind it.
 */
const SHED = [
  'windowSteps',
  'contextSteps',
  'contextEvents',
  'requestContext',
  'usageReport',
  'results',
  'fileChanges',
  'plan',
  'liveReasoning',
  'liveText',
] as const
/** What the phone needs to show the session and act on it correctly; never dropped to make room. */
const KEPT = new Set([
  'summary',
  'messages',
  'approvals',
  'questions',
  'queue',
  'steer',
  'steerAttachments',
  'clearContext',
  'canReferenceConversation',
  'codexTeam',
  'liveText',
  'liveReasoning',
  'liveMessageId',
  'cursor',
  'permission',
  'fileChanges',
])
/** Changed only to make a legacy unpaired surrogate decodable; otherwise exactly as sent. */
const REPAIRABLE = new Set(['summary', 'queue'])
const UNTOUCHED = new Set(['approvals', 'questions'])
const MESSAGE_CORE = new Set(['id', 'role', 'text', 'reasoning', 'tool', 'state', 'toolName', 'createdAt', 'startedAt', 'completedAt'])
const TOOL_CORE = new Set(['kind', 'title', 'input', 'output'])

function invalid(): never {
  throw new AppError(400, 'transcript-page-invalid', '会话记录页码无效。')
}

function pageNumber(value: string): number {
  if (!/^(?:0|[1-9][0-9]{0,9})$/u.test(value)) invalid()
  return Number(value)
}

function changed(): never {
  throw new AppError(409, 'transcript-page-changed', '这条记录已变化，请重新打开。')
}

function tooLarge(): never {
  throw new AppError(413, 'task-state-too-large', '这个会话里需要你处理的内容过多，暂时无法在这台设备上显示。')
}

/** A cut in UTF-16 units can land inside a surrogate pair. Both adjacent pages move the cut in the same direction. */
function boundary(value: string, index: number): number {
  const unit = value.charCodeAt(index),
    previous = value.charCodeAt(index - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? index + 1 : index
}

const FROZEN_BYTES = new WeakMap<object, number>()

/** Sizes as the phone measures them: its own re-encoding, against the same cap. */
function bytes(value: unknown): number {
  if (value !== null && typeof value === 'object') {
    const cached = FROZEN_BYTES.get(value)
    if (cached !== undefined) return cached
    const json = frozenJson(value)
    if (json !== undefined) {
      const total = Buffer.byteLength(json) + nativeJsonGrowth(value)
      FROZEN_BYTES.set(value, total)
      return total
    }
  }
  return Buffer.byteLength(JSON.stringify(value) ?? '') + nativeJsonGrowth(value)
}
const wellFormed = (value: string) => value.replace(/\p{Surrogate}/gu, '�')

function wellFormedDeep(value: unknown): unknown {
  if (typeof value === 'string') return wellFormed(value)
  if (Array.isArray(value)) return value.map(wellFormedDeep)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [wellFormed(key), wellFormedDeep(item)]))
  return value
}

/** At most `units` UTF-16 units: the head and the tail, or only the tail, cut on scalar boundaries. */
function clip(value: string, units: number, keep: 'both' | 'tail'): string {
  if (value.length <= units) return wellFormed(value)
  if (keep === 'tail') return wellFormed(value.slice(boundary(value, value.length - units)))
  const half = Math.floor(units / 2)
  return wellFormed(value.slice(0, boundary(value, half)) + '\n\n…\n\n' + value.slice(boundary(value, value.length - half)))
}

/**
 * The order and delivery metadata must always fit, even with many full-length prompts. Only an opted-in
 * reader knows to fetch the revision-bound original before editing. Never change the canonical queue.
 */
export function queuePreviewDetail(shown: TaskDetail): TaskDetail {
  const queue = shown.queue
  if (!queue?.length) return shown
  const budget = 16_384
  let units = 0
  for (const item of queue) {
    if (item.textClipped) return shown
    units += item.text.length
    if (units > budget) break
  }
  if (units <= budget) return shown
  const perItem = Math.min(256, Math.max(16, Math.floor(budget / queue.length)))
  return {
    ...shown,
    queue: queue.map(item =>
      item.text.length <= perItem
        ? item
        : {
            ...item,
            text: wellFormed(item.text.slice(0, boundary(item.text, perItem))) + '…',
            textClipped: true,
          },
    ),
  }
}

/** No index selects the ordinary body. A state page contains the non-message fields. */
export function transcriptRow(query: URLSearchParams): number | 'latest' | undefined {
  const row = query.get('row')
  return row === null || row === 'state' ? undefined : row === 'latest' ? 'latest' : pageNumber(row)
}

/**
 * A message as a phone reads it inside the window: whole when it fits `budget` and NativeJSON, otherwise a stand-in
 * with the same identity and times, its long strings clipped (head and tail) and structured fields that do not fit
 * left out. `clipped` names what changed; the full message stays readable by row. Never persisted.
 */
const keyFits = (key: string) => Buffer.byteLength(key) <= NATIVE_JSON.keyBytes && !/\p{Surrogate}/u.test(key)

const FROZEN_SENT_MESSAGE = new WeakMap<Message, { value: Message; size: number }>()
// Each stand-in costs up to MESSAGE_BYTES. Limit the additional copies without keeping any original alive.
const recentClips: WeakRef<Message>[] = []
const CLIPPED_CACHE_LIMIT = 32

/** Compact header-only subagent fallback so extreme message budgets never erase a child's identity. */
function minimalChildPreview(agent: Subagent): Subagent {
  const preview: Subagent = { title: clip(agent.title, 256, 'both'), steps: [], truncated: true }
  for (const key of [
    'status',
    'stopping',
    'stoppable',
    'role',
    'model',
    'workspaceMode',
    'observability',
    'stats',
    'continuationOf',
    'async',
  ] as const) {
    const value = agent[key]
    if (value !== undefined && nativeJsonFits(value, 6) && bytes(value) <= 2_048) Object.assign(preview, { [key]: value })
  }
  if (agent.team) {
    const id = agent.team.id
    const memberId = agent.team.memberId
    if (nativeJsonFits(id, 7) && bytes(id) <= 512 && nativeJsonFits(memberId, 7) && bytes(memberId) <= 512) {
      const team: NonNullable<Subagent['team']> = { id, memberId }
      if (agent.team.userMessageId !== undefined && nativeJsonFits(agent.team.userMessageId, 7) && bytes(agent.team.userMessageId) <= 512) {
        team.userMessageId = agent.team.userMessageId
      }
      preview.team = team
    }
  }
  return preview
}

/** Shrink one oversized subagent step so a single large tool output never empties the child's recent timeline. */
function previewChildStep(step: Message, maxBytes: number): Message | undefined {
  if (messageTextUnits(step, maxBytes) <= maxBytes && nativeJsonFits(step, 7) && bytes(step) <= maxBytes) return step
  const next: Message = {
    id: clip(step.id, 256, 'both'),
    role: step.role,
    text: clip(step.text, 1_024, 'both'),
  }
  for (const key of ['state', 'createdAt', 'startedAt', 'completedAt', 'toolName'] as const) {
    const value = step[key]
    if (value !== undefined && nativeJsonFits(value, 8) && bytes(value) <= 256) Object.assign(next, { [key]: value })
  }
  if (step.reasoning) next.reasoning = clip(step.reasoning, 512, 'both')
  if (step.subagent) next.subagent = minimalChildPreview(step.subagent)
  if (step.tool) {
    const tool: NonNullable<Message['tool']> = {}
    for (const key of ['kind', 'title', 'locations', 'actions', 'blocked', 'judged', 'decision'] as const) {
      const value = step.tool[key]
      if (value !== undefined && nativeJsonFits(value, 8) && bytes(value) <= 2_048) Object.assign(tool, { [key]: value })
    }
    if (step.tool.input !== undefined) tool.input = clip(step.tool.input, 512, 'both')
    if (step.tool.output !== undefined) tool.output = clip(step.tool.output, 1_536, 'tail')
    if (step.tool.diffs && nativeJsonFits(step.tool.diffs, 8) && bytes(step.tool.diffs) <= 2_048) tool.diffs = step.tool.diffs
    next.tool = tool
  }
  if (nativeJsonFits(next, 7) && bytes(next) <= maxBytes) return next
  // Last resort: drop verbose tool output/diffs while keeping the step heading and status visible.
  if (next.tool) {
    delete next.tool.output
    delete next.tool.input
    delete next.tool.diffs
  }
  next.text = clip(step.text, 256, 'both')
  delete next.reasoning
  return nativeJsonFits(next, 7) && bytes(next) <= maxBytes ? next : undefined
}

/** A growing child must not turn into an anonymous tool while its inspector is open. Only use projected content. */
function childPreview(agent: Subagent): Subagent {
  const preview = minimalChildPreview(agent)
  if (agent.description) preview.description = clip(agent.description, 512, 'both')
  if (agent.prompt) preview.prompt = clip(agent.prompt, 1_024, 'both')
  const result = agent.result ?? agent.team?.result
  const error = agent.error ?? agent.team?.failure
  if (result) preview.result = clip(result, 4_096, 'both')
  if (error) preview.error = clip(error, 1_024, 'both')
  // Keep recent steps within budget; shrink oversized tool outputs rather than dropping every step.
  let room = 40_960
  for (const step of agent.steps.slice(-24).reverse()) {
    const candidate = previewChildStep(step, Math.min(room, 8_192))
    if (!candidate) continue
    const size = bytes(candidate) + 1
    if (size > room) continue
    preview.steps.push(candidate)
    room -= size
  }
  preview.steps.reverse()
  return preview
}

function sentMessage(message: Message, budget: number): { value: Message; size: number } {
  const cacheable = budget === MESSAGE_BYTES && isDeepFrozen(message)
  if (cacheable) {
    const hit = FROZEN_SENT_MESSAGE.get(message)
    if (hit !== undefined) return hit
  }
  if (messageTextUnits(message, budget) <= budget) {
    const size = bytes(message)
    if (size <= budget && nativeJsonFits(message, 2)) {
      const whole = { value: message, size }
      if (cacheable) FROZEN_SENT_MESSAGE.set(message, whole)
      return whole
    }
  }
  const clipped = clipMessage(message, budget)
  if (cacheable) {
    // Keep the same immutable row for HTTP revalidation and delta-v2 digests. The key is already scope-projected.
    deepFreezePlain(clipped.value)
    FROZEN_SENT_MESSAGE.set(message, clipped)
    recentClips.push(new WeakRef(message))
    if (recentClips.length > CLIPPED_CACHE_LIMIT) {
      const oldest = recentClips.shift()?.deref()
      if (oldest) FROZEN_SENT_MESSAGE.delete(oldest)
    }
  }
  return clipped
}

function clipMessage(message: Message, budget: number): { value: Message; size: number } {
  const child = message.subagent
  const preview = child ? childPreview(child) : undefined
  const minimalChild = child ? minimalChildPreview(child) : undefined
  for (const units of [16_384, 4_096, 1_024, 256]) {
    const marks = new Set<MessageClip>()
    const fit = (text: string, mark: MessageClip) => {
      const next = clip(text, units, 'both')
      if (next !== text) marks.add(mark)
      return next
    }
    const value: Message = { ...message, id: clip(message.id, 1_024, 'both'), text: fit(message.text, 'text') }
    if (preview) {
      value.subagent = preview
      marks.add('details')
    }
    if (message.reasoning !== undefined) value.reasoning = fit(message.reasoning, 'reasoning')
    if (message.tool) {
      const tool = { ...message.tool }
      if (tool.input !== undefined) tool.input = fit(tool.input, 'input')
      if (tool.output !== undefined) tool.output = fit(tool.output, 'output')
      for (const key of Object.keys(tool) as Array<keyof typeof tool>)
        if (!keyFits(key) || !nativeJsonFits(tool[key], 4)) {
          delete tool[key]
          marks.add('details')
        }
      const toolKeys = Object.keys(tool) as Array<keyof typeof tool>
      if (toolKeys.length > NATIVE_JSON.keys) {
        for (const key of toolKeys) {
          if (TOOL_CORE.has(key)) continue
          delete tool[key]
          marks.add('details')
          if (Object.keys(tool).length <= NATIVE_JSON.keys) break
        }
      }
      value.tool = tool
    }
    for (const key of Object.keys(value) as Array<keyof Message>)
      if (key !== 'id' && key !== 'role' && (!keyFits(key) || !nativeJsonFits(value[key], 3))) {
        delete value[key]
        marks.add('details')
      }
    const valueKeys = Object.keys(value) as Array<keyof Message>
    // Reserve one slot for `clipped` so the resulting message object stays within NATIVE_JSON.keys.
    if (valueKeys.length >= NATIVE_JSON.keys) {
      for (const key of valueKeys) {
        if (MESSAGE_CORE.has(key) || key === 'subagent') continue
        delete value[key]
        marks.add('details')
        if (Object.keys(value).length < NATIVE_JSON.keys) break
      }
    }
    // The last attempt makes room by leaving out structured fields, largest first — shrinking `subagent` to header-only instead of deleting it.
    if (units === 256) {
      const optional = (Object.keys(value) as Array<keyof Message>)
        .filter(key => !MESSAGE_CORE.has(key) && key !== 'subagent')
        .map(key => [key, bytes(value[key])] as const)
        .sort((a, b) => b[1] - a[1])
      for (const [key] of optional) {
        if (bytes(value) + MARKER_BYTES <= budget) break
        delete value[key]
        marks.add('details')
      }
      if (value.subagent && minimalChild && bytes(value) + MARKER_BYTES > budget) {
        value.subagent = minimalChild
        marks.add('details')
      }
      if (value.tool && bytes(value) + MARKER_BYTES > budget) {
        value.tool = Object.fromEntries(Object.entries(value.tool).filter(([key]) => TOOL_CORE.has(key)))
        marks.add('details')
      }
    }
    const shown = { ...value, clipped: [...(marks.size ? marks : new Set<MessageClip>(['details']))] }
    const measured = bytes(shown)
    if (measured <= budget && nativeJsonFits(shown, 2)) return { value: shown, size: measured }
  }
  // Only long identity or timing strings are left: the bare message still says who wrote it and when.
  const short = (value: string | undefined) => (value !== undefined && value.length <= 64 ? wellFormed(value) : undefined)
  const bare: Message = {
    id: clip(message.id, 256, 'both'),
    role: message.role,
    text: clip(message.text, 256, 'both'),
    ...(minimalChild ? { subagent: minimalChild } : {}),
    clipped: [
      'text',
      'details',
      ...(message.reasoning ? (['reasoning'] as const) : []),
      ...(message.tool?.input ? (['input'] as const) : []),
      ...(message.tool?.output ? (['output'] as const) : []),
    ],
  }
  for (const key of ['state', 'createdAt', 'startedAt', 'completedAt', 'toolName'] as const) {
    const value = short(message[key])
    if (value !== undefined) Object.assign(bare, { [key]: value })
  }
  return { value: bare, size: bytes(bare) }
}

/**
 * The rest of the detail within its budget. Display-only fields give way in a fixed order, live text keeps its tail;
 * approvals and questions come through exactly as projected, or the read fails.
 */
function shapedState(shown: TaskDetail, total: number, sync: object) {
  const state: Record<string, unknown> = { ...shown, messages: [] }
  const clipped: string[] = []
  for (const [key, value] of Object.entries(state)) {
    if (key === 'messages') continue
    if (!keyFits(key)) {
      if (UNTOUCHED.has(key)) tooLarge()
      delete state[key]
      clipped.push('details')
      continue
    }
    if (nativeJsonFits(value, 1)) continue
    if (UNTOUCHED.has(key)) tooLarge()
    if (REPAIRABLE.has(key)) {
      const repaired = wellFormedDeep(value)
      if (!nativeJsonFits(repaired, 1)) tooLarge()
      state[key] = repaired
    } else if (key === 'liveText' || key === 'liveReasoning') {
      state[key] = clip(value as string, NATIVE_JSON.stringBytes / 4, 'tail')
      clipped.push(key)
    } else {
      delete state[key]
      clipped.push(key)
    }
  }
  // Reserve slots for `messageWindow` and `sync` so the top-level object never exceeds NATIVE_JSON.keys.
  const maxStateKeys = NATIVE_JSON.keys - 2
  const stateKeys = Object.keys(state)
  if (stateKeys.length > maxStateKeys) {
    for (const key of stateKeys) {
      if (KEPT.has(key)) continue
      delete state[key]
      clipped.push(key)
      if (Object.keys(state).length <= maxStateKeys) break
    }
    if (Object.keys(state).length > maxStateKeys) tooLarge()
  }
  const size = () => bytes({ ...state, sync }) + MARKER_BYTES + bytes(clipped)
  let used = size()
  // Keep the same budget for streaming fields as the queue grows. A checklist should not flicker
  // out on every tool update just because its prompt was paged out of the tail.
  const maxState = NATIVE_JSON.body - MESSAGE_BYTES - SLACK_BYTES
  const extra = used > STATE_BYTES ? bytes(state.queue) + bytes(state.plan) : 0
  const budget = Math.min(maxState, STATE_BYTES + extra)
  for (const key of SHED) {
    if (used <= budget) break
    if (key === 'plan' && STATE_BYTES + extra <= maxState) continue
    const value = state[key]
    if (value === undefined) continue
    if (key === 'liveText' || key === 'liveReasoning') {
      // Each UTF-16 unit is at least one byte on the wire: dropping as many units as bytes over is enough.
      const text = value as string
      if (!text) continue
      state[key] = clip(text, Math.max(0, text.length - (used - budget) - 64), 'tail')
    } else if (key === 'fileChanges') {
      const changes = value as NonNullable<TaskDetail['fileChanges']>
      const room = budget - (used - bytes(changes))
      let spent = bytes({ ...changes, files: [], truncated: true })
      const files: typeof changes.files = []
      for (const file of changes.files) {
        spent += bytes(file) + 1
        if (spent > room) break
        files.push(file)
      }
      state.fileChanges = { ...changes, files, truncated: true }
    } else delete state[key]
    clipped.push(key)
    used = size()
  }
  if (used > budget) {
    const large = Object.keys(state)
      .filter(key => !KEPT.has(key))
      .map(key => [key, bytes(state[key])] as const)
      .filter(([, size]) => size >= 4_096)
      .sort((a, b) => b[1] - a[1])
    for (const [key] of large) {
      if (used <= budget) break
      delete state[key]
      clipped.push(key)
      used = size()
    }
  }
  // Still over: what must stay may grow the window up to what the phone decodes, the newest message keeping its room.
  if (used > maxState) tooLarge()
  return { state, clipped: [...new Set(clipped)], used, stateBudget: budget, budget: Math.max(WINDOW_BYTES, used + MESSAGE_BYTES) }
}

interface TailWindowResult {
  parts: Record<string, unknown>
  state: Record<string, unknown>
  clipped: string[]
  stateUsed: number
  stateBudget: number
  taken: Message[]
  messagesBytes: number
  messageWindow: { start: number; total: number; clipped?: string[] }
}

/** A session's rows as shown to one reader, projected only where a window looks. */
interface ShownRows {
  total: number
  at: (index: number) => Message
}
const heldRows = ({ messages }: TaskDetail): ShownRows => ({ total: messages.length, at: index => messages[index]! })

function buildTailWindow(
  shown: TaskDetail,
  sync: { instanceId: string; revision: number; hostTime?: string },
  rows = heldRows(shown),
): TailWindowResult {
  const { total } = rows
  const { state, clipped, used: base, stateBudget, budget } = shapedState(shown, total, sync)
  delete state.sync
  let used = base
  const taken: Message[] = []
  for (let index = total - 1; index >= 0 && taken.length < NATIVE_JSON.items; index--) {
    const { value, size } = sentMessage(rows.at(index), MESSAGE_BYTES)
    if (taken.length && used + size + 1 > budget) break
    taken.push(value)
    used += size + 1
  }
  taken.reverse()
  const messageWindow = { start: total - taken.length, total, ...(clipped.length ? { clipped } : {}) }
  return {
    parts: { ...state, messages: taken, messageWindow },
    state,
    clipped,
    stateUsed: base,
    stateBudget,
    taken,
    messagesBytes: used - base,
    messageWindow,
  }
}

/**
 * The newest messages that fit beside the rest of the detail, as an ordinary detail. Always at least the newest
 * message, clipped if needed. `messageWindow` marks it partial even when `start` is 0.
 */
function tailWindowEntity(
  shown: TaskDetail,
  sync: { instanceId: string; revision: number; hostTime?: string },
  rows?: ShownRows,
): DetailEntity {
  return appendSyncWithEtag(buildTailWindow(shown, sync, rows).parts, sync)
}

const ENTITY_CACHE_LIMIT = 96
const ENTITY_CACHE_MAX_CHARS = 32 * 1024 * 1024

/** What a detail last sent was made of, and its tag. Its text is not kept: `frozenJson` has the rows read lately. */
interface CachedDetailEntity {
  prefix: string
  suffix: string
  messages: readonly object[]
  /** How long the text is: the rows held here are bounded by it. */
  chars: number
  etag: string
  nativeWholeFits?: boolean
}

const ENTITY_CACHE = new Map<string, CachedDetailEntity>()
let entityCacheChars = 0

function cachedContent({ prefix, suffix, messages }: CachedDetailEntity): string {
  return `${prefix}${messages.map(message => frozenJson(message)).join(',')}${suffix}`
}

/** A detail as sent. After a revalidation the text is made only if it is read: a `304` needs none. */
interface DetailEntity {
  readonly body: string
  /** Its length without `sync`, known without making it. */
  chars: number
  etag: string
}

function sameMessageRefs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function appendSyncField(content: string, sync: { instanceId: string; revision: number; hostTime?: string }): string {
  const syncJson = JSON.stringify(sync)
  return content.length > 2 ? `${content.slice(0, -1)},"sync":${syncJson}}` : `{"sync":${syncJson}}`
}

/** Content ETag bound to instance + projected payload (excluding volatile global sync.revision) for 304 revalidation. */
function appendSyncWithEtag(
  payloadWithoutSync: Record<string, unknown>,
  sync: { instanceId: string; revision: number; hostTime?: string },
  variant = '',
): DetailEntity & { cachedEntry?: CachedDetailEntity } {
  const rawMessages = payloadWithoutSync.messages
  const summary = payloadWithoutSync.summary
  const sessionId =
    summary && typeof summary === 'object' && 'id' in summary && typeof (summary as { id?: unknown }).id === 'string'
      ? (summary as { id: string }).id
      : undefined
  if (Array.isArray(rawMessages) && sessionId !== undefined) {
    const beforeParts: string[] = []
    const afterParts: string[] = []
    let seenMessages = false
    for (const key of Object.keys(payloadWithoutSync)) {
      if (key === 'messages') {
        seenMessages = true
        continue
      }
      const serialized = JSON.stringify(payloadWithoutSync[key])
      if (serialized === undefined) continue
      const part = `${JSON.stringify(key)}:${serialized}`
      if (seenMessages) afterParts.push(part)
      else beforeParts.push(part)
    }
    if (seenMessages) {
      const prefix = `{${beforeParts.join(',')}${beforeParts.length ? ',' : ''}"messages":[`
      const suffix = `]${afterParts.length ? `,${afterParts.join(',')}` : ''}}`
      const cacheKey = `${sync.instanceId}\0${sessionId}\0${variant}`
      const cached = ENTITY_CACHE.get(cacheKey)
      if (cached && cached.prefix === prefix && cached.suffix === suffix && sameMessageRefs(cached.messages, rawMessages)) {
        ENTITY_CACHE.delete(cacheKey)
        ENTITY_CACHE.set(cacheKey, cached)
        return {
          get body() {
            return appendSyncField(cachedContent(cached), sync)
          },
          chars: cached.chars,
          etag: cached.etag,
          cachedEntry: cached,
        }
      }
      let allFrozen = true
      const serializedMessages = new Array<string>(rawMessages.length)
      for (let i = 0; i < rawMessages.length; i++) {
        const message = rawMessages[i]
        const json = message !== null && typeof message === 'object' ? frozenJson(message) : undefined
        if (json !== undefined) {
          serializedMessages[i] = json
        } else {
          allFrozen = false
          serializedMessages[i] = JSON.stringify(message) ?? 'null'
        }
      }
      const content = `${prefix}${serializedMessages.join(',')}${suffix}`
      const etag = `"${createHash('sha256').update(sync.instanceId).update('\0').update(content).digest('hex').slice(0, 32)}"`
      let cachedEntry: CachedDetailEntity | undefined
      if (allFrozen && content.length <= ENTITY_CACHE_MAX_CHARS / 2) {
        cachedEntry = { prefix, suffix, messages: rawMessages.slice() as object[], chars: content.length, etag }
        const previous = ENTITY_CACHE.get(cacheKey)
        if (previous) {
          entityCacheChars -= previous.chars
          ENTITY_CACHE.delete(cacheKey)
        }
        ENTITY_CACHE.set(cacheKey, cachedEntry)
        entityCacheChars += content.length
        while (ENTITY_CACHE.size > ENTITY_CACHE_LIMIT || entityCacheChars > ENTITY_CACHE_MAX_CHARS) {
          const oldest = ENTITY_CACHE.keys().next().value
          if (oldest === undefined) break
          const removed = ENTITY_CACHE.get(oldest)
          ENTITY_CACHE.delete(oldest)
          if (removed) entityCacheChars -= removed.chars
        }
      }
      return { body: appendSyncField(content, sync), chars: content.length, etag, cachedEntry }
    }
  }
  const content = JSON.stringify(payloadWithoutSync)
  const etag = `"${createHash('sha256').update(sync.instanceId).update('\0').update(content).digest('hex').slice(0, 32)}"`
  return { body: appendSyncField(content, sync), chars: content.length, etag }
}

/**
 * Projects an already-authorized TaskDetail with `sync` and a content ETag for conditional GET (`304`). `variant` keeps
 * the serialized entity of a paged read apart from the full one, so readers of both do not evict each other's.
 */
export function taskDetailEntity(
  shown: TaskDetail,
  sync: { instanceId: string; revision: number; hostTime?: string },
  variant?: string,
): DetailEntity {
  const { sync: _ignoredSync, ...withoutSync } = shown
  return appendSyncWithEtag(withoutSync, sync, variant)
}

const NATIVE_VOLATILE_FIELDS = [
  'summary',
  'liveText',
  'liveReasoning',
  'liveMessageId',
  'cursor',
  'lastOutputAt',
  'activity',
  'runActiveMs',
  'runWaitingSince',
  'reasoningMs',
  'reasoningSince',
] as const
const NATIVE_VOLATILE_SET: ReadonlySet<string> = new Set([...NATIVE_VOLATILE_FIELDS, 'messages', 'sync'])

interface CachedNativeShape {
  /** The newest rows, from the one before the window: it depends on these and on how many there are. */
  inputMessages: readonly Message[]
  nonVolatileKeys: readonly string[]
  nonVolatileValues: readonly unknown[]
  nonVolatilePrints: Map<string, string>
  presentVolatileKeys: readonly string[]
  baseState: Record<string, unknown>
  clipped: readonly string[]
  stateUsed: number
  stateBudget: number
  liveText: string
  liveTextJsonBytes: number
  liveTextUtf8: number
  liveReasoning: string | undefined
  liveReasoningJsonBytes: number
  liveReasoningUtf8: number
  otherVolatileBytes: number
  taken: readonly Message[]
  messagesBytes: number
  messageWindow: { start: number; total: number; clipped?: string[] }
}

const NATIVE_SHAPE_CACHE = new Map<string, CachedNativeShape>()
const NATIVE_SHAPE_CACHE_LIMIT = 32

function isStaticSame(prev: unknown, next: unknown, key: string, prints: Map<string, string>): boolean {
  if (prev === next) {
    if (prev === null || typeof prev !== 'object' || isDeepFrozen(prev)) return true
  }
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === 0 && next.length === 0) return true
  let prevPrint = prints.get(key)
  if (prevPrint === undefined) {
    prevPrint = JSON.stringify(prev) ?? ''
    prints.set(key, prevPrint)
  }
  return (JSON.stringify(next) ?? '') === prevPrint
}

function tryFastShapeNative(
  cached: CachedNativeShape,
  shown: TaskDetail,
  sync: { instanceId: string; revision: number; hostTime?: string },
  source: readonly Message[],
): TaskDetail | undefined {
  const { inputMessages } = cached
  const from = source.length - inputMessages.length
  if (source.length !== cached.messageWindow.total || inputMessages.some((row, index) => row !== source[from + index])) return undefined
  const record = shown as unknown as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length > NATIVE_JSON.keys - 2) return undefined
  let nonVolatileIndex = 0
  let presentVolatileCount = 0
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    const value = record[key]
    if (value === undefined) continue
    if (NATIVE_VOLATILE_SET.has(key)) {
      if (key !== 'messages' && key !== 'sync') presentVolatileCount++
      continue
    }
    if (nonVolatileIndex >= cached.nonVolatileKeys.length || cached.nonVolatileKeys[nonVolatileIndex] !== key) return undefined
    if (!isStaticSame(cached.nonVolatileValues[nonVolatileIndex], value, key, cached.nonVolatilePrints)) return undefined
    nonVolatileIndex++
  }
  if (nonVolatileIndex !== cached.nonVolatileKeys.length || presentVolatileCount !== cached.presentVolatileKeys.length) return undefined
  for (let i = 0; i < cached.presentVolatileKeys.length; i++) {
    if (record[cached.presentVolatileKeys[i]!] === undefined) return undefined
  }
  const nextLiveText = shown.liveText
  if (typeof nextLiveText !== 'string') return undefined
  let nextLiveTextJsonBytes = cached.liveTextJsonBytes
  let nextLiveTextUtf8 = cached.liveTextUtf8
  if (nextLiveText !== cached.liveText) {
    if (!nextLiveText.startsWith(cached.liveText)) return undefined
    const suffix = nextLiveText.slice(cached.liveText.length)
    if (/\p{Surrogate}/u.test(suffix)) return undefined
    nextLiveTextUtf8 = cached.liveTextUtf8 + Buffer.byteLength(suffix)
    if (nextLiveTextUtf8 > NATIVE_JSON.stringBytes) return undefined
    nextLiveTextJsonBytes = cached.liveTextJsonBytes + Buffer.byteLength(JSON.stringify(suffix)) - 2
  }
  const nextLiveReasoning = shown.liveReasoning
  let nextLiveReasoningJsonBytes = cached.liveReasoningJsonBytes
  let nextLiveReasoningUtf8 = cached.liveReasoningUtf8
  if (cached.liveReasoning !== undefined) {
    if (typeof nextLiveReasoning !== 'string') return undefined
    if (nextLiveReasoning !== cached.liveReasoning) {
      if (!nextLiveReasoning.startsWith(cached.liveReasoning)) return undefined
      const suffix = nextLiveReasoning.slice(cached.liveReasoning.length)
      if (/\p{Surrogate}/u.test(suffix)) return undefined
      nextLiveReasoningUtf8 = cached.liveReasoningUtf8 + Buffer.byteLength(suffix)
      if (nextLiveReasoningUtf8 > NATIVE_JSON.stringBytes) return undefined
      nextLiveReasoningJsonBytes = cached.liveReasoningJsonBytes + Buffer.byteLength(JSON.stringify(suffix)) - 2
    }
  } else if (nextLiveReasoning !== undefined) return undefined
  if (!nativeJsonFits(sync, 1)) return undefined
  let nextOtherBytes = bytes(sync)
  for (let i = 0; i < cached.presentVolatileKeys.length; i++) {
    const key = cached.presentVolatileKeys[i]!
    if (key === 'liveText' || key === 'liveReasoning') continue
    const value = record[key]
    if (!nativeJsonFits(value, 1)) return undefined
    nextOtherBytes += bytes(value)
  }
  const delta =
    nextLiveTextJsonBytes
    - cached.liveTextJsonBytes
    + (nextLiveReasoningJsonBytes - cached.liveReasoningJsonBytes)
    + (nextOtherBytes - cached.otherVolatileBytes)
  const nextStateUsed = cached.stateUsed + delta
  if (nextStateUsed > cached.stateBudget) return undefined
  if (delta < 0 && (cached.clipped.length > 0 || cached.messageWindow.start > 0)) return undefined
  const nextWindowBudget = Math.max(WINDOW_BYTES, nextStateUsed + MESSAGE_BYTES)
  if (nextStateUsed + cached.messagesBytes > nextWindowBudget) return undefined
  // Advance the cached live baseline so subsequent streaming ticks only measure the new suffix.
  cached.liveText = nextLiveText
  cached.liveTextJsonBytes = nextLiveTextJsonBytes
  cached.liveTextUtf8 = nextLiveTextUtf8
  cached.liveReasoning = nextLiveReasoning
  cached.liveReasoningJsonBytes = nextLiveReasoningJsonBytes
  cached.liveReasoningUtf8 = nextLiveReasoningUtf8
  cached.otherVolatileBytes = nextOtherBytes
  cached.stateUsed = nextStateUsed
  const out: Record<string, unknown> = { ...cached.baseState }
  for (let i = 0; i < cached.presentVolatileKeys.length; i++) {
    const key = cached.presentVolatileKeys[i]!
    out[key] = record[key]
  }
  out.messages = cached.taken
  out.messageWindow = cached.messageWindow
  out.sync = sync
  return out as unknown as TaskDetail
}

/**
 * Shapes an already-projected detail into a bounded native window for SSE streaming of long sessions without
 * JSON.stringify/JSON.parse round-trips so frozen messages keep their delta digest cache warm. Returns `undefined`
 * when required fields (such as large approvals) exceed the native decoder budget.
 *
 * Caches the shaped window keyed by `(instanceId, sessionId, cacheScope)` so pure live-text/reasoning SSE ticks reuse
 * the frozen message window in O(suffix) time without re-measuring unchanged state or messages.
 *
 * With `view`, `shown` comes without its rows, and only those the window reaches are projected.
 */
export function shapeNativeTaskDetail(
  shown: TaskDetail,
  sync: { instanceId: string; revision: number; hostTime?: string },
  cacheScope = '',
  view?: RowView,
): TaskDetail | undefined {
  const source = view?.source ?? shown.messages
  const sessionId = shown.summary?.id
  const cacheKey = sessionId !== undefined ? `${sync.instanceId}\0${sessionId}\0${cacheScope}` : undefined
  if (cacheKey !== undefined) {
    const cached = NATIVE_SHAPE_CACHE.get(cacheKey)
    if (cached) {
      const fast = tryFastShapeNative(cached, shown, sync, source)
      if (fast !== undefined) {
        NATIVE_SHAPE_CACHE.delete(cacheKey)
        NATIVE_SHAPE_CACHE.set(cacheKey, cached)
        return fast
      }
    }
  }
  try {
    const built = buildTailWindow(shown, sync, view && { total: source.length, at: view.row })
    const inputMessages = source.slice(Math.max(0, built.messageWindow.start - 1))
    const canCache =
      cacheKey !== undefined
      && typeof shown.liveText === 'string'
      && !/\p{Surrogate}/u.test(shown.liveText)
      && (shown.liveReasoning === undefined || (typeof shown.liveReasoning === 'string' && !/\p{Surrogate}/u.test(shown.liveReasoning)))
      && built.clipped.every(key => !NATIVE_VOLATILE_SET.has(key))
      && inputMessages.every(message => isDeepFrozen(message))
    if (canCache) {
      const record = shown as unknown as Record<string, unknown>
      const nonVolatileKeys: string[] = []
      const nonVolatileValues: unknown[] = []
      const nonVolatilePrints = new Map<string, string>()
      const presentVolatileKeys: string[] = []
      let otherVolatileBytes = bytes(sync)
      let volatileIntact = true
      for (const key of Object.keys(record)) {
        const value = record[key]
        if (value === undefined) continue
        if (NATIVE_VOLATILE_SET.has(key)) {
          if (key === 'messages' || key === 'sync') continue
          if (built.state[key] !== value) {
            volatileIntact = false
            break
          }
          presentVolatileKeys.push(key)
          if (key !== 'liveText' && key !== 'liveReasoning') otherVolatileBytes += bytes(value)
        } else {
          nonVolatileKeys.push(key)
          nonVolatileValues.push(value)
          if (value !== null && typeof value === 'object' && !isDeepFrozen(value) && !(Array.isArray(value) && value.length === 0)) {
            nonVolatilePrints.set(key, JSON.stringify(value) ?? '')
          }
        }
      }
      if (volatileIntact) {
        const baseState: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(built.state)) {
          if (!NATIVE_VOLATILE_SET.has(key)) baseState[key] = value
        }
        const frozenTaken = Object.freeze(built.taken)
        const entry: CachedNativeShape = {
          inputMessages,
          nonVolatileKeys,
          nonVolatileValues,
          nonVolatilePrints,
          presentVolatileKeys,
          baseState,
          clipped: built.clipped,
          stateUsed: built.stateUsed,
          stateBudget: built.stateBudget,
          liveText: shown.liveText,
          liveTextJsonBytes: Buffer.byteLength(JSON.stringify(shown.liveText)),
          liveTextUtf8: Buffer.byteLength(shown.liveText),
          liveReasoning: shown.liveReasoning,
          liveReasoningJsonBytes: shown.liveReasoning === undefined ? 0 : Buffer.byteLength(JSON.stringify(shown.liveReasoning)),
          liveReasoningUtf8: shown.liveReasoning === undefined ? 0 : Buffer.byteLength(shown.liveReasoning),
          otherVolatileBytes,
          taken: frozenTaken,
          messagesBytes: built.messagesBytes,
          messageWindow: built.messageWindow,
        }
        NATIVE_SHAPE_CACHE.delete(cacheKey)
        NATIVE_SHAPE_CACHE.set(cacheKey, entry)
        while (NATIVE_SHAPE_CACHE.size > NATIVE_SHAPE_CACHE_LIMIT) {
          const oldest = NATIVE_SHAPE_CACHE.keys().next().value
          if (oldest === undefined) break
          NATIVE_SHAPE_CACHE.delete(oldest)
        }
        return { ...built.parts, messages: frozenTaken, sync } as unknown as TaskDetail
      }
    }
    return { ...built.parts, sync } as unknown as TaskDetail
  } catch {
    return undefined
  }
}

/**
 * The messages just before `before`, newest kept, under the window's budget. `following` names the message at
 * `before`, so a reader can tell whether this range joins what it holds.
 */
function earlierRange(
  detail: TaskDetail,
  project: (detail: TaskDetail) => TaskDetail,
  before: number,
  sync: { instanceId: string; revision: number },
): string {
  const total = detail.messages.length
  if (before > total) changed()
  const from = Math.max(0, before - RANGE_MESSAGES)
  // Sizes count only what this device may see.
  const shown = project({
    summary: detail.summary,
    messages: detail.messages.slice(from, before),
    approvals: [],
    liveText: '',
    cursor: detail.cursor,
  }).messages
  const rawFollowing = detail.messages[before]
  const following = rawFollowing
    ? sentMessage(
        project({
          summary: detail.summary,
          messages: [rawFollowing],
          approvals: [],
          liveText: '',
          cursor: detail.cursor,
        }).messages[0]!,
        MESSAGE_BYTES,
      ).value.id
    : undefined
  const head = { bodyFormat: 'messages-v1', sessionId: detail.summary.id }
  let used = bytes({ ...head, messages: [], messageWindow: { start: before, total }, following, sync }) + MARKER_BYTES
  const taken: Message[] = []
  for (let index = shown.length - 1; index >= 0; index--) {
    const { value, size } = sentMessage(shown[index]!, MESSAGE_BYTES)
    if (taken.length && used + size + 1 > WINDOW_BYTES) break
    taken.push(value)
    used += size + 1
  }
  taken.reverse()
  return JSON.stringify({
    ...head,
    messages: taken,
    messageWindow: { start: before - taken.length, total },
    ...(following !== undefined ? { following } : {}),
    sync,
  })
}

function messageField(message: Message, field: (typeof FIELDS)[number]): string {
  if (field === 'text') return message.text
  if (field === 'reasoning') return message.reasoning ?? ''
  if (field === 'input') return message.tool?.input ?? ''
  if (field === 'output') return message.tool?.output ?? ''
  const { text: _text, ...details } = message
  return JSON.stringify(details, null, 2)
}

/**
 * Without a row: the usual detail when the phone can hold it whole, otherwise its newest messages with the rest shaped
 * to fit; `before` reads the messages before an index. Never a page. A row reads one field of one message page by page.
 */
export function transcriptResponse(
  detail: TaskDetail,
  project: (detail: TaskDetail) => TaskDetail,
  instanceId: string,
  revision: number,
  query: URLSearchParams,
  match: string | undefined,
  selected?: { index: number; count: number },
): string {
  return transcriptResponseEntity(detail, project, instanceId, revision, query, match, selected).body
}

/** Same response as `transcriptResponse`, plus a content ETag for ordinary full/windowed detail reads (`row == null && before == null`). */
export function transcriptResponseEntity(
  detail: TaskDetail,
  project: (detail: TaskDetail) => TaskDetail,
  instanceId: string,
  revision: number,
  query: URLSearchParams,
  match: string | undefined,
  selected?: { index: number; count: number },
): Pick<DetailEntity, 'body'> & { etag?: string } {
  const row = query.get('row')
  const fields = query.get('fields') ?? 'text'
  const part = pageNumber(query.get('part') ?? '0')
  const tail = query.get('window')
  const before = query.get('before')
  if (!(FIELDS as readonly string[]).includes(fields)) invalid()
  if (tail !== null && (tail !== 'tail' || row !== null || before !== null)) invalid()
  if (before !== null && row !== null) invalid()
  if (!row && (part || fields !== 'text' || match)) invalid()
  const count = selected?.count ?? detail.messages.length
  const sync = { instanceId, revision }
  if (before !== null) {
    const index = pageNumber(before)
    if (index === 0) invalid()
    return { body: earlierRange(detail, project, index, sync) }
  }
  if (row === null) {
    // Size decisions must only depend on content the device is allowed to see.
    const row = { summary: detail.summary, approvals: [], liveText: '', cursor: detail.cursor }
    const rows: ShownRows = { total: count, at: index => project({ ...row, messages: [detail.messages[index]!] }).messages[0]! }
    const state = project({ ...detail, messages: [] })
    if (tail === null && count <= NATIVE_JSON.items && !taskTextExceeds(state, NATIVE_JSON.body - SLACK_BYTES, rowsFrom(count, rows.at))) {
      const shown = project(detail)
      const { sync: _ignoredSync, ...withoutSync } = shown
      const entity = appendSyncWithEtag(withoutSync, sync)
      let fits = entity.cachedEntry?.nativeWholeFits
      if (fits === undefined) {
        const whole = { ...withoutSync, sync }
        fits = Buffer.byteLength(entity.body) + nativeJsonGrowth(whole) <= NATIVE_JSON.body - SLACK_BYTES && nativeJsonFits(whole)
        if (entity.cachedEntry) entity.cachedEntry.nativeWholeFits = fits
      }
      if (fits) return entity
    }
    return tailWindowEntity(state, sync, rows)
  }
  const index = selected?.index ?? (row === 'state' ? -1 : row === 'latest' ? count - 1 : pageNumber(row))
  if (index >= count) changed()
  let value: string, identity: string, role: string
  if (index < 0) {
    const { messages: _messages, ...state } = project({ ...detail, messages: [] })
    value = JSON.stringify(state, null, 2)
    identity = 'state'
    role = 'state'
  } else {
    const message = project({ ...detail, messages: [detail.messages[selected ? 0 : index]!], approvals: [] }).messages[0]!
    value = messageField(message, fields as (typeof FIELDS)[number])
    identity = message.id
    role = message.role
  }
  const requestedUnits = query.get('pageUnits')
  const pageUnits =
    requestedUnits !== null && /^\d+$/u.test(requestedUnits)
      ? Math.max(PAGE_UNITS, Math.min(MAX_PAGE_UNITS, Number(requestedUnits)))
      : PAGE_UNITS
  const parts = Math.max(1, Math.ceil(value.length / pageUnits))
  if (part >= parts) changed()
  // Only multi-part values need an identity for continuation. Bind the exact record, field and projected content.
  const version =
    parts > 1
      ? createHash('sha256')
          .update(JSON.stringify([instanceId, detail.summary.id, identity, fields, ...(pageUnits === PAGE_UNITS ? [] : [pageUnits])]))
          .update(value, 'utf16le')
          .digest('hex')
      : undefined
  if (part > 0 && !match) invalid()
  if (match && (!version || match !== '"' + version + '"')) changed()
  const start = boundary(value, part * pageUnits)
  const end = boundary(value, Math.min(value.length, (part + 1) * pageUnits))
  const slice = value.slice(start, end)
  // A legacy JS string may contain an isolated surrogate. Swift can display its reversible JSON spelling.
  const escaped = /[\uD800-\uDFFF]/u.test(slice)
  return {
    body: JSON.stringify({
      bodyFormat: 'transcript-v1',
      instanceId,
      sessionId: detail.summary.id,
      revision,
      index,
      count,
      role,
      ...(index >= 0 ? { messageId: identity } : {}),
      fields,
      part,
      parts,
      version,
      ...(escaped ? { encoding: 'json-string' } : {}),
      text: escaped ? JSON.stringify(slice) : slice,
    }),
  }
}
