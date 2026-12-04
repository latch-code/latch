// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { api } from '../src/core/api.ts'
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
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session'])
    open = true
    await act(async () => handlers.onOpen())
    await act(async () => {
      release()
    })
    expect(harness.connection).toBe('connected')
    expect(harness.detail).toEqual(detail())
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session'])

    // If the HTTP read finishes while disconnected, a later open must still read the changes made in the gap.
    vi.mocked(api).mockClear()
    open = false
    await act(async () => window.dispatchEvent(new Event('online')))
    revision++
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.detail).toEqual(detail())
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['snapshot', 'tasks/session', 'snapshot', 'tasks/session'])
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  }
})
