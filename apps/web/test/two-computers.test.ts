// @vitest-environment happy-dom
// One page, two computers: the real shell, registry and layers over two Hosts, with only the network stood in for.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  HOST_API_VERSION,
  PLUGIN_MARKETPLACE_PAGE,
  type AppSnapshot,
  type ComputerDestination,
  type ComputerSummary,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import type { EventStreamHandlers } from '../src/core/eventStream.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { setPreference } from '../src/preferences.ts'
import { AuthenticatedShell } from '../src/shell/AuthenticatedShell.tsx'

/** The change stream each computer's page last opened, by its address. */
const streams = vi.hoisted(() => new Map<string, EventStreamHandlers>())
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: (url: string, handlers: EventStreamHandlers) => {
    streams.set(url, handlers)
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  },
}))

const MAC = 'a'.repeat(52)
const B = 'b'.repeat(52)
/** Another version of the API, and one that has not answered since the app started. */
const NEWER = 'c'.repeat(52)
const SILENT = 'd'.repeat(52)
const time = '2026-12-08T00:00:00.000Z'
const session = (id: string, title: string): TaskSummary => ({
  harnessId: 'standard',
  id,
  title,
  status: 'idle',
  updatedAt: time,
  workspaceId: 'work',
})
const HELPER = 'agt_00000000-0000-4000-8000-000000000001'
const snapshotOf = (hostId: string, hostName: string, task: TaskSummary) =>
  ({
    instanceId: `host-${hostId[0]}`,
    host: { hostId, devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName,
    revision: 1,
    tasks: [task],
    tasksComplete: true,
    approvals: [],
    customAgents: [
      {
        id: HELPER,
        name: `${hostName}的助手`,
        avatar: { kind: 'face', bracket: 'square', hue: 'slate', eyes: 'dots' },
        harnessId: 'standard',
        revision: 1,
        skillCount: 0,
        memoryCount: 0,
        sessionCount: 0,
        available: true,
        canAutomate: false,
      },
    ],
    catalog: {
      features: { messageIdentity: true, customAgents: true },
      defaults: { harnessId: 'standard', workspaceId: 'work', providerId: 'svc', model: 'm1' },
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
      workspaces: [
        { id: 'default', name: 'Default', path: '/tmp' },
        { id: 'work', name: `${hostName}的项目`, path: `/srv/${hostName}` },
      ],
      providers: [{ id: 'svc', name: 'Svc', kind: 'openai-compatible', models: ['m1'], defaultModel: 'm1' }],
    },
    device: {
      id: `device-${hostId[0]}`,
      name: 'Device',
      current: true,
      listener: hostId === MAC ? 'unix' : 'native-direct',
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
  }) as unknown as AppSnapshot
const hosts = {
  [MAC]: { base: '/link/api/', snapshot: snapshotOf(MAC, 'mac', session('a1', '本机的会话')) },
  [B]: { base: `/link/hosts/${B}/api/`, snapshot: snapshotOf(B, 'bravo', session('b1', '乙机的会话')) },
}
const detailOf = (task: TaskSummary, instanceId: string) =>
  ({
    summary: task,
    messages: [{ id: `${task.id}-m1`, requestId: `${task.id}-r1`, role: 'user', text: `${task.title}的第一句` }],
    approvals: [],
    liveText: '',
    cursor: 1,
    // Each read is newer than the last, so the page takes it as the Host's word.
    sync: { instanceId, revision: read.length },
  }) as unknown as TaskDetail
const computers: ComputerSummary[] = [
  { hostId: MAC, name: 'mac', local: true, state: 'online', apiVersion: HOST_API_VERSION },
  {
    hostId: B,
    name: 'bravo',
    local: false,
    state: 'online',
    apiVersion: HOST_API_VERSION,
    directoryVersion: 1,
    canRun: true,
    running: 0,
    waiting: [],
    projects: [{ id: 'work', name: 'bravo的项目' }],
    agents: [{ id: HELPER, name: 'bravo的助手', status: 'idle', available: true }],
    sessions: [{ taskId: 'b1', title: '乙机的会话', status: 'idle', updatedAt: time, project: { id: 'work', name: 'bravo的项目' } }],
  },
  { hostId: NEWER, name: 'newer', local: false, state: 'online', apiVersion: HOST_API_VERSION + 1 },
  { hostId: SILENT, name: 'silent', local: false, state: 'connecting' },
]

interface Sent {
  hostId: string
  path: string
  method: string
  body: Record<string, unknown> | undefined
  answer: (response: Response) => void
  lose: () => void
}
let sent: Sent[]
let read: string[]
/** Hosts that stopped answering. */
let silent: Set<string>
let root: Root
let container: HTMLElement
/** What main asks of the page: the menu bar, a notification, another computer's window. */
let navigate: (hostId: string, destination?: ComputerDestination) => void
/** The list of computers as main last told it. */
let list: (computers: ComputerSummary[]) => void
let subscriptions: number
const openWindow = vi.fn(async () => ({ ok: true }) as const)

function Page() {
  const harness = useHarness(false, { api: pageApi })
  return harness.snapshot ? createElement(AuthenticatedShell, { harness, snapshot: harness.snapshot }) : null
}
const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setPreference('sidebarLens', 'projects')
  setPreference('workView', 'chat')
  setPreference('classicNavigation', false)
  sent = []
  read = []
  silent = new Set()
  streams.clear()
  subscriptions = 0
  openWindow.mockClear()
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: {
      list: async () => ({ computers, complete: true }),
      subscribe: callback => {
        subscriptions += 1
        list = computers => callback({ computers, complete: true })
        return () => {}
      },
      open: openWindow,
      subscribeShellNavigate: callback => {
        navigate = callback
        return () => {}
      },
    },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'GET') read.push(url)
      if ([NEWER, SILENT].some(id => url.includes(id))) return new Promise<Response>(() => {})
      // The Mac's own base is a prefix of nothing else: another computer's requests name it first.
      const hostId = url.startsWith(hosts[B]!.base) ? B : MAC
      const { base, snapshot } = hosts[hostId]!
      if (silent.has(hostId)) return Promise.reject(new TypeError('Failed to fetch'))
      const path = url.slice(base.length)
      if ((init.method ?? 'GET') === 'GET') {
        if (path.startsWith('snapshot')) return Promise.resolve(Response.json(snapshot))
        const task = snapshot.tasks.find(item => path.startsWith(`tasks/${item.id}`))
        if (task) return Promise.resolve(Response.json(detailOf(task, snapshot.instanceId)))
        return new Promise<Response>(() => {})
      }
      return new Promise<Response>((resolve, reject) => {
        sent.push({
          hostId,
          path,
          method: init.method!,
          body: typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
          answer: resolve,
          lose: () => reject(new TypeError('Failed to fetch')),
        })
      })
    }),
  )
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(Page)))
  await settle()
  await act(async () => vi.dynamicImportSettled())
  await settle()
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  localStorage.clear()
  sessionStorage.clear()
  delete window.latchShell
  vi.unstubAllGlobals()
})

