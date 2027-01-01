/**
 * Fills one ACP harness's store with synthetic sessions for `pnpm perf:host` (apps/host/test/perf/run.ts), which starts
 * this as a child process: no Host runs here, and the measured one never shares its heap. The store's own code writes the
 * files. The one session already there, which a test Host created, becomes the huge one: only it has a session of the fake
 * agent behind it, so only it can take a turn. The other sessions copy its launch record.
 */
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sessionLogName } from '@latch-code/core/node-kit'
import {
  CONTEXT_EVENT_LIMIT,
  type ContextWindowBreakdown,
  type Message,
  type PlanEntry,
  type TokenUsage,
  type ToolKind,
} from '@latch-code/protocol'
import { ACP_STORE_DIRECTORY, createAcpStore, type AcpReceipt, type AcpTask } from '../../src/store.ts'
import { commitAll } from '../helpers/stored.ts'

interface StoreSizes {
  small: { count: number; bytes: number }
  medium: { count: number; bytes: number }
  large: { count: number; bytes: number }
  huge: { bytes: number; newestTurnBytes: number; toolOutputs: number; toolOutputBytes: number; subagentSteps: number }
}

/** `large` sessions are spread evenly from `bytes` to `maxBytes`. */
interface DenseSizes {
  small: { count: number; bytes: number }
  medium: { count: number; bytes: number }
  large: { count: number; bytes: number; maxBytes: number }
  huge: { bytes: number; newestTurnBytes: number }
  /** Divides the length of every text, so that the same bytes hold that many times the rows. */
  density: number
}

interface GenerateRequest {
  /** The harness's own directory in the Host's data directory (`harnesses/<id>`). */
  directory: string
  /** The rows the sessions hold: `plain`, few and long; `dense`, as a coding session with many calls stores them. */
  store: { shape: 'plain'; sizes: StoreSizes } | { shape: 'dense'; sizes: DenseSizes }
}

/** Counted in what the store reads back, so nothing its schema drops is in here. */
interface StoreCounts {
  messages: number
  /** Tool rows, those of subagents included, and the steps of subagents. */
  toolCalls: number
  subagentSteps: number
  diffs: number
  /** JSON objects and arrays, and every JSON value (those and the scalars in them). */
  objects: number
  nodes: number
}

interface GeneratedStore {
  sessions: number
  /** One session of each size; `huge` is the session that was there before. */
  small: string
  large: string
  huge: string
  /** The huge session's file. */
  hugeFile: string
  hugeFileBytes: number
  hugeMessages: number
  hugeNewestTurnBytes: number
  /** The largest sessions, largest first. */
  largest: Array<{ id: string; bytes: number } & StoreCounts>
  counts: StoreCounts
}

/** What the driver keeps of one tool's text and of one side of a diff at most (`TOOL_TEXT_LIMIT`, `DIFF_SIDE_LIMIT`). */
const TOOL_TEXT_BYTES = 64 * 1024
const DIFF_SIDE_BYTES = 128 * 1024
const TURN_MS = 120_000
/** The project files the sessions read and edit. They exist: a device is shown a diff only of a file in its project. */
const FILES = Array.from({ length: 40 }, (_, index) => `src/section-${index + 10}.ts`)
const WORDS =
  'the parser reads each section and keeps order while a small check compares the old value with new rows before it writes one more line to the report so later steps can find what changed and why'.split(
    ' ',
  )

/** Deterministic numbers in [0, 1) (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/** Writes one session's messages, all ASCII. `name` alone decides them, apart from their times and their files' folder. */
class Transcript {
  readonly messages: Message[] = []
  readonly receipts: Record<string, AcpReceipt> = {}
  bytes = 0
  turns = 0
  protected rows = 0
  protected readonly random: () => number

  constructor(
    protected readonly name: string,
    protected readonly id: string,
    protected readonly cwd: string,
    protected readonly startedAt: number,
  ) {
    this.random = seeded(Number.parseInt(sha256(name).slice(0, 8), 16))
  }

  prose(bytes: number): string {
    let text = ''
    while (text.length < bytes) {
      const length = 6 + Math.floor(this.random() * 12)
      const words = Array.from({ length }, () => WORDS[Math.floor(this.random() * WORDS.length)])
      text += `${words.join(' ')}.${this.random() < 0.15 ? '\n\n' : ' '}`
    }
    return text.slice(0, bytes)
  }

