// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, DeviceScope, TaskDetail } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'
import type { LatchShell, ShellLifecycle } from '../src/core/shell.ts'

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
  vi.useRealTimers()
  vi.unstubAllGlobals()
  api.mockReset()
  vi.mocked(connectEventStream).mockReset()
})

const summary: TaskDetail['summary'] = { id: 'session', harnessId: 'standard', title: 'Session', status: 'idle', updatedAt: '' }

function detailOf(instanceId: string, ids: string[]): TaskDetail {
  return {
    summary,
    liveText: '',
    cursor: 1,
    approvals: [],
    sync: { instanceId, revision: 1 },
    messages: ids.map(id => ({ id, role: 'user' as const, text: `text ${id} of ${instanceId}` })),
  }
}

const other: TaskDetail['summary'] = { ...summary, id: 'other', title: 'Other' }

function snapshotOf(instanceId: string, scopes: DeviceScope[] = ['view'], listed = true): AppSnapshot {
  return {
    instanceId,
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision: 1,
    tasks: listed ? [summary, other] : [other],
    tasksComplete: true,
    approvals: [],
    device: {
      id: 'reader',
      name: 'Reader',
      current: true,
      listener: 'loopback-tcp',
      scopes,
      status: 'active',
      dataScope: 'all',
      renewAfter: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      fingerprint: '',
      pairedBy: { method: 'invitation' },
    },
  }
}

/** A page on `session`, connected to instance `a`; `host` decides what the next reads answer. */
async function opened() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const host = {
    snapshot: snapshotOf('a'),
    detail: detailOf('a', ['m1', 'm2', 'm3']) as TaskDetail | null,
    blocked: undefined as Promise<void> | undefined,
  }
  api.mockImplementation(async (path, init) => {
    if (path === 'snapshot') return host.snapshot
    if (path.startsWith('tasks/other')) return { ...detailOf(host.snapshot.instanceId, ['o1']), summary: other }
    const blocked = host.blocked
    const detail = host.detail
    const signal = (init as { signal?: AbortSignal } | undefined)?.signal
    // As fetch does: an aborted read ends at once.
    await Promise.race([
      blocked,
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    ])
    return detail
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
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(App)))
  open = true
  await act(async () => handlers.onOpen())
  await act(async () => harness.select('session'))
  await act(async () => handlers.onOpen())
  expect(harness.connection).toBe('connected')
  return {
    host,
    get harness() {
      return harness
    },
    /** The stream drops and the reconnect's reads begin. */
    async drop() {
      open = false
      await act(async () => {
        handlers.onError()
        await vi.advanceTimersByTimeAsync(150)
      })
    },
    /** A whole-state frame of the open session from instance `a`. */
    async frame(revision: number, liveText: string) {
      const detail = { ...detailOf('a', ['m1', 'm2', 'm3']), liveText, summary: { ...summary, status: 'running' as const } }
      const data = JSON.stringify({ type: 'task-state', instanceId: 'a', revision, sessionId: 'session', detail })
      await act(async () => handlers.onEvent({ event: 'task-state', data }))
    },
    /** The stream of the newly selected session opens. */
    async reopen() {
      open = true
      await act(async () => handlers.onOpen())
    },
    unmount: () => act(async () => root.unmount()),
  }
}

it('keeps the shown transcript across a Host restart and replaces it whole with the new instance’s', async () => {
  const page = await opened()
  const before = page.harness.detail
  expect(before?.messages.map(message => message.id)).toEqual(['m1', 'm2', 'm3'])
  expect(page.harness.retainedDetail).toBe(false)

  let release!: () => void
  page.host.blocked = new Promise(resolve => {
    release = resolve
  })
  page.host.snapshot = snapshotOf('b')
  // The restarted Host lost the last turn and has a new one: nothing of instance a may stay beside it.
  page.host.detail = detailOf('b', ['m1', 'm2', 'n3'])
  await page.drop()

  // The new instance answered its listing; its detail is still on the way. What was shown stays, not live.
  expect(page.harness.snapshot?.instanceId).toBe('b')
  expect(page.harness.detail).toBe(before)
  expect(page.harness.retainedDetail).toBe(true)
  expect(page.harness.connection).not.toBe('connected')

  await act(async () => release())
  expect(page.harness.retainedDetail).toBe(false)
  expect(page.harness.detail).toEqual(detailOf('b', ['m1', 'm2', 'n3']))
  expect(page.harness.detail?.messages.every(message => message.text.endsWith('of b'))).toBe(true)
  await page.unmount()
})

