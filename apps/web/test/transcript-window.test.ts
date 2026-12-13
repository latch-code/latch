import { describe, expect, it } from 'vitest'
import type { Message } from '@latch-code/protocol'
import {
  ALWAYS_MOUNTED,
  ESTIMATED_TURN_HEIGHT,
  MAX_WINDOW_TURNS,
  TurnHeights,
  holdTranscriptRows,
  initialSpan,
  isMounted,
  nextSpan,
  requestTranscriptRow,
  requestedRows,
  spanAt,
  subscribeRequestedRows,
  turnIndexOf,
} from '../src/components/transcriptWindow.ts'
import type { Turn } from '../src/conversation.ts'

/** Turns of `height` pixels one under another, seen from a viewport scrolled to `scrollTop`. */
const column = (height: number, scrollTop: number) => (index: number) => ({
  top: index * height - scrollTop,
  bottom: (index + 1) * height - scrollTop,
})

describe('which turns a scroll position reaches', () => {
  it('finds the turns that cross the viewport by their boxes', () => {
    expect(spanAt(100, column(100, 1000), 0, 900)).toEqual({ start: 10, end: 19 })
    // A turn that only touches an edge is out: the first one whose bottom passes the top, up to the last that starts above the bottom.
    expect(spanAt(100, column(100, 1050), 0, 900)).toEqual({ start: 10, end: 20 })
    // Margins beyond the viewport reach further turns, clamped to the conversation.
    expect(spanAt(100, column(100, 0), -675, 1575)).toEqual({ start: 0, end: 16 })
    expect(spanAt(100, column(100, 9100), -675, 1575)).toEqual({ start: 84, end: 100 })
  })

  it('answers the nearest turn past either end, and nothing when a turn has no box', () => {
    expect(spanAt(10, column(100, 5000), 0, 900)).toEqual({ start: 9, end: 10 })
    expect(spanAt(10, column(100, -5000), 0, 900)).toEqual({ start: 0, end: 1 })
    expect(spanAt(0, column(100, 0), 0, 900)).toEqual({ start: 0, end: 0 })
    expect(spanAt(10, index => (index === 5 ? undefined : column(100, 0)(index)), 0, 900)).toBeUndefined()
  })

  it('keeps the window while it holds what must be mounted, and moves it to the wider span once it does not', () => {
    const previous = { start: 10, end: 30 }
    expect(nextSpan(previous, { start: 12, end: 25 }, { start: 8, end: 30 })).toBe(previous)
    expect(nextSpan(previous, { start: 20, end: 32 }, { start: 15, end: 40 })).toEqual({ start: 15, end: 40 })
    expect(nextSpan(undefined, { start: 20, end: 32 }, { start: 15, end: 40 })).toEqual({ start: 15, end: 40 })
  })

  it('holds at most the cap of turns, centred on what must be mounted', () => {
    const span = nextSpan(undefined, { start: 500, end: 510 }, { start: 400, end: 600 })
    expect(span.end - span.start).toBe(MAX_WINDOW_TURNS)
    expect(span.start).toBeLessThanOrEqual(500)
    expect(span.end).toBeGreaterThanOrEqual(510)
    expect(nextSpan(undefined, { start: 0, end: 200 }, { start: 0, end: 300 })).toEqual({ start: 0, end: MAX_WINDOW_TURNS })
    // A previous window grown past the cap is not kept.
    expect(nextSpan({ start: 0, end: 500 }, { start: 10, end: 20 }, { start: 5, end: 25 })).toEqual({ start: 5, end: 25 })
  })

  it('opens at the end with enough turns to fill the view and its margin, within the floor and the cap', () => {
    expect(initialSpan(1000, () => 300, 3000)).toEqual({ start: 990, end: 1000 })
    expect(initialSpan(1000, () => 2000, 3000)).toEqual({ start: 992, end: 1000 })
    expect(initialSpan(1000, () => 10, 3000)).toEqual({ start: 1000 - MAX_WINDOW_TURNS, end: 1000 })
    expect(initialSpan(3, () => 300, 3000)).toEqual({ start: 0, end: 3 })
  })

  it('always mounts the newest turns, the window, and every kept span', () => {
    const span = { start: 100, end: 120 }
    const kept = [
      { start: 5, end: 6 },
      { start: 40, end: 44 },
    ]
    expect(isMounted(999, 1000, span, kept)).toBe(true)
    expect(isMounted(1000 - ALWAYS_MOUNTED, 1000, span, kept)).toBe(true)
    expect(isMounted(1000 - ALWAYS_MOUNTED - 1, 1000, span, kept)).toBe(false)
    expect(isMounted(100, 1000, span, kept)).toBe(true)
    expect(isMounted(120, 1000, span, kept)).toBe(false)
    expect([4, 5, 6, 43, 44].map(index => isMounted(index, 1000, span, kept))).toEqual([false, true, false, true, false])
  })
})

