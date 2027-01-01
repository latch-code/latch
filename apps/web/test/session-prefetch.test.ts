// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { emptyHistoryFacts } from '@latch-code/protocol'
import { ApiError, pageApi } from '../src/core/api.ts'
import { loadAllHistory, loadOlderHistory, useHistoryLoad } from '../src/core/sessionHistory.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { ROW_REST_MS, useRowPrefetch } from '../src/hooks/useRowPrefetch.ts'
import { useFinishedReadAhead } from '../src/shell/useFinishedReadAhead.ts'
import { OlderHistoryRow, useOlderHistory } from '../src/shell/OlderHistory.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  api.mockReset()
})

const time = '2026-12-05T00:00:00.000Z'
const summary = (id: string): TaskSummary => ({ harnessId: 'standard', id, title: id, status: 'idle', updatedAt: time })
const detail = (id: string): TaskDetail => ({
  summary: summary(id),
  messages: [{ id: `${id}-ask`, role: 'user', text: `Question ${id}` }],
  approvals: [],
  liveText: '',
  cursor: 1,
  sync: { instanceId: 'host', revision: 1 },
})
const snapshot = (): AppSnapshot => ({
  instanceId: 'host',
  host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
  demo: true,
  hostName: 'test',
  revision: 1,
  tasks: [summary('open'), summary('next'), summary('third')],
  tasksComplete: true,
  approvals: [],
  device: {
    id: 'reader',
    name: 'Reader',
    current: true,
    listener: 'loopback-tcp',
    scopes: ['view'],
    status: 'active',
    dataScope: 'all',
    renewAfter: '',
    createdAt: '',
    lastSeenAt: '',
    credentialExpiresAt: '',
    fingerprint: '',
    pairedBy: { method: 'invitation' },
  },
})

