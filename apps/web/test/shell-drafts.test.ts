// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { App } from '../src/App.tsx'
import { pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'
import { draftsKey } from '../src/core/sessionDrafts.ts'
import { setPreference } from '../src/preferences.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

/** How often each of the shell's parts ran its render function, through wrappers that keep their memo comparisons. */
const renders = vi.hoisted(() => {
  const counts = new Map<string, number>()
  const counted = async <T>(name: string, component: T): Promise<T> => {
    const { memo } = await import('react')
    const bump = () => counts.set(name, (counts.get(name) ?? 0) + 1)
    const memoized = component as { $$typeof?: symbol; type?: (props: object) => unknown; compare?: null }
    if (memoized.$$typeof === Symbol.for('react.memo')) {
      const inner = memoized.type!
      return memo((props: object) => {
        bump()
        return inner(props) as never
      }, memoized.compare ?? undefined) as T
    }
    const plain = component as (props: object) => unknown
    return ((props: object) => {
      bump()
      return plain(props)
    }) as T
  }
  return { counts, counted }
})
vi.mock('../src/shell/AppShell.tsx', async original => {
  const module = await original<typeof import('../src/shell/AppShell.tsx')>()
  return { ...module, AppShell: await renders.counted('AppShell', module.AppShell) }
})
vi.mock('../src/shell/TitleBar.tsx', async original => {
  const module = await original<typeof import('../src/shell/TitleBar.tsx')>()
  return { ...module, TitleBar: await renders.counted('TitleBar', module.TitleBar) }
})
vi.mock('../src/components/Sidebar.tsx', async original => {
  const module = await original<typeof import('../src/components/Sidebar.tsx')>()
  return { ...module, Sidebar: await renders.counted('Sidebar', module.Sidebar) }
})
vi.mock('../src/shell/ConversationView.tsx', async original => {
  const module = await original<typeof import('../src/shell/ConversationView.tsx')>()
  return { ...module, ConversationView: await renders.counted('ConversationView', module.ConversationView) }
})
vi.mock('../src/components/Transcript.tsx', async original => {
  const module = await original<typeof import('../src/components/Transcript.tsx')>()
  return { ...module, Transcript: await renders.counted('Transcript', module.Transcript) }
})
vi.mock('../src/shell/RightPanel.tsx', async original => {
  const module = await original<typeof import('../src/shell/RightPanel.tsx')>()
  return { ...module, RightPanel: await renders.counted('RightPanel', module.RightPanel) }
})

const time = '2026-12-08T00:00:00.000Z'
const summary = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id,
  title: `会话 ${id}`,
  status: 'idle',
  updatedAt: time,
  ...extra,
})
const detailOf = (task: TaskSummary): TaskDetail => ({
  summary: task,
  messages: [
    { id: `${task.id}-u`, requestId: 'r1', role: 'user', text: '第一个问题' },
    { id: `${task.id}-a`, requestId: 'r1', role: 'assistant', text: '## 回复\n\n- 改了 `a.ts`' },
  ] as TaskDetail['messages'],
  approvals: [],
  liveText: '',
  cursor: 2,
  sync: { instanceId: 'host', revision: 1 },
})
const snapshotOf = (tasks: TaskSummary[], dataScope = 'all'): AppSnapshot =>
  ({
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision: 1,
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
    },
    device: {
      id: 'device-1',
      name: 'Device',
      current: true,
      listener: 'loopback-tcp',
      scopes: ['view', 'run'],
      status: 'active',
      dataScope,
      renewAfter: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      fingerprint: '',
      pairedBy: { method: 'invitation' },
    },
  }) as unknown as AppSnapshot

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  api.mockReset()
})

const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}