/** The Mac's shell is the page's frame; the workbench of another computer stands in it. */
const layer = () => container.querySelector<HTMLElement>('.app-shell[data-embedded-stage]')
const onStage = () => (container.querySelector('.app-shell[data-remote-stage]') ? 'bravo' : 'mac')
const press = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => (element as HTMLElement).click())
  await settle()
}

const mac = () => container.querySelector<HTMLElement>('.app-shell:not([data-embedded-stage])')!
const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLElement>('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)
const conversation = (scope: ParentNode) =>
  EditorView.findFromDOM(scope.querySelector<HTMLElement>('.workspace form.composer .cm-content')!)!
const start = (scope: ParentNode) => EditorView.findFromDOM(scope.querySelector<HTMLElement>('.workbench-home .cm-content')!)!
async function send(editor: EditorView, text: string) {
  // happy-dom reports a selection inside an editor while CodeMirror still updates it: type into it unfocused, unselected.
  await act(async () => {
    editor.contentDOM.blur()
    document.getSelection()?.removeAllRanges()
  })
  await act(async () => editor.dispatch({ changes: { from: 0, insert: text } }))
  await act(async () => {
    editor.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
}
const settings = () => document.querySelector<HTMLElement>('.settings-overlay')
const goToB = () => press(container.querySelector('[data-other-task="b1"]'))
const goToMac = () => press(mac().querySelector('.sidebar [data-task-id="a1"]'))

it('opens Settings over the computer on stage, on that computer, and closing it changes nothing else', async () => {
  await goToB()
  expect(onStage()).toBe('bravo')
  await press(mac().querySelector('.sidebar [data-testid="open-settings"]'))
  await act(async () => vi.dynamicImportSettled())
  await settle()
  expect(settings()).not.toBeNull()
  expect(onStage()).toBe('bravo')
  await press(settings()!.querySelector('[data-testid="close-settings"]'))
  expect(settings()).toBeNull()
  expect(onStage()).toBe('bravo')
  expect(layer()!.textContent).toContain('乙机的会话')
  // Whatever has been drawn meanwhile reads the one list main pushes.
  expect(subscriptions).toBe(1)
})

it('starts what the sidebar starts on the computer in front, and on this Mac once it is back', async () => {
  const open = () =>
    [...mac().querySelectorAll<HTMLElement>('.sidebar .session-item-main[aria-current="page"]')].map(
      row => row.dataset.taskId ?? row.dataset.otherTask,
    )
  await goToB()
  expect(open()).toEqual(['b1'])
  await press(button(mac().querySelector('.sidebar')!, '新建会话'))
  expect(onStage()).toBe('bravo')
  expect(start(layer()!)).not.toBeNull()
  // The session under a start page stays its computer's current row, which leads back to it.
  expect(open()).toEqual(['b1'])
  await send(start(layer()!), '在乙机上开始')
  expect(sent.map(item => item.hostId)).toEqual([B])
  await goToMac()
  expect(onStage()).toBe('mac')
  expect(open()).toEqual(['a1'])
  await press(button(mac().querySelector('.sidebar')!, '新建会话'))
  expect(onStage()).toBe('mac')
  expect(open()).toEqual(['a1'])
  await send(start(mac()), '在本机上开始')
  expect(sent.map(item => [item.hostId, item.body!.prompt])).toEqual([
    [B, '在乙机上开始'],
    [MAC, '在本机上开始'],
  ])
})

it('brings a computer that stops sharing its Agents back to its Code, says so, and leads 我的 Agent to this Mac’s', async () => {
  const place = () => mac().querySelector('.sidebar .space-switch [aria-checked="true"]')?.textContent
  await act(async () => navigate(B, { kind: 'agent', agentId: HELPER }))
  await settle()
  expect(onStage()).toBe('bravo')
  expect(place()).toBe('Agent 与聊天室')
  expect(layer()!.querySelector('.agents-page:not([hidden])')).not.toBeNull()

  const shared = hosts[B]!.snapshot
  const { customAgents: _, ...rest } = shared
  hosts[B]!.snapshot = { ...rest, revision: 2, device: { ...shared.device, dataScope: 'work' } }
  try {
    await act(async () => {
      list(computers.map(({ agents: _agents, ...item }) => item))
      for (const [url, handlers] of streams)
        if (url.startsWith(hosts[B]!.base))
          handlers.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId: shared.instanceId, revision: 2 }) })
    })
    await settle()
    expect(onStage()).toBe('bravo')
    expect(place()).toBe('项目与代码')
    expect(layer()!.querySelector('.agents-page:not([hidden])')).toBeNull()
    expect(layer()!.querySelector('.workbench-home')).not.toBeNull()
    expect(document.body.textContent).toContain('bravo 的 Agent 已不可见')
    // The button puts its place on the stage, and the only Agents left to show are this Mac's.
    await press(button(mac().querySelector('.sidebar .space-switch')!, 'Agent 与聊天室'))
    expect(onStage()).toBe('mac')
    expect(place()).toBe('Agent 与聊天室')
    expect(mac().querySelector('.agents-page:not([hidden])')).not.toBeNull()
    await press(button(mac().querySelector('.sidebar .sidebar-quick')!, '总览'))
    expect(onStage()).toBe('mac')
    expect(place()).toBe('Agent 与聊天室')
  } finally {
    hosts[B]!.snapshot = shared
  }
})

