// @vitest-environment happy-dom
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { useListMotion } from '../src/hooks/useListMotion.ts'
import { TimeLabel } from '../src/components/MessageRow.tsx'
import { Sidebar } from '../src/components/Sidebar.tsx'
import { ProjectGroupHeading } from '../src/components/ProjectNavigation.tsx'
import { NeedsYouContext, ProjectTreeContext } from '../src/components/projectTree.ts'
import { PhoneSessionList } from '../src/components/PhoneSessionList.tsx'
import { useMinuteClock } from '../src/core/hostClock.ts'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'
import { clearPersonEdits, forgetPersonEdit, notePersonEdit, usePersonEditAt } from '../src/preview/personEdits.ts'
import { materialSprite } from '../src/components/fileTypeIcons.ts'
import { FileTypeIcon, preloadFileTypeIcons } from '../src/components/FileTypeIcon.tsx'
import { TurnHeights } from '../src/components/transcriptWindow.ts'
import { HighlightScheduler } from '../src/preview/highlightScheduler.ts'
import { needsYouOf } from '../src/needsYouList.ts'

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
  it('measures a new project list only after layout, then moves rows from that position', () => {
    const media = window.matchMedia
    const original = globalThis.ResizeObserver
    let allowed = true
    vi.stubGlobal('matchMedia', () => ({ matches: allowed }))
    const observers = new Set<() => void>()
    class Layout {
      private readonly ready: () => void
      constructor(ready: () => void) {
        this.ready = ready
      }
      observe() {
        observers.add(this.ready)
      }
      disconnect() {
        observers.delete(this.ready)
      }
    }
    vi.stubGlobal('ResizeObserver', Layout)
    const container = document.createElement('div')
    const root = createRoot(document.createElement('div'))
    const row = document.createElement('div')
    row.dataset.flipId = 'project'
    container.append(row)
    document.body.append(container)
    const ref = { current: container }
    let y = 24
    const bounds = vi.fn(() => new DOMRect(0, y, 160, 30))
    row.getBoundingClientRect = bounds
    const slide = vi.fn()
    Object.assign(row, { animate: slide })
    function Read({ context, signature }: { context: string; signature: string }) {
      useListMotion(ref, context, signature)
      return null
    }
    const render = (context: string, signature: string) => act(() => root.render(createElement(Read, { context, signature })))
    try {
      render('a', '1')
      expect(bounds).not.toHaveBeenCalled()
      expect(observers.size).toBe(1)
      for (const callback of observers) callback()
      expect(observers.size).toBe(0)
      expect(bounds).toHaveBeenCalledTimes(1)
      y = 54
      render('a', '2')
      expect(slide).toHaveBeenCalledWith([{ transform: 'translateY(-30px)' }, { transform: 'none' }], expect.anything())
      render('b', '2')
      expect(observers.size).toBe(1)
      allowed = false
      render('b', '3')
      expect(observers.size).toBe(0)
      expect(bounds).toHaveBeenCalledTimes(2)
      expect(slide).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.stubGlobal('matchMedia', media)
      vi.stubGlobal('ResizeObserver', original)
    }
  })

  it('keeps unchanged phone project rows still while updating selection, reviews and actions', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const snapshot = makeSnapshot()
    const first = snapshot.tasks[0]
    const read = vi.fn(() => 'Unaffected')
    const other = { ...first, id: 'second' }
    Object.defineProperty(other, 'title', { get: read })
    const list = { ...snapshot, tasks: [first, other] }
    const noop = () => {}
    const onSelect = vi.fn()
    const render = (selectedId: string | null, review?: () => void) =>
      act(async () => {
        root.render(
          createElement(PhoneSessionList, {
            snapshot: list,
            selectedId,
            isUnread: () => false,
            cancelling: new Set<string>(),
            filter: 'all',
            onFilter: noop,
            onSelect,
            onNew: noop,
            search: '',
            searching: false,
            searchRef: { current: null },
            onSearch: noop,
            onSearching: noop,
            sessionMenu: () => [],
            connection: 'connected',
            reviews: new Map(review ? [[first.id, 'Inspect']] : []),
            onReview: review ?? noop,
          }),
        )
      })
    try {
      await render(null)
      expect(read).toHaveBeenCalled()
      read.mockClear()
      const inspect = vi.fn()
      await render(first.id, inspect)
      expect(container.querySelector('.phone-row[aria-current="page"]')?.textContent).toContain(first.title)
      const button = container.querySelector<HTMLButtonElement>('[data-review-task]')!
      button.click()
      expect(inspect).toHaveBeenCalledWith(first.id)
      const updated = vi.fn()
      await render(null, updated)
      button.click()
      expect(updated).toHaveBeenCalledWith(first.id)
      expect(read).not.toHaveBeenCalled()
      container.querySelector<HTMLButtonElement>('[data-task-id="second"]')!.click()
      expect(onSelect).toHaveBeenCalledWith(other.id)
      await render(other.id)
      expect(read).toHaveBeenCalled()
      expect(container.querySelector('.phone-row[aria-current="page"]')?.textContent).toContain('Unaffected')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('keeps sibling project rows still during a stream and refreshes their read markers and catalog', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const base = makeSnapshot()
    const workspaces = ['first', 'second'].map(id => ({ id, name: id, path: '/' + id }))
    const catalog = { ...base.catalog!, workspaces }
    const first: TaskSummary = { ...base.tasks[0]!, mode: 'agent', workspaceId: 'first' }
    const other = { ...first, id: 'second', workspaceId: 'second', title: 'Unaffected' }
    const read = vi.fn(() => first.harnessId)
    Object.defineProperty(other, 'harnessId', { get: read })
    const noop = () => {}
    const onSelect = vi.fn()
    const sessionMenu = () => []
    const cancelling = new Set<string>()
    const render = (task: TaskSummary, unread: boolean, projects = catalog) =>
      act(async () => {
        root.render(
          createElement(Sidebar, {
            projectTree: true,
            snapshot: { ...base, tasks: [task, other], catalog: projects },
            selectedId: task.id,
            isUnread: row => row.id === other.id && unread,
            cancelling,
            filter: 'all',
            onFilter: noop,
            onSelect,
            onNew: noop,
            onSearch: noop,
            hostProblem: null,
            drawer: false,
            onClose: noop,
            connection: 'connected',
            onRefresh: noop,
            sessionMenu,
          }),
        )
      })
    const sibling = '[data-shelf="project:second"]'
    try {
      await render(first, false)
      expect(container.querySelector(sibling)?.textContent).toContain('Unaffected')
      expect(read).toHaveBeenCalled()
      read.mockClear()
      const update = { ...first, updatedAt: '2026-12-20T10:00:01.000Z', title: 'Streaming' }
      await render(update, false)
      expect(container.querySelector('[data-shelf="project:first"]')?.textContent).toContain('Streaming')
      expect(read).not.toHaveBeenCalled()
      await render(update, true)
      expect(container.querySelector(sibling + ' .is-unread')?.textContent).toContain('Unaffected')
      await render(update, false, { ...catalog, workspaces: [workspaces[0]!, { ...workspaces[1]!, name: 'Renamed' }] })
      expect(container.querySelector(sibling + ' .is-unread')).toBeNull()
      expect(container.querySelector(sibling)?.textContent).toContain('Renamed')
      container.querySelector<HTMLButtonElement>(sibling + ' [data-task-id="second"]')!.click()
      expect(onSelect).toHaveBeenCalledWith(other.id)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('keeps unrelated project names and actions stable when a sibling gets work, then updates the correct badge and destination', () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const name = vi.fn(() => 'editor')
    const project = {
      id: 'editor',
      path: '/work/editor',
      get name() {
        return name()
      },
    }
    const open = vi.fn()
    const room = vi.fn()
    const onFold = vi.fn()
    const draw = (id: string, attention: number, show = open) => {
      const row = { attention, failed: 0, running: 1, work: [], rooms: [] }
      const tasks = Array.from({ length: attention }, (_, at): TaskSummary => ({
        id: 'wait-' + at,
        title: 'Waiting',
        harnessId: 'claude',
        workspaceId: id,
        status: 'waiting-approval',
        updatedAt: '2026-12-20T10:00:00.000Z',
        board: { card: true, group: 'attention', reason: 'approval' },
      }))
      const all = needsYouOf([], { ...makeSnapshot(), tasks })
      act(() =>
        root.render(
          createElement(
            NeedsYouContext.Provider,
            { value: { all, here: all } },
            createElement(
              ProjectTreeContext.Provider,
              {
                value: { open: show, room, settings: false, children: new Map([[id, row]]), grouped: new Set<string>() },
              },
              createElement(ProjectGroupHeading, { project, onFold }),
            ),
          ),
        ),
      )
    }
    try {
      draw('other', 0)
      expect(name).toHaveBeenCalled()
      name.mockClear()
      draw('other', 1)
      expect(name).not.toHaveBeenCalled()
      expect(host.querySelector('.project-attention')).toBeNull()
      draw('editor', 2)
      expect(host.querySelector('.project-attention')?.textContent).toBe('2')
      const switched = vi.fn()
      draw('editor', 2, switched)
      act(() => host.querySelector<HTMLButtonElement>('.project-open')!.click())
      expect(switched).toHaveBeenCalledWith('editor')
      expect(open).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })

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
            spaces: { space, onSpace: noop, waits: { code: false, agents: false }, unread: 0 },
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

  it.each(['desktop', 'phone'])('updates just the %s time labels when the minute and local day change', async surface => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 23, 58, 59))
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const snapshot = makeSnapshot()
    const at = new Date(2026, 11, 31, 23, 58, 45)
    const task = { ...snapshot.tasks[0], updatedAt: at.toISOString() }
    const read = vi.fn(() => 'Stable title')
    Object.defineProperty(task, 'title', { get: read })
    const noop = vi.fn()
    const tip = vi.fn((time: number) => String(new Date(time).getFullYear()))
    const common = {
      snapshot: { ...snapshot, tasks: [task] },
      selectedId: null,
      isUnread: () => false,
      cancelling: new Set<string>(),
      filter: 'all' as const,
      onFilter: noop,
      onSelect: noop,
      onNew: noop,
      onSearch: noop,
      connection: 'connected' as const,
      sessionMenu: () => [],
    }
    const row = () => container.querySelector('[data-task-id]')?.textContent
    try {
      await act(async () =>
        root.render(
          createElement(
            'section',
            null,
            surface === 'desktop'
              ? createElement(Sidebar, { ...common, onSettings: noop, hostProblem: null, drawer: false, onClose: noop, onRefresh: noop })
              : createElement(PhoneSessionList, {
                  ...common,
                  search: '',
                  searching: false,
                  searchRef: { current: null },
                  onSearching: noop,
                }),
            createElement('div', { id: 'sent-time' }, createElement(TimeLabel, { at: at.getTime(), tip })),
          ),
        ),
      )
      expect(row()).toContain('刚刚')
      expect(container.querySelector('#sent-time time')?.textContent).toBe('23:58')
      read.mockClear()
      tip.mockClear()
      await act(async () => {
        vi.advanceTimersByTime(1500)
      })
      expect(row()).toContain('刚刚')
      expect(read).not.toHaveBeenCalled()
      expect(tip).not.toHaveBeenCalled()
      await act(async () => {
        vi.advanceTimersByTime(60_000)
      })
      expect(row()).toContain('1 分钟')
      expect(container.querySelector('#sent-time time')?.textContent).toContain('昨天')
      expect(tip).toHaveLastReturnedWith('2027')
      expect(read).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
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
    const warm = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<svg/>'))
    try {
      await act(async () => {
        root.render(createElement(FileTypeIcon, { path: 'src/index.ts' }))
      })
      // Fallback or hydrated icon renders an SVG immediately with zero layout shift.
      expect(container.querySelector('svg')).not.toBeNull()
      await act(async () => {
        await preloadFileTypeIcons()
      })
      expect(warm).toHaveBeenCalledWith(materialSprite, { credentials: 'same-origin' })
      expect(container.querySelector('svg use')?.getAttribute('href')).toContain('#typescript')
    } finally {
      warm.mockRestore()
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
