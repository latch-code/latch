/**
 * The process a measured Host runs in, for `run.ts`: one test Host, the event-loop monitor beside it, and nothing of the
 * client. It answers one command at a time over IPC and closes its Host when the other side goes away.
 */
import { randomUUID } from 'node:crypto'
import { loadavg } from 'node:os'
import {
  constants,
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
  type EventLoopUtilization,
  type IntervalHistogram,
} from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { AttachmentRef, DataScope, TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from '../helpers/host.ts'
import type { HostHealth } from '../../src/loop-health.ts'
import type { TrafficSummary } from '../../src/traffic.ts'
import { startProfile, stopProfile, type ProfileSummary } from './profile.ts'

export interface HostDirectories {
  dataDir: string
  workspaceRoot: string
}

/** The agent the sessions belong to, as `POST /link/api/agents` takes it. */
export interface PerfAgent {
  id: string
  name: string
  command: string
  args: string[]
  env: Record<string, string>
}

export type HostCommand =
  /** Before the measured run: registers the agent, has it create one session, and closes the Host. */
  | { type: 'prepare'; directories: HostDirectories; agent: PerfAgent; draft: boolean }
  /** `uiDir`: the built page it serves, for a browser; none otherwise. */
  | { type: 'start'; directories: HostDirectories; dataScope: DataScope; profile: ProfileOptions; uiDir?: string }
  /** A one-time invitation for a browser on loopback, as `latch pair` makes one. */
  | { type: 'invite' }
  /** A new session whose turn writes `chunks` pieces of text and `tools` tool calls; answered once it has begun. */
  | { type: 'start-turn'; harnessId: string; chunks: number; tools: number }
  /** Ends that turn and removes its session, so that a kept store is as it was. */
  | { type: 'drop-session'; sessionId: string }
  /** A window opened while another is open is one step of it, measured alone; only the outer one has a profile. */
  | { type: 'open-window'; name?: string }
  | { type: 'close-window' }
  | { type: 'traffic' }
  | { type: 'close' }

export interface ProfileOptions {
  enabled: boolean
  /** Where the raw profiles go, when they are kept. */
  directory?: string
}

/** What `GET /link/api/traffic` answers: the frames sent, and the Host's own count of its loop's delays since it started. */
export type HostTraffic = TrafficSummary & HostHealth

export interface Memory {
  rss: number
  heapUsed: number
  external: number
  arrayBuffers: number
}

export interface StartResult {
  /** The fixture's temporary directory, for the other side to remove if this process dies. */
  root: string
  port: number
  /** The `Host` header a browser on this Host's loopback origin sends. */
  authority: string
  cookie: string
  device: { scopes: string[]; dataScope: string }
  startMs: number
  uiMode: string
  memoryBeforeStart: Memory
  memoryAfterStart: Memory
  /** Absent without `--expose-gc`. */
  memoryAfterGc?: Memory
  /** From calling `startServer` to the listening Host. */
  host: WindowResult
}

interface Collections {
  count: number
  totalMs: number
  maxMs: number
}

/** What the Host's process did between `open-window` and `close-window`. */
export interface WindowResult {
  durationMs: number
  /**
   * Time between two ticks of a timer set to `resolutionMs`, which the interval itself is part of: an idle loop reads just
   * over `resolutionMs`. One stall is one sample however long it is, so percentiles alone understate long ones.
   */
  loopDelay: {
    resolutionMs: number
    samples: number
    p50Ms: number
    p99Ms: number
    maxMs: number
    atLeast250Ms: { count: number; totalMs: number }
    /** The ten longest, longest first: unlike the percentiles, they do not fall when the window only gets longer. */
    longestMs: number[]
  }
  /** Share of the time the loop was not waiting. The profiler's samples wake it: read `profile.idleMs` instead when there is one. */
  loopUtilization: number
  /** When a busy window used far less than its duration, the machine had no core to spare and the delays are partly its own. */
  cpuMs: { user: number; system: number }
  /** Over the last minute, as the window ended. */
  loadAverage: number
  /** The collections V8 chose to make; those this process forced are left out. */
  gc: { minor: Collections; major: Collections }
  profile?: ProfileSummary
  memoryAtStart: Memory
  memoryAtEnd: Memory
  /** Of an outer window only: after a collection forced once the window is over, so what it retained and the next one's start do not depend on when V8 collects. */
  memoryAfterGc?: Memory
}

const RESOLUTION_MS = 10
const STALL_MS = 250

let testHost: TestHost | undefined
let owner: TestDevice | undefined
let profiling: ProfileOptions = { enabled: false }

interface Window {
  name: string
  histogram: IntervalHistogram
  memoryAtStart: Memory
  startedAt: number
  utilization: EventLoopUtilization
  cpu: NodeJS.CpuUsage
}
/** Innermost last. */
const windows: Window[] = []

const collections: Array<{ at: number; ms: number; major: boolean }> = []
new PerformanceObserver(list => {
  for (const entry of list.getEntries()) {
    const { startTime, duration, detail } = entry as PerformanceEntry & { detail: { kind: number; flags: number } }
    if (detail.flags & constants.NODE_PERFORMANCE_GC_FLAGS_FORCED) continue
    // The steps of an incremental marking and the callbacks after a collection belong to a major one.
    const major = detail.kind !== constants.NODE_PERFORMANCE_GC_MINOR
    collections.push({ at: startTime, ms: duration, major })
  }
}).observe({ entryTypes: ['gc'] })

function collected(major: boolean, from: number, to: number): Collections {
  const times = collections.filter(entry => entry.major === major && entry.at >= from && entry.at < to).map(entry => entry.ms)
  return { count: times.length, totalMs: round(times.reduce((sum, ms) => sum + ms, 0)), maxMs: round(Math.max(0, ...times)) }
}

function memory(): Memory {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage()
  return { rss, heapUsed, external, arrayBuffers }
}

/** Undefined without `--expose-gc`. */
function memoryAfterGc(): Memory | undefined {
  if (!globalThis.gc) return undefined
  globalThis.gc()
  return memory()
}

const round = (value: number) => Math.round(value * 100) / 100

/** A file added to a message that was never sent. */
async function leaveDraft(device: TestDevice, harnessId: string): Promise<void> {
  const bytes = Buffer.from('a note that was never sent\n')
  const input = { requestId: randomUUID(), name: 'note.txt', size: bytes.length, selection: { harnessId } }
  const response = await device.request('attachments', {
    method: 'POST',
    rawBody: bytes,
    headers: {
      'content-type': 'application/octet-stream',
      'x-latch-attachment': Buffer.from(JSON.stringify(input)).toString('base64url'),
    },
  })
  const answered = (await response.json()) as { attachment?: AttachmentRef }
  if (!answered.attachment) throw new Error(`the draft was not kept: ${response.status} ${JSON.stringify(answered)}`)
}

async function prepare(directories: HostDirectories, agent: PerfAgent, draft: boolean): Promise<{ sessionId: string }> {
  testHost = await startTestHost({ ...directories, uiDir: undefined })
  const device = await testHost.enroll({ listener: 'unix' })
  await device.confirmedJson('agents', { body: agent })
  const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
    body: { harnessId: agent.id, prompt: 'echo prepared', mode: 'agent', requestId: randomUUID() },
  })
  const deadline = performance.now() + 30_000
  for (;;) {
    const { summary } = await device.json<TaskDetail>(`tasks/${sessionId}`)
    if (summary.runOutcome === 'completed') {
      if (draft) await leaveDraft(device, agent.id)
      return { sessionId }
    }
    if (summary.runOutcome || performance.now() > deadline) throw new Error(`the first turn did not complete: ${summary.status}`)
    await delay(50)
  }
}