/** The whole app against a Host that answers with `host.snapshot` and each listed session's detail. */
async function mountApp(tasks: TaskSummary[], selected: string, options?: { agents: boolean; prepare?: (snapshot: AppSnapshot) => void }) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Nothing in these tests may reach the network.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  const host = { snapshot: snapshotOf(tasks) }
  if (options?.agents && host.snapshot.catalog?.features) {
    host.snapshot.catalog.features.customAgents = true
    host.snapshot.customAgents = []
  }
  options?.prepare?.(host.snapshot)
  api.mockImplementation(async (path: string) => {
    if (path === 'snapshot') return host.snapshot
    const id = /^tasks\/([^/?]+)(?:\?.*)?$/u.exec(path)?.[1]
    const task = host.snapshot.tasks.find(item => item.id === id)
    if (task) return detailOf(task)
    return new Promise(() => {})
  })
  let handlers: EventStreamHandlers | undefined
  vi.mocked(connectEventStream).mockImplementation((_url, next) => {
    handlers = next
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  })
  sessionStorage.setItem(`latch.selected.${location.origin}.device-1`, selected)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(App)))
  // Authentication starts the shell import. Wait for its commit before locating the draft editor.
  await act(async () => vi.dynamicImportSettled())
  await settle()
  // The first commit of the shell waits for the connection.
  await act(async () => handlers?.onOpen())
  await settle()
  return {
    host,
    refresh: async () => {
      const { instanceId, revision } = host.snapshot
      await act(async () => handlers?.onEvent({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId, revision }) }))
      await settle()
    },
    resync: async () => {
      await act(async () => handlers?.onOpen())
      await settle()
    },
  }
}

function wideViewport() {
  ;(window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport({
    width: 1600,
    height: 1000,
  })
}

const overview = () => container!.querySelector<HTMLElement>('.agents-page')
const editor = (): EditorView => {
  const content = container!.querySelector<HTMLElement>('.cm-content')
  expect(content).not.toBeNull()
  return EditorView.findFromDOM(content!)!
}
const type = async (text: string) => {
  for (const char of text) {
    const view = editor()
    await act(async () => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: char }, selection: { anchor: view.state.doc.length + 1 } })
    })
  }
}
const open = async (id: string) => {
  const row = container!.querySelector<HTMLElement>(`.session-item-main[data-task-id="${id}"]`)
  expect(row).not.toBeNull()
  await act(async () => row!.click())
  await settle()
}
const storedDrafts = (): Record<string, { text: string; private: boolean }> => {
  dispatchEvent(new Event('pagehide'))
  const raw = localStorage.getItem(draftsKey(location.origin, 'device-1'))
  return Object.fromEntries(raw ? (JSON.parse(raw) as { drafts: Array<[string, { text: string; private: boolean }]> }).drafts : [])
}

it("keeps each session's draft through a switch, and stores each under its own session", async () => {
  await mountApp([summary('s1'), summary('s2')], 's1')
  await type('给会话一')
  await open('s2')
  expect(editor().state.doc.toString()).toBe('')
  await type('给会话二')
  await open('s1')
  expect(editor().state.doc.toString()).toBe('给会话一')
  const drafts = storedDrafts()
  expect(drafts.s1?.text).toBe('给会话一')
  expect(drafts.s2?.text).toBe('给会话二')
  expect(Object.values(drafts).filter(draft => draft.text.includes('给会话'))).toHaveLength(2)
})

it('skips a removed visit and the duplicate page behind it when going back and forward', async () => {
  wideViewport()
  const { host, refresh } = await mountApp([summary('s1'), summary('s2'), summary('s3')], 's1')
  await type('first')
  await open('s2')
  await type('second')
  await open('s3')
  await open('s2')
  host.snapshot = { ...snapshotOf([summary('s1'), summary('s2'), summary('s3', { archived: true })]), revision: 2 }
  await refresh()
  expect(container!.querySelector('.session-item-main[data-task-id="s3"]')).toBeNull()
  expect(editor().state.doc.toString()).toBe('second')
  const controls = () => container!.querySelectorAll<HTMLButtonElement>('.work-travel button')
  const travel = async (index: number) => {
    const action = controls()[index]
    expect(action?.getAttribute('aria-disabled')).toBeNull()
    await act(async () => action!.click())
    await settle()
  }
  await travel(0)
  expect(container!.querySelector('.session-item-main[aria-current="page"]')?.getAttribute('data-task-id')).toBe('s1')
  expect(editor().state.doc.toString()).toBe('first')
  await travel(1)
  expect(editor().state.doc.toString()).toBe('second')
  expect(controls()[1]?.getAttribute('aria-disabled')).toBe('true')
})

