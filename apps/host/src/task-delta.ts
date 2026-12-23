import { createHash } from 'node:crypto'
import {
  MAX_TASK_DELTA_BYTES,
  MAX_TASK_TEXT_BYTES,
  scalarUtf8Length,
  TASK_DELTA_PROTOCOL,
  TASK_MESSAGES_PROTOCOL,
  taskDelta,
  taskMessages,
  type Message,
  type TaskDeltaEvent,
  type TaskDetail,
  type TaskMessageChanges,
  type TaskMessagesEvent,
  type TaskStateEvent,
  type TaskStreamProtocol,
  type TaskStreamStamp,
} from '@latch-code/protocol'
import { isDeepFrozen } from './task-content.ts'

const frozenMessageDigest = new WeakMap<Message, string>()
const frozenArrayHistory = new WeakMap<readonly Message[], { ids: ReadonlySet<string>; signature: string }>()
const STEP_TABLE_BYTES = 512 * 1024

/**
 * Hashes one message's full JSON shape, caching only deep-frozen immutable messages so streaming chunks do not
 * re-serialize and re-hash hundreds of settled tool rows while mutable objects are always hashed fresh.
 */
function messageDigest(message: Message): string {
  const cached = frozenMessageDigest.get(message)
  if (cached !== undefined) return cached
  if (!isDeepFrozen(message)) return createHash('sha256').update(JSON.stringify(message)).digest('hex')
  // A driver may clone an entire child when one step changes. Hash the immutable steps once, so the row and
  // its optional prefix index can share the work without serializing all tool output a second time.
  const child = message.subagent
  const hash = createHash('sha256')
  if (child?.steps.length && child.steps.length * ROW_OVERHEAD_BYTES <= STEP_TABLE_BYTES) {
    hash.update('subagent\0')
    hash.update(JSON.stringify({ ...message, subagent: { ...child, steps: child.steps.map(messageDigest) } }))
  } else hash.update(JSON.stringify(message))
  const digest = hash.digest('hex')
  frozenMessageDigest.set(message, digest)
  return digest
}

/**
 * Cached digest chain for a frozen array whose every element is deep-frozen (such as a cached native tail window).
 * Returns `null` when `liveMessageId` appears in `rows`, or `undefined` when the array cannot be cached.
 */
function frozenArraySignature(rows: readonly Message[], liveMessageId: string): string | null | undefined {
  if (!Object.isFrozen(rows)) return undefined
  let cached = frozenArrayHistory.get(rows)
  if (!cached) {
    const ids = new Set<string>()
    const hash = createHash('sha256')
    hash.update(String(rows.length))
    for (const row of rows) {
      if (!isDeepFrozen(row)) return undefined
      ids.add(row.id)
      hash.update('\0')
      hash.update(messageDigest(row))
    }
    cached = { ids, signature: rows.length === 0 ? '' : hash.digest('hex') }
    frozenArrayHistory.set(rows, cached)
  }
  return cached.ids.has(liveMessageId) ? null : cached.signature
}

/** Use the same digest chain for either row table or a text-only scan. */
function messagesSignature<T>(rows: readonly T[], digestOf: (row: T) => string | undefined): string | undefined {
  if (rows.length === 0) return ''
  const hash = createHash('sha256')
  hash.update(String(rows.length))
  for (const row of rows) {
    const digest = digestOf(row)
    if (digest === undefined) return
    hash.update('\0')
    hash.update(digest)
  }
  return hash.digest('hex')
}

interface Projection {
  revision: number
  runId: string
  liveMessageId: string
  signature: string
  text: string
  reasoning: string | undefined
  textBytes: number
  reasoningBytes: number | undefined
  bytes: number
}

const BODY_OVERHEAD_BYTES = 512
// Two bytes per character of a SHA-256 hex digest, plus the array slots and identity token.
const ROW_OVERHEAD_BYTES = 192

/**
 * What a `delta-v2` reader last received, keeping a frozen row's identity token, its ID and digest. The rows
 * themselves are not kept. The signature is shared if these exact rows remain the same for another text frame.
 */
