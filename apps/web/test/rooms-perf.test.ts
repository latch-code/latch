// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentRoomMessage } from '@latch-code/protocol'
import { currentLocale, setLocale } from '../src/core/i18n.ts'
import { cachedRawReferencedSessionIds, cachedReplyExcerpt, cachedRoomSurfaceKind } from '../src/agents/rooms/AgentRoomView.tsx'
import {
  clearRoomBlockHeights,
  ROOM_WINDOW_FROM_BLOCKS,
  useRoomBlockWindow,
  type RoomBlockWindow,
} from '../src/agents/rooms/useRoomBlockWindow.ts'

const BLOCK_HEIGHT = 120
const VIEW_HEIGHT = 480

let resized: (target: Element, height: number) => void

class FakeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    resized = (target, height) =>
      callback(
        [{ target, contentRect: { height }, borderBoxSize: [{ blockSize: height }] } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      )
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

let scroller: HTMLDivElement | null = null
let scrollTopValue = 0

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === scroller) {
      return {
        top: 0,
        bottom: VIEW_HEIGHT,
        height: VIEW_HEIGHT,
        left: 0,
        right: 600,
        width: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    }
    const indexAttr = this.getAttribute('data-block-index')
    if (indexAttr !== null) {
      const index = Number(indexAttr)
      const top = index * BLOCK_HEIGHT - scrollTopValue
      return {
        top,
        bottom: top + BLOCK_HEIGHT,
        height: BLOCK_HEIGHT,
        left: 0,
        right: 600,
        width: 600,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    }
    return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
  })
})

afterEach(() => {
  scroller?.remove()
  scroller = null
  scrollTopValue = 0
  clearRoomBlockHeights()
})

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeAgentMessage(overrides: Partial<AgentRoomMessage> = {}): AgentRoomMessage {
  return {
    id: 'msg_1',
    roomId: 'rm_1',
    createdAt: '2026-12-20T10:00:00.000Z',
    author: { kind: 'agent', agentId: 'planner', agentName: 'Planner', sessionId: 's_planner' },
    text: 'Check session @#s_alpha_1234 and @#s_beta_5678 for full context.',
    status: 'done',
    ...overrides,
  } as AgentRoomMessage
}

describe('AgentRoomView WeakMap per-message caches', () => {
  it('refreshes cached attachment-only quote excerpts when the interface language changes', () => {
    const previous = currentLocale()
    const attachment = { id: 'attachment', name: 'report.txt', kind: 'text', mime: 'text/plain', size: 1, sha256: 'a'.repeat(64) } as const
    const single = makeAgentMessage({ text: '', attachments: [attachment] })
    const multiple = makeAgentMessage({ text: '', attachments: [attachment, { ...attachment, id: 'second' }] })
    const messageWithText = makeAgentMessage({ text: '**Original text**', attachments: [attachment] })
    try {
      setLocale('zh-CN')
      expect(cachedReplyExcerpt(single)).toBe('[附件] report.txt')
      expect(cachedReplyExcerpt(multiple)).toBe('[2 个附件]')
      expect(cachedReplyExcerpt(messageWithText)).toBe('Original text')

      setLocale('en')
      expect(cachedReplyExcerpt(single)).toBe('[Attachment] report.txt')
      expect(cachedReplyExcerpt(multiple)).toBe('[2 attachments]')
      expect(cachedReplyExcerpt(messageWithText)).toBe('Original text')

      setLocale('zh-CN')
      expect(cachedReplyExcerpt(single)).toBe('[附件] report.txt')
      expect(cachedReplyExcerpt(multiple)).toBe('[2 个附件]')
    } finally {
      setLocale(previous)
    }
  })

  it('memoizes surface kind and referenced session IDs per message object identity', () => {
    const first = makeAgentMessage()
    const kindA = cachedRoomSurfaceKind(first)
    const kindB = cachedRoomSurfaceKind(first)
    expect(kindA).toBe(kindB)

    const refsA = cachedRawReferencedSessionIds(first)
    const refsB = cachedRawReferencedSessionIds(first)
    // WeakMap hit returns the exact same cached array instance without re-scanning.
    expect(refsA).toBe(refsB)
    expect(refsA).toEqual(['s_alpha_1234', 's_beta_5678'])

    // A new message object (e.g. after streaming update) computes fresh values cleanly.
    const updated = makeAgentMessage({ text: 'Now only @#s_gamma_9012 remains.' })
    const refsUpdated = cachedRawReferencedSessionIds(updated)
    expect(refsUpdated).not.toBe(refsA)
    expect(refsUpdated).toEqual(['s_gamma_9012'])
  })
})

