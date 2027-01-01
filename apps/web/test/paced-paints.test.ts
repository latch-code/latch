// @vitest-environment happy-dom
import { act, createElement, memo } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveChanges } from '@latch-code/ui'
import { usePacedText } from '../src/hooks/usePacedText.ts'

/** A clock that only frames and paints move. */
let now: number
let frames: Map<number, (now: number) => void>
let cost: number
let painted: string[]
/** From the end of each paint to the start of the next. */
let pauses: number[]
let painting: number
let root: Root

/** Each new text costs `cost`, as a long list that is parsed again does. */
const Body = memo(function Body({ text }: { text: string }) {
  if (painting) pauses.push(now - painting)
  now += cost
  painting = now
  painted.push(text)
  return text
})
function Reply({ text, live }: { text: string; live: boolean }) {
  return createElement(Body, { text: usePacedText(text, live) })
}
const show = (text: string, live = true) =>
  act(async () => root.render(createElement(LiveChanges, { value: 1 }, createElement(Reply, { text, live }))))
/** An empty reply, each of whose later paints takes `ms`. */
async function start(ms: number) {
  cost = 0
  painted = []
  pauses = []
  await show('')
  cost = ms
  painted = []
  pauses = []
  painting = 0
}
/** Runs the frames of `ms`; a paint that takes longer than a frame drops the frames it covers. */
async function run(ms: number) {
  for (const end = now + ms; now < end;) {
    now = (Math.floor(now / 16) + 1) * 16
    const due = [...frames.values()]
    frames.clear()
    await act(async () => due.forEach(frame => frame(now)))
  }
}
/** A reply that gains `chars` every 50 ms for a second. */
async function grow(chars: number) {
  for (let tick = 1; tick <= 20; tick++) {
    await show('x'.repeat(tick * chars))
    await run(50)
  }
}

beforeEach(async () => {
  now = 1_000
  frames = new Map()
  cost = 0
  let id = 0
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => (frames.set(++id, frame), id))
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  root = createRoot(document.createElement('div'))
  await start(0)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('paints cheap text on every frame, and leaves three times the cost of a paint that was not', async () => {
  await grow(20)
  expect(painted.length).toBeGreaterThan(50)
  await start(20)
  await grow(20)
  expect(painted.length).toBeGreaterThan(8)
  expect(Math.min(...pauses)).toBeGreaterThanOrEqual(60)
  expect(Math.max(...pauses)).toBeLessThanOrEqual(60 + 16)
})

it('never pauses longer than 120 ms, and shows the last character in the render that ends the reply', async () => {
  await start(200)
  await grow(20)
  expect(Math.min(...pauses)).toBeGreaterThanOrEqual(120)
  expect(Math.max(...pauses)).toBeLessThanOrEqual(120 + 16)
  const before = painted.length
  await show('x'.repeat(400) + ' end')
  expect(painted).toHaveLength(before)
  await show('x'.repeat(400) + ' end', false)
  expect(painted.at(-1)).toBe('x'.repeat(400) + ' end')
  expect(frames.size).toBe(0)
})

it('keeps the pause for text that is far behind, and lets every paint only add', async () => {
  await start(30)
  await grow(1_500)
  expect(Math.min(...pauses)).toBeGreaterThanOrEqual(90)
  for (const [index, text] of painted.entries()) if (index > 0) expect(text.length).toBeGreaterThan(painted[index - 1]!.length)
  await run(400)
  expect(painted.at(-1)).toHaveLength(30_000)
  expect(frames.size).toBe(0)
})
