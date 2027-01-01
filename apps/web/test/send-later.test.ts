// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, Message, PromptQueueItem, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { App } from '../src/App.tsx'
import { ApiError, pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { describeFailure } from '../src/core/securityCopy.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

const time = new Date().toISOString()
/** In two days, so that the words on the button hold whenever the test runs. */
const resetsAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()
const summary: TaskSummary = { harnessId: 'standard', id: 's1', title: '会话', status: 'failed', updatedAt: time }
const messages: Message[] = [
  { id: 'u', requestId: 'r1', role: 'user', text: '整理一下', createdAt: time },
  { id: 'a', requestId: 'r1', role: 'assistant', text: '先看目录。', createdAt: time },
  { id: 'n', role: 'system', text: '用量已用完', state: 'failed', errorCode: 'usage-limited', resetsAt, createdAt: time },
]
const snapshot = {
  instanceId: 'host',
  host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
  demo: true,
  hostName: 'test',
  revision: 1,
  tasks: [summary],
  tasksComplete: true,
  approvals: [],
  catalog: {
    features: { messageIdentity: true, queueControl: true, sendLater: true },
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
  },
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
} as unknown as AppSnapshot

let root: Root | undefined
let container: HTMLElement | undefined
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

it('keeps the row still from the press until the queue holds the message, and offers it again once it is gone', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  let queue: PromptQueueItem[] = []
  let revision = 1
  const posts: unknown[] = []
  let answer: { accept: () => void; refuse: (error: Error) => void } | undefined
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path === 'snapshot') return { ...snapshot, revision }
    if (path === 'tasks/s1/prompt') {
      posts.push(options?.body)
      return new Promise((resolve, reject) => {
        answer = { accept: () => resolve({ queued: { id: 'q' } }), refuse: reject }
      })
    }
    if (/^tasks\/s1(?:\?.*)?$/u.test(path))
      return { summary, messages, approvals: [], liveText: '', cursor: 3, queue, sync: { instanceId: 'host', revision } } as TaskDetail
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
  await act(async () => vi.dynamicImportSettled())
  await settle()
  await act(async () => handlers?.onOpen())
  await settle()

  const row = () => [...container!.querySelectorAll<HTMLButtonElement>('.message-system button')]
  const labels = () => row().map(button => button.textContent!.trim())
  const later = () => row().find(button => /^Continue on /u.test(button.textContent!.trim()))
  const change = async (items: PromptQueueItem[]) => {
    queue = items
    revision++
    await act(async () => handlers?.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId: 'host', revision }) }))
    await settle()
  }
  const before = labels()
  expect(before).toEqual(['Choose another model', expect.stringMatching(/^Continue on \w+ \d+ at \d\d:\d\d$/u), 'Continue'])

  await act(async () => later()!.click())
  await settle()
  expect(posts).toEqual([
    { prompt: expect.stringMatching(/^Pick up the turn/u), requestId: expect.any(String), queue: true, sendAt: resetsAt },
  ])
  // On its way: every button is where it was, and the pressed one takes no second press.
  expect(labels()).toEqual(before)
  await act(async () => later()!.click())
  expect(posts).toHaveLength(1)

  // The Host refuses it: nothing waits, and the row is as it was.
  await act(async () => answer!.refuse(new ApiError(409, 'task-running', describeFailure(409, 'task-running'))))
  await settle()
  expect(labels()).toEqual(before)

  await act(async () => later()!.click())
  await settle()
  expect(posts).toHaveLength(2)
  queue = [{ id: 'q', text: 'Go on', queuedAt: time, state: 'waiting', sendAt: resetsAt }]
  revision++
  await act(async () => answer!.accept())
  await settle()
  expect(labels()).toEqual(before.filter(label => label !== before[1]))
  expect(container.querySelector('.prompt-queue-state')?.textContent).toBe(before[1]!.replace('Continue', 'Sends'))

  // Taken out of the queue, it can be asked for again.
  await change([])
  expect(labels()).toEqual(before)
})
