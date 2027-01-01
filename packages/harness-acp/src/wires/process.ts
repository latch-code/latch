import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'
import { timedSync } from '@latch-code/core/node-kit'
import type { TraceSink } from './trace.ts'

export interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  /**
   * Why Latch ended the process. Absent when the agent exited by itself. `overflow`: it wrote a line past the limit;
   * `stalled`: what Latch sent and it had not read yet passed the limit of the write queue.
   */
  reason?: 'stop' | 'kill' | 'overflow' | 'stalled' | 'spawn'
  /** Task whose unsettled cancel forced the kill. */
  cause?: string
  /** Spawn failure, when the process never started. */
  error?: string
  /** Redacted end of the agent's stderr. */
  stderr: string
  /** Lines on its stdout that were not handled as a message of the protocol, when there were any. */
  noise?: number
  /**
   * The most that ever waited for it to read at once, in the characters the write queue's limit is counted in, when
   * anything waited: for `stalled`, what had piled up when it was ended.
   */
  queuedMax?: number
}

export class ConnectionClosed extends Error {
  constructor(readonly info: ExitInfo) {
    super('Agent process exited')
    this.name = 'ConnectionClosed'
  }
}

/** The process is being stopped, so a new request would never be read. Nothing was sent. */
export class ConnectionStopping extends Error {
  constructor() {
    super('Agent process is stopping')
    this.name = 'ConnectionStopping'
  }
}

export class RequestTimeout extends Error {
  /** `afterMs`: where that is not the time the request was given. */
  constructor(
    readonly method: string,
    readonly afterMs?: number,
  ) {
    super(`${method} timed out`)
    this.name = 'RequestTimeout'
  }
}

export interface SpawnSpec {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  maxLineBytes: number
  redact(text: string): string
  /** The owner's log, for what is said about the process outside a session. Without it nothing is said. */
  log?(text: string): void
  /**
   * What Latch sent is piling up unread: called once when the queue passes a quarter of its limit or has been held up
   * for half a minute, and again only for a pile that builds after the queue emptied. Long before the limit ends the
   * process as `stalled`, which until then gave no sign.
   */
  backlog?(waiting: WriteBacklog): void
  /**
   * The owner's opt-in protocol trace of this process (`trace.ts`): handed every line Latch writes to the process and
   * every line read from it, where the wire exchanges lines at all. It keeps their structure and none of their content.
   */
  trace?: TraceSink
}

/** `queued` and `limit` in the characters the queue is counted in; `blockedMs` since the agent last took everything. */
export interface WriteBacklog {
  queued: number
  limit: number
  blockedMs: number
}

/**
 * What a wire reads from its process: one JSON object per line, then the end of the process. Without `record` or `text`
 * the process's stdin and stdout are the caller's own (`streams`), for a library that speaks to the process itself.
 */
export interface ProcessEvents {
  record?(message: Record<string, unknown>): void
  /** A line on stdout that is not a JSON object, for a program that speaks elsewhere and only says where on stdout. */
  text?(line: string): void
  /** Called once, before `exited` resolves. */
  closed(info: ExitInfo): void
}

const STDERR_LIMIT = 64 * 1024
const STDERR_TAIL = 600
const WRITE_QUEUE_LIMIT = 64 * 1024 * 1024
let writeQueueLimit = WRITE_QUEUE_LIMIT
/** The share of the limit, and the time held up, from which a backlog is worth a line in the log. */
const BACKLOG_WARN_SHARE = 0.25
const BACKLOG_WARN_MS = 30_000
let backlogWarnMs = BACKLOG_WARN_MS

/** Tests only: how long a queue may be held up before it is reported (`undefined` restores the default). */
export function setBacklogWarnMs(next: number | undefined): void {
  backlogWarnMs = next ?? BACKLOG_WARN_MS
}

/** Tests only: how much an agent may leave unread before it is ended (`undefined` restores the limit). */
export function setWriteQueueLimit(next: number | undefined): void {
  writeQueueLimit = next ?? WRITE_QUEUE_LIMIT
}
/** After the leader exits, a grandchild could hold the pipes open; stop waiting for them. */
const CLOSE_FALLBACK_MS = 2_000
/** An agent that closed its stdout says nothing more: how long its own exit has, and then its SIGTERM. */
const OUTPUT_END_MS = 250
const PROCESS_LIST_MS = 2_000