it('reads a session ahead of its opening, one at a time and never on a hidden page, and opens on what it read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const reads: Array<{ path: string; signal: AbortSignal | undefined; answer: (value: TaskDetail) => void }> = []
  api.mockImplementation((path, options) => {
    if (path === 'snapshot') return Promise.resolve(snapshot())
    if (path === 'tasks/open?history=tail') return Promise.resolve(detail('open'))
    return new Promise(resolve => {
      reads.push({ path, signal: options?.signal, answer: resolve as (value: TaskDetail) => void })
    })
  })
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('open'))
    await act(async () => handlers.onOpen())
    expect(harness.detail?.summary.id).toBe('open')

    // The open session and an unlisted one are never read ahead; a second row stops the first row's read.
    await act(async () => harness.prefetch('open'))
    await act(async () => harness.prefetch('missing'))
    expect(reads).toEqual([])
    await act(async () => harness.prefetch('third'))
    await act(async () => harness.prefetch('next'))
    expect(reads.map(read => read.path)).toEqual(['tasks/third?history=tail', 'tasks/next?history=tail'])
    expect(reads[0]!.signal?.aborted).toBe(true)
    expect(reads[1]!.signal?.aborted).toBe(false)
    // What a press asks about it waits for the read under way, and finds what is held afterwards.
    const early = harness.aheadDetail('next')
    await act(async () => reads[1]!.answer(detail('next')))
    expect((await early)?.summary.id).toBe('next')
    expect((await harness.aheadDetail('next'))?.summary.id).toBe('next')
    expect(await harness.aheadDetail('third')).toBeUndefined()

    // Opening it draws what was read at once, marked as not yet confirmed, while the selection reads it again.
    const clock = vi.spyOn(performance, 'now')
    const read = performance.now()
    await act(async () => harness.select('next'))
    expect(harness.detail?.summary.id).toBe('next')
    expect(harness.cachedDetail).toBe(true)
    // Read with its opening, and no longer so when it is opened again later.
    expect(harness.openedJustRead).toBe(true)
    await act(async () => harness.select('open'))
    expect(harness.openedJustRead).toBe(false)
    clock.mockReturnValue(read + 5000)
    await act(async () => harness.select('next'))
    expect(harness.cachedDetail).toBe(true)
    expect(harness.openedJustRead).toBe(false)
    clock.mockRestore()
    expect(reads.at(-1)?.path).toBe('tasks/next?history=tail')

    // Leaving a row stops its read; a hidden page reads nothing ahead.
    await act(async () => harness.prefetch('third'))
    const leaving = reads.at(-1)!
    await act(async () => harness.prefetch(null))
    expect(leaving.signal?.aborted).toBe(true)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const count = reads.length
    await act(async () => harness.prefetch('third'))
    expect(reads.length).toBe(count)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('starts a read once the pointer has rested on a sidebar row, stops it on leaving, and leaves touch alone', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const container = document.createElement('div')
  container.innerHTML =
    '<aside><button class="session-item-main" data-task-id="a"><span>A</span></button><button class="session-item-main" data-task-id="b">B</button></aside>'
  document.body.append(container)
  const aside = { current: container.querySelector('aside') }
  const prefetch = vi.fn()
  const root = createRoot(document.createElement('div'))
  function Probe() {
    useRowPrefetch(aside, prefetch, true)
    return null
  }
  const [a, b] = [...container.querySelectorAll('button')]
  const pointer = (type: string, target: Element, pointerType = 'mouse', relatedTarget: Element | null = null) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget }))
  try {
    await act(async () => root.render(createElement(Probe)))
    // A space switch or scroll can bring a row under a stationary pointer without moving the pointer.
    pointer('pointerover', a.querySelector('span')!)
    vi.advanceTimersByTime(ROW_REST_MS)
    expect(prefetch).not.toHaveBeenCalled()
    pointer('pointermove', a.querySelector('span')!)
    vi.advanceTimersByTime(ROW_REST_MS - 1)
    expect(prefetch).not.toHaveBeenCalled()
    // Moving within the row keeps the wait.
    pointer('pointerout', a.querySelector('span')!, 'mouse', a)
    pointer('pointerover', a)
    pointer('pointermove', a)
    vi.advanceTimersByTime(1)
    expect(prefetch).toHaveBeenLastCalledWith('a')
    pointer('pointerout', a, 'mouse', b)
    expect(prefetch).toHaveBeenLastCalledWith(null)
    // Passing over a row stops before its read begins.
    pointer('pointerover', b)
    pointer('pointermove', b)
    pointer('pointerout', b, 'mouse', null)
    vi.advanceTimersByTime(ROW_REST_MS)
    expect(prefetch.mock.calls.map(([id]) => id)).toEqual(['a', null, null])
    pointer('pointerover', b, 'touch')
    pointer('pointermove', b, 'touch')
    vi.advanceTimersByTime(ROW_REST_MS)
    expect(prefetch).toHaveBeenCalledTimes(3)

    // Desktop primary-button pointerdown prefetches immediately with zero hover delay, for both sidebar rows and My Agent rows.
    const agent = document.createElement('button')
    agent.className = 'space-agent'
    agent.dataset.prefetchTaskId = 'agent-chat-1'
    aside.current!.append(agent)
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 2, pointerType: 'mouse' }))
    expect(prefetch).toHaveBeenCalledTimes(3)
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'touch' }))
    expect(prefetch).toHaveBeenCalledTimes(3)
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    expect(prefetch).toHaveBeenLastCalledWith('b', true)
    agent.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    expect(prefetch).toHaveBeenLastCalledWith('agent-chat-1', true)
    // A press is told even after the rest has read the session: what it may ask differs.
    pointer('pointerover', a)
    pointer('pointermove', a)
    vi.advanceTimersByTime(ROW_REST_MS)
    expect(prefetch).toHaveBeenLastCalledWith('a')
    a.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    expect(prefetch).toHaveBeenLastCalledWith('a', true)

    // The row opened before still has focus: pressing another row moves it, which must not end the read just begun.
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    expect(prefetch).toHaveBeenLastCalledWith('b', true)
    a.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: b }))
    pointer('pointerout', a, 'mouse', null)
    expect(prefetch).toHaveBeenLastCalledWith('b', true)
    b.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    expect(prefetch).toHaveBeenLastCalledWith(null)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
  }
})

