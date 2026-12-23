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