it('keeps the open session and each project’s direct draft separate when explicitly switching starts', async () => {
  wideViewport()
  const { host, resync } = await mountApp([summary('s1')], 's1')
  const catalog = host.snapshot.catalog!
  host.snapshot = {
    ...host.snapshot,
    revision: 2,
    catalog: {
      ...catalog,
      projectFolders: { max: 8 },
      workspaces: [...catalog.workspaces, { id: 'alpha', name: 'Alpha', path: '/alpha' }, { id: 'beta', name: 'Beta', path: '/beta' }],
    },
  }
  await resync()
  await type('Open conversation')
  const click = async (selector: string) => {
    const button = container!.querySelector<HTMLButtonElement>(selector)
    expect(button, selector).not.toBeNull()
    await act(async () => button!.click())
    await act(async () => vi.dynamicImportSettled())
    await settle()
  }
  const home = () => EditorView.findFromDOM(container!.querySelector<HTMLElement>('.workbench-home .cm-content')!)!
  const write = async (text: string) => {
    expect(home().state.doc.toString()).toBe('')
    await act(async () => home().dispatch({ changes: { from: 0, insert: text } }))
  }
  await click('.project-open[aria-label$="Alpha"]')
  await write('First draft')
  expect(container!.querySelector('.sidebar .project-draft')).toBeNull()
  await click('.project-open[aria-label$="Beta"]')
  expect(container!.querySelectorAll('.pj-direct .pj-empty button')).toHaveLength(2)
  await click('.pj-direct .pj-empty button')
  await write('Second draft')
  expect(container!.querySelectorAll('.sidebar [aria-current="page"]')).toHaveLength(0)
  expect(container!.querySelectorAll('.sidebar .project-draft')).toHaveLength(1)
  const parked = '.project-draft:not([aria-current])'
  await click(parked)
  expect(home().state.doc.toString()).toBe('First draft')
  expect(storedDrafts()['']).toMatchObject({ text: 'First draft', workspaceId: 'alpha' })
  await click(parked)
  expect(home().state.doc.toString()).toBe('Second draft')
  expect(storedDrafts()['']).toMatchObject({ text: 'Second draft', workspaceId: 'beta' })
  await open('s1')
  expect(editor().state.doc.toString()).toBe('Open conversation')
})

it('switches empty new-session project targets without inserting a draft row or re-rendering the sidebar', async () => {
  wideViewport()
  const { host, resync } = await mountApp([summary('s1')], 's1')
  const catalog = host.snapshot.catalog!
  host.snapshot = {
    ...host.snapshot,
    revision: 2,
    catalog: {
      ...catalog,
      projectFolders: { max: 8 },
      workspaces: [...catalog.workspaces, { id: 'alpha', name: 'Alpha', path: '/alpha' }, { id: 'beta', name: 'Beta', path: '/beta' }],
    },
  }
  await resync()
  await type('Keep open draft')
  const startIn = async (project: string) => {
    const button = container!.querySelector<HTMLButtonElement>(`[data-shelf="project:${project}"] .shelf-actions button`)
    expect(button, project).not.toBeNull()
    await act(async () => button!.click())
    await act(async () => vi.dynamicImportSettled())
    await settle()
  }
  await startIn('alpha')
  expect(container!.querySelector('.workbench-home')).not.toBeNull()
  expect(container!.querySelector('.sidebar .project-draft')).toBeNull()
  expect(container!.querySelectorAll('.sidebar [aria-current="page"]')).toHaveLength(0)

  renders.counts.clear()
  await startIn('beta')
  expect(container!.querySelector('.sidebar .project-draft')).toBeNull()
  expect(renders.counts.get('Sidebar') ?? 0).toBe(0)
  expect(renders.counts.get('Transcript') ?? 0).toBe(0)

  await open('s1')
  expect(editor().state.doc.toString()).toBe('Keep open draft')
  expect(container!.querySelector('.session-item-main[aria-current="page"]')?.getAttribute('data-task-id')).toBe('s1')
})

it("drops a private session's draft from storage once the device may no longer see private data", async () => {
  const { host, resync } = await mountApp([summary('s1'), summary('p1', { agentPrivate: true })], 'p1')
  await type('私密的草稿')
  expect(storedDrafts().p1).toMatchObject({ text: '私密的草稿', private: true })
  host.snapshot = snapshotOf(host.snapshot.tasks, 'project')
  await resync()
  expect(container!.textContent).not.toContain('私密的草稿')
  expect(JSON.stringify(storedDrafts())).not.toContain('私密的草稿')
})

const spaceButton = (index: number) => container!.querySelectorAll<HTMLButtonElement>('.space-switch [role="radio"]')[index]