it('takes away what a computer withdrew while it stood behind this Mac, before anyone goes back there', async () => {
  const shared = hosts[B]!.snapshot
  await goToB()
  expect(layer()!.textContent).toContain('乙机的会话的第一句')
  await goToMac()
  expect(layer()!.textContent).toContain('乙机的会话的第一句')
  // Its own stream says nothing while it rests; main, which still follows that computer, does.
  hosts[B]!.snapshot = { ...shared, revision: 2, tasks: [], device: { ...shared.device, dataScope: 'work' } }
  try {
    await act(async () => list(computers.map(item => (item.hostId === B ? { ...item, generation: 2, sessions: [] } : item))))
    await settle()
    expect(layer()!.textContent).not.toContain('乙机的会话')
  } finally {
    hosts[B]!.snapshot = shared
  }
})

it('leaves the person where they asked from when the place is gone there, and tells a computer that cannot say', async () => {
  const place = () => mac().querySelector('.sidebar .space-switch [aria-checked="true"]')?.textContent
  const told = () => mac().querySelector<HTMLElement>('.computer-feedback[data-failed]')?.textContent
  await press(button(mac().querySelector('.sidebar .space-switch')!, 'Agent 与聊天室'))
  expect(place()).toBe('Agent 与聊天室')
  await act(async () => navigate(B, { kind: 'agent', agentId: HELPER.replace(/1$/u, '9') }))
  await settle()
  expect(onStage()).toBe('mac')
  expect(place()).toBe('Agent 与聊天室')
  expect(told()).toContain('目标已移除或权限已变更')
  // Not here, and its Host does not answer: nothing says it is gone.
  silent.add(B)
  await act(async () => navigate(B, { kind: 'session', taskId: 'b2' }))
  await settle()
  expect(onStage()).toBe('mac')
  expect(told()).toContain('未能打开 bravo')
})

