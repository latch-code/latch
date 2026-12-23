/**
 * `pnpm perf:host`: measures one Host over a store of synthetic sessions and prints one JSON document. It asserts nothing
 * about speed; it fails only when the measurement itself did not work. See docs/TESTING.md「Host 性能基线」.
 *
 * Processes take turns, so that no one's work is counted as another's: one prepares the data directory and exits
 * (host-process.ts, then packages/harness-acp/test/perf/generate-store.ts), one runs a measured Host and samples its own
 * event loop, memory and CPU (host-process.ts again, started cold), and this one is the client. Two Hosts are measured one
 * after the other, since only the first read of a session in a Host's life is a cold one: the first is asked to open
 * sessions as a person does and changes nothing, the second serves the reads, the turn and the idle time.
 */
import { execFileSync, fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { arch, cpus, loadavg, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { DataScope, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { connect, type Frame, type PerfClient, type PerfStream } from './client.ts'
import type { HostCommand, HostDirectories, HostTraffic, ProfileOptions, StartResult, WindowResult } from './host-process.ts'

const USAGE = `用法：pnpm --silent perf:host [--quick] [--out <文件>] [--small <个数>] [--medium <个数>] [--large <个数>] [--huge-mb <MB>] [--idle-seconds <秒>]
      [--shape plain|dense] [--density <倍数>] [--data-scope files|all] [--draft] [--profile-dir <目录> | --no-profile]

在临时目录里生成合成会话，启动一个测试 Host，测量启动、读取、流式输出与空闲，把一份 JSON 写到标准输出（或 --out 的文件）。
--quick 用较小的数据，供改动时反复运行；基线用默认的完整数据。
--shape dense 生成对象密集的会话（大量工具调用、改动片段与子 Agent 步骤），--density 再把每段文字缩短这么多倍、行数增加这么多倍。
--data-scope 是读取设备的数据范围：files 同浏览器，all 同桌面端。--draft 在启动前留一个没有发出的附件。
每段都采 CPU profile 并汇总；--profile-dir 另存原始 .cpuprofile，--no-profile 不采样。`

const KB = 1024
const MB = 1024 * KB
const HARNESS_ID = 'acp-perf-fixture'
/** The measured turn: text chunks, and tool calls of 32 KB output each among them (stream-agent.mjs). */
const TURN = { chunks: 500, toolCalls: 4 }
/** The Host does some work once, 2 s after it starts (`BOARD_WARM_DELAY_MS`); the reads begin after it. */
const AFTER_START_MS = 4_000
/** From the stream's first frame to the prompt: a session frame the Host sends for the opening alone shows up here. */
const QUIET_MS = 1_000
/** Between the measured turn and the idle window, so that nothing the turn or its checks started runs into it. */
const BEFORE_IDLE_MS = 5_000

const FULL = {
  small: { count: 180, bytes: 50 * KB },
  medium: { count: 15, bytes: 2 * MB },
  large: { count: 4, bytes: 10 * MB },
  huge: { bytes: 50 * MB, newestTurnBytes: 1.25 * MB, toolOutputs: 4, toolOutputBytes: 300 * KB, subagentSteps: 200 },
}
const QUICK: typeof FULL = {
  small: { count: 32, bytes: 50 * KB },
  medium: { count: 5, bytes: 2 * MB },
  large: { count: 2, bytes: 4 * MB },
  huge: { ...FULL.huge, bytes: 10 * MB },
}

/** Object-dense sessions, whose newest turn alone is larger than a page of history (generate-store.ts). */
const DENSE_FULL = {
  small: { count: 120, bytes: 250 * KB },
  medium: { count: 24, bytes: 4 * MB },
  large: { count: 6, bytes: 30 * MB, maxBytes: 80 * MB },
  huge: { bytes: 200 * MB, newestTurnBytes: 5 * MB },
}
const DENSE_QUICK: typeof DENSE_FULL = {
  small: { count: 20, bytes: 250 * KB },
  medium: { count: 6, bytes: 3 * MB },
  large: { count: 4, bytes: 6 * MB, maxBytes: 15 * MB },
  huge: { bytes: 40 * MB, newestTurnBytes: 5 * MB },
}
/** How many of the largest sessions are opened cold, and how many of the next ones are clicked through. */
const COLD_OPENS = 5
const CLICKS = 6
const BETWEEN_CLICKS_MS = 500

interface StoreCounts {
  messages: number
  toolCalls: number
  subagentSteps: number
  diffs: number
  objects: number
  nodes: number
}

/** What generate-store.ts answers. */
interface GeneratedStore {
  sessions: number
  small: string
  large: string
  huge: string
  hugeFile: string
  hugeFileBytes: number
  hugeMessages: number
  hugeNewestTurnBytes: number
  largest: Array<{ id: string; bytes: number } & StoreCounts>
  counts: StoreCounts
}

const round = (value: number) => Math.round(value * 100) / 100

/** A child that answers one message at a time. Its output goes to this process's stderr: stdout holds only the JSON. */
class Child {
  private readonly process: ChildProcess
  private readonly exited: Promise<void>

  constructor(script: string, home: string) {
    this.process = fork(script, [], {
      execArgv: ['--disable-sigusr1', '--expose-gc', '--import', 'tsx'],
      // Neither this shell's Latch settings nor the person's home and programs reach a measured Host.
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8' },
      stdio: ['ignore', 2, 2, 'ipc'],
    })
    this.exited = new Promise(resolve => this.process.once('exit', () => resolve()))
  }

  ask<T>(message: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const onExit = (code: number | null) => reject(new Error(`a child process ended early (${code})`))
      this.process.once('exit', onExit)
      this.process.once('message', (answer: { result?: T; error?: string }) => {
        this.process.off('exit', onExit)
        if (answer.error === undefined) resolve(answer.result as T)
        else reject(new Error(answer.error))
      })
      this.process.send(message as object, error => error && reject(error))
    })
  }

  /** Disconnecting makes the child close what it runs and exit. */
  async stop(): Promise<void> {
    if (this.process.connected) this.process.disconnect()
    const late = setTimeout(() => this.process.kill('SIGKILL'), 60_000)
    await this.exited
    clearTimeout(late)
  }
}

async function treeSize(directory: string): Promise<{ files: number; bytes: number }> {
  const entries = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  let bytes = 0
  for (const entry of entries) bytes += (await stat(join(entry.parentPath, entry.name))).size
  return { files: entries.length, bytes }
}

async function until(what: string, timeoutMs: number, ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!(await ready())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await delay(50)
  }
}

