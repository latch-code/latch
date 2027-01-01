// @vitest-environment happy-dom
import { act, createElement, useCallback, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { AgentRoomMessage } from '@latch-code/protocol'
import { planRoomFolds, roomRows, type RoomFold } from '../src/agents/rooms/roomFold.ts'
import { groupRoomTimeline } from '../src/agents/rooms/roomsModel.ts'
import { useRoomFoldReading } from '../src/agents/rooms/useRoomFoldReading.tsx'

const VIEW = 400
const FOLD = 40
const HEAD = 100
let scroller: HTMLElement
let scrollTop = 0
/** What moved: how far from its new place a row began, or `in` for one that came. */
let moved: Record<string, number | 'in'> = {}

/** Rows stacked by their own height, in a page `VIEW` high that starts `HEAD` below the window's top. */
const heightOf = (row: Element) => Number((row as HTMLElement).dataset.height)
const contentHeight = () => [...(scroller?.firstElementChild?.children ?? [])].reduce((sum, row) => sum + heightOf(row), 0)

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    let top = HEAD
    let height = VIEW
    if (this.dataset.height) {
      height = heightOf(this)
      top -= Math.min(scrollTop, Math.max(0, contentHeight() - VIEW))
      for (let row = this.previousElementSibling; row; row = row.previousElementSibling) top += heightOf(row)
    }
    return { left: 0, top, height, bottom: top + height } as DOMRect
  })
  HTMLElement.prototype.animate = function (this: HTMLElement, frames) {
    const { transform, opacity } = (frames as Keyframe[])[0]!
    const key = this.dataset.roomMessageId ?? this.dataset.roomRow!
    moved[key] = opacity === undefined ? Number(/^translate\(0px, (.+)px\)$/u.exec(String(transform))![1]) : 'in'
    return {} as Animation
  }
})
afterAll(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, second)).toISOString()
const person = (id: string, second: number): AgentRoomMessage => ({
  id,
  at: at(second),
  author: { kind: 'person', deviceId: 'dev' },
  text: id,
})
const member = (id: string, agentId: string, trigger: string, relayDepth: number, second: number): AgentRoomMessage => ({
  id,
  at: at(second),
  author: { kind: 'agent', agentId, harnessId: 'h', sessionId: agentId },
  text: id,
  status: 'completed',
  triggerMessageId: trigger,
  relayDepth,
})
const running = (message: AgentRoomMessage): AgentRoomMessage => ({ ...message, status: 'running', text: '' })

const heights: Record<string, number> = { p1: 60, a1: 300, b1: 300, c1: 200, p2: 60, d1: 500, e1: 200, old: 250 }
let root: Root
let follow: { current: boolean }
let away: boolean
let toggle: (fold: RoomFold, open: boolean) => void
let show: (messages: AgentRoomMessage[]) => Promise<void>

function Page({ first }: { first: AgentRoomMessage[] }) {
  const [messages, setMessages] = useState(first)
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  const plan = planRoomFolds(messages)
  const { rows, leftOut } = roomRows(groupRoomTimeline(messages), plan, opened)
  const page = useRef<HTMLDivElement | null>(null)
  const attach = useCallback((node: HTMLDivElement | null) => {
    page.current = node
    if (!node) return
    scroller = node
    Object.defineProperty(node, 'clientHeight', { configurable: true, value: VIEW })
    Object.defineProperty(node, 'scrollHeight', { configurable: true, get: contentHeight })
    // As a browser does, shorter content brings the page back to its new end.
    Object.defineProperty(node, 'scrollTop', { configurable: true, get: () => Math.min(scrollTop, Math.max(0, contentHeight() - VIEW)) })
  }, [])
  const stream = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  follow = following
  const { place, press } = useRoomFoldReading(
    {
      scroller: page,
      stream,
      following,
      moving: () => false,
      scrollTo: (_page, top) => (scrollTop = Math.max(0, Math.min(top, contentHeight() - VIEW))),
      onFollow: now => {
        following.current = now
        away = !now
      },
      onKept: () => {},
    },
    { roomId: 'room', plan, opened, leftOut },
  )
  show = next => act(async () => setMessages(next)).then(resized)
  toggle = (fold, open) => {
    press(fold, open)
    setOpened(new Set(open ? fold.messages : []))
  }
  return createElement(
    'div',
    { ref: attach },
    createElement(
      'div',
      { ref: stream },
      rows.map(row =>
        row.kind === 'fold'
          ? createElement('button', {
              key: row.key,
              'data-room-row': row.key,
              'data-height': FOLD,
              onClick: () => toggle(row.fold, !row.open),
            })
          : createElement('div', { key: row.key, 'data-room-message-id': row.key, 'data-height': heights[row.key] }),
      ),
    ),
    place,
  )
}