  code(bytes: number): string {
    let text = ''
    while (text.length < bytes) {
      const [name, from] = [this.random(), this.random()].map(value => WORDS[Math.floor(value * WORDS.length)])
      text += `  const ${name}Row = read(${from}, ${Math.floor(this.random() * 1000)}) // ${this.prose(24)}\n`
    }
    return text.slice(0, bytes)
  }

  /** An ID in the shape of a UUID. */
  protected uuid(kind: string): string {
    const hash = sha256(`${this.name}:${kind}:${this.rows++}`)
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  }

  protected at(offsetMs: number): string {
    return new Date(this.startedAt + this.turns * TURN_MS + offsetMs).toISOString()
  }

  protected push(message: Message): void {
    this.messages.push(message)
    this.bytes += jsonBytes(message) + 1
  }

  say(bytes: number): Message {
    return {
      id: this.uuid('assistant'),
      role: 'assistant',
      text: this.prose(bytes),
      state: 'completed',
      createdAt: this.at(2_000),
      completedAt: this.at(3_000),
    }
  }

  /** A row as the driver stores one: a call's text is kept both as the row's text and as the call's output. */
  tool(kind: 'read' | 'execute' | 'edit', bytes: number): Message {
    const file = FILES[this.rows % FILES.length]!
    const path = join(this.cwd, file)
    const call =
      kind === 'execute'
        ? { title: `pnpm check ${file}`, input: { command: `pnpm check ${file}` } }
        : { title: `${kind === 'read' ? 'Read' : 'Edit'} ${file}`, input: { path } }
    const output = kind === 'edit' ? 'written' : this.code(bytes / 2)
    const side = kind === 'edit' ? this.code(bytes / 2) : ''
    return {
      id: `tool:${this.turns + 1}:call_${this.rows++}`,
      role: 'tool',
      toolName: kind,
      state: 'completed',
      text: output,
      tool: {
        kind,
        title: call.title,
        input: JSON.stringify(call.input, null, 2),
        output,
        ...(kind === 'execute' ? {} : { locations: [`${path}:3`] }),
        ...(kind === 'edit'
          ? { diffs: [{ path, oldText: side, previous: 'text' as const, newText: `${side.slice(0, -80)}${this.code(80)}` }] }
          : {}),
      },
      createdAt: this.at(1_000),
      startedAt: this.at(1_000),
      completedAt: this.at(1_500),
    }
  }

  /** One message whose subagent worked through `steps` steps of its own. */
  subagent(steps: number): Message {
    return {
      id: `subagent:${this.uuid('subagent')}`,
      role: 'tool',
      text: '',
      toolName: 'subagent',
      state: 'completed',
      createdAt: this.at(1_000),
      subagent: {
        title: 'Section review',
        description: 'Reads every section and reports what changed',
        observability: 'streamed',
        status: 'done',
        steps: Array.from({ length: steps }, (_, index) => (index % 4 === 0 ? this.say(300) : this.tool('read', 1_500))),
        stats: { toolCount: steps - Math.ceil(steps / 4), startedAt: this.at(1_000), completedAt: this.at(90_000) },
      },
    }
  }

  /** One whole turn: the prompt with its receipt, `work`, and the answer. */
  turn(work: Message[], answerBytes: number): void {
    const requestId = this.uuid('request')
    const text = this.prose(200 + Math.floor(this.random() * 200))
    this.push({
      id: this.uuid('user'),
      role: 'user',
      text,
      turnId: this.uuid('turn'),
      requestId,
      createdAt: this.at(0),
      turn: { endedAt: this.at(100_000), activeMs: 100_000, waitMs: 0 },
    })
    for (const message of work) this.push(message)
    this.push({ ...this.say(answerBytes), outputs: [] })
    this.turns++
    const receipt: AcpReceipt = { taskId: this.id, payloadHash: sha256(text), kind: 'prompt' }
    const key = sha256(JSON.stringify(['prompt', this.id, requestId]))
    this.receipts[key] = receipt
    this.bytes += jsonBytes(receipt) + key.length + 4
  }

