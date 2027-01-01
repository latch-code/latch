import { expect, it } from 'vitest'
import { PADDING, PaddingClock, PaddingDecoder, encodePaddingCell, paddingBucket } from '../src/index.ts'
it('decodes authenticated cells across every split and rejects unknown kinds, oversized lengths and nonzero tails', () => {
  const encoded = encodePaddingCell(Uint8Array.of(1, 2, 3))
  for (let split = 0; split <= encoded.length; split++) {
    const decoder = new PaddingDecoder()
    expect([...decoder.feed(encoded.slice(0, split)), ...decoder.feed(encoded.slice(split))]).toEqual([Uint8Array.of(1, 2, 3)])
  }
  expect(new PaddingDecoder().feed(encodePaddingCell(new Uint8Array(), true))).toEqual([])
  for (const [index, value] of [
    [0, 2],
    [1, 255],
    [1023, 1],
  ] as const) {
    const bad = encoded.slice()
    bad[index] = value
    expect(() => new PaddingDecoder().feed(bad)).toThrow()
  }
})
it('absorbs upstream ACKs in a 250ms grid and downstream active bytes in a 40ms grid without catch-up bursts', () => {
  const up = new PaddingClock('client', 0),
    down = new PaddingClock('host', 0)
  expect(up.next(40, 400).size).toBe(0)
  expect(down.next(40, 400).size).toBe(1024)
  expect(up.next(250, 400).size).toBe(1024)
  expect(up.next(250, 400).size).toBe(0)
  expect(down.next(1000, 400).size).toBe(1024)
  expect(down.next(1000, 400).size).toBe(0)
})
it('keeps both approval outcomes on small cells for 15 seconds and switches large sizes only on one-second boundaries', () => {
  for (const bytes of [0, 60000]) {
    const clock = new PaddingClock('host', 0)
    clock.protect(0)
    for (let time = 40; time < 15000; time += 40) expect(clock.next(time, bytes, true).size).toBe(1024)
  }
  const clock = new PaddingClock('host', 0)
  expect(clock.next(960, 50000).size).toBe(1024)
  expect(clock.next(1000, 50000).size).toBe(16384)
  expect(clock.next(1040, 0).size).toBe(16384)
  expect(clock.next(1960, 0, true).size).toBe(16384)
  expect(clock.next(2000, 0, true).size).toBe(1024)
  // A backlog that appears between boundaries waits for the next one, whenever in the period it arrived.
  for (let time = 2040; time < 3000; time += 40) expect(clock.next(time, 50000).size).toBe(1024)
  expect(clock.next(3000, 50000).size).toBe(16384)
  // 4 KiB or less at the boundary stays small.
  expect(clock.next(4000, 4096).size).toBe(1024)
})
it.each([1999, 2001])('keeps an existing large shape through its boundary after control at %i and merges cooldowns', controlAt => {
  const clock = new PaddingClock('host', 0)
  expect(clock.next(1000, 50000).size).toBe(16384)
  if (controlAt > 2000) expect(clock.next(2000, 50000).size).toBe(16384)
  else expect(clock.next(1960, 0).size).toBe(16384)
  clock.protect(controlAt)
  const end = controlAt < 2000 ? 2000 : 3000
  if (controlAt > 2000) expect(clock.next(2040, 0).size).toBe(16384)
  expect(clock.next(end, 50000).size).toBe(1024)
  // A second control extends the hold past the first one's end.
  clock.protect(4000)
  expect(clock.next(18000, 50000).size).toBe(1024)
  expect(clock.next(19000, 50000).size).toBe(16384)
})
it('ends the active beat 2 seconds after large mode, whatever a large period carried', () => {
  // What an observer sees: when each cell goes and its size. One write, just before the boundary at 5 s.
  const beat = (bytes: number) => {
    const clock = new PaddingClock('host', 0),
      cells: Array<[number, number]> = []
    let queued = 0,
      wake: number = PADDING.idleMs
    for (let now = 0; now < 12000; now++) {
      if (now === 4990) {
        queued = bytes
        wake = Math.min(wake, (Math.floor(now / PADDING.activeMs) + 1) * PADDING.activeMs)
      }
      if (now < wake) continue
      const next = clock.next(now, queued)
      if (next.size) {
        queued -= Math.min(queued, next.size - 3)
        cells.push([now, next.size])
      }
      wake = now + next.wait
    }
    return cells
  }
  const short = beat(20 * 1024)
  // 20 KiB leaves in two large cells and 60 KiB in four: the cells after them must not differ.
  expect(beat(60 * 1024)).toEqual(short)
  const largeAt = short.filter(([, size]) => size === 16384).map(([at]) => at)
  expect(largeAt).toEqual(Array.from({ length: 25 }, (_, index) => 5000 + index * 40))
  const tail = short.filter(([at]) => at >= 6000 && at < 8000)
  expect(tail).toHaveLength(50)
  expect(tail.every(([at, size]) => at % 40 === 0 && size === 1024)).toBe(true)
  expect(short.filter(([at]) => at >= 8000).every(([at, size]) => at % 250 === 0 && size === 1024)).toBe(true)
  // The same holds across two large periods: both loads end inside the second one.
  expect(beat(700 * 1024)).toEqual(beat(600 * 1024))
})
it('uses a fixed explicit bulk downlink independent of control cooldown, with no client-side bulk mode', () => {
  const clock = new PaddingClock('host', 0)
  clock.protect(0)
  clock.enableBulk(0)
  expect(clock.next(40, 0).size).toBe(16384)
  expect(clock.next(80, 0).size).toBe(16384)
  expect(clock.next(80, 60000).size).toBe(0)
  expect(() => new PaddingClock('client', 0).enableBulk(0)).toThrow()
})
it('keeps the 40ms bulk grid for 3.5 seconds after the connection opened, then sends queued cells at once', () => {
  const clock = new PaddingClock('host', 1000)
  clock.enableBulk(1200)
  for (let time = 1200; time < 4500; time += 40) {
    expect(clock.unclocked(time)).toBe(false)
    expect(clock.next(time, 60000)).toMatchObject({ size: 16384 })
    expect(clock.next(time + 1, 60000).size).toBe(0)
  }
  expect(clock.unclocked(4499)).toBe(false)
  expect(clock.unclocked(4500)).toBe(true)
  for (let index = 0; index < 4; index++) expect(clock.next(4500, 60000)).toEqual({ size: 16384, wait: 0 })
  // Unclocked and busy: nothing to send means no dummy cell.
  expect(clock.next(4500, 0, true).size).toBe(0)
  expect(clock.next(5400, 0).size).toBe(0)
  expect(() => new PaddingClock('host', 0).unclocked(5000)).not.toThrow()
  expect(new PaddingClock('host', 0).unclocked(5000)).toBe(false)
})
it('caps unclocked bulk cells at the sender rate after spending its burst', () => {
  const clock = new PaddingClock('host', 0)
  clock.enableBulk(0)
  let time = PADDING.bulkDelayMs,
    sent = 0
  for (; time < PADDING.bulkDelayMs + 10_000;) {
    const next = clock.next(time, 60000)
    if (next.size) {
      clock.record(next.size, time)
      sent += next.size
    } else time += next.wait
  }
  const seconds = (time - PADDING.bulkDelayMs) / 1000
  expect(sent).toBeLessThanOrEqual(PADDING.bulkBurst + PADDING.bulkRate * seconds + PADDING.large)
  expect(sent).toBeGreaterThan(PADDING.bulkRate * seconds)
})
it('pads the bulk total to its size bucket once quiet, and never pads a control connection', () => {
  expect([0, 1, 262_144, 262_145, 327_680, 327_681].map(paddingBucket)).toEqual([262_144, 262_144, 262_144, 327_680, 327_680, 409_600])
  for (let bytes = 1; bytes < 64 * 1024 * 1024; bytes = Math.ceil(bytes * 1.7)) {
    const bucket = paddingBucket(bytes)
    expect(bucket % PADDING.large).toBe(0)
    expect(bucket).toBeGreaterThanOrEqual(bytes)
    expect(bucket).toBeLessThanOrEqual(Math.max(PADDING.bulkBucketBase, bytes * 1.25 + PADDING.large))
  }
  const clock = new PaddingClock('host', 0)
  clock.enableBulk(0)
  let time = PADDING.bulkDelayMs
  for (let index = 0; index < 70; index++) {
    const next = clock.next(time, 60000)
    expect(next.size).toBe(16384)
    clock.record(next.size, time)
  }
  expect(clock.bulkTotal()).toBe(70 * 16384)
  expect(clock.next(time + PADDING.bulkQuietMs - 1, 0).size).toBe(0)
  time += PADDING.bulkQuietMs
  let polls = 0
  for (let next = clock.next(time, 0); next.size; next = clock.next(time, 0), polls++) {
    clock.record(next.size, time)
    time += next.wait
  }
  expect(polls).toBe(paddingBucket(70 * 16384) / 16384 - 70)
  expect(clock.next(time, 0)).toEqual({ size: 0, wait: PADDING.idleMs })
  expect(clock.bulkTotal()).toBe(paddingBucket(70 * 16384))
  expect(clock.next(time + 10_000, 0).size).toBe(0)
  const control = new PaddingClock('host', 0)
  control.record(16384, 100)
  expect(control.bulkTotal()).toBe(0)
  expect(control.unclocked(10_000)).toBe(false)
})

