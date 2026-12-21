import { expect, it } from 'vitest'
import { HIDDEN_AWAY_MS, NewContentMark, RECONNECT_AWAY_MS } from '../src/core/useReadingPosition.ts'

function marker(start = 1_000) {
  let now = start
  return {
    mark: new NewContentMark(() => now),
    advance(ms: number) {
      now += ms
    },
  }
}

it('returns a candidate after an in-app surface switch or Host restart and preserves an active unread mark', () => {
  const { mark } = marker()
  expect(mark.update('s', ['a', 'b'], { ready: true }, true)).toBeNull()
  // Away on another in-app surface (Board / Agents / Settings): qualifies immediately on return.
  expect(mark.update('s', ['a', 'b', 'c', 'd'], { ready: true, surfaceAway: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
  expect(mark.update('s', ['a', 'b', 'c', 'd'], { ready: true }, true)).toEqual({ messageId: 'c', land: true })
  mark.accept('c', ['a', 'b', 'c', 'd'])
  expect(mark.messageId).toBe('c')
  // Landing put the reader in read mode: an active unread mark stays put across more rows or another brief away cycle.
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e'], { ready: true }, false)).toBeNull()
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e'], { ready: true, surfaceAway: true }, false)).toBeNull()
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e', 'f'], { ready: true }, false)).toBeNull()
  expect(mark.messageId).toBe('c')
  // Once cleared, a Host restart with newer rows qualifies immediately.
  mark.clear(['a', 'b', 'c', 'd', 'e', 'f'], true)
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e', 'f'], { ready: false, restarted: true }, true)).toBeNull()
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e', 'f', 'g'], { ready: true }, true)).toEqual({ messageId: 'g', land: true })
})

it('ignores brief tab hides and brief disconnects, and qualifies once past their thresholds without post-reconnect lag', () => {
  const { mark, advance } = marker()
  mark.update('s', ['a'], { ready: true }, true)
  // Brief hide (< HIDDEN_AWAY_MS): no candidate; seen advances quietly.
  mark.update('s', ['a'], { ready: true, hidden: true }, true)
  advance(HIDDEN_AWAY_MS - 1)
  expect(mark.update('s', ['a', 'b'], { ready: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
  // Long hide (>= HIDDEN_AWAY_MS): qualifies.
  mark.update('s', ['a', 'b'], { ready: true, hidden: true }, true)
  advance(HIDDEN_AWAY_MS)
  expect(mark.update('s', ['a', 'b', 'c'], { ready: true }, true)).toEqual({ messageId: 'c', land: true })
  mark.reject(['a', 'b', 'c'], true)
  expect(mark.messageId).toBeNull()
  // Two separate short disconnects do not accumulate into one qualifying outage.
  mark.update('s', ['a', 'b', 'c'], { ready: true, disconnected: true }, true)
  advance(RECONNECT_AWAY_MS - 200)
  expect(mark.update('s', ['a', 'b', 'c', 'd'], { ready: true }, true)).toBeNull()
  mark.update('s', ['a', 'b', 'c', 'd'], { ready: true, disconnected: true }, true)
  advance(RECONNECT_AWAY_MS - 200)
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e'], { ready: true }, true)).toBeNull()
  // A disconnect >= RECONNECT_AWAY_MS qualifies immediately when ready again (zero Grace exit delay).
  mark.update('s', ['a', 'b', 'c', 'd', 'e'], { ready: true, disconnected: true }, true)
  advance(RECONNECT_AWAY_MS)
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e', 'f'], { ready: true }, true)).toEqual({ messageId: 'f', land: true })
})

it('preserves a qualifying disconnect that happened while the tab was hidden', () => {
  const { mark, advance } = marker()
  mark.update('s', ['a'], { ready: true }, true)
  mark.update('s', ['a'], { ready: true, hidden: true }, true)
  advance(500)
  mark.update('s', ['a'], { ready: true, hidden: true, disconnected: true }, true)
  advance(RECONNECT_AWAY_MS)
  // Connection recovers while tab is still hidden briefly (< HIDDEN_AWAY_MS total).
  mark.update('s', ['a', 'b'], { ready: true, hidden: true, disconnected: false }, true)
  advance(500)
  expect(mark.update('s', ['a', 'b'], { ready: true }, true)).toEqual({ messageId: 'b', land: true })
})

it('rejecting an in-viewport candidate advances seen and leaves no latent armed mark', () => {
  const { mark } = marker()
  mark.update('s', ['a', 'b'], { ready: true }, true)
  mark.update('s', ['a', 'b'], { ready: true, surfaceAway: true }, true)
  expect(mark.update('s', ['a', 'b', 'c'], { ready: true }, true)).toEqual({ messageId: 'c', land: true })
  // Caller determined `c` fits cleanly in the viewport and rejected it.
  mark.reject(['a', 'b', 'c'], true)
  expect(mark.messageId).toBeNull()
  // Later rows arriving while the reader is watching never trigger a delayed mark.
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e'], { ready: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})

it('keeps a reader who was not following where they are, and marks nothing when nothing came', () => {
  const { mark } = marker()
  mark.update('s', ['a', 'b'], { ready: true }, true)
  mark.update('s', ['a', 'b'], { ready: true, surfaceAway: true }, false)
  expect(mark.update('s', ['a', 'b', 'c'], { ready: true }, false)).toEqual({ messageId: 'c', land: false })
  mark.accept('c', ['a', 'b', 'c'])
  mark.clear(['a', 'b', 'c'], true)
  mark.update('s', ['a', 'b', 'c'], { ready: true, surfaceAway: true }, true)
  expect(mark.update('s', ['a', 'b', 'c'], { ready: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})

it('marks a session opened again across cached loading, per session, and nothing when the row last seen is gone', () => {
  const { mark } = marker()
  mark.update('one', ['a'], { ready: true }, true)
  mark.update('two', ['x'], { ready: true }, true)
  // Returning to `one` first renders its cached detail (`ready: false`), then its live detail (`ready: true`).
  expect(mark.update('one', ['a'], { ready: false }, true)).toBeNull()
  expect(mark.update('one', ['a', 'b'], { ready: true }, true)).toEqual({ messageId: 'b', land: true })
  mark.accept('b', ['a', 'b'])
  // Another session's mark does not follow the reader there.
  expect(mark.update('two', ['x'], { ready: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
  // The record was read anew without the row last seen: nothing can be told.
  mark.update('two', ['x'], { ready: true, surfaceAway: true }, true)
  expect(mark.update('two', ['y', 'z'], { ready: true }, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})