  /** An everyday turn of about `bytes`: some talk, a file read, a command and an edit. */
  ordinary(bytes: number): void {
    const share = (part: number) => Math.floor(bytes * part * (0.7 + this.random() * 0.6))
    this.turn(
      [
        this.say(share(0.05)),
        this.tool('read', share(0.35)),
        this.tool('execute', share(0.2)),
        this.say(share(0.05)),
        this.tool('edit', share(0.2)),
      ],
      share(0.1),
    )
  }

  /** Everyday turns until the session holds about `bytes`. */
  fill(bytes: number, turnBytes: number): void {
    while (this.bytes + turnBytes / 2 < bytes) this.ordinary(Math.min(turnBytes, bytes - this.bytes))
  }
}

function hugeTranscript(
  id: string,
  cwd: string,
  startedAt: number,
  sizes: StoreSizes['huge'],
): { transcript: Transcript; newestTurnBytes: number } {
  const transcript = new Transcript('huge', id, cwd, startedAt)
  // Each output is stored twice (`Transcript.tool`). The driver clips a call's text at 64 KiB today, so rows this large
  // stand for text the store accepts and may hold, not for what a turn writes now.
  const outputTurn = sizes.toolOutputBytes * 2 + 10_000
  const special = sizes.toolOutputs * outputTurn + sizes.subagentSteps * 1_600
  const ordinary = Math.max(0, sizes.bytes - special - sizes.newestTurnBytes)
  const before = transcript.bytes
  for (let index = 1; index <= sizes.toolOutputs; index++) {
    // Spread over the history, the last one near its end, so that the first page of older turns meets one.
    transcript.fill(before + (ordinary * index) / sizes.toolOutputs + (index - 1) * outputTurn, 64 * 1024)
    transcript.turn([transcript.tool('execute', sizes.toolOutputBytes * 2)], 2_000)
  }
  transcript.turn([transcript.subagent(sizes.subagentSteps)], 2_000)
  // The newest turn, made only of rows the driver writes today: reads at its text limit and an edit at its diff limit.
  const newestFrom = transcript.bytes
  const work = [transcript.tool('edit', DIFF_SIDE_BYTES * 2)]
  let size = jsonBytes(work[0])
  while (size < sizes.newestTurnBytes) {
    const row = transcript.tool('read', TOOL_TEXT_BYTES * 2)
    work.push(row)
    size += jsonBytes(row)
  }
  transcript.turn(work, 8_000)
  return { transcript, newestTurnBytes: transcript.bytes - newestFrom }
}

/** Text the dense rows are cut from: 4 MB each of prose and code, written once, since a dense store holds far more rows. */
let pools: { prose: string; code: string } | undefined
const POOL_BYTES = 4 * 1024 * 1024

const COMMANDS = ['git diff --stat', 'pnpm exec vitest run', 'rg -n "readRow"', 'sed -n 1,80p', 'pnpm typecheck', 'git log --oneline -5']
const MODEL = 'perf-model-large'
/** What one model request of a coding session reads, nearly all of it cached: about one request per call. */
const REQUEST_TOKENS = { input: 100_000, output: 450 }

/**
 * A long coding session in the rows the driver stores (`toolMessage`, `toolDetail` and `settleSegment`, `childText`,
 * `prompt.turn` in runtime.ts). What grows with the work is rows and small objects, not long texts: a call's content
 * parts are joined into one `output`, its diffs are whole before and after texts, one entry per hunk an agent reports
 * (at most 32), and a run of streamed text is one row per stretch between two calls.
 */
class DenseTranscript extends Transcript {
  constructor(
    name: string,
    id: string,
    cwd: string,
    startedAt: number,
    private readonly density: number,
  ) {
    super(name, id, cwd, startedAt)
  }

  private cut(kind: 'prose' | 'code', bytes: number): string {
    if (!pools) {
      const source = new Transcript('pool', '', '', 0)
      pools = { prose: source.prose(POOL_BYTES), code: source.code(POOL_BYTES) }
    }
    const from = Math.floor(this.random() * (POOL_BYTES - bytes))
    return pools[kind].slice(from, from + bytes)
  }

  /** Between `min` and `max`, small ones the most common, over the density. */
  private length(min: number, max: number): number {
    return Math.max(1, Math.round((min + (max - min) * this.random() ** 2) / this.density))
  }

  private count(min: number, max: number): number {
    return Math.round(min + (max - min) * this.random() ** 2)
  }

