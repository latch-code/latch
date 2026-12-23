// @vitest-environment happy-dom
// Another computer's workbench going behind this Mac's while a message is on its way to that computer.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { hostApi } from '../src/core/api.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { useHarness } from '../src/core/useHarness.ts'
import { HistoryWritesProvider } from '../src/history/useImport.tsx'
import { AppShell } from '../src/shell/AppShell.tsx'

vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: () => ({ open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }),
}))

const REMOTE = 'b'.repeat(52)
/** Which computer is on stage, as the page's one registry tells every shell. */
const stage = vi.hoisted(() => ({
  hostId: '',
  tick: 0,
  request: undefined as { id: number; destination?: object; draft?: string } | undefined,
  answers: [] as string[],
}))
vi.mock('../src/core/hostRegistry.tsx', async original => ({
  ...(await original<typeof import('../src/core/hostRegistry.tsx')>()),
  useHostRegistry: () => ({
    localHostId: 'a'.repeat(52),
    stageHostId: stage.hostId,
    isRemoteStage: stage.hostId === REMOTE,
    pending: null,
    computers: [],
    entries: new Map(),
    layers: [],
    requestTick: stage.tick,
    takeRequest: (hostId: string) => (hostId === REMOTE ? stage.request : undefined),
    settleRequest(_hostId: string, _id: number, answer: string) {
      stage.request = undefined
      stage.answers.push(answer)
    },
    positions: new Map(),
    reportPosition() {},
    frame: null,
    frameSlot: null,
    provideFrameSlot() {},
    remoteControlFor: () => null,
  }),
}))
const time = '2026-12-08T00:00:00.000Z'
const task: TaskSummary = { harnessId: 'standard', id: 's1', title: '会话', status: 'idle', updatedAt: time }
const detailOf = (messages: object[]) =>
  ({
    summary: task,
    messages,
    approvals: [],
    liveText: '',
    cursor: messages.length,
    sync: { instanceId: 'host', revision: messages.length },
  }) as unknown as TaskDetail
const snapshot = {
  instanceId: 'host',
  host: { hostId: REMOTE, devMode: false, presence: { status: 'unavailable' }, tls: null },
  demo: true,
  hostName: 'remote',
  revision: 1,
  tasks: [task],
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
    listener: 'native-direct',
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
  stage.request = undefined
  stage.answers = []
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
})
const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}

/** The connection stays mounted beside its workbench, as `HostRegistryProvider` and `StageLayer` keep them. */
function Remote() {
  const api = hostApi(REMOTE)
  const harness = useHarness(false, { api })
  const shown = harness.snapshot
  if (!shown) return null
  const shell = createElement(AppShell, { layer: true, harness, snapshot: shown })
  const layer = createElement(HistoryWritesProvider, { snapshot: shown, children: shell })
  return createElement(HostScope, { api, children: layer })
}

async function mountLayer() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const sent: Array<{ url: string; signal: AbortSignal; body: { requestId: string; prompt: string } }> = []
  let answer!: (response: Response) => void
  let lose!: (cause: Error) => void
  let messages: object[] = [{ id: 'u1', requestId: 'r1', role: 'user', text: '第一个问题' }]
  const base = `/link/hosts/${REMOTE}/api/`
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      if (url === `${base}snapshot`) return Promise.resolve(Response.json(snapshot))
      if (url === `${base}tasks/s1/prompt`) {
        sent.push({ url, signal: init.signal!, body: JSON.parse(init.body as string) as { requestId: string; prompt: string } })
        return new Promise<Response>((resolve, reject) => {
          answer = resolve
          lose = reject
        })
      }
      if (url.startsWith(`${base}tasks/s1`)) return Promise.resolve(Response.json(detailOf(messages)))
      return new Promise<Response>(() => {})
    }),
  )
  sessionStorage.setItem(`latch.selected.latch://h-${REMOTE}.device-1`, 's1')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const show = async (mode: 'visible' | 'hidden') => {
    stage.hostId = mode === 'visible' ? REMOTE : 'a'.repeat(52)
    await act(async () => root!.render(createElement(Remote, { key: 'remote' })))
    await settle()
  }
  await show('visible')
  await act(async () => vi.dynamicImportSettled())
  await settle()
  return {
    sent,
    show,
    ask: async (request: { destination: object; draft?: string }) => {
      stage.request = { id: ++stage.tick, ...request }
      await show('visible')
    },
    accept: async () => {
      messages = [...messages, { id: 'u2', requestId: sent[0]!.body.requestId, role: 'user', text: sent[0]!.body.prompt }]
      await act(async () => answer(Response.json({ sessionId: 's1' })))
      await settle()
    },
    loseAnswer: async () => {
      await act(async () => lose(new TypeError('Failed to fetch')))
      await settle()
    },
  }
}

