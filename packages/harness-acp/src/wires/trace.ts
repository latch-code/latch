import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, stat, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

// The protocol trace: an owner's opt-in record of the lines Latch and one agent process exchanged, for finding out why a
// Harness misbehaves. It keeps the shape of the conversation and none of its content, by position and denying by
// default. A line is redacted as every diagnostic of the process is, parsed, and walked beside a table of the positions
// its protocol defines (`SHAPES`):
// - a string stays only at a listed position, and only as a word of that position's fixed vocabulary, as a method or
//   event name of plain form, or as a pseudonym of the ID it is (the same ID reads the same within one file, and
//   nothing in the file leads back to it); every other string becomes its length;
// - a number stays only at a listed numeric position (the envelope's ID, an error's code, the protocol version, token
//   counts, an exit code) and only as an integer; every other number becomes `<number>`, a list of numbers its length;
// - an object's key is written only when it is one of the protocol field names in `FIELD_NAMES`; any other becomes
//   `<key n>`;
// - what is content by nature (`BODY_KEYS`: metadata, configuration, a call's input and output, content, paths, titles)
//   becomes the length of its JSON whole, nested keys included, wherever the table does not place it;
// - booleans and null stay: they are capability flags and absent fields.
// A line that does not parse, or cannot be walked, is recorded as its length.

/** A trace file never grows past this; the process goes on untraced. */
const TRACE_FILE_BYTES = 16 * 1024 * 1024
/** Trace files kept in a directory, the newest first; older ones are removed when a new one starts. */
const TRACE_FILES_KEPT = 20
/** A longer line is recorded as its length without being parsed. */
const TRACE_LINE_CHARS = 1024 * 1024
/** What may wait for the disk; past it lines are dropped and counted, never held. */
const TRACE_PENDING_BYTES = 4 * 1024 * 1024
const DEPTH = 48

/** The protocols a trace knows the positions of; an agent's process speaks one of them over its pipes. */
export type TraceWire = 'acp' | 'codex' | 'pi' | 'cursor'

/**
 * What stays at one position. `words`: the string, when it is one of these. `token`: a name the program chose (a method,
 * an event, a kind of update), when it has a name's form. `id`: a pseudonym of a string or number an agent minted.
 * `envelope`: a request's own ID, a number as it is and a string as a pseudonym. `integer`: the number, when it is one.
 */
type Leaf = ReadonlySet<string> | 'token' | 'id' | 'envelope' | 'integer'
interface Shape {
  keep?: Leaf
  fields?: ReadonlyMap<string, Shape>
  items?: Shape
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/u).filter(Boolean))
const at = (keep: Leaf): Shape => ({ keep })
const object = (fields: Record<string, Shape>, more: Omit<Shape, 'fields'> = {}): Shape => ({
  ...more,
  fields: new Map(Object.entries(fields)),
})
const list = (items: Shape): Shape => ({ items })
const ID = at('id')
const TOKEN = at('token')
const INTEGER = at('integer')
const NOTHING: Shape = {}

const BLOCK_TYPES = words('text image audio resource resource_link')
const TOOL_CONTENT_TYPES = words('content diff terminal session')
const TOOL_STATUSES = words('pending in_progress completed failed cancelled')
const TOOL_KINDS = words('read edit delete move search execute think fetch switch_mode other')
const PERMISSION_KINDS = words('allow_once allow_always reject_once reject_always')

