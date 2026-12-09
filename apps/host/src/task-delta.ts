import { createHash } from 'node:crypto'
import {
  MAX_TASK_DELTA_BYTES,
  MAX_TASK_TEXT_BYTES,
  scalarUtf8Length,
  TASK_DELTA_PROTOCOL,
  TASK_MESSAGES_PROTOCOL,
  taskDelta,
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

/**
 * Hashes one message's full JSON shape, caching only deep-frozen immutable messages so streaming chunks do not
 * re-serialize and re-hash hundreds of settled tool rows while mutable objects are always hashed fresh.
 */
function messageDigest(message: Message): string {
  if (Object.isFrozen(message)) {
    const cached = frozenMessageDigest.get(message)
    if (cached !== undefined) return cached
    const digest = createHash('sha256').update(JSON.stringify(message)).digest('hex')
    frozenMessageDigest.set(message, digest)
    return digest
  }
  return createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function messagesSignature(messages: readonly Message[]): string {
  if (messages.length === 0) return ''
  const hash = createHash('sha256')
  hash.update(String(messages.length))
  for (const message of messages) {
    hash.update('\0')
    hash.update(messageDigest(message))
  }
  return hash.digest('hex')
}

interface Projection {
  revision: number
  instanceId: string
  sessionId: string
  runId: string
  liveMessageId: string
  signature: string
  text: string
  reasoning: string | undefined
  textBytes: number
  reasoningBytes: number | undefined
  bytes: number
}

/**
 * What a `delta-v2` reader last received apart from the live text, as only what a comparison needs: each message's ID,
 * its digest, and for a deep-frozen one an identity token (an unchanged frozen row costs one comparison), plus a print
 * of every other top-level field but `sync`. The messages themselves are not kept, so `bytes` counts all that is.
 */
interface Body {
  ids: readonly string[]
  /** Per row: the frozen object's token from `frozenRowTokens`, or 0 for a row that is not deep-frozen. */
  tokens: readonly number[]
  digests: readonly string[]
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
}
interface Baseline {
  stateSeq: number
  revision: number
  text: Projection | undefined
  body: Body | undefined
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
  put(id: string, value: Baseline | undefined): void {
    this.clear(id)
    if (
      !value
      || value.bytes > this.limits.perEntryBytes
      || this.size >= this.limits.maxEntries
      || value.bytes > this.limits.maxBytes - this.bytes
    )
      return
    this.entries.set(id, value)
    this.retainedBytes += value.bytes
  }
}

/** Unknown fields remain in this immutable signature. Only the documented scalar append/clock fields are removed. */
function capture(event: TaskStateEvent): Projection | undefined {
  const { detail, revision, hostTime: _hostTime, stream: _stream, ...envelope } = event
  const { liveText, liveReasoning, cursor: _cursor, lastOutputAt: _output, sync, summary, messages, ...facts } = detail
  const { updatedAt: _updated, live, ...summaryFacts } = summary
  if (
    summary.status !== 'running'
    || !summary.runId
    || (live !== undefined && live.runId !== summary.runId)
    || !detail.liveMessageId
    || messages.some(message => message.id === detail.liveMessageId)
  )
    return
  const textBytes = scalarUtf8Length(liveText)
  const reasoningBytes = liveReasoning === undefined ? undefined : scalarUtf8Length(liveReasoning)
  if (
    textBytes === undefined
    || textBytes > MAX_TASK_TEXT_BYTES
    || (liveReasoning !== undefined && (reasoningBytes === undefined || reasoningBytes > MAX_TASK_TEXT_BYTES))
  )
    return
  const { lastEventAt: _event, lastOutputAt: _liveOutput, ...liveFacts } = live ?? {}
  const { instanceId: _instance, revision: _revision, hostTime: _time, ...syncFacts } = sync ?? {}
  const serialized = JSON.stringify([
    envelope,
    facts,
    messagesSignature(messages),
    summaryFacts,
    live ? liveFacts : null,
    sync ? syncFacts : null,
    liveReasoning !== undefined,
  ])
  // Bound the retained history per reader. Hash the complete projection, including unknown fields and earlier edits.
  const signature = serialized.length > 32_768 ? createHash('sha256').update(serialized).digest('hex') : serialized
  return {
    revision,
    instanceId: event.instanceId,
    sessionId: event.sessionId,
    runId: summary.runId,
    liveMessageId: detail.liveMessageId,
    signature,
    text: liveText,
    reasoning: liveReasoning,
    textBytes,
    reasoningBytes,
    bytes: 2 * (signature.length + liveText.length + (liveReasoning?.length ?? 0)) + 512,
  }
}

const FIELD_PRINT_CHARS = 1024
/** A field's JSON itself when short, its SHA-256 otherwise: equal prints mean equal JSON. */
function fieldPrint(value: unknown): string | undefined {
  const json = JSON.stringify(value) as string | undefined
  if (json === undefined) return
  return json.length <= FIELD_PRINT_CHARS ? json : `#${createHash('sha256').update(json).digest('hex')}`
}

/**
 * A token per deep-frozen message object: equal tokens mean the same object, unchanged since it cannot change. Held
 * weakly, so a baseline remembers a row it sent without keeping the row alive.
 */
const frozenRowTokens = new WeakMap<Message, number>()
let nextRowToken = 1

function body(detail: TaskDetail): BodyCapture {
  // A copy, since a driver may grow its own array while the broadcast is under way.
  const rows = detail.messages.slice()
  const ids: string[] = []
  const tokens: number[] = []
  const digests: string[] = []
  const fields = new Map<string, string>()
  let bytes = 512
  for (const message of rows) {
    // Only deep-frozen rows may be trusted by identity or a cached digest; any other row is hashed as it is now.
    let token = 0
    if (isDeepFrozen(message)) {
      token = frozenRowTokens.get(message) ?? 0
      if (!token) frozenRowTokens.set(message, (token = nextRowToken++))
    }
    const digest = token ? messageDigest(message) : createHash('sha256').update(JSON.stringify(message)).digest('hex')
    ids.push(message.id)
    tokens.push(token)
    digests.push(digest)
    // The ID and digest strings, the token and the array slots: everything kept for this row.
    bytes += 2 * (message.id.length + digest.length) + 64
  }
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'messages' || key === 'sync') continue
    // A field JSON leaves out (`undefined`) reads as absent, as on a complete frame.
    const print = fieldPrint(value)
    if (print === undefined) continue
    fields.set(key, print)
    bytes += 2 * (key.length + print.length) + 32
  }
  return { rows, body: { ids, tokens, digests, fields, bytes } }
}

