import { cpus, loadavg } from 'node:os'
import { constants, createHistogram, monitorEventLoopDelay, performance, PerformanceObserver, type Histogram } from 'node:perf_hooks'
import { briefBlocking, onBlocking, type BlockingLabel, type BlockingSection } from '@latch-code/core/node-kit'

const RESOLUTION_MS = 20
const TICK_MS = 50
/** How late a tick of a turning loop may run and still count in full. */
const TICK_TOLERANCE_MS = 10
/** A tick this late is a stall and leaves a record. */
const STALL_MS = 250
const LOGGED_STALL_MS = 1000
const LOG_EVERY_MS = 10_000
const MAX_STALLS = 64
const STALL_LABELS = 4

/** Startup lasts until the Host listens. */
export type LoopPhase = 'startup' | 'serving'

export interface LoopDelay {
  p50Ms: number
  p99Ms: number
  maxMs: number
  delaysOver250Ms: number
  delaysOver1000Ms: number
}

interface GcCount {
  count: number
  totalMs: number
  maxMs: number
}

interface BlockerCount {
  count: number
  totalMs: number
  maxMs: number
  /** The most `units` of one section; what they count depends on the label (`BLOCKING_UNITS`). */
  maxUnits?: number
}

/** The sections of 5 ms and more under one label. */
export interface Blocker extends BlockerCount {
  label: BlockingLabel
  startup: BlockerCount
  serving: BlockerCount
}

/**
 * What the whole process used of the machine since the tick before a stall, its helper threads included. Much less CPU
 * time than the stall lasted means that no code was running: it waited for memory or for a processor, or the Mac slept.
 */
interface ProcessUse {
  /** User and system time. */
  cpuMs: number
  /**
   * The system's part of `cpuMs`: what the kernel did for the process. Bringing memory back in may be charged here rather
   * than left out, so a stall that is mostly system time was not spent in Latch's code either.
   */
  systemCpuMs: number
  /** Pages that had to be read back in; which faults on compressed memory count here is up to the system. */
  majorFaults: number
  minorFaults: number
  /** Times the system took a processor away from it. */
  involuntarySwitches: number
}

/** The stalls added up. Garbage collection inside a labelled section is in both `gcMs` and `labelledMs`. */
export interface StallTotals extends ProcessUse {
  count: number
  lateMs: number
  gcMs: number
  labelledMs: number
}

/** One time the event loop did not turn for 250 ms or more. */
export interface LoopStall extends ProcessUse {
  /** When it ended. */
  at: string
  phase: LoopPhase
  lateMs: number
  /** Garbage collection in that time, also inside labelled sections. */
  gcMs: number
  /** The labels that took the most of it; `units` is the sum over a label's sections. */
  during: Array<{ label: BlockingLabel; ms: number; units?: number }>
  /** In neither a labelled section (the ones not in `during` included) nor garbage collection. */
  unattributedMs: number
}

/** Numbers, times and fixed labels only, since the Host started. */
export interface HostHealth {
  /** How late the event loop ran its timers, in all and by phase. */
  loop: LoopDelay & { startup: LoopDelay; serving?: LoopDelay }
  gc: {
    /** Young generation. */
    minor: GcCount
    /** Everything else: mark-compact, the steps of incremental marking, weak callbacks. */
    major: GcCount
  }
  /** Most time first. */
  blockers: Blocker[]
  /** Sections shorter than 5 ms, summed by label, most time first: their time is inside the blocker around them, or in none. */
  brief: Array<{ label: BlockingLabel; count: number; totalMs: number }>
  /** The last 64, oldest first. */
  stalls: LoopStall[]
  /** All of them, also those no longer in `stalls`. */
  stalled: StallTotals & { startup: StallTotals; serving: StallTotals }
  /** Sampled when asked: the load averages over 1, 5 and 15 minutes, and the logical processors they are to be read against. */
  machine: { loadAverage: number[]; cpus: number }
  /** `process.memoryUsage()` in bytes, sampled when asked. */
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number }
}

interface Span {
  startedAt: number
  endedAt: number
}

/** What the sections and collections of one tick's interval add up to. */
interface Interval {
  labels: Map<BlockingLabel, { ms: number; units?: number }>
  /** Where labelled sections ran, without overlaps. */
  spans: Span[]
  gcs: Span[]
}