function expectSpaceSwitch(index: number) {
  expect(spaceButton(index).getAttribute('aria-checked')).toBe('true')
  for (const part of ['TitleBar', 'Sidebar', 'ConversationView']) expect(renders.counts.get(part), part).toBe(1)
}

it('opens a list’s own place from its button and keeps the draft of the conversation under it', async () => {
  wideViewport()
  await mountApp([summary('s1')], 's1', { agents: true })
  await type('留下草稿')
  const draft = editor()
  for (const index of [1, 0, 1]) {
    renders.counts.clear()
    await act(async () => spaceButton(index).click())
    await settle()
    expectSpaceSwitch(index)
    // The place takes the stage; the conversation stays mounted under it, its draft untouched, and is back with its list.
    expect(overview()?.hidden).toBe(index === 0)
    expect(draft.dom.isConnected).toBe(true)
    expect(draft.state.doc.toString()).toBe('留下草稿')
    expect(draft.dom.closest('[hidden], [inert]') === null).toBe(index === 0)
    if (index === 0) expect(editor()).toBe(draft)
    // Covered, the transcript stops following its stream, and follows it again in front: one render, never two.
    expect(renders.counts.get('Transcript')).toBe(1)
  }
})

it('renders the title, sidebar and conversation only once per local Code and Agent switch', async () => {
  wideViewport()
  // Keyboard navigation focuses the rail's primary action, whose tooltip uses the native Popover API.
  if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: vi.fn(), hidePopover: vi.fn() })
  await mountApp([summary('s1')], 's1', { agents: true })
  expect(overview()).toBeNull()
  for (const index of [1, 0, 1]) {
    // The space shortcuts navigate the main view as well as the list.
    const key = String(index + 1)
    const shortcut = new KeyboardEvent('keydown', { code: 'Digit' + key, key, metaKey: true, shiftKey: true, cancelable: true })
    renders.counts.clear()
    await act(async () => {
      window.dispatchEvent(shortcut)
    })
    await settle()
    expect(shortcut.defaultPrevented).toBe(true)
    expectSpaceSwitch(index)
    expect(overview()?.hidden).toBe(index === 0)
  }
})

it('renders the composer for each keystroke, and the shell around it at most once', async () => {
  // Wide enough for the right panel to stand beside the conversation once opened.
  wideViewport()
  renders.counts.clear()
  await mountApp([summary('s1'), summary('s2')], 's1')
  expect(renders.counts.get('RightPanel')).toBeUndefined()
  const toggle = container!.querySelector<HTMLElement>('.workbench-pane-controls button')
  expect(toggle).not.toBeNull()
  await act(async () => toggle!.click())
  await settle()
  const parts = ['AppShell', 'TitleBar', 'Sidebar', 'ConversationView', 'Transcript', 'RightPanel']
  for (const part of parts) expect(renders.counts.get(part), part).toBeGreaterThan(0)
  renders.counts.clear()
  await type('把这个按钮改成幽灵样式然后跑一下测试吧')
  expect(editor().state.doc.toString()).toBe('把这个按钮改成幽灵样式然后跑一下测试吧')
  // Only the input going from empty to written is the shell's business, and the transcript's props stay the same then.
  for (const part of parts) expect(renders.counts.get(part) ?? 0, part).toBeLessThanOrEqual(1)
  expect(renders.counts.get('Transcript') ?? 0).toBe(0)
})

it("keeps the right panel shut on untouched sessions and remembers each session's opened panel across switches", async () => {
  wideViewport()
  await mountApp([summary('s1'), summary('s2')], 's1')
  const panelStorageKeys = () => Object.keys(localStorage).filter(key => key.startsWith('latch.panel-tabs.'))
  const shell = () => container!.querySelector<HTMLElement>('.app-shell')!
  expect(shell().getAttribute('data-inspector')).toBeNull()
  expect(container!.querySelector('.session-overview')).toBeNull()
  expect(panelStorageKeys()).toEqual([])

  const toggle = container!.querySelector<HTMLElement>('.workbench-pane-controls button')!
  await act(async () => toggle.click())
  await settle()
  expect(shell().getAttribute('data-inspector')).toBe('open')
  expect(container!.querySelector('.session-overview')).toBeNull()
  expect(panelStorageKeys()).toHaveLength(1)

  // Closing an empty panel cleans up its storage entry instead of consuming an LRU slot.
  await act(async () => toggle.click())
  await settle()
  expect(shell().getAttribute('data-inspector')).toBeNull()
  expect(panelStorageKeys()).toEqual([])

  await act(async () => toggle.click())
  await settle()
  const overviewChoice = container!.querySelector<HTMLElement>('.panel-empty-choice[aria-keyshortcuts="O"]')
  expect(overviewChoice).not.toBeNull()
  await act(async () => overviewChoice!.click())
  await settle()
  expect(container!.querySelector('.session-overview')).not.toBeNull()

  // Another untouched session stays shut; returning to s1 restores its open overview.
  await open('s2')
  expect(shell().getAttribute('data-inspector')).toBeNull()
  expect(container!.querySelector('.session-overview')).toBeNull()

  await open('s1')
  expect(shell().getAttribute('data-inspector')).toBe('open')
  expect(container!.querySelector('.session-overview')).not.toBeNull()
})