it('adopts the selected prefetch and lets a newer selection proceed while the previous subscription is opening', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const reads: Array<{ path: string; signal: AbortSignal | undefined; answer: (value: TaskDetail) => void }> = []
  let holdSnapshot = false
  let resolveHeldSnapshot: ((value: AppSnapshot) => void) | undefined
  api.mockImplementation((path, options) => {
    if (path === 'snapshot') {
      if (!holdSnapshot) return Promise.resolve(snapshot())
      return new Promise<AppSnapshot>(resolve => {
        resolveHeldSnapshot = resolve
      })
    }
    if (path === 'tasks/open?history=tail') return Promise.resolve(detail('open'))
    return new Promise((resolve, reject) => {
      reads.push({ path, signal: options?.signal, answer: resolve as (value: TaskDetail) => void })
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  let handlers!: EventStreamHandlers
  let open = false
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    open = false
    return {
      get open() {
        return open
      },
      close() {},
      reconnect() {},
      repair: () => false,
      suspend() {},
      deferReconnect() {},
    }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    open = true
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('open'))
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.detail?.summary.id).toBe('open')

    // Start prefetch (e.g. on pointerdown), then immediately open before the prefetch resolves.
    await act(async () => harness.prefetch('next'))
    expect(reads.map(read => read.path)).toEqual(['tasks/next?history=tail'])
    holdSnapshot = true
    const onRead = vi.fn((read: TaskDetail) => read.summary.id)
    await act(async () => harness.select('next', undefined, onRead))
    // The in-flight prefetch is adopted rather than aborted and duplicated.
    expect(reads.map(read => read.path)).toEqual(['tasks/next?history=tail'])
    expect(reads[0]!.signal?.aborted).toBe(false)

    // Resolving the adopted detail still waits for the matching snapshot before publishing.
    await act(async () => reads[0]!.answer(detail('next')))
    expect(harness.detail?.summary.id).not.toBe('next')
    // What drawing it will need can be asked for meanwhile.
    expect(onRead.mock.results.map(result => result.value)).toEqual(['next'])

    await act(async () => resolveHeldSnapshot?.(snapshot()))
    expect(harness.detail?.summary.id).toBe('next')
    expect(harness.cachedDetail).toBe(false)

    // Keep the replacement streams opening while the person advances through two more rows.
    holdSnapshot = false
    await act(async () => harness.prefetch('third'))
    await act(async () => harness.select('third', undefined, onRead))
    expect(harness.connection).toBe('connected')
    const abandoned = reads.at(-1)!
    expect(abandoned.path).toBe('tasks/third?history=tail')
    expect(abandoned.signal?.aborted).toBe(false)
    await act(async () => harness.select('open'))
    expect(abandoned.signal?.aborted).toBe(true)
    expect(onRead).toHaveBeenCalledTimes(1)
    expect(harness.detail?.summary.id).toBe('open')
    expect(harness.cachedDetail).toBe(false)
    expect(harness.connection).toBe('connected')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it.each(['answered', 'older', 'unlisted', 'restarted', 'manual', 'interrupted'] as const)(
  'keeps the read begun with a selection when its listing answers the refresh the new subscription opens with: %s',
  async outcome => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    let instanceId = 'host'
    const listing = (revision: number, ids = ['open', 'next']): AppSnapshot => ({
      ...snapshot(),
      instanceId,
      revision,
      tasks: ids.map(summary),
    })
    const read = (id: string, revision: number): TaskDetail => ({ ...detail(id), sync: { instanceId, revision } })
    const reads: Array<{ signal: AbortSignal | undefined; answer: (value: TaskDetail) => void }> = []
    let held: ((value: AppSnapshot) => void) | undefined
    let hold = false
    let listed = 1
    let listings = 0
    vi.mocked(api).mockImplementation((path, options) => {
      if (path === 'snapshot') {
        listings++
        if (!hold) return Promise.resolve(listing(listed))
        hold = false
        return new Promise<AppSnapshot>(resolve => {
          held = resolve
        })
      }
      if (path === 'tasks/open?history=tail') return Promise.resolve(read('open', listed))
      return new Promise((resolve, reject) => {
        reads.push({ signal: options?.signal, answer: resolve as (value: TaskDetail) => void })
        options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    })
    let handlers!: EventStreamHandlers
    vi.mocked(connectEventStream).mockImplementation((_url, next) => {
      handlers = next
      return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
    })
    let harness!: ReturnType<typeof useHarness>
    function App() {
      harness = useHarness(true)
      return null
    }
    const refresh = (revision: number) =>
      act(async () => handlers.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId, revision }) }))
    try {
      await act(async () => root.render(createElement(App)))
      await act(async () => handlers.onOpen())
      await act(async () => harness.select('open'))
      await act(async () => handlers.onOpen())
      expect(harness.detail?.summary.id).toBe('open')
      if (outcome === 'restarted') {
        // A refresh of the old process is on record at a revision the new process, counting from zero, is far below.
        listed = 90
        await refresh(90)
        instanceId = 'host-2'
        listed = 2
        await refresh(2)
        await act(async () => handlers.onOpen())
        expect(harness.snapshot?.instanceId).toBe('host-2')
        expect(harness.detail?.summary.id).toBe('open')
      }
      const before = listings
      const revision = listed + 4

      // The selection reads its listing and its detail together; the subscription opens before the listing answers.
      hold = true
      await act(async () => harness.select('next'))
      expect(reads.length).toBe(1)
      await act(async () => handlers.onOpen())
      await refresh(revision)
      if (outcome === 'manual') void harness.refresh()
      listed = revision
      await act(async () => held!(listing(outcome === 'older' ? revision - 1 : revision, outcome === 'unlisted' ? ['open'] : undefined)))
      if (outcome === 'older') {
        // The listing may predate what the refresh tells of: the read is given up, and made again after a newer listing.
        expect(reads[0]!.signal?.aborted).toBe(true)
        expect(reads.length).toBe(2)
        expect(listings - before).toBe(2)
        await act(async () => reads[1]!.answer(read('next', revision)))
        expect(harness.detail?.summary.id).toBe('next')
        return
      }
      expect(reads[0]!.signal?.aborted).toBe(false)
      expect(reads.length).toBe(1)
      if (outcome === 'interrupted') {
        // A later withdrawal still has priority over the stalled detail.
        await refresh(++listed)
        expect(reads[0].signal?.aborted).toBe(true)
        expect(listings - before).toBe(2)
        await act(async () => reads[1].answer(read('next', listed)))
        expect(harness.detail?.sync?.revision).toBe(listed)
        return
      }
      await act(async () => reads[0]!.answer(read('next', revision)))
      if (outcome === 'unlisted') {
        // A listing as new as the refresh, without the session: what was read under the listing before it stays unseen.
        expect(harness.detail?.summary.id).not.toBe('next')
        expect(harness.snapshot?.tasks.map(task => task.id)).toEqual(['open'])
        return
      }
      expect(harness.detail?.summary.id).toBe('next')
      expect(harness.cachedDetail).toBe(false)
      // Do not repeat both reads just for the opening refresh. A separate manual request must still be honored.
      const expected = outcome === 'manual' ? 2 : 1
      expect(listings - before).toBe(expected)
      expect(reads).toHaveLength(expected)
      if (outcome === 'manual') await act(async () => reads[1].answer(read('next', revision)))
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  },
)

it.each(['updated', 'failed', 'switched', 'revoked', 'following', 'offscreen'] as const)(
  'keeps revalidated history separate from the live tail: %s',
  async outcome => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = createRoot(document.createElement('div'))
    const first = { id: 'first', role: 'user' as const, text: 'earlier' }
    const latest = detail('open')
    const initial = { ...latest, messages: [first, ...latest.messages] }
    const tail: TaskDetail = {
      ...latest,
      history: {
        start: 1,
        total: 2,
        cursor: 'before',
        previousId: first.id,
        hasOlder: true,
        earlier: emptyHistoryFacts(),
        earlierSince: 2,
      },
      sync: { instanceId: 'host', revision: 2 },
    }
    const listing = snapshot()
    let finish!: (value: unknown) => void
    let fail!: (cause: Error) => void
    const page = new Promise<unknown>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    let signal: AbortSignal | undefined
    let requests = 0
    api.mockImplementation(async (path, options) => {
      if (path === 'snapshot') return { ...listing, device: { ...listing.device } }
      if (path === 'tasks/open/history?before=before') {
        signal = options?.signal
        requests++
        return page
      }
      if (path === 'tasks/open?history=tail') return listing.device.dataScope === 'all' ? initial : tail
      return detail('next')
    })
    vi.mocked(connectEventStream).mockImplementation(() => ({
      open: true,
      close() {},
      reconnect() {},
      repair: () => false,
      suspend() {},
      deferReconnect() {},
    }))
    let harness!: ReturnType<typeof useHarness>
    let rows!: string[]
    const following = outcome === 'following' || outcome === 'offscreen'
    const reading = {
      containerRef: { current: null },
      getReadingMessageId: () => (following ? null : first.id),
      holdAnchor: (trimming: boolean) => (trimming && following ? (outcome === 'offscreen' ? latest.messages[0]!.id : first.id) : null),
    }
    function App() {
      harness = useHarness(true)
      const { detail, snapshot } = harness
      const { refresh } = useOlderHistory(detail, reading, true, snapshot?.device.dataScope ?? '')
      rows = (refresh?.messages ?? detail?.messages ?? []).map(row => row.text)
      return null
    }
    try {
      await act(async () => root.render(createElement(App)))
      await act(async () => harness.select('open'))
      await act(async () => {
        harness.adoptDetail(tail)
      })
      const next = { ...tail, messages: [{ ...latest.messages[0]!, text: 'new tail' }], sync: { instanceId: 'host', revision: 3 } }
      await act(async () => {
        harness.adoptDetail(next)
      })
      if (outcome === 'offscreen') {
        expect(requests).toBe(0)
        expect(rows).toEqual(['new tail'])
        return
      }
      expect(requests).toBe(1)
      expect(rows).toEqual(['earlier', 'new tail'])
      expect(harness.detail?.messages).toEqual(next.messages)
      if (outcome === 'switched') await act(async () => harness.select('next'))
      if (outcome === 'revoked') {
        listing.device.dataScope = 'work'
        await act(async () => harness.refresh())
      }
      if (outcome === 'switched' || outcome === 'revoked') expect(signal?.aborted).toBe(true)
      await act(async () => {
        if (outcome === 'failed') fail(new Error('unavailable'))
        else
          finish({
            sessionId: 'open',
            messages: [{ ...first, text: 'corrected' }],
            sync: next.sync,
            history: { start: 0, total: 2, hasOlder: false, earlier: emptyHistoryFacts() },
          })
      })
      expect(rows).toEqual(
        {
          updated: ['corrected', 'new tail'],
          following: ['corrected', 'new tail'],
          failed: ['new tail'],
          switched: ['Question next'],
          revoked: ['Question open'],
        }[outcome],
      )
    } finally {
      act(() => root.unmount())
    }
  },
)

