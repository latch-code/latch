// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const { flushSyncSpy } = vi.hoisted(() => ({ flushSyncSpy: vi.fn() }))

vi.mock('react-dom', async original => {
  const actual = await original<typeof import('react-dom')>()
  return {
    ...actual,
    flushSync: <R>(fn: () => R): R => {
      flushSyncSpy()
      return actual.flushSync(fn)
    },
  }
})

import { useTranscriptWindow, type TranscriptWindow } from '../src/hooks/useTranscriptWindow.ts'

const TURN_HEIGHT = 200
const VIEW_HEIGHT = 600

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let scroller: HTMLDivElement | null = null
let scrollTopValue = 0

function createScroller(): HTMLDivElement {
  const element = document.createElement('div')
  document.body.append(element)
  scroller = element
  scrollTopValue = 0
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: VIEW_HEIGHT })
  Object.defineProperty(element, 'clientTop', { configurable: true, value: 0 })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTopValue,
    set: (next: number) => {
      scrollTopValue = Math.max(0, next)
    },
  })
  return element
}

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
    const indexAttr = this.getAttribute('data-index')
    if (indexAttr !== null) {
      const index = Number(indexAttr)
      const top = index * TURN_HEIGHT - scrollTopValue
      return {
        top,
        bottom: top + TURN_HEIGHT,
        height: TURN_HEIGHT,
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
  flushSyncSpy.mockClear()
  scroller?.remove()
  scroller = null
})

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useTranscriptWindow scroll flushSync discipline', () => {
  it('defers speculative WANT_MARGIN expansion to startTransition while keeping visible-boundary misses synchronous', async () => {
    const element = createScroller()
    const keys = Array.from({ length: 120 }, (_, index) => `t${index}`)
    let latest: TranscriptWindow | undefined
    function Harness() {
      const ref = useRef<Element | null>(element)
      ref.current = element
      const win = useTranscriptWindow({
        scroller: ref,
        sessionId: 'sync-test',
        keys,
        enabled: true,
        keepIds: [],
        indexOf: id => {
          const found = keys.indexOf(id)
          return found >= 0 ? found : undefined
        },
      })
      latest = win
      return createElement(
        'div',
        null,
        keys.map((key, index) =>
          createElement('div', {
            key,
            'data-index': String(index),
            ...(win.mounted(index) ? { 'data-turn': key } : { 'data-turn-slot': key }),
            ref: (node: HTMLDivElement | null) => (node ? win.slot(key, node) : undefined),
          }),
        ),
      )
    }
    const root: Root = createRoot(element)
    try {
      // Position at the bottom where the initial span sits (turns ~107..119).
      scrollTopValue = keys.length * TURN_HEIGHT - VIEW_HEIGHT
      await act(async () => {
        root.render(createElement(Harness))
      })
      await act(async () => {
        await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
      })
      expect(latest?.active).toBe(true)
      flushSyncSpy.mockClear()

      // Find the first mounted index in the current window.
      const initialFirstMounted = keys.findIndex((_, index) => latest!.mounted(index))
      expect(initialFirstMounted).toBeGreaterThan(20)

      // Move upward slightly: visible viewport [0, VIEW_HEIGHT] stays completely inside currently mounted turns,
      // while the offscreen NEED_MARGIN / WANT_MARGIN reaches above initialFirstMounted.
      // Because every visible turn is already mounted, compute() must NOT invoke flushSync.
      scrollTopValue = (initialFirstMounted + 2) * TURN_HEIGHT
      await act(async () => {
        element.dispatchEvent(new Event('scroll'))
      })
      expect(flushSyncSpy).toHaveBeenCalledTimes(0)
      const expandedFirstMounted = keys.findIndex((_, index) => latest!.mounted(index))
      expect(expandedFirstMounted).toBeLessThan(initialFirstMounted)

      // Now jump far upward to index 5 where the visible viewport leaves the currently mounted span.
      // Imminent blank-frame risk must trigger synchronous flushSync immediately.
      flushSyncSpy.mockClear()
      scrollTopValue = 5 * TURN_HEIGHT
      await act(async () => {
        element.dispatchEvent(new Event('scroll'))
      })
      expect(flushSyncSpy).toHaveBeenCalledTimes(1)
      expect(latest!.mounted(5)).toBe(true)
      expect(latest!.mounted(6)).toBe(true)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
})