async function start(directories: HostDirectories, dataScope: DataScope, profile: ProfileOptions, uiDir?: string): Promise<StartResult> {
  profiling = profile
  const memoryBeforeStart = memory()
  let startedAt = 0
  testHost = await startTestHost({
    ...directories,
    // Never a page this checkout happens to have built unless it was asked for, and no catalog written on the clock:
    // `prepare` left one here.
    uiDir,
    officialCatalog: false,
    // The fixture calls this last before it starts the Host.
    seed: async () => {
      await openWindow('start')
      startedAt = performance.now()
    },
  })
  const startMs = performance.now() - startedAt
  const memoryAfterStart = memory()
  const { memoryAfterGc: settled, ...started } = await closeWindow()
  owner = await testHost.enroll({ listener: 'unix', name: 'Perf owner' })
  const page = await testHost.enroll({ listener: 'loopback-tcp', name: 'Perf page', dataScope })
  const origin = new URL(testHost.host.loopbackOrigin)
  return {
    root: testHost.root,
    port: Number(origin.port),
    authority: origin.host,
    cookie: page.cookie!,
    device: { scopes: page.device.scopes, dataScope: page.device.dataScope },
    startMs: round(startMs),
    uiMode: testHost.host.uiMode,
    memoryBeforeStart,
    memoryAfterStart,
    ...(settled ? { memoryAfterGc: settled } : {}),
    host: started,
  }
}

/** The `rank`-th smallest sample (from 1). `percentile` counts up to the nearest sample, so asking for its share is exact. */
const sampleAt = (histogram: IntervalHistogram, rank: number) => histogram.percentile((100 * rank) / histogram.count) / 1e6

/** The histogram gives no counts, so the samples of `STALL_MS` and more are read one by one from the largest down. */
function stalls(histogram: IntervalHistogram): { count: number; totalMs: number } {
  let count = 0
  let totalMs = 0
  for (let rank = histogram.count; rank >= 1; rank--) {
    const sample = sampleAt(histogram, rank)
    if (sample < STALL_MS) break
    count++
    totalMs += sample
  }
  return { count, totalMs: round(totalMs) }
}

async function openWindow(name = 'window'): Promise<void> {
  if (windows.length === 0) {
    collections.length = 0
    if (profiling.enabled) await startProfile()
  }
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  histogram.enable()
  // The first tick only sets the time the next one is measured from. `reset()` would unset it and lose a stall that
  // begins with the window, so the wait is short instead: these idle ticks count too.
  await delay(2 * RESOLUTION_MS)
  windows.push({
    name,
    histogram,
    memoryAtStart: memory(),
    startedAt: performance.now(),
    utilization: performance.eventLoopUtilization(),
    cpu: process.cpuUsage(),
  })
}