it.each(['unchanged', 'updated', 'switched'] as const)('holds a stale history cursor through its %s refresh', async outcome => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let enter!: () => void
  const entered = new Promise<void>(resolve => (enter = resolve))
  let finishListing!: (value: AppSnapshot) => void
  const listing = new Promise<AppSnapshot>(resolve => (finishListing = resolve))
  let recovering = false
  let polls = 0
  let pages = 0
  api.mockImplementation(async path => {
    if (path === 'snapshot') {
      if (recovering) {
        enter()
        return listing
      }
      return snapshot()
    }
    if (path === 'tasks/open?history=tail') {
      const revision = ++polls
      return {
        ...detail('open'),
        sync: { instanceId: 'host', revision },
        history: {
          start: 2,
          total: 3,
          hasOlder: true,
          earlier: emptyHistoryFacts(),
          cursor: outcome === 'updated' && revision > 1 ? 'new' : 'old',
        },
      }
    }
    if (path === 'tasks/open/history?before=old') {
      pages++
      recovering = true
      throw new ApiError(409, 'history-cursor-stale', 'Reload the history')
    }
    return detail('next')
  })
  vi.mocked(connectEventStream).mockImplementation(() => ({
    open: true,
    close() {},
    reconnect() {},
    repair: () => false,
    suspend() {},
    deferReconnect() {},
  }))
  let harness!: ReturnType<typeof useHarness>
  let state!: ReturnType<typeof useHistoryLoad>
  function App() {
    harness = useHarness(true)
    state = useHistoryLoad(harness.selectedId)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => harness.select('open'))
    let first!: Promise<boolean>
    await act(async () => {
      first = loadOlderHistory('open')
      await entered
    })
    expect(state.loading).toBe(true)
    expect(loadOlderHistory('open')).toBe(first)
    expect(pages).toBe(1)
    if (outcome === 'switched') await act(async () => harness.select('next'))
    await act(async () => {
      recovering = false
      finishListing(snapshot())
      expect(await first).toBe(outcome === 'updated')
    })
    expect(state.loading).toBe(false)
    expect(state.failed).toBe(outcome === 'unchanged')
    expect(harness.selectedId).toBe(outcome === 'switched' ? 'next' : 'open')
  } finally {
    finishListing(snapshot())
    await act(async () => root.unmount())
  }
})