it('opens a session this page has not read yet', async () => {
  const known = hosts[B]!.snapshot
  await goToB()
  await goToMac()
  hosts[B]!.snapshot = { ...known, revision: 2, tasks: [...known.tasks, session('b2', '刚开始的会话')] }
  try {
    await act(async () => navigate(B, { kind: 'session', taskId: 'b2' }))
    await settle()
    expect(mac().querySelector('.computer-feedback')).toBeNull()
    expect(onStage()).toBe('bravo')
    expect(layer()!.querySelector('[data-message-id="b2-m1"]')).not.toBeNull()
  } finally {
    hosts[B]!.snapshot = known
  }
})

it('keeps the choice of computer on the start page of one that stops answering', async () => {
  const picker = () => layer()!.querySelector<HTMLButtonElement>('[data-start-computer] button')
  await goToB()
  await press(button(mac().querySelector('.sidebar')!, '新建会话'))
  expect(picker()?.textContent).toContain('bravo')
  await act(async () => list(computers.map(item => (item.hostId === B ? { ...item, state: 'offline' as const } : item))))
  await settle()
  expect(onStage()).toBe('bravo')
  expect(picker()?.textContent).toContain('bravo')
  expect(picker()?.disabled).toBe(false)
})

it('keeps a message whose answer was lost on the computer it was sent to, and sends it again only there', async () => {
  await goToB()
  await send(conversation(layer()!), '发往乙机的消息')
  expect(sent).toHaveLength(1)
  await goToMac()
  await act(async () => sent[0]!.lose())
  await settle()
  const unknown = (scope: ParentNode) => scope.querySelector('.sending-message-status[data-state="unknown"]')
  expect(unknown(mac())).toBeNull()
  expect(mac().textContent).not.toContain('发往乙机的消息')
  await goToB()
  expect(unknown(layer()!)).not.toBeNull()
  await press(layer()!.querySelector('.workspace .pending-submission-actions button'))
  expect(sent).toHaveLength(2)
  expect(sent.map(item => [item.hostId, item.path, item.body!.requestId])).toEqual([
    [B, 'tasks/b1/prompt', sent[0]!.body!.requestId],
    [B, 'tasks/b1/prompt', sent[0]!.body!.requestId],
  ])
})

it('remembers what the sidebar folds as this Mac’s, whichever computer is in front', async () => {
  const kept = () => Object.fromEntries(Object.entries({ ...localStorage }).filter(([key]) => !key.includes(B)))
  await goToB()
  const before = kept()
  const project = mac().querySelector<HTMLElement>('.sidebar [data-task-id="a1"]')!.closest('.session-group')!
  await press(project.querySelector('.project-fold'))
  expect(project.querySelector('.project-fold')!.getAttribute('aria-expanded')).toBe('false')
  expect(kept()).not.toEqual(before)
  expect(Object.keys({ ...localStorage }).filter(key => key.includes(B) && /collaps|fold|group/iu.test(key))).toEqual([])
})

it('moves the stage of the computer in front with the sidebar’s edge as it is dragged, in the frame of the drag', async () => {
  await goToB()
  const stack = container.querySelector<HTMLElement>('.shell-stack')!
  const handle = mac().querySelector<HTMLElement>('.sidebar-resize')!
  const from = Number.parseFloat(stack.style.getPropertyValue('--stage-left'))
  const pointer = (type: string, clientX: number) =>
    handle.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, button: 0, clientX, clientY: 300 }))
  await act(async () => void pointer('pointerdown', from))
  // No render moves it: the drag writes the edge itself, once per frame.
  pointer('pointermove', from + 24)
  await new Promise(resolve => requestAnimationFrame(resolve))
  expect(stack.style.getPropertyValue('--stage-left')).toBe(`${from + 24}px`)
  expect(mac().style.getPropertyValue('--sidebar-width')).toBe(`${from + 24}px`)
  await act(async () => void pointer('pointerup', from + 24))
  await settle()
  expect(stack.style.getPropertyValue('--stage-left')).toBe(`${from + 24}px`)
})