/** `pid ppid pgid` and the start time of every process, a line each, or undefined when they cannot be read. Replaced in tests. */
type Lister = (timeoutMs: number) => Promise<string | undefined>
const psListing: Lister = timeoutMs =>
  new Promise(resolve => {
    if (process.platform === 'win32') return resolve(undefined)
    // A fixed program with no inherited environment, as other system reads here run.
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=,ppid=,pgid=,lstart='],
      { env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error ? undefined : stdout),
    )
  })
let lister: Lister = psListing

/** Tests only: how the process list is read (`undefined` restores `ps`). */
export function setProcessLister(next: Lister | undefined): void {
  lister = next ?? psListing
}

interface ListedProcess {
  ppid: number
  pgid: number
  /** To the second, as `ps` writes it: with its PID it tells a process from another that was given the PID later. */
  start: string
}

async function listProcesses(timeoutMs = PROCESS_LIST_MS): Promise<Map<number, ListedProcess> | undefined> {
  const listing = await lister(Math.max(1, Math.min(timeoutMs, PROCESS_LIST_MS)))
  if (listing === undefined) return undefined
  const listed = new Map<number, ListedProcess>()
  for (const line of listing.split('\n')) {
    const [pid, ppid, pgid, ...start] = line.trim().split(/\s+/u)
    if (Number(pid) && Number(ppid) && Number(pgid))
      listed.set(Number(pid), { ppid: Number(ppid), pgid: Number(pgid), start: start.join(' ') })
  }
  return listed
}

/**
 * The processes below `root`, each with its process group, from one listing. Undefined when the listing could not be
 * read (no `ps`, Windows, a failure or timeout): a caller then cannot tell what is the agent's, and kills nothing by pid.
 */
export async function descendants(root: number, timeoutMs = PROCESS_LIST_MS): Promise<Map<number, number> | undefined> {
  const listed = await listProcesses(timeoutMs)
  return listed && below(listed, root)
}

/** A start near the turn boundary cannot prove a command never ran. Allow for both the boot clock and ps rounding
 * down to seconds. An unreadable start also counts as potentially current. */
export async function groupsSince(root: number, since: number): Promise<number[] | undefined> {
  const listed = await listProcesses()
  if (!listed) return undefined
  return [...below(listed, root)].flatMap(([pid, pgid]) =>
    pgid === listed.get(root)?.pgid || Date.parse(listed.get(pid)!.start + ' UTC') + 2_000 <= since ? [] : [pid],
  )
}

function below(listed: ReadonlyMap<number, ListedProcess>, root: number): Map<number, number> {
  const found = new Map<number, number>()
  const children = new Map<number, Array<{ pid: number; pgid: number }>>()
  for (const [pid, { ppid, pgid }] of listed) {
    let list = children.get(ppid)
    if (!list) {
      list = []
      children.set(ppid, list)
    }
    list.push({ pid, pgid })
  }
  const queue = [root]
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (found.has(child.pid) || child.pid === root) continue
      found.set(child.pid, child.pgid)
      queue.push(child.pid)
    }
  }
  return found
}

/** SIGKILL for a process and, when it leads its own group, the whole group. */
export function killProcess(pid: number, pgid: number | undefined): void {
  try {
    if (pgid === pid) process.kill(-pid, 'SIGKILL')
    else process.kill(pid, 'SIGKILL')
  } catch {
    /* Already gone. */
  }
}

/** Whether any process of the group is left: `kill(-pgid, 0)` fails with ESRCH only once none is. */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** How long the lifeline's SIGTERM has before its SIGKILL, in the whole seconds `sleep` portably takes. */
const LIFELINE_GRACE_SECONDS = 2
/**
 * Ends an agent with its Host, whatever ended the Host. An agent runs in a process group of its own and only learns of
 * the Host's death by its stdin ending; one that ignores that, or a helper it left in its group, would run on with no
 * one to stop it. So each agent has a watcher: a POSIX `sh` in a session of its own that only reads the pipe the Host
 * holds. `done` on it is the Host saying the agent's leader has exited, and the watcher goes. The pipe ending without
 * it means the Host is gone: the agent's group (`$1`) gets SIGTERM and, if any of it is left after the grace, SIGKILL.
 * What the agent started in groups of their own is looked up before that, while it is still their parent, and killed
 * last if the agent has not ended it: only a process whose PID, group and start time are still those.
 *
 * While the Host lives the watcher signals nothing, so every stop keeps its own signals, order and exit reason. It is
 * told `done` the moment the leader exits, since the group's ID may be given to another process once the group is empty.
 * The group is the one the Host itself signals.
 *
 * The grace is counted with `sleep`, the only way a POSIX `sh` has to wait. Where `sleep` cannot run (it is not in the
 * watcher's PATH, or the system refuses to start it) a loop that went on would spend the grace in an instant and KILL
 * at once, so the watcher stops there instead: the group has had its SIGTERM and gets no SIGKILL. Without `ps` or `awk`
 * nothing is known of other groups, and they are left alone.
 */