describe('useRoomBlockWindow', () => {
  it('mounts every block directly when count <= ROOM_WINDOW_FROM_BLOCKS', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    scroller = element
    const keys = Array.from({ length: ROOM_WINDOW_FROM_BLOCKS }, (_, i) => `b${i}`)
    let latest: RoomBlockWindow | undefined

    function Harness() {
      const ref = useRef<Element | null>(element)
      ref.current = element
      latest = useRoomBlockWindow({ scroller: ref, roomId: 'rm_small', keys, keepKeys: [] })
      return null
    }
    const root = createRoot(element)
    try {
      await act(async () => {
        root.render(createElement(Harness))
      })
      expect(latest?.active).toBe(false)
      expect(latest?.mounted(0)).toBe(true)
      expect(latest?.mounted(keys.length - 1)).toBe(true)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })

  it('windows long rooms (>50 blocks), pins keepKeys, and synchronously mounts jump targets via ensureKeyMounted', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    scroller = element
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: VIEW_HEIGHT })
    Object.defineProperty(element, 'clientTop', { configurable: true, value: 0 })
    const keys = Array.from({ length: 90 }, (_, i) => `b${i}`)
    scrollTopValue = keys.length * BLOCK_HEIGHT - VIEW_HEIGHT
    let latest: RoomBlockWindow | undefined

    function Harness({ keepKeys }: { keepKeys: readonly string[] }) {
      const ref = useRef<Element | null>(element)
      ref.current = element
      const win = useRoomBlockWindow({ scroller: ref, roomId: 'rm_long', keys, keepKeys })
      latest = win
      return createElement(
        'div',
        null,
        keys.map((key, index) =>
          createElement('div', {
            key,
            'data-block-index': String(index),
            ...(win.mounted(index) ? { 'data-room-block': key } : { 'data-room-block-slot': key }),
            ref: (node: HTMLDivElement | null) => win.slotRef(key, node),
          }),
        ),
      )
    }
    const root = createRoot(element)
    try {
      await act(async () => {
        root.render(createElement(Harness, { keepKeys: ['b2'] }))
      })
      expect(latest?.active).toBe(true)
      // Newest blocks are mounted; far-away unpinned blocks are windowed out.
      expect(latest?.mounted(keys.length - 1)).toBe(true)
      expect(latest?.mounted(0)).toBe(false)
      expect(latest?.mounted(10)).toBe(false)
      // Running/anchored keepKeys remain mounted regardless of viewport position.
      expect(latest?.mounted(2)).toBe(true)

      // Jump-to-message target is synchronously mounted by ensureKeyMounted.
      let mountedNow = false
      await act(async () => {
        mountedNow = latest!.ensureKeyMounted('b10')
      })
      expect(mountedNow).toBe(true)
      expect(latest?.mounted(10)).toBe(true)
      expect(element.querySelector('[data-room-block="b10"]')).not.toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })

  it('stays on, and where it is, when the block it started with folds away', async () => {
    const element = document.createElement('div')
    document.body.append(element)
    scroller = element
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: VIEW_HEIGHT })
    const all = Array.from({ length: 120 }, (_, i) => `b${i}`)
    let latest: RoomBlockWindow | undefined
    let rendered: readonly string[] = all
    function Harness({ keys }: { keys: readonly string[] }) {
      const ref = useRef<Element | null>(element)
      ref.current = element
      const win = useRoomBlockWindow({ scroller: ref, roomId: 'rm_fold', keys, size: all.length, keepKeys: [] })
      latest = win
      rendered = keys
      return createElement(
        'div',
        null,
        keys.map((key, index) =>
          createElement('div', {
            key,
            'data-block-index': String(index),
            ...(win.mounted(index) ? { 'data-room-block': key } : { 'data-room-block-slot': key }),
            ref: (node: HTMLDivElement | null) => win.slotRef(key, node),
          }),
        ),
      )
    }
    const mounted = () => rendered.filter((_, index) => latest!.mounted(index)).slice(0, -4)
    const root = createRoot(element)
    try {
      await act(async () => root.render(createElement(Harness, { keys: all })))
      scrollTopValue = 60 * BLOCK_HEIGHT
      await act(async () => element.dispatchEvent(new Event('scroll')))
      expect(mounted()).toContain('b62')
      const first = Number(mounted()[0]!.slice(1))

      // The span's first two blocks fold into a row of their own, and the reader's blocks stay.
      const folded = [...all.slice(0, first), 'fold:p', ...all.slice(first + 2)]
      await act(async () => root.render(createElement(Harness, { keys: folded })))
      expect(mounted().slice(0, 2)).toEqual(['fold:p', `b${first + 2}`])
      expect(mounted()).toContain('b62')

      // Fewer rows than windowing starts at, in a room that has more: it stays on.
      await act(async () => root.render(createElement(Harness, { keys: all.slice(100) })))
      expect(latest?.active).toBe(true)
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('keeps the slot height until a remounted block is actually drawn', async () => {
    const element = document.createElement('div')
    const keys = Array.from({ length: 90 }, (_, i) => `b${i}`)
    let win: RoomBlockWindow
    function Harness() {
      const ref = useRef(element)
      win = useRoomBlockWindow({ scroller: ref, roomId: 'rm_skip', keys, keepKeys: [] })
      return null
    }
    const root = createRoot(element)
    const mount = () => {
      const block = document.createElement('div')
      block.setAttribute('data-room-block', 'b10')
      block.setAttribute('data-settled', '')
      block.append(document.createElement('article'))
      win.slotRef('b10', block)
      return block
    }
    try {
      await act(async () => root.render(createElement(Harness)))
      const first = mount()
      first.firstElementChild!.checkVisibility = () => true
      expect(first.style.containIntrinsicBlockSize).toBe(`auto ${win!.heightOf('b10')}px`)
      resized(first, 986.5)
      win!.slotRef('b10', null)

      const second = mount()
      expect(second.style.containIntrinsicBlockSize).toBe('auto 986.5px')
      second.firstElementChild!.checkVisibility = () => false
      resized(second, 140)
      expect(win!.heightOf('b10')).toBe(986.5)

      second.firstElementChild!.checkVisibility = () => true
      resized(second, 520)
      expect(win!.heightOf('b10')).toBe(520)
    } finally {
      await act(async () => root.unmount())
    }
  })
})