it('reserves space in the shared sidebar only for the computer with a visible right panel', async () => {
  vi.stubGlobal('innerWidth', 2560)
  await act(async () => void window.dispatchEvent(new Event('resize')))
  const limit = () => Number(mac().querySelector('.sidebar-resize')!.getAttribute('aria-valuemax'))
  // The window frames the stage with 8px whichever computer stands on it, so its widths are counted the same for both.
  expect(mac().classList.contains('v3-frame')).toBe(true)
  await goToB()
  expect(limit()).toBe(2112)
  await press(button(layer()!, '侧边面板'))
  const right = layer()!.querySelector('.inspector-resize')!
  expect(right).toBeTruthy()
  const width = Number(right.getAttribute('aria-valuenow'))
  expect(width).toBeGreaterThan(0)
  expect(limit()).toBe(2112 - width)
  await goToMac()
  expect(limit()).toBe(2112)
  await goToB()
  expect(limit()).toBe(2112 - width)
})

it('offers a profile divider on another computer only while the profile occupies a column', async () => {
  const resize = async (width: number) => {
    vi.stubGlobal('innerWidth', width)
    await act(async () => void window.dispatchEvent(new Event('resize')))
    await settle()
  }
  await resize(1440)
  await act(async () => navigate(B, { kind: 'agent', agentId: HELPER }))
  await settle()
  await press(button(layer()!, 'bravo的助手 的资料'))
  const divider = () => layer()!.querySelector('.agent-chat-profile-resize')
  expect(divider()).toBeTruthy()
  await resize(900)
  expect(layer()!.querySelector('.agent-chat-profile-slot[data-open]')).toBeTruthy()
  expect(divider()).toBeNull()
  await resize(1440)
  expect(divider()).toBeTruthy()
})

it('takes nothing from a computer that answers in this Mac’s name', async () => {
  const honest = hosts[B]!.snapshot
  // What the page keeps of a Host, such as the last audit record it saw there, goes by the ID the snapshot states.
  hosts[B]!.snapshot = { ...honest, host: { ...honest.host, hostId: MAC } }
  try {
    await goToB()
    expect(onStage()).toBe('mac')
    expect(layer()).toBeNull()
    expect(mac().querySelector<HTMLElement>('.computer-feedback[data-failed]')?.textContent).toContain('未能打开 bravo')
    // Asked who it is and nothing more: neither its records nor its sessions.
    expect(new Set(read.filter(url => url.startsWith(hosts[B]!.base)))).toEqual(new Set([`${hosts[B]!.base}snapshot`]))
  } finally {
    hosts[B]!.snapshot = honest
  }
})

it('works with a computer of another version only in its own window, and tries one that has not answered', async () => {
  const feedback = () => mac().querySelector<HTMLElement>('.computer-feedback')
  await press(container.querySelector(`[data-other-computer="${NEWER}"] .device-select`))
  expect(onStage()).toBe('mac')
  expect(feedback()!.dataset.failed).toBe('')
  expect(read.filter(url => url.includes(NEWER))).toEqual([])
  await press(button(feedback()!, '在单独窗口打开'))
  expect(openWindow).toHaveBeenCalledExactlyOnceWith(NEWER, undefined)
  expect(feedback()).toBeNull()

  await press(container.querySelector(`[data-other-computer="${SILENT}"] .device-select`))
  // Its row is marked at once; that it is being opened is said when that takes longer than a moment.
  expect(container.querySelector(`[data-other-computer="${SILENT}"]`)!.hasAttribute('data-active')).toBe(true)
  expect(feedback()).toBeNull()
  await vi.waitFor(() => expect(feedback()).not.toBeNull())
  expect(feedback()!.dataset.failed).toBeUndefined()
  expect(feedback()!.getAttribute('role')).toBe('status')
  expect(feedback()!.textContent).toContain('silent')
  expect(read.some(url => url.startsWith(`/link/hosts/${SILENT}/api/`))).toBe(true)
  expect(openWindow).toHaveBeenCalledOnce()
  // Asking for another computer instead is no failure of the first.
  await goToB()
  expect(onStage()).toBe('bravo')
  expect(feedback()).toBeNull()
})