it('withdraws the transcript at once when the restart also changed what this device may see', async () => {
  const page = await opened()
  page.host.blocked = new Promise(() => {})
  page.host.snapshot = snapshotOf('b', ['view', 'run'])
  await page.drop()
  expect(page.harness.detail).toBeNull()
  expect(page.harness.retainedDetail).toBe(false)
  await page.unmount()
})

it('withdraws the transcript when the restarted Host no longer lists the session', async () => {
  const page = await opened()
  page.host.blocked = new Promise(() => {})
  page.host.snapshot = snapshotOf('b', ['view'], false)
  await page.drop()
  expect(page.harness.detail).toBeNull()
  await page.unmount()
})

it('does not leave the previous instance’s transcript up once the new one cannot give the session', async () => {
  const page = await opened()
  page.host.snapshot = snapshotOf('b')
  page.host.detail = null
  await page.drop()
  expect(page.harness.retainedDetail).toBe(false)
  expect(page.harness.detail).toBeNull()
  await page.unmount()
})

it('never brings the previous instance’s transcript back after looking at another session meanwhile', async () => {
  const page = await opened()
  const before = page.harness.detail
  let release!: () => void
  page.host.blocked = new Promise(resolve => {
    release = resolve
  })
  page.host.snapshot = snapshotOf('b')
  page.host.detail = detailOf('b', ['m1', 'n2'])
  await page.drop()
  expect(page.harness.retainedDetail).toBe(true)
  await act(async () => page.harness.select('other'))
  await page.reopen()
  expect(page.harness.detail?.summary.id).toBe('other')
  expect(page.harness.retainedDetail).toBe(false)
  await act(async () => page.harness.select('session'))
  await page.reopen()
  // Back before the new instance answered: the record of instance a is not shown again, cached or otherwise.
  expect(page.harness.detail).not.toBe(before)
  expect(page.harness.detail?.messages.some(message => message.text.endsWith('of a')) ?? false).toBe(false)
  await act(async () => release())
  expect(page.harness.detail).toEqual(detailOf('b', ['m1', 'n2']))
  expect(page.harness.cachedDetail).toBe(false)
  expect(page.harness.retainedDetail).toBe(false)
  await page.unmount()
})

/** A page under a desktop shell; returns the stream's reconnect calls and the options it was opened with. */
async function underShell(shell: LatchShell) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.latchShell = shell
  api.mockImplementation(async path => (path === 'snapshot' ? snapshotOf('a') : null))
  const reconnect = vi.fn()
  let handlers!: EventStreamHandlers
  let open = false
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return {
      get open() {
        return open
      },
      close() {},
      reconnect,
      repair: () => false,
      suspend() {},
      deferReconnect() {},
    }
  })
  function App() {
    useHarness(true)
    return null
  }
  const root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(App)))
  open = true
  await act(async () => handlers.onOpen())
  reconnect.mockClear()
  return {
    reconnect,
    options: vi.mocked(connectEventStream).mock.calls.at(-1)?.[2],
    unmount: async () => {
      await act(async () => root.unmount())
      delete window.latchShell
    },
  }
}

it('reconnects another computer’s page when this Mac wakes, and staggers its reconnects', async () => {
  let resume!: () => void
  const page = await underShell({
    kind: 'electron',
    remote: true,
    wake: {
      onResume: callback => {
        resume = callback
        return () => {}
      },
    },
  } as LatchShell)
  expect(page.options?.jitter).toBe(true)
  await act(async () => resume())
  expect(page.reconnect).toHaveBeenCalledWith({ force: true })
  await page.unmount()
})

it('reconnects at once when main reports the Host running again, without staggering this Mac’s window', async () => {
  let report!: (lifecycle: ShellLifecycle) => void
  const lifecycle = (status: ShellLifecycle['host']['status']) => ({ host: { status } }) as ShellLifecycle
  const page = await underShell({
    kind: 'electron',
    lifecycle: {
      get: () => new Promise(() => {}),
      subscribe: (callback: (lifecycle: ShellLifecycle) => void) => {
        report = callback
        return () => {}
      },
    },
  } as unknown as LatchShell)
  expect(page.options?.jitter).toBe(false)
  await act(async () => report(lifecycle('restarting')))
  expect(page.reconnect).not.toHaveBeenCalled()
  await act(async () => report(lifecycle('running')))
  expect(page.reconnect).toHaveBeenCalledWith({ force: true })
  await page.unmount()
})