  private file(): string {
    return FILES[Math.floor(this.random() * FILES.length)]!
  }

  private usage(requests: number): TokenUsage {
    const inputTokens = requests * REQUEST_TOKENS.input
    const cacheWriteTokens = Math.round(inputTokens * 0.03)
    const outputTokens = requests * REQUEST_TOKENS.output
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens: inputTokens - cacheWriteTokens,
      cacheWriteTokens,
      reasoningTokens: Math.round(outputTokens / 3),
    }
  }

  /** What the agent wrote between two calls, with its reasoning half of the time. */
  private segment(): Message {
    return {
      id: this.uuid('assistant'),
      role: 'assistant',
      text: this.cut('prose', this.length(80, 1_200)),
      state: 'completed',
      ...(this.random() < 0.5 ? { reasoning: this.cut('prose', this.length(200, 3_000)), reasoningMs: 1_800 } : {}),
      createdAt: this.at(2_000),
      completedAt: this.at(3_000),
      model: MODEL,
      thinking: 'high',
    }
  }

  private call(step = false): Message {
    const draw = this.random()
    const file = this.file()
    const path = join(this.cwd, file)
    const line = 1 + Math.floor(this.random() * 900)
    let kind: ToolKind
    let title: string
    let input: Record<string, unknown>
    let output: string
    let more: Partial<NonNullable<Message['tool']>> = {}
    if (draw < 0.36) {
      kind = 'read'
      title = `Read ${file}`
      input = { file_path: path, offset: line, limit: 200 }
      output = this.cut('code', this.length(1_000, 13_000))
      more = { locations: [`${path}:${line}`] }
    } else if (draw < 0.66) {
      const command = `${COMMANDS[Math.floor(this.random() * COMMANDS.length)]} ${file}`
      kind = 'execute'
      title = command
      input = { command, description: this.cut('prose', 40), timeout: 120_000 }
      output = this.cut('code', this.length(150, 7_000))
      more = {
        exitCode: this.random() < 0.9 ? 0 : 1,
        ...(this.random() < 0.4
          ? {
              actions: [
                { kind: 'search', path: file, query: 'readRow' },
                { kind: 'read', path: file },
              ],
            }
          : {}),
      }
    } else if (draw < 0.78) {
      kind = 'search'
      title = `Search ${file}`
      input = { pattern: 'readRow|writeRow', path: this.cwd, output_mode: 'content' }
      output = this.cut('code', this.length(200, 5_000))
      more = { locations: Array.from({ length: this.count(3, 30) }, (_, index) => `${join(this.cwd, this.file())}:${index * 7 + 1}`) }
    } else if (draw < 0.97) {
      const diffs = Array.from({ length: this.count(1, 8) }, () => {
        const oldText = this.cut('code', this.length(200, 2_400))
        return { path, oldText, previous: 'text' as const, newText: `${oldText}${this.cut('code', this.length(40, 1_200))}` }
      })
      kind = 'edit'
      title = `Edit ${file}`
      input = { file_path: path, edits: diffs.map(({ oldText, newText }) => ({ old_string: oldText, new_string: newText })) }
      output = `The file ${path} has been updated.`
      more = {
        locations: diffs.map((_, index) => `${path}:${line + index * 40}`),
        diffs,
        ...(this.random() < 0.2 ? { decision: { outcome: 'allowed', at: this.at(900), via: 'this-mac' } } : {}),
      }
    } else {
      kind = 'think'
      title = 'Update the plan'
      input = { todos: this.plan() }
      output = 'updated'
    }
    return {
      id: step ? `tool:${sha256(`${this.name}:${this.rows++}`)}` : `tool:${this.turns + 1}:call_${this.rows++}`,
      role: 'tool',
      toolName: kind,
      state: 'completed',
      text: output,
      tool: { kind, title, input: JSON.stringify(input, null, 2), output, ...more },
      createdAt: this.at(1_000),
      startedAt: this.at(1_000),
      completedAt: this.at(1_500),
    }
  }

  private plan(): PlanEntry[] {
    return Array.from({ length: this.count(4, 16) }, (_, index) => ({
      content: this.cut('prose', this.length(30, 160)),
      status: index < 3 ? 'completed' : index === 3 ? 'in_progress' : 'pending',
      priority: 'medium',
    }))
  }

  private child(): Message {
    const steps = Array.from({ length: this.count(12, 90) }, () => (this.random() < 0.25 ? this.segment() : this.call(true)))
    const toolCount = steps.filter(row => row.role === 'tool').length
    const usage = this.usage(toolCount)
    return {
      id: `subagent:${this.uuid('subagent')}`,
      role: 'tool',
      text: '',
      toolName: 'subagent',
      state: 'completed',
      createdAt: this.at(1_000),
      subagent: {
        title: 'Section review',
        role: 'Explore',
        model: MODEL,
        observability: 'streamed',
        status: 'done',
        description: this.cut('prose', this.length(40, 100)),
        prompt: this.cut('prose', this.length(600, 4_000)),
        result: this.cut('prose', this.length(600, 6_000)),
        steps,
        stats: { toolCount, startedAt: this.at(1_000), completedAt: this.at(90_000), usage },
      },
    }
  }

  private breakdown(): ContextWindowBreakdown {
    const row = (id: ContextWindowBreakdown['categories'][number]['id'], kind: 'used' | 'free' | 'buffer' | 'deferred', most: number) => ({
      id,
      kind,
      tokens: this.count(500, most),
    })
    return {
      measurement: 'full',
      categories: [
        row('system_prompt', 'used', 4_000),
        row('system_tools', 'used', 16_000),
        row('mcp_tools', 'used', 20_000),
        row('mcp_tools_deferred', 'deferred', 30_000),
        row('memory_files', 'used', 9_000),
        row('skills', 'used', 6_000),
        row('messages', 'used', 120_000),
        row('autocompact_buffer', 'buffer', 33_000),
        row('free_space', 'free', 90_000),
      ],
      messageBreakdown: {
        toolCalls: this.count(1_000, 20_000),
        toolResults: this.count(5_000, 80_000),
        attachments: 0,
        assistantMessages: this.count(500, 9_000),
        userMessages: this.count(100, 3_000),
      },
    }
  }

  /** A turn of `calls` calls, or of as many as reach `bytes`. */
  work(calls: number, bytes = Infinity): void {
    const rows: Message[] = []
    let size = 0
    let made = 0
    const add = (row: Message) => {
      rows.push(row)
      if (bytes !== Infinity) size += jsonBytes(row)
    }
    while (made < calls && size < bytes) {
      if (this.random() < 0.45) add(this.segment())
      if (this.random() < 0.008) add(this.child())
      add(this.call())
      made++
    }
    const from = this.messages.length
    this.turn(rows, this.length(400, 6_000))
    const [prompt, answer] = [this.messages[from]!, this.messages.at(-1)!]
    const usage = this.usage(made)
    prompt.turn = {
      ...prompt.turn,
      contextWindow: {
        at: prompt.turn!.endedAt!,
        used: 120_000,
        size: 200_000,
        source: 'claude-sdk',
        epoch: 0,
        breakdown: this.breakdown(),
      },
      usage,
      stream: { outputTokens: 900, ms: 14_000 },
      plan: this.plan(),
    }
    const changed = new Set(rows.flatMap(row => row.tool?.diffs?.map(diff => diff.path.slice(this.cwd.length + 1)) ?? []))
    answer.outputs = Array.from(changed, path => ({
      root: 'default',
      path,
      change: 'modified',
      kind: 'code',
      size: 24,
      sha256: sha256(path),
    }))
    this.bytes += jsonBytes(prompt.turn) + jsonBytes(answer.outputs)
  }

  /** Turns of tens to hundreds of calls until the session holds about `bytes`. */
  workUntil(bytes: number): void {
    while (this.bytes < bytes) {
      const left = bytes - this.bytes
      this.work(this.count(8, 300), left)
    }
  }
}