/** A content block: what kind it is, nothing of what it holds. */
const BLOCK = object({ type: at(BLOCK_TYPES) })
/** A block, or one entry of a call's content, which wraps a block or names a session. */
const CONTENT_ENTRY = object({ type: at(new Set([...BLOCK_TYPES, ...TOOL_CONTENT_TYPES])), content: BLOCK, sessionId: ID })
const CONTENT: Shape = { ...CONTENT_ENTRY, items: CONTENT_ENTRY }
const TOOL_FIELDS = { toolCallId: ID, status: at(TOOL_STATUSES), kind: at(TOOL_KINDS), content: CONTENT, exitCode: INTEGER }
const SELECT_OPTION = object({ value: ID })
const CONFIG_OPTION = object({
  id: ID,
  configId: ID,
  category: at(words('mode model thought_level model_config speed')),
  type: at(words('select boolean')),
  currentValue: ID,
  options: list(object({ value: ID, options: list(SELECT_OPTION) })),
})
const QUOTA_POOLS = list(
  object({
    poolId: ID,
    state: at(words('available exhausted unavailable')),
    meters: list(object({ meterId: ID, status: at(words('ok warning exceeded')) })),
  }),
)
const TOKEN_COUNTS = {
  inputTokens: INTEGER,
  outputTokens: INTEGER,
  cachedReadTokens: INTEGER,
  cachedWriteTokens: INTEGER,
  thoughtTokens: INTEGER,
}
const PLAN_ENTRIES = list(object({ status: at(TOOL_STATUSES), priority: at(words('high medium low')) }))
const SESSION_STATE = {
  sessionId: ID,
  modes: object({ currentModeId: ID, availableModes: list(object({ id: ID })) }),
  models: object({ currentModelId: ID, availableModels: list(object({ modelId: ID })) }),
  configOptions: list(CONFIG_OPTION),
}
const RPC_ERROR = object({ code: INTEGER })

/** The IDs in the methods of a harness's own that a dialect speaks (`wires/dialect.ts`), in what it sends and answers. */
const DIALECT_IDS = {
  runId: ID,
  expectedRunId: ID,
  promptId: ID,
  interjectionId: ID,
  clientUserMessageId: ID,
  sourceSessionId: ID,
  newSessionId: ID,
  atRecordId: ID,
}

/** What Qwen Code says of the turns it begins by itself, its goal and its subagents (`wires/dialects/qwen-{work,agents}.ts`). */
const QWEN_WORK = {
  turnId: ID,
  taskId: ID,
  source: at(words('goal background_notification')),
  reason: at(words('end_turn max_tokens max_turn_requests refusal cancelled')),
  taskKind: at(words('agent')),
  request: object({ action: at(words('pause clear')), expectedGoalId: ID, expectedRevision: INTEGER }),
  sessions: list(
    object({
      sessionId: ID,
      finishedBackgroundTurnId: ID,
      holds: list(object({ category: at(words('session agent notification shell workflow')) })),
    }),
  ),
}
const QWEN_META = {
  source: at(words('cron loop background_task_completed background_notification background_notification_response')),
  goalState: object({
    goal: object({ goalId: ID, revision: INTEGER, status: at(words('active paused blocked usage_limited complete')) }),
  }),
  parentToolCallId: ID,
  backgroundTask: object({
    taskId: ID,
    toolUseId: ID,
    status: at(words('completed failed cancelled')),
    kind: at(words('agent shell workflow')),
  }),
}

/** What Grok Build says of the turns it runs, and of its goal, subagents, timers and background commands (`wires/dialects/grok.ts`). */
const GROK_WORK = { runningPromptId: ID, entries: list(object({ id: ID })) }
const GROK_UPDATE = {
  status: at(
    new Set([
      ...TOOL_STATUSES,
      ...words('active user_paused back_off_paused no_progress_paused infra_paused blocked budget_limited complete cleared'),
    ]),
  ),
  prompt_id: ID,
  stop_reason: at(words('end_turn max_tokens max_turn_requests refusal cancelled error')),
  subagent_id: ID,
  child_session_id: ID,
  parent_session_id: ID,
  tool_call_id: ID,
  task_id: ID,
  will_wake: NOTHING,
}

/** The events GitHub Copilot tells beside ACP (`wires/dialects/copilot.ts`). */
const COPILOT_EVENTS = words(`
  assistant.turn_start assistant.idle assistant.usage session.idle session.error session.schedule_created
  session.schedule_cancelled session.compaction_start session.compaction_complete subagent.started subagent.completed
  subagent.failed system.notification
`)
const COPILOT_EVENT = object({
  id: INTEGER,
  toolCallId: ID,
  parentId: ID,
  compactionAttemptId: ID,
  errorType: at(words('authentication authorization policy quota rate_limit context_limit query')),
  executionMode: at(words('sync background')),
  outcome: at(words('applied cancelled')),
  inputTokens: INTEGER,
  outputTokens: INTEGER,
  cacheReadTokens: INTEGER,
  cacheWriteTokens: INTEGER,
  reasoningTokens: INTEGER,
  kind: object({
    type: at(words('agent_completed agent_idle shell_completed shell_detached_completed workflow_completed')),
    agentId: ID,
  }),
})

