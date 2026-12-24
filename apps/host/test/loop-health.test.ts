import { performance } from 'node:perf_hooks'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { blockingSection, timedSync } from '@latch-code/core/node-kit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoopHealth } from '../src/loop-health.ts'

function blockLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

describe('responsive clock', () => {
  let at = 0
  let health: LoopHealth
  /** Time passes while the loop turns: the interval runs on schedule. */
  const turn = (ms: number) => {
    for (let passed = 0; passed < ms; passed += 50) {
      at += 50
      vi.advanceTimersByTime(50)
    }
  }
  /** Time passes while the loop is blocked: the interval runs once, `ms` late. */
  const block = (ms: number) => {
    at += ms + 50
    vi.advanceTimersByTime(50)
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    at = 0
    health = new LoopHealth(() => at)
  })
  afterEach(() => {
    health.close()
    vi.useRealTimers()
  })

  it('follows a turning loop and leaves out the time it was blocked', () => {
    turn(1_000)
    expect(health.responsiveNow()).toBe(1_000)
    // Read before any timer ran after the block, as a stall timer does.
    at += 2_500
    expect(health.responsiveNow()).toBe(1_060)
    vi.advanceTimersByTime(50)
    expect(health.responsiveNow()).toBe(1_060)
    for (let index = 0; index < 20; index++) block(300)
    expect(health.responsiveNow()).toBe(1_060 + 20 * 60)
    turn(500)
    expect(health.responsiveNow()).toBe(1_060 + 20 * 60 + 500)
  })

  it('counts delays of 250 ms and 1 s, and stops when closed', () => {
    turn(200)
    block(249)
    block(250)
    block(999)
    block(1_000)
    expect(health.summary().loop).toMatchObject({ delaysOver250Ms: 3, delaysOver1000Ms: 1 })
    health.close()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('stall attribution', () => {
  // Far past the real clock, so that no real garbage collection falls into a stall of this one.
  let at = 0
  let health: LoopHealth
  const lines: string[] = []
  /** The loop's timers run, `lateMs` later than they were due. */
  const tick = (lateMs = 0) => {
    const due = last + 50 + lateMs
    if (at < due) at = due
    last = at
    vi.advanceTimersByTime(50)
  }
  let last = 0
  const spend = (ms: number) => () => {
    at += ms
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    at = last = 1e9
    vi.spyOn(performance, 'now').mockImplementation(() => at)
    lines.length = 0
    health = new LoopHealth(undefined, line => lines.push(line))
  })
  afterEach(() => {
    health.close()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('names the labelled sections of a stall and what no label covers', () => {
    timedSync('store.load.parse', spend(300), 4_000)
    timedSync('store.load.parse', spend(100), 1_000)
    timedSync('store.load.schema', spend(200))
    timedSync('store.load.hash', spend(4))
    tick(600)
    expect(health.summary().stalls).toEqual([
      {
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u),
        phase: 'startup',
        lateMs: 600,
        cpuMs: expect.any(Number),
        systemCpuMs: expect.any(Number),
        gcMs: 0,
        majorFaults: expect.any(Number),
        minorFaults: expect.any(Number),
        involuntarySwitches: expect.any(Number),
        during: [
          { label: 'store.load.parse', ms: 400, units: 5_000 },
          { label: 'store.load.schema', ms: 200 },
        ],
        unattributedMs: 0,
      },
    ])
    tick()
    tick(700)
    expect(health.summary().stalls.at(-1)).toMatchObject({ lateMs: 700, during: [], unattributedMs: 700 })
    expect(health.summary().blockers).toEqual([
      {
        label: 'store.load.parse',
        count: 2,
        totalMs: 400,
        maxMs: 300,
        maxUnits: 4_000,
        startup: { count: 2, totalMs: 400, maxMs: 300, maxUnits: 4_000 },
        serving: { count: 0, totalMs: 0, maxMs: 0 },
      },
      {
        label: 'store.load.schema',
        count: 1,
        totalMs: 200,
        maxMs: 200,
        startup: { count: 1, totalMs: 200, maxMs: 200 },
        serving: { count: 0, totalMs: 0, maxMs: 0 },
      },
    ])
  })

  it('counts a section inside another once, and lists at most four labels but takes off all of them', () => {
    const flushed = blockingSection('events.flush')
    timedSync('driver.detail', spend(100))
    timedSync('hub.detail', () => timedSync('driver.list', spend(60)))
    timedSync('events.delta', spend(50))
    timedSync('events.json', spend(40))
    spend(30)()
    flushed()
    tick(280)
    const [stall] = health.summary().stalls
    expect(stall?.during).toEqual([
      { label: 'driver.detail', ms: 100 },
      { label: 'driver.list', ms: 60 },
      { label: 'events.delta', ms: 50 },
      { label: 'events.json', ms: 40 },
    ])
    expect(stall?.unattributedMs).toBe(0)
    expect(health.summary().blockers.find(blocker => blocker.label === 'events.flush')?.totalMs).toBe(30)
  })

  it('splits startup from serving at the moment it is told, before any timer ran', () => {
    timedSync('recovery.scan', spend(400))
    health.serving()
    last = at
    timedSync('hub.detail', spend(1_250))
    tick(1_200)
    const { loop, stalls, blockers } = health.summary()
    expect(stalls.map(stall => [stall.phase, stall.lateMs, stall.during[0]?.label])).toEqual([
      ['startup', 350, 'recovery.scan'],
      ['serving', 1_200, 'hub.detail'],
    ])
    expect(health.summary().stalled).toMatchObject({
      count: 2,
      lateMs: 1_550,
      labelledMs: 1_650,
      startup: { count: 1, lateMs: 350, labelledMs: 400 },
      serving: { count: 1, lateMs: 1_200, labelledMs: 1_250 },
    })
    expect(loop).toMatchObject({ delaysOver250Ms: 2, delaysOver1000Ms: 1, maxMs: 1_200 })
    expect(loop.startup).toMatchObject({ delaysOver250Ms: 1, delaysOver1000Ms: 0, maxMs: 350 })
    expect(loop.serving).toMatchObject({ delaysOver250Ms: 1, delaysOver1000Ms: 1, maxMs: 1_200 })
    expect(blockers.map(({ label, startup, serving }) => [label, startup.count, serving.count])).toEqual([
      ['hub.detail', 0, 1],
      ['recovery.scan', 1, 0],
    ])
  })

  it('keeps the last 64 stalls', () => {
    for (let index = 0; index < 70; index++) tick(250 + index)
    const { stalls } = health.summary()
    expect(stalls).toHaveLength(64)
    expect(stalls.map(stall => stall.lateMs)).toEqual(Array.from({ length: 64 }, (_, index) => 256 + index))
  })

  it('logs a stall of a second, at most one in ten seconds with the number of those left out', () => {
    timedSync('snapshot.etag', spend(1_100))
    tick(1_200)
    tick(999)
    tick(2_000)
    tick(2_000)
    tick()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      /^事件循环停顿 1200 ms（.+，启动中，CPU [\d.]+ ms（内核 [\d.]+ ms），GC 0 ms，主缺页 \d+ 次）：snapshot\.etag 1100 ms、未归因 100 ms$/u,
    )
    tick(9_000)
    tick()
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatch(/^事件循环停顿 9000 ms.+；此前另有 2 次 1 秒以上的停顿$/u)
  })

  it('sums the sections shorter than 5 ms by label, since this Host began', () => {
    timedSync('journal.clone', spend(3))
    const later = new LoopHealth()
    for (let index = 0; index < 400; index++) timedSync('journal.clone', spend(2))
    timedSync('hub.describe', spend(4))
    timedSync('hub.describe', spend(0.2))
    timedSync('hub.list', spend(40))
    const brief = (summary: ReturnType<LoopHealth['summary']>) =>
      summary.brief.filter(item => item.label === 'journal.clone' || item.label === 'hub.describe')
    // Most time first; a label whose short sections come to less than 1 ms is left out.
    expect(brief(later.summary())).toEqual([
      { label: 'journal.clone', count: 400, totalMs: 800 },
      { label: 'hub.describe', count: 2, totalMs: 4.2 },
    ])
    expect(brief(health.summary())[0]).toEqual({ label: 'journal.clone', count: 401, totalMs: 803 })
    // A reported section is a blocker, not part of the sum.
    expect(later.summary().brief.some(item => item.label === 'hub.list')).toBe(false)
    expect(later.summary().blockers.map(blocker => blocker.label)).toEqual(['hub.list'])
    later.close()
  })

  it('hears nothing once closed', () => {
    const other = new LoopHealth()
    health.close()
    health.close()
    timedSync('hub.list', spend(100))
    expect(health.summary().blockers).toEqual([])
    expect(other.summary().blockers).toHaveLength(1)
    other.close()
  })
})

it('records the CPU time, page faults and switches of a stall', async () => {
  const health = new LoopHealth()
  try {
    const turn = () => new Promise(resolve => setTimeout(resolve, 100))
    await turn()
    // By CPU time, so that a busy machine only makes the stall longer.
    const from = process.cpuUsage()
    for (let used = from; used.user + used.system < 500_000;) used = process.cpuUsage(from)
    await turn()
    const stalls = health.summary().stalls
    const burned = stalls.find(stall => stall.cpuMs >= 450)!
    expect(burned.cpuMs).toBeGreaterThanOrEqual(450)
    // The loop above asks the system for the time used, so part of it is the system's.
    expect(burned.systemCpuMs).toBeGreaterThan(0)
    expect(burned.systemCpuMs).toBeLessThanOrEqual(burned.cpuMs)
    for (const stall of stalls)
      for (const count of [stall.majorFaults, stall.minorFaults, stall.involuntarySwitches]) {
        expect(Number.isInteger(count)).toBe(true)
        expect(count).toBeGreaterThanOrEqual(0)
      }
    const { stalled, machine } = health.summary()
    expect(stalled.cpuMs).toBeGreaterThanOrEqual(burned.cpuMs)
    expect(machine.loadAverage).toHaveLength(3)
    expect(machine.cpus).toBeGreaterThan(0)
  } finally {
    health.close()
  }
})

/** A forced collection, as `--expose-gc` has it: only that is certain to happen within a block. */
const collect = (() => {
  if (globalThis.gc) return () => globalThis.gc!()
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('globalThis.gc') as (() => void) | undefined
  setFlagsFromString('--no-expose-gc')
  return gc
})()

it.skipIf(!collect)('counts garbage collection and takes it off what no label covers', async () => {
  const health = new LoopHealth()
  try {
    await new Promise(resolve => setTimeout(resolve, 100))
    const kept: object[] = []
    const until = performance.now() + 500
    while (performance.now() < until) {
      for (let index = 0; index < 10_000; index++) kept.push({ index })
      collect!()
    }
    await new Promise(resolve => setTimeout(resolve, 150))
    const { gc, stalls } = health.summary()
    expect(gc.major.count).toBeGreaterThan(0)
    expect(gc.major.totalMs).toBeGreaterThan(0)
    const stall = stalls.find(item => item.gcMs > 0)!
    // A stall's time starts at the last tick, up to 50 ms before the next one was due.
    expect(stall.gcMs).toBeLessThanOrEqual(stall.lateMs + 51)
    expect(stall.unattributedMs).toBeLessThanOrEqual(Math.max(0, stall.lateMs - stall.gcMs) + 1)
  } finally {
    health.close()
  }
})

it('reports the delay of a blocked loop and a memory sample', async () => {
  const health = new LoopHealth()
  try {
    await new Promise(resolve => setTimeout(resolve, 100))
    blockLoop(400)
    await new Promise(resolve => setTimeout(resolve, 100))
    const { loop, memory } = health.summary()
    expect(loop.maxMs).toBeGreaterThanOrEqual(300)
    expect(loop.p99Ms).toBeGreaterThanOrEqual(loop.p50Ms)
    expect(loop.maxMs).toBeGreaterThanOrEqual(loop.p99Ms)
    expect(loop.delaysOver250Ms).toBeGreaterThanOrEqual(1)
    expect(Object.keys(memory).sort()).toEqual(['arrayBuffers', 'external', 'heapTotal', 'heapUsed', 'rss'])
    for (const bytes of Object.values(memory)) expect(bytes).toBeGreaterThan(0)
  } finally {
    health.close()
  }
})