// ---- Reads ---------------------------------------------------------------------------------------------------

interface Read {
  status: number
  bytes: number
  headersMs: number
  totalMs: number
}

async function read(client: PerfClient, path: string, ifNoneMatch?: string): Promise<{ read: Read; etag?: string; body: Buffer }> {
  const { status, headers, body, headersMs, totalMs } = await client.send(path, ifNoneMatch ? { ifNoneMatch } : {})
  if (status !== 200 && status !== 304) throw new Error(`GET ${path} answered ${status}`)
  return {
    read: { status, bytes: body.length, headersMs: round(headersMs), totalMs: round(totalMs) },
    ...(headers.etag ? { etag: headers.etag } : {}),
    body,
  }
}

/** The first read of a path in this Host's life, then the same with the ETag it answered. */
async function readTwice(client: PerfClient, path: string): Promise<{ first: Read; repeat: Read; body: Buffer }> {
  const first = await read(client, path)
  if (!first.etag) throw new Error(`GET ${path} answered no ETag`)
  const repeat = await read(client, path, first.etag)
  return { first: first.read, repeat: repeat.read, body: first.body }
}

const tailPath = (id: string) => `tasks/${encodeURIComponent(id)}?history=tail`

async function measureReads(client: PerfClient, store: GeneratedStore) {
  const snapshot = await readTwice(client, 'snapshot')
  const small = await readTwice(client, tailPath(store.small))
  const large = await readTwice(client, tailPath(store.large))
  const huge = await readTwice(client, tailPath(store.huge))
  const tail = JSON.parse(huge.body.toString()) as TaskDetail
  const cursor = tail.history?.cursor
  if (!cursor) throw new Error('the huge session has no older page')
  const page = await read(client, `tasks/${encodeURIComponent(store.huge)}/history?before=${encodeURIComponent(cursor)}`)
  const full = await read(client, `tasks/${encodeURIComponent(store.huge)}`)

  // The answers are what they are meant to be, checked once nothing is timed any more.
  const listed = (JSON.parse(snapshot.body.toString()) as { tasks: unknown[] }).tasks.length
  if (listed !== store.sessions) throw new Error(`the snapshot lists ${listed} of ${store.sessions} sessions`)
  const whole = (JSON.parse(full.body.toString()) as TaskDetail).messages.length
  if (whole !== store.hugeMessages) throw new Error(`the full read holds ${whole} of ${store.hugeMessages} messages`)
  const times = ({ first, repeat }: { first: Read; repeat: Read }) => ({ first, repeat })
  return {
    snapshot: times(snapshot),
    smallTail: times(small),
    largeTail: times(large),
    hugeTail: { ...times(huge), messages: tail.messages.length },
    hugeHistoryPage: { ...page.read, messages: (JSON.parse(page.body.toString()) as { messages: unknown[] }).messages.length },
    hugeFull: full.read,
  }
}

