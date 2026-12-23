// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { Sidebar } from '../src/components/Sidebar.tsx'
import { useMinuteClock } from '../src/core/hostClock.ts'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'
import { clearPersonEdits, forgetPersonEdit, notePersonEdit, usePersonEditAt } from '../src/preview/personEdits.ts'
import { FileTypeIcon, preloadFileTypeIcons } from '../src/components/FileTypeIcon.tsx'
import { TurnHeights } from '../src/components/transcriptWindow.ts'
import { HighlightScheduler } from '../src/preview/highlightScheduler.ts'

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  if (!window.matchMedia) {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
  }
})

afterEach(() => {
  vi.useRealTimers()
  clearPersonEdits()
})

function makeSnapshot(): AppSnapshot {
  const now = '2026-12-20T10:00:00.000Z'
  const task: TaskSummary = {
    id: 't_sidebar_memo',
    harnessId: 'claude',
    title: 'Perf audit',
    status: 'idle',
    updatedAt: now,
  }
  return {
    host: { hostId: 'h_local', hostname: 'dev-mac', port: 4317, protocolVersion: 1 },
    hostName: 'dev-mac',
    device: { id: 'd_local', name: 'This Mac', scopes: ['view', 'interact', 'configure', 'admin'] },
    tasks: [task],
    approvals: [],
    catalog: {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude',
          available: true,
          models: [],
          capabilities: { display: { label: 'Claude', mark: 'claude' } },
        },
      ],
      workspaces: [],
      providers: [],
      features: {},
    },
  } as unknown as AppSnapshot
}

describe('Sidebar memoization and minute-clock isolation', () => {
  it('skips Sidebar re-renders when parent state ticks with stable props', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const snapshot = makeSnapshot()
    const cancelling = new Set<string>()
    const isUnread = vi.fn(() => false)
    const sessionMenu = vi.fn(() => [])
    const noop = () => {}
    let bumpParent: (() => void) | undefined

    function Host() {
      const [tick, setTick] = useState(0)
      bumpParent = () => setTick(value => value + 1)
      return createElement(
        'div',
        { 'data-parent-tick': String(tick) },
        createElement(Sidebar, {
          snapshot,
          selectedId: null,
          isUnread,
          cancelling,
          filter: 'all',
          onFilter: noop,
          onSelect: noop,
          onNew: noop,
          onSearch: noop,
          onSettings: noop,
          hostProblem: null,
          drawer: false,
          onClose: noop,
          connection: 'connected',
          onRefresh: noop,
          sessionMenu,
        }),
      )
    }

    try {
      await act(async () => {
        root.render(createElement(Host))
      })
      const initialUnreadCalls = isUnread.mock.calls.length
      expect(initialUnreadCalls).toBeGreaterThan(0)

      // Simulate 5 rapid streaming/toast/composer parent state updates.
      for (let i = 0; i < 5; i++) {
        await act(async () => {
          bumpParent?.()
        })
      }
      expect(container.firstElementChild?.getAttribute('data-parent-tick')).toBe('5')
      // Sidebar is memoized: stable props cause zero re-renders inside Sidebar / CodeList / SessionItem.
      expect(isUnread.mock.calls.length).toBe(initialUnreadCalls)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('leaves the space that is not shown alone, until a computer takes back what it shared', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const snapshot = makeSnapshot()
    const cancelling = new Set<string>()
    const noop = () => {}
    const draw = (space: 'code' | 'agents', chats: string, generation: number) =>
      act(async () => {
        root.render(
          createElement(Sidebar, {
            snapshot,
            selectedId: null,
            isUnread: () => false,
            cancelling,
            filter: 'all',
            onFilter: noop,
            onSelect: noop,
            onNew: noop,
            onSearch: noop,
            onSettings: noop,
            hostProblem: null,
            drawer: false,
            onClose: noop,
            connection: 'connected',
            onRefresh: noop,
            sessionMenu: () => [],
            spaces: { space, onSpace: noop, waits: { code: false, agents: false } },
            agents: { primary: null, list: createElement('p', { className: 'chats' }, chats) },
            computersView: { computers: [{ hostId: 'h_other', name: 'B', local: false, state: 'online', generation }] },
          }),
        )
      })
    const chats = () => container.querySelector('.chats')?.textContent

    try {
      await draw('agents', '两个群聊', 1)
      expect(chats()).toBe('两个群聊')
      await draw('code', '两个群聊', 1)
      // Its work goes on; the hidden list waits for the next visit.
      await draw('code', '两个群聊，一条新消息', 1)
      expect(chats()).toBe('两个群聊')
      await draw('code', '没有群聊', 2)
      expect(chats()).toBe('没有群聊')
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('updates useMinuteClock subscribers on minute rollover without re-rendering an unsubscribed parent', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T10:00:59.000Z'))
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    let parentRenders = 0
    let leafRenders = 0

    function Leaf() {
      leafRenders++
      const now = useMinuteClock()
      return createElement('span', { 'data-minute': String(now) })
    }
    function Parent() {
      parentRenders++
      return createElement('div', null, createElement(Leaf))
    }

    try {
      await act(async () => {
        root.render(createElement(Parent))
      })
      const leafBeforeTick = leafRenders
      expect(parentRenders).toBe(1)
      expect(leafBeforeTick).toBeGreaterThanOrEqual(1)

      await act(async () => {
        vi.advanceTimersByTime(1500)
      })
      expect(leafRenders).toBeGreaterThan(leafBeforeTick)
      expect(parentRenders).toBe(1)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})

describe('authority cache lifecycle and lazy FileTypeIcon', () => {
  it('caps personEdits at 256 entries, supports forgetPersonEdit, and clears on authority switch', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    let readOldest: number | undefined
    let readNewest: number | undefined

    function Probe() {
      readOldest = usePersonEditAt('s0')
      readNewest = usePersonEditAt('s260')
      return null
    }

    try {
      bindAllAuthorities('host-a:dev-1')
      for (let i = 0; i <= 260; i++) notePersonEdit(`s${i}`, 1000 + i)
      await act(async () => {
        root.render(createElement(Probe))
      })
      // LRU cap (256) evicted s0..s4 while keeping s260.
      expect(readOldest).toBeUndefined()
      expect(readNewest).toBe(1260)

      await act(async () => {
        forgetPersonEdit('s260')
      })
      expect(readNewest).toBeUndefined()

      // Authority switch clears all remaining entries via authorityRegistry.
      await act(async () => {
        notePersonEdit('s260', 2000)
      })
      await act(async () => {
        bindAllAuthorities('host-b:dev-2')
      })
      expect(readNewest).toBeUndefined()
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  it('supports explicit clear on TurnHeights and HighlightScheduler caches', () => {
    const heights = new TurnHeights()
    heights.measure('s1', 'k1', 420, 400)
    expect(heights.height('s1', 'k1')).toBe(420)
    heights.clear()
    expect(heights.height('s1', 'k1')).not.toBe(420)

    const scheduler = new HighlightScheduler({
      createWorker: () => ({
        postMessage() {},
        terminate() {},
        onmessage: null,
        onerror: null,
      }),
    })
    expect(() => scheduler.clearCache()).not.toThrow()
  })

  it('renders a fallback FileTypeIcon synchronously and upgrades after dynamic icon catalog loads', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(createElement(FileTypeIcon, { path: 'src/index.ts' }))
      })
      // Fallback or hydrated icon renders an SVG immediately with zero layout shift.
      expect(container.querySelector('svg')).not.toBeNull()
      await act(async () => {
        await preloadFileTypeIcons()
      })
      expect(container.querySelector('svg use')?.getAttribute('href')).toContain('#typescript')
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