it('steps idle pacing down exponentially in adaptive mode, wakes instantly on traffic/protect, and emits zero idle dummies in standby', () => {
  const simulate = (options: {
    mode: 'adaptive' | 'strict'
    durationMs: number
    writes?: Array<[number, number]>
    protects?: number[]
    standbyAt?: number
  }) => {
    const clock = new PaddingClock('host', 0, options.mode),
      cells: Array<[number, number]> = []
    let queued = 0,
      wake: number = PADDING.idleMs
    const rearm = (now: number) => {
      wake = Math.min(wake, (Math.floor(now / PADDING.activeMs) + 1) * PADDING.activeMs)
    }
    for (let now = 0; now < options.durationMs; now++) {
      if (options.standbyAt === now) clock.setStandby(true)
      for (const [at, bytes] of options.writes ?? []) if (at === now) ((queued += bytes), rearm(now))
      for (const at of options.protects ?? []) if (at === now) (clock.protect(now), rearm(now))
      if (now < wake) continue
      const next = clock.next(now, queued)
      if (next.size) {
        queued -= Math.min(queued, next.size - 3)
        cells.push([now, next.size])
      }
      wake = now + next.wait
    }
    return cells
  }

  // Adaptive step-down: 250ms warm idle -> 2s after 10s -> 10s after 30s.
  const adaptive = simulate({ mode: 'adaptive', durationMs: 45_000, writes: [[500, 200]] })
  const tier2 = adaptive.filter(([at]) => at >= 14_000 && at <= 32_000)
  expect(tier2.map(([at]) => at)).toEqual([14000, 16000, 18000, 20000, 22000, 24000, 26000, 28000, 30000, 32000])
  expect(adaptive.filter(([at]) => at > 32_000).map(([at]) => at)).toEqual([40000])

  // Instant wake from deep 10s idle on protect(): full 15s 40ms small-cell hold preserved.
  const woken = simulate({ mode: 'adaptive', durationMs: 55_000, protects: [35_100] })
  expect(woken.find(([at]) => at >= 35_100)).toEqual([35_120, PADDING.small])
  const holdCells = woken.filter(([at]) => at >= 35_120 && at < 50_100)
  expect(holdCells.every(([at, size]) => at % 40 === 0 && size === PADDING.small)).toBe(true)
  expect(holdCells.length).toBeGreaterThanOrEqual(370)

  // Standby emits zero dummy cells while quiet, yet transmits immediately when real traffic arrives.
  const standby = simulate({ mode: 'adaptive', durationMs: 35_000, standbyAt: 2_000, writes: [[20_100, 100]] })
  expect(standby.filter(([at]) => at >= 2_000 && at < 20_100)).toEqual([])
  expect(standby.find(([at]) => at >= 20_100)).toEqual([20_120, PADDING.small])
  expect(standby.filter(([at]) => at >= 22_200)).toEqual([])

  // Strict mode ignores standby and step-down, preserving constant 250ms cover.
  const strict = simulate({ mode: 'strict', durationMs: 45_000, standbyAt: 2_000 })
  expect(strict.filter(([at]) => at >= 10_000).length).toBe(140)
})