/** What Latch's plugin in DeepSeek Harness says and is asked (`wires/dialects/dsh.ts`). */
const DSH_ACTIVITY = {
  cause: at(words('user timer background goal other')),
  stopReason: at(words('end_turn max_tokens cancelled')),
  outcome: at(words('injected promptRequired renamed')),
  // Whether one goes on by itself, or the goal.
  goal: object({ status: at(words('active paused blocked complete')) }),
  running: NOTHING,
  jobs: NOTHING,
  hears: NOTHING,
}

/** ACP v1 as `protocol.ts` reads it and the runtime writes it: the same table for every method, by where a field sits. */
const ACP = object({
  jsonrpc: at(words('2.0')),
  id: at('envelope'),
  method: TOKEN,
  error: RPC_ERROR,
  params: object({
    ...DIALECT_IDS,
    ...QWEN_WORK,
    ...GROK_WORK,
    ...DSH_ACTIVITY,
    protocolVersion: INTEGER,
    sessionId: ID,
    messageId: ID,
    requestId: at('envelope'),
    modeId: ID,
    configId: ID,
    type: at(new Set(['id', 'boolean', ...COPILOT_EVENTS])),
    agentId: ID,
    data: COPILOT_EVENT,
    value: ID,
    replayFrom: object({ type: at(words('start')) }),
    prompt: list(BLOCK),
    contentBlocks: list(BLOCK),
    toolCall: object(TOOL_FIELDS),
    subject: object({
      type: at(words('tool_call command')),
      toolCallId: ID,
      toolCall: object(TOOL_FIELDS),
    }),
    options: list(object({ optionId: ID, kind: at(PERMISSION_KINDS) })),
    pools: QUOTA_POOLS,
    update: object({
      ...TOOL_FIELDS,
      ...GROK_UPDATE,
      ...TOKEN_COUNTS,
      sessionUpdate: TOKEN,
      state: at(words('working running requires_action idle unknown')),
      stopReason: at(words('end_turn max_tokens max_turn_requests refusal cancelled error')),
      messageId: ID,
      senderSessionId: ID,
      recipientSessionId: ID,
      senderMessageId: ID,
      recipientMessageId: ID,
      entries: PLAN_ENTRIES,
      plan: object({ type: at(words('items markdown')), planId: ID, entries: PLAN_ENTRIES }),
      planId: ID,
      compactionId: ID,
      currentModeId: ID,
      configOptions: list(CONFIG_OPTION),
      used: INTEGER,
      size: INTEGER,
      scope: at(words('session turn')),
      // A tool's is a word; that of goose's own news is an object.
      status: object({ type: at(words('notice progress')) }, { keep: TOOL_STATUSES }),
      turnId: ID,
      beforeTurnId: ID,
      terminalId: ID,
      error: RPC_ERROR,
      _meta: object({
        ...QWEN_META,
        usage: object(TOKEN_COUNTS),
        kiro: object({ kind: at(words('steering_queued steering_injected steering_cleared')), messageId: ID }),
        'codebuddy.ai/requestId': ID,
        'codebuddy.ai/unsolicitedTurn': object({ requestId: ID, reason: at(words('background_drain')) }),
        'github.com/copilot': object({ agentId: ID }),
        goose: object({ subagentSessionId: ID }),
      }),
    }),
  }),
  result: object({
    ...SESSION_STATE,
    ...DIALECT_IDS,
    protocolVersion: INTEGER,
    messageId: ID,
    stopReason: at(words('end_turn max_tokens max_turn_requests refusal cancelled')),
    usage: object(TOKEN_COUNTS),
    // A permission's answer is an object; a steering request's is one of these words.
    outcome: object({ outcome: at(words('selected cancelled')), optionId: ID }, { keep: words('injected promptRequired failed unknown') }),
    authMethods: list(object({ id: ID, methodId: ID, type: at(words('agent terminal env_var')) })),
    sessions: list(object({ sessionId: ID })),
    pools: QUOTA_POOLS,
  }),
})