const mount = (messages: AgentRoomMessage[]) => act(async () => root.render(createElement(Page, { first: messages })))
const row = (key: string) => scroller.querySelector<HTMLElement>(`[data-room-message-id="${key}"], [data-room-row="${key}"]`)
/** Where a row stands in the page, from its top edge. */
const place = (key: string) => row(key)!.getBoundingClientRect().top - HEAD
const readAt = (top: number) => {
  scrollTop = top
  follow.current = false
}
/** The room's ResizeObserver, which takes a follower to the end after each change and before the paint. */
const resized = () => {
  if (follow.current) scrollTop = Math.max(0, contentHeight() - VIEW)
}
const press = (key: string) => act(async () => row(key)!.click()).then(resized)
const atEnd = () => scrollTop === contentHeight() - VIEW

beforeEach(() => {
  scrollTop = 0
  away = false
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

const steps = [person('p1', 0), member('a1', 'a', 'p1', 0, 1), member('b1', 'b', 'a1', 1, 2)]
const done = [...steps, member('c1', 'c', 'b1', 2, 3)]
const next = [person('p2', 4), member('d1', 'd', 'p2', 0, 5)]

it('keeps the pressed row in its place, and stops following when that opens a round above the end', async () => {
  await mount([...done, ...next])
  scrollTop = contentHeight() - VIEW
  // The row is in sight for a reader who has not left the end by more than a little.
  readAt(20)
  follow.current = true
  expect(place('fold:p1')).toBe(40)
  await press('fold:p1')
  expect(row('a1')).not.toBeNull()
  expect(place('fold:p1')).toBe(40)
  expect(follow.current).toBe(false)
  expect(away).toBe(true)
  await press('fold:p1')
  expect(row('a1')).toBeNull()
  expect(place('fold:p1')).toBe(40)
  expect(follow.current).toBe(false)
})

it('keeps following when a round is closed at the end', async () => {
  await mount(done)
  await press('fold:p1')
  scrollTop = contentHeight() - VIEW
  follow.current = true
  await press('fold:p1')
  expect(follow.current).toBe(true)
  expect(scroller.scrollTop).toBe(Math.max(0, contentHeight() - VIEW))
})

it('leaves the pressed row alone when the end is a few pixels away', async () => {
  // Opened, the round reaches 12px below the page.
  heights.a1 = 52
  heights.b1 = 60
  try {
    await mount(done)
    await press('fold:p1')
    expect(contentHeight()).toBe(VIEW + 12)
    expect(place('fold:p1')).toBe(60)
    expect(follow.current).toBe(false)
  } finally {
    heights.a1 = 300
    heights.b1 = 300
  }
})

it('follows on after a press that leaves the end of the room in sight', async () => {
  heights.a1 = 20
  heights.b1 = 20
  try {
    await mount(done)
    await press('fold:p1')
    expect(contentHeight()).toBeLessThan(VIEW)
    expect(follow.current).toBe(true)
    expect(away).toBe(false)
  } finally {
    heights.a1 = 300
    heights.b1 = 300
  }
})

it('holds the end when a round folds by itself while the reader follows it', async () => {
  await mount([...steps, running(member('c1', 'c', 'b1', 2, 3))])
  scrollTop = contentHeight() - VIEW
  await show(done)
  expect(row('b1')).toBeNull()
  expect(follow.current).toBe(true)
  expect(scroller.scrollTop).toBe(Math.max(0, contentHeight() - VIEW))

  const before = [...done, ...next, running(member('e1', 'e', 'd1', 1, 6))]
  await show(before)
  scrollTop = contentHeight() - VIEW
  await show([...before.slice(0, -1), member('e1', 'e', 'd1', 1, 6)])
  expect(row('d1')).toBeNull()
  expect(atEnd()).toBe(true)
})

it('keeps the line of a reader further up when a round folds by itself, above it or under it', async () => {
  const open = [...steps, running(member('c1', 'c', 'b1', 2, 3)), ...next]
  await mount(open)
  // `a1` is folded already. Reading the answer to the next question, with the running round above.
  expect(row('a1')).toBeNull()
  readAt(FOLD + 60 + 300 + 200 + 60 + 50)
  expect(place('d1')).toBe(-50)
  await show([...done, ...next])
  expect(row('b1')).toBeNull()
  expect(place('d1')).toBe(-50)
  expect(follow.current).toBe(false)
})

it('puts the round’s row where the row being read was, once exactly that one folds', async () => {
  const open = [...steps.slice(0, 2), running(member('b1', 'b', 'a1', 1, 2)), ...next]
  await mount(open)
  readAt(30)
  expect(place('p1')).toBe(-30)
  readAt(60 - 10)
  // The question above is still in sight by a few pixels: it is the line that stays.
  await show([...steps, ...next])
  expect(place('p1')).toBe(-50)

  readAt(60 + FOLD + 80)
  expect(place('b1')).toBe(-80)
  await show([...done, ...next])
  expect(row('b1')).toBeNull()
  // It was read past its start, so its row stands at the top of the page rather than out of sight.
  expect(place('fold:p1')).toBe(0)
})

it('keeps the line when an older page brings the start of a round that is folded', async () => {
  await mount([...done.slice(2), ...next])
  readAt(FOLD + 30)
  expect(place('c1')).toBe(-30)
  await show([person('old', -5), ...done, ...next])
  expect(row('p1')).not.toBeNull()
  expect(place('c1')).toBe(-30)
})

it('slides what a fold moves and fades in what it brings, but never the line being read', async () => {
  Object.assign(heights, { a1: 100, b1: 100, d1: 300 })
  try {
    const before = [...done, ...next, running(member('e1', 'e', 'd1', 1, 6))]
    const after = [...before.slice(0, -1), member('e1', 'e', 'd1', 1, 6)]
    await mount(before)
    scrollTop = contentHeight() - VIEW
    moved = {}
    await show(after)
    // The conclusion stays at the end, and what was above its steps comes down to it.
    expect(moved).toEqual({ 'fold:p1': -260, c1: -260, p2: -260, 'fold:p2': 'in' })

    readAt(60)
    moved = {}
    await press('fold:p1')
    expect(moved).toEqual({ a1: 'in', b1: 'in', c1: -200, p2: -200, 'fold:p2': -200, e1: -200 })
    moved = {}
    await press('fold:p1')
    expect(moved).toEqual({ c1: 200, p2: 200, 'fold:p2': 200, e1: 200 })

    // From further than a page away it does not travel, whether it was near enough to be measured or not.
    heights.b1 = 400
    await press('fold:p1')
    moved = {}
    await press('fold:p1')
    expect(moved).toEqual({ c1: 'in', p2: 'in', 'fold:p2': 'in', e1: 'in' })
  } finally {
    Object.assign(heights, { a1: 300, b1: 300, d1: 500 })
  }
})

it('moves nothing beside an approval, and only fades with less motion', async () => {
  const before = [...done, ...next, running(member('e1', 'e', 'd1', 1, 6))]
  const after = [...before.slice(0, -1), member('e1', 'e', 'd1', 1, 6)]
  await mount(before)
  scrollTop = contentHeight() - VIEW
  row('e1')!.append(Object.assign(document.createElement('div'), { id: 'card' }))
  document.querySelector('#card')!.toggleAttribute('data-secure', true)
  moved = {}
  await show(after)
  expect(row('d1')).toBeNull()
  expect(moved).toEqual({})

  document.querySelector('#card')!.remove()
  document.documentElement.dataset.motion = 'reduce'
  try {
    await show(before)
    scrollTop = contentHeight() - VIEW
    moved = {}
    await show(after)
    expect(moved).toEqual({ 'fold:p2': 'in' })
  } finally {
    delete document.documentElement.dataset.motion
  }
})
