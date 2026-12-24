// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, Approval, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { App } from '../src/App.tsx'
import { pageApi } from '../src/core/api.ts'
import { connectEventStream, type EventStreamHandlers } from '../src/core/eventStream.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: vi.fn(),
}))

const time = '2026-12-08T00:00:00.000Z'
const waiting: Approval = { id: 'ap1', sessionId: 's1', toolName: 'write_file', reason: '写入需要确认', requestedAt: time, risk: 'R1' }

/** A session of the built-in Harness, which takes a rejection's note; with `approval`, it waits on it. */
const stateOf = (revision: number, approval?: Approval) => {
  const task: TaskSummary = {
    harnessId: 'standard',
    id: 's1',
    title: '会话',
    status: approval ? 'waiting-approval' : 'running',
    updatedAt: time,
    runId: 'run-1',
  }
  const detail = {
    summary: task,
    messages: [{ id: 'u1', requestId: 'r1', role: 'user', text: '写一份报告' }],
    approvals: approval ? [approval] : [],
    liveText: '',
    cursor: revision + 1,
    sync: { instanceId: 'host', revision },
  } as unknown as TaskDetail
  const snapshot = {
    instanceId: 'host',
    host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'test',
    revision,
    tasks: [task],
    tasksComplete: true,
    approvals: approval ? [approval] : [],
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
            permission: { readback: false, rejectionNote: true },
            models: { owner: 'latch', accountSwitch: false },
            cancel: true,
            queue: false,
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
      scopes: ['view', 'run', 'approve:standard'],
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
  return { snapshot, detail }
}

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
  vi.restoreAllMocks()
  api.mockReset()
})

const wait = async (ms: number) => act(async () => new Promise(resolve => setTimeout(resolve, ms)))
const settle = async () => {
  for (let round = 0; round < 6; round++) await wait(10)
}

/** The app on s1; a decision on the approval settles it, and the Host then shows the session running again. */
async function mountApp() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  )
  let revision = 1
  let state = stateOf(revision)
  const decisions: Array<Record<string, unknown>> = []
  api.mockImplementation(async (path: string, init?: { body?: unknown }) => {
    if (path === 'snapshot') return state.snapshot
    if (path === `approvals/${waiting.id}`) {
      decisions.push(init?.body as Record<string, unknown>)
      state = stateOf(++revision)
      return {}
    }
    if (/^tasks\/s1(?:\?.*)?$/u.test(path)) return state.detail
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
  // Authentication starts the shell import. Wait for its commit before locating the draft editor.
  await act(async () => vi.dynamicImportSettled())
  await settle()
  // The first commit of the shell waits for the connection.
  await act(async () => handlers?.onOpen())
  await settle()
  return {
    decisions,
    /** The Host asks: the approval arrives, and the card arms. */
    ask: async () => {
      state = stateOf(++revision, waiting)
      await act(async () => handlers?.onOpen())
      await settle()
      await wait(400)
    },
  }
}

const editorIn = (scope: string): EditorView => {
  const content = container!.querySelector<HTMLElement>(`${scope} .cm-content`)
  expect(content).not.toBeNull()
  return EditorView.findFromDOM(content!)!
}
const composer = () => editorIn('form.composer:not([aria-label])')
const noteEditor = () => editorIn('form[aria-label="拒绝说明"]')
const type = async (view: () => EditorView, text: string) => {
  for (const char of text) {
    const editor = view()
    await act(async () => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: char }, selection: { anchor: editor.state.doc.length + 1 } })
    })
  }
}
const press = async (view: EditorView, key: string) => {
  await act(async () => {
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await settle()
}
const card = () => container!.querySelector<HTMLElement>(`[data-approval-id="${waiting.id}"]`)
const button = (scope: ParentNode | null, name: string) =>
  [...(scope?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(item => item.textContent?.trim() === name)
/** 更多 › 拒绝并说明…; happy-dom draws no popover, so the menu's item is pressed where it waits in the page. */
const openNote = async () => {
  expect(button(card(), '更多')).toBeDefined()
  await click(button(card(), '拒绝并说明…'))
  expect(document.activeElement).toBe(noteEditor().contentDOM)
  // happy-dom reports a selection inside an editor while CodeMirror still updates it: type into it unfocused, unselected.
  await act(async () => {
    noteEditor().contentDOM.blur()
    document.getSelection()?.removeAllRanges()
  })
}
const click = async (target: HTMLElement | undefined) => {
  expect(target).toBeDefined()
  await act(async () => target!.click())
  await settle()
}

it('never takes a draft written before the approval as a note: Enter keeps it, and 拒绝 refuses without it', async () => {
  const { decisions, ask } = await mountApp()
  await type(composer, '下一条消息')
  await ask()
  expect(card()).not.toBeNull()
  await press(composer(), 'Enter')
  expect(decisions).toEqual([])
  expect(composer().state.doc.toString()).toBe('下一条消息')
  await click(button(card(), '拒绝'))
  expect(decisions).toHaveLength(1)
  expect(decisions[0]).toMatchObject({ decision: 'reject' })
  expect(decisions[0]).not.toHaveProperty('note')
  expect(composer().state.doc.toString()).toBe('下一条消息')
})

it('keeps what is typed while the approval waits a draft too: Enter does not refuse, and 拒绝 sends it nowhere', async () => {
  const { decisions, ask } = await mountApp()
  await ask()
  await type(composer, '排队的话')
  await press(composer(), 'Enter')
  expect(decisions).toEqual([])
  expect(button(card(), '拒绝并发送')).toBeUndefined()
  await click(button(card(), '拒绝'))
  expect(decisions).toHaveLength(1)
  expect(decisions[0]).not.toHaveProperty('note')
  expect(composer().state.doc.toString()).toBe('排队的话')
})

it('keeps the draft when the approval is allowed', async () => {
  const { decisions, ask } = await mountApp()
  await ask()
  await type(composer, '写在审批之后')
  await click(button(card(), '允许'))
  expect(decisions).toEqual([expect.objectContaining({ decision: 'allow' })])
  expect(composer().state.doc.toString()).toBe('写在审批之后')
})

it('sends only the note written after 拒绝并说明, and gives the draft back as it was', async () => {
  const { decisions, ask } = await mountApp()
  await type(composer, '下一条消息')
  await ask()
  await openNote()
  expect(noteEditor().state.doc.toString()).toBe('')
  await type(noteEditor, '改写到 docs/ 下')
  expect(button(card(), '拒绝并发送')).toBeDefined()
  await press(noteEditor(), 'Enter')
  expect(decisions).toEqual([expect.objectContaining({ decision: 'reject', note: '改写到 docs/ 下' })])
  expect(container!.querySelector('form[aria-label="拒绝说明"]')).toBeNull()
  expect(composer().state.doc.toString()).toBe('下一条消息')
})

it('leaves the note on Esc without refusing, and the draft is untouched', async () => {
  const { decisions, ask } = await mountApp()
  await type(composer, '下一条消息')
  await ask()
  await openNote()
  await type(noteEditor, '不发了')
  await press(noteEditor(), 'Escape')
  expect(decisions).toEqual([])
  expect(container!.querySelector('form[aria-label="拒绝说明"]')).toBeNull()
  expect(card()).not.toBeNull()
  expect(composer().state.doc.toString()).toBe('下一条消息')
})