const CODEX_STATUSES = words('inProgress completed failed declined interrupted')
const CODEX_REFS = {
  threadId: ID,
  turnId: ID,
  itemId: ID,
  thread: object({ id: ID }),
  turn: object({ id: ID, status: at(CODEX_STATUSES) }),
  item: object({ id: ID, type: TOKEN, status: at(CODEX_STATUSES) }),
  goal: object({ status: at(words('active paused blocked usageLimited budgetLimited complete')) }),
  reviewThreadId: ID,
}
/** Codex's app-server: the envelope, and which thread, turn and item a message is about. */
const CODEX = object({
  id: at('envelope'),
  method: TOKEN,
  error: RPC_ERROR,
  params: object(CODEX_REFS),
  result: object(CODEX_REFS),
})

/** pi's RPC: commands and their answers by `type`, `command` and `id`; events by `type`. */
const PI = object({
  type: TOKEN,
  id: at('envelope'),
  command: TOKEN,
  method: TOKEN,
  toolCallId: ID,
  assistantMessageEvent: object({ type: TOKEN }),
})

/** Latch's own runner for the Cursor SDK: requests by `type` and `id`, events by `event`. */
const CURSOR = object({
  type: TOKEN,
  event: TOKEN,
  id: at('envelope'),
  error: object({ code: at(words('not-found auth configuration busy failed')) }),
  status: at(words('running completed error finished cancelled expired')),
  runId: ID,
  agentId: ID,
  callId: ID,
  parent: ID,
})

const SHAPES: Readonly<Record<TraceWire, Shape>> = { acp: ACP, codex: CODEX, pi: PI, cursor: CURSOR }

/**
 * The keys whose value is content whatever its shape: recorded as the length of its JSON, nested keys included, at
 * every position the tables above do not themselves describe.
 */
const BODY_KEYS = words(`
  _meta config mcp_servers mcpServers structuredContent rawInput rawOutput input output arguments args content details
  data result env headers cwd path paths title uri url command additionalDirectories roots
`)

/**
 * The protocol field names a trace writes as keys: those of the tables above and of `BODY_KEYS`, and the other fields
 * of `protocol.ts`'s schemas and of the requests the wires build. A key outside it may be content (a server's name, a
 * model's, a path a map is keyed by) and is never written.
 */
const FIELD_NAMES: ReadonlySet<string> = (() => {
  const names = new Set<string>([
    ...BODY_KEYS,
    ...words(`
      message clientCapabilities clientInfo fs readTextFile writeTextFile terminal elicitation form session notices
      compaction configOptions boolean subagents plan auth agentCapabilities loadSession promptCapabilities image audio embeddedContext
      sessionCapabilities resume list delete close fork logout providers quota info capabilities agentInfo name version description steering
      supported attachments mcpCapabilities http sse text mimeType resource annotations locations line oldText newText
      actions note hint cost amount currency severity summary totalTokens stream ms nextCursor cursor updatedAt authStatus
      state accounts label active servers tools origin login truncated namesOnly hooks source managed enabled trust
      providerId terminalId before idempotencyKey availableCommands
      pools poolId meters meterId usedPercent used limit remaining unit window resetsAt status
      model effort approvalPolicy approvalsReviewer sandbox sandboxPolicy items delta tokenUsage total last
      success toolName partialResult isError messages contentIndex thinkingLevel provider images
      costCents fallback summarize usage steered
    `),
  ])
  const collect = (shape: Shape): void => {
    for (const [name, field] of shape.fields ?? []) {
      names.add(name)
      collect(field)
    }
    if (shape.items) collect(shape.items)
  }
  for (const shape of Object.values(SHAPES)) collect(shape)
  return names
})()

const TOKEN_FORM = /^[A-Za-z_$][A-Za-z0-9_$./-]{0,63}$/u

const length = (chars: number): string => `<${chars} chars>`

interface Walk {
  redact: (text: string) => string
  /** The pseudonym of an ID: the same for the same ID wherever this walk's owner is asked, and not to be led back. */
  pseudonym: (id: string) => string
}

function leaf(value: string | number, keep: Leaf | undefined, walk: Walk): unknown {
  if (typeof value === 'number') {
    if (keep === 'id') return walk.pseudonym(`n:${value}`)
    return (keep === 'integer' || keep === 'envelope') && Number.isSafeInteger(value) ? value : '<number>'
  }
  if (keep === 'id' || keep === 'envelope') return walk.pseudonym(`s:${value}`)
  if (keep === 'token') return TOKEN_FORM.test(value) && walk.redact(value) === value ? value : length(value.length)
  return typeof keep === 'object' && keep.has(value) ? value : length(value.length)
}