it('publishes the in-flight first page at once when an interactive older read joins a full-history scan', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const firstGate = new Promise<void>(resolve => (releaseFirst = resolve))
  const secondGate = new Promise<void>(resolve => (releaseSecond = resolve))
  const m0 = { id: 'm0', role: 'user' as const, text: 'turn 0' }
  const m1 = { id: 'm1', role: 'user' as const, text: 'turn 1' }
  const m2 = { id: 'm2', role: 'user' as const, text: 'turn 2' }
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    if (path === 'tasks/open?history=tail') {
      return {
        ...detail('open'),
        messages: [m2],
        history: {
          start: 2,
          total: 3,
          hasOlder: true,
          cursor: 'c2',
          previousId: 'm1',
          earlier: emptyHistoryFacts(),
          earlierSince: 1,
        },
      }
    }
    if (path === 'tasks/open/history?before=c2') {
      await firstGate
      return {
        sessionId: 'open',
        messages: [m1],
        sync: { instanceId: 'host', revision: 1 },
        history: {
          start: 1,
          total: 3,
          hasOlder: true,
          cursor: 'c1',
          previousId: 'm0',
          earlier: emptyHistoryFacts(),
          earlierSince: 1,
        },
      }
    }
    if (path === 'tasks/open/history?before=c1') {
      await secondGate
      return {
        sessionId: 'open',
        messages: [m0],
        sync: { instanceId: 'host', revision: 1 },
        history: {
          start: 0,
          total: 3,
          hasOlder: false,
          earlier: emptyHistoryFacts(),
          earlierSince: 1,
        },
      }
    }
    return detail('next')
  })
  vi.mocked(connectEventStream).mockImplementation(() => ({
    open: true,
    close() {},
    reconnect() {},
    repair: () => false,
    suspend() {},
    deferReconnect() {},
  }))
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return harness.detail ? createElement(OlderHistoryRow, { detail: harness.detail }) : null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => harness.select('open'))
    let allPromise!: Promise<boolean>
    let pagePromise!: Promise<boolean>
    await act(async () => {
      allPromise = loadAllHistory('open')
      pagePromise = loadOlderHistory('open')
    })
    // Only the spinner shows while it reads; the words are for a screen reader.
    expect(container.querySelector('.older-history-status .ui-spinner')).not.toBeNull()
    expect(container.querySelector('.older-history-status .sr-only')?.textContent).toBeTruthy()
    await act(async () => {
      releaseFirst()
      await pagePromise
    })
    // Page 1 is published immediately even though Page 2 of `loadAllHistory` is still waiting.
    expect(harness.detail?.messages.map(row => row.id)).toEqual(['m1', 'm2'])
    await act(async () => {
      releaseSecond()
      expect(await allPromise).toBe(true)
    })
    expect(harness.detail?.messages.map(row => row.id)).toEqual(['m0', 'm1', 'm2'])
    expect(container.querySelector('.older-history')).toBeNull()
  } finally {
    releaseFirst()
    releaseSecond()
    await act(async () => root.unmount())
    container.remove()
  }
})