export const LIFELINE_SCRIPT = [
  'IFS= read -r said',
  '[ "$said" = done ] && exit 0',
  // Lines of `pid pgid start`.
  `strays=$(ps -A -o pid=,ppid=,pgid=,lstart= 2>/dev/null | awk -v root="$1" '
    { parent[$1] = $2; group[$1] = $3; start[$1] = $4 " " $5 " " $6 " " $7 " " $8 }
    END {
      for (pid in parent) {
        at = pid
        for (n = 0; n < 64 && at != root && at in parent; n++) at = parent[at]
        if (at == root && group[pid] != root) print pid, group[pid], start[pid]
      }
    }' 2>/dev/null)`,
  'kill -s TERM -- "-$1" 2>/dev/null',
  'n=0',
  `while [ "$n" -lt ${LIFELINE_GRACE_SECONDS} ] && kill -s 0 -- "-$1" 2>/dev/null; do`,
  '  sleep 1 2>/dev/null || exit 0',
  '  n=$((n + 1))',
  'done',
  'kill -s 0 -- "-$1" 2>/dev/null && kill -s KILL -- "-$1" 2>/dev/null',
  `printf '%s\\n' "$strays" | while read -r pid known; do`,
  '  [ -n "$pid" ] && [ "$(echo $(ps -o pgid=,lstart= -p "$pid" 2>/dev/null))" = "$known" ] || continue',
  '  [ "${known%% *}" = "$pid" ] && pid="-$pid"',
  '  kill -s KILL -- "$pid" 2>/dev/null',
  'done',
].join('\n')
let lifelineFailureLogged = false

/**
 * The Host's end of a watcher for the group `pgid`, or undefined when none could be started. An agent runs without one
 * rather than not at all; the first failure is logged, and later ones would only repeat it.
 */