function scrub(value: unknown, shape: Shape, walk: Walk, depth: number): unknown {
  if (typeof value === 'string' || typeof value === 'number') return leaf(value, shape.keep, walk)
  if (value === null || typeof value !== 'object') return value
  if (depth >= DEPTH) return length(JSON.stringify(value).length)
  if (Array.isArray(value)) {
    if (value.length && value.every(item => typeof item === 'number')) return `<${value.length} numbers>`
    return value.map(item => scrub(item, shape.items ?? NOTHING, walk, depth + 1))
  }
  // No prototype: a key such as `__proto__` is a key like any other.
  const kept: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  let unnamed = 0
  for (const [name, item] of Object.entries(value)) {
    const placed = shape.fields?.get(name)
    if (placed) kept[name] = scrub(item, placed, walk, depth + 1)
    else if (BODY_KEYS.has(name)) kept[name] = length(typeof item === 'string' ? item.length : JSON.stringify(item).length)
    else kept[FIELD_NAMES.has(name) ? name : `<key ${++unnamed}>`] = scrub(item, NOTHING, walk, depth + 1)
  }
  return kept
}

/** Pseudonyms under one key nobody is told: `<id 1a2b3c4d>`, the same for the same ID while the key lasts. */
export function tracePseudonyms(): (id: string) => string {
  const key = randomBytes(32)
  const cache = new Map<string, string>()
  return id => {
    const known = cache.get(id)
    if (known !== undefined) return known
    const computed = `<id ${createHmac('sha256', key).update(id).digest('hex').slice(0, 8)}>`
    if (cache.size >= 1024) cache.delete(cache.keys().next().value!)
    cache.set(id, computed)
    return computed
  }
}

/**
 * One line as a trace keeps it: JSON text with the same structure and no content, or the line's length when it is too
 * long, is not a JSON object or array, or cannot be walked.
 */
export function traceLine(
  line: string,
  redact: (text: string) => string,
  wire: TraceWire = 'acp',
  pseudonym: (id: string) => string = tracePseudonyms(),
): string {
  if (line.length > TRACE_LINE_CHARS) return length(line.length)
  try {
    const parsed = JSON.parse(redact(line)) as unknown
    if (parsed === null || typeof parsed !== 'object') return length(line.length)
    const shape = SHAPES[wire]
    // A batch is a list of messages, each read as one.
    return JSON.stringify(scrub(parsed, Array.isArray(parsed) ? { items: shape } : shape, { redact, pseudonym }, 0))
  } catch {
    return length(line.length)
  }
}

/** What a process's wire is handed: each line as it is written or read. */
export interface TraceSink {
  line(dir: 'out' | 'in', text: string): void
}

interface TraceOptions {
  directory: string
  /** The process's own redaction (`SpawnSpec.redact`). */
  redact: (text: string) => string
  /** The protocol the process speaks; ACP when left out. */
  wire?: TraceWire
  /** The owner's log, for the one line that says a trace could not be written. */
  log?: (text: string) => void
  /** What the first line says the trace is of: IDs of Latch's own. */
  start: Record<string, string>
  maxBytes?: number
  keep?: number
}

/**
 * One agent process's trace file: `<directory>/<time>-<random>.jsonl`, created 0600 and never followed through a link,
 * lines shaped like the recorder's (`{ at, dir, line }`, with `start` and `exit` marks). Appends are buffered and
 * asynchronous, so the agent's reads and writes never wait for the disk; the first failure is logged once and ends the
 * trace, and the process goes on untraced.
 */
export class ProtocolTrace implements TraceSink {
  private handle?: FileHandle
  private pending: string[] = []
  /** Every byte taken for the file so far: on disk, being written, or waiting. The file's size once all is written. */
  private taken = 0
  /** Taken and not yet on disk, what is being written included. */
  private waiting = 0
  private dropped = 0
  private readonly pseudonym = tracePseudonyms()
  /** No more lines are taken: it failed, was stopped, reached its size or its process ended. */
  private off = false
  private failed = false
  private readonly maxBytes: number
  /** The file's opening, then every append in turn. It never rejects. */
  private work: Promise<void>
  /** A flush is already queued behind `work`. */
  private queued = false