it('offers a retry on a computer that stopped answering, which asks the desktop app to look now', async () => {
  let answered: (() => void) | undefined
  const retryComputer = vi.fn(
    () =>
      new Promise<{ ok: boolean }>(resolve => {
        answered = () => resolve({ ok: true })
      }),
  )
  Object.assign(window.latchShell!.computers!, { retryComputer })
  const retry = () => container.querySelector<HTMLButtonElement>(`[data-other-retry="${SILENT}"]`)
  try {
    // Connecting is already a look under way: nothing to ask for.
    expect(retry()).toBeNull()
    await act(async () => list!(computers.map(item => (item.hostId === SILENT ? { ...item, state: 'offline' } : item))))
    expect(retry()?.textContent).toBe('重试')
    await press(retry())
    expect(retryComputer).toHaveBeenCalledExactlyOnceWith(SILENT)
    expect(retry()?.textContent).toBe('正在重试…')
    expect(retry()?.disabled).toBe(true)
    await act(async () => answered!())
    // Still silent: the button is back for another try. The list, not this answer, says when it returns.
    expect(retry()?.disabled).toBe(false)
    await act(async () => list!(computers.map(item => (item.hostId === SILENT ? { ...item, state: 'online' } : item))))
    expect(retry()).toBeNull()
  } finally {
    Reflect.deleteProperty(window.latchShell!.computers!, 'retryComputer')
    await act(async () => list!(computers))
  }
})

it('opens a session at the turn it was asked for, and says when that turn is gone', async () => {
  await act(async () => navigate(B, { kind: 'session', taskId: 'b1', messageId: 'b1-m1' }))
  await settle()
  expect(onStage()).toBe('bravo')
  expect(layer()!.querySelector('[data-message-id="b1-m1"]')).not.toBeNull()
  expect(document.body.textContent).not.toContain('原回合已不可用')
  await goToMac()
  await act(async () => navigate(B, { kind: 'session', taskId: 'b1', messageId: 'b1-gone' }))
  await settle()
  expect(onStage()).toBe('bravo')
  expect(document.body.textContent).toContain('原回合已不可用')
})

it('leaves what is open on this Mac alone when this Mac is asked for by name', async () => {
  await press(mac().querySelector('.sidebar [data-testid="open-settings"]'))
  await act(async () => vi.dynamicImportSettled())
  await settle()
  await act(async () => navigate(MAC))
  await settle()
  expect(settings()).not.toBeNull()
  // Asked for a place, the page goes there, and Settings gives way.
  await act(async () => navigate(B, { kind: 'session', taskId: 'b1' }))
  await settle()
  expect(settings()).toBeNull()
  expect(onStage()).toBe('bravo')
  await act(async () => navigate(MAC))
  await settle()
  expect(onStage()).toBe('mac')
})

it('shows 看板 again once this Mac is back in front, unless a place on it is asked for', async () => {
  const view = () => mac().dataset.view
  const board = () => press(button(mac().querySelector('.sidebar')!, '全局看板'))
  await board()
  expect(view()).toBe('board')
  await act(async () => navigate(B, { kind: 'session', taskId: 'b1' }))
  await settle()
  expect([onStage(), view()]).toEqual(['bravo', 'chat'])
  await act(async () => navigate(MAC))
  await settle()
  expect([onStage(), view()]).toEqual(['mac', 'board'])
  // The place is gone there: the person is still where they asked from.
  await act(async () => navigate(B, { kind: 'session', taskId: 'gone' }))
  await settle()
  expect([onStage(), view()]).toEqual(['mac', 'board'])
  expect(mac().querySelector('.computer-feedback[data-failed]')?.textContent).toContain('目标已移除或权限已变更')
  // A session of this Mac's opens as itself.
  await act(async () => navigate(B))
  await settle()
  await goToMac()
  expect([onStage(), view()]).toEqual(['mac', 'chat'])
  // 看板 is this Mac's: its switch leads there from another computer in one press.
  await goToB()
  await board()
  expect([onStage(), view()]).toEqual(['mac', 'board'])
})