it('clears the loading state when a stale older page finds the full history already admitted', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let releasePage!: () => void
  const pageGate = new Promise<void>(resolve => (releasePage = resolve))
  const m0 = { id: 'm0', role: 'user' as const, text: 'turn 0' }
  const m1 = { id: 'm1', role: 'user' as const, text: 'turn 1' }
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    if (path === 'tasks/open?history=tail') {
      return {
        ...detail('open'),
        messages: [m1],
        history: {
          start: 1,
          total: 2,
          hasOlder: true,
          cursor: 'c1',
          previousId: 'm0',
          earlier: emptyHistoryFacts(),
          earlierSince: 1,
        },
      }
    }
    if (path === 'tasks/open/history?before=c1') {
      await pageGate
      return {
        sessionId: 'open',
        messages: [m0],
        sync: { instanceId: 'host', revision: 1 },
        history: { start: 0, total: 2, hasOlder: false, earlier: emptyHistoryFacts(), earlierSince: 1 },
      }
    }
    return detail('next')
  })
  vi.mocked(connectEventStream).mockImplementation(() => ({
    open: true,
    close() {},
    reconnect() {},
    repair: () => false,
    suspend() {},
    deferReconnect() {},
  }))
  let harness!: ReturnType<typeof useHarness>
  let state!: ReturnType<typeof useHistoryLoad>
  function App() {
    harness = useHarness(true)
    state = useHistoryLoad(harness.selectedId)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => harness.select('open'))
    let pending!: Promise<boolean>
    await act(async () => {
      pending = loadOlderHistory('open')
    })
    expect(state.loading).toBe(true)
    // While the page read at revision 1 was in flight, revision 2 rewrote row 0 and supplied the complete history.
    await act(async () => {
      harness.adoptDetail({
        ...detail('open'),
        messages: [{ ...m0, text: 'rewritten' }, m1],
        sync: { instanceId: 'host', revision: 2 },
        history: { start: 0, total: 2, hasOlder: false, earlier: emptyHistoryFacts(), earlierSince: 2 },
      })
    })
    await act(async () => {
      releasePage()
      await pending
    })
    expect(state.loading).toBe(false)
    expect(state.failed).toBe(false)
  } finally {
    releasePage()
    await act(async () => root.unmount())
  }
})

const agentBaseSnapshot = (): AppSnapshot => ({
  ...snapshot(),
  customAgents: [],
  agentChats: {},
  catalog: {
    harnesses: [],
    providers: [],
    workspaces: [],
    defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
    features: { singleAgentChat: true },
  },
})