  constructor(private readonly options: TraceOptions) {
    this.maxBytes = options.maxBytes ?? TRACE_FILE_BYTES
    this.work = this.open().catch(error => this.fail(error))
    this.add({ start: options.start })
  }

  /** Settles once everything taken so far is on disk, or the trace has failed. */
  settled(): Promise<void> {
    return this.work
  }

  line(dir: 'out' | 'in', text: string): void {
    if (this.off) return
    try {
      const body = text.endsWith('\n') ? text.slice(0, -1) : text
      this.add({ dir, line: traceLine(body, this.options.redact, this.options.wire, this.pseudonym) })
    } catch (error) {
      this.fail(error)
    }
  }

  /** The session now carries attachments: as with its stderr, nothing more of it is kept. */
  stop(reason: 'attachments'): void {
    this.end({ stopped: reason })
  }

  exit(info: { code: number | null; signal: string | null }): void {
    this.end({ exit: { code: info.code, signal: info.signal } })
  }

  private end(mark: Record<string, unknown>): void {
    if (this.off) return
    this.add(mark, true)
    this.off = true
    this.schedule()
  }

  private add(record: Record<string, unknown>, last = false): void {
    if (this.dropped && this.waiting < TRACE_PENDING_BYTES) {
      const dropped = this.dropped
      this.dropped = 0
      this.add({ dropped })
    }
    const text = `${JSON.stringify({ at: Date.now(), ...record })}\n`
    const size = Buffer.byteLength(text)
    // Room is left for the mark that says why a trace ends.
    const room = this.maxBytes - (last ? 0 : 256)
    if (this.taken + size > room) {
      if (!last && !this.off) this.end({ stopped: 'size' })
      return
    }
    if (this.waiting + size > TRACE_PENDING_BYTES && !last) {
      this.dropped++
      return
    }
    this.pending.push(text)
    this.taken += size
    this.waiting += size
    this.schedule()
  }

  private schedule(): void {
    if (this.queued) return
    this.queued = true
    this.work = this.work
      .then(() => {
        this.queued = false
        return this.flush()
      })
      .catch(error => this.fail(error))
  }

  private async open(): Promise<void> {
    const { directory } = this.options
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // A link where the directory should be would take the files, and the pruning, somewhere else.
    if (!(await lstat(directory)).isDirectory()) throw new Error('the traces directory is not a directory')
    await prune(directory, (this.options.keep ?? TRACE_FILES_KEPT) - 1)
    // `wx`: a new file of this name only, so nothing already there, a link included, is ever written through.
    this.handle = await open(
      join(directory, `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}.jsonl`),
      'wx',
      0o600,
    )
  }

  private async flush(): Promise<void> {
    const handle = this.handle
    if (!handle) return
    while (this.pending.length) {
      const chunk = this.pending.join('')
      this.pending = []
      await handle.appendFile(chunk)
      this.waiting -= Buffer.byteLength(chunk)
    }
    if (this.off && this.handle === handle) {
      this.handle = undefined
      await handle.close()
    }
  }

  private fail(error: unknown): void {
    this.off = true
    this.pending = []
    this.waiting = 0
    const handle = this.handle
    this.handle = undefined
    void handle?.close().catch(() => {})
    if (this.failed) return
    this.failed = true
    try {
      const reason = this.options.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)
      this.options.log?.(`无法写入 Agent 进程的协议跟踪（${reason}）；这个进程不再记录，Agent 照常运行。`)
    } catch {
      /* Diagnostics never stop an agent. */
    }
  }
}

/** Removes the oldest trace files of `directory` until at most `keep` are left. Only files this module names. */
async function prune(directory: string, keep: number): Promise<void> {
  const names = (await readdir(directory)).filter(name => name.endsWith('.jsonl'))
  if (names.length <= keep) return
  const files = await Promise.all(
    names.map(async name => ({
      name,
      at: await stat(join(directory, name)).then(
        info => info.mtimeMs,
        () => 0,
      ),
    })),
  )
  files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
  await Promise.all(files.slice(Math.max(0, keep)).map(file => unlink(join(directory, file.name)).catch(() => {})))
}