const emptyInterval = (): Interval => ({ labels: new Map(), spans: [], gcs: [] })
const emptyCount = () => ({ count: 0, totalMs: 0, maxMs: 0 })
const emptyTotals = (): StallTotals => ({
  count: 0,
  lateMs: 0,
  gcMs: 0,
  labelledMs: 0,
  cpuMs: 0,
  systemCpuMs: 0,
  majorFaults: 0,
  minorFaults: 0,
  involuntarySwitches: 0,
})
const round = (ms: number) => Math.round(ms * 10) / 10
const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt))

function add(count: GcCount | BlockerCount, ms: number): void {
  count.count++
  count.totalMs += ms
  count.maxMs = Math.max(count.maxMs, ms)
}

function addSection(count: BlockerCount, { ms, units }: BlockingSection): void {
  add(count, ms)
  if (units !== undefined) count.maxUnits = Math.max(count.maxUnits ?? 0, units)
}

const rounded = <T extends GcCount | BlockerCount>(count: T): T => ({
  ...count,
  totalMs: round(count.totalMs),
  maxMs: round(count.maxMs),
})

const roundedTotals = (totals: StallTotals): StallTotals => ({
  ...totals,
  lateMs: round(totals.lateMs),
  gcMs: round(totals.gcMs),
  labelledMs: round(totals.labelledMs),
  cpuMs: round(totals.cpuMs),
  systemCpuMs: round(totals.systemCpuMs),
})

/** Whether this process's event loop keeps turning, what held it, and a clock that stands still while it does not. */
export class LoopHealth {
  private readonly monitor = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  /**
   * How late the ticks since `serving()` ran, in nanoseconds. The monitor cannot be split, and a second one would wake an
   * idle Host 50 more times a second.
   */
  private readonly servingDelays = createHistogram()
  private readonly ticker: ReturnType<typeof setInterval>
  private readonly gcObserver: PerformanceObserver
  private readonly unsubscribe: () => void
  private tickedAt: number
  private turnedMs = 0
  private phase: LoopPhase = 'startup'
  /** Counted by the ticks: the histogram cannot be asked for a count above a bound. */
  private readonly ticks = {
    startup: { maxMs: 0, delaysOver250Ms: 0, delaysOver1000Ms: 0 },
    serving: { maxMs: 0, delaysOver250Ms: 0, delaysOver1000Ms: 0 },
  }
  private startupLoop?: LoopDelay
  private readonly gc = { minor: emptyCount(), major: emptyCount() }
  private readonly blockers = new Map<BlockingLabel, Blocker>()
  /** The process-wide sums when this Host began: a test process holds several Hosts one after another. */
  private readonly briefAtStart = briefBlocking()
  private readonly stalls: LoopStall[] = []
  private readonly stalled = { all: emptyTotals(), startup: emptyTotals(), serving: emptyTotals() }
  /** Of the last tick. One call of less than a microsecond, so every tick makes it. */
  private usage = process.resourceUsage()
  private interval = emptyInterval()
  /** The stall the last tick found, until the next one: its collections may be told only after it. */
  private latest?: { stall: LoopStall; span: Span; interval: Interval }
  private loggedAt = -Infinity
  private unlogged = 0