it('promotes adaptive backlogs > 1021 B immediately without 1s boundary or 15s hold waits while respecting active outer cover', () => {
  const fast = new PaddingClock('host', 0, 'adaptive', false)
  // Immediate promotion on the first 40ms slot, without waiting for 1000ms, and immediate return to small cells once drained.
  expect(fast.next(240, 20_000).size).toBe(PADDING.large)
  expect(fast.next(280, 3_619).size).toBe(PADDING.large)
  expect(fast.next(320, 0).size).toBe(PADDING.small)
  // Even inside a 15s post-approval protect() window, adaptive mode does not throttle large payloads to 24.9 KiB/s.
  fast.protect(1400)
  expect(fast.next(1440, 0).size).toBe(PADDING.small)
  expect(fast.next(1520, 30_000).size).toBe(PADDING.large)
  expect(fast.next(1560, 13_619).size).toBe(PADDING.large)
  expect(fast.next(1600, 0).size).toBe(PADDING.small)

  // When outer 3s cover is active (e.g. strict mode or legacy/Workers relay), both adaptive and strict suppress 16 KiB cells for 3.5s.
  const coveredAdaptive = new PaddingClock('host', 0, 'adaptive', true)
  expect(coveredAdaptive.next(240, 50_000).size).toBe(PADDING.small)
  expect(coveredAdaptive.next(3480, 50_000).size).toBe(PADDING.small)
  expect(coveredAdaptive.next(3520, 50_000).size).toBe(PADDING.large)

  const coveredStrict = new PaddingClock('host', 0, 'strict', true)
  expect(coveredStrict.next(1000, 50_000).size).toBe(PADDING.small)
  expect(coveredStrict.next(3000, 50_000).size).toBe(PADDING.small)
  expect(coveredStrict.next(4000, 50_000).size).toBe(PADDING.large)
})
