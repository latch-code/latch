import { afterEach, expect, it, vi } from 'vitest'
import { Grace, GRACE_DELAY_MS, GRACE_MIN_MS } from '../src/core/grace.ts'

afterEach(() => {
  vi.useRealTimers()
})

function grace(initial = false) {
  vi.useFakeTimers()
  const seen: boolean[] = []
  const gate = new Grace(shown => seen.push(shown), initial)
  return { gate, seen }
}

it('never shows a problem that ends within the grace delay', () => {
  const { gate, seen } = grace()
  gate.set(true)
  vi.advanceTimersByTime(GRACE_DELAY_MS - 1)
  gate.set(false)
  vi.advanceTimersByTime(10_000)
  expect(seen).toEqual([])
  expect(gate.value).toBe(false)
})

it('shows a lasting problem after the delay and keeps it for the minimum stay', () => {
  const { gate, seen } = grace()
  gate.set(true)
  vi.advanceTimersByTime(GRACE_DELAY_MS)
  expect(seen).toEqual([true])
  // It ends right after showing: the notice stays until its minimum is over, then goes.
  vi.advanceTimersByTime(200)
  gate.set(false)
  expect(gate.value).toBe(true)
  vi.advanceTimersByTime(GRACE_MIN_MS - 201)
  expect(gate.value).toBe(true)
  vi.advanceTimersByTime(1)
  expect(seen).toEqual([true, false])
})

it('goes at once when the problem outlasted the minimum, and a problem back meanwhile keeps it', () => {
  const { gate, seen } = grace()
  gate.set(true)
  vi.advanceTimersByTime(GRACE_DELAY_MS + GRACE_MIN_MS + 500)
  gate.set(false)
  expect(seen).toEqual([true, false])
  gate.set(true)
  vi.advanceTimersByTime(GRACE_DELAY_MS)
  gate.set(false)
  vi.advanceTimersByTime(100)
  gate.set(true)
  vi.advanceTimersByTime(GRACE_MIN_MS * 2)
  expect(seen).toEqual([true, false, true])
})

it('shows an urgent problem at once', () => {
  const { gate, seen } = grace()
  gate.set(true, true)
  expect(seen).toEqual([true])
  // A problem that turns urgent while it waits shows then.
  const other = grace()
  other.gate.set(true)
  vi.advanceTimersByTime(300)
  other.gate.set(true, true)
  expect(other.seen).toEqual([true])
})

it('stops its timer when disposed', () => {
  const { gate, seen } = grace()
  gate.set(true)
  gate.dispose()
  vi.advanceTimersByTime(GRACE_DELAY_MS * 3)
  expect(seen).toEqual([])
})

it('honors a longer stream-only delayMs and anchors delay changes to when the problem started', () => {
  const { gate, seen } = grace()
  // Stream drops while Host HTTP is still healthy: waits 2.5 s rather than flashing at 1 s.
  gate.set(true, false, 2_500)
  vi.advanceTimersByTime(2_499)
  expect(seen).toEqual([])
  gate.set(false, false, 2_500)
  expect(seen).toEqual([])

  // If Host HTTP fails 400 ms after a stream drop, delayMs shortens to 1 s anchored at t = 0 (600 ms left).
  gate.set(true, false, 2_500)
  vi.advanceTimersByTime(400)
  gate.set(true, false, 1_000)
  vi.advanceTimersByTime(599)
  expect(seen).toEqual([])
  vi.advanceTimersByTime(1)
  expect(seen).toEqual([true])
})
