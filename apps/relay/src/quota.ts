import { createHash } from 'node:crypto'
import { readFile, opendir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { quotaCalendar } from './calendar.ts'
import { readPrivate, writePrivate } from './private-store.ts'
export interface QuotaConfig {
  monthlyBytes: number
  resetDay: number
  timezone: string
  count: 'in+out' | 'out'
  /** `'relay'` meters bytes forwarded by this relay process (calibrated at 0 on creation); `'iface'` meters a Linux NIC. */
  source?: 'iface' | 'relay'
  iface?: string
  burstBytes: number
  stopRatio: 0.85 | 0.9
}
export interface NetworkCounter {
  boot: string
  rx: number
  tx: number
}
export interface QuotaSnapshot {
  monthlyBytes: number
  monthlyUsed: number
  dailyBudget: number
  dailyUsed: number
  dailyRemaining: number
  rate: number
  burstBytes: number
  daysRemaining: number
  resetAt: number
  dayEndsAt: number
  projectedMonthlyBytes: number
  usedRatio: number
  warning: boolean
  healthy: boolean
  mode: 'normal' | 'paced' | 'day-exhausted' | 'monthly-protection' | 'admission-stopped' | 'evicting' | 'unavailable'
  admission: boolean
  calibrated: boolean
}
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const schema = z
  .object({
    version: z.literal(1),
    calibrated: z.boolean(),
    iface: z.string().max(32),
    count: z.enum(['in+out', 'out']),
    boot: z.string().regex(/^[a-f0-9]{64}$/u),
    rx: integer,
    tx: integer,
    at: integer,
    cycle: integer,
    day: integer,
    monthlyUsed: integer,
    dailyUsed: integer,
    dailyBudget: integer,
  })
  .strict()
type Ledger = z.infer<typeof schema>
async function readLinuxNetworkCounter(iface: string): Promise<NetworkCounter> {
  if (!/^[a-zA-Z0-9_.:-]{1,15}$/u.test(iface) || ['lo', '.', '..'].includes(iface)) throw new Error('Invalid metered network interface')
  const [boot, rx, tx] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    readFile(`/sys/class/net/${iface}/statistics/rx_bytes`, 'utf8'),
    readFile(`/sys/class/net/${iface}/statistics/tx_bytes`, 'utf8'),
  ])
  const count = (value: string) => {
    if (!/^\d+\n?$/u.test(value)) throw new Error('Invalid network counter')
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('Network counter limit')
    return n
  }
  if (!/^[a-f0-9-]{36}\n?$/u.test(boot)) throw new Error('Invalid network boot marker')
  return { boot: createHash('sha256').update(boot.trim()).digest('hex'), rx: count(rx), tx: count(tx) }
}
/** One sample/second, one aggregate atomic ledger; forwarding only reads a cached snapshot. */
export class QuotaMeter {
  private state!: Ledger
  private period!: ReturnType<ReturnType<typeof quotaCalendar>['at']>
  private readonly config: QuotaConfig
  private readonly path: string
  private readonly counter: () => Promise<NetworkCounter>
  private readonly persist: (path: string, content: string) => Promise<void>
  private readonly now: () => number
  private readonly calendar: ReturnType<typeof quotaCalendar>
  private queue: Promise<void> = Promise.resolve()
  private persistQueue: Promise<void> = Promise.resolve()
  private persistSeq = 0
  private counterHealthy = true
  private persistHealthy = true
  private sampling?: Promise<{ pendingWrite?: Promise<void> }>
  private timer?: ReturnType<typeof setInterval>
  private persistedAt = 0
  private unflushedBytes = 0
  private constructor(input: {
    dataDir: string
    config: QuotaConfig
    counter?: () => Promise<NetworkCounter>
    persist?: (path: string, content: string) => Promise<void>
    now?: () => number
  }) {
    this.config = input.config
    this.path = join(input.dataDir, 'quota.json')
    this.counter =
      input.counter
      ?? (() => {
        if (!input.config.iface) throw new Error('Network counter callback required for relay-level quota')
        return readLinuxNetworkCounter(input.config.iface)
      })
    this.persist = input.persist ?? writePrivate
    this.now = input.now ?? Date.now
    this.calendar = quotaCalendar(this.config.timezone, this.config.resetDay)
  }
  static async open(input: {
    dataDir: string
    config: QuotaConfig
    counter?: () => Promise<NetworkCounter>
    persist?: (path: string, content: string) => Promise<void>
    now?: () => number
  }): Promise<QuotaMeter> {
    const meter = new QuotaMeter(input),
      config = input.config,
      source = config.source ?? 'iface',
      ledgerIface = source === 'relay' ? 'relay' : (config.iface ?? '')
    if (
      !Number.isSafeInteger(config.monthlyBytes)
      || config.monthlyBytes <= 0
      || !Number.isInteger(config.resetDay)
      || config.resetDay < 1
      || config.resetDay > 31
      || !Number.isSafeInteger(config.burstBytes)
      || config.burstBytes <= 0
      || !['in+out', 'out'].includes(config.count)
      || (source === 'iface' && (!/^[a-zA-Z0-9_.:-]{1,15}$/u.test(ledgerIface) || ['lo', '.', '..', 'relay'].includes(ledgerIface)))
      || (source === 'relay' && config.iface !== undefined)
      || ![0.85, 0.9].includes(config.stopRatio)
    )
      throw new Error('Invalid quota configuration')
    const directory = await opendir(input.dataDir)
    for await (const entry of directory)
      if (/^quota\.json\.[a-f0-9]{16}\.tmp$/u.test(entry.name) && entry.isFile()) await unlink(join(input.dataDir, entry.name))
    const saved = await readPrivate(meter.path, 8192),
      raw = await meter.counter(),
      now = meter.now(),
      at = meter.calendar.at(now)
    if (![raw.rx, raw.tx].every(value => Number.isSafeInteger(value) && value >= 0) || !/^[a-f0-9]{64}$/u.test(raw.boot))
      throw new Error('Invalid network counter')
    meter.period = at
    if (saved !== undefined) {
      meter.state = schema.parse(JSON.parse(saved) as unknown)
      if (meter.state.iface !== ledgerIface || meter.state.count !== config.count)
        throw new Error('Quota counter configuration changed; calibrate explicitly')
      await meter.sample()
    } else {
      meter.state = {
        version: 1,
        calibrated: source === 'relay',
        iface: ledgerIface,
        count: config.count,
        boot: raw.boot,
        rx: raw.rx,
        tx: raw.tx,
        at: now,
        cycle: at.cycle,
        day: at.day,
        monthlyUsed: 0,
        dailyUsed: 0,
        dailyBudget: Math.floor((config.monthlyBytes * 0.99) / at.daysRemaining),
      }
      await meter.persist(meter.path, `${JSON.stringify(meter.state)}\n`)
      meter.persistedAt = now
    }
    return meter
  }
  sample(options?: { coalescePersist?: boolean }): Promise<void> {
    const awaitOutcome = async (work: Promise<{ pendingWrite?: Promise<void> }>): Promise<void> => {
      const outcome = await work
      if (outcome.pendingWrite) {
        try {
          await outcome.pendingWrite
        } catch {
          throw new Error('Quota accounting unavailable')
        }
      }
    }
    if (this.sampling) {
      if (!options?.coalescePersist) return awaitOutcome(this.sampling).then(() => this.sample())
      return awaitOutcome(this.sampling)
    }
    const counterWork = this.queue
      .then(async (): Promise<{ pendingWrite?: Promise<void> }> => {
        const raw = await this.counter(),
          rawNow = this.now(),
          previous = this.state
        // Tolerate minor NTP backward micro-adjustments (<= 5 s) while failing closed on larger clock rollbacks.
        const now = rawNow < previous.at && previous.at - rawNow <= 5_000 ? previous.at : rawNow
        if (
          ![raw.rx, raw.tx].every(value => Number.isSafeInteger(value) && value >= 0)
          || !/^[a-f0-9]{64}$/u.test(raw.boot)
          || now < previous.at
        )
          throw new Error('Invalid counter clock')
        const at = this.calendar.at(now)
        const delta = (current: number, old: number) => (raw.boot !== previous.boot || current < old ? current : current - old)
        const bytes = delta(raw.tx, previous.tx) + (this.config.count === 'in+out' ? delta(raw.rx, previous.rx) : 0)
        if (!Number.isSafeInteger(bytes)) throw new Error('Network counter overflow')
        const sameCycle = at.cycle === previous.cycle,
          sameDay = sameCycle && at.day === previous.day
        const monthlyUsed = (sameCycle ? previous.monthlyUsed : 0) + bytes,
          dailyUsed = (sameDay ? previous.dailyUsed : 0) + bytes
        const next: Ledger = {
          ...previous,
          ...raw,
          at: now,
          cycle: at.cycle,
          day: at.day,
          monthlyUsed,
          dailyUsed,
          dailyBudget: sameDay
            ? previous.dailyBudget
            : Math.max(0, Math.floor((this.config.monthlyBytes * 0.99 - monthlyUsed + dailyUsed) / at.daysRemaining)),
        }
        schema.parse(next)
        const pendingBytes = this.unflushedBytes + bytes
        const mustPersist =
          !options?.coalescePersist
          || !this.persistHealthy
          || !sameDay
          || !sameCycle
          || raw.boot !== previous.boot
          || (pendingBytes > 0 && (pendingBytes >= 1_048_576 || now - this.persistedAt >= 10_000))
        // Update in-memory state immediately on the counter queue, returning a boxed object (never a bare Promise!)
        // so JS async resolution does not unwrap `writeWork` and stall subsequent 1 s samples during slow disk fsyncs.
        this.state = next
        this.period = at
        this.counterHealthy = true
        if (mustPersist) {
          this.persistedAt = now
          this.unflushedBytes = 0
          const payload = `${JSON.stringify(next)}\n`
          const seq = ++this.persistSeq
          const writeWork = this.persistQueue.then(async () => {
            await this.persist(this.path, payload)
            if (this.persistSeq === seq) this.persistHealthy = true
          })
          this.persistQueue = writeWork.catch(() => {
            if (this.persistSeq === seq) {
              this.persistHealthy = false
              this.unflushedBytes += pendingBytes
            }
          })
          return { pendingWrite: writeWork }
        }
        this.unflushedBytes = pendingBytes
        return {}
      })
      .catch(() => {
        this.counterHealthy = false
        throw new Error('Quota accounting unavailable')
      })
    this.queue = counterWork.then(
      () => {},
      () => {},
    )
    this.sampling = counterWork.finally(() => {
      this.sampling = undefined
    })
    return awaitOutcome(this.sampling)
  }
  snapshot(): QuotaSnapshot {
    const rawNow = this.now(),
      state = this.state,
      now = rawNow < state.at && state.at - rawNow <= 5_000 ? state.at : rawNow
    const fresh = this.counterHealthy && this.persistHealthy && now >= state.at && now - state.at <= 2 * 1000
    // Roll period smoothly across midnight/cycle boundary while sampling is fresh so 00:00 UTC never blips unhealthy.
    const at = fresh && now >= this.period.nextDayAt ? this.calendar.at(now) : this.period
    const sameCycle = at.cycle === state.cycle,
      sameDay = sameCycle && at.day === state.day
    const monthlyUsed = sameCycle ? state.monthlyUsed : 0,
      dailyUsed = sameDay ? state.dailyUsed : 0,
      dailyBudget = sameDay
        ? state.dailyBudget
        : Math.max(0, Math.floor((this.config.monthlyBytes * 0.99 - monthlyUsed) / at.daysRemaining))
    const ratio = monthlyUsed / this.config.monthlyBytes
    const remaining = Math.max(0, Math.min(dailyBudget - dailyUsed, Math.floor(this.config.monthlyBytes * 0.99) - monthlyUsed))
    const healthy = fresh && now < at.nextDayAt
    const calibrated = state.calibrated
    const elapsed = Math.max(1, (now - at.dayStartedAt) / 1000)
    const projected = Math.ceil(monthlyUsed + (dailyUsed / elapsed) * Math.max(0, (at.nextResetAt - now) / 1000))
    const calendarStop = ratio >= this.config.stopRatio && at.calendarProgress >= this.config.stopRatio
    const evicting = ratio >= 0.97 && at.calendarProgress >= 0.97
    const mode =
      !healthy || !calibrated
        ? 'unavailable'
        : ratio >= 0.99
          ? 'monthly-protection'
          : evicting
            ? 'evicting'
            : calendarStop
              ? 'admission-stopped'
              : remaining <= 0
                ? 'day-exhausted'
                : dailyUsed > (dailyBudget * (now - at.dayStartedAt)) / Math.max(1, at.nextDayAt - at.dayStartedAt)
                  ? 'paced'
                  : 'normal'

    return {
      monthlyBytes: this.config.monthlyBytes,
      monthlyUsed,
      dailyBudget,
      dailyUsed,
      dailyRemaining: remaining,
      rate: healthy && calibrated ? remaining / Math.max(1, (at.nextDayAt - now) / 1000) : 0,
      burstBytes: this.config.burstBytes,
      daysRemaining: at.daysRemaining,
      resetAt: at.nextResetAt,
      dayEndsAt: at.nextDayAt,
      projectedMonthlyBytes: projected,
      usedRatio: ratio,
      warning: ratio >= 0.7 || projected > this.config.monthlyBytes * 0.99,
      healthy,
      calibrated,
      mode,
      admission: healthy && calibrated && remaining > 0 && !calendarStop,
    }
  }
  async setUsed(bytes: number): Promise<void> {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return Promise.reject(new Error('Invalid quota calibration'))
    await this.sample()
    const work = this.queue.then(async () => {
      const at = this.period,
        next = {
          ...this.state,
          monthlyUsed: bytes,
          calibrated: true,
          dailyBudget: Math.max(0, Math.floor((this.config.monthlyBytes * 0.99 - bytes + this.state.dailyUsed) / at.daysRemaining)),
        }
      const payload = `${JSON.stringify(next)}\n`
      const seq = ++this.persistSeq
      const writeWork = this.persistQueue.then(async () => {
        await this.persist(this.path, payload)
        if (this.persistSeq === seq) this.persistHealthy = true
      })
      this.persistQueue = writeWork.catch(() => {
        if (this.persistSeq === seq) this.persistHealthy = false
      })
      await writeWork
      this.persistedAt = next.at
      this.unflushedBytes = 0
      this.state = next
    })
    this.queue = work.catch(() => {
      this.counterHealthy = false
    })
    return work.catch(() => {
      this.counterHealthy = false
      throw new Error('Quota calibration unavailable')
    })
  }
  start(): void {
    this.timer ??= setInterval(() => {
      void this.sample({ coalescePersist: true }).catch(() => {})
    }, 1000)
    this.timer.unref()
  }
  async close(): Promise<void> {
    clearInterval(this.timer)
    await this.sample()
    await this.queue
    await this.persistQueue
  }
}