it("starts what is typed to an Agent as its task from beside send, and records the person's press in the chat", async () => {
  wideViewport()
  const agentId = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
  const chat = summary('chat', { agent: { customAgentId: agentId }, agentPrivate: true } as Partial<TaskSummary>)
  const code = summary('code', { title: '修复重试计时', status: 'running' })
  const { host, refresh } = await mountApp([chat, code], 'chat', {
    agents: true,
    prepare(snapshot) {
      Object.assign(snapshot.catalog!.features!, { singleAgentChat: true, agentDirectDispatch: true, handoffs: true })
      Object.assign(snapshot.device, { id: 'dev_' + 'a'.repeat(22) })
      Object.assign(snapshot, {
        customAgents: [
          {
            id: agentId,
            name: 'Coordinator',
            description: '',
            avatar: { kind: 'text', text: 'C' },
            harnessId: 'standard',
            mode: 'agent',
            available: true,
            canDispatchCode: true,
            defaultProjectId: 'shop',
            revision: 1,
            updatedAt: time,
          },
        ],
        agentChats: { [agentId]: { state: 'ready', sessionId: 'chat' } },
      })
      snapshot.catalog!.workspaces.push({ id: 'shop', name: 'Shop', path: '/shop' } as never)
      sessionStorage.setItem(`latch.selected.${location.origin}.${snapshot.device.id}`, 'chat')
    },
  })
  const answer = api.getMockImplementation()!
  const made = {
    id: 'hf_1',
    requestId: 'request-1',
    sourceSessionId: 'chat',
    targetSessionId: 'code',
    target: { kind: 'new', projectId: 'shop' },
    status: 'started',
    returnScope: 'summary',
    direct: true,
    requirements: '修复重试计时',
    locale: 'zh-CN',
    createdAt: time,
    updatedAt: time,
  }
  const pressed: unknown[] = []
  api.mockImplementation(async (path, init) => {
    if (path === `custom-agents/${agentId}/dispatch`) {
      pressed.push((init as { body: unknown }).body)
      return made as never
    }
    if (path.startsWith(`custom-agents/${agentId}/dispatch?`))
      return {
        basis: 'a'.repeat(64),
        review: {
          catalog: {
            defaultHarnessId: 'standard',
            harnesses: [{ id: 'standard', label: 'Standard', models: [], permissions: [], efforts: [] }],
          },
          tasks: [
            {
              id: 'code-0',
              project: 'Shop',
              goal: '',
              worktree: false,
              worktreeSupported: true,
              returnScope: 'summary',
              roles: [{ id: 'worker', name: 'worker', profile: { harnessId: 'standard' } }],
            },
          ],
          canRemember: true,
        },
      } as never
    if (path.startsWith('handoffs?')) return { handoffs: pressed.length ? [made] : [] } as never
    return answer(path, init)
  })
  await type('修复重试计时')
  const entry = container!.querySelector<HTMLButtonElement>('.composer-dispatch')!
  expect(entry.getAttribute('aria-disabled')).toBeNull()
  await act(async () => entry.click())
  await settle()
  const dialog = document.querySelector<HTMLElement>('.agent-dispatch-dialog')!
  expect(dialog.querySelector('textarea')!.value).toBe('修复重试计时')
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[data-variant="primary"]')!.click())
  await settle()
  expect(pressed).toEqual([expect.objectContaining({ projectId: 'shop', requirements: '修复重试计时', basis: 'a'.repeat(64) })])
  // The words became the task, not a message, so the input is empty and nothing was sent.
  expect(document.querySelector('.agent-dispatch-dialog')).toBeNull()
  expect(editor().state.doc.toString()).toBe('')
  expect(api.mock.calls.some(([path]) => path === 'tasks/chat/prompt')).toBe(false)
  host.snapshot = {
    ...host.snapshot,
    revision: 2,
    handoffs: [
      {
        id: made.id,
        sourceSessionId: 'chat',
        targetSessionId: 'code',
        status: 'started',
        returnScope: 'summary',
        agentDispatched: true,
        direct: true,
        updatedAt: time,
      },
    ],
  }
  await refresh()
  expect(container!.querySelector('[data-direct-dispatch="hf_1"]')?.textContent).toContain('You started a task修复重试计时')
})

