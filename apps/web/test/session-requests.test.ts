// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, HostFeatures, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { App } from '../src/App.tsx'
import { ApiTimeoutError, pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { setPreference } from '../src/preferences.ts'
import { useStopWait } from '../src/hooks/useStopWait.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))
// The five seconds themselves are the hook's own test; here they are over as soon as a run stops.
vi.mock('../src/hooks/useStopWait.ts', () => ({ useStopWait: vi.fn((run: string | undefined) => run !== undefined) }))

const AT = '2027-01-01T08:00:00.000Z'
interface Scene {
  summary?: Partial<TaskSummary>
  detail?: Partial<TaskDetail>
  features?: Partial<HostFeatures>
  level?: 'L1' | 'L3'
  scopes?: string[]
}

const scene = ({ summary, detail, features, level = 'L3', scopes = ['view', 'run'] }: Scene) => {
  const task: TaskSummary = { harnessId: 'codex', id: 's1', title: '会话', status: 'idle', updatedAt: AT, ...summary }
  const snapshot = {
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: false,
    hostName: 'test',
    revision: 1,
    tasks: [task, { ...task, id: 's2', title: '另一个会话', status: 'idle', runId: undefined }],
    tasksComplete: true,
    approvals: [],
    catalog: {
      features: { messageIdentity: true, queue: true, ...features },
      defaults: { harnessId: 'codex', workspaceId: 'default' },
      harnesses: [
        {
          id: 'codex',
          name: 'Codex',
          kind: 'acp',
          level,
          status: 'ready',
          modes: ['agent'],
          capabilities: {
            display: { label: 'Codex', mark: 'codex' },
            tools: { shell: true },
            permission: { readback: false, rejectionNote: false },
            models: { owner: 'harness', catalogue: 'none', wires: [], accountSwitch: false },
            cancel: true,
            queue: true,
            steer: false,
          },
        },
      ],
      workspaces: [{ id: 'default', name: 'Default', path: '/tmp' }],
      providers: [],
    },
    device: {
      id: 'device-1',
      name: 'Device',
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
  } as unknown as AppSnapshot
  const opened: TaskDetail = {
    summary: task,
    messages: [{ id: 'u', requestId: 'r1', role: 'user', text: '第一个问题' }],
    approvals: [],
    liveText: '',
    cursor: 2,
    sync: { instanceId: 'host', revision: 1 },
    ...detail,
  }
  return { snapshot, detail: opened }
}

type Body = Record<string, unknown>
let root: Root | undefined
let container: HTMLElement
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  api.mockReset()
})
const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}

/** The app with session `s1` open; `answer` settles each write, and `calls` lists the writes to one route. */
async function open(given: Scene, answer: (path: string, body: Body) => Promise<unknown> = async () => ({ accepted: true })) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setPreference('locale', 'zh-CN')
  // Nothing in these tests may reach the network.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  const { snapshot, detail } = scene(given)
  const writes: { path: string; body: Body }[] = []
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (options?.method === 'POST') {
      const body = (options.body ?? {}) as Body
      writes.push({ path, body })
      return answer(path, body)
    }
    if (path === 'snapshot') return snapshot
    if (/^tasks\/s1(?:\?.*)?$/u.test(path)) return detail
    if (/^tasks\/s2(?:\?.*)?$/u.test(path)) return { ...detail, summary: snapshot.tasks[1]! }
    return new Promise(() => {})
  })
  let handlers: EventStreamHandlers | undefined
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  sessionStorage.setItem(`latch.selected.${location.origin}.device-1`, 's1')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(App)))
  // Authentication starts the shell import. Wait for its commit before locating the input.
  await act(async () => vi.dynamicImportSettled())
  await settle()
  await act(async () => handlers?.onOpen())
  await settle()
  return { calls: (path: string) => writes.filter(write => write.path === path).map(write => write.body) }
}

const editor = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    item => item.getAttribute('aria-label') === name || item.textContent?.trim() === name,
  )
const press = async (name: string) => {
  const found = button(name)
  expect(found, name).toBeDefined()
  await act(async () => found!.click())
  await settle()
}

const running: Scene = { summary: { status: 'running', runId: 'run-1' } }

it('ends a run that will not stop with a second request of its own, and leaves the first as it is', async () => {
  const held = new Promise(() => {})
  let failed = false
  const view = await open({ ...running, features: { forceStop: true } }, async (path, body) => {
    if (path !== 'tasks/s1/cancel' || !body.force) return held
    if (!failed) {
      failed = true
      throw new ApiTimeoutError()
    }
    return { accepted: true, receipt: { sessionId: 's1', requestId: body.requestId, runId: 'run-1', outcome: 'stopped', at: AT } }
  })
  expect(button('立即结束')).toBeUndefined()
  await press('停止')
  expect(container.querySelector('.run-bar')?.textContent).toBe('正在停止·立即结束')
  // Esc Esc is the ordinary stop only.
  await act(async () => editor().focus())
  for (let turn = 0; turn < 2; turn++)
    await act(async () =>
      editor().contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    )
  expect(view.calls('tasks/s1/cancel')).toHaveLength(1)
  await press('立即结束')
  await press('立即结束')
  const [first, forced, again] = view.calls('tasks/s1/cancel')
  expect(first).toEqual({ requestId: expect.any(String), runId: 'run-1' })
  expect(forced).toEqual({ requestId: expect.any(String), runId: 'run-1', force: true })
  expect(forced!.requestId).not.toBe(first!.requestId)
  // Without an answer the same request goes again.
  expect(again).toEqual(forced)
})

it('offers no forced stop where the Host has none', async () => {
  await open(running, () => new Promise(() => {}))
  await press('停止')
  expect(button('立即结束')).toBeUndefined()
  expect(vi.mocked(useStopWait).mock.lastCall).toEqual([undefined])
})

const write = (text: string) => act(async () => editor().dispatch({ changes: { from: 0, to: editor().state.doc.length, insert: text } }))

it('lets the Harness of a session at rest start at the first character, at most once a minute', async () => {
  const view = await open({ features: { sessionWarm: true } }, async () => {
    throw new Error('not now')
  })
  const warms = () => view.calls('tasks/s1/warm')
  await act(async () => editor().focus())
  expect(warms()).toEqual([])
  await write('a')
  await write('ab')
  await write('')
  await write('c')
  await settle()
  expect(warms()).toEqual([{}])
  // Whatever came of it is not said anywhere.
  expect(container.querySelector('.composer-alert, .ui-notice, [role=alert]')).toBeNull()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
  try {
    await write('')
    await write('d')
    expect(warms()).toHaveLength(2)
  } finally {
    clock.mockRestore()
  }
})

it.each<[string, Scene]>([
  ['a Host without it', {}],
  ['a running session', { ...running, features: { sessionWarm: true } }],
  ['an archived session', { summary: { archived: true }, features: { sessionWarm: true } }],
  ['the built-in Harness', { level: 'L1', features: { sessionWarm: true } }],
])('starts nothing early for %s', async (_name, given) => {
  const view = await open(given)
  await write('a')
  expect(view.calls('tasks/s1/warm')).toEqual([])
})

it('starts nothing early for a draft that is only put back', async () => {
  await open({})
  await write('half a thought')
  await act(async () => window.dispatchEvent(new Event('pagehide')))
  await act(async () => root!.unmount())
  container.remove()
  const back = await open({ features: { sessionWarm: true } })
  expect(editor().state.doc.toString()).toBe('half a thought')
  await write('half a thought more')
  expect(back.calls('tasks/s1/warm')).toEqual([])
})