// ---- Opening sessions ----------------------------------------------------------------------------------------

type AskHost = <T>(command: HostCommand) => Promise<T>

/** One step inside an outer window, with how long the Host's loop stood still during it. */
async function step<T>(askHost: AskHost, work: () => Promise<T>): Promise<{ result: T; loop: { longestMs: number[]; gcMs: number } }> {
  await askHost({ type: 'open-window' })
  const result = await work()
  const { loopDelay, gc } = await askHost<WindowResult>({ type: 'close-window' })
  return { result, loop: { longestMs: loopDelay.longestMs.slice(0, 3), gcMs: round(gc.major.totalMs + gc.minor.totalMs) } }
}

/** What a session is, without its ID. */
const sized = ({ id: _id, ...counts }: GeneratedStore['largest'][number]) => counts

/** Each session's first read in this Host's life as the page makes it, then the conditional one of a return to it. */
async function openCold(client: PerfClient, askHost: AskHost, sessions: GeneratedStore['largest']) {
  const opened = []
  for (const session of sessions) {
    const path = tailPath(session.id)
    const first = await step(askHost, () => read(client, path))
    const repeat = await step(askHost, () => read(client, path, first.result.etag))
    opened.push({
      session: sized(session),
      first: { ...first.result.read, loop: first.loop },
      repeat: { ...repeat.result.read, loop: repeat.loop },
    })
  }
  return opened
}

/**
 * Someone clicking down the sidebar: each click reads the session's newest page and, at the same time, the listing it
 * already has, and replaces the event stream with one of that session (`select` and `synchronize` in
 * apps/web/src/core/useHarness.ts).
 */
async function clickThrough(client: PerfClient, askHost: AskHost, sessions: GeneratedStore['largest']) {
  const listing = await read(client, 'snapshot')
  const clicks = []
  let stream: PerfStream | undefined
  try {
    for (const session of sessions) {
      const { result, loop } = await step(askHost, async () => {
        const reads = Promise.all([read(client, tailPath(session.id)), read(client, 'snapshot', listing.etag)])
        stream?.close()
        const opened = client.stream(session.id)
        stream = opened
        const [tail, snapshot] = await reads
        await until('the event stream', 60_000, () => opened.frames.length > 0)
        return {
          tail: tail.read,
          snapshot: snapshot.read,
          streamFirstFrameMs: round(opened.frames[0]!.at - opened.connections[0]!.requestedAt),
        }
      })
      clicks.push({ session: sized(session), ...result, loop })
      await delay(BETWEEN_CLICKS_MS)
    }
  } finally {
    stream?.close()
  }
  return clicks
}

/** The first page of older turns, as scrolling up asks for it, while another reader takes the whole listing. */
async function readOlder(client: PerfClient, askHost: AskHost, id: string) {
  const cursor = (JSON.parse((await client.send(tailPath(id))).body.toString()) as TaskDetail).history?.cursor
  if (!cursor) throw new Error('the densest session has no older page')
  const { result, loop } = await step(askHost, () =>
    Promise.all([read(client, `tasks/${encodeURIComponent(id)}/history?before=${encodeURIComponent(cursor)}`), read(client, 'snapshot')]),
  )
  const [page, snapshot] = result
  return {
    page: { ...page.read, messages: (JSON.parse(page.body.toString()) as { messages: unknown[] }).messages.length },
    snapshot: snapshot.read,
    loop,
  }
}