/** What a session of many turns holds beside its rows. */
function denseTask(huge: AcpTask, transcript: DenseTranscript): Pick<AcpTask, 'commands' | 'usageReport' | 'contextEvents'> {
  const prompts = transcript.messages.filter(message => message.role === 'user')
  const { at, used, size, source, epoch, breakdown } = prompts.at(-1)!.turn!.contextWindow!
  return {
    commands: Array.from({ length: 60 }, (_, index) => ({ name: `skill-${index}`, description: transcript.prose(160), inputHint: 'path' })),
    usageReport: {
      at,
      contextUsed: used,
      ...(size === undefined ? {} : { contextSize: size }),
      ...(source ? { contextSource: source } : {}),
      ...(epoch === undefined ? {} : { contextEpoch: epoch }),
      ...(breakdown ? { breakdown } : {}),
    },
    contextEvents: prompts.slice(-CONTEXT_EVENT_LIMIT).map(({ id, createdAt }) => ({
      id: sha256(`${huge.summary.id}:${id}`),
      at: createdAt!,
      turnId: id,
      source: 'claude-sdk',
      status: 'completed',
      trigger: 'auto',
      beforeTokens: 167_000,
      afterTokens: 32_000,
      durationMs: 41_000,
    })),
  }
}

/** The session's usage and, as the driver keeps them, its running totals after each of the last 256 prompts. */
function denseUsage(transcript: DenseTranscript): { usage: TokenUsage; totals: NonNullable<AcpTask['acp']['turnSessionTotals']> } {
  const usage: Required<TokenUsage> = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
  const totals = transcript.messages.flatMap(message => {
    const used = message.turn?.usage
    if (!used) return []
    for (const key of Object.keys(usage) as Array<keyof TokenUsage>) usage[key] += used[key] ?? 0
    return [[message.id, { usage: { ...usage } }] as const]
  })
  return { usage, totals: Object.fromEntries(totals.slice(-256)) }
}