it('adoptAgent immediately exposes a created Agent, preserves it across older in-flight listings, and defers to fresher Host listings', async () => {
  const root = createRoot(document.createElement('div'))
  const created: CustomAgent = {
    id: 'agt_created',
    name: '刚创建的助手',
    description: '测试',
    instructions: '',
    harnessId: 'standard',
    mode: 'agent',
    skills: [],
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
    revision: 1,
    createdAt: time,
    updatedAt: time,
  }
  const pendingListings: Array<(value: AppSnapshot) => void> = []
  let listingCount = 0
  api.mockImplementation(async path => {
    if (path === 'snapshot') {
      listingCount++
      if (listingCount === 1) return agentBaseSnapshot()
      return await new Promise<AppSnapshot>(resolve => pendingListings.push(resolve))
    }
    return detail('open')
  })
  vi.mocked(connectEventStream).mockImplementation(() => ({
    open: true,
    close() {},
    reconnect() {},
    repair: () => false,
    suspend() {},
    deferReconnect() {},
  }))
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    expect(harness.snapshot?.customAgents).toEqual([])

    // Start an older background listing before the Agent creation returns.
    let staleRefresh!: Promise<void>
    await act(async () => {
      staleRefresh = harness.refresh()
    })
    expect(pendingListings).toHaveLength(1)

    // Creation succeeds via HTTP 201 and adopts the Agent before the stale listing resolves.
    await act(async () => {
      harness.adoptAgent(created)
      void harness.refresh()
    })
    expect(harness.snapshot?.customAgents?.map(a => a.id)).toEqual(['agt_created'])
    expect(harness.snapshot?.agentChats?.agt_created).toEqual({ state: 'empty' })

    // Stale in-flight listing resolves WITHOUT the new Agent: adopted Agent stays visible (no 「找不到这个 Agent」 flash).
    await act(async () => {
      pendingListings.shift()!({ ...agentBaseSnapshot(), revision: 2 })
      await Promise.resolve()
    })
    expect(harness.snapshot?.customAgents?.map(a => a.id)).toEqual(['agt_created'])
    expect(pendingListings).toHaveLength(1)

    // Fresh listing started AFTER adoptAgent resolves with Host's authoritative summary.
    await act(async () => {
      pendingListings.shift()!({
        ...agentBaseSnapshot(),
        revision: 3,
        customAgents: [
          {
            id: 'agt_created',
            name: '刚创建的助手',
            description: '测试',
            harnessId: 'standard',
            mode: 'agent',
            avatar: created.avatar,
            revision: 1,
            skillCount: 0,
            memoryCount: 2,
            sessionCount: 0,
            available: true,
            canAutomate: true,
          },
        ],
        agentChats: { agt_created: { state: 'empty' } },
      })
      await staleRefresh
    })
    expect(harness.snapshot?.customAgents?.[0]?.memoryCount).toBe(2)

    // A later authoritative listing where the Agent was deleted elsewhere removes it cleanly.
    let deleteRefresh!: Promise<void>
    await act(async () => {
      deleteRefresh = harness.refresh()
    })
    await act(async () => {
      pendingListings.shift()!({ ...agentBaseSnapshot(), revision: 4, customAgents: [] })
      await deleteRefresh
    })
    expect(harness.snapshot?.customAgents).toEqual([])
  } finally {
    while (pendingListings.length) pendingListings.shift()!(agentBaseSnapshot())
    await act(async () => root.unmount())
  }
})

it('revalidates GET /snapshot with If-None-Match, reuses sub-objects on 304, and falls back when x-latch-instance mismatches', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const snapCalls: Array<{ ifNoneMatch?: string; allowNotModified?: boolean }> = []
  let mode: 'initial' | 'not-modified' | 'wrong-instance' | 'fallback' = 'initial'
  api.mockImplementation(async (path, options) => {
    if (path === 'snapshot') {
      snapCalls.push({ ifNoneMatch: options?.ifNoneMatch, allowNotModified: options?.allowNotModified })
      if (mode === 'initial') {
        options?.onMeta?.({ status: 200, headers: new Headers({ etag: '"snap-v1"' }) })
        return { ...snapshot(), revision: 1, hostTime: '2026-12-05T00:00:00.000Z' }
      }
      if (mode === 'not-modified') {
        options?.onMeta?.({
          status: 304,
          headers: new Headers({
            etag: '"snap-v1"',
            'x-latch-instance': 'host',
            'x-latch-revision': '4',
            'x-latch-host-time': '2026-12-05T00:00:30.000Z',
            'x-latch-tasks-as-of': '2026-12-05T00:00:29.000Z',
          }),
        })
        return undefined
      }
      if (mode === 'wrong-instance') {
        mode = 'fallback'
        options?.onMeta?.({
          status: 304,
          headers: new Headers({
            etag: '"snap-v1"',
            'x-latch-instance': 'host-other',
            'x-latch-revision': '5',
          }),
        })
        return undefined
      }
      options?.onMeta?.({ status: 200, headers: new Headers({ etag: '"snap-v2"' }) })
      return { ...snapshot(), instanceId: 'host-other', revision: 5, hostTime: '2026-12-05T00:01:00.000Z' }
    }
    return detail('open')
  })
  vi.mocked(connectEventStream).mockImplementation(() => ({
    open: true,
    close() {},
    reconnect() {},
    repair: () => false,
    suspend() {},
    deferReconnect() {},
  }))
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    const initialTasks = harness.snapshot?.tasks
    expect(harness.snapshot?.revision).toBe(1)
    expect(snapCalls[0]).toEqual({ ifNoneMatch: undefined, allowNotModified: undefined })

    // Healthy follow-up refresh sends If-None-Match; 304 advances revision/clocks while keeping tasks reference intact.
    mode = 'not-modified'
    await act(async () => harness.refresh())
    expect(snapCalls[1]).toEqual({ ifNoneMatch: '"snap-v1"', allowNotModified: true })
    expect(harness.snapshot?.revision).toBe(4)
    expect(harness.snapshot?.hostTime).toBe('2026-12-05T00:00:30.000Z')
    expect(harness.snapshot?.tasksAsOf).toBe('2026-12-05T00:00:29.000Z')
    expect(harness.snapshot?.tasks).toBe(initialTasks)

    // Mismatched x-latch-instance on 304 immediately falls back to an unconditional GET /snapshot.
    mode = 'wrong-instance'
    await act(async () => harness.refresh())
    expect(snapCalls[2]).toEqual({ ifNoneMatch: '"snap-v1"', allowNotModified: true })
    expect(snapCalls[3]).toEqual({ ifNoneMatch: undefined, allowNotModified: undefined })
    expect(harness.snapshot?.instanceId).toBe('host-other')
    expect(harness.snapshot?.revision).toBe(5)
  } finally {
    await act(async () => root.unmount())
  }
})