async function measureOpens(client: PerfClient, askHost: AskHost, store: GeneratedStore) {
  const windowed = async <T>(name: string, work: () => Promise<T>) => {
    await askHost({ type: 'open-window', name })
    const result = await work()
    return { result, host: await askHost<WindowResult>({ type: 'close-window' }) }
  }
  const cold = await windowed('open-cold', () => openCold(client, askHost, store.largest.slice(0, COLD_OPENS)))
  const clicks = await windowed('click-through', () => clickThrough(client, askHost, store.largest.slice(COLD_OPENS, COLD_OPENS + CLICKS)))
  const older = await windowed('older-page', () => readOlder(client, askHost, store.huge))
  return {
    cold: { sessions: cold.result, host: cold.host },
    clicks: { sessions: clicks.result, host: clicks.host },
    olderPage: { ...older.result, host: older.host },
  }
}

// ---- Stream --------------------------------------------------------------------------------------------------

const SESSION_FRAMES = ['task-state', 'task-delta', 'task-messages'] as const

function byKind(frames: readonly Frame[]): Record<string, { count: number; bytes: number; maxBytes: number }> {
  const kinds: Record<string, { count: number; bytes: number; maxBytes: number }> = {}
  for (const { kind, bytes } of frames) {
    const entry = (kinds[kind] ??= { count: 0, bytes: 0, maxBytes: 0 })
    entry.count++
    entry.bytes += bytes
    entry.maxBytes = Math.max(entry.maxBytes, bytes)
  }
  return kinds
}

/** The session's status and last run on disk, from the start of its file, where its summary is: the Host is not asked. */
async function storedRun(file: string): Promise<{ status?: string; runId?: string }> {
  const handle = await open(file)
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4 * KB), 0, 4 * KB, 0)
    const head = buffer.toString('utf8', 0, bytesRead)
    const [status, runId] = ['status', 'runId'].map(name => new RegExp(`"${name}":"([^"]+)"`, 'u').exec(head)?.[1])
    return { ...(status ? { status } : {}), ...(runId ? { runId } : {}) }
  } finally {
    await handle.close()
  }
}

async function runTurn(client: PerfClient, stream: PerfStream, store: GeneratedStore) {
  await until('the event stream', 60_000, () => stream.frames.length > 0)
  await delay(QUIET_MS)
  const before = await storedRun(store.hugeFile)
  const promptedAt = performance.now()
  const answer = await client.send(`tasks/${encodeURIComponent(store.huge)}/prompt`, {
    body: { prompt: `perf-stream ${TURN.chunks} ${TURN.toolCalls}`, requestId: randomUUID() },
  })
  if (answer.status !== 200) throw new Error(`the prompt answered ${answer.status}: ${answer.body.toString().slice(0, 500)}`)
  await until('the finished turn on disk', 180_000, async () => {
    const { status, runId } = await storedRun(store.hugeFile)
    return runId !== before.runId && status !== 'running'
  })
  const storedAt = performance.now()
  // The Host then looks for the files the turn changed and writes the session once more: that is still the turn's cost.
  await until('the files the turn changed', 60_000, async () => !(await readFile(store.hugeFile)).includes('"outputsPending":true'))
  const settledAt = performance.now()
  // The last change goes out at most 125 ms (the driver) and 40 ms (the Host) after it was made.
  await delay(500)
  return { promptedAt, answeredAt: promptedAt + answer.totalMs, storedAt, settledAt }
}

/** The Host's own count, once this side has read every session frame in it; a stream the Host closed may lack its last. */
async function hostTraffic(stream: PerfStream, ask: () => Promise<HostTraffic>): Promise<HostTraffic> {
  let traffic!: HostTraffic
  await until('the frames the Host counted', 10_000, async () => {
    traffic = await ask()
    if (stream.connections.length > 1) return true
    const kinds = byKind(stream.frames)
    return SESSION_FRAMES.every(
      kind => traffic.kinds[kind].count === (kinds[kind]?.count ?? 0) && traffic.kinds[kind].bytes === (kinds[kind]?.bytes ?? 0),
    )
  })
  return traffic
}