function startLifeline(pgid: number, spec: SpawnSpec): Writable | undefined {
  const failed = (error: unknown): void => {
    if (lifelineFailureLogged) return
    lifelineFailureLogged = true
    try {
      const reason = spec.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)
      spec.log?.(`无法启动 Agent 进程的看护进程（${reason}）；Agent 照常运行，但 Host 被强行结束时它可能留下。`)
    } catch {
      /* Diagnostics never stop an agent from starting. */
    }
  }
  try {
    const watcher = spawn('/bin/sh', ['-c', LIFELINE_SCRIPT, 'latch-agent-lifeline', String(pgid)], {
      cwd: '/',
      // Only what `sleep` is found with: nothing of the Host's or the agent's environment.
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'ignore', 'ignore'],
      // A session of its own: a signal to the Host's process group or terminal does not take it along.
      detached: true,
    })
    watcher.on('error', failed)
    // No descriptors left for the start (EMFILE, ENFILE): the child has no pipes, and why follows as its 'error' event.
    if (!watcher.stdin) return undefined
    // EPIPE once the watcher is gone: there is nobody left to tell.
    watcher.stdin.on('error', () => {})
    // The Host's exit never waits for a watcher: its pipe closing is what the watcher waits for.
    watcher.unref()
    ;(watcher.stdin as Socket).unref()
    return watcher.stdin
  } catch (error) {
    failed(error)
    return undefined
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One agent process exchanging newline-delimited JSON objects over stdio, whatever protocol they carry. */
export class AgentProcess {
  readonly exited: Promise<ExitInfo>
  /** Lines on stdout that were not messages of the protocol. */
  noise = 0
  private resolveExited!: (info: ExitInfo) => void
  private parts: Buffer[] = []
  private partLength = 0
  private stderr: Buffer[] = []
  private stderrLength = 0
  private stderrDiagnostic?: string
  private queue: string[] = []
  private queued = 0
  /** The most `queued` has been. */
  private queuedMax = 0
  private blocked = false
  /** When stdin first refused more, since the queue was last empty. */
  private blockedSince?: number
  /** This pile was reported; cleared once the queue has emptied. */
  private backlogSaid = false
  /** What it left unread passed the limit: it is being ended, and nothing more is written to it. */
  private stalled = false
  private exitCode: number | null = null
  private exitSignal: NodeJS.Signals | null = null
  private leaderExited = false
  private reason?: ExitInfo['reason']
  private forced = false
  private cause?: string
  private spawnError?: string
  private info?: ExitInfo
  private fallback?: NodeJS.Timeout
  private outputEnd?: NodeJS.Timeout
  /** It was ended for having closed its stdout, which reads as an exit of its own. */
  private gaveUp = false
  /** What it was last seen to run in groups of their own (`noteStrays`). */
  private noted: Array<[pid: number, known: ListedProcess]> = []

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly spec: SpawnSpec,
    private readonly events: ProcessEvents,
    /** Whether the program ends when its stdin does; one that does not is signalled at once on `stop`. */
    private readonly endsWithStdin: boolean,
    /** The Host's end of the agent's lifeline (`startLifeline`), until the leader exits. */
    private lifeline: Writable | undefined,
  ) {
    this.exited = new Promise(resolve => {
      this.resolveExited = resolve
    })
    if (events.record || events.text)
      child.stdout.on('data', (chunk: Buffer) => timedSync('agent.output', () => this.onData(chunk), chunk.length))
    // A program that speaks elsewhere (`text`) may close it.
    if (!events.text) child.stdout.on('end', () => this.onOutputEnd())
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk))
    child.stdin.on('drain', () => this.onDrain())
    // EPIPE after the agent exits is expected; the exit path reports it.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {})
    child.on('error', error => this.onError(error))
    child.on('exit', (code, signal) => this.onExit(code, signal))
    child.on('close', () => this.finish())
  }

  /**
   * Throws for invalid arguments and, with a system error's `code`, where the system has nothing left for a process;
   * launch failures such as ENOENT arrive as an exit with `reason: 'spawn'`.
   */
  static spawn(spec: SpawnSpec, events: ProcessEvents, options: { endsWithStdin?: boolean } = {}): AgentProcess {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A separate process group lets one signal reach every helper process the agent starts.
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    // No descriptors left: the child has no pipes, and its 'error' event follows.
    if (!child.stdin) {
      ;(child as ChildProcess).on('error', () => {})
      throw Object.assign(new Error(`spawn ${spec.command} EMFILE`), { code: 'EMFILE' })
    }
    const lifeline = child.pid === undefined || process.platform === 'win32' ? undefined : startLifeline(child.pid, spec)
    return new AgentProcess(child, spec, events, options.endsWithStdin ?? true, lifeline)
  }

  get closed(): boolean {
    return this.info !== undefined
  }
  /** The exit, once the process is gone. */
  get exit(): ExitInfo | undefined {
    return this.info
  }
  /** Exited, being stopped, or no longer accepting input: hand no new work to it. */
  get stopping(): boolean {
    return this.info !== undefined || this.reason !== undefined || this.child.stdin.destroyed || this.child.stdin.writableEnded
  }
  /**
   * A forced end is under way (`stop('kill')`, also after a gentler stop): what the agent still says may answer for
   * what the kill did, such as a command `killStrays` ended, and is no report of its own.
   */
  get killing(): boolean {
    return this.forced
  }
  get pid(): number | undefined {
    return this.child.pid
  }
  /** The process's own stdin and stdout, for a caller that reads and writes them itself (no `record`). */
  get streams(): { stdin: Writable; stdout: Readable } {
    return { stdin: this.child.stdin, stdout: this.child.stdout }
  }
  /** A signal to every process of the group, as `stop` sends them; for a library that ends the process its own way. */
  signal(signal: NodeJS.Signals): void {
    if (!this.info) this.signalGroup(signal)
  }

  write(message: unknown): void {
    if (this.info || this.stalled || this.child.stdin.destroyed || this.child.stdin.writableEnded) return
    // Agents that read with line splitters treating U+2028/U+2029 as breaks would otherwise see a torn message.
    let json = JSON.stringify(message)
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
    // Half of a surrogate pair is the one thing JSON writes as `\ud…`, and parsers in other languages refuse the line.
    if (json.includes('\\ud')) json = json.replace(/\\(?:\\|ud[0-9a-f]{3})/g, escape => (escape === '\\\\' ? escape : '\\ufffd'))
    const line = `${json}\n`
    this.spec.trace?.line('out', line)
    if (this.blocked) {
      this.queue.push(line)
      this.queued += line.length
      if (this.queued > this.queuedMax) this.queuedMax = this.queued
      if (!this.backlogSaid) this.checkBacklog()
      if (this.queued > writeQueueLimit) {
        // Told apart from a kill someone asked for: the turn's note names what happened.
        this.reason ??= 'stalled'
        // It is stopped once and reads nothing more: what waited for it goes now, and nothing else is kept.
        this.stalled = true
        this.queue = []
        this.queued = 0
        void this.stop('kill', 0)
      }
      return
    }
    if (!this.child.stdin.write(line)) this.block()
  }

  private block(): void {
    this.blocked = true
    this.blockedSince ??= performance.now()
  }

  /** Only reached while a write waits in the queue, so a process that reads as fast as Latch writes pays nothing for it. */
  private checkBacklog(): void {
    const blockedMs = performance.now() - (this.blockedSince ?? performance.now())
    if (this.queued <= writeQueueLimit * BACKLOG_WARN_SHARE && blockedMs < backlogWarnMs) return
    this.backlogSaid = true
    try {
      this.spec.backlog?.({ queued: this.queued, limit: writeQueueLimit, blockedMs: Math.round(blockedMs) })
    } catch {
      /* Diagnostics never stop a write. */
    }
  }

  /** `stop`: end stdin, then SIGTERM, then SIGKILL the group. `kill` skips stdin. Resolves once the process is gone. */
  async stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo> {
    if (this.info) return this.info
    if (!this.reason) {
      this.reason = reason
      this.cause = cause
    }
    if (reason === 'kill') this.forced = true
    if (reason === 'stop' && !this.leaderExited) {
      this.child.stdin.end()
      if (this.endsWithStdin && (await this.waitFor(graceMs))) return this.exited
    }
    // A forced end takes along what the agent started in groups of their own (Codex runs each command in one), which the
    // group's signal misses and which would outlive it: found while the leader is alive, before they are reparented.
    if (reason === 'kill' && !this.info && !this.leaderExited) await this.killStrays()
    if (!this.info && !this.leaderExited) {
      this.signalGroup('SIGTERM')
      if (await this.waitFor(graceMs)) return this.exited
    }
    // A graceful stop that escalates to SIGKILL must still collect detached descendants before the leader is killed,
    // and mark `forced` so wires ignore post-kill completions while `killStrays` runs.
    if (!this.info) this.forced = true
    if (!this.info && !this.leaderExited) await this.killStrays()
    if (!this.info) this.signalGroup('SIGKILL')
    return this.exited
  }

  stderrTail(limit = STDERR_TAIL): string {
    const text = this.info
      ? (this.stderrDiagnostic ?? this.info.stderr)
      : this.spec.redact(Buffer.concat(this.stderr).toString('utf8')).trim()
    if (text.length <= limit) return text
    const tail = text.slice(-limit)
    const newline = tail.indexOf('\n')
    return `…${newline >= 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail}`
  }

  private async killStrays(): Promise<void> {
    const pid = this.child.pid
    if (pid === undefined) return
    const deadline = performance.now() + PROCESS_LIST_MS
    let below = await descendants(pid)
    // A transient failure may leave time for a fresh listing before killing and reparenting the agent's commands.
    const remainingMs = Math.floor(deadline - performance.now())
    if (below === undefined && !this.info && !this.leaderExited && remainingMs > 0) {
      below = await descendants(pid, remainingMs)
    }
    // Once the owned leader exits, an in-flight listing can name reparented or re-used PIDs. Its ancestry is no authority.
    if (this.info || this.leaderExited) return
    for (const [stray, pgid] of below ?? []) if (pgid !== pid) killProcess(stray, pgid)
  }

  /**
   * Notes what runs below the agent in groups of their own, for `endNoted`: once an agent has crashed nothing tells
   * them from anyone else's. Called when it is known to leave a command running, which is seldom.
   */
  async noteStrays(): Promise<void> {
    const pid = this.child.pid
    if (pid === undefined || this.leaderExited) return
    const listed = await listProcesses()
    if (!listed || this.leaderExited) return
    this.noted = [...below(listed, pid)].flatMap(([stray, pgid]) => (pgid === pid ? [] : [[stray, listed.get(stray)!]]))
  }

  /** Ends what a crashed agent left of those: only what is still the process that was noted. */
  private async endNoted(): Promise<void> {
    const listed = this.noted.length ? await listProcesses() : undefined
    for (const [pid, { pgid, start }] of this.noted) {
      const now = listed?.get(pid)
      if (start && now?.start === start && now.pgid === pgid) killProcess(pid, pgid)
    }
  }

  private async waitFor(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), ms)
    })
    try {
      return await Promise.race([this.exited.then(() => true), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    const pid = this.child.pid
    if (pid === undefined) return
    try {
      if (process.platform === 'win32') this.child.kill(signal)
      else process.kill(-pid, signal)
    } catch {
      /* The group has already exited. */
    }
  }

  private onDrain(): void {
    this.blocked = false
    while (!this.blocked && this.queue.length) {
      const line = this.queue.shift()!
      this.queued -= line.length
      if (!this.child.stdin.write(line)) this.block()
    }
    // It took everything: a pile that builds from here is a new one, and is reported again.
    if (!this.blocked) {
      this.blockedSince = undefined
      this.backlogSaid = false
    }
  }

  private onData(chunk: Buffer): void {
    if (this.info || this.reason === 'overflow') return
    let start = 0
    for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, newline)
      start = newline + 1
      if (this.partLength + piece.length > this.spec.maxLineBytes) return this.overflow()
      const line = this.partLength ? Buffer.concat([...this.parts, piece]) : piece
      this.parts = []
      this.partLength = 0
      this.onLine(line)
      if (this.info) return
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start)
      if (this.partLength + rest.length > this.spec.maxLineBytes) return this.overflow()
      this.parts.push(rest)
      this.partLength += rest.length
    }
  }

  private overflow(): void {
    this.parts = []
    this.partLength = 0
    this.reason ??= 'overflow'
    void this.stop('kill', 0)
  }

  private onLine(raw: Buffer): void {
    let text = raw.toString('utf8')
    if (text.endsWith('\r')) text = text.slice(0, -1)
    if (!text.trim()) return
    this.spec.trace?.line('in', text)
    let message: unknown
    try {
      message = timedSync('agent.line', () => JSON.parse(text) as unknown, raw.length)
    } catch {
      message = undefined
    }
    // A JSON-RPC batch is its messages, one after the other.
    const records = (this.events.record && Array.isArray(message) ? message : [message]).filter(isRecord)
    for (const record of records) this.events.record?.(record)
    if (records.length) return
    if (this.events.text) this.events.text(text)
    else this.noise++
  }

  private onOutputEnd(): void {
    if (this.info || this.leaderExited || this.reason) return
    this.outputEnd = setTimeout(() => {
      if (this.info || this.leaderExited || this.reason) return
      this.gaveUp = true
      void this.stop('kill', OUTPUT_END_MS)
    }, OUTPUT_END_MS)
  }

  private onStderr(chunk: Buffer): void {
    this.stderr.push(chunk)
    this.stderrLength += chunk.length
    while (this.stderr.length > 1 && this.stderrLength - this.stderr[0].length >= STDERR_LIMIT) {
      this.stderrLength -= this.stderr.shift()!.length
    }
  }

  private onError(error: Error): void {
    if (this.child.pid !== undefined) return
    this.spawnError = error.message
    this.reason ??= 'spawn'
    this.finish()
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.leaderExited = true
    clearTimeout(this.outputEnd)
    this.exitCode = code
    this.exitSignal = signal
    // Helpers left in the group are orphans of a dead agent.
    this.signalGroup('SIGKILL')
    if (!this.reason && code !== 0) void this.endNoted()
    // The group is dealt with, and its ID is the agent's no longer.
    this.lifeline?.end('done\n')
    this.lifeline = undefined
    this.fallback = setTimeout(() => {
      this.child.stdout.destroy()
      this.child.stderr.destroy()
      this.finish()
    }, CLOSE_FALLBACK_MS)
    this.fallback.unref()
  }

  private finish(): void {
    if (this.info) return
    clearTimeout(this.fallback)
    if (this.partLength && this.reason !== 'overflow') {
      const line = Buffer.concat(this.parts)
      this.parts = []
      this.partLength = 0
      this.onLine(line)
    }
    this.stderrDiagnostic = this.stderrTail(4096)
    this.info = {
      code: this.exitCode,
      signal: this.exitSignal,
      stderr: this.stderrTail(),
      ...(this.reason && !this.gaveUp ? { reason: this.reason } : {}),
      ...(this.cause ? { cause: this.cause } : {}),
      ...(this.spawnError ? { error: this.spawnError } : {}),
      ...(this.noise ? { noise: this.noise } : {}),
      ...(this.queuedMax ? { queuedMax: this.queuedMax } : {}),
    }
    this.queue = []
    this.queued = 0
    this.stderr = []
    this.stderrLength = 0
    try {
      this.events.closed(this.info)
    } finally {
      this.resolveExited(this.info)
    }
  }
}