it('warms listed sessions during idle without interrupting hover prefetch, and adopts in-flight idle reads on select', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const reads: Array<{ path: string; signal: AbortSignal | undefined; answer: (value: TaskDetail) => void }> = []
  api.mockImplementation((path, options) => {
    if (path === 'snapshot') return Promise.resolve(snapshot())
    if (path === 'tasks/open?history=tail') return Promise.resolve(detail('open'))
    return new Promise((resolve, reject) => {
      reads.push({ path, signal: options?.signal, answer: resolve as (value: TaskDetail) => void })
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('open'))
    await act(async () => handlers.onOpen())
    expect(harness.hasWarmDetail('next')).toBe(false)

    // Idle warming warms a cold session into memory without touching selection.
    let warmed = false
    const warming = harness.warmAhead('next').then(ok => {
      warmed = ok
    })
    expect(reads.map(r => r.path)).toEqual(['tasks/next?history=tail'])
    await act(async () => {
      reads[0]!.answer(detail('next'))
      await warming
    })
    expect(warmed).toBe(true)
    expect(harness.hasWarmDetail('next')).toBe(true)

    // Hover prefetch takes priority: warmAhead yields immediately while hover prefetch is active.
    await act(async () => harness.prefetch('third'))
    expect(reads.map(r => r.path)).toEqual(['tasks/next?history=tail', 'tasks/third?history=tail'])
    expect(await harness.warmAhead('third')).toBe(false)
    expect(reads).toHaveLength(2)
    await act(async () => harness.prefetch(null))
    expect(reads[1]!.signal?.aborted).toBe(true)

    // Opening a session while its idle warmAhead is still in flight adopts that request instead of duplicating it.
    const idleThird = harness.warmAhead('third')
    expect(reads.map(r => r.path)).toEqual(['tasks/next?history=tail', 'tasks/third?history=tail', 'tasks/third?history=tail'])
    await act(async () => harness.select('third'))
    expect(reads).toHaveLength(3)
    expect(reads[2]!.signal?.aborted).toBe(false)
    await act(async () => {
      reads[2]!.answer(detail('third'))
      await idleThird
    })
    expect(harness.detail?.summary.id).toBe('third')
  } finally {
    await act(async () => root.unmount())
  }
})

it('reads a session ahead once each time it ends while another runs, although the list it came with is still being read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const reads: string[] = []
  let revision = 1
  let status: TaskSummary['status'] = 'running'
  api.mockImplementation(path => {
    if (path === 'snapshot') {
      const now = snapshot()
      return Promise.resolve({
        ...now,
        revision,
        tasks: now.tasks.map(task => ({ ...task, status: task.id === 'next' ? status : 'running' })),
      })
    }
    // Ahead of the listing, as the detail of an open session that runs is.
    const open = {
      ...detail('open'),
      summary: { ...summary('open'), status: 'running' as const },
      sync: { instanceId: 'host', revision: 5 },
    }
    if (path === 'tasks/open?history=tail') return new Promise(resolve => setTimeout(() => resolve(open), 200))
    reads.push(path)
    return Promise.resolve(detail('next'))
  })
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  const none: TaskSummary[] = []
  function App() {
    harness = useHarness(true)
    useFinishedReadAhead(
      harness.snapshot?.tasks ?? none,
      task => task.id !== 'open',
      id => harness.warmAhead(id, true),
    )
    return null
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    await act(async () => harness.select('open'))
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(harness.detail?.summary.id).toBe('open')
    expect(reads).toEqual([])
    // As in the page: what the sync publishes is drawn while it still reads the open session.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
    const becomes = async (next: TaskSummary['status']) => {
      status = next
      revision++
      void harness.refresh()
      for (let step = 0; step < 50; step++) {
        await new Promise<void>(done => setImmediate(done))
        await vi.advanceTimersByTimeAsync(100)
      }
      expect(harness.snapshot?.tasks.find(task => task.id === 'next')?.status).toBe(next)
    }
    await becomes('idle')
    expect(reads).toEqual(['tasks/next?history=tail'])
    expect(harness.hasWarmDetail('next')).toBe(true)
    await becomes('running')
    expect(reads).toHaveLength(1)
    await becomes('idle')
    expect(reads).toHaveLength(2)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
  }
})
