import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

const RESOLUTION_MS = 20
const TICK_MS = 50
/** How late a tick of a turning loop may run and still count in full. */
const TICK_TOLERANCE_MS = 10

/** Numbers only, since the Host started. */
export interface HostHealth {
  /** How late the event loop ran its timers. */
  loop: {
    p50Ms: number
    p99Ms: number
    maxMs: number
    delaysOver250Ms: number
    delaysOver1000Ms: number
  }
  /** `process.memoryUsage()` in bytes, sampled when asked. */
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number }
}

/** Whether this process's event loop keeps turning, and a clock that stands still while it does not. */
export class LoopHealth {
  private readonly monitor = monitorEventLoopDelay({ resolution: RESOLUTION_MS })
  private readonly ticker: ReturnType<typeof setInterval>
  private tickedAt: number
  private turnedMs = 0
  private delaysOver250Ms = 0
  private delaysOver1000Ms = 0

  /** `clock` is monotonic, in milliseconds; tests pass their own. */
  constructor(private readonly clock: () => number = () => performance.now()) {
    this.tickedAt = clock()
    this.monitor.enable()
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    this.ticker.unref()
  }

  /**
   * Monotonic milliseconds in which the loop was turning: a block of any length adds at most one tick, also when read
   * after the block and before the next tick.
   */
  responsiveNow(): number {
    return this.turnedMs + this.sinceTick()
  }

  summary(): HostHealth {
    // The monitor records the whole interval between two samples, its own resolution included.
    const delay = (nanoseconds: number) => Math.max(0, Math.round((nanoseconds / 1e6 - RESOLUTION_MS) * 10) / 10)
    const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage()
    return {
      loop: {
        p50Ms: delay(this.monitor.percentile(50)),
        p99Ms: delay(this.monitor.percentile(99)),
        maxMs: delay(this.monitor.max),
        delaysOver250Ms: this.delaysOver250Ms,
        delaysOver1000Ms: this.delaysOver1000Ms,
      },
      memory: { rss, heapUsed, heapTotal, external, arrayBuffers },
    }
  }

  close(): void {
    clearInterval(this.ticker)
    this.monitor.disable()
  }

  private sinceTick(): number {
    return Math.min(this.clock() - this.tickedAt, TICK_MS + TICK_TOLERANCE_MS)
  }

  private tick(): void {
    this.turnedMs += this.sinceTick()
    const at = this.clock()
    // The histogram cannot be asked for a count above a bound, so the ticks count long delays.
    const late = at - this.tickedAt - TICK_MS
    if (late >= 250) this.delaysOver250Ms++
    if (late >= 1000) this.delaysOver1000Ms++
    this.tickedAt = at
  }
}