interface RowTable {
  ids: readonly string[]
  tokens: readonly number[]
  digests: readonly string[]
  signature?: string
  bytes: number
}
interface Body {
  rows: RowTable
  fields: ReadonlyMap<string, string>
  bytes: number
}
/** A projection's body and the messages it was taken from, which only the broadcast under way holds. */
interface BodyCapture {
  rows: readonly Message[]
  body: Body
}
/** Both parts of one authorized projection, each computed at most once per broadcast. */
interface Capture {
  text?: Projection | undefined
  body?: BodyCapture
  steps?: StepTable
}
interface StepTable {
  digests: ReadonlyMap<number, readonly string[]>
  bytes: number
}
interface Baseline {
  stateSeq: number
  revision: number
  text: Projection | undefined
  body: Body | undefined
  steps?: StepTable
  bytes: number
}
/** Local to one synchronous broadcast, keyed by the already-authorized projection. */
export type TaskDeltaBatch = Map<TaskStateEvent, Capture>

/** One snapshot per retained subscription, with independent count, total-byte and per-entry limits. */
export class TaskDeltaCache {
  private readonly entries = new Map<string, Baseline>()
  private retainedBytes = 0
  constructor(private readonly limits = { maxEntries: 128, maxBytes: 33_554_432, perEntryBytes: 4_194_304 }) {}
  get size(): number {
    return this.entries.size
  }
  get bytes(): number {
    return this.retainedBytes
  }
  get(id: string): Baseline | undefined {
    return this.entries.get(id)
  }
  clear(id: string): void {
    const previous = this.entries.get(id)
    if (previous) this.retainedBytes -= previous.bytes
    this.entries.delete(id)
  }
  canFitRows(id: string, count: number): boolean {
    const previous = this.get(id)
    if (!previous && this.size >= this.limits.maxEntries) return false
    const previousBytes = previous?.bytes ?? 0
    const bytes = BODY_OVERHEAD_BYTES + count * ROW_OVERHEAD_BYTES
    return bytes <= this.limits.perEntryBytes && bytes <= this.limits.maxBytes - this.bytes + previousBytes
  }
  put(id: string, value: Baseline | undefined): void {
    this.clear(id)
    if (!value || this.size >= this.limits.maxEntries) return
    const limit = Math.min(this.limits.perEntryBytes, this.limits.maxBytes - this.bytes)
    // An optional step index must never evict a message or text baseline that would otherwise fit.
    if (value.bytes > limit && value.steps) {
      const { steps, ...base } = value
      value = { ...base, bytes: base.bytes - steps.bytes }
    }
    if (value.bytes > limit) {
      // The text baseline can still fit when the row table cannot. A later row change gets a full state.
      if (!value.text || value.text.bytes > limit) return
      value = { ...value, body: undefined, bytes: value.text.bytes }
    }
    this.entries.set(id, value)
    this.retainedBytes += value.bytes
  }
}

/** Unknown fields remain in this immutable signature. Only the documented scalar append/clock fields are removed. */
function capture(event: TaskStateEvent, rows?: RowTable): Projection | undefined {
  const { detail, revision, hostTime: _hostTime, stream: _stream, ...envelope } = event
  const { liveText, liveReasoning, cursor: _cursor, lastOutputAt: _output, sync, summary, messages, ...facts } = detail
  const { updatedAt: _updated, live, ...summaryFacts } = summary
  if (summary.status !== 'running' || !summary.runId || (live !== undefined && live.runId !== summary.runId) || !detail.liveMessageId)
    return
  const textBytes = scalarUtf8Length(liveText)
  const reasoningBytes = liveReasoning === undefined ? undefined : scalarUtf8Length(liveReasoning)
  if (
    textBytes === undefined
    || textBytes > MAX_TASK_TEXT_BYTES
    || (liveReasoning !== undefined && (reasoningBytes === undefined || reasoningBytes > MAX_TASK_TEXT_BYTES))
  )
    return
  const liveMessageId = detail.liveMessageId
  let history: string | undefined
  if (rows) {
    history = rows.ids.includes(liveMessageId) ? undefined : (rows.signature ??= messagesSignature(rows.digests, digest => digest)!)
  } else {
    const fast = frozenArraySignature(messages, liveMessageId)
    if (fast === null) return
    history =
      fast !== undefined
        ? fast
        : messagesSignature(messages, message => (message.id === liveMessageId ? undefined : messageDigest(message)))
  }
  if (history === undefined) return
  const { lastEventAt: _event, lastOutputAt: _liveOutput, ...liveFacts } = live ?? {}
  const { instanceId: _instance, revision: _revision, hostTime: _time, ...syncFacts } = sync ?? {}
  const serialized = JSON.stringify([
    envelope,
    facts,
    history,
    summaryFacts,
    live ? liveFacts : null,
    sync ? syncFacts : null,
    liveReasoning !== undefined,
  ])
  // Bound the retained history per reader. Hash the complete projection, including unknown fields and earlier edits.
  const signature = serialized.length > 32_768 ? createHash('sha256').update(serialized).digest('hex') : serialized
  return {
    revision,
    runId: summary.runId,
    liveMessageId: detail.liveMessageId,
    signature,
    text: liveText,
    reasoning: liveReasoning,
    textBytes,
    reasoningBytes,
    bytes: 2 * (signature.length + summary.runId.length + liveMessageId.length + liveText.length + (liveReasoning?.length ?? 0)) + 512,
  }
}