it('gives an Agent nobody has talked with its first task from the first-chat input, then opens the chat it made', async () => {
  wideViewport()
  const agentId = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
  const chat = summary('chat', { title: '修复重试计时', agent: { customAgentId: agentId }, agentPrivate: true } as Partial<TaskSummary>)
  const { host, refresh } = await mountApp([summary('s1')], 's1', {
    agents: true,
    prepare(snapshot) {
      Object.assign(snapshot.catalog!.features!, { singleAgentChat: true, agentDirectDispatch: true, handoffs: true })
      Object.assign(snapshot.device, { id: 'dev_' + 'a'.repeat(22) })
      Object.assign(snapshot, {
        customAgents: [
          {
            id: agentId,
            name: 'Coordinator',
            description: '',
            avatar: { kind: 'text', text: 'C' },
            harnessId: 'standard',
            mode: 'agent',
            available: true,
            canDispatchCode: true,
            defaultProjectId: 'shop',
            revision: 1,
            updatedAt: time,
          },
        ],
        agentChats: { [agentId]: { state: 'empty' } },
      })
      snapshot.catalog!.workspaces.push({ id: 'shop', name: 'Shop', path: '/shop' } as never)
    },
  })
  const answer = api.getMockImplementation()!
  let settlePress!: (made: unknown) => void
  api.mockImplementation(async (path, init) => {
    if (path === `custom-agents/${agentId}/dispatch`) return new Promise(resolve => (settlePress = resolve)) as never
    if (path.startsWith(`custom-agents/${agentId}/dispatch?`))
      return {
        basis: 'a'.repeat(64),
        review: {
          catalog: {
            defaultHarnessId: 'standard',
            harnesses: [{ id: 'standard', label: 'Standard', models: [], permissions: [], efforts: [] }],
          },
          tasks: [
            {
              id: 'code-0',
              project: 'Shop',
              goal: '',
              worktree: false,
              worktreeSupported: true,
              returnScope: 'summary',
              roles: [{ id: 'worker', name: 'worker', profile: { harnessId: 'standard' } }],
            },
          ],
          canRemember: true,
        },
      } as never
    return answer(path, init)
  })
  await act(async () => spaceButton(1).click())
  await settle()
  await act(async () => container!.querySelector<HTMLElement>(`[data-agent-id="${agentId}"]`)!.click())
  await settle()
  // Written in the form itself, so the input behind it is empty and must not go away under the form.
  await act(async () => container!.querySelector<HTMLButtonElement>('.agent-chat-composer .composer-dispatch')!.click())
  await settle()
  const dialog = () => document.querySelector<HTMLElement>('.agent-dispatch-dialog')
  const goal = dialog()!.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(goal, '修复重试计时')
    goal.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[data-variant="primary"]')!.click())
  await settle()
  // The chat is there before the answer is.
  host.snapshot = {
    ...host.snapshot,
    revision: 2,
    tasks: [chat, ...host.snapshot.tasks],
    agentChats: { [agentId]: { state: 'ready', sessionId: 'chat' } },
  }
  await refresh()
  expect(dialog()).not.toBeNull()
  await act(async () =>
    settlePress({
      id: 'hf_1',
      requestId: 'request-1',
      sourceSessionId: 'chat',
      status: 'started',
      returnScope: 'summary',
      direct: true,
      requirements: '修复重试计时',
      createdAt: time,
      updatedAt: time,
    }),
  )
  await settle()
  expect(dialog()).toBeNull()
  expect(container!.querySelector('.agent-chat-composer')).toBeNull()
  expect(sessionStorage.getItem(`latch.selected.${location.origin}.${host.snapshot.device.id}`)).toBe('chat')
})

