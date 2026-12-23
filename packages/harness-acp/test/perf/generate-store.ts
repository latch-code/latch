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
import { sessionFileName } from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import { ACP_STORE_DIRECTORY, createAcpStore, type AcpReceipt, type AcpTask } from '../../src/store.ts'

interface StoreSizes {
  small: { count: number; bytes: number }
  medium: { count: number; bytes: number }
  large: { count: number; bytes: number }
  huge: { bytes: number; newestTurnBytes: number; toolOutputs: number; toolOutputBytes: number; subagentSteps: number }
}

interface GenerateRequest {
  /** The harness's own directory in the Host's data directory (`harnesses/<id>`). */
  directory: string
  sizes: StoreSizes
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
  private rows = 0
  private readonly random: () => number

  constructor(
    private readonly name: string,
    private readonly id: string,
    private readonly cwd: string,
    private readonly startedAt: number,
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
  private uuid(kind: string): string {
    const hash = sha256(`${this.name}:${kind}:${this.rows++}`)
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  }

  private at(offsetMs: number): string {
    return new Date(this.startedAt + this.turns * TURN_MS + offsetMs).toISOString()
  }

  private push(message: Message): void {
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

async function generateStore({ directory, sizes }: GenerateRequest): Promise<GeneratedStore> {
  const store = createAcpStore(directory)
  const ids: Record<'small' | 'medium' | 'large', string[]> = { small: [], medium: [], large: [] }
  let huge: AcpTask | undefined
  let hugeBuilt: ReturnType<typeof hugeTranscript>
  let sessions = 0
  try {
    const state = await store.load()
    huge = Object.values(state.tasks)[0]
    if (!huge || Object.keys(state.tasks).length !== 1) throw new Error('the store must hold exactly the session a Host created')
    const hugeId = huge.summary.id
    const cwd = huge.acp.cwd
    await mkdir(join(cwd, 'src'), { recursive: true })
    for (const file of FILES) await writeFile(join(cwd, file), 'export const rows = []\n')
    // The newest activity is an hour ago, so that nothing here counts as just finished; every session is an hour apart.
    const newest = Date.now() - 3_600_000
    const put = (id: string, title: string, transcript: Transcript, updatedAt: number): void => {
      const at = new Date(updatedAt).toISOString()
      state.tasks[id] = {
        ...huge!,
        summary: { ...huge!.summary, id, title, createdAt: transcript.messages[0]!.createdAt!, updatedAt: at },
        messages: transcript.messages,
        revision: transcript.messages.length,
        acp: {
          ...huge!.acp,
          turnSeq: transcript.turns,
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
      for (let index = 0; index < sizes[kind].count; index++) {
        const name = `${kind}-${index}`
        const hash = sha256(name)
        const id = `task-${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
        const updatedAt = newest - ++sessions * 3_600_000
        const transcript = new Transcript(name, id, cwd, started(updatedAt, sizes[kind].bytes, turnBytes))
        transcript.fill(sizes[kind].bytes, turnBytes)
        put(id, `Synthetic ${kind} session ${index + 1}`, transcript, updatedAt)
        ids[kind].push(id)
      }
    }
    hugeBuilt = hugeTranscript(hugeId, cwd, started(newest, sizes.huge.bytes, 64 * 1024), sizes.huge)
    // The receipts of what the Host asked while it created the session go with the messages they stood for.
    for (const [key, receipt] of Object.entries(state.receipts))
      if (receipt.taskId === hugeId && receipt.kind !== 'create') delete state.receipts[key]
    put(hugeId, 'Synthetic huge session', hugeBuilt.transcript, newest)
    sessions++
    await store.write(state, { sessions: 'all', header: true })
  } finally {
    await store.close()
  }

  // Writing checks nothing: read the store back as the Host will, and refuse to measure one it would not load whole.
  const reader = createAcpStore(directory)
  try {
    const read = Object.keys((await reader.load()).tasks).length
    if (read !== sessions || reader.held().length) throw new Error(`the store reads back ${read} of ${sessions} sessions`)
  } finally {
    await reader.close()
  }
  const hugeFile = join(directory, ACP_STORE_DIRECTORY, 'sessions', sessionFileName(huge.summary.id))
  return {
    sessions,
    small: ids.small[0]!,
    large: ids.large[0]!,
    huge: huge.summary.id,
    hugeFile,
    hugeFileBytes: statSync(hugeFile).size,
    hugeMessages: hugeBuilt.transcript.messages.length,
    hugeNewestTurnBytes: hugeBuilt.newestTurnBytes,
  }
}

process.once('message', (request: GenerateRequest) => {
  void generateStore(request).then(
    result => process.send!({ result }, () => process.disconnect()),
    (error: unknown) =>
      process.send!({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }, () => process.disconnect()),
  )
})