it('opens a 待办 of the computer on stage there, with its session behind it, and leaves this Mac’s 看板 alone', async () => {
  const known = hosts[B]!.snapshot
  const item = {
    id: 'itm_AAAAAAAAAAAAAAAAAAAAAA',
    title: '乙机的待办',
    sessionIds: ['b1'],
    createdAt: time,
    updatedAt: time,
    revision: 1,
    board: { group: 'attention' },
  }
  const { features } = known.catalog!
  const saved = {
    ...known,
    items: [item],
    catalog: { ...known.catalog!, features: { ...features, workItems: true } },
  } as AppSnapshot
  hosts[B]!.snapshot = saved
  const view = () => layer()!.dataset.view
  try {
    // A session of a saved project leads to its 待办 there, still on that computer.
    await goToB()
    await press(layer()!.querySelector('.topbar-item'))
    await act(async () => vi.dynamicImportSettled())
    await settle()
    expect([onStage(), view(), layer()!.dataset.project]).toEqual(['bravo', 'chat', 'work'])
    // One without a project has only the board's page.
    hosts[B]!.snapshot = { ...saved, tasks: saved.tasks.map(task => ({ ...task, workspaceId: 'default' })) }
    await goToMac()
    await goToB()
    await press(layer()!.querySelector('.topbar-item'))
    await act(async () => vi.dynamicImportSettled())
    await settle()
    expect([onStage(), view(), mac().dataset.view]).toEqual(['bravo', 'board', 'chat'])
    expect(layer()!.querySelector('.item-page')?.getAttribute('aria-label')).toContain('乙机的待办')
    // The computer's mark stays in the title row: it leads to the other computers.
    expect(layer()!.querySelector('.titlebar .head-computer')?.textContent).toContain('bravo')
    await press(layer()!.querySelector('.item-page-back'))
    expect([onStage(), view()]).toEqual(['bravo', 'chat'])
    expect(layer()!.querySelector('.item-page')).toBeNull()
    // Its row in the sidebar leads back to the session as well.
    await press(layer()!.querySelector('.topbar-item'))
    expect(view()).toBe('board')
    await goToB()
    expect(view()).toBe('chat')
    // What its start page says waits is the window's number, and leads to the one list, here on what is that computer's.
    await press(button(mac().querySelector('.sidebar')!, '新建会话'))
    const waits = () => layer()!.querySelector<HTMLElement>('.start-count[data-group="attention"]')
    expect(waits()!.querySelector('.start-count-value')?.textContent).toBe(
      mac().querySelector('.sidebar [aria-label^="需要你"] .rail-count, .work-rail [aria-label="需要你"] .rail-count')?.textContent,
    )
    await press(waits())
    expect([onStage(), layer()!.querySelector('.work-inbox') !== null]).toEqual(['bravo', true])
    // What is under way there is on 看板, which is this Mac's and shows that computer's then.
    hosts[B]!.snapshot = {
      ...saved,
      items: [{ ...item, board: { group: 'running' } }],
      tasks: saved.tasks.map(task => ({ ...task, workspaceId: 'default' })),
    } as AppSnapshot
    await goToMac()
    await goToB()
    await press(button(mac().querySelector('.sidebar')!, '新建会话'))
    await press(layer()!.querySelector('.start-count[data-group="running"]'))
    expect([onStage(), mac().dataset.view]).toEqual(['mac', 'board'])
    expect(mac().querySelector('.work-board-computers [aria-pressed="true"]')?.textContent).toBe('bravo')
  } finally {
    hosts[B]!.snapshot = known
  }
})

it('keeps the rows of this Mac’s drafts while another computer is in front, and leads back to the one pressed', async () => {
  const known = hosts[MAC]!.snapshot
  hosts[MAC]!.snapshot = {
    ...known,
    catalog: {
      ...known.catalog!,
      projectFolders: { max: 8 },
      workspacePages: [PLUGIN_MARKETPLACE_PAGE],
      workspaces: [...known.catalog!.workspaces, { id: 'side', name: '另一个项目', path: '/srv/side' }],
    },
  } as AppSnapshot
  await act(async () => root.unmount())
  root = createRoot(container)
  try {
    await act(async () => root.render(createElement(Page)))
    await settle()
    await act(async () => vi.dynamicImportSettled())
    await settle()
    const drafts = () =>
      [...mac().querySelectorAll('.sidebar .project-draft')].map(row => [
        row.closest<HTMLElement>('[data-shelf]')!.dataset.shelf,
        row.getAttribute('aria-current'),
      ])
    const write = (text: string) => act(async () => start(mac()).dispatch({ changes: { from: 0, insert: text } }))
    const row = (id: string) => mac().querySelector(`.sidebar [data-shelf="project:${id}"] .project-draft`)
    await press(button(mac(), '在 mac的项目 中新建会话'))
    await act(async () => vi.dynamicImportSettled())
    await settle()
    await write('主项目的草稿')
    // Going to another project's page and starting there puts the first draft aside, with a row of its own.
    await press(button(mac(), '打开项目 另一个项目'))
    await act(async () => vi.dynamicImportSettled())
    await settle()
    await press(mac().querySelector('.pj-direct .pj-empty button'))
    await write('另一份草稿')
    const here = [
      ['project:work', null],
      ['project:side', 'page'],
    ]
    expect(drafts()).toEqual(here)
    await goToB()
    expect(onStage()).toBe('bravo')
    expect(drafts()).toEqual([
      ['project:work', null],
      ['project:side', null],
    ])
    expect(mac().querySelector('.sidebar [aria-current="page"]')?.getAttribute('data-other-task')).toBe('b1')
    await press(row('side'))
    expect([onStage(), start(mac()).state.doc.toString()]).toEqual(['mac', '另一份草稿'])
    expect(drafts()).toEqual(here)
    await goToB()
    await press(row('work'))
    expect([onStage(), start(mac()).state.doc.toString()]).toEqual(['mac', '主项目的草稿'])
    // 看板 beside the rail moves no row and marks none. 插件市场 over the start page takes that one's row from the list,
    // and 看板 opened from there leaves the list as it finds it. Going elsewhere and back changes none of this.
    const aside = [['project:side', null]]
    const kept = [['project:work', null], ...aside]
    for (const [over, rows] of [
      ['全局看板', kept],
      ['插件市场', aside],
      ['全局看板', aside],
    ] as const) {
      await press(button(mac().querySelector('.sidebar')!, over))
      expect([over, drafts()]).toEqual([over, rows])
      await act(async () => navigate(B))
      await settle()
      expect([over, onStage(), drafts()]).toEqual([over, 'bravo', rows])
      await act(async () => navigate(MAC))
      await settle()
      expect([over, onStage(), drafts()]).toEqual([over, 'mac', rows])
    }
  } finally {
    hosts[MAC]!.snapshot = known
  }
})