describe('the turn that holds a message', () => {
  it('indexes prompts, replies and subagent steps at any depth', () => {
    const step = (id: string, steps: Message[] = []): Message =>
      ({
        id,
        role: 'tool',
        text: '',
        ...(steps.length ? { subagent: { steps } } : {}),
      }) as Message
    const turns: Turn[] = [
      { key: 'u0', user: { id: 'u0', role: 'user', text: 'a' }, replies: [{ id: 'a0', role: 'assistant', text: 'b' }] },
      { key: 'u1', user: { id: 'u1', role: 'user', text: 'c' }, replies: [step('tool:1', [step('tool:1.1', [step('tool:1.1.1')])])] },
    ]
    const indexOf = turnIndexOf(turns)
    expect(['u0', 'a0', 'u1', 'tool:1', 'tool:1.1', 'tool:1.1.1', 'nowhere'].map(indexOf)).toEqual([0, 0, 1, 1, 1, 1, undefined])
  })
})

describe('turn heights', () => {
  it('gives a measured turn its border box and the content box a skipped turn takes', () => {
    const heights = new TurnHeights()
    heights.measure('s', 'u1', 532, 500)
    expect(heights.height('s', 'u1')).toBe(532)
    expect(heights.measuredContent('s', 'u1')).toBe(500)
    expect(heights.content('s', 'u1', 32)).toBe(500)
    // Its padding changed since: the slot's height less the padding it has now.
    expect(heights.content('s', 'u1', 0)).toBe(532)
    expect(heights.height('other', 'u1')).toBe(ESTIMATED_TURN_HEIGHT)
    heights.measure('s', 'u1', 0)
    expect(heights.height('s', 'u1')).toBe(532)
  })

  it('estimates by the session’s mean once it has measured a few, and keeps an estimate it gave until the turn is measured', () => {
    const heights = new TurnHeights()
    heights.measure('s', 'a', 100)
    expect(heights.height('s', 'early')).toBe(ESTIMATED_TURN_HEIGHT)
    heights.measure('s', 'b', 200)
    heights.measure('s', 'c', 300)
    expect(heights.height('s', 'late')).toBe(200)
    heights.measure('s', 'd', 1000)
    // A slot already standing keeps its height: changing it would move what the reader looks at.
    expect(heights.height('s', 'early')).toBe(ESTIMATED_TURN_HEIGHT)
    expect(heights.height('s', 'late')).toBe(200)
    expect(heights.content('s', 'late', 32)).toBe(168)
    heights.measure('s', 'late', 640)
    expect(heights.height('s', 'late')).toBe(640)
    // A new measurement of the same turn replaces its share of the mean.
    heights.measure('s', 'a', 100)
    expect(heights.height('s', 'next')).toBe(Math.round((100 + 200 + 300 + 1000 + 640) / 5))
  })

  it('lets go of the least recently measured turns past its limit', () => {
    const heights = new TurnHeights(2)
    heights.measure('s', 'a', 111)
    heights.measure('s', 'b', 222)
    heights.measure('s', 'a', 112)
    heights.measure('s', 'c', 333)
    expect(heights.measuredContent('s', 'b')).toBeUndefined()
    expect(heights.height('s', 'a')).toBe(112)
    expect(heights.height('s', 'c')).toBe(333)
  })
})

describe('rows asked for by ID', () => {
  it('asks every windowed transcript, tells listeners once per new row, and keeps the newest few', () => {
    const asked: string[] = []
    let heard = 0
    const stopHolding = holdTranscriptRows(id => {
      asked.push(id)
      return id === 'far'
    })
    const stopListening = subscribeRequestedRows(() => {
      heard++
    })
    try {
      expect(requestTranscriptRow('far')).toBe(true)
      expect(requestTranscriptRow('near')).toBe(false)
      expect(requestTranscriptRow('near')).toBe(false)
      expect(asked).toEqual(['far', 'near', 'near'])
      expect(heard).toBe(2)
      for (let index = 0; index < 10; index++) requestTranscriptRow(`row-${index}`)
      expect(requestedRows()).toHaveLength(8)
      expect(requestedRows().at(-1)).toBe('row-9')
      expect(requestedRows()).not.toContain('far')
    } finally {
      stopHolding()
      stopListening()
    }
    expect(requestTranscriptRow('later')).toBe(false)
  })
})