function streamResult(stream: PerfStream, times: Awaited<ReturnType<typeof runTurn>>, traffic: HostTraffic) {
  const frames = [...stream.frames]
  const first = stream.connections[0]!
  const sessionFrames = frames.filter(frame => SESSION_FRAMES.some(kind => kind === frame.kind))
  const firstSession = sessionFrames[0]
  const lastSession = sessionFrames.at(-1)
  if (!firstSession || !lastSession) throw new Error('the stream brought no frame of the session')
  const kinds = byKind(frames)
  const largest = frames.reduce((a, b) => (b.bytes > a.bytes ? b : a))
  return {
    turn: TURN,
    openToHeadersMs: round(first.openedAt! - first.requestedAt),
    openToFirstFrameMs: round(frames[0]!.at - first.requestedAt),
    // With no session frame before the prompt, this holds the quiet second too: read `promptToFirstSessionFrameMs`.
    quietBeforePromptMs: QUIET_MS,
    sessionFramesBeforePrompt: sessionFrames.filter(frame => frame.at < times.promptedAt).length,
    openToFirstSessionFrameMs: round(firstSession.at - first.requestedAt),
    promptToAnswerMs: round(times.answeredAt - times.promptedAt),
    promptToFirstSessionFrameMs: round(firstSession.at - times.promptedAt),
    promptToLastSessionFrameMs: round(lastSession.at - times.promptedAt),
    promptToStoredMs: round(times.storedAt - times.promptedAt),
    promptToSettledMs: round(times.settledAt - times.promptedAt),
    frames: frames.length,
    bytes: frames.reduce((sum, frame) => sum + frame.bytes, 0),
    kinds,
    fullTaskStateFrames: kinds['task-state']?.count ?? 0,
    largestFrame: { kind: largest.kind, bytes: largest.bytes },
    closedByHost: stream.connections.filter(connection => connection.endedAt !== undefined).length,
    hostConnections: traffic.connections
      .filter(connection => connection.listener === 'loopback-tcp')
      .map(({ closeReason, pendingBytesAtClose, stallMsAtClose, drainWaits, maxFrameBytes }) => ({
        closeReason: closeReason ?? null,
        ...(closeReason ? { pendingBytesAtClose, stallMsAtClose } : {}),
        drainWaits,
        maxFrameBytes,
      })),
  }
}

/** What the Host says held its event loop, and how long its responses took; sessions without their IDs. */
const held = ({ gc, blockers, stalls, stalled, kinds, largest }: HostTraffic) => {
  const times = ({ count, ms, maxMs, finished, finishedMs, finishedMaxMs }: HostTraffic['kinds']['snapshot']) => ({
    count,
    ms,
    maxMs,
    finished,
    finishedMs,
    finishedMaxMs,
  })
  return {
    gc,
    blockers,
    stalls,
    stalled,
    responses: { snapshot: times(kinds.snapshot), detail: times(kinds.detail) },
    tails: kinds.detail.tails,
    largest: largest.map(({ sessionId: _id, ...size }) => size),
  }
}

// ---- The run -------------------------------------------------------------------------------------------------

function choice<T extends string>(value: string | undefined, options: readonly [T, ...T[]], name: string): T {
  const chosen = value === undefined ? options[0] : options.find(option => option === value)
  if (chosen === undefined) throw new Error(`--${name} 应为 ${options.join(' 或 ')}`)
  return chosen
}

const number = (value: string | undefined, fallback: number, name: string, min = 1): number => {
  const parsed = value === undefined ? fallback : Number(value)
  if (!Number.isFinite(parsed) || parsed < min) throw new Error(`--${name} 应为不小于 ${min} 的数`)
  return parsed
}

/** What has to go whatever happens, last first. */
const cleanups: Array<() => Promise<void>> = []
let cleaning: Promise<void> | undefined