/**
 * The changes from `previous` to `next` (whose messages are `rows`), or undefined when sending them would be no
 * smaller than the complete state. A row identical to the one sent and deep-frozen costs one comparison; another row
 * is compared by digest.
 */
function messageChanges(previous: Body, next: Body, rows: readonly Message[]): TaskMessageChanges | undefined {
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

/** Called only after the current device projection is authorized. No shared event is stamped or mutated. */
export class TaskDeltaStream {
  private stateSeq = 0
  constructor(
    readonly subscriptionId: string,
    private readonly cache: TaskDeltaCache,
    readonly protocol: TaskStreamProtocol = TASK_DELTA_PROTOCOL,
  ) {}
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
    if (!('text' in captured)) captured.text = capture(event)
    if (messages && !captured.body) captured.body = body(event.detail)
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
    if (!incremental && nextBody && previous?.body && event.hostTime !== undefined && event.revision >= previous.revision)
      incremental = messagesFrame(event, stream, previous.stateSeq, previous.body, nextCapture!)
    const bytes = (next?.bytes ?? 0) + (nextBody?.bytes ?? 0)
    this.cache.put(
      this.subscriptionId,
      next || nextBody ? { stateSeq: nextSeq, revision: event.revision, text: next, body: nextBody, bytes } : undefined,
    )
    return incremental ?? { ...event, stream }
  }
}

/** Everything in `set` and every message comes from this reader's own projection `event`; nothing else is sent. */
function messagesFrame(
  event: TaskStateEvent,
  stream: TaskStreamStamp,
  baseSeq: number,
  previous: Body,
  captured: BodyCapture,
): TaskMessagesEvent | undefined {
  const next = captured.body
  const changes = messageChanges(previous, next, captured.rows)
  if (!changes) return
  const detail = event.detail as unknown as Record<string, unknown>
  const set: Record<string, unknown> = {}
  for (const [key, print] of next.fields) if (previous.fields.get(key) !== print) set[key] = detail[key]
  const unset = [...previous.fields.keys()].filter(key => !next.fields.has(key))
  return {
    type: 'task-messages',
    instanceId: event.instanceId,
    sessionId: event.sessionId,
    revision: event.revision,
    hostTime: event.hostTime!,
    stream,
    baseSeq,
    set,
    unset,
    messages: changes,
  }
}