const FIELD_PRINT_CHARS = 1024
const FROZEN_FIELD_PRINTS = new WeakMap<object, string>()

/** A field's JSON itself when short, its SHA-256 otherwise: equal prints mean equal JSON. */
function fieldPrint(value: unknown): string | undefined {
  const cacheable = value !== null && typeof value === 'object' && isDeepFrozen(value)
  if (cacheable) {
    const hit = FROZEN_FIELD_PRINTS.get(value)
    if (hit !== undefined) return hit
  }
  const json = JSON.stringify(value) as string | undefined
  if (json === undefined) return
  const print = json.length <= FIELD_PRINT_CHARS ? json : `#${createHash('sha256').update(json).digest('hex')}`
  if (cacheable) FROZEN_FIELD_PRINTS.set(value, print)
  return print
}

/**
 * A token per deep-frozen message object: equal tokens mean the same object, unchanged since it cannot change. Held
 * weakly, so a baseline remembers a row it sent without keeping the row alive.
 */
const frozenRowTokens = new WeakMap<Message, number>()
const frozenArrayTables = new WeakMap<readonly Message[], RowTable>()
let nextRowToken = 1

function rowTable(rows: readonly Message[]): RowTable {
  const ids: string[] = []
  const tokens: number[] = []
  const digests: string[] = []
  // Reserve room for the history signature computed on the first text frame.
  let bytes = 128
  for (const message of rows) {
    let token = frozenRowTokens.get(message) ?? 0
    if (!token && isDeepFrozen(message)) frozenRowTokens.set(message, (token = nextRowToken++))
    ids.push(message.id)
    tokens.push(token)
    digests.push(messageDigest(message))
    bytes += ROW_OVERHEAD_BYTES + 2 * message.id.length
  }
  return { ids, tokens, digests, bytes }
}

function body(detail: TaskDetail, previous: RowTable | undefined): BodyCapture {
  const arrayFrozen = isDeepFrozen(detail.messages)
  if (arrayFrozen) {
    const cachedTable = frozenArrayTables.get(detail.messages)
    if (cachedTable) {
      const fields = new Map<string, string>()
      let bytes = BODY_OVERHEAD_BYTES + cachedTable.bytes
      for (const [key, value] of Object.entries(detail)) {
        if (key === 'messages' || key === 'sync') continue
        const print = fieldPrint(value)
        if (print === undefined) continue
        fields.set(key, print)
        bytes += 2 * (key.length + print.length) + 32
      }
      return { rows: detail.messages, body: { rows: cachedTable, fields, bytes } }
    }
  }
  // Readers sharing a broadcast must see the same row order even if a driver reuses its own array.
  const rows = arrayFrozen ? detail.messages : detail.messages.slice()
  const unchanged =
    previous?.ids.length === rows.length && rows.every((message, index) => previous.tokens[index] === frozenRowTokens.get(message))
  const table = unchanged ? previous : rowTable(rows)
  if (arrayFrozen) frozenArrayTables.set(detail.messages, table)
  const fields = new Map<string, string>()
  let bytes = BODY_OVERHEAD_BYTES + table.bytes
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'messages' || key === 'sync') continue
    // A field JSON leaves out (`undefined`) reads as absent, as on a complete frame.
    const print = fieldPrint(value)
    if (print === undefined) continue
    fields.set(key, print)
    bytes += 2 * (key.length + print.length) + 32
  }
  return { rows, body: { rows: table, fields, bytes } }
}