it('says beside the words of a first press that nothing was started, once the Host has said so', async () => {
  wideViewport()
  const agentId = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
  const chat = summary('chat', { mode: 'agent', agent: { customAgentId: agentId }, agentPrivate: true } as Partial<TaskSummary>)
  const { host, refresh } = await mountApp([summary('s1'), chat], 's1', {
    agents: true,
    prepare(snapshot) {
      Object.assign(snapshot.catalog!.features!, { singleAgentChat: true, agentDirectDispatch: true, handoffs: true })
      Object.assign(snapshot.device, { id: 'dev_' + 'a'.repeat(22) })
      Object.assign(snapshot, {
        customAgents: [
          {
            id: agentId,
            name: 'Coordinator',
            description: '',
            avatar: { kind: 'text', text: 'C' },
            harnessId: 'standard',
            mode: 'agent',
            available: true,
            canDispatchCode: true,
            revision: 1,
            updatedAt: time,
          },
        ],
        agentChats: { [agentId]: { state: 'ready', sessionId: 'chat' } },
      })
      snapshot.catalog!.workspaces.push({ id: 'shop', name: 'Shop', path: '/shop' } as never)
    },
  })
  const answer = api.getMockImplementation()!
  const asked: string[] = []
  let listed: ((value: unknown) => void) | undefined
  api.mockImplementation(async (path, init) => {
    if (/^tasks\/chat(\?|$)/u.test(path))
      return {
        ...detailOf(host.snapshot.tasks.find(task => task.id === 'chat')!),
        messages: [{ id: 'chat-u', requestId: 'r1', role: 'user', text: '修复重试计时', createdAt: time }],
        cursor: 1,
      } as never
    if (path.startsWith('handoffs?')) {
      asked.push(path)
      return new Promise(resolve => (listed = resolve)) as never
    }
    return answer(path, init)
  })
  await act(async () => spaceButton(1).click())
  await settle()
  await act(async () => container!.querySelector<HTMLElement>(`[data-agent-id="${agentId}"]`)!.click())
  await settle()
  const said = () => [...container!.querySelectorAll('.transcript [role="note"]')].map(item => item.textContent)
  expect(container!.querySelector('.transcript [data-message-id="chat-u"]')).not.toBeNull()
  // The snapshot names no task, which it also does while one is being written down. So the Host is asked for this chat.
  expect(asked).toEqual(['handoffs?sessionId=chat'])
  expect(said()).toEqual([])
  await act(async () => listed!({ handoffs: [] }))
  await settle()
  expect(said()).toEqual([
    'This task didn’t start, and the Agent hasn’t seen this message yet. Start the task again, or send a message to have the Agent take it from here.',
  ])

  // The same words went out after all.
  host.snapshot = {
    ...host.snapshot,
    revision: 2,
    handoffs: [
      {
        id: 'hf_1',
        sourceSessionId: 'chat',
        status: 'starting',
        returnScope: 'summary',
        agentDispatched: true,
        direct: true,
        updatedAt: time,
      },
    ],
  }
  await refresh()
  expect(said()).toEqual([])
})

it('leads from the number in the title row to the list it counts, not to one of its conversations', async () => {
  wideViewport()
  // The classic layout with its sidebar shut: nothing else on screen says what waits.
  setPreference('classicNavigation', true)
  setPreference('sidebar', { collapsed: true })
  const waits = { card: true, group: 'attention', settle: 'run' } as const
  const { host } = await mountApp(
    [
      summary('failed', { status: 'failed', board: { ...waits, reason: 'failed' } }),
      summary('asks', { status: 'waiting-approval', board: { ...waits, reason: 'approval' } }),
      summary('open'),
    ],
    'open',
  )
  const button = [...container!.querySelectorAll<HTMLElement>('.titlebar-shut-actions button')].find(
    item => item.getAttribute('aria-label') === '2 items need you',
  )
  expect(button).toBeDefined()
  await act(async () => button!.click())
  await act(async () => vi.dynamicImportSettled())
  await settle()
  expect(container!.querySelector('.app-shell')!.getAttribute('data-inbox')).toBe('')
  expect(container!.querySelectorAll('.inbox-list [data-inbox-host]')).toHaveLength(2)
  // No conversation was opened over the one in hand.
  expect(sessionStorage.getItem(`latch.selected.${location.origin}.${host.snapshot.device.id}`)).toBe('open')
})