  /**
   * `clock` is monotonic, in the milliseconds of `performance.now()`; tests pass their own. `log` gets a line for a
   * stall of a second or more, at most one every ten seconds.
   */
  constructor(
    private readonly clock: () => number = () => performance.now(),
    private readonly log: (text: string) => void = () => {},
  ) {
    this.tickedAt = clock()
    this.monitor.enable()
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    this.ticker.unref()
    this.gcObserver = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const { kind } = (entry as typeof entry & { detail: { kind: number } }).detail
        this.collected(kind, { startedAt: entry.startTime, endedAt: entry.startTime + entry.duration })
      }
    })
    this.gcObserver.observe({ entryTypes: ['gc'] })
    this.unsubscribe = onBlocking(section => this.blocked(section))
  }

  /**
   * Monotonic milliseconds in which the loop was turning: a block of any length adds at most one tick, also when read
   * after the block and before the next tick.
   */
  responsiveNow(): number {
    return this.turnedMs + this.sinceTick()
  }

  /** The Host listens: what follows counts as `serving`. */
  serving(): void {
    if (this.phase === 'serving') return
    // What held the loop up to here belongs to the startup, also when no timer has run since.
    this.tick()
    this.startupLoop = this.delays(this.monitor, this.ticks.startup)
    this.phase = 'serving'
  }

  summary(): HostHealth {
    const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage()
    const { startup, serving } = this.ticks
    const all = {
      maxMs: Math.max(startup.maxMs, serving.maxMs),
      delaysOver250Ms: startup.delaysOver250Ms + serving.delaysOver250Ms,
      delaysOver1000Ms: startup.delaysOver1000Ms + serving.delaysOver1000Ms,
    }
    return {
      loop: {
        ...this.delays(this.monitor, all),
        startup: this.startupLoop ?? this.delays(this.monitor, startup),
        ...(this.phase === 'serving' ? { serving: { ...this.delays(this.servingDelays, serving, 0), maxMs: round(serving.maxMs) } } : {}),
      },
      gc: { minor: rounded(this.gc.minor), major: rounded(this.gc.major) },
      blockers: [...this.blockers.values()]
        .toSorted((a, b) => b.totalMs - a.totalMs)
        .map(blocker => ({ ...rounded(blocker), startup: rounded(blocker.startup), serving: rounded(blocker.serving) })),
      brief: [...briefBlocking()]
        .map(([label, sum]) => {
          const before = this.briefAtStart.get(label)
          return { label, count: sum.count - (before?.count ?? 0), totalMs: round(sum.ms - (before?.ms ?? 0)) }
        })
        .filter(item => item.totalMs >= 1)
        .toSorted((a, b) => b.totalMs - a.totalMs),
      stalls: this.stalls.map(stall => ({ ...stall, during: stall.during.map(item => ({ ...item })) })),
      stalled: {
        ...roundedTotals(this.stalled.all),
        startup: roundedTotals(this.stalled.startup),
        serving: roundedTotals(this.stalled.serving),
      },
      machine: { loadAverage: loadavg().map(load => Math.round(load * 100) / 100), cpus: cpus().length },
      memory: { rss, heapUsed, heapTotal, external, arrayBuffers },
    }
  }

  /** Idempotent. */
  close(): void {
    clearInterval(this.ticker)
    this.monitor.disable()
    this.gcObserver.disconnect()
    this.unsubscribe()
  }

  private delays(
    monitor: Histogram,
    ticks: Pick<LoopDelay, 'maxMs' | 'delaysOver250Ms' | 'delaysOver1000Ms'>,
    resolutionMs = RESOLUTION_MS,
  ): LoopDelay {
    // The monitor records the whole interval between two samples, its own resolution included.
    const delay = (nanoseconds: number) => Math.max(0, round(nanoseconds / 1e6 - resolutionMs))
    return {
      p50Ms: delay(monitor.percentile(50)),
      p99Ms: delay(monitor.percentile(99)),
      // A monitor misses a stall that is under way when it starts or is read; the ticks do not.
      maxMs: Math.max(delay(monitor.max), round(ticks.maxMs)),
      delaysOver250Ms: ticks.delaysOver250Ms,
      delaysOver1000Ms: ticks.delaysOver1000Ms,
    }
  }

  private sinceTick(): number {
    return Math.min(this.clock() - this.tickedAt, TICK_MS + TICK_TOLERANCE_MS)
  }

  private tick(): void {
    this.turnedMs += this.sinceTick()
    if (this.latest) {
      const { stall } = this.latest
      this.latest = undefined
      if (stall.lateMs >= LOGGED_STALL_MS) this.logStall(stall)
    }
    const at = this.clock()
    const before = this.usage
    this.usage = process.resourceUsage()
    const late = at - this.tickedAt - TICK_MS
    const ticks = this.ticks[this.phase]
    if (late > ticks.maxMs) ticks.maxMs = late
    if (this.phase === 'serving') this.servingDelays.record(Math.max(1, Math.round(late * 1e6)))
    if (late >= STALL_MS) {
      ticks.delaysOver250Ms++
      if (late >= LOGGED_STALL_MS) ticks.delaysOver1000Ms++
      this.recordStall(late, { startedAt: this.tickedAt, endedAt: at }, before)
    }
    if (this.latest || this.interval.labels.size || this.interval.gcs.length) this.interval = emptyInterval()
    this.tickedAt = at
  }

  private blocked(section: BlockingSection): void {
    let blocker = this.blockers.get(section.label)
    if (!blocker) {
      blocker = { label: section.label, ...emptyCount(), startup: emptyCount(), serving: emptyCount() }
      this.blockers.set(section.label, blocker)
    }
    addSection(blocker, section)
    addSection(blocker[this.phase], section)
    const { labels, spans } = this.interval
    const known = labels.get(section.label) ?? { ms: 0 }
    known.ms += section.ms
    if (section.units !== undefined) known.units = (known.units ?? 0) + section.units
    labels.set(section.label, known)
    // Sections arrive in the order they end, so one that holds others comes right after them.
    while (spans.length && spans.at(-1)!.startedAt >= section.startedAt) spans.pop()
    spans.push({ startedAt: section.startedAt, endedAt: section.endedAt })
  }

  /** Told in a later turn of the loop than the collection itself, before or after the tick that found the stall. */
  private collected(kind: number, span: Span): void {
    add(kind === constants.NODE_PERFORMANCE_GC_MINOR ? this.gc.minor : this.gc.major, span.endedAt - span.startedAt)
    if (this.latest && span.startedAt < this.latest.span.endedAt) {
      this.latest.interval.gcs.push(span)
      this.attribute(this.latest.stall, this.latest.span, this.latest.interval)
    } else this.interval.gcs.push(span)
  }

  private recordStall(lateMs: number, span: Span, before: NodeJS.ResourceUsage): void {
    const { usage, interval } = this
    const stall: LoopStall = {
      at: new Date().toISOString(),
      phase: this.phase,
      lateMs: round(lateMs),
      cpuMs: round((usage.userCPUTime + usage.systemCPUTime - before.userCPUTime - before.systemCPUTime) / 1000),
      systemCpuMs: round((usage.systemCPUTime - before.systemCPUTime) / 1000),
      gcMs: 0,
      majorFaults: usage.majorPageFault - before.majorPageFault,
      minorFaults: usage.minorPageFault - before.minorPageFault,
      involuntarySwitches: usage.involuntaryContextSwitches - before.involuntaryContextSwitches,
      during: [...interval.labels]
        .toSorted(([, a], [, b]) => b.ms - a.ms)
        .slice(0, STALL_LABELS)
        .map(([label, { ms, units }]) => ({ label, ms: round(ms), ...(units === undefined ? {} : { units }) })),
      unattributedMs: 0,
    }
    this.latest = { stall, span, interval }
    const labelledMs = [...interval.labels.values()].reduce((sum, { ms }) => sum + ms, 0)
    for (const totals of [this.stalled.all, this.stalled[stall.phase]]) {
      totals.count++
      totals.labelledMs += labelledMs
      for (const key of ['lateMs', 'cpuMs', 'systemCpuMs', 'majorFaults', 'minorFaults', 'involuntarySwitches'] as const)
        totals[key] += stall[key]
    }
    this.attribute(stall, span, interval)
    this.stalls.push(stall)
    if (this.stalls.length > MAX_STALLS) this.stalls.shift()
  }

  /** Collections inside a labelled section are part of its time already, so only the others are taken off as well. */
  private attribute(stall: LoopStall, span: Span, { labels, spans, gcs }: Interval): void {
    let gcMs = 0
    let outsideMs = 0
    for (const gc of gcs) {
      const inside = overlap(gc, span)
      gcMs += inside
      outsideMs += inside - spans.reduce((sum, section) => sum + overlap(gc, section), 0)
    }
    const labelledMs = [...labels.values()].reduce((sum, { ms }) => sum + ms, 0)
    for (const totals of [this.stalled.all, this.stalled[stall.phase]]) totals.gcMs += round(gcMs) - stall.gcMs
    stall.gcMs = round(gcMs)
    stall.unattributedMs = round(Math.max(0, stall.lateMs - labelledMs - Math.max(0, outsideMs)))
  }

  private logStall({ at, phase, lateMs, cpuMs, systemCpuMs, gcMs, majorFaults, during, unattributedMs }: LoopStall): void {
    const now = this.clock()
    if (now - this.loggedAt < LOG_EVERY_MS) {
      this.unlogged++
      return
    }
    const labels = during.map(({ label, ms }) => `${label} ${ms} ms`)
    this.log(
      `事件循环停顿 ${lateMs} ms（${at}，${phase === 'startup' ? '启动中' : '运行中'}，CPU ${cpuMs} ms（内核 ${systemCpuMs} ms），GC ${gcMs} ms，主缺页 ${majorFaults} 次）：`
        + [...labels, `未归因 ${unattributedMs} ms`].join('、')
        + (this.unlogged ? `；此前另有 ${this.unlogged} 次 1 秒以上的停顿` : ''),
    )
    this.loggedAt = now
    this.unlogged = 0
  }
}
