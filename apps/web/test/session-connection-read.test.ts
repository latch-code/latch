// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { api, ApiError } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'

vi.mock('../src/core/api.ts', async original => ({ ...(await original<typeof import('../src/core/api.ts')>()), api: vi.fn() }))
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

it('shares the authoritative read when the browser comes online and its new subscription opens before the read completes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
  vi.mocked(api).mockImplementation(async path => {
    if (path === 'snapshot') return snapshot()
    await blocked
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
    await act(async () => harness.select('session'))
    await act(async () => handlers.onOpen())
    expect(harness.detail?.messages).toHaveLength(100)
    vi.mocked(api).mockClear()
    open = false
    revision++
    let release!: () => void
    blocked = new Promise<void>(resolve => {
      release = resolve
    })
    await act(async () => window.dispatchEvent(new Event('online')))
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])
    open = true
    await act(async () => handlers.onOpen())
    await act(async () => {
      release()
    })
    expect(harness.connection).toBe('connected')
    expect(harness.detail).toEqual(detail())
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session?history=tail'])

    // If the HTTP read finishes while disconnected, a later open must still read the changes made in the gap.
    vi.mocked(api).mockClear()
    open = false
    await act(async () => window.dispatchEvent(new Event('online')))
    revision++
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.detail).toEqual(detail())
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
      'snapshot',
      'tasks/session?history=tail',
      'snapshot',
      'tasks/session?history=tail',
    ])
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})

it('auto-retries after initial load failure, recovers transient sync errors while SSE stays open, and reconnects on shell resume', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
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
  vi.mocked(api).mockImplementation(async () => {
    if (failNext) {
      failNext = false
      throw new TypeError('Failed to fetch')
    }
    return snapshot()
  })
  let handlers!: EventStreamHandlers
  let open = false
  const streamReconnect = vi.fn()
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    expect(harness.connection).toBe('connected')
    expect(harness.error).toBe('')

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

    // 4. Local Electron shell ignores window 'offline' (host.sock stays reachable with Wi-Fi off).
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
    })
    expect(harness.connection).toBe('connected')

    // 5. Shell resume aborts an in-flight hung snapshot read and forces an SSE reconnect immediately.
    let abortedHung = false
    vi.mocked(api).mockImplementationOnce(
      (_path, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedHung = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        }),
    )
    const hungRefresh = harness.refresh()
    streamReconnect.mockClear()
    await act(async () => {
      for (const callback of resumeCallbacks) callback()
    })
    await hungRefresh.catch(() => {})
    expect(abortedHung).toBe(true)
    expect(streamReconnect).toHaveBeenCalledWith({ force: true })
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
  vi.mocked(api).mockImplementation(async path => {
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

    // No answer to the session's read is the connection's.
    read = 'no-answer'
    await refresh()
    expect(harness.connection).toBe('reconnecting')
    expect(harness.error).not.toBe('')
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})
