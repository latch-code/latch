// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, ChangeEvent, RunLive, TaskDetail } from '@latch-code/protocol'
import { ApiError, pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

it('reuses reads for a connection opening during recovery and probes again if a protocol repair fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const summary: TaskDetail['summary'] = { id: 'session', harnessId: 'standard', title: 'Session', status: 'idle', updatedAt: '' }
  let revision = 1
  const detail = (): TaskDetail => ({
    summary,
    liveText: '',
    cursor: revision,
    approvals: [],
    sync: { instanceId: 'host', revision },
    messages: Array.from({ length: 100 }, (_, i) => ({ id: String(i), role: 'user', text: 'turn ' + i })),
  })
  const snapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks: [summary],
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
  let blocked: Promise<void> | undefined
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    await blocked
    return detail()
  })
  let handlers!: EventStreamHandlers
  let open = false
  const repair = vi.fn(() => {
    open = false
    return true
  })
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      get open() {
        return open
      },
      close() {},
      reconnect() {},
      repair,
      suspend() {},
      deferReconnect() {},
    }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  const openingRefresh = () =>
    handlers.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId: 'host', revision }) })
  try {
    await act(async () => root.render(createElement(App)))
    // With no session selected, the opening listing alone can cover the first refresh.
    api.mockClear()
    open = true
    revision++
    await act(async () => {
      handlers.onOpen()
      openingRefresh()
    })
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot'])
    expect(harness.connection).toBe('connected')

    // A refresh newer than the snapshot already on its way still needs a second listing.
    api.mockClear()
    open = false
    await act(async () => handlers.onError())
    open = true
    await act(async () => {
      handlers.onOpen()
      revision++
      openingRefresh()
    })
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'snapshot'])
    expect(harness.snapshot?.revision).toBe(revision)
    await act(async () => harness.select('session'))
    await act(async () => handlers.onOpen())
    expect(harness.detail?.messages).toHaveLength(100)
    api.mockClear()
    open = false
    revision++
    let release!: () => void
    blocked = new Promise<void>(resolve => {
      release = resolve
    })
    await act(async () => window.dispatchEvent(new Event('online')))
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    open = true
    await act(async () => handlers.onOpen())
    await act(async () => {
      release()
    })
    expect(harness.connection).toBe('connected')
    expect(harness.detail).toEqual(detail())
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])

    // If the HTTP read finishes while disconnected, a later open must still read the changes made in the gap.
    api.mockClear()
    open = false
    await act(async () => window.dispatchEvent(new Event('online')))
    revision++
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.detail).toEqual(detail())
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      'snapshot',
      'tasks/session?history=tail',
      'snapshot',
      'tasks/session?history=tail',
    ])

    // A fast retry needs just its own read, even when a second failure arrives before it opens.
    api.mockClear()
    open = false
    await act(async () => {
      handlers.onError()
      await vi.advanceTimersByTimeAsync(50)
      handlers.onError()
      await vi.advanceTimersByTimeAsync(90)
    })
    expect(harness.connection).toBe('reconnecting')
    expect(api).not.toHaveBeenCalled()
    open = true
    revision++
    await act(async () => {
      handlers.onOpen()
      openingRefresh()
    })
    await act(async () => vi.advanceTimersByTimeAsync(150))
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    expect(harness.connection).toBe('connected')
    expect(harness.detail?.sync?.revision).toBe(revision)

    // A manual refresh queued with the opening hint still gets its own full pass.
    api.mockClear()
    open = false
    await act(async () => handlers.onError())
    revision++
    open = true
    await act(async () => {
      handlers.onOpen()
      openingRefresh()
      await harness.refresh()
    })
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      'snapshot',
      'tasks/session?history=tail',
      'snapshot',
      'tasks/session?history=tail',
    ])

    // The probe's detail is still waiting. Reopening aborts it and immediately starts the new authority check.
    api.mockClear()
    open = false
    api
      .mockImplementationOnce(async () => snapshot())
      .mockImplementationOnce(
        (_path, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          }),
      )
    await act(async () => {
      handlers.onError()
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    const probe = api.mock.calls[1]![1]?.signal
    expect(probe?.aborted).toBe(false)
    let finishNewRead!: () => void
    blocked = new Promise<void>(resolve => {
      finishNewRead = resolve
    })
    open = true
    await act(async () => handlers.onOpen())
    expect(probe?.aborted).toBe(true)
    expect(api.mock.calls.slice(2).map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    expect(harness.connection).toBe('reconnecting')
    await act(async () => finishNewRead())
    expect(harness.connection).toBe('connected')

    // A brief 200 doesn't re-arm probes for the same drop. An HTTP status change still probes right away.
    open = false
    api.mockClear()
    await act(async () => {
      handlers.onError()
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(api).not.toHaveBeenCalled()
    await act(async () => handlers.onError(401))
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    expect(harness.connection).toBe('reconnecting')
    open = true
    await act(async () => handlers.onOpen())

    // A probe queued behind a real refresh does not own that read. The opening takes over the queued work.
    api.mockClear()
    blocked = new Promise<void>(resolve => {
      release = resolve
    })
    await act(async () => {
      void harness.refresh()
    })
    const refresh = api.mock.calls[1]![1]?.signal
    open = false
    await act(async () => handlers.onError(502))
    open = true
    await act(async () => handlers.onOpen())
    expect(refresh?.aborted).toBe(false)
    expect(harness.connection).toBe('reconnecting')
    await act(async () => release())
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      'snapshot',
      'tasks/session?history=tail',
      'snapshot',
      'tasks/session?history=tail',
    ])
    expect(harness.connection).toBe('connected')

    // A planned protocol repair keeps the current view. A real failure getting its replacement still probes the Host.
    await act(async () => handlers.onEvent({ event: 'task-delta', data: 'bad-delta' }))
    expect(repair).toHaveBeenCalledOnce()
    expect(harness.connection).toBe('connected')
    api.mockClear()
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await act(async () => handlers.onError(503))
    expect(harness.connection).toBe('reconnecting')
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot'])
    expect(harness.failure).toEqual({ kind: 'unreachable' })
    revision++
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(harness.detail).toEqual(detail())
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('auto-retries after initial load failure, recovers transient sync errors while SSE stays open, and reconnects on shell resume', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const resumeCallbacks = new Set<() => void>()
  const previousShell = (window as unknown as { latchShell?: unknown }).latchShell
  ;(window as unknown as { latchShell?: unknown }).latchShell = {
    kind: 'electron',
    lifecycle: {
      get: vi.fn(),
      setLoginItem: vi.fn(),
      setKeepAwake: vi.fn(),
      restartHost: vi.fn(),
      subscribe: () => () => {},
      onResume: (callback: () => void) => {
        resumeCallbacks.add(callback)
        return () => {
          resumeCallbacks.delete(callback)
        }
      },
    },
  }
  const snapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision: 1,
    tasks: [],
    tasksComplete: true,
    approvals: [],
    device: {
      id: 'reader',
      name: 'Reader',
      current: true,
      listener: 'unix',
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
  let failNext = true
  api.mockImplementation(async () => {
    if (failNext) {
      failNext = false
      throw new TypeError('Failed to fetch')
    }
    return snapshot()
  })
  let handlers!: EventStreamHandlers
  let open = false
  const streamReconnect = vi.fn()
  let lastActivityAt = Date.now()
  const deferReconnect = vi.fn(() => {
    open = false
  })
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      get open() {
        return open
      },
      close() {},
      reconnect: streamReconnect,
      get lastActivityAt() {
        return lastActivityAt
      },
      repair: () => false,
      suspend() {},
      deferReconnect,
    }
  })
  let harness!: ReturnType<typeof useHarness>
  function App() {
    harness = useHarness(true)
    return null
  }
  try {
    // 1. Initial load fails transiently -> auto-retries after 1 s without requiring window.online.
    await act(async () => root.render(createElement(App)))
    expect(harness.snapshot).toBeNull()
    expect(harness.connection).toBe('reconnecting')
    expect(harness.failure).toEqual({ kind: 'unreachable' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(harness.snapshot).not.toBeNull()
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')

    // 2. Transient synchronize() failure while SSE stays open -> recovers after 1 s instead of sticking 30 s.
    failNext = true
    await act(async () => {
      await harness.refresh()
    })
    expect(harness.connection).toBe('reconnecting')
    expect(harness.failure).toEqual({ kind: 'sync-failed' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(harness.connection).toBe('connected')
    expect(harness.error).toBe('')

    // Manual retry preserves a responding stream and replaces one that has stopped producing heartbeats.
    failNext = true
    await act(async () => harness.refresh())
    await act(async () => harness.resync())
    expect(streamReconnect).not.toHaveBeenCalled()
    expect(harness.connection).toBe('connected')
    lastActivityAt -= 30_000
    failNext = true
    await act(async () => harness.refresh())
    expect(harness.failure).toEqual({ kind: 'unreachable' })
    await act(async () => harness.resync())
    expect(streamReconnect).toHaveBeenCalledWith({ force: true })
    lastActivityAt = Date.now()

    // A disconnected stream alone leaves the Host's reachability open, including after the HTTP probe succeeds.
    open = false
    let answer!: () => void
    api.mockImplementationOnce(() => new Promise(resolve => (answer = () => resolve(snapshot()))))
    await act(async () => handlers.onError())
    expect(harness.connection).toBe('reconnecting')
    expect(harness.failure).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(150))
    await act(async () => answer())
    expect(harness.connection).toBe('reconnecting')
    expect(harness.failure).toBeNull()
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    open = false
    failNext = true
    await act(async () => handlers.onError())
    await act(async () => vi.advanceTimersByTimeAsync(150))
    expect(harness.failure).toEqual({ kind: 'unreachable' })
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(harness.failure).toBeNull()

    // 3. Mac sleeps (host-state: sleeping) then wakes via shell lifecycle.onResume -> reconnects immediately.
    await act(async () =>
      handlers.onEvent({
        event: 'host-state',
        data: JSON.stringify({
          type: 'host-state',
          instanceId: 'host',
          state: 'sleeping',
          reason: 'sleep',
          at: '2026-10-25T14:41:00.000Z',
          retryAfter: 10,
        }),
      }),
    )
    expect(harness.hostNotice?.state).toBe('sleeping')
    expect(deferReconnect).toHaveBeenCalledWith(10_000)
    streamReconnect.mockClear()
    await act(async () => {
      for (const callback of resumeCallbacks) callback()
    })
    expect(streamReconnect).toHaveBeenCalledOnce()
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(harness.hostNotice).toBeNull()

    // 4. Local Electron shell ignores window 'offline' and spurious 'online' events while healthy.
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(harness.connection).toBe('connected')
    api.mockClear()
    streamReconnect.mockClear()
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(harness.connection).toBe('connected')
    expect(streamReconnect).not.toHaveBeenCalled()
    expect(api).not.toHaveBeenCalled()

    // 5. Shell resume aborts an in-flight hung snapshot read, forces an SSE reconnect immediately, and shares one in-flight sync pass.
    let abortedHung = false
    api.mockImplementationOnce(
      (_path, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedHung = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        }),
    )
    const hungRefresh = harness.refresh()
    let releaseResumeSnapshot!: () => void
    api.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseResumeSnapshot = () => resolve(snapshot())
        }),
    )
    streamReconnect.mockClear()
    streamReconnect.mockImplementationOnce(() => {
      open = false
    })
    api.mockClear()
    await act(async () => {
      for (const callback of resumeCallbacks) callback()
    })
    expect(abortedHung).toBe(true)
    expect(streamReconnect).toHaveBeenCalledWith({ force: true })
    open = true
    await act(async () => handlers.onOpen())
    await act(async () => {
      releaseResumeSnapshot()
      await hungRefresh.catch(() => {})
    })
    expect(harness.connection).toBe('connected')
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot'])
  } finally {
    act(() => root.unmount())
    container.remove()
    if (previousShell === undefined) delete (window as unknown as { latchShell?: unknown }).latchShell
    else (window as unknown as { latchShell?: unknown }).latchShell = previousShell
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('shows a refusal of one session’s read at that session and keeps the connection; no answer is still the connection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const summary: TaskDetail['summary'] = { id: 'session', harnessId: 'standard', title: 'Session', status: 'idle', updatedAt: '' }
  let revision = 1
  const detail = (): TaskDetail => ({
    summary,
    liveText: '',
    cursor: revision,
    approvals: [],
    sync: { instanceId: 'host', revision },
    messages: [],
  })
  const snapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks: [summary],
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
  let read: 'refused' | 'no-answer' | 'ok' = 'refused'
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    if (read === 'refused') throw new ApiError(403, 'scope-required', '这台设备没有这个权限。')
    if (read === 'no-answer') throw new TypeError('Failed to fetch')
    return detail()
  })
  let handlers!: EventStreamHandlers
  let open = false
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      get open() {
        return open
      },
      get lastActivityAt() {
        return Date.now()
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
  const refresh = async () => {
    revision++
    await act(async () => {
      await harness.refresh()
    })
  }
  try {
    await act(async () => root.render(createElement(App)))
    // Refused before the stream has opened: once it opens, the page is connected and the session says why.
    await act(async () => harness.select('session'))
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(harness.error).toBe('')
    expect(harness.failure).toBeNull()
    expect(harness.sessionError).toBe('这台设备没有这个权限。')

    read = 'ok'
    await refresh()
    expect(harness.sessionError).toBe('')
    expect(harness.detail?.summary.id).toBe('session')

    // Refused while the stream stays open: the connection is untouched.
    read = 'refused'
    await refresh()
    expect(harness.connection).toBe('connected')
    expect(harness.error).toBe('')
    expect(harness.sessionError).toBe('这台设备没有这个权限。')

    // Only another session's refusal is not this one's.
    await act(async () => harness.select(null))
    expect(harness.sessionError).toBe('')
    await act(async () => harness.select('session'))
    await act(async () => handlers.onOpen())

    // The listing answered on this pass, even though the detail timed out and no recent heartbeat is known.
    read = 'no-answer'
    await refresh()
    expect(harness.connection).toBe('reconnecting')
    expect(harness.failure).toEqual({ kind: 'sync-failed' })
    expect(harness.error).not.toBe('')

    read = 'ok'
    await refresh()
    let failListing!: (error: Error) => void
    api.mockImplementationOnce(() => new Promise((_resolve, reject) => (failListing = reject)))
    const pending = harness.refresh()
    // This hint was queued while connected. When the earlier read fails it must retry the detail too.
    await act(async () =>
      handlers.onEvent({
        event: 'tasks-invalidated',
        data: JSON.stringify({ type: 'tasks-invalidated', instanceId: 'host', revision: ++revision }),
      }),
    )
    api.mockClear()
    await act(async () => {
      failListing(new TypeError('Failed to fetch'))
      await pending
    })
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    expect(harness.connection).toBe('connected')
    expect(harness.failure).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('closes a private session at once when this device may no longer see it, and keeps one that is still listed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const ordinary: TaskDetail['summary'] = { id: 'ordinary', harnessId: 'standard', title: 'Ordinary', status: 'idle', updatedAt: '' }
  const secret: TaskDetail['summary'] = { id: 'secret', harnessId: 'standard', title: 'Secret', status: 'idle', updatedAt: '' }
  let revision = 1
  let dataScope: 'all' | 'work' = 'all'
  let whole = true
  const snapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks: dataScope === 'all' ? [ordinary, secret] : [ordinary],
    ...(whole ? { tasksComplete: true as const } : {}),
    approvals: [],
    device: {
      id: 'reader',
      name: 'Reader',
      current: true,
      listener: 'loopback-tcp',
      scopes: ['view'],
      status: 'active',
      dataScope,
      renewAfter: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      fingerprint: '',
      pairedBy: { method: 'invitation' },
    },
  })
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    const summary = path.startsWith('tasks/secret') ? secret : ordinary
    if (summary === secret && dataScope !== 'all') throw new ApiError(403, 'agent-scope-required', '这台设备不能看全部数据。')
    return {
      summary,
      liveText: '',
      cursor: revision,
      approvals: [],
      sync: { instanceId: 'host', revision },
      messages: [{ id: `${summary.id}-1`, role: 'user', text: `${summary.title} words` }],
    } satisfies TaskDetail
  })
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  let harness!: ReturnType<typeof useHarness>
  const seen: string[] = []
  function App() {
    harness = useHarness(true)
    seen.push(`${harness.connection} ${harness.error}`)
    return null
  }
  const narrow = async (scope: typeof dataScope) => {
    dataScope = scope
    revision++
    await act(async () => {
      await harness.refresh()
    })
  }
  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => harness.select('secret'))
    await act(async () => handlers.onOpen())
    expect(harness.detail?.messages[0]?.text).toBe('Secret words')

    await narrow('work')
    expect(harness.selectedId).toBeNull()
    expect(harness.detail).toBeNull()
    expect(harness.sessionError).toBe('')
    expect(harness.removed).toEqual({ sessionId: 'secret', deleted: false })
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(harness.error).toBe('')
    expect(JSON.stringify(sessionStorage)).not.toContain('secret')

    // Caught in the middle of a read, the change is read again at once: the connection was never in doubt.
    await narrow('all')
    await act(async () => handlers.onOpen())
    seen.length = 0
    api.mockRejectedValueOnce(new ApiError(403, 'device-scope-changed', '这台设备的权限刚变了，请重试。'))
    await narrow('work')
    expect(harness.snapshot?.device.dataScope).toBe('work')
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(seen.filter(state => state !== 'connected ' && state !== 'connecting ')).toEqual([])
    // Only once in a row: a Host that keeps saying so is told as any other failed read.
    api.mockRejectedValueOnce(new ApiError(403, 'device-scope-changed', '这台设备的权限刚变了，请重试。'))
    api.mockRejectedValueOnce(new ApiError(403, 'device-scope-changed', '这台设备的权限刚变了，请重试。'))
    await act(async () => harness.refresh())
    expect(harness.error).toBe('这台设备的权限刚变了，请重试。')

    // One it may still see stays open across the same change.
    await narrow('all')
    await act(async () => harness.select('ordinary'))
    await narrow('work')
    expect(harness.selectedId).toBe('ordinary')
    expect(harness.detail?.messages[0]?.text).toBe('Ordinary words')

    // A listing that is not whole proves nothing about the session: it stays named, with the refusal, and shows nothing.
    await narrow('all')
    await act(async () => harness.select('secret'))
    whole = false
    await narrow('work')
    expect(harness.selectedId).toBe('secret')
    expect(harness.detail).toBeNull()
    expect(harness.sessionError).toBe('这台设备不能看全部数据。')
  } finally {
    act(() => root.unmount())
    sessionStorage.clear()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('applies repeated background phase changes from the same run and reads the list when their baseline cannot be used', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const startedAt = '2026-12-10T00:00:00.000Z'
  const updateAt = '2026-12-10T00:01:00.000Z'
  const liveOf = (id: string, activity: RunLive['activity'] = 'model'): RunLive => ({
    runId: `run-${id}`,
    activity,
    since: startedAt,
    lastEventAt: updateAt,
    runStartedAt: startedAt,
  })
  const row = (id: string): TaskDetail['summary'] => ({
    id,
    harnessId: 'standard',
    title: id,
    status: 'running',
    updatedAt: startedAt,
    live: liveOf(id),
  })
  let revision = 10
  let dataScope: AppSnapshot['device']['dataScope'] = 'all'
  let tasks = [row('a'), { ...row('b'), agentPrivate: true as const }]
  const snapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks,
    tasksComplete: true,
    approvals: [],
    device: {
      id: 'reader',
      name: 'Reader',
      current: true,
      listener: 'loopback-tcp',
      scopes: ['view'],
      status: 'active',
      dataScope,
      renewAfter: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      fingerprint: '',
      pairedBy: { method: 'invitation' },
    },
  })
  api.mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    expect(path).toBe('tasks/b?history=tail')
    if (dataScope !== 'all') throw new ApiError(403, 'scope-required', '这台设备没有这个权限。')
    return {
      summary: tasks[1]!,
      liveText: '',
      cursor: revision,
      approvals: [],
      messages: [],
      sync: { instanceId: 'host', revision },
    } satisfies TaskDetail
  })
  let handlers!: EventStreamHandlers
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      open: true,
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
  const listed = (id: string) => harness.snapshot?.tasks.find(task => task.id === id)
  const advance = () => act(async () => vi.advanceTimersByTimeAsync(250))
  const dispatch = (event: ChangeEvent, reader = handlers) =>
    act(async () => reader.onEvent({ event: event.type, data: JSON.stringify(event) }))
  const activity = (
    eventRevision: number,
    sessionId: string,
    current: RunLive['activity'],
    options: Partial<NonNullable<ChangeEvent['activityUpdate']>> = {},
  ) =>
    dispatch({
      type: 'tasks-invalidated',
      instanceId: 'host',
      revision: eventRevision,
      sessionId,
      activityUpdate: { baseRevision: 10, live: liveOf(sessionId, current), updatedAt: updateAt, ...options },
    })
  const requests = () => api.mock.calls.map(([path]) => path)

  try {
    await act(async () => root.render(createElement(App)))
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    expect(vi.mocked(connectEventStream).mock.calls.at(-1)?.[0]).toBe('/link/api/events?activity=1')
    api.mockClear()
    const untouched = listed('b')
    const usage = { inputTokens: 132, outputTokens: 31 }
    await activity(11, 'a', 'tool', { usage })
    expect(listed('a')).toMatchObject({ title: 'a', live: liveOf('a', 'tool'), updatedAt: updateAt, usage })
    expect(listed('b')).toBe(untouched)
    await activity(11, 'b', 'command')
    expect(listed('b')?.live?.activity).toBe('command')
    await activity(12, 'a', 'model')
    expect(listed('a')?.live?.activity).toBe('model')
    expect(listed('a')).not.toHaveProperty('usage')
    expect(harness.snapshot?.revision).toBe(10)
    await advance()
    expect(requests()).toEqual([])

    await act(async () => harness.select('b'))
    await act(async () => handlers.onOpen())
    expect(vi.mocked(connectEventStream).mock.calls.at(-1)?.[0]).toBe('/link/api/events?activity=1&sessionId=b&history=tail&steps=1')
    expect(harness.detail?.summary.id).toBe('b')
    const revokedReader = handlers
    api.mockClear()
    await activity(12, 'a', 'tool')
    expect(listed('a')?.live?.activity).toBe('tool')

    // A global change at the same revision still reads the current authority and clears the revoked selection.
    revision = 12
    dataScope = 'work'
    tasks = [row('a')]
    await dispatch({ type: 'refresh', instanceId: 'host', revision })
    expect(requests()).toEqual(['snapshot', 'tasks/b?history=tail'])
    expect(listed('a')?.live?.activity).toBe('model')
    expect(listed('b')).toBeUndefined()
    expect(harness.detail).toBeNull()
    await dispatch(
      {
        type: 'tasks-invalidated',
        instanceId: 'host',
        revision: 13,
        sessionId: 'b',
        activityUpdate: { baseRevision: 12, live: liveOf('b', 'tool'), updatedAt: updateAt },
      },
      revokedReader,
    )
    expect(listed('b')).toBeUndefined()
    expect(requests()).toEqual(['snapshot', 'tasks/b?history=tail'])
    await act(async () => harness.select(null))
    await act(async () => handlers.onOpen())
    api.mockClear()

    // A live hint from before a more recent projected phase must never roll it back.
    await activity(14, 'a', 'tool', { baseRevision: 12 })
    revision = 14
    tasks = [{ ...row('a'), live: liveOf('a', 'tool'), updatedAt: updateAt }]
    await activity(13, 'a', 'command', { baseRevision: 12 })
    expect(listed('a')?.live?.activity).toBe('tool')
    expect(requests()).toEqual(['snapshot'])
    await advance()

    // A missing row and a baseline newer than the confirmed snapshot require HTTP.
    api.mockClear()
    revision = 15
    tasks = [row('a')]
    await activity(15, 'unknown', 'tool', { baseRevision: 14 })
    expect(listed('unknown')).toBeUndefined()
    expect(requests()).toEqual(['snapshot'])

    // Another invalidation within the coalescing interval defers the read; a phase cannot overtake it.
    revision = 16
    await activity(16, 'unknown', 'tool', { baseRevision: 15 })
    await activity(16, 'a', 'tool', { baseRevision: 15 })
    expect(listed('a')?.live?.activity).toBe('model')
    expect(requests()).toEqual(['snapshot'])
    await advance()
    expect(requests()).toEqual(['snapshot', 'snapshot'])
    api.mockClear()
    revision = 18
    await activity(18, 'a', 'tool', { baseRevision: 17 })
    expect(listed('a')?.live?.activity).toBe('model')
    await advance()
    expect(requests()).toEqual(['snapshot'])
    await advance()

    // An in-flight read can have sampled the old state. Leave it in charge and queue a new listing.
    api.mockClear()
    const earlier = snapshot()
    let finishListing!: () => void
    api.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishListing = () => resolve(earlier)
        }),
    )
    const pending = harness.refresh()
    revision = 19
    tasks = [{ ...row('a'), live: liveOf('a', 'command'), updatedAt: updateAt }]
    await activity(19, 'a', 'command', { baseRevision: 18 })
    expect(listed('a')?.live?.activity).toBe('model')
    expect(requests()).toEqual(['snapshot'])
    await act(async () => {
      finishListing()
      await pending
    })
    expect(requests()).toEqual(['snapshot', 'snapshot'])
    expect(harness.snapshot?.revision).toBe(19)
    expect(listed('a')?.live?.activity).toBe('command')
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('sends conditional If-None-Match on healthy same-authority stream reopen resyncs and omits it after a sync failure', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let revision = 1
  const makeSnapshot = (): AppSnapshot => ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks: [],
    tasksComplete: true,
    approvals: [],
    device: {
      id: 'reader',
      name: 'Reader',
      current: true,
      listener: 'unix',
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
  const seenIfNoneMatch: Array<string | undefined> = []
  let failNext = false
  api.mockImplementation(async (path, options) => {
    expect(path).toBe('snapshot')
    const opts = options as
      | {
          ifNoneMatch?: string
          allowNotModified?: boolean
          onMeta?: (meta: { status: number; headers: Headers }) => void
        }
      | undefined
    seenIfNoneMatch.push(opts?.ifNoneMatch)
    if (failNext) {
      failNext = false
      throw new TypeError('Failed to fetch')
    }
    const tag = `"snap-${revision}"`
    if (opts?.allowNotModified && opts.ifNoneMatch === tag) {
      opts.onMeta?.({
        status: 304,
        headers: new Headers({
          etag: tag,
          'x-latch-instance': 'host',
          'x-latch-revision': String(revision),
        }),
      })
      return undefined as never
    }
    opts?.onMeta?.({
      status: 200,
      headers: new Headers({ etag: tag }),
    })
    return makeSnapshot()
  })
  let handlers!: EventStreamHandlers
  let open = false
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      get open() {
        return open
      },
      get lastActivityAt() {
        return Date.now()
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
    expect(seenIfNoneMatch).toEqual([undefined])

    // Stream opens on the same authority while healthy: reuses If-None-Match and accepts 304 Not Modified.
    open = true
    await act(async () => {
      handlers.onOpen()
      handlers.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId: 'host', revision }) })
    })
    expect(seenIfNoneMatch).toEqual([undefined, '"snap-1"'])
    expect(harness.connection).toBe('connected')
    expect(harness.snapshot?.revision).toBe(1)

    // After a sync failure, recovery performs an unconditional snapshot read without If-None-Match.
    failNext = true
    await act(async () => {
      await harness.refresh()
    })
    expect(harness.failure).toEqual({ kind: 'sync-failed' })
    await act(async () => {
      await harness.resync()
    })
    expect(seenIfNoneMatch.at(-1)).toBeUndefined()
    expect(harness.connection).toBe('connected')
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})