/** The start screen's input. */
const home = () => EditorView.findFromDOM(container!.querySelector<HTMLElement>('.workbench-home .cm-content')!)!
const editor = () => EditorView.findFromDOM(container!.querySelector<HTMLElement>('form.composer .cm-content')!)!
async function send(text: string) {
  // happy-dom reports a selection inside an editor while CodeMirror still updates it: type into it unfocused, unselected.
  await act(async () => {
    editor().contentDOM.blur()
    document.getSelection()?.removeAllRanges()
  })
  await act(async () => editor().dispatch({ changes: { from: 0, insert: text } }))
  await act(async () => {
    editor().contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
}
const drawn = () => container!.querySelector<HTMLElement>('.app-shell')!.style.display !== 'none'
const occurrences = (text: string) => container!.textContent!.split(text).length - 1

// `visible` is the control: the same send with the workbench left in front.
it.each(['visible', 'hidden'] as const)('finishes a message sent to another computer whose workbench is %s when it answers', async mode => {
  const layer = await mountLayer()
  await send('发往另一台电脑')
  expect(layer.sent).toHaveLength(1)
  await layer.show(mode)
  expect(drawn()).toBe(mode === 'visible')
  expect(layer.sent[0]!.signal.aborted).toBe(false)
  await layer.accept()
  await layer.show('visible')
  expect(layer.sent).toHaveLength(1)
  expect(container!.querySelector('.sending-message-status')).toBeNull()
  // Said once, in the conversation: not left in the input, where it could be sent a second time.
  expect(occurrences('发往另一台电脑')).toBe(1)
  expect(editor().state.doc.toString()).toBe('')
})

it('keeps the unknown receipt of a message whose answer was lost while its workbench was in the background', async () => {
  const layer = await mountLayer()
  await send('没有回音的消息')
  expect(layer.sent).toHaveLength(1)
  await layer.show('hidden')
  expect(layer.sent[0]!.signal.aborted).toBe(false)
  await layer.loseAnswer()
  await layer.show('visible')
  expect(container!.querySelector('.sending-message-status[data-state="unknown"]')).not.toBeNull()
  const key = `latch.pending.latch://h-${REMOTE}.device-1`
  expect(localStorage.getItem(key) ?? sessionStorage.getItem(key)).toContain(layer.sent[0]!.body.requestId)
  expect(layer.sent).toHaveLength(1)
})

it('still shows a message as being sent when its workbench comes back before the answer', async () => {
  const layer = await mountLayer()
  await send('还在路上的消息')
  await layer.show('hidden')
  await layer.show('visible')
  expect(container!.querySelector('.sending-message-status[data-state="unknown"]')).toBeNull()
  await layer.accept()
  expect(container!.querySelector('.sending-message-status')).toBeNull()
  expect(occurrences('还在路上的消息')).toBe(1)
  expect(layer.sent).toHaveLength(1)
})

it('puts words brought from another computer in the new session, not in the session open there', async () => {
  const layer = await mountLayer()
  await act(async () => editor().dispatch({ changes: { from: 0, insert: '会话里没写完的话' } }))
  await settle()
  await layer.ask({ destination: { kind: 'new-session' }, draft: '从别的电脑带来的草稿' })
  expect(stage.answers).toEqual(['opened'])
  expect(home().state.doc.toString()).toBe('从别的电脑带来的草稿')
  await layer.ask({ destination: { kind: 'session', taskId: 's1' } })
  expect(stage.answers).toEqual(['opened', 'opened'])
  expect(editor().state.doc.toString()).toBe('会话里没写完的话')
  expect(layer.sent).toHaveLength(0)
})