/**
 * The changes from `previous` to `next` (whose messages are `rows`), or undefined when sending them would be no
 * smaller than the complete state. A row identical to the one sent and deep-frozen costs one comparison; another row
 * is compared by digest.
 */
function messageChanges(previous: RowTable, next: RowTable, rows: readonly Message[]): TaskMessageChanges | undefined {
  if (previous === next) return { from: next.ids.length, keep: next.ids.length, update: [], append: [] }
  const limit = Math.min(previous.ids.length, rows.length)
  const update: TaskMessageChanges['update'] = []
  let keep = 0
  for (; keep < limit; keep++) {
    const token = next.tokens[keep]!
    if (token !== 0 && token === previous.tokens[keep]) continue
    if (previous.ids[keep] !== next.ids[keep]) break
    if (previous.digests[keep] !== next.digests[keep]) update.push({ index: keep, message: rows[keep]! })
  }
  const append = rows.slice(keep)
  // Mostly new rows: the complete state costs about the same and resets every reader-side assumption.
  if (2 * (update.length + append.length) > rows.length + 16) return
  return { from: previous.ids.length, keep, update, append }
}

/** Bound the extra work and retained hashes per reader. Prefer the newest subagents; no step bodies are retained. */
function stepTable(capture: BodyCapture, previous: Baseline | undefined): StepTable {
  const rows = capture.body.rows
  if (previous?.steps && previous.body?.rows === rows) return previous.steps
  const digests = new Map<number, readonly string[]>()
  let bytes = 128
  for (let i = capture.rows.length - 1; i >= 0; i--) {
    const steps = capture.rows[i]!.subagent?.steps
    if (!steps?.length) continue
    const cost = 128 + steps.length * ROW_OVERHEAD_BYTES
    if (bytes + cost > STEP_TABLE_BYTES) continue
    const cached = previous?.body?.rows.digests[i] === rows.digests[i] ? previous?.steps?.digests.get(i) : undefined
    digests.set(i, cached ?? steps.map(messageDigest))
    bytes += cost
  }
  return { digests, bytes }
}

/** The row's metadata always replaces the previous metadata. Only an identical prefix of steps can be reused. */
function omitUnchangedSteps(changes: TaskMessageChanges, before: StepTable, after: StepTable, start: number): void {
  for (const change of changes.update) {
    const { message, index } = change
    const child = message.subagent
    if (!child || message.role !== 'tool' || index < start) continue
    const previous = before.digests.get(index)
    const current = after.digests.get(index)
    if (!previous || !current) continue
    let keep = 0
    while (keep < previous.length && previous[keep] === current[keep]) keep++
    if (keep === 0) continue
    const lastId = child.steps[keep - 1]!.id
    if (!lastId || lastId.length > 256) continue
    const suffix = child.steps.slice(keep)
    if (suffix.some(step => !step.id || step.id.length > 256)) continue
    change.steps = { from: previous.length, keep, lastId }
    change.message = { ...message, subagent: { ...child, steps: suffix } }
  }
}

/** Called only after the current device projection is authorized. No shared event is stamped or mutated. */
export class TaskDeltaStream {
  private stateSeq = 0
  private historyStart = 0
  constructor(
    readonly subscriptionId: string,
    private readonly cache: TaskDeltaCache,
    readonly protocol: TaskStreamProtocol = TASK_DELTA_PROTOCOL,
    private readonly stepChanges = false,
  ) {}
  /** A paged full frame establishes which rows this connection actually holds, independently of HTTP history. */
  setHistoryStart(start: number): void {
    this.historyStart = start
  }
  clear(): void {
    this.cache.clear(this.subscriptionId)
  }