async function closeWindow(): Promise<WindowResult> {
  const window = windows.pop()
  if (!window) throw new Error('no window is open')
  const { name, histogram, memoryAtStart, startedAt, utilization, cpu } = window
  const memoryAtEnd = memory()
  const used = process.cpuUsage(cpu)
  const loopUtilization = performance.eventLoopUtilization(utilization).utilization
  const endedAt = performance.now()
  const durationMs = endedAt - startedAt
  // A stall that ends with the window is only counted by the tick after it, and so is a collection.
  await delay(2 * RESOLUTION_MS)
  histogram.disable()
  const gc = { minor: collected(false, startedAt, endedAt), major: collected(true, startedAt, endedAt) }
  // A step of an outer window forces no collection: that would hide the one it causes.
  const outer = windows.length === 0
  const profile = outer && profiling.enabled ? await stopProfile(name, profiling.directory) : undefined
  const settled = outer ? memoryAfterGc() : undefined
  return {
    durationMs: round(durationMs),
    loopDelay: {
      resolutionMs: RESOLUTION_MS,
      samples: histogram.count,
      p50Ms: round(histogram.percentile(50) / 1e6),
      p99Ms: round(histogram.percentile(99) / 1e6),
      maxMs: round(histogram.max / 1e6),
      atLeast250Ms: stalls(histogram),
      longestMs: Array.from({ length: Math.min(10, histogram.count) }, (_, index) => round(sampleAt(histogram, histogram.count - index))),
    },
    loopUtilization: Math.round(loopUtilization * 10_000) / 10_000,
    cpuMs: { user: round(used.user / 1000), system: round(used.system / 1000) },
    loadAverage: round(loadavg()[0]!),
    gc,
    memoryAtStart,
    memoryAtEnd,
    ...(settled ? { memoryAfterGc: settled } : {}),
    ...(profile ? { profile } : {}),
  }
}

async function untilTask(sessionId: string, what: string, done: (detail: TaskDetail) => boolean): Promise<void> {
  const deadline = performance.now() + 30_000
  while (!done(await owner!.json<TaskDetail>(`tasks/${sessionId}`))) {
    if (performance.now() > deadline) throw new Error(`waited too long for ${what}`)
    await delay(50)
  }
}

async function startTurn(harnessId: string, chunks: number, tools: number): Promise<{ sessionId: string }> {
  const { sessionId } = await owner!.json<{ sessionId: string }>('tasks', {
    body: { harnessId, prompt: `perf-stream ${chunks} ${tools}`, mode: 'agent', requestId: randomUUID() },
  })
  await untilTask(sessionId, 'the reply to begin', detail => detail.messages.some(message => message.role === 'assistant'))
  return { sessionId }
}

async function dropSession(sessionId: string): Promise<void> {
  const { summary } = await owner!.json<TaskDetail>(`tasks/${sessionId}`)
  if (summary.status === 'running') {
    const cancelled = await owner!.request(`tasks/${sessionId}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
    if (!cancelled.ok) throw new Error(`the turn was not cancelled: ${cancelled.status}`)
    await untilTask(sessionId, 'the cancelled turn', detail => detail.summary.status !== 'running')
  }
  const removed = await owner!.request(`tasks/${sessionId}`, { method: 'DELETE' })
  if (!removed.ok) throw new Error(`the session was not removed: ${removed.status}`)
}

async function close(): Promise<void> {
  const closing = testHost
  testHost = undefined
  await closing?.close()
}

async function run(command: HostCommand): Promise<unknown> {
  switch (command.type) {
    case 'prepare':
      try {
        return await prepare(command.directories, command.agent, command.draft)
      } finally {
        await close()
      }
    case 'start':
      return start(command.directories, command.dataScope, command.profile, command.uiDir)
    case 'invite':
      return testHost!.invite(undefined, 'loopback-tcp')
    case 'start-turn':
      return startTurn(command.harnessId, command.chunks, command.tools)
    case 'drop-session':
      return dropSession(command.sessionId)
    case 'open-window':
      return openWindow(command.name)
    case 'close-window':
      return closeWindow()
    case 'traffic':
      return owner!.json<HostTraffic>('traffic')
    case 'close':
      return close()
  }
}

let running: Promise<unknown> = Promise.resolve()

/** Nobody is left to tell once the other side is gone. */
const answer = (message: unknown) => void (process.connected && process.send!(message))

process.on('message', (command: HostCommand) => {
  running = run(command).then(
    result => answer({ result }),
    (error: unknown) => answer({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }),
  )
})
process.once('disconnect', () => {
  // A Host still starting is closed once it has started: only then does its fixture remove its files.
  void running.then(close).finally(() => process.exit())
})
// Ctrl-C reaches the whole process group: `run.ts` then disconnects, and the Host closes and removes its files above.
process.on('SIGINT', () => {})