it('keeps the links under this Mac’s open project in the classic list while another computer is in front', async () => {
  const known = hosts[MAC]!.snapshot
  hosts[MAC]!.snapshot = {
    ...known,
    catalog: { ...known.catalog!, projectFolders: { max: 8 }, workspacePages: [PLUGIN_MARKETPLACE_PAGE] },
  } as AppSnapshot
  setPreference('classicNavigation', true)
  await act(async () => root.unmount())
  root = createRoot(container)
  try {
    await act(async () => root.render(createElement(Page)))
    await settle()
    const shelf = () => mac().querySelector('.sidebar [data-shelf="project:work"]')!
    const rows = () => [...shelf().querySelectorAll('button')].map(row => row.getAttribute('aria-label') ?? row.textContent)
    const current = () => [...shelf().querySelectorAll('[aria-current="page"]')].map(row => row.className)
    await press(button(mac(), '打开项目 mac的项目'))
    const open = rows()
    expect(open).toContain('打开项目')
    expect(current()).toHaveLength(1)
    await goToB()
    expect([onStage(), rows(), current()]).toEqual(['bravo', open, []])
    expect(container.querySelectorAll('.sidebar [data-other-computer] [aria-current="page"]').length).toBeGreaterThan(0)
    await act(async () => navigate(MAC))
    await settle()
    expect([onStage(), rows()]).toEqual(['mac', open])
    expect(current()).toHaveLength(1)
    // 插件市场 over that page takes its links from the list; they stay away while it gives way.
    await press(button(mac().querySelector('.sidebar')!, '插件市场'))
    const covered = rows()
    expect(covered).not.toContain('打开项目')
    await act(async () => navigate(B))
    await settle()
    expect([onStage(), rows()]).toEqual(['bravo', covered])
  } finally {
    hosts[MAC]!.snapshot = known
  }
})

it('gives the Dock its numbers while the workbench of this Mac stands, and says when it leaves the window', async () => {
  const dock = { needsYou: vi.fn(), unread: vi.fn(), leave: vi.fn() }
  const show = (page: typeof Page | null) => act(async () => root.render(page && createElement(page)))
  await show(null)
  Object.assign(window.latchShell!, { notifications: { ...dock, subscribe: () => () => {} } })
  await show(Page)
  await settle()
  expect(dock.needsYou).toHaveBeenLastCalledWith(0, 0)
  expect(dock.unread).toHaveBeenCalled()
  // Another computer's workbench comes and goes in the same window: the numbers are this Mac's page's all along.
  await act(async () => navigate(B, { kind: 'session', taskId: 'b1' }))
  await settle()
  expect(onStage()).toBe('bravo')
  await goToMac()
  expect(dock.leave).not.toHaveBeenCalled()
  // Signed out, revoked or locked, the window stays and the workbench does not.
  await show(null)
  expect(dock.leave).toHaveBeenCalledOnce()
  const said = dock.needsYou.mock.calls.length
  await show(Page)
  await settle()
  expect(dock.needsYou.mock.calls.length).toBeGreaterThan(said)
})

it('opens 「需要你」 of this Mac when the menu bar asks for it, from wherever the window stands', async () => {
  await goToB()
  expect(onStage()).toBe('bravo')
  await act(async () => navigate(MAC, { kind: 'inbox' }))
  await settle()
  await act(async () => vi.dynamicImportSettled())
  await settle()
  expect(onStage()).toBe('mac')
  expect(mac().querySelector('.inbox-empty, .inbox-grid')).not.toBeNull()
})