/** Every value under `root`, whose own text is not looked into. */
function countValues(root: unknown, counts: StoreCounts): void {
  const stack = [root]
  while (stack.length) {
    const value = stack.pop()
    counts.nodes++
    if (value === null || typeof value !== 'object') continue
    counts.objects++
    for (const item of Array.isArray(value) ? value : Object.values(value)) if (item !== undefined) stack.push(item)
  }
}

function countRows(rows: readonly Message[], counts: StoreCounts): void {
  for (const row of rows) {
    if (row.role === 'tool' && !row.subagent) counts.toolCalls++
    counts.diffs += row.tool?.diffs?.length ?? 0
    if (!row.subagent) continue
    counts.subagentSteps += row.subagent.steps.length
    countRows(row.subagent.steps, counts)
  }
}

function countTask(task: AcpTask): StoreCounts {
  const counts: StoreCounts = { messages: task.messages.length, toolCalls: 0, subagentSteps: 0, diffs: 0, objects: 0, nodes: 0 }
  countRows(task.messages, counts)
  countValues(task, counts)
  return counts
}

async function generateStore({ directory, store: wanted }: GenerateRequest): Promise<GeneratedStore> {
  const store = createAcpStore(directory)
  const ids: Record<'small' | 'medium' | 'large', string[]> = { small: [], medium: [], large: [] }
  let huge: AcpTask | undefined
  let hugeBuilt: { transcript: Transcript; newestTurnBytes: number }
  let sessions = 0
  try {
    const state = await store.load()
    huge = Object.values(state.tasks)[0]
    if (huge) await store.loadRows(huge)
    if (!huge || Object.keys(state.tasks).length !== 1) throw new Error('the store must hold exactly the session a Host created')
    const hugeId = huge.summary.id
    const cwd = huge.acp.cwd
    await mkdir(join(cwd, 'src'), { recursive: true })
    for (const file of FILES) await writeFile(join(cwd, file), 'export const rows = []\n')
    // The newest activity is an hour ago, so that nothing here counts as just finished; every session is an hour apart.
    const newest = Date.now() - 3_600_000
    const put = (id: string, title: string, transcript: Transcript, updatedAt: number): void => {
      const at = new Date(updatedAt).toISOString()
      const dense = transcript instanceof DenseTranscript ? denseUsage(transcript) : undefined
      state.tasks[id] = {
        ...huge!,
        summary: {
          ...huge!.summary,
          id,
          title,
          createdAt: transcript.messages[0]!.createdAt!,
          updatedAt: at,
          ...(dense ? { usage: dense.usage } : {}),
        },
        ...(transcript instanceof DenseTranscript ? denseTask(huge!, transcript) : {}),
        messages: transcript.messages,
        revision: transcript.messages.length,
        acp: {
          ...huge!.acp,
          turnSeq: transcript.turns,
          ...(dense ? { turnSessionTotals: dense.totals } : {}),
          ...(id === hugeId ? {} : { acpSessionId: `sess-${sha256(id).slice(0, 32)}` }),
        },
      }
      Object.assign(state.receipts, transcript.receipts)
    }
    // Room for more turns than the average size gives, so that no message is later than its session.
    const started = (updatedAt: number, bytes: number, turnBytes: number) => updatedAt - Math.ceil((bytes / turnBytes) * 1.25 + 8) * TURN_MS
    for (const [kind, turnBytes] of [
      ['small', 8 * 1024],
      ['medium', 32 * 1024],
      ['large', 64 * 1024],
    ] as const) {
      const { count, bytes } = wanted.sizes[kind]
      for (let index = 0; index < count; index++) {
        const name = `${kind}-${index}`
        const hash = sha256(name)
        const id = `task-${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
        const updatedAt = newest - ++sessions * 3_600_000
        let transcript: Transcript
        if (wanted.shape === 'dense') {
          const { maxBytes } = wanted.sizes.large
          const size = kind === 'large' && count > 1 ? bytes + ((maxBytes - bytes) * index) / (count - 1) : bytes
          const dense = new DenseTranscript(name, id, cwd, started(updatedAt, size, turnBytes), wanted.sizes.density)
          dense.workUntil(size)
          transcript = dense
        } else {
          transcript = new Transcript(name, id, cwd, started(updatedAt, bytes, turnBytes))
          transcript.fill(bytes, turnBytes)
        }
        put(id, `Synthetic ${kind} session ${index + 1}`, transcript, updatedAt)
        ids[kind].push(id)
      }
    }
    const hugeFrom = started(newest, wanted.sizes.huge.bytes, 64 * 1024)
    if (wanted.shape === 'dense') {
      const { bytes, newestTurnBytes } = wanted.sizes.huge
      const dense = new DenseTranscript('huge', hugeId, cwd, hugeFrom, wanted.sizes.density)
      dense.workUntil(bytes - newestTurnBytes)
      const before = dense.bytes
      dense.work(Infinity, newestTurnBytes)
      hugeBuilt = { transcript: dense, newestTurnBytes: dense.bytes - before }
    } else hugeBuilt = hugeTranscript(hugeId, cwd, hugeFrom, wanted.sizes.huge)
    // The receipts of what the Host asked while it created the session go with the messages they stood for.
    for (const [key, receipt] of Object.entries(state.receipts))
      if (receipt.taskId === hugeId && receipt.kind !== 'create') delete state.receipts[key]
    put(hugeId, 'Synthetic huge session', hugeBuilt.transcript, newest)
    sessions++
    await commitAll(store, state)
  } finally {
    await store.close()
  }

  // Writing checks nothing: read the store back as the Host will, and refuse to measure one it would not load whole.
  const reader = createAcpStore(directory)
  const fileOf = (id: string) => join(directory, ACP_STORE_DIRECTORY, 'sessions', sessionLogName(id))
  let read: GeneratedStore['largest']
  try {
    const { tasks } = await reader.load()
    for (const task of Object.values(tasks)) await reader.loadRows(task)
    read = Object.entries(tasks).map(([id, task]) => ({ id, bytes: statSync(fileOf(id)).size, ...countTask(task) }))
    if (read.length !== sessions || reader.held().length) throw new Error(`the store reads back ${read.length} of ${sessions} sessions`)
  } finally {
    await reader.close()
  }
  const counts: StoreCounts = { messages: 0, toolCalls: 0, subagentSteps: 0, diffs: 0, objects: 0, nodes: 0 }
  for (const session of read) for (const key of Object.keys(counts) as Array<keyof StoreCounts>) counts[key] += session[key]
  const hugeFile = fileOf(huge.summary.id)
  return {
    sessions,
    small: ids.small[0]!,
    large: ids.large[0]!,
    huge: huge.summary.id,
    hugeFile,
    hugeFileBytes: statSync(hugeFile).size,
    hugeMessages: hugeBuilt.transcript.messages.length,
    hugeNewestTurnBytes: hugeBuilt.newestTurnBytes,
    largest: read.toSorted((a, b) => b.bytes - a.bytes).slice(0, 16),
    counts,
  }
}

process.once('message', (request: GenerateRequest) => {
  void generateStore(request).then(
    result => process.send!({ result }, () => process.disconnect()),
    (error: unknown) =>
      process.send!({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }, () => process.disconnect()),
  )
})
