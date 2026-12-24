import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, stat, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

// The protocol trace: an owner's opt-in record of the lines Latch and one agent process exchanged, for finding out why a
// Harness misbehaves. It keeps the shape of the conversation and none of its content. A line is redacted as every
// diagnostic of the process is, then parsed and walked: a string stays only under one of the keys listed here (method
// names, IDs, kinds, statuses, option IDs, stop reasons), short and on one line, and redacted again by itself; every
// other string becomes its length, and the values that are content by nature (a call's raw input and output, a
// server's arguments, environment and headers) become their length whole. Numbers, booleans and null stay: error codes,
// capability flags, counts. A line that does not parse is recorded as its length.

/** A trace file stops growing here; the process goes on untraced. */
const TRACE_FILE_BYTES = 16 * 1024 * 1024
/** Trace files kept in a directory, the newest first; older ones are removed when a new one starts. */
const TRACE_FILES_KEPT = 20
/** A longer line is recorded as its length without being parsed. */
const TRACE_LINE_CHARS = 1024 * 1024
/** What may wait for the disk; past it lines are dropped and counted, never held. */
const TRACE_PENDING_BYTES = 4 * 1024 * 1024
const KEPT_CHARS = 128
const DEPTH = 48

/** The keys whose string values a trace keeps. */
const KEPT_KEYS: ReadonlySet<string> = new Set([
  'jsonrpc',
  'method',
  'id',
  'requestId',
  'sessionId',
  'parentSessionId',
  'messageId',
  'toolCallId',
  'threadId',
  'turnId',
  'itemId',
  'sessionUpdate',
  'type',
  'role',
  'kind',
  'status',
  'stopReason',
  'optionId',
  'outcome',
  'modeId',
  'currentModeId',
  'configId',
  'category',
  'priority',
  'mimeType',
])
/** The keys whose value is content whatever its shape: recorded as the length of its JSON. */
const BODY_KEYS: ReadonlySet<string> = new Set([
  'rawInput',
  'rawOutput',
  'input',
  'output',
  'arguments',
  'args',
  'env',
  'headers',
  'mcpServers',
])
const PLAIN_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/u

const length = (chars: number): string => `<${chars} chars>`

function scrub(value: unknown, key: string, redact: (text: string) => string, depth: number): unknown {
  if (typeof value === 'string') {
    if (!KEPT_KEYS.has(key) || value.length > KEPT_CHARS || /[\r\n]/u.test(value)) return length(value.length)
    return redact(value)
  }
  if (value === null || typeof value !== 'object') return value
  if (BODY_KEYS.has(key) || depth >= DEPTH) return length(JSON.stringify(value).length)
  if (Array.isArray(value)) return value.map(item => scrub(item, key, redact, depth + 1))
  const kept: Record<string, unknown> = {}
  let odd = 0
  for (const [name, item] of Object.entries(value)) {
    // A key that is not a plain name may itself be content (a path a map is keyed by).
    if (PLAIN_KEY.test(name)) kept[name] = scrub(item, name, redact, depth + 1)
    else kept[`<key ${++odd}: ${name.length} chars>`] = scrub(item, '', redact, depth + 1)
  }
  return kept
}

/**
 * One line as a trace keeps it: JSON text with the same structure and no content, or the line's length when it is too
 * long or is not a JSON object or array.
 */
export function traceLine(line: string, redact: (text: string) => string): string {
  if (line.length > TRACE_LINE_CHARS) return length(line.length)
  let parsed: unknown
  try {
    parsed = JSON.parse(redact(line))
  } catch {
    return length(line.length)
  }
  if (parsed === null || typeof parsed !== 'object') return length(line.length)
  return JSON.stringify(scrub(parsed, '', redact, 0))
}

/** What a process's wire is handed: each line as it is written or read. */
export interface TraceSink {
  line(dir: 'out' | 'in', text: string): void
}

interface TraceOptions {
  directory: string
  /** The process's own redaction (`SpawnSpec.redact`). */
  redact: (text: string) => string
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
  private pendingBytes = 0
  private written = 0
  private dropped = 0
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
      this.add({ dir, line: traceLine(body, this.options.redact) })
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
    if (this.dropped && this.pendingBytes < TRACE_PENDING_BYTES) {
      const dropped = this.dropped
      this.dropped = 0
      this.add({ dropped })
    }
    const text = `${JSON.stringify({ at: Date.now(), ...record })}\n`
    const size = Buffer.byteLength(text)
    // Room is left for the mark that says why a trace ends.
    const room = this.maxBytes - (last ? 0 : 256)
    if (this.written + this.pendingBytes + size > room) {
      if (!last && !this.off) this.end({ stopped: 'size' })
      return
    }
    if (this.pendingBytes + size > TRACE_PENDING_BYTES && !last) {
      this.dropped++
      return
    }
    this.pending.push(text)
    this.pendingBytes += size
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
      this.pendingBytes = 0
      await handle.appendFile(chunk)
      this.written += Buffer.byteLength(chunk)
    }
    if (this.off && this.handle === handle) {
      this.handle = undefined
      await handle.close()
    }
  }

  private fail(error: unknown): void {
    this.off = true
    this.pending = []
    this.pendingBytes = 0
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