/** Once, whoever asks: the end of the run, a failure or a signal. */
function cleanUp(): Promise<void> {
  return (cleaning ??= (async () => {
    for (let next = cleanups.pop(); next; next = cleanups.pop()) await next()
  })())
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter(arg => arg !== '--'),
    options: {
      quick: { type: 'boolean' },
      out: { type: 'string' },
      small: { type: 'string' },
      medium: { type: 'string' },
      large: { type: 'string' },
      'huge-mb': { type: 'string' },
      'idle-seconds': { type: 'string' },
      shape: { type: 'string' },
      density: { type: 'string' },
      'data-scope': { type: 'string' },
      draft: { type: 'boolean' },
      'profile-dir': { type: 'string' },
      'no-profile': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return
  }
  const shape = choice(values.shape, ['plain', 'dense'], 'shape')
  const dataScope: DataScope = choice(values['data-scope'], ['files', 'all'], 'data-scope')
  if (values.density !== undefined && shape !== 'dense') throw new Error('--density 只用于 --shape dense')
  const profile: ProfileOptions = {
    enabled: !values['no-profile'],
    ...(values['profile-dir'] ? { directory: resolve(values['profile-dir']) } : {}),
  }
  const sizesOf = <T extends typeof FULL | typeof DENSE_FULL>(base: T, leastHugeMb: number) => ({
    small: { ...base.small, count: number(values.small, base.small.count, 'small') },
    medium: { ...base.medium, count: number(values.medium, base.medium.count, 'medium', 0) },
    large: { ...(base.large as T['large']), count: number(values.large, base.large.count, 'large') },
    huge: { ...(base.huge as T['huge']), bytes: number(values['huge-mb'], base.huge.bytes / MB, 'huge-mb', leastHugeMb) * MB },
  })
  const sizes =
    shape === 'dense'
      ? { ...sizesOf(values.quick ? DENSE_QUICK : DENSE_FULL, 12), density: number(values.density, 1, 'density') }
      : sizesOf(values.quick ? QUICK : FULL, 6)
  const idleSeconds = number(values['idle-seconds'], values.quick ? 10 : 30, 'idle-seconds')
  const note = (text: string) => console.error(`[perf] ${text}`)
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const meta = {
    mode: values.quick ? 'quick' : 'full',
    commit: git('rev-parse', 'HEAD'),
    /** Product source changed since that commit; new files of the harness itself do not count. */
    sourceModified: git('status', '--porcelain', '--', 'apps/*/src/**', 'packages/*/src/**', 'packages/testkit/**') !== '',
    startedAt: new Date().toISOString(),
    node: process.version,
    platform: `${platform()} ${release()} ${arch()}`,
    cpu: `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}`,
    memoryBytes: totalmem(),
    /** Over the last minute, before this run began: compare runs only when the machine was as quiet. */
    loadAverage: round(loadavg()[0]!),
    shape,
    sizes,
    dataScope,
    draft: values.draft === true,
    /** Sampling costs the Host some time of its own: compare only runs that agree on it. */
    profiled: profile.enabled,
    idleSeconds,
  }

  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-perf-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  const directories: HostDirectories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
  const hostScript = fileURLToPath(new URL('./host-process.ts', import.meta.url))
  const childFor = (script: string): Child => {
    const child = new Child(script, home)
    cleanups.push(() => child.stop())
    return child
  }

  note('generating the sessions')
  const preparing = childFor(hostScript)
  await preparing.ask({
    type: 'prepare',
    directories,
    draft: meta.draft,
    agent: {
      id: HARNESS_ID,
      name: 'Perf fixture',
      command: process.execPath,
      args: [fileURLToPath(new URL('./stream-agent.mjs', import.meta.url)), FAKE_ACP_AGENT],
      env: { FAKE_ACP_CAPS: values.draft ? 'load,embedded' : 'load', FAKE_ACP_STATE: join(root, 'fake-agent.json') },
    },
  } satisfies HostCommand)
  await preparing.stop()
  const harnessDirectory = join(directories.dataDir, 'harnesses', HARNESS_ID)
  const generating = childFor(fileURLToPath(new URL('../../../../packages/harness-acp/test/perf/generate-store.ts', import.meta.url)))
  const store = await generating.ask<GeneratedStore>({ directory: harnessDirectory, store: { shape, sizes } })
  await generating.stop()
  const onDisk = await treeSize(join(harnessDirectory, 'acp-store'))

  /** A Host started cold on the store, once what it does by itself after its start is over. */
  const startHost = async (name: string) => {
    note(`starting a Host on ${store.sessions} sessions, ${Math.round(onDisk.bytes / MB)} MB, to ${name}`)
    const host = childFor(hostScript)
    const askHost: AskHost = command => host.ask(command)
    const {
      root: fixtureRoot,
      port,
      authority,
      cookie,
      device,
      ...started
    } = await askHost<StartResult>({
      type: 'start',
      directories,
      dataScope,
      profile: { ...profile, ...(profile.directory ? { directory: join(profile.directory, name) } : {}) },
    })
    // The Host's fixture removes it when it closes; this is for a Host that did not get to.
    cleanups.splice(-1, 0, () => rm(fixtureRoot, { recursive: true, force: true }))
    const client = connect({ port, authority, cookie })
    cleanups.push(async () => client.close())
    await askHost({ type: 'open-window', name: 'after-start' })
    await delay(AFTER_START_MS)
    const afterStart = await askHost<WindowResult>({ type: 'close-window' })
    const { loop } = await askHost<HostTraffic>({ type: 'traffic' })
    return { host, askHost, client, device, started: { ...started, afterStart, loopSinceStart: loop } }
  }

  const first = await startHost('open')
  note('opening sessions')
  const opens = await measureOpens(first.client, first.askHost, store)
  const afterOpens = await first.askHost<HostTraffic>({ type: 'traffic' })
  const loopSinceStart = afterOpens.loop
  first.client.close()
  await first.host.stop()

  const { askHost, client, device, started } = await startHost('serve')
  note('reading')
  await askHost({ type: 'open-window', name: 'reads' })
  const reads = await measureReads(client, store)
  const readsHost = await askHost<WindowResult>({ type: 'close-window' })

  note('streaming a turn')
  await askHost({ type: 'open-window', name: 'stream' })
  const stream = client.stream(store.huge)
  cleanups.push(async () => stream.close())
  const times = await runTurn(client, stream, store)
  const streamHost = await askHost<WindowResult>({ type: 'close-window' })
  const traffic = await hostTraffic(stream, () => askHost<HostTraffic>({ type: 'traffic' }))
  const streaming = streamResult(stream, times, traffic)
  const after = JSON.parse((await client.send(tailPath(store.huge))).body.toString()) as TaskDetail
  const turn = after.messages.slice(after.messages.findLastIndex(message => message.role === 'user'))
  if (
    after.summary.runOutcome !== 'completed'
    || turn.filter(message => message.role === 'tool').length !== TURN.toolCalls
    || !turn.at(-1)?.text.endsWith('perf-stream finished.')
  )
    throw new Error('the measured turn did not run to its end')

  note(`watching the idle Host for ${idleSeconds} s`)
  await delay(BEFORE_IDLE_MS)
  const idleFrom = stream.frames.length
  await askHost({ type: 'open-window', name: 'idle' })
  await delay(idleSeconds * 1000)
  const idleHost = await askHost<WindowResult>({ type: 'close-window' })
  const idleFrames = byKind(stream.frames.slice(idleFrom))

  const afterServing = await askHost<HostTraffic>({ type: 'traffic' })
  await cleanUp()
  const report = {
    meta: { ...meta, counts: store.counts, client: { process: 'separate from the Host', ...device } },
    start: {
      ...started,
      gcExposed: started.memoryAfterGc !== undefined,
      sessions: store.sessions,
      store: onDisk,
      hugeSession: { fileBytes: store.hugeFileBytes, messages: store.hugeMessages, newestTurnBytes: store.hugeNewestTurnBytes },
    },
    opens: { start: first.started, ...opens, loopSinceStart, held: held(afterOpens) },
    reads: { ...reads, host: readsHost },
    stream: { ...streaming, host: streamHost },
    idle: { frames: idleFrames, rssDriftBytes: idleHost.memoryAtEnd.rss - idleHost.memoryAtStart.rss, host: idleHost },
    /** Of the Host that read, streamed and idled, from its start. */
    held: held(afterServing),
  }
  const text = `${JSON.stringify(report, null, 2)}\n`
  if (values.out) await writeFile(values.out, text)
  else process.stdout.write(text)
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const)
  process.once(signal, () => void cleanUp().finally(() => process.exit(code)))

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
} finally {
  await cleanUp()
}