  encode(event: TaskStateEvent, batch?: TaskDeltaBatch): TaskStateEvent | TaskDeltaEvent | TaskMessagesEvent {
    // Reaching this bound is not practically possible, but it must never produce an unsafe integer on the wire.
    if (this.stateSeq >= Number.MAX_SAFE_INTEGER) {
      this.clear()
      return event
    }
    const messages = this.protocol === TASK_MESSAGES_PROTOCOL
    const previous = this.cache.get(this.subscriptionId)
    const nextSeq = ++this.stateSeq
    let captured = batch?.get(event)
    if (!captured) {
      captured = {}
      batch?.set(event, captured)
    }
    if (messages && !captured.body && this.cache.canFitRows(this.subscriptionId, event.detail.messages.length))
      captured.body = body(event.detail, previous?.body?.rows)
    if (!('text' in captured)) captured.text = capture(event, captured.body?.body.rows)
    const next = captured.text,
      nextCapture = messages ? captured.body : undefined,
      nextBody = nextCapture?.body
    const stream: TaskStreamStamp = { protocol: this.protocol, subscriptionId: this.subscriptionId, stateSeq: nextSeq }
    let incremental: TaskDeltaEvent | TaskMessagesEvent | undefined
    const textPrevious = previous?.text
    if (
      textPrevious
      && next
      && next.revision >= textPrevious.revision
      && next.signature === textPrevious.signature
      && next.text.startsWith(textPrevious.text)
      && (next.reasoning === undefined
        ? textPrevious.reasoning === undefined
        : textPrevious.reasoning !== undefined && next.reasoning.startsWith(textPrevious.reasoning))
    ) {
      const text = { offset: textPrevious.textBytes, append: next.text.slice(textPrevious.text.length) }
      const reasoning =
        next.reasoning === undefined
          ? null
          : { offset: textPrevious.reasoningBytes!, append: next.reasoning.slice(textPrevious.reasoning!.length) }
      const growth = next.textBytes - textPrevious.textBytes + ((next.reasoningBytes ?? 0) - (textPrevious.reasoningBytes ?? 0))
      if (growth <= MAX_TASK_DELTA_BYTES)
        incremental = taskDelta({
          type: 'task-delta',
          instanceId: event.instanceId,
          sessionId: event.sessionId,
          revision: event.revision,
          hostTime: event.hostTime,
          stream,
          baseSeq: previous.stateSeq,
          runId: next.runId,
          liveMessageId: next.liveMessageId,
          text,
          reasoning,
          cursor: event.detail.cursor,
          updatedAt: event.detail.summary.updatedAt,
          lastOutputAt: event.detail.lastOutputAt ?? null,
          live: event.detail.summary.live
            ? {
                lastEventAt: event.detail.summary.live.lastEventAt,
                lastOutputAt: event.detail.summary.live.lastOutputAt ?? null,
              }
            : null,
        })
    }
    const steps = this.stepChanges && nextCapture ? (captured.steps ??= stepTable(nextCapture, previous)) : undefined
    if (!incremental && nextCapture && previous?.body && event.hostTime !== undefined && event.revision >= previous.revision)
      incremental = messagesFrame(event, stream, previous, nextCapture, steps, this.historyStart)
    const bytes = (next?.bytes ?? 0) + (nextBody?.bytes ?? 0) + (steps?.bytes ?? 0)
    this.cache.put(
      this.subscriptionId,
      next || nextBody ? { stateSeq: nextSeq, revision: event.revision, text: next, body: nextBody, steps, bytes } : undefined,
    )
    return incremental ?? { ...event, stream }
  }
}

/** Everything in `set` and every message comes from this reader's own projection `event`; nothing else is sent. */
function messagesFrame(
  event: TaskStateEvent,
  stream: TaskStreamStamp,
  baseline: Baseline,
  captured: BodyCapture,
  steps: StepTable | undefined,
  historyStart: number,
): TaskMessagesEvent | undefined {
  const previous = baseline.body!
  const next = captured.body
  const changes = messageChanges(previous.rows, next.rows, captured.rows)
  if (!changes) return
  if (steps && baseline.steps) omitUnchangedSteps(changes, baseline.steps, steps, historyStart)
  const detail = event.detail as unknown as Record<string, unknown>
  const set: Record<string, unknown> = {}
  for (const [key, print] of next.fields) if (previous.fields.get(key) !== print) set[key] = detail[key]
  const unset = [...previous.fields.keys()].filter(key => !next.fields.has(key))
  // A valid stored row (e.g. a turn-prefixed ACP tool ID) can exceed the wire limits for a change.
  return taskMessages({
    type: 'task-messages',
    instanceId: event.instanceId,
    sessionId: event.sessionId,
    revision: event.revision,
    hostTime: event.hostTime!,
    stream,
    baseSeq: baseline.stateSeq,
    set,
    unset,
    messages: changes,
  })
}
