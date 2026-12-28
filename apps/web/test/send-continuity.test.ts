// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyHistoryFacts, type AppSnapshot, type AttachmentRef, type TaskDetail, type TaskSummary } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { useSubmission } from '../src/hooks/useSubmission.ts'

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
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  api.mockReset()
})

const time = '2026-12-08T00:00:00.000Z'
const makeSummary = (id: string, title = id): TaskSummary => ({
  harnessId: 'standard',
  id,
  title,
  status: 'running',
  updatedAt: time,
})

const makeDetail = (id: string, revision: number, prompt = 'hello'): TaskDetail => ({
  summary: makeSummary(id, prompt),
  messages: [{ id: `${id}-m1`, requestId: 'req-1', role: 'user', text: prompt }],
  approvals: [],
  liveText: '',
  cursor: 1,
  sync: { instanceId: 'host', revision },
})

const makeSnapshot = (tasks: TaskSummary[], revision = 1): AppSnapshot => ({
  instanceId: 'host',
  host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
  demo: true,
  hostName: 'test',
  revision,
  tasks,
  tasksComplete: true,
  approvals: [],
  catalog: {
    features: { messageIdentity: true },
    defaults: { harnessId: 'standard', workspaceId: 'default' },
    harnesses: [
      {
        id: 'standard',
        name: 'Standard',
        kind: 'builtin',
        level: 'L1',
        status: 'ready',
        modes: ['agent', 'chat'],
        capabilities: {
          display: { label: 'Standard', mark: 'latch' },
          tools: { shell: true },
          permission: { readback: false, rejectionNote: false },
          models: { owner: 'latch', accountSwitch: false },
          cancel: true,
          queue: true,
          steer: false,
        },
      },
    ],
    workspaces: [{ id: 'default', name: 'Default', path: '/tmp' }],
    providers: [],
  } as unknown as AppSnapshot['catalog'],
  device: {
    id: 'device-1',
    name: 'Device',
    current: true,
    listener: 'loopback-tcp',
    scopes: ['view', 'run'],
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

it.each(['receipt', 'stream'] as const)(
  'retires a start confirmed by the %s when its message later leaves the history window',
  async via => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = createRoot(document.createElement('div'))
    const sessionId = 'created'
    const prompt = '请检查附件'
    const snap = makeSnapshot([makeSummary(sessionId)])
    const first = makeDetail(sessionId, 1, prompt)
    const attachment: AttachmentRef = {
      id: 'upload',
      kind: 'image',
      mime: 'image/png',
      name: 'screen.png',
      size: 10,
      sha256: 'a'.repeat(64),
    }
    api.mockImplementation(async (_path, options) => {
      const { requestId } = options!.body as { requestId: string }
      first.messages = [{ id: 'first', requestId, role: 'user', text: prompt, attachments: [attachment] }]
      return { sessionId, ...(via === 'receipt' ? { detail: first } : {}) }
    })
    let detail: TaskDetail | null = null
    let selectedId: string | null = null
    let sub!: ReturnType<typeof useSubmission>
    function Probe() {
      sub = useSubmission({
        snapshot: snap,
        detail,
        access: { legacy: false, local: true },
        selectedId,
        atStart: () => selectedId === null,
        creating: false,
        creatorAllowed: false,
        select: id => {
          selectedId = id
        },
        refresh: async () => {},
        onSent: () => {},
      })
      return null
    }
    try {
      await act(async () => root.render(createElement(Probe)))
      await act(async () => sub.setDraft(prompt))
      await act(async () => {
        expect(await sub.submit(undefined, undefined, undefined, [attachment.id])).toBe(true)
      })
      expect(selectedId).toBe(sessionId)
      if (via === 'stream') {
        expect(sub.sendingMessage?.state).toBe('accepted')
        detail = first
        await act(async () => root.render(createElement(Probe)))
      }
      detail = {
        ...first,
        messages: [{ id: 'later', role: 'user', text: '另一个回合' }],
        history: {
          total: 3,
          start: 2,
          hasOlder: true,
          earlier: { ...emptyHistoryFacts(), turns: 1 },
        },
      }
      await act(async () => root.render(createElement(Probe)))
      expect(sub.sendingMessage).toBeNull()
      expect(sub.acceptedStartMessage?.submission.prompt).toBe(prompt)
    } finally {
      await act(async () => root.unmount())
    }
  },
)

it('drops a message shown ahead of the Host’s page when this device may see less', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let snap = makeSnapshot([makeSummary('s1')])
  api.mockResolvedValue({ accepted: true })
  let sub!: ReturnType<typeof useSubmission>
  function Probe() {
    sub = useSubmission({
      snapshot: snap,
      access: { legacy: false, local: true },
      selectedId: 's1',
      atStart: () => false,
      creating: false,
      creatorAllowed: false,
      select: () => {},
      refresh: async () => {},
      onSent: () => {},
    })
    return null
  }
  try {
    await act(async () => root.render(createElement(Probe)))
    await act(async () => sub.setDraft('只给这台设备看的话'))
    await act(async () => {
      expect(await sub.submit()).toBe(true)
    })
    expect(sub.sendingMessage?.submission.prompt).toBe('只给这台设备看的话')
    snap = { ...snap, device: { ...snap.device, dataScope: 'work' } }
    await act(async () => root.render(createElement(Probe)))
    expect(sub.sendingMessage).toBeNull()
  } finally {
    await act(async () => root.unmount())
  }
})

it('clears the sent draft even when the user switched away and returned while the POST was in flight', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const snap = makeSnapshot([makeSummary('s1'), makeSummary('s2')])
  let resolvePost!: (value: { accepted: boolean }) => void
  api.mockImplementation(
    () =>
      new Promise(resolve => {
        resolvePost = resolve as (value: { accepted: boolean }) => void
      }),
  )
  let selectedId: string | null = 's1'
  let sub!: ReturnType<typeof useSubmission>
  const select = vi.fn()
  const refresh = vi.fn(async () => {})
  const onSent = vi.fn()
  function Probe() {
    sub = useSubmission({
      snapshot: snap,
      access: { legacy: false, local: true },
      selectedId,
      atStart: () => false,
      creating: false,
      creatorAllowed: false,
      select,
      refresh,
      onSent,
    })
    return null
  }
  try {
    await act(async () => root.render(createElement(Probe)))
    await act(async () => sub.setDraft('发送成功后不能残留'))
    let submitPromise!: Promise<boolean>
    await act(async () => {
      submitPromise = sub.submit()
    })
    // User switches to another session and back while POST is still in flight (bumping destination epoch).
    selectedId = 's2'
    await act(async () => root.render(createElement(Probe)))
    selectedId = 's1'
    await act(async () => root.render(createElement(Probe)))
    await act(async () => {
      resolvePost({ accepted: true })
      await submitPromise
    })
    expect(sub.pending).toBeNull()
    expect(sub.readDraft()).toBe('')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('clears the matching draft when another window settles the pending submission via storage', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const snap = makeSnapshot([makeSummary('s1')])
  const pendingKey = `latch.pending.${location.origin}.device-1`
  localStorage.setItem(pendingKey, JSON.stringify({ requestId: 'req-other', prompt: '另一窗口已发出', sessionId: 's1' }))
  let sub!: ReturnType<typeof useSubmission>
  const onSettledElsewhere = vi.fn()
  function Probe() {
    sub = useSubmission({
      snapshot: snap,
      access: { legacy: false, local: true },
      selectedId: 's1',
      atStart: () => false,
      creating: false,
      creatorAllowed: false,
      select: vi.fn(),
      refresh: vi.fn(async () => {}),
      onSent: vi.fn(),
      onSettledElsewhere,
    } as Parameters<typeof useSubmission>[0])
    return null
  }
  try {
    await act(async () => root.render(createElement(Probe)))
    expect(sub.readDraft()).toBe('另一窗口已发出')
    localStorage.removeItem(pendingKey)
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: pendingKey, newValue: null }))
    })
    expect(sub.pending).toBeNull()
    expect(sub.readDraft()).toBe('')
    expect(onSettledElsewhere).toHaveBeenCalledOnce()
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('seeds detail synchronously on select(id, initialDetail), keeps connection connected on healthy stream rotation, and avoids redundant detail HTTP read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  let revision = 1
  let tasks: TaskSummary[] = []
  const created = makeDetail('fresh', 2, '立刻出现')
  api.mockImplementation(async path => {
    if (path === 'snapshot') return makeSnapshot(tasks, revision)
    return created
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
  const connections: string[] = []
  function Probe() {
    harness = useHarness(true)
    connections.push(harness.connection)
    return null
  }
  try {
    await act(async () => root.render(createElement(Probe)))
    open = true
    await act(async () => handlers.onOpen())
    expect(harness.connection).toBe('connected')
    connections.length = 0
    api.mockClear()

    // Now simulate POST /tasks returning `{ sessionId: 'fresh', detail: created }` at revision 2.
    revision = 2
    tasks = [created.summary]
    await act(async () => {
      ;(harness.select as (id: string | null, initialDetail?: TaskDetail) => void)('fresh', created)
    })
    // Synchronously populated on select: no split frame with current === null and no drop to 'connecting'.
    expect(harness.selectedId).toBe('fresh')
    expect(harness.detail).toEqual(created)
    expect(harness.cachedDetail).toBe(false)
    expect(harness.snapshot?.tasks.some(task => task.id === 'fresh')).toBe(true)
    expect(connections.every(state => state === 'connected')).toBe(true)
    // Snapshot came back at revision 2 === created.sync.revision: no redundant GET /tasks/fresh!
    expect(api.mock.calls.map(([path]) => path)).toEqual(['snapshot'])
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})

it('sends to a quick chat without opening it or consuming the code draft or a pending model choice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const snap = makeSnapshot([makeSummary('code'), makeSummary('peer')])
  const select = vi.fn()
  const onSent = vi.fn()
  api.mockResolvedValue({ sessionId: 'peer' })
  let sub!: ReturnType<typeof useSubmission>
  function Probe() {
    sub = useSubmission({
      snapshot: snap,
      access: { legacy: false, local: true },
      selectedId: 'code',
      atStart: () => false,
      creating: false,
      creatorAllowed: false,
      select,
      refresh: async () => {},
      onSent,
    })
    return null
  }
  try {
    await act(async () => root.render(createElement(Probe)))
    await act(async () => {
      sub.setDraft('unfinished code message')
      sub.setClearing('peer', true)
    })
    expect(await sub.sendFromAside('peer', 'question')).toBe(false)
    expect(api).not.toHaveBeenCalled()
    await act(async () => sub.setClearing('peer', false))
    await act(async () => {
      expect(await sub.sendFromAside('peer', 'question')).toBe(true)
    })
    expect(api.mock.calls[0]?.[0]).toBe('tasks/peer/prompt')
    expect(api.mock.calls[0]?.[1]?.body).toEqual({ prompt: 'question', requestId: expect.any(String) })
    expect(onSent).toHaveBeenCalledWith('peer', expect.anything(), expect.objectContaining({ consumedDraft: false, foreground: false }))
    expect(select).not.toHaveBeenCalled()
    expect(sub.readDraft()).toBe('unfinished code message')
  } finally {
    await act(async () => root.unmount())
  }
})
