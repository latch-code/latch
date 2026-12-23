/**
 * The process a measured Host runs in, for `run.ts`: one test Host, the event-loop monitor beside it, and nothing of the
 * client. It answers one command at a time over IPC and closes its Host when the other side goes away.
 */
import { randomUUID } from 'node:crypto'
import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from '../helpers/host.ts'
import type { TrafficSummary } from '../../src/traffic.ts'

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
  | { type: 'prepare'; directories: HostDirectories; agent: PerfAgent }
  | { type: 'start'; directories: HostDirectories }
  | { type: 'open-window' }
  | { type: 'close-window' }
  | { type: 'traffic' }
  | { type: 'close' }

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
  /** Share of the window in which the loop was running code rather than waiting. */
  loopUtilization: number
  cpuMs: { user: number; system: number }
  memoryAtStart: Memory
  memoryAtEnd: Memory
  /** After a collection forced once the window is over, so what it retained and the next one's start do not depend on when V8 collects. */
  memoryAfterGc?: Memory
}

const RESOLUTION_MS = 10
const STALL_MS = 250

let testHost: TestHost | undefined
let owner: TestDevice | undefined
let window:
  | {
      histogram: IntervalHistogram
      memoryAtStart: Memory
      startedAt: number
      utilization: EventLoopUtilization
      cpu: NodeJS.CpuUsage
    }
  | undefined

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

async function prepare(directories: HostDirectories, agent: PerfAgent): Promise<{ sessionId: string }> {
  testHost = await startTestHost({ ...directories, uiDir: undefined })
  const device = await testHost.enroll({ listener: 'unix' })
  await device.confirmedJson('agents', { body: agent })
  const { sessionId } = await device.json<{ sessionId: string }>('tasks', {
    body: { harnessId: agent.id, prompt: 'echo prepared', mode: 'agent', requestId: randomUUID() },
  })
  const deadline = performance.now() + 30_000
  for (;;) {
    const { summary } = await device.json<TaskDetail>(`tasks/${sessionId}`)
    if (summary.runOutcome === 'completed') return { sessionId }
    if (summary.runOutcome || performance.now() > deadline) throw new Error(`the first turn did not complete: ${summary.status}`)
    await delay(50)
  }
}

async function start(directories: HostDirectories): Promise<StartResult> {
  const memoryBeforeStart = memory()
  let startedAt = 0
  testHost = await startTestHost({
    ...directories,
    // Never a page this checkout happens to have built, and no catalog written on the clock: `prepare` left one here.
    uiDir: undefined,
    officialCatalog: false,
    // The fixture calls this last before it starts the Host.
    seed: async () => void (startedAt = performance.now()),
  })
  const startMs = performance.now() - startedAt
  const memoryAfterStart = memory()
  const collected = memoryAfterGc()
  owner = await testHost.enroll({ listener: 'unix', name: 'Perf owner' })
  const page = await testHost.enroll({ listener: 'loopback-tcp', name: 'Perf page' })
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
    ...(collected ? { memoryAfterGc: collected } : {}),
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

async function openWindow(): Promise<void> {
  if (window) throw new Error('a window is already open')
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  histogram.enable()
  // The first tick only sets the time the next one is measured from. `reset()` would unset it and lose a stall that
  // begins with the window, so the wait is short instead: these idle ticks count too.
  await delay(2 * RESOLUTION_MS)
  window = {
    histogram,
    memoryAtStart: memory(),
    startedAt: performance.now(),
    utilization: performance.eventLoopUtilization(),
    cpu: process.cpuUsage(),
  }
}

async function closeWindow(): Promise<WindowResult> {
  if (!window) throw new Error('no window is open')
  const { histogram, memoryAtStart, startedAt, utilization, cpu } = window
  window = undefined
  const memoryAtEnd = memory()
  const used = process.cpuUsage(cpu)
  const loopUtilization = performance.eventLoopUtilization(utilization).utilization
  const durationMs = performance.now() - startedAt
  // A stall that ends with the window is only counted by the tick after it.
  await delay(2 * RESOLUTION_MS)
  histogram.disable()
  const collected = memoryAfterGc()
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
    memoryAtStart,
    memoryAtEnd,
    ...(collected ? { memoryAfterGc: collected } : {}),
  }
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
        return await prepare(command.directories, command.agent)
      } finally {
        await close()
      }
    case 'start':
      return start(command.directories)
    case 'open-window':
      return openWindow()
    case 'close-window':
      return closeWindow()
    case 'traffic':
      return owner!.json<TrafficSummary>('traffic')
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
